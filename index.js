/**
 * dsh-token-diet — 给 dsh-go 的会话"称重"。
 *
 * 手机屏幕上最贵的不是字，是上下文：
 *   · 输入框上方的胶囊：一眼看到上下文占了百分之几；
 *   · 面板：谁在吃 token（按工具分）、缓存命中、超 8K 的条目；
 *   · 一键「压缩」：插件自己通过 bili 的本地插件桥调 compress，真的折叠掉最旧的区间（不用再手动发送）；
 *   · 回合脚注：每个回合的入/出 token。
 *
 * 只读会话事件（session.snapshotEvents），不改任何日志，也不拦截工具结果。
 */

import http from 'node:http'
import { appendFileSync } from 'node:fs'

const DBG_LOG = '/tmp/dsh-token-diet.log'
/** 调试日志：插件跑在宿主进程里，写到固定文件，出问题时直接看。 */
function dbg(message) {
  try {
    appendFileSync(DBG_LOG, new Date().toISOString() + ' ' + message + '\n')
  } catch {
    /* 日志失败不能影响功能 */
  }
}

export const name = 'dsh-token-diet'

const TICK_MS = 3000
const CACHE_MS = 900
// @deepseek-ai/dsh-compaction-tool-result-pruner 的默认 thresholdChars。
const PRUNE_CHARS = 8192
const MAX_TOOLS = 6
const MAX_NOTES = 8
// bili 的端口区起点；同一台机器上可能有多个实例，逐个探 /__bili/health。
const BILI_PORT_START = 18787
const BILI_PORT_SPAN = 12
const BILI_PROBE_MS = 700
const BILI_CALL_MS = 55_000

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
    reqs: [],
    skippedToolCount: 0,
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

  // 被压缩替换掉的节点还在 append-only 日志里，但它们已经不在模型可见的上下文里了。
  const shadowedSeqs = new Set()
  for (const event of events) {
    if (!event || typeof event !== 'object') continue
    if (event.surfaceOp && event.surfaceOp !== 'append') {
      const sources = event.data && Array.isArray(event.data.sources) ? event.data.sources : []
      for (const seq of sources) if (typeof seq === 'number') shadowedSeqs.add(seq)
    }
  }

  const callNames = new Map()
  const perTool = new Map()
  const perStep = new Map()
  const order = []
  let pendingToolChars = 0
  let prevOutput = 0
  let lastKey

  for (const [index, event] of events.entries()) {
    if (!event || typeof event !== 'object') continue
    const data = event.data ?? {}
    try {
      if (event.type === 'tool/call') {
        if (typeof data.callId === 'string' && typeof data.name === 'string') callNames.set(data.callId, data.name)
        continue
      }
      if (event.type === 'tool/result') {
        if (shadowedSeqs.has(index)) {
          report.skippedToolCount += 1
          continue
        }
        const message = data.message ?? {}
        const chars = textChars(message.content)
        const tool = nameOfCall(message, callNames) ?? 'other'
        const entry = perTool.get(tool) ?? { name: tool, chars: 0, count: 0 }
        entry.chars += chars
        entry.count += 1
        perTool.set(tool, entry)
        report.toolChars += chars
        report.toolCount += 1
        pendingToolChars += chars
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
        const sample = {
          turn,
          step,
          input: num(usage.inputTokens ?? usage.uncachedInputTokens),
          cacheRead: num(usage.cacheReadTokens),
          cacheWrite: num(usage.cacheWriteTokens),
          output: num(usage.outputTokens),
          // 这次请求之前新追加的工具结果：未缓存 token 的主要来源之一。
          toolChars: pendingToolChars,
          prevOutput,
        }
        if (!perStep.has(key)) order.push(key)
        perStep.set(key, sample)
        pendingToolChars = 0
        prevOutput = num(usage.outputTokens)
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
  report.reqs = order.map((key) => perStep.get(key)).filter(Boolean)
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

function zhClockSuffix() {
  return lastZh ? ' 折 1 段' : ' folded 1'
}

// 宿主可能把插件 apply 多次（日志里见过 19 次），同一用途的定时器只保留最新的一个。
const slotTimers = new Map()
function slotTimer(slot, fn, ms) {
  const old = slotTimers.get(slot)
  if (old) clearInterval(old)
  const timer = setInterval(fn, ms)
  slotTimers.set(slot, timer)
  return timer
}

function autoLabel(zh) {
  return autoOn ? (zh ? '开 · 每 90 秒巡检' : 'on · every 90 s') : (zh ? '关 · 只能手动压' : 'off · manual only')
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

  // 每次请求的未缓存增量：这一轮"新做出来的内容"要按全价付一次。
  const reqs = Array.isArray(report.reqs) ? report.reqs : []
  const tail = reqs.slice(-8)
  const uncat = tail.map((r) => 'T' + r.turn + '.' + r.step)
  const unvals = tail.map((r) => r.input)
  const reqRows = tail.map((r) => {
    const fresh = Math.round(r.prevOutput + r.toolChars / 3)
    return [
      'T' + r.turn + '.' + r.step,
      fmtBig(r.input) + ' tok',
      fresh > 0 ? '~' + fmtBig(fresh) + ' tok' : '—',
    ]
  })
  const uncachedList = reqs.slice(-12)
  const uncachedAvg = uncachedList.length
    ? Math.round(uncachedList.reduce((sum, r) => sum + r.input, 0) / uncachedList.length)
    : null
  const worst = uncachedList.reduce((best, r) => (!best || r.input > best.input ? r : best), null)
  // 新内容很少但未缓存很多 → 多半是历史改写或工具面变化把前缀打断了。
  // 只看最近 3 次：很早以前的那次重算不该天天报警。
  const suspicious = reqs.slice(-3).find((r) => {
    const predicted = r.prevOutput + r.toolChars / 3
    return r.input > 4000 && r.input > predicted * 4
  })
  const breakNoteText = suspicious
    ? (zh
        ? 'T' + suspicious.turn + '.' + suspicious.step + ' 未缓存 ' + fmtBig(suspicious.input) + ' tok，但新内容只有约 ' + fmtBig(Math.round(suspicious.prevOutput + suspicious.toolChars / 3)) + ' tok——那次多半是历史被改写或工具面变了。'
        : 'T' + suspicious.turn + '.' + suspicious.step + ' billed ' + fmtBig(suspicious.input) + ' uncached but only ~' + fmtBig(Math.round(suspicious.prevOutput + suspicious.toolChars / 3)) + ' tokens were new - likely a history rewrite or tool-set change.')
    : ''

  const kv = [
    [zh ? '当前上下文' : 'Live context', biliInfo.breakdown || (report.lastPrompt === null ? (zh ? '下一轮请求后刷新' : 'refreshes after next turn') : fmtBig(report.lastPrompt) + ' tok' + (zh ? '（宿主用量）' : ' (host usage)'))],
    [zh ? '已折叠块' : 'Folded blocks', biliInfo.blocks || '—'],
    [zh ? '上游计费输入' : 'Billed input', biliInfo.billed || '—'],
    [zh ? '最近一次输入' : 'Last prompt', report.lastPrompt === null ? '—' : fmtBig(report.lastPrompt) + ' tok'],
    [zh ? '缓存读取' : 'Cache read', fmtBig(report.cacheRead) + ' tok'],
    [zh ? '模型输出' : 'Output', fmtBig(report.output) + ' tok'],
    [zh ? '计费请求' : 'Requests', fmtBig(report.requests) + (zh ? ' 次' : '')],
    [zh ? '平均未缓存' : 'Avg uncached', uncachedAvg === null ? '—' : fmtBig(uncachedAvg) + ' tok'],
    [zh ? '最贵一次' : 'Worst request', worst ? 'T' + worst.turn + '.' + worst.step + ' · ' + fmtBig(worst.input) + ' tok' : '—'],
    [zh ? '自动折叠' : 'Auto fold', autoLabel(zh)],
    [zh ? '上次自动折叠' : 'Last auto fold', autoLastText || (zh ? '还没触发' : 'not yet')],
  ]

  const top = report.tools[0]
  const topShare = top && total > 0 ? Math.round((top.chars / total) * 100) : 0
  let advice
  let adviceTone = 'info'
  if (lastAction && Date.now() - lastAction.at < 120_000) {
    advice = lastAction.text
    adviceTone = lastAction.tone
  } else if (breakNoteText) {
    advice = breakNoteText
    adviceTone = 'warn'
  } else if (clamped !== null && clamped >= 80) {
    advice = zh
      ? '上下文已到 ' + Math.round(clamped) + '%，点「压缩」直接折叠最旧的区间。'
      : 'Context at ' + Math.round(clamped) + '%; tap “Compact” to fold the oldest ranges.'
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
    autoLabel: zh ? '自动折叠：' + (autoOn ? '开' : '关') : 'Auto fold: ' + (autoOn ? 'on' : 'off'),
    uncat,
    unvals,
    reqRows,
    uncachedAvg: uncachedAvg === null
      ? (zh ? '—' : '—')
      : fmtBig(uncachedAvg) + ' tok',
    worstText: worst
      ? 'T' + worst.turn + '.' + worst.step + ' · ' + fmtBig(worst.input) + ' tok'
      : (zh ? '—' : '—'),
    breakNote: breakNoteText,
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

/** 本地 HTTP 请求（走 node:http，不依赖 fetch），带超时；返回 { status, body }。 */
function httpJson(url, init, timeoutMs) {
  const target = new URL(url)
  const init2 = init || {}
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: target.hostname,
        port: target.port || 80,
        path: target.pathname + target.search,
        method: init2.method || 'GET',
        headers: init2.headers || {},
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = []
        res.on('data', (chunk) => chunks.push(chunk))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          let body = null
          try {
            body = text ? JSON.parse(text) : null
          } catch {
            body = { raw: text }
          }
          resolve({ status: res.statusCode, body })
        })
      },
    )
    req.on('timeout', () => req.destroy(new Error('timeout')))
    req.on('error', reject)
    if (init2.body) req.write(init2.body)
    req.end()
  })
}

const biliState = { origin: null, at: 0 }
let inflight = false
// apply 拿到的宿主 ctx：没装 bili 时靠它取 agents / compaction 服务。
let pluginCtx = null
let leanAt = 0

// 自动折叠：宿主里没有 autoFold（那要外部代理链），由插件自己定时折叠。
const AUTO_TICK_MS = 90_000      // 每 90 秒看一次
const AUTO_MIN_PCT = 15          // 上下文超过 15% 才动手
const AUTO_GAP_MS = 8 * 60_000   // 两次自动折叠至少隔 8 分钟
const AUTO_MAX_FOLD = 1          // 一次只折最旧的 1 段，别让缓存整段失效
let autoOn = true
let autoAt = 0
let autoSession = null
let autoTimer = null
let autoFolds = 0
// 动作刚做完的提示要能压住面板每 3 秒一次的重算，否则会闪一下就被覆盖。
let lastAction = null
// bili 那边的「模型真正看到的上下文构成」：DSH 日志里看不到折叠，只能问 daemon。
const biliInfo = { at: 0, breakdown: '', total: '', blocks: '', billed: '' }

const CAT_LABELS = { sysprompt: ['系统', 'sys'], tool: ['工具', 'tool'], text: ['文本', 'text'], code: ['代码', 'code'], summaries: ['摘要', 'sum'] }

async function refreshBiliInfo() {
  if (!autoSession) return
  const now = Date.now()
  if (now - biliInfo.at < 15_000) return
  biliInfo.at = now
  const body = await biliStatus(autoSession)
  if (body.error) {
    dbg('bili: ' + String(body.error).slice(0, 90))
    return
  }
  const view = body.contextView && typeof body.contextView === 'object' ? body.contextView : {}
  const cats = Array.isArray(view.categories) ? view.categories : []
  if (cats.length === 0) {
    // 请求进行中时 bili 只回半份状态（没有 contextView）。保留上一次的好数据，3 秒后重试。
    biliInfo.at = now - 12_000
    dbg('bili: partial, keep last')
    return
  }
  if (cats.length > 0) {
    const parts = []
    for (const c of cats) {
      const label = CAT_LABELS[c && c.key] || [String((c && c.key) || '?'), String((c && c.key) || '?')]
      parts.push(label[0] + ' ' + fmtBig(Number(c.tokens) || 0))
    }
    biliInfo.breakdown = parts.join(' · ')
    const total = view.anchor && Number(view.anchor.tokens) > 0 ? Number(view.anchor.tokens) : Number(body.contextTokens) || 0
    biliInfo.total = total > 0 ? '共 ' + fmtBig(total) + ' tok' : ''
  }
  const blocks = Array.isArray(body.blocks) ? body.blocks.filter((b) => b && b.active) : []
  const sumTok = cats.find((c) => c && c.key === 'summaries')
  if (blocks.length > 0 || sumTok) {
    biliInfo.blocks = blocks.length + ' 块 · 摘要 ' + fmtBig(sumTok ? Number(sumTok.tokens) || 0 : 0)
  }
  if (Number(body.contextTokens) > 0) biliInfo.billed = fmtBig(Number(body.contextTokens)) + ' tok'
  dbg('bili: ' + (view.scale || '-') + ' ' + biliInfo.breakdown.slice(0, 80))
}
let autoLastText = ''
let toggleAt = 0

/** 探测本机 bili 插件桥的地址；探不到返回 null。刚重启时 bili 可能还没监听，所以轮询几轮。 */
async function biliOrigin(force) {
  if (process.env.DSH_TOKEN_DIET_OFFLINE === '1') return null
  if (!force && biliState.origin && Date.now() - biliState.at < 30_000) return biliState.origin
  dbg('probe: start')
  const deadline = Date.now() + 12_000
  for (let round = 0; round < 6 && Date.now() < deadline; round++) {
    for (let i = 0; i < BILI_PORT_SPAN; i++) {
      const origin = 'http://127.0.0.1:' + (BILI_PORT_START + i)
      try {
        const { body } = await httpJson(origin + '/__bili/health', {}, BILI_PROBE_MS)
        if (body && typeof body === 'object') {
          dbg('probe: found ' + origin)
          biliState.origin = origin
          biliState.at = Date.now()
          return origin
        }
      } catch {
        /* 这个端口没人应答，继续探下一个 */
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 400))
  }
  dbg('probe: all ports dead')
  biliState.origin = null
  biliState.at = Date.now()
  return null
}

/** 经 bili 的 /__bili/plugin/tool 调一个工具；返回解析后的 JSON。 */
async function biliTool(tool, args, conversationId) {
  let origin = await biliOrigin(false)
  if (!origin) origin = await biliOrigin(true)
  if (!origin) return { error: 'bili 未响应' }
  const payload = { tool, args: args || {} }
  // 同一台机器上常有好几个会话在跑，不带 id 时 bili 会拒绝路由；宿主会话 id 就是它的 conversationId。
  if (conversationId) payload.conversationId = conversationId
  try {
    const { body } = await httpJson(
      origin + '/__bili/plugin/tool',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      },
      BILI_CALL_MS,
    )
    if (!body || typeof body !== 'object') {
      dbg('tool ' + tool + ': non-object body')
      biliState.origin = null
      return { error: 'bili 返回异常' }
    }
    dbg('tool ' + tool + ': ok=' + String(body.ok) + ' outcome=' + String(body.outcome || '-') + (body.error ? ' error=' + body.error : ''))
    return body
  } catch (err) {
    const message = err && err.message ? err.message : String(err)
    dbg('tool ' + tool + ' failed: ' + message)
    biliState.origin = null
    return { error: message }
  }
}

/** 结构化状态：比 acp_status 的文本稳，请求进行中也能拿到真实构成。 */
async function biliStatus(sessionId) {
  let origin = biliState.origin || (await biliOrigin(false)) || (await biliOrigin(true))
  if (!origin) return { error: 'bili 未响应' }
  try {
    const { status, body } = await httpJson(
      origin + '/__bili/plugin/status?conversationId=' + encodeURIComponent(String(sessionId || '')),
      { method: 'GET' },
      BILI_CALL_MS,
    )
    if (status !== 200 || !body || typeof body !== 'object') return { error: 'status ' + status }
    if (body.ok === false) return { error: String(body.error || 'bili status error') }
    return body
  } catch (err) {
    const message = err && err.message ? err.message : String(err)
    dbg('status failed: ' + message)
    biliState.origin = null
    return { error: message }
  }
}

/** status 里的可压区间。 */
function statusRanges(body) {
  const list = body && Array.isArray(body.compressibleRanges) ? body.compressibleRanges : []
  return list
    .filter((r) => r && typeof r.startRef === 'string' && typeof r.endRef === 'string')
    .map((r) => ({ startId: r.startRef, endId: r.endRef }))
}

/** 从 acp_status 文本里抓出「Compressible ranges」段落中的 mNNNNN–mNNNNN。 */
export function parseRanges(text) {
  if (typeof text !== 'string') return []
  const at = text.indexOf('Compressible ranges')
  if (at < 0) return []
  const tail = text.slice(at)
  const out = []
  const seen = new Set()
  const re = /m(\d{5})\s*[–\-—−]\s*m(\d{5})/g
  let m
  while ((m = re.exec(tail)) !== null) {
    const startId = 'm' + m[1]
    const endId = 'm' + m[2]
    const key = startId + endId
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ startId, endId })
  }
  return out
}

/** 一键压缩：问 bili 有哪些可压区间，再让它自己折叠（摘要走外部摘要链）。 */
export async function compressNow(zh, signal, sessionId) {
  const failText = zh
    ? '帮我把上下文压缩一下：先看 acp_status 里还能压的区间，再用 compress 把最旧的能压区间压掉。'
    : 'Compact my context: check acp_status for open ranges, then compress the oldest foldable one.'

  dbg('compact: start session=' + String(sessionId || '-'))
  const st = await biliStatus(sessionId)
  if (st.error) {
    dbg('compact: status error ' + st.error)
    // 没 bili 也不该瘫：先试宿主压缩（/compact 同一条路径），真折叠，只是摘要用主模型写。
    const host = await hostCompact(sessionId, signal)
    if (host && host.ok) {
      leanAt = Date.now()
      dbg('compact: host compaction ok')
      return {
        toast: zh ? '已用宿主压缩折好（bili 不在）' : 'Compacted by the host (no bili)',
        patch: {
          advice: zh ? 'bili 没响应，已改用宿主压缩折叠了一轮。' : 'bili unreachable; host compaction folded a round instead.',
          adviceTone: 'good',
        },
      }
    }
    if (host && host.aborted) return {}
    const why = String(st.error).replace(/\s+/g, ' ').slice(0, 60)
    const hostWhy = host && host.error ? String(host.error).slice(0, 60) : '宿主压缩不可用'
    dbg('compact: host failed ' + hostWhy)
    return {
      insert: failText,
      toast: zh ? '没连上 bili，已填进输入框' : 'bili unreachable — filled the composer',
      patch: {
        advice: (zh ? '连不上 bili：' : 'bili unreachable: ') + why + ' · ' + (zh ? '宿主压缩：' : 'host compaction: ') + hostWhy,
        adviceTone: 'bad',
      },
    }
  }
  if (signal && signal.aborted) return {}

  const ranges = statusRanges(st)
  dbg('compact: ranges=' + ranges.length + ' ' + JSON.stringify(ranges.slice(0, 3)))
  if (ranges.length === 0) {
    leanAt = Date.now()
    return {
      toast: zh ? '已经没有可压区间' : 'Nothing left to compress',
      patch: {
        advice: zh ? '上下文已经很紧凑，没有可折叠的区间。' : 'Context is already lean; no foldable ranges.',
        adviceTone: 'good',
      },
    }
  }

  // 一次只折最旧的一段：bili 的延时动作上限 60 秒，多段并行很容易超时。
  const take = ranges.slice(0, 1)
  const out = await biliTool('compress', { content: JSON.stringify(take) }, sessionId)
  const text = typeof out.result === 'string' ? out.result : out.error || ''
  const flat = text.replace(/\s+/g, ' ').trim()
  const failed = out.outcome === 'refused' || /FAILED|cannot|refuse/i.test(flat)
  if (failed || !flat) {
    return {
      toast: zh ? '压缩没成功，看面板提示' : 'Compression failed — see the panel',
      patch: {
        advice: (zh ? '压缩失败：' : 'Compression failed: ') + flat.slice(0, 80),
        adviceTone: 'bad',
      },
    }
  }

  dbg('compact: compress result ' + flat.slice(0, 160))
  const saved = /~(\d+) tokens saved/.exec(flat)
  const blocks = /(\d+) block/.exec(flat)
  const n = blocks ? Number(blocks[1]) : take.length
  const tok = saved ? Number(saved[1]) : 0
  return {
    toast: zh
      ? '已压 ' + n + ' 段' + (tok ? ' · 省 ' + fmtBig(tok) + ' tok' : '')
      : 'Compressed ' + n + (tok ? ' · saved ' + fmtBig(tok) + ' tok' : ''),
    patch: {
      advice: zh ? '刚压完，面板数字 3 秒内刷新。' : 'Compressed; numbers refresh within 3 s.',
      adviceTone: 'good',
    },
  }
}

/** 没装 bili 时退回宿主自己的压缩：和 /compact 命令走同一个 ctx.compaction.compactNow。 */
async function hostCompact(sessionId, signal) {
  const ctx = pluginCtx
  if (!ctx) return { error: 'no-ctx' }
  const compaction = service(ctx, 'compaction')
  if (!compaction || typeof compaction.compactNow !== 'function') return { error: '宿主没有压缩服务' }
  const agents = service(ctx, 'agents')
  const agent = agents && typeof agents.get === 'function' ? agents.get(sessionId) : undefined
  if (!agent) return { error: '找不到这个会话的 agent' }
  if (signal && signal.aborted) return { aborted: true }
  const own = new AbortController()
  const relay = () => own.abort()
  if (signal) signal.addEventListener('abort', relay, { once: true })
  try {
    await compaction.compactNow(agent, own.signal, 'token-diet-compact')
    return { ok: true }
  } catch (err) {
    const code = err && typeof err.code === 'string' ? err.code : ''
    const message = err && err.message ? String(err.message) : 'unknown'
    return { error: code ? code + ': ' + message : message }
  } finally {
    if (signal) signal.removeEventListener('abort', relay)
  }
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
            label: t('工具输出（累计）', 'Tool output (all)'),
            value: { $: 'data.toolText' },
            caption: { $: 'data.toolCaption' },
          },
          {
            type: 'metric',
            label: t('超 8K（累计）', 'Over 8K (all)'),
            value: { $: 'data.bigText' },
            tone: { $: 'data.bigTone' },
            caption: t('本会话累计 · 含已折叠', 'whole session · incl. folded'),
          },
        ],
      },
      {
        type: 'table',
        columns: t(['工具', '输出', '占比'], ['Tool', 'Chars', 'Share']),
        rows: { $: 'data.rows' },
      },
      { type: 'keyValue', items: { $: 'data.kv' } },
      {
        type: 'chart',
        kind: 'bar',
        categories: { $: 'data.uncat' },
        series: [{ name: t('未缓存', 'uncached'), values: { $: 'data.unvals' } }],
        unit: 'tok',
        caption: t('每次请求新付全价的 token（最近 8 次）', 'Tokens billed at full price per request (last 8)'),
      },
      {
        type: 'table',
        columns: t(['回合', '未缓存', '其中新内容'], ['Step', 'Uncached', 'New content']),
        rows: { $: 'data.reqRows' },
      },
      { type: 'callout', text: { $: 'data.advice' }, tone: { $: 'data.adviceTone' } },
      {
        type: 'actions',
        items: [
          { label: t('一键压缩', 'Compact'), action: 'compact', icon: 'archive', style: 'primary' },
          { label: { $: 'data.autoLabel' }, action: 'auto', icon: 'bolt' },
          { label: t('复制报告', 'Copy report'), action: 'copy', icon: 'copy' },
        ],
      },
    ],
  }
}

export function apply(ctx) {
  pluginCtx = ctx
  dbg('plugin loaded 2.6.0')
  ctx.inject(['dshGo'], (ctx) => {
    const dshGo = ctx.dshGo

    // 胶囊：上下文占用百分比（没法开面板时不至于空白）。
    dshGo.strip('diet-strip', (scope, emit, caps) => {
      const zh = zhOf(caps)
      autoSession = scope.sessionId
      const push = () => {
        const strip = stripFor(reportFor(ctx, scope.sessionId), zh)
        emit({ text: strip.text, icon: 'chart', tone: strip.tone })
      }
      push()
      const timer = slotTimer('strip', push, TICK_MS)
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
        autoSession = scope.sessionId
        const push = () => {
          const report = reportFor(ctx, scope.sessionId)
          void refreshBiliInfo()
          emit(dataFor(report, zh))
        }
        push()
        const timer = slotTimer('panel', push, TICK_MS)
        return () => clearInterval(timer)
      },
      actions: {
        // 一键压缩：真去调 bili 的 compress（外部摘要链），不用再手动发送。
        compact: (scope) => {
          // 连点两下时不要再起一个任务：直接回一句，避免「正在压缩」的横幅叠着不走。
          if (inflight) return { toast: lastZh ? '正在压缩，稍等' : 'Compressing, one moment' }
          // 刚查过没可压区间时也快速回，不弹延时横幅。
          if (leanAt && Date.now() - leanAt < 15_000) {
            return { toast: lastZh ? '刚刚查过：没有可压区间' : 'Just checked — nothing to fold' }
          }
          inflight = true
          return {
            pending: { label: lastZh ? '正在压缩' : 'Compressing', timeoutMs: 55_000 },
            result: async (signal) => {
              try {
                const res = await compressNow(lastZh, signal, scope.sessionId)
                if (res && res.patch && typeof res.patch.advice === 'string' && res.patch.advice) {
                  lastAction = { text: res.patch.advice, tone: res.patch.adviceTone || 'info', at: Date.now() }
                }
                return res
              } finally {
                inflight = false
              }
            },
          }
        },
        copy: (scope) => ({
          copy: reportText(reportFor(ctx, scope.sessionId), lastZh),
          toast: lastZh ? '报告已复制' : 'Report copied',
        }),
        auto: () => {
          // App 有时一次点按会调两遍（面板被重复注册），600ms 内的第二次当噪声丢掉。
          const now = Date.now()
          if (now - toggleAt < 600) return {}
          toggleAt = now
          autoOn = !autoOn
          autoAt = 0
          dbg('auto: ' + (autoOn ? 'on' : 'off'))
          return {
            toast: autoOn ? '自动折叠已开 · 超 15% 才动手' : '自动折叠已关 · 只能手动压',
            patch: { autoLabel: '自动折叠：' + (autoOn ? '开' : '关') },
          }
        },
      },
    })

    // 自动折叠：上下文超过阈值、且 bili 那边确实有可压区间时，自己折最旧的 1 段。
    const autoFold = async () => {
      if (!autoOn || inflight || !autoSession) return
      const now = Date.now()
      if (now - autoAt < AUTO_GAP_MS) return
      const report = reportFor(ctx, autoSession)
      if (!report || report.lastPrompt === null || !report.contextWindow) return
      const pct = (report.lastPrompt / report.contextWindow) * 100
      if (pct < AUTO_MIN_PCT) return
      inflight = true
      try {
        const st = await biliStatus(autoSession)
        if (st.error) {
          dbg('auto: status failed ' + String(st.error).slice(0, 80) + ', host fallback')
          const host = await hostCompact(autoSession, null)
          if (host && host.ok) {
            autoAt = Date.now()
            autoFolds += 1
            const clock = new Date()
            autoLastText = String(clock.getHours()).padStart(2, '0') + ':' + String(clock.getMinutes()).padStart(2, '0')
              + zhClockSuffix() + ' · 宿主'
            leanAt = 0
            lastAction = {
              text: lastZh ? '自动折叠用宿主压缩折了一轮（bili 不在）。' : 'Auto fold: host compaction folded a round (no bili).',
              tone: 'good',
              at: Date.now(),
            }
          } else {
            dbg('auto: host failed ' + String(host && host.error).slice(0, 80))
          }
          return
        }
        const ranges = statusRanges(st)
        if (ranges.length === 0) {
          leanAt = Date.now()
          return
        }
        const take = ranges.slice(0, AUTO_MAX_FOLD)
        dbg('auto: pct=' + Math.round(pct) + ' fold ' + JSON.stringify(take))
        const out = await biliTool('compress', { content: JSON.stringify(take) }, autoSession)
        const flat = String(typeof out.result === 'string' ? out.result : out.error || '').replace(/\s+/g, ' ').slice(0, 120)
        dbg('auto: result ' + flat)
        if (!out.error && !/FAILED|cannot|refuse/i.test(flat)) {
          autoAt = Date.now()
          autoFolds += 1
          const saved = /~?(\d+)\s*(?:K )?tokens? saved/i.exec(flat)
          const clock = new Date()
          autoLastText = String(clock.getHours()).padStart(2, '0') + ':' + String(clock.getMinutes()).padStart(2, '0')
            + (zhClockSuffix())
            + (saved ? ' · 省 ' + saved[1] : '')
          leanAt = 0
          lastAction = {
            text: lastZh ? '自动折叠刚折了 1 段（' + autoLastText + '）。' : 'Auto fold: folded 1 range (' + autoLastText + ').',
            tone: 'good',
            at: Date.now(),
          }
        }
      } catch (err) {
        dbg('auto: error ' + String(err && err.message).slice(0, 80))
      } finally {
        inflight = false
      }
    }
    // 插件可能被宿主重复 apply（日志里见过 19 次），定时器只能有一个。
    autoTimer = slotTimer('auto', () => { void autoFold() }, AUTO_TICK_MS)
    if (typeof ctx.effect === 'function') ctx.effect(() => () => { if (autoTimer) clearInterval(autoTimer) })
    dbg('auto: timer on, every ' + AUTO_TICK_MS + 'ms')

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
      const timer = slotTimer('note', push, TICK_MS)
      return () => clearInterval(timer)
    })
  })
}

export default apply
