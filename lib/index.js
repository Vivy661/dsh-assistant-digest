/**
 * dsh-assistant-digest —— 让模型只读「过程摘要 + 完整结论」。
 *
 * 做的事只有一件：接管每个 Session 的 `deriveMessages()`，
 * 把历史里的**非最后一条**助手消息压成摘要（丢弃历史思考、截断过程文本），
 * 最后一条保留原样；tool-call 块一律不动，消息数量/角色/顺序也不动。
 *
 * 位置在「派生历史 → 请求」这一步，所以：
 * - 会话日志（append-only）与界面 transcript 保持原文，可回放、可查证；
 * - 只影响模型输入，Token 账单与上下文压力直接下降；
 * - 同一消息对象永远是同一个输出对象，请求前缀逐字节稳定，KV cache 不被搅乱。
 *
 * 关闭方式：删掉 profile `cordis.patch.yml` 里 id 为 `assistant-digest` 的那一行，
 * 或把它改成 `enabled: false`；插件卸载后 Session 恢复原生 `deriveMessages()`。
 */

import { appendFile, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createDigester, normalizeConfig } from './digest.js'

/** 与 cordis.patch.yml 中 `name` 一致。 */
export const name = 'dsh-assistant-digest'

/** 依赖 Session 注册表：订阅新建会话，并给已存在的会话补挂。 */
export const inject = ['sessions']

/** 幂等标记（跨模块实例共用同一个 Symbol）。 */
const PATCHED = Symbol.for('dsh-assistant-digest.patched')

/** 诊断文件超过这个体积就在启动时清空一次。 */
const MAX_DIAG_BYTES = 8 * 1024 * 1024

/**
 * 挂载插件。
 * @param {any} ctx cordis 上下文
 * @param {any} config cordis.patch.yml 里这一行的 config
 */
export function apply(ctx, config) {
  const cfg = normalizeConfig(config)
  const diagPath = cfg.diagPath || join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'dsh-assistant-digest.jsonl')
  const digest = createDigester(cfg)
  let warned = false

  if (cfg.diagnostics) {
    // 只做一次清理，进程内不再检查体积（诊断行很小，一个会话一天也到不了 MB 级）
    stat(diagPath).then(
      (info) => (info.size > MAX_DIAG_BYTES ? writeFile(diagPath, '') : undefined),
      () => undefined,
    ).catch(() => undefined)
  }

  /**
   * 写一行诊断：这是「插件是否真的生效、省了多少」的唯一可观测出口。
   * 失败一律吞掉，绝不因为写日志影响模型请求。
   */
  const report = (sessionId, stats) => {
    if (!cfg.diagnostics) return
    const line = JSON.stringify({
      at: new Date().toISOString(),
      session: sessionId,
      messages: stats.total,
      assistant: stats.assistant,
      digested: stats.digested,
      droppedReasoningBlocks: stats.droppedReasoningBlocks,
      savedChars: stats.savedChars,
      savedTokensApprox: Math.round(stats.savedChars / 1.7),
    })
    appendFile(diagPath, `${line}\n`).catch(() => undefined)
  }

  /** 给一个 Session 实例挂上压缩版 deriveMessages；重复调用是安全的。 */
  const patch = (session) => {
    if (!session || typeof session.deriveMessages !== 'function') return false
    if (session[PATCHED]) return false
    const original = session.deriveMessages
    Object.defineProperty(session, 'deriveMessages', {
      configurable: true,
      writable: true,
      enumerable: false,
      value: function deriveMessagesDigested(...args) {
        const derived = original.apply(this, args)
        try {
          const { messages, stats } = digest(derived)
          report(this.id, stats)
          return messages
        } catch (error) {
          // 压缩失败就退回原文，不让插件错误打断一次请求
          if (!warned) {
            warned = true
            ctx.logger?.warn?.(`dsh-assistant-digest: 压缩失败，已退回原始历史：${error?.message ?? error}`)
          }
          return derived
        }
      },
    })
    session[PATCHED] = true
    return true
  }

  let attached = 0
  for (const session of ctx.sessions.list()) {
    if (patch(session)) attached += 1
  }
  ctx.on('session/created', (session) => {
    patch(session)
  })

  ctx.logger?.info?.(
    `dsh-assistant-digest 已启用：textHeadChars=${cfg.textHeadChars} dropHistoricalReasoning=${cfg.dropHistoricalReasoning} keepLastReasoning=${cfg.keepLastReasoning} 已接管会话=${attached} 诊断=${cfg.diagnostics ? diagPath : 'off'}`,
  )
}
