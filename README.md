# dsh-model-sync

English | [中文](README.zh.md)

Keep a DeepSeek Harness route's model list in step with the catalog its endpoint publishes, importing only the models that answer a real request.

## Why

A DSH route offers exactly the models its `models` config names, and that list is hand-written in `cordis.patch.yml`. Every upstream addition or retirement costs a manual edit — and the catalog a provider publishes is not a safe import source on its own:

- It lists models this workspace may not call yet (`403`), or that a privacy setting blocks (`400`).
- It over-declares capabilities. Many models advertise `image/png` and then answer "I don't see an image".
- Some models reject the exact request DSH sends, such as one that demands an explicit `thinking.budget_tokens`.

Importing the catalog verbatim fills the model picker with entries that fail on the first turn. This plugin reads the catalog, skips what the catalog itself marks as gated, probes the rest with the request DSH actually issues, and merges only the models that answer.

## What it does

1. Reads any OpenAI-shaped catalog (`{ object: 'list', data: [{ id, name, type, limit, modalities, … }] }`).
2. Drops rows whose configured gate paths are truthy — by default `go.training` and `go.limited_regions`, which the OpenCode Go catalog uses to mark models a workspace privacy setting blocks. A request would only confirm what the metadata already says.
3. Probes each remaining model through the route's own Messages endpoint with a tools-bearing, thinking-enabled turn under that model's output cap. A model that answers is usable; the rest are reported with their reason.
4. When the catalog claims image input, sends one small PNG and expects the answer to name its colour. Acceptance alone proves nothing, because a blind model still replies.
5. Declares `systemPromptUpdate: in-history` only for models that accepted a mid-conversation system message — the way DSH ships a changed system prompt.
6. Merges the usable models into the route's `models`, leaving hand-written entries untouched unless you re-probe them with `refresh`.

Writes go through `configEditor`, so the profile patch stays the single source of truth and the change applies without a restart.

## Install

```sh
dsh plugin --profile web add github:xiaoxi-kobo/dsh-model-sync
```

Then mount it in the profile's `cordis.patch.yml`:

```yaml
- id: model-sync
  name: 'dsh-model-sync'
  config:
    catalogUrl: https://opencode.ai/inference/go/v1/models
```

The plugin has no dependencies and declares no `Config` schema, so the row mounts bare and a mistyped value falls back to its default instead of refusing to activate.

## Use

Two ways, both calling the same code.

**From a conversation** — ask the agent to sync models; it calls the tool:

```
sync_opencode_models                # dry run: report only
sync_opencode_models apply:true     # write the profile patch
```

**From a terminal** — the test harness runs the tool body against your profile:

```sh
DEEPSEEK_API_KEY=sk-... node tests/harness.mjs            # dry run
DEEPSEEK_API_KEY=sk-... node tests/harness.mjs --apply    # write
```

## Parameters

| Parameter | Effect |
|---|---|
| `apply` | Write the merged list into the profile patch. Omitted means report only. |
| `includeUnreachable` | Import failed probes from catalog metadata alone. They will fail at request time. |
| `replace` | Replace the whole list instead of merging. Drops hand-written entries. |
| `refresh` | Re-derive metadata for already-listed models, overwriting hand-tuned fields. |

## Configuration

Every key is optional.

| Key | Default | Meaning |
|---|---|---|
| `catalogUrl` | `https://opencode.ai/inference/go/v1/models` | Any OpenAI-shaped model list. |
| `targetEntryId` | `llm-deepseek` | Profile route entry whose `models` is edited. |
| `apiKeyEnv` | `DEEPSEEK_API_KEY` | Credential reference the probe authenticates with. |
| `probeBaseURL` | *(the route's own `baseURL`)* | Messages root to probe. |
| `sessionHeader` | `x-opencode-session` | Header the endpoint routes on; empty disables it. |
| `sessionValue` | `dsh-model-sync-probe` | Value sent in that header. |
| `modelTypes` | `[chat]` | Catalog `type` values to import. |
| `gatePaths` | `[go.training, go.limited_regions]` | Dotted paths whose `true` means "provider-side setting blocks this". |
| `probe` | `true` | Probe each model. Off imports catalog metadata only. |
| `probeImage` | `true` | Probe image input and require the answer to name the colour. |
| `concurrency` | `4` | Parallel probe requests. |
| `probeBudgetMs` | `600000` | Whole-run probe budget. |
| `maxOutputCap` / `minOutputCap` | `262144` / `8192` | Bounds applied to a catalog output limit. |

## Notes

- The probe is a real billed request per candidate model. A 30-model catalog costs about 30 short completions per full sync; a model already listed and not re-probed costs nothing.
- A model that answers the probe can still reject a long conversation or an unusual tool shape. The probe establishes "usable", not "perfect".
- The catalog describes what the provider offers; the probe establishes what this account may call. Expect the two to disagree — that is the reason this plugin exists.

## License

MIT
