/**
 * dsh-model-sync — keep a provider route's model list in step with the catalog
 * its endpoint publishes.
 *
 * A DSH route only offers the models its `models` config names, and that list is
 * hand-written in `cordis.patch.yml`. Every upstream addition or retirement
 * therefore costs a manual edit. This plugin turns the endpoint's own
 * `GET /models` catalog, plus one live probe per model, into that list.
 *
 * The probe is not optional in practice: a published catalog describes what the
 * provider *offers*, not what this account *may call*. It advertises models the
 * workspace has not enabled (403), models a privacy setting blocks (400), and
 * models that reject the exact request DSH sends. Importing a catalog verbatim
 * fills the picker with entries that fail on the first turn, so a model enters
 * the list only after it answers a request shaped like a real one.
 *
 * Everything deployment-specific is configuration: the catalog URL (any
 * OpenAI-shaped model list), the route to edit, the endpoint to probe, the
 * credential reference, the routing header, and the metadata paths that mark a
 * model as gated. Nothing about OpenCode Go is compiled in.
 *
 * @module dsh-model-sync
 */

export const name = 'dsh-model-sync'
export const inject = ['tools', 'configEditor']

/** Settings used when the row configures nothing. */
const DEFAULTS = {
  /** Any OpenAI-shaped `GET /models` catalog: `{ object: 'list', data: [{ id, ... }] }`. */
  catalogUrl: 'https://opencode.ai/inference/go/v1/models',
  /** Route entry id in the profile patch whose `models` this plugin edits. */
  targetEntryId: 'llm-deepseek',
  /** Credential reference holding the key the probe authenticates with. */
  apiKeyEnv: 'DEEPSEEK_API_KEY',
  /** Messages endpoint root to probe; defaults to the edited route's own `baseURL`. */
  probeBaseURL: '',
  /** Header the endpoint routes on, and the stable value to send; empty disables it. */
  sessionHeader: 'x-opencode-session',
  sessionValue: 'dsh-model-sync-probe',
  /** Catalog `type` values to import. */
  modelTypes: ['chat'],
  /**
   * Catalog paths whose truthy value means "this workspace may not call the
   * model until a provider-side setting changes". Checked before probing so a
   * blocked model costs no request.
   */
  gatePaths: ['go.training', 'go.limited_regions'],
  /** Probe each model against the endpoint. Off imports catalog metadata only. */
  probe: true,
  /** Probe image input with a small PNG and require the answer to name its colour. */
  probeImage: true,
  /** Parallel probe requests. */
  concurrency: 4,
  /** Whole-run probe budget in milliseconds. */
  probeBudgetMs: 600000,
  /** Ceiling applied to a catalog output limit, so one request cannot ask for an unbounded completion. */
  maxOutputCap: 262144,
  /** Floor applied to a catalog output limit. */
  minOutputCap: 8192,
}

/** One probe request's own deadline, before retrying once. */
const PROBE_TIMEOUT_MS = 45000

/** Extra attempts for a request that timed out. */
const PROBE_RETRIES = 1

/**
 * A 32x32 solid red PNG. A 1x1 image is too degenerate to prove anything: the
 * models answer it with an empty completion or "I don't see an image", which
 * would mark a vision-capable model as text-only.
 */
const PROBE_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAKElEQVR4nO3NsQ0AAAzCMP5/un0CNkuZ41wybXsHAAAAAAAAAAAAxR4yw/wuPL6QkAAAAABJRU5ErkJggg=='

/** Catalog modality spellings that mean "this model reads images". */
const IMAGE_MODALITIES = ['image', 'image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/bmp', 'image/tiff']

/** An answer naming the probe image's colour, in the languages a model may reply in. */
const RED_ANSWER = /red|红|rouge|rot\b|rojo|красн|赤|빨강| merah/iu

/* ------------------------------------------------------------------ settings */

/**
 * Coerce a number, clamped.
 * @param {unknown} candidate - configured value.
 * @param {number} fallback - value used when the candidate is not a number.
 * @param {number} min - lower bound.
 * @param {number} max - upper bound.
 * @returns {number} the resolved value.
 */
function clampNumber(candidate, fallback, min, max) {
  const number = Number(candidate)
  if (!Number.isFinite(number)) return fallback
  return Math.max(min, Math.min(max, Math.round(number)))
}

/**
 * Read one non-empty string setting.
 * @param {unknown} candidate - configured value.
 * @param {string} fallback - value used when the candidate is not a usable string.
 * @returns {string} the resolved value.
 */
function readString(candidate, fallback) {
  return typeof candidate === 'string' && candidate !== '' ? candidate : fallback
}

/**
 * Read one string-list setting, keeping catalog order and dropping non-strings.
 * @param {unknown} candidate - configured value.
 * @param {string[]} fallback - value used when the candidate is not a list.
 * @returns {string[]} the resolved list.
 */
function readList(candidate, fallback) {
  if (!Array.isArray(candidate)) return fallback
  const values = candidate.filter(value => typeof value === 'string' && value !== '')
  return values.length === 0 ? fallback : values
}

/**
 * Resolve the row config into settings.
 *
 * This plugin declares no `Config` schema, and has no dependencies. A schema
 * would be the better home for these fields, but declaring one without
 * `@deepseek-ai/schemastery` is impossible, and a wrong schema refuses to mount
 * the row instead of merely misreading a value. Every field is therefore read
 * here with a safe fallback: a missing or mistyped value degrades to its
 * default, and the row always mounts.
 *
 * @param {unknown} raw - the row's `config` block, if any.
 * @returns {object} resolved settings.
 */
function readSettings(raw) {
  const value = typeof raw === 'object' && raw !== null ? raw : {}
  return {
    catalogUrl: readString(value.catalogUrl, DEFAULTS.catalogUrl),
    targetEntryId: readString(value.targetEntryId, DEFAULTS.targetEntryId),
    apiKeyEnv: readString(value.apiKeyEnv, DEFAULTS.apiKeyEnv),
    probeBaseURL: readString(value.probeBaseURL, DEFAULTS.probeBaseURL),
    sessionHeader: typeof value.sessionHeader === 'string' ? value.sessionHeader : DEFAULTS.sessionHeader,
    sessionValue: readString(value.sessionValue, DEFAULTS.sessionValue),
    modelTypes: readList(value.modelTypes, DEFAULTS.modelTypes),
    gatePaths: Array.isArray(value.gatePaths)
      ? value.gatePaths.filter(path => typeof path === 'string')
      : DEFAULTS.gatePaths,
    probe: value.probe !== false,
    probeImage: value.probeImage !== false,
    concurrency: clampNumber(value.concurrency, DEFAULTS.concurrency, 1, 8),
    probeBudgetMs: clampNumber(value.probeBudgetMs, DEFAULTS.probeBudgetMs, 10000, 3600000),
    maxOutputCap: clampNumber(value.maxOutputCap, DEFAULTS.maxOutputCap, 1024, 1048576),
    minOutputCap: clampNumber(value.minOutputCap, DEFAULTS.minOutputCap, 1, 262144),
  }
}

/* ------------------------------------------------------------------- binding */

/**
 * Resolve the subscription key: the credentials service first (the supported
 * path, which keeps the value out of configuration), then the process
 * environment for a manual launch.
 * @param {object} ctx - host context.
 * @param {string} envName - credential reference name.
 * @returns {Promise<string | undefined>} the key, or undefined when none resolves.
 */
async function resolveApiKey(ctx, envName) {
  const credentials = ctx.get('credentials')
  if (credentials !== undefined) {
    try {
      const record = await credentials.resolve(envName)
      if (record?.value !== undefined && record.value !== '') return record.value
    } catch {
      // An unreadable reference falls through to the environment.
    }
  }
  const fromEnv = process.env[envName]
  return fromEnv !== undefined && fromEnv !== '' ? fromEnv : undefined
}

/**
 * Find the profile entry this plugin edits and read its live values.
 * @param {object} ctx - host context.
 * @param {string} targetEntryId - route entry id to edit.
 * @returns {{ entry: object, current: object } | undefined} the target, when the profile has it.
 */
function targetEntry(ctx, targetEntryId) {
  const rows = ctx.configEditor.configuration()
  return rows.filter(row => row.entry.options.id === targetEntryId)
    .map(row => ({ entry: row.entry, current: { ...row.inherited, ...row.override } }))
    .at(0)
}

/* ------------------------------------------------------------------- catalog */

/**
 * Fetch and parse an OpenAI-shaped model catalog.
 * @param {string} url - catalog endpoint.
 * @param {AbortSignal} signal - caller-owned cancellation.
 * @returns {Promise<object[]>} the catalog rows.
 */
async function fetchCatalog(url, signal) {
  const response = await fetch(url, { signal, headers: { accept: 'application/json' } })
  if (!response.ok) throw new Error(`catalog answered HTTP ${response.status}`)
  const body = await response.json()
  if (typeof body !== 'object' || body === null || !Array.isArray(body.data)) {
    throw new Error('catalog answered an unrecognized shape (no data array)')
  }
  return body.data
}

/**
 * Read a dotted path out of a catalog row.
 * @param {object} row - one catalog row.
 * @param {string} path - dotted path, such as `go.training`.
 * @returns {unknown} the value, or undefined when the path is absent.
 */
function readPath(row, path) {
  let current = row
  for (const key of path.split('.')) {
    if (typeof current !== 'object' || current === null) return undefined
    current = current[key]
  }
  return current
}

/**
 * Why this workspace may not call the model yet, before spending a request.
 *
 * The catalog's own metadata is the only place a provider states that a model is
 * behind a provider-side setting, so it is read before any probe. A model that
 * is gated there is reported as a setting to change rather than as a failure.
 * @param {object} row - one catalog row.
 * @param {string[]} gatePaths - dotted paths whose truthy value means gated.
 * @returns {string | undefined} the reason, or undefined when nothing gates it.
 */
function gatedReason(row, gatePaths) {
  for (const path of gatePaths) {
    if (readPath(row, path) === true) return `gated by the provider catalog (${path})`
  }
  return undefined
}

/**
 * Whether the catalog claims this model reads images.
 * @param {object} row - one catalog row.
 * @returns {boolean} the claim.
 */
function claimsImage(row) {
  const input = row?.modalities?.input
  return Array.isArray(input) && input.some(modality => IMAGE_MODALITIES.includes(modality))
}

/**
 * The output cap an imported entry should carry, bounded on both ends.
 * @param {object} row - one catalog row.
 * @param {object} settings - resolved settings.
 * @returns {number | undefined} the cap, or undefined when the catalog names none.
 */
function outputCap(row, settings) {
  const limit = row?.limit?.output
  if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit <= 0) return undefined
  return Math.max(settings.minOutputCap, Math.min(limit, settings.maxOutputCap))
}

/**
 * Project one catalog row onto a DSH catalog entry.
 * @param {object} row - one catalog row.
 * @param {{image?: boolean, systemUpdate?: boolean}} verdict - what the probe confirmed.
 * @param {object} settings - resolved settings.
 * @returns {object} the entry.
 */
function toEntry(row, verdict, settings) {
  const entry = { id: row.id, name: readString(row.name, row.id) }
  if (typeof row.description === 'string' && row.description !== '') entry.description = row.description
  const context = row?.limit?.context
  if (typeof context === 'number' && Number.isSafeInteger(context) && context > 0) entry.contextWindow = context
  const cap = outputCap(row, settings)
  if (cap !== undefined) entry.maxTokens = cap
  entry.inputModalities = verdict.image === true ? ['text', 'image'] : ['text']
  // Only a model that accepted a mid-conversation system message may declare
  // this: DSH delivers a changed system prompt that way, and a model that reads
  // only a leading one would silently keep its first prompt.
  if (verdict.systemUpdate === true) entry.systemPromptUpdate = 'in-history'
  return entry
}

/* --------------------------------------------------------------------- probe */

/**
 * Reduce an error body to one line for the report.
 * @param {string} raw - response body.
 * @param {number} status - HTTP status.
 * @returns {string} the reason.
 */
function reasonOf(raw, status) {
  try {
    const parsed = JSON.parse(raw)
    const message = parsed?.error?.message ?? parsed?.message
    if (typeof message === 'string' && message !== '') return `HTTP ${status}: ${message.slice(0, 160)}`
  } catch {
    // Fall through to the status-only reason.
  }
  return `HTTP ${status}`
}

/**
 * Send one Messages request.
 * @param {object} options - endpoint, key, routing headers, model, body, and signal.
 * @returns {Promise<{ok: boolean, status?: number, reason?: string, text?: string}>} the outcome.
 */
async function once({ baseURL, apiKey, headers, model, body, signal }) {
  const url = `${String(baseURL).replace(/\/+$/u, '')}/v1/messages`
  // The caller's signal can end a whole run; each request also gets its own
  // deadline so one stalled answer cannot hold the run open.
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(PROBE_TIMEOUT_MS)])
  let response
  try {
    response = await fetch(url, {
      method: 'POST',
      signal: deadline,
      headers: {
        authorization: `Bearer ${apiKey}`,
        'content-type': 'application/json',
        accept: 'application/json',
        'anthropic-version': '2023-06-01',
        'user-agent': 'deepseek-harness/model-sync (+https://github.com/deepseek-ai/deepseek-harness)',
        ...headers,
      },
      body: JSON.stringify({ model, stream: false, ...body }),
    })
  } catch (error) {
    if (signal.aborted) return { ok: false, reason: 'run ended' }
    const message = error instanceof Error ? error.message : String(error)
    return {
      ok: false,
      reason: error instanceof Error && error.name === 'TimeoutError'
        ? 'timeout'
        : `transport: ${message.slice(0, 120)}`,
    }
  }
  const raw = await response.text()
  if (!response.ok) return { ok: false, status: response.status, reason: reasonOf(raw, response.status) }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    // A non-JSON 200 still means the endpoint accepted the request.
    return { ok: true, status: 200 }
  }
  const blocks = Array.isArray(parsed?.content) ? parsed.content : []
  const text = blocks.filter(block => block?.type === 'text').map(block => block.text).join('').trim()
  return { ok: true, status: 200, text }
}

/**
 * Issue one Messages request, retrying a timeout once.
 *
 * A gateway occasionally stalls one request while answering the same model
 * normally moments later; one lost probe would drop a working model from the
 * import, so a timeout is worth a second try. An HTTP answer is final.
 * @param {object} options - endpoint, key, routing headers, model, body, and signal.
 * @returns {Promise<{ok: boolean, status?: number, reason?: string, text?: string}>} the outcome.
 */
async function messagesProbe(options) {
  let outcome
  for (let attempt = 0; attempt <= PROBE_RETRIES; attempt++) {
    outcome = await once(options)
    if (outcome.reason !== 'timeout') return outcome
  }
  return outcome
}

/**
 * Probe one model with the request DSH actually sends, then its optional
 * capabilities.
 *
 * The capability probes are separate requests on purpose: a model can accept a
 * plain turn and still reject an image, or reject a mid-conversation system
 * message. Declaring either capability it does not have would fail later, in a
 * real conversation, instead of here.
 *
 * @param {object} context - endpoint, key, routing headers, and signal.
 * @param {object} row - catalog row.
 * @param {object} base - provisional entry carrying the id and output cap.
 * @param {object} settings - resolved settings.
 * @returns {Promise<object>} the verdict.
 */
async function probeModel(context, row, base, settings) {
  const textVerdict = await messagesProbe({
    ...context, model: base.id,
    body: {
      max_tokens: base.maxTokens ?? 4096,
      thinking: { type: 'enabled' },
      output_config: { effort: 'high' },
      system: 'Probe: answer with one word.',
      tools: [{ name: 'ping', description: 'Probe tool.', input_schema: { type: 'object', properties: {} } }],
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Say ok.' }] }],
    },
  })
  if (!textVerdict.ok) return { usable: false, reason: textVerdict.reason ?? 'rejected' }

  let image = false
  if (settings.probeImage && claimsImage(row)) {
    const imageVerdict = await messagesProbe({
      ...context, model: base.id,
      body: {
        // A reasoning model spends its answer budget before emitting text, so
        // this stays far above one word.
        max_tokens: 1024,
        messages: [{
          role: 'user',
          content: [
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PROBE_PNG_BASE64 } },
            { type: 'text', text: 'What color is this image? One word.' },
          ],
        }],
      },
    })
    // Catalogs over-declare vision. A model that cannot see the image still
    // answers ("I don't see an image"), so acceptance alone proves nothing; the
    // probe image is solid red, and only an answer naming that colour counts.
    image = imageVerdict.ok && RED_ANSWER.test(imageVerdict.text ?? '')
  }

  let systemUpdate = false
  if (readPath(row, 'capabilities.system_updates') === true) {
    const updateVerdict = await messagesProbe({
      ...context, model: base.id,
      body: {
        max_tokens: 256,
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'hi' }] },
          { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
          { role: 'system', content: [{ type: 'text', text: 'Probe: updated instructions.' }] },
          { role: 'user', content: [{ type: 'text', text: 'go' }] },
        ],
      },
    })
    systemUpdate = updateVerdict.ok
  }
  return { usable: true, image, systemUpdate }
}

/**
 * Run the probes with a concurrency limit, honouring the run's budget.
 * @param {object} context - endpoint, key, routing headers, and signal.
 * @param {Array<{row: object, entry: object}>} work - probe units.
 * @param {object} settings - resolved settings.
 * @returns {Promise<Map<string, object>>} verdicts by model id.
 */
async function runProbes(context, work, settings) {
  const verdicts = new Map()
  let next = 0
  const worker = async () => {
    while (true) {
      const index = next++
      if (index >= work.length) return
      const unit = work[index]
      if (context.signal.aborted) {
        verdicts.set(unit.entry.id, { usable: false, reason: 'skipped: run ended' })
        continue
      }
      try {
        verdicts.set(unit.entry.id, await probeModel(context, unit.row, unit.entry, settings))
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        verdicts.set(unit.entry.id, { usable: false, reason: `probe failed: ${message.slice(0, 120)}` })
      }
    }
  }
  const workers = Math.max(1, Math.min(settings.concurrency, work.length))
  await Promise.all(Array.from({ length: workers }, worker))
  return verdicts
}

/* -------------------------------------------------------------- tool wiring */

/** Model-facing parameter schema. */
const PARAMETERS = {
  type: 'object',
  properties: {
    apply: {
      type: 'boolean',
      description: 'Write the imported entries into the profile. Leave false for a dry run that only reports.',
      default: false,
    },
    includeUnreachable: {
      type: 'boolean',
      description: 'Also import models whose probe failed, using catalog metadata only. They will fail at request time.',
      default: false,
    },
    replace: {
      type: 'boolean',
      description: 'Replace the whole model list instead of merging into it. Drops hand-written entries and keeps only probed catalog models.',
      default: false,
    },
    refresh: {
      type: 'boolean',
      description: 'Re-derive metadata for models already in the list, overwriting their hand-tuned fields.',
      default: false,
    },
  },
  additionalProperties: false,
}

const OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    applied: { type: 'boolean' },
    catalogCount: { type: 'integer' },
    imported: { type: 'integer' },
    kept: { type: 'integer' },
    unavailable: { type: 'integer' },
    report: { type: 'string' },
  },
  required: ['ok', 'applied', 'report'],
  additionalProperties: false,
}

/**
 * Register the model-sync tool.
 * @param {object} ctx - host root context.
 * @param {object} config - the row's raw config.
 * @returns {void}
 */
export function apply(ctx, config) {
  const settings = readSettings(config)

  ctx.effect(() => ctx.tools.register({
    name: 'sync_opencode_models',
    description:
      'Import the models a provider catalog publishes into this profile\'s model list. '
      + 'Reads the catalog, skips models the catalog marks gated, probes the rest with the request '
      + 'DSH sends, and merges the ones that answer. Defaults to a dry run; pass apply to write the profile patch.',
    parameters: PARAMETERS,
    output: {
      schema: OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: value.report }],
    },
    timeoutMs: 900000,
    async execute(args, exec) {
      const target = targetEntry(ctx, settings.targetEntryId)
      if (target === undefined) {
        return {
          ok: false,
          applied: false,
          report: `No "${settings.targetEntryId}" entry in this profile; nothing to edit.`,
        }
      }
      const baseURL = settings.probeBaseURL !== ''
        ? settings.probeBaseURL
        : (typeof target.current.baseURL === 'string' ? target.current.baseURL : '')
      if (settings.probe && baseURL === '') {
        return {
          ok: false,
          applied: false,
          report: `The "${settings.targetEntryId}" entry has no baseURL and probeBaseURL is unset, so probes cannot run.`,
        }
      }
      const apiKey = settings.probe ? await resolveApiKey(ctx, settings.apiKeyEnv) : undefined
      if (settings.probe && apiKey === undefined) {
        return {
          ok: false,
          applied: false,
          report: `No credential "${settings.apiKeyEnv}", so probes cannot run. Set probe: false to import catalog metadata only.`,
        }
      }

      const budget = new AbortController()
      const onAbort = () => budget.abort()
      exec.signal.addEventListener('abort', onAbort, { once: true })
      const timer = setTimeout(() => budget.abort(), settings.probeBudgetMs)
      try {
        let catalog
        try {
          catalog = await fetchCatalog(settings.catalogUrl, budget.signal)
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          return { ok: false, applied: false, report: `Catalog fetch failed: ${message}` }
        }

        const rows = catalog.filter(row =>
          typeof row?.id === 'string' && row.id !== '' && settings.modelTypes.includes(row.type))
        const existing = Array.isArray(target.current.models) ? target.current.models : []
        const existingById = new Map(existing.map(entry => [entry.id, entry]))

        // Split before probing: a model the catalog itself marks as gated is a
        // provider-side setting, and a request would only confirm that.
        const gated = new Map()
        for (const row of rows) {
          const reason = gatedReason(row, settings.gatePaths)
          if (reason !== undefined) gated.set(row.id, reason)
        }
        const probeRows = rows.filter(row => !gated.has(row.id))

        const headers = settings.sessionHeader !== '' && settings.sessionValue !== ''
          ? { [settings.sessionHeader]: settings.sessionValue }
          : {}
        const work = probeRows.map(row => ({ row, entry: toEntry(row, { image: false }, settings) }))
        const verdicts = settings.probe
          ? await runProbes({ baseURL, apiKey, headers, signal: budget.signal }, work, settings)
          : new Map()

        const lines = []
        const additions = []
        let imported = 0
        let kept = 0
        let unavailable = 0
        // Report metadata-gated models first: they name a setting to change
        // rather than a failure to fix.
        for (const [id, reason] of gated) {
          unavailable++
          lines.push(`⊘ ${id} — ${reason}`)
        }
        for (const unit of work) {
          const id = unit.entry.id
          const verdict = settings.probe
            ? verdicts.get(id) ?? { usable: false, reason: 'not probed' }
            : { usable: true, image: false, systemUpdate: false }
          if (!verdict.usable && !args.includeUnreachable) {
            unavailable++
            lines.push(`✗ ${id} — ${verdict.reason}`)
            continue
          }
          const entry = toEntry(unit.row, verdict, settings)
          if (existingById.has(id)) {
            if (args.refresh) {
              existingById.set(id, entry)
              lines.push(`↻ ${id} — refreshed`)
            } else {
              kept++
              lines.push(`= ${id} — kept (already listed)`)
            }
            continue
          }
          imported++
          additions.push(entry)
          lines.push(`+ ${id} — ${entry.inputModalities.includes('image') ? 'text+image' : 'text'}, ctx ${entry.contextWindow ?? 'default'}`)
        }

        const merged = args.replace
          ? [...additions]
          : [...(args.refresh ? existing.map(entry => existingById.get(entry.id)) : existing), ...additions]
        const applied = args.apply === true
        if (applied) {
          await ctx.configEditor.edit(target.entry, current => ({ ...current, models: merged }))
        }

        const probeNote = settings.probe ? `${probeRows.length} probed` : 'probe disabled'
        const header = applied
          ? `Imported ${imported} model(s) into ${settings.targetEntryId}; list now holds ${merged.length}.`
          : `Dry run: ${imported} model(s) importable, ${kept} already listed, ${unavailable} unavailable. Re-run with apply to write.`
        const summary = `catalog ${rows.length} model(s) of type ${settings.modelTypes.join('/')}: `
          + `${gated.size} gated by provider metadata, ${probeNote}`
        return {
          ok: true,
          applied,
          catalogCount: rows.length,
          imported: args.replace ? merged.length : imported,
          kept,
          unavailable,
          report: [header, summary, '', ...lines].join('\n'),
        }
      } finally {
        clearTimeout(timer)
        exec.signal.removeEventListener('abort', onAbort)
      }
    },
  }), 'dsh-model-sync: sync_opencode_models')
}
