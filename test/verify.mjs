// 用官方测试器（kit/lib/testing.js）跑一遍真实注册路径：
// 不是自己造 ctx，而是让 createTestHost 当作 DSH + dsh-go 桥接。
import assert from 'node:assert/strict'
import { createTestHost } from '/root/.dsh/skills/dsh-go-plugin/kit/lib/testing.js'
import { apply, name } from '../lib/index.js'

const big = 'x'.repeat(9000)
const events = [
  { type: 'request/context', data: { contextWindow: 4000, model: 'deepseek-chat', provider: 'deepseek' } },
  { type: 'tool/call', data: { turn: 1, step: 1, callId: 'c1', name: 'bash', arguments: '{}' } },
  // 真实日志里 id 在 message.toolCallId / message.source.callId，不在 message.callId。
  { type: 'tool/result', data: { turn: 1, step: 1, message: { toolCallId: 'c1', source: { kind: 'tool', callId: 'c1' }, content: [{ type: 'text', text: big }] } } },
  { type: 'tool/call', data: { turn: 1, step: 2, callId: 'c2', name: 'read', arguments: '{}' } },
  { type: 'tool/result', data: { turn: 1, step: 2, message: { callId: 'c2', content: [{ type: 'text', text: 'y'.repeat(3000) }] } } },
  { type: 'assistant/message', data: { turn: 1, step: 1, usage: { inputTokens: 100, cacheReadTokens: 1000, outputTokens: 50 } } },
]

const session = { snapshotEvents: () => events }
const host = createTestHost({
  dir: new URL('..', import.meta.url).pathname,
  services: { sessions: { get: (id) => (id === 's1' ? session : undefined) } },
})

assert.equal(name, 'dsh-token-diet')
apply(host.ctx)

// 1. 清单声明的三个面都注册上了
const regs = host.registrations()
assert.deepEqual(regs.strips, ['diet-strip'])
assert.deepEqual(regs.panels, ['diet'])
assert.deepEqual(regs.notes, ['diet-note'])

// 2. 胶囊：上下文 27.5% → 28%
const strip = host.subscribe('diet-strip', { sessionId: 's1' })
assert.equal(strip.errors.length, 0, strip.errors.join('; '))
assert.equal(strip.data.text, '上下文 28%')
assert.equal(strip.data.tone, 'warn') // 有一条超 8K 的工具输出

// 3. 面板数据：9000 字的 bash 结果算作超 8K
const feed = host.subscribe('diet', { sessionId: 's1' })
assert.equal(feed.errors.length, 0, feed.errors.join('; '))
const data = feed.data
assert.equal(data.pct, 27.5)
assert.equal(data.bigText, '1')
assert.equal(data.bigTone, 'warn')
assert.equal(data.toolText, '12K 字')
assert.equal(data.toolCaption, '2 条 · 约 4K tok')
assert.equal(data.rows[0][0], 'bash')
assert.equal(data.rows[0][2], '75%')
assert.match(data.ctxText, /^1\.1K \/ 4K · 命中 91%$/)

// 4. 视图能渲染，按钮绑定的是面板动作 id
const { view, stats } = await host.view('diet', { sessionId: 's1' })
assert.equal(view.type, 'stack')
assert.ok(view.children.some((node) => node.type === 'progress'))
assert.ok(stats.bytes > 0)
const actions = view.children.find((node) => node.type === 'actions')
assert.deepEqual(actions.items.map((item) => item.action), ['compact', 'copy'])

// 5. 回合脚注
const notes = host.subscribe('diet-note', { sessionId: 's1' })
assert.equal(notes.errors.length, 0, notes.errors.join('; '))
assert.equal(notes.data['1'].text, '入 1.1K · 出 50')

// 6. 压缩动作 → 把请求插进输入框（/compact 被 bili 关掉了，不能再用 command）
const compact = await host.invoke('diet', { scope: { sessionId: 's1' }, action: 'compact' })
assert.equal(compact.issues.length, 0, JSON.stringify(compact.issues))
const inserted = compact.effects.map((effect) => (effect.type === 'insert' ? effect.text : effect.insert)).find((text) => typeof text === 'string')
assert.ok(inserted, JSON.stringify(compact.effects))
assert.match(inserted, /compress/)
assert.ok(!compact.effects.some((effect) => effect.type === 'command'), JSON.stringify(compact.effects))

// 7. 复制报告
const copy = await host.invoke('diet', { scope: { sessionId: 's1' }, action: 'copy' })
assert.equal(copy.issues.length, 0, JSON.stringify(copy.issues))
const copied = copy.effects.map((effect) => (effect.type === 'copy' ? effect.text : effect.copy)).find((text) => typeof text === 'string')
assert.ok(copied, JSON.stringify(copy.effects))
assert.match(copied, /Token 瘦身报告/)
assert.match(copied, /bash: 9K 字（75%）/)

// 8. 英文环境
const en = createTestHost({
  dir: new URL('..', import.meta.url).pathname,
  caps: { locale: 'en-US' },
  services: { sessions: { get: (id) => (id === 's1' ? session : undefined) } },
})
apply(en.ctx)
assert.equal(en.subscribe('diet-strip', { sessionId: 's1' }).data.text, 'ctx 28%')
en.dispose()

// 9. 空会话：不报错，显示占位
const empty = createTestHost({ dir: new URL('..', import.meta.url).pathname, services: { sessions: { get: () => undefined } } })
apply(empty.ctx)
const emptyStrip = empty.subscribe('diet-strip', { sessionId: 'nope' })
assert.equal(emptyStrip.errors.length, 0)
assert.equal(emptyStrip.data.text, '暂无数据')
empty.dispose()

host.dispose()
console.log('PASS  9 项：注册、胶囊、面板数据、视图、脚注、压缩动作、复制、英文、空会话')
