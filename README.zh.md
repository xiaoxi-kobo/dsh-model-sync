# dsh-model-sync

[English](README.md) | 中文

让 DeepSeek Harness 里某条路由的模型列表跟着上游目录自动走，而且只导入真的能用的模型。

## 为什么需要它

DSH 的某条路由只提供它在 `models` 配置里点名的模型，而那份列表是手写在 `cordis.patch.yml` 里的。上游每加一个或下线一个模型，都得手动改一次 —— 而服务商公开的目录本身**不是**一个安全的导入源：

- 它会列出这个 workspace 还不能调的模型（`403`），或者被隐私设置挡住的（`400`）。
- 它的能力声明是虚的。很多模型写着 `image/png`，实际回你一句「我看不到图」。
- 有些模型不接受 DSH 发出的那种请求，比如强制要求带 `thinking.budget_tokens` 的那种。

照着目录原样导入，模型选择器里就会塞满第一次用就报错的条目。这个插件读目录、跳过目录自己标了「受限」的、用 DSH 真实请求把剩下的一个个探一遍，最后只合并答得出来的模型。

## 它做什么

1. 读任意 OpenAI 形状的目录（`{ object: 'list', data: [{ id, name, type, limit, modalities, … }] }`）。
2. 丢掉被配置的 gate 路径判为真值的行 —— 默认是 `go.training` 和 `go.limited_regions`，OpenCode Go 目录正是用它们标记「被 workspace 隐私设置挡住」的模型。这类模型发一次请求也只是确认元数据已经说过的事。
3. 对剩下每个模型，用该路由自己的 Messages 端点发一次带工具声明、开着思考的请求，输出上限取该模型自己的上限。答得出来就算可用，答不出来就在报告里写明原因。
4. 当目录声称支持图片输入时，发一张小 PNG，要求回答说出它的颜色。**只要求「请求被接受」是不够的** —— 看不见图的模型照样会回你一句话。
5. 只有真的接受「对话中途替换系统提示词」的模型，才给它标 `systemPromptUpdate: in-history` —— 这正是 DSH 更新系统提示词的方式。
6. 把可用的模型合并进路由的 `models`。手写的条目默认原样保留，除非你用 `refresh` 主动重探它们。

写入走 `configEditor`，所以 profile 补丁始终是唯一事实来源，改动无需重启即可生效。

## 安装

```sh
dsh plugin --profile web add github:xiaoxi-kobo/dsh-model-sync
```

然后在 profile 的 `cordis.patch.yml` 里挂上它：

```yaml
- id: model-sync
  name: 'dsh-model-sync'
  config:
    catalogUrl: https://opencode.ai/inference/go/v1/models
```

插件零依赖、不声明 `Config` schema，因此这一行可以裸挂；写错的值会退回默认值，而不是让整行挂载失败。

## 用法

两种方式，跑的是同一份代码。

**在对话里** —— 让 agent 同步模型，它会调用工具：

```
sync_opencode_models                # 只报告，不写
sync_opencode_models apply:true     # 真的写进 profile
```

**在终端里** —— 测试壳能在你的 profile 上跑工具本体：

```sh
DEEPSEEK_API_KEY=sk-... node tests/harness.mjs            # 只报告
DEEPSEEK_API_KEY=sk-... node tests/harness.mjs --apply    # 写入
```

## 参数

| 参数 | 作用 |
|---|---|
| `apply` | 把合并后的列表写进 profile 补丁。不传只报告。 |
| `includeUnreachable` | 探测失败的也按目录元数据导入。它们会在请求时报错。 |
| `replace` | 整个替换列表而不是合并。会丢掉手写条目。 |
| `refresh` | 对已列出的模型重新探测、覆写元数据。 |

## 配置

每一项都可选。

| 键 | 默认值 | 含义 |
|---|---|---|
| `catalogUrl` | `https://opencode.ai/inference/go/v1/models` | 任意 OpenAI 形状的模型列表。 |
| `targetEntryId` | `llm-deepseek` | 要改 `models` 的 profile 路由 id。 |
| `apiKeyEnv` | `DEEPSEEK_API_KEY` | 探测时用的凭据引用名。 |
| `probeBaseURL` | *(取路由自己的 `baseURL`)* | 要探测的 Messages 根地址。 |
| `sessionHeader` | `x-opencode-session` | 端点用来路由的请求头；留空则不发。 |
| `sessionValue` | `dsh-model-sync-probe` | 该请求头的值。 |
| `modelTypes` | `[chat]` | 要导入的目录 `type` 值。 |
| `gatePaths` | `[go.training, go.limited_regions]` | 为 `true` 即表示「被服务商侧设置挡住」的点号路径。 |
| `probe` | `true` | 是否逐个探测。关掉则只按目录元数据导入。 |
| `probeImage` | `true` | 是否探测图片输入，并要求答出颜色。 |
| `concurrency` | `4` | 并发探测数。 |
| `probeBudgetMs` | `600000` | 整轮探测的时间预算。 |
| `maxOutputCap` / `minOutputCap` | `262144` / `8192` | 施加在目录输出上限上的上下界。 |

## 说明

- 探测对每个候选模型都是一次真实计费请求。30 个模型的目录，全量同步约 30 次短补全；已在列表里且没重探的模型不计。
- 通过探测的模型，仍可能在长对话或特殊工具形状下报错。探测证明的是「可用」，不是「完美」。
- 目录说的是服务商「提供什么」，探测证明的是这个账号「能调什么」。两者经常不一致 —— 这正是本插件存在的理由。

## 许可

MIT
