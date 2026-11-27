/**
 * 纯函数层：把历史里的助手消息压成「摘要 + 结论」形态。
 *
 * 三条硬约束：
 * 1. 不改消息数量、角色、顺序 —— 只换内容块里的文本；
 * 2. 不动 tool-call 块 —— 否则 tool/result 配对会断，请求直接 400；
 * 3. 同一个消息对象的输出必须稳定（WeakMap 记忆），否则每一步前缀都变，KV cache 全废。
 */

/** 承载思考内容的块类型。 */
const REASONING = 'reasoning'
/** 普通文本块。 */
const TEXT = 'text'

/** 默认配置；`textHeadChars: 0` 关闭文本截断。 */
export const DEFAULT_CONFIG = Object.freeze({
  textHeadChars: 240,
  dropHistoricalReasoning: true,
  keepLastReasoning: true,
  diagnostics: true,
  diagPath: '',
})

/** 配置值可能是 cordis 的 volatile 包装；普通值原样返回。 */
function unwrap(value) {
  if (value && typeof value === 'object' && typeof value.get === 'function') {
    try {
      return value.get()
    } catch {
      return undefined
    }
  }
  return value
}

function asBool(value, fallback) {
  const raw = unwrap(value)
  return typeof raw === 'boolean' ? raw : fallback
}

function asInt(value, fallback, min, max) {
  const raw = Number(unwrap(value))
  if (!Number.isFinite(raw)) return fallback
  const int = Math.trunc(raw)
  return int < min ? min : int > max ? max : int
}

/**
 * 归一化插件配置。
 * @param {unknown} config
 */
export function normalizeConfig(config) {
  const source = config && typeof config === 'object' ? config : {}
  const diagPath = unwrap(source.diagPath)
  return {
    textHeadChars: asInt(source.textHeadChars, DEFAULT_CONFIG.textHeadChars, 0, 100000),
    dropHistoricalReasoning: asBool(source.dropHistoricalReasoning, DEFAULT_CONFIG.dropHistoricalReasoning),
    keepLastReasoning: asBool(source.keepLastReasoning, DEFAULT_CONFIG.keepLastReasoning),
    diagnostics: asBool(source.diagnostics, DEFAULT_CONFIG.diagnostics),
    diagPath: typeof diagPath === 'string' && diagPath.length > 0 ? diagPath : '',
  }
}

/**
 * 保留开头 headChars 个码点，接一行省略标记。按码点切片，不劈开 emoji 代理对。
 * @param {string} text
 * @param {number} headChars
 * @returns {string}
 */
export function truncateText(text, headChars) {
  if (typeof text !== 'string' || headChars <= 0) return text
  // 码点数 ≤ UTF-16 长度，这个快速路径可以安全提前返回
  if (text.length <= headChars) return text
  const points = Array.from(text)
  if (points.length <= headChars) return text
  const removed = points.length - headChars
  return `${points.slice(0, headChars).join('')}\n…[过程已精简，省略 ${removed} 字]`
}

/**
 * 压缩单条助手消息。
 * @param {object} message 已冻结的派生消息
 * @param {{ dropReasoning: boolean, headChars: number }} plan
 */
function digestOne(message, plan) {
  const content = Array.isArray(message.content) ? message.content : []
  const blocks = []
  let droppedReasoningBlocks = 0
  let droppedReasoningChars = 0
  let trimmedChars = 0
  let changed = false

  for (const block of content) {
    if (block && block.type === REASONING && plan.dropReasoning) {
      droppedReasoningBlocks += 1
      droppedReasoningChars += typeof block.text === 'string' ? block.text.length : 0
      changed = true
      continue
    }
    if (block && block.type === TEXT && plan.headChars > 0 && typeof block.text === 'string') {
      const next = truncateText(block.text, plan.headChars)
      if (next !== block.text) {
        trimmedChars += block.text.length - next.length
        blocks.push({ ...block, text: next })
        changed = true
        continue
      }
    }
    blocks.push(block)
  }

  if (!changed) {
    return { message, changed: false, droppedReasoningBlocks: 0, droppedReasoningChars: 0, trimmedChars: 0 }
  }

  // 块数一变，原生 replay 元数据必然对不上（适配器会报 block count mismatch），直接摘掉
  const source = droppedReasoningBlocks > 0 && message.source && typeof message.source === 'object'
    ? { ...message.source, replayState: undefined }
    : message.source

  return {
    message: source === message.source
      ? { ...message, content: blocks }
      : { ...message, content: blocks, source },
    changed: true,
    droppedReasoningBlocks,
    droppedReasoningChars,
    trimmedChars,
  }
}

/**
 * 造一个带记忆的压缩器：同一个消息对象永远给同一个结果对象，请求前缀逐字节稳定。
 * @param {unknown} config
 */
export function createDigester(config) {
  const cfg = normalizeConfig(config)
  /** @type {WeakMap<object, { plain?: object, heavy?: object }>} */
  const cache = new WeakMap()

  /**
   * @param {ReadonlyArray<object>} messages 派生出的模型可见历史
   * @returns {{ messages: object[], stats: object }}
   */
  return function digestHistory(messages) {
    const list = Array.isArray(messages) ? messages : []
    let lastAssistant = -1
    for (let index = list.length - 1; index >= 0; index -= 1) {
      if (list[index] && list[index].role === 'assistant') {
        lastAssistant = index
        break
      }
    }

    const stats = {
      total: list.length,
      assistant: 0,
      digested: 0,
      droppedReasoningBlocks: 0,
      savedChars: 0,
    }

    const out = list.map((message, index) => {
      if (!message || message.role !== 'assistant') return message
      stats.assistant += 1
      // 最后一条助手消息可能是当前步骤 tool-call 的载体，保留其思考（部分适配器要求原样回传）
      const heavy = cfg.dropHistoricalReasoning && !(cfg.keepLastReasoning && index === lastAssistant)
      const cached = cache.get(message)
      let entry = cached === undefined ? undefined : heavy ? cached.heavy : cached.plain
      if (entry === undefined) {
        entry = digestOne(message, { dropReasoning: heavy, headChars: cfg.textHeadChars })
        const bucket = cached ?? {}
        if (heavy) bucket.heavy = entry
        else bucket.plain = entry
        if (cached === undefined) cache.set(message, bucket)
      }
      if (entry.changed) {
        stats.digested += 1
        stats.droppedReasoningBlocks += entry.droppedReasoningBlocks
        stats.savedChars += entry.droppedReasoningChars + entry.trimmedChars
      }
      return entry.message
    })

    return { messages: out, stats }
  }
}
