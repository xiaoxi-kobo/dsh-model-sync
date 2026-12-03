/**
 * Standalone harness for the plugin's tool body: a fake host context, a fake
 * profile, and the real endpoint. Run with:
 *
 *   ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" tests/harness.mjs [--apply]
 *
 * The credential is read from the profile's own credential store when one is
 * reachable, otherwise from DEEPSEEK_API_KEY in the environment.
 */

import { apply } from '../index.js'

const APPLY = process.argv.includes('--apply')

/** A host context with only what the plugin touches. */
function hostContext(profile) {
  const registered = []
  const edits = []
  return {
    registered,
    edits,
    ctx: {
      get: (name) => name === 'credentials'
        ? { resolve: async () => ({ value: process.env.DEEPSEEK_API_KEY }) }
        : undefined,
      effect: (fn) => { fn(); return () => {} },
      tools: { register: (definition) => { registered.push(definition); return () => {} } },
      configEditor: {
        configuration: () => profile,
        edit: async (entry, change) => {
          const current = profile[0].inherited
          edits.push(change(current, {}))
        },
      },
    },
  }
}

const profile = [{
  entry: { options: { id: 'llm-deepseek' } },
  inherited: {
    baseURL: process.env.MODEL_SYNC_BASE_URL ?? 'https://api.ai.libestor.top/dsh/default',
    models: [
      { id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash' },
      { id: 'gpt-6-luna', name: 'gpt-6-luna' },
    ],
  },
  override: {},
}]

const { ctx, registered, edits } = hostContext(profile)
apply(ctx, {})

const [tool] = registered
if (tool === undefined) {
  console.error('plugin registered no tool')
  process.exit(1)
}

const controller = new AbortController()
const started = Date.now()
const result = await tool.execute(
  { apply: APPLY, ...process.argv.includes('--refresh') ? { refresh: true } : {} },
  { signal: controller.signal },
)
console.log(result.report)
console.log()
console.log('---')
console.log('ok', result.ok, '| applied', result.applied, '| catalog', result.catalogCount)
console.log('writes', edits.length, '| elapsed', Math.round((Date.now() - started) / 1000) + 's')
if (edits.length > 0) console.log('model count after edit:', edits[0].models.length)
