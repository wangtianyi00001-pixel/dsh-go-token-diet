/**
 * dsh-token-diet — 给 dsh-go 的会话"称重"。
 *
 * 手机屏幕上最贵的不是字，是上下文：
 *   · 输入框上方的胶囊：一眼看到上下文占了百分之几；
 *   · 面板：谁在吃 token（按工具分）、缓存命中、超 8K 的条目；
 *   · 一键「压缩上下文」：把压缩请求填进输入框（上下文由 acp/bili 压缩器处理，工具输出超 8192 字的条目会被自动瘦身）；
 *   · 回合脚注：每个回合的入/出 token。
 *
 * 只读会话事件（session.snapshotEvents），不改任何日志，也不拦截工具结果。
 */

export const name = 'dsh-token-diet'

const TICK_MS = 3000
const CACHE_MS = 900
// @deepseek-ai/dsh-compaction-tool-result-pruner 的默认 thresholdChars。
const PRUNE_CHARS = 8192
const MAX_TOOLS = 6
const MAX_NOTES = 8

/** 最近一次渲染用的语言；面板动作拿不到 caps，用它复制报告。 */
let lastZh = true

/** 从宿主取服务；没注册或取不到都返回 undefined。 */
function service(ctx, key) {
  try {
    return typeof ctx.get === 'function' ? ctx.get(key, false) : undefined
  } catch {
    return undefined
  }
}

function num(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

/** 按码点算长度，中文一个字就是一，跟 "字" 的说法对得上。 */
function cpLength(text) {
  if (typeof text !== 'string' || text === '') return 0
  let count = 0
  for (const _ of text) count += 1
  return count
}

function emptyReport() {
  return {
    toolChars: 0,
    toolCount: 0,
    bigCount: 0,
    tools: [],
    input: 0,
    cacheRead: 0,
    cacheWrite: 0,
    output: 0,
    requests: 0,
    contextWindow: null,
    lastPrompt: null,
    turns: [],
  }
}

/** 一条工具结果里所有文本块的字数。 */
/** 工具结果里指向调用 id 的字段：不同版本分别放在 message.callId / toolCallId / source.callId。 */
function nameOfCall(message, callNames) {
  const ids = [message.callId, message.toolCallId, message.source && message.source.callId]
  for (const id of ids) {
    if (typeof id === 'string' && callNames.has(id)) return callNames.get(id)
  }
  return undefined
}

function textChars(content) {
  if (!Array.isArray(content)) return 0
  let chars = 0
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') chars += cpLength(block.text)
  }
  return chars
}

function streamUsage(stream) {
  if (!Array.isArray(stream)) return undefined
  let usage
  for (const item of stream) {
    const chunk = item && item.chunk
    if (chunk && chunk.type === 'usage' && chunk.usage) usage = chunk.usage
  }
  return usage
}

/**
 * 折叠一个会话的事件流。不会抛：脏事件直接跳过，面板不能因为一条怪日志整块空掉。
 * 用量按 (turn, step) 去重——重试会在同一 step 上再写一条，以最后一条为准。
 */
function foldSession(session) {
  const report = emptyReport()
  if (!session || typeof session.snapshotEvents !== 'function') return report
  let events
  try {
    events = session.snapshotEvents()
  } catch {
    return report
  }
  if (!Array.isArray(events)) return report

  const callNames = new Map()
  const perTool = new Map()
  const perStep = new Map()
  let lastKey

  for (const event of events) {
    if (!event || typeof event !== 'object') continue
    const data = event.data ?? {}
    try {
      if (event.type === 'tool/call') {
        if (typeof data.callId === 'string' && typeof data.name === 'string') callNames.set(data.callId, data.name)
        continue
      }
      if (event.type === 'tool/result') {
        const message = data.message ?? {}
        const chars = textChars(message.content)
        const tool = nameOfCall(message, callNames) ?? 'other'
        const entry = perTool.get(tool) ?? { name: tool, chars: 0, count: 0 }
        entry.chars += chars
        entry.count += 1
        perTool.set(tool, entry)
        report.toolChars += chars
        report.toolCount += 1
        if (chars >= PRUNE_CHARS) report.bigCount += 1
        continue
      }
      if (event.type === 'request/context') {
        const window = num(data.contextWindow)
        if (window > 0) report.contextWindow = window
        continue
      }
      if (event.type === 'assistant/message' || event.type === 'assistant/chunk' || event.type === 'assistant/attempt') {
        const usage = event.type === 'assistant/chunk'
          ? (data.chunk && data.chunk.type === 'usage' ? data.chunk.usage : undefined)
          : (data.usage ?? streamUsage(data.stream))
        if (!usage) continue
        const turn = data.turn
        const step = data.step
        if (!Number.isInteger(turn) || !Number.isInteger(step)) continue
        const key = turn + ':' + step
        perStep.set(key, {
          turn,
          input: num(usage.inputTokens ?? usage.uncachedInputTokens),
          cacheRead: num(usage.cacheReadTokens),
          cacheWrite: num(usage.cacheWriteTokens),
          output: num(usage.outputTokens),
        })
        lastKey = key
      }
    } catch {
      // 单条事件坏了不影响整份报告。
    }
  }

  const byTurn = new Map()
  for (const sample of perStep.values()) {
    report.input += sample.input
    report.cacheRead += sample.cacheRead
    report.cacheWrite += sample.cacheWrite
    report.output += sample.output
    report.requests += 1
    const turn = byTurn.get(sample.turn) ?? { turn: sample.turn, input: 0, output: 0 }
    turn.input += sample.input + sample.cacheRead + sample.cacheWrite
    turn.output += sample.output
    byTurn.set(sample.turn, turn)
  }
  report.turns = [...byTurn.values()].sort((a, b) => a.turn - b.turn)

  if (lastKey !== undefined) {
    const sample = perStep.get(lastKey)
    report.lastPrompt = sample.input + sample.cacheRead + sample.cacheWrite
  }

  report.tools = [...perTool.values()].sort((a, b) => b.chars - a.chars).slice(0, MAX_TOOLS)
  return report
}

const cache = { sessionId: null, at: 0, value: null }

function reportFor(ctx, sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return emptyReport()
  const now = Date.now()
  if (cache.sessionId === sessionId && cache.value && now - cache.at < CACHE_MS) return cache.value
  const sessions = service(ctx, 'sessions')
  let session
  try {
    session = sessions && typeof sessions.get === 'function' ? sessions.get(sessionId) : undefined
  } catch {
    session = undefined
  }
  const value = foldSession(session)
  cache.sessionId = sessionId
  cache.at = now
  cache.value = value
  return value
}

function trimZero(text) {
  return text.replace(/\.0$/, '')
}

function fmtBig(value) {
  const v = typeof value === 'number' && Number.isFinite(value) ? Math.max(0, value) : 0
  if (v >= 1e6) return trimZero((v / 1e6).toFixed(v >= 1e7 ? 0 : 1)) + 'M'
  if (v >= 1e3) return trimZero((v / 1e3).toFixed(v >= 1e4 ? 0 : 1)) + 'K'
  return String(Math.round(v))
}

function pctValue(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  return Math.min(100, Math.max(0, value))
}

function pctText(value) {
  const pct = pctValue(value)
  if (pct === null) return '—'
  return (pct >= 10 ? String(Math.round(pct)) : pct.toFixed(1)) + '%'
}

function toneFor(pct, bigCount) {
  if (pct !== null && pct >= 85) return 'bad'
  if (pct !== null && pct >= 60) return 'warn'
  if (bigCount > 0) return 'warn'
  return 'good'
}

function dataFor(report, zh) {
  const pct = report.contextWindow && report.lastPrompt !== null
    ? (report.lastPrompt / report.contextWindow) * 100
    : null
  const clamped = pctValue(pct)
  const promptBase = report.input + report.cacheRead + report.cacheWrite
  const hit = promptBase > 0 ? (report.cacheRead / promptBase) * 100 : null
  const tone = toneFor(clamped, report.bigCount)

  const ctxText = report.lastPrompt !== null && report.contextWindow
    ? fmtBig(report.lastPrompt) + ' / ' + fmtBig(report.contextWindow) + (hit === null ? '' : (zh ? ' · 命中 ' + Math.round(hit) + '%' : ' · hit ' + Math.round(hit) + '%'))
    : (zh ? '还没有请求' : 'No request yet')

  const rows = []
  const total = report.toolChars
  for (const tool of report.tools) {
    const share = total > 0 ? Math.round((tool.chars / total) * 100) : 0
    rows.push([tool.name, fmtBig(tool.chars), share + '%'])
  }
  if (rows.length === 0) rows.push([zh ? '（暂无工具输出）' : '(no tool output yet)', '—', '—'])

  const kv = [
    [zh ? '最近一次输入' : 'Last prompt', report.lastPrompt === null ? '—' : fmtBig(report.lastPrompt) + ' tok'],
    [zh ? '缓存读取' : 'Cache read', fmtBig(report.cacheRead) + ' tok'],
    [zh ? '模型输出' : 'Output', fmtBig(report.output) + ' tok'],
    [zh ? '计费请求' : 'Requests', fmtBig(report.requests) + (zh ? ' 次' : '')],
  ]

  const top = report.tools[0]
  const topShare = top && total > 0 ? Math.round((top.chars / total) * 100) : 0
  let advice
  let adviceTone = 'info'
  if (clamped !== null && clamped >= 80) {
    advice = zh
      ? '上下文已到 ' + Math.round(clamped) + '%，点「压缩上下文」把请求填进输入框再发送。'
      : 'Context at ' + Math.round(clamped) + '%, tap “Compact” to put the request in the composer.'
    adviceTone = 'warn'
  } else if (report.bigCount > 0) {
    advice = zh
      ? '有 ' + report.bigCount + ' 条工具输出超过 8192 字，压缩时会被自动瘦身。'
      : report.bigCount + ' tool result(s) exceed 8192 chars; compaction will prune them.'
    adviceTone = 'warn'
  } else if (top && topShare >= 50) {
    advice = zh
      ? '「' + top.name + '」占了 ' + topShare + '% 的工具输出，试试把多条命令合成一次。'
      : '“' + top.name + '” is ' + topShare + '% of tool output; batch commands into one call.'
    adviceTone = 'info'
  } else {
    advice = zh
      ? '目前很干净；工具输出超过 8192 字时，压缩会自动瘦身。'
      : 'All clean; compaction prunes tool results over 8192 chars.'
    adviceTone = 'good'
  }

  return {
    pct: clamped === null ? 0 : Math.round(clamped * 10) / 10,
    ctxText,
    ctxTone: tone,
    toolText: fmtBig(report.toolChars) + (zh ? ' 字' : ' chars'),
    toolCaption: report.toolCount === 0
      ? (zh ? '还没有工具输出' : 'No tool output yet')
      : report.toolCount + (zh ? ' 条 · 约 ' : ' calls · ~') + fmtBig(Math.round(report.toolChars / 3)) + ' tok',
    bigText: String(report.bigCount),
    bigTone: report.bigCount > 0 ? 'warn' : 'good',
    rows,
    kv,
    advice,
    adviceTone,
  }
}

function stripFor(report, zh) {
  const pct = report.contextWindow && report.lastPrompt !== null
    ? (report.lastPrompt / report.contextWindow) * 100
    : null
  let text
  if (pct !== null) {
    text = (zh ? '上下文 ' : 'ctx ') + pctText(pct)
  } else if (report.toolCount > 0) {
    text = (zh ? '工具 ' : 'tools ') + fmtBig(report.toolChars) + (zh ? '字' : 'c')
  } else {
    text = zh ? '暂无数据' : 'No data yet'
  }
  return { text: text.slice(0, 24), tone: toneFor(pctValue(pct), report.bigCount) }
}

function noteText(turn, zh) {
  return ((zh ? '入 ' : 'in ') + fmtBig(turn.input) + (zh ? ' · 出 ' : ' · out ') + fmtBig(turn.output)).slice(0, 16)
}

function reportText(report, zh) {
  const data = dataFor(report, zh)
  const lines = [
    zh ? 'Token 瘦身报告' : 'Token diet report',
    (zh ? '上下文：' : 'Context: ') + data.ctxText,
    (zh ? '工具输出：' : 'Tool output: ') + data.toolText + (zh ? '，' + report.toolCount + ' 条' : ', ' + report.toolCount + ' results'),
  ]
  for (const tool of report.tools) {
    const share = report.toolChars > 0 ? Math.round((tool.chars / report.toolChars) * 100) : 0
    lines.push('· ' + tool.name + ': ' + fmtBig(tool.chars) + (zh ? ' 字（' + share + '%）' : ' chars (' + share + '%)'))
  }
  lines.push((zh ? '建议：' : 'Advice: ') + data.advice)
  return lines.join('\n')
}

function zhOf(caps) {
  const locale = caps && typeof caps.locale === 'string' ? caps.locale.toLowerCase() : ''
  return locale.startsWith('zh')
}

function panelView(zh) {
  const t = (zhText, enText) => (zh ? zhText : enText)
  return {
    type: 'stack',
    children: [
      {
        type: 'progress',
        label: t('上下文占用', 'Context used'),
        value: { $: 'data.pct' },
        max: 100,
        caption: { $: 'data.ctxText' },
        tone: { $: 'data.ctxTone' },
      },
      {
        type: 'row',
        children: [
          {
            type: 'metric',
            label: t('工具输出', 'Tool output'),
            value: { $: 'data.toolText' },
            caption: { $: 'data.toolCaption' },
          },
          {
            type: 'metric',
            label: t('超 8K 条目', 'Over 8K'),
            value: { $: 'data.bigText' },
            tone: { $: 'data.bigTone' },
            caption: t('压缩时自动瘦身', 'pruned on compact'),
          },
        ],
      },
      {
        type: 'table',
        columns: t(['工具', '输出', '占比'], ['Tool', 'Chars', 'Share']),
        rows: { $: 'data.rows' },
      },
      { type: 'keyValue', items: { $: 'data.kv' } },
      { type: 'callout', text: { $: 'data.advice' }, tone: { $: 'data.adviceTone' } },
      {
        type: 'actions',
        items: [
          { label: t('压缩上下文', 'Compact'), action: 'compact', icon: 'archive', style: 'primary' },
          { label: t('复制报告', 'Copy report'), action: 'copy', icon: 'copy' },
        ],
      },
    ],
  }
}

export function apply(ctx) {
  ctx.inject(['dshGo'], (ctx) => {
    const dshGo = ctx.dshGo

    // 胶囊：上下文占用百分比（没法开面板时不至于空白）。
    dshGo.strip('diet-strip', (scope, emit, caps) => {
      const zh = zhOf(caps)
      const push = () => {
        const strip = stripFor(reportFor(ctx, scope.sessionId), zh)
        emit({ text: strip.text, icon: 'chart', tone: strip.tone })
      }
      push()
      const timer = setInterval(push, TICK_MS)
      return () => clearInterval(timer)
    })

    // 面板：进度条 + 工具排行 + 用量 + 两条动作。
    dshGo.panel('diet', {
      view: (scope, caps) => {
        const zh = zhOf(caps)
        lastZh = zh
        return panelView(zh)
      },
      data: (scope, emit, caps) => {
        const zh = zhOf(caps)
        lastZh = zh
        const push = () => emit(dataFor(reportFor(ctx, scope.sessionId), zh))
        push()
        const timer = setInterval(push, TICK_MS)
        return () => clearInterval(timer)
      },
      actions: {
        compact: () => ({
          insert: lastZh
            ? '帮我把上下文压缩一下：先看 acp_status 里还能压的区间，再用 compress 把最旧的能压区间压掉。'
            : 'Compact my context: check acp_status for open ranges, then compress the oldest foldable one.',
          toast: lastZh ? '已填进输入框，点发送即可' : 'Filled into the composer — tap send',
        }),
        copy: (scope) => ({
          copy: reportText(reportFor(ctx, scope.sessionId), lastZh),
          toast: lastZh ? '报告已复制' : 'Report copied',
        }),
      },
    })

    // 回合脚注：最近几个回合的入/出 token。
    dshGo.turnNote('diet-note', (scope, emit, caps) => {
      const zh = zhOf(caps)
      const push = () => {
        const report = reportFor(ctx, scope.sessionId)
        const notes = {}
        for (const turn of report.turns.slice(-MAX_NOTES)) {
          notes[String(turn.turn)] = { text: noteText(turn, zh), tone: 'info' }
        }
        emit(notes)
      }
      push()
      const timer = setInterval(push, TICK_MS)
      return () => clearInterval(timer)
    })
  })
}

export default apply
