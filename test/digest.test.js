import test from 'node:test'
import assert from 'node:assert/strict'
import { createDigester, normalizeConfig, truncateText } from '../lib/digest.js'

const LONG = '过'.repeat(900)

/** 造一条带思考 + 文本 + tool-call 的助手消息。 */
function processMessage(id = 'c1') {
  return {
    role: 'assistant',
    content: [
      { type: 'reasoning', text: '思'.repeat(600) },
      { type: 'text', text: LONG },
      { type: 'tool-call', id, name: 'pwsh', arguments: '{"command":"ls"}' },
    ],
    source: { kind: 'model', provider: 'p', model: 'm', replayState: { response: { kind: 'deepseek-messages', version: 1, model: 'm' }, blocks: [{ type: 'reasoning' }, { type: 'text' }, { type: 'tool-call' }] } },
  }
}

test('truncateText 按码点切片并给出省略标记', () => {
  assert.equal(truncateText('abc', 10), 'abc')
  assert.equal(truncateText(LONG, 0), LONG)
  const cut = truncateText(LONG, 100)
  assert.ok(cut.length < LONG.length)
  assert.match(cut, /过程已精简，省略 800 字/)
  // 代理对不被劈开
  const emoji = truncateText('🔥'.repeat(10), 3)
  assert.ok(emoji.startsWith('🔥🔥🔥'))
})

test('过程消息：丢历史思考、截断文本、tool-call 原样保留', () => {
  const digest = createDigester({ textHeadChars: 80 })
  const mid = processMessage()
  const last = { role: 'assistant', content: [{ type: 'reasoning', text: '最新思考' }, { type: 'text', text: '结论' }] }
  const history = [
    { role: 'user', content: [{ type: 'text', text: '任务' }] },
    mid,
    { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'ok' }] },
    last,
  ]

  const { messages, stats } = digest(history)
  assert.equal(messages.length, history.length, '消息数量不变')
  assert.equal(messages[0], history[0], '用户消息不动')
  assert.equal(messages[2], history[2], '工具结果不动')
  assert.equal(messages[3], last, '最后一条助手消息原样保留')

  const blocks = messages[1].content
  assert.equal(blocks.filter((b) => b.type === 'reasoning').length, 0, '历史思考被丢弃')
  assert.equal(blocks.filter((b) => b.type === 'tool-call').length, 1, 'tool-call 必须留下')
  assert.ok(blocks.find((b) => b.type === 'text').text.length < LONG.length)
  assert.equal(messages[1].source.replayState, undefined, '块数变化后摘掉 replay 元数据')

  assert.equal(stats.digested, 1)
  assert.ok(stats.savedChars > 900)
  // 原消息未被就地修改
  assert.equal(mid.content.length, 3)
  assert.equal(mid.content[0].text.length, 600)
})

test('同一输入两次调用给同一个结果对象（前缀稳定）', () => {
  const digest = createDigester({ textHeadChars: 80 })
  const history = [processMessage(), { role: 'user', content: [{ type: 'text', text: '继续' }] }, { role: 'assistant', content: [{ type: 'text', text: '好' }] }]
  const first = digest(history).messages
  const second = digest(history).messages
  assert.equal(first[0], second[0], 'memо 命中：身份稳定')
  assert.deepEqual(first, second)
})

test('消息从「最后一条」变成「过程消息」时两份缓存互不干扰', () => {
  const digest = createDigester({ textHeadChars: 400 })
  const assistant = { role: 'assistant', content: [{ type: 'reasoning', text: '想' }, { type: 'text', text: '答' }] }

  const asLast = digest([{ role: 'user', content: [{ type: 'text', text: 'q' }] }, assistant]).messages[1]
  assert.equal(asLast, assistant, '作为最后一条：不动')

  const asProcess = digest([
    assistant,
    { role: 'user', content: [{ type: 'text', text: 'q2' }] },
    { role: 'assistant', content: [{ type: 'text', text: '下一个结论' }] },
  ]).messages[0]
  assert.equal(asProcess.content.length, 1, '变成过程消息后思考被去掉')
  assert.equal(asLast.content.length, 2, '先前的「最后一条」结果不被改写')
})

test('关闭开关时原样返回', () => {
  const digest = createDigester({ textHeadChars: 0, dropHistoricalReasoning: false })
  const history = [processMessage(), { role: 'user', content: [{ type: 'text', text: 'x' }] }, { role: 'assistant', content: [{ type: 'text', text: 'y' }] }]
  const { messages, stats } = digest(history)
  assert.equal(messages[0], history[0])
  assert.equal(stats.digested, 0)
})

test('normalizeConfig 兜住非法值', () => {
  assert.equal(normalizeConfig(undefined).textHeadChars, 240)
  assert.equal(normalizeConfig({ textHeadChars: -5 }).textHeadChars, 0)
  assert.equal(normalizeConfig({ textHeadChars: 'x' }).textHeadChars, 240)
  assert.equal(normalizeConfig({ dropHistoricalReasoning: false }).dropHistoricalReasoning, false)
  assert.equal(normalizeConfig({ textHeadChars: { get: () => 77 } }).textHeadChars, 77)
})

test('空历史与无助手消息不炸', () => {
  const digest = createDigester({})
  assert.deepEqual(digest([]).messages, [])
  assert.deepEqual(digest([{ role: 'user', content: [] }]).messages.length, 1)
})
