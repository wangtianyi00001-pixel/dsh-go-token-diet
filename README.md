# dsh-go-token-diet · Token 瘦身

给 [dsh-go](https://dsh-go.com) 手机 App 的原生小插件：**看清楚上下文被谁吃掉了，然后一键让 AI 压缩。**

手机上的对话最容易「越长越贵」：一次 `ls -R`、一份日志、一段 JSON，就能把上下文顶到 80%。
这个插件把 DSH 已经写下的会话事件折成三样东西，只读、不联网、不改任何日志：

| 在哪儿 | 看到什么 |
|---|---|
| 输入框上方的胶囊 | `上下文 63%`（超过 60% 变黄，85% 变红；有超 8K 的工具输出会提前提醒） |
| 面板（对话详情页「插件」/ 全部功能） | 上下文进度条 + 缓存命中、按工具分的输出排行、超 8K 条目数、最近输入/输出/请求数、一句建议 |
| 每个回合的尾注 | `入 12K · 出 1.2K` |
| 面板按钮 | **压缩上下文**（把压缩请求填进输入框）、**复制报告** |

## 它怎么算的

全部来自当前会话的事件流（`sessions.get(id).snapshotEvents()`）：

- **工具输出字数**：`tool/result` 里所有 `text` 块的码点长度，按 `tool/call` 的 `name` 归到工具名下（调用 id 依次找 `message.callId`、`message.toolCallId`、`message.source.callId`）。
- **上下文占用**：最近一次 `request/context.contextWindow` 与最近一次 usage 的 `inputTokens + cacheReadTokens + cacheWriteTokens` 之比。
- **缓存命中**：`cacheRead ÷ (input + cacheRead + cacheWrite)`。
- **回合脚注**：按回合累加各 step 的 usage，同一 `(turn, step)` 的重写以最后一次为准。
- **超 8K 条目**：单条工具结果 ≥ 8192 字——这正是内置压缩器 `@deepseek-ai/dsh-compaction-tool-result-pruner` 的默认 `thresholdChars`，压缩时这类条目会被自动裁剪成头尾摘要。

插件**不**拦截工具结果、**不**改日志、**不**调用模型，也没有网络请求。它只做两件有副作用的事：把压缩请求填进输入框（**不自动发送**）、把报告放进剪贴板（都要你点）。

> 为什么不直接调 `/compact`：装了 billion-context（bili）的主机会把 `command-compact` 静态关掉——`/compact` 驱动的正是 bili 明确拒绝的宿主压缩路径。所以按钮改成把一句「让 AI 用 compress 压旧内容」填进输入框，压缩仍由模型按 acp 的规则执行。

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

A native dsh-go plugin that folds the current session's event log into a glance: context-window usage in the composer strip, a panel ranking tool output by tool with cache-hit rate and over-8192-char result count, per-turn in/out notes, and one-tap **compact** (fills a compression request into the composer) plus **copy report**. Local-only, read-only, no model calls.

## License

MIT
