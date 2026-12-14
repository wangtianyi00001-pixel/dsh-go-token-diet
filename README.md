# dsh-go-token-diet · Token 瘦身

给 [dsh-go](https://dsh-go.com) 手机 App 的原生小插件：**看清楚上下文被谁吃掉了，然后一键让 AI 压缩。**

手机上的对话最容易「越长越贵」：一次 `ls -R`、一份日志、一段 JSON，就能把上下文顶到 80%。
这个插件把 DSH 已经写下的会话事件折成三样东西，只读、不联网、不改任何日志：

| 在哪儿 | 看到什么 |
|---|---|
| 输入框上方的胶囊 | `上下文 63%`（超过 60% 变黄，85% 变红；有超 8K 的工具输出会提前提醒） |
| 面板（对话详情页「插件」/ 全部功能） | 上下文进度条 + 缓存命中、按工具分的输出排行、超 8K 条目数、最近输入/输出/请求数、一句建议 |
| 每个回合的尾注 | `入 12K · 出 1.2K` |
| 面板按钮 | **一键压缩**（有 bili 走 bili，没有就改用宿主压缩）、**自动折叠**（开关）、**复制报告** |


### 缓存体检

面板下半部分回答「钱花在哪」：

- 一张柱状图：最近 8 次请求各自**未缓存**了多少 token（这部分按全价计费）；
- 一张表：每次请求的未缓存量，以及那次请求**新产生了多少内容**（上一步输出 + 新工具结果 ≈ 字数 ÷ 3）；
- 「当前上下文（bili）」「已折叠块」「上游计费输入」三行：数据来自本机 daemon 的结构化状态接口（系统 / 工具 / 文本 / 代码 / 摘要 的实时构成），才是模型**真正看到**的东西——DSH 日志是 append-only，折叠掉的旧结果仍留在日志里，所以上面的两个数字是**本会话累计**口径；
- 「平均未缓存」「最贵一次」两行汇总；
- 当某次未缓存远大于新内容（> 4 倍且超过 4K）时，建议区会直接点出来——那通常意味着前面发生过历史改写（压缩）或工具面变化，整段重算了一次。

这项只读：不改请求、不清洗工具输出，只是让「未缓存 = 这一轮新做的事」这件事变得可见。
## 它怎么算的

全部来自当前会话的事件流（`sessions.get(id).snapshotEvents()`）：

- **工具输出字数**：`tool/result` 里所有 `text` 块的码点长度，按 `tool/call` 的 `name` 归到工具名下（调用 id 依次找 `message.callId`、`message.toolCallId`、`message.source.callId`）。
- **上下文占用**：最近一次 `request/context.contextWindow` 与最近一次 usage 的 `inputTokens + cacheReadTokens + cacheWriteTokens` 之比。
- **缓存命中**：`cacheRead ÷ (input + cacheRead + cacheWrite)`。
- **回合脚注**：按回合累加各 step 的 usage，同一 `(turn, step)` 的重写以最后一次为准。
- **超 8K 条目**：单条工具结果 ≥ 8192 字——这正是内置压缩器 `@deepseek-ai/dsh-compaction-tool-result-pruner` 的默认 `thresholdChars`，压缩时这类条目会被自动裁剪成头尾摘要。

插件**不**拦截工具结果、**不**改日志、**不**调用模型，也没有网络请求。它只做两件有副作用的事：点「一键压缩」时真正折叠旧区间（有 bili 走本机 bili 桥；没 bili 走宿主 `ctx.compaction`，这一步会用主模型写摘要）、点「复制报告」把报告放进剪贴板。

> 为什么不直接调 `/compact`：装了 billion-context（bili）的主机会把 `command-compact` 静态关掉——`/compact` 驱动的正是 bili 明确拒绝的宿主压缩路径。所以按钮改走 bili 自己的 `compress` 工具，并把压缩请求插进输入框作为兜底。


### 一键压缩怎么走

1. 插件探本机 bili 的端口（18787 起，逐个 `/__bili/health`）。
   - **找不到 bili** 就改用宿主自己的压缩：`ctx.get('compaction').compactNow(ctx.get('agents').get(sessionId), signal, 'token-diet')`，和 `/compact` 命令是同一条路径，真的会折叠；代价是摘要由主模型写、生成中会回 `busy`。
   - 宿主压缩也用不了才退回旧行为：把压缩请求填进输入框（**不自动发送**）。
2. 找到后调 `/__bili/plugin/tool` 的 `acp_status`，从结果里抓 `Compressible ranges` 的 `mNNNNN–mNNNNN`。
3. 再调同端点的 `compress`，把区间交给 bili 自己摘要折叠；配了外部摘要链（`compress.externalSummary`）时由摘要模型写摘要，主模型一次都不用跑。
4. 结果回成一条提示（`已压 2 段 · 省 37K tok`），面板数字 3 秒内刷新。

### 自动折叠

bili 的 `autoFold` 只在「带外部摘要端点的 proxy 链」上生效，本机原生模式用不上，所以插件自己顶上：

- 每 90 秒看一次；上下文超过 **15%** 才动手，两次自动折叠至少隔 8 分钟；
- 一次只折**最旧的 1 段**，尽量让前缀缓存别整段失效；
- 没有可压区间就什么都不做，只在面板里标一句「自动折叠：开/关」；
- 没装 bili 时这一轮改调宿主压缩（`ctx.compaction.compactNow`），面板里记成「宿主」；
- 面板按钮自己写着当前状态（「自动折叠：开」/「自动折叠：关」），参数区还有一行「上次自动折叠」记录时间和省下的量；
- 想关掉就点一下按钮，立刻生效（内存态，重启引擎后恢复为开）；一次点按即使被宿主触发两遍也只算一次。
## 为什么不做「省了多少 token」

这个主机上没有任何 compaction/prune 完成记录可读，硬算「已省」只能编数字。压缩效果请直接看压缩后的上下文占用与缓存命中变化。

## 安装

```sh
# 目录：$DSH_HOME/dsh-go/plugins/dsh-go-token-diet
dsh plugin --profile web add "$DSH_HOME/dsh-go/plugins/dsh-go-token-diet"
```

装上即生效，不用重启；改了 `lib/` 里的代码要在 App「引擎」页重启引擎。卸载：`dsh plugin --profile web remove dsh-go-token-diet`，再删目录。

## 开发

```sh
node "$DSH_HOME/skills/dsh-go-plugin/kit/bin/check.mjs" . --load   # 官方检查器
node test/verify.mjs                                             # 用官方 createTestHost 跑注册、数据、动作
```

`test/verify.mjs` 覆盖：三个面的注册、胶囊文案与色调、面板数据（9000 字算超 8K、占比、缓存命中、工具名走 `toolCallId`）、视图可渲染、回合脚注、压缩请求插入、复制报告、英文环境、空会话。

## English

A native dsh-go plugin that folds the current session's event log into a glance (including a per-request uncached-token chart/table so you can see what each turn newly billed at full price): context-window usage in the composer strip, a panel ranking tool output by tool with cache-hit rate and over-8192-char result count, per-turn in/out notes, and one-tap **compact** plus **copy report**. The compact button asks the local billion-context daemon (18787+) for compressible ranges and folds them through its `compress` tool — no second tap, no model round-trip; without bili it falls back to the host's own `ctx.compaction.compactNow` (the same path as `/compact`, one model-written summary), and only then to filling a request into the composer. An in-plugin **auto fold** timer replaces bili's proxy-only autoFold: every 90 s, above 15% context, it folds the single oldest range (8 min minimum gap).

## License

MIT
