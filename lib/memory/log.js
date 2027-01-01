/**
 * sage-mem 记忆层 —— 统一告警出口（warnLog）。
 *
 * 从 util.js 拆出：日志出口不依赖任何其它 util 工具，也不 import util.js ——
 * 这样 util.js 门面与各工具模块都能单向依赖本模块，不制造循环。
 */

/**
 * 统一告警出口。所有非 ENOENT 的失败都必须落到日志，绝不静默
 * （历史坑见 assemble 监听器里那段注释：表现是「插件在、记忆不再注入」，日志一字没有）。
 * @param ctx — 插件上下文，取 ctx.logger.warn
 * @param msg — 消息正文，调用方负责带上文件名 / 目录名
 * @param sessionId — 可选 session id，有就带
 */
export function warnLog(ctx, msg, sessionId) {
  const line = `sage-mem: ${msg}${sessionId ? ` (session ${sessionId})` : ''}`
  // 0.4.1 的 Cordis 对未声明 inject 的实例直接读 ctx.logger 会抛；告警出口自己不能抛。
  let logger
  try {
    logger = typeof ctx?.get === 'function' ? ctx.get('logger') : undefined
  } catch {
    logger = undefined
  }
  if (!logger) {
    try {
      logger = ctx?.logger
    } catch {
      logger = undefined
    }
  }
  if (logger && typeof logger.warn === 'function') {
    try {
      logger.warn(line)
      return
    } catch {
      /* logger.warn 自己失败时退回 console.warn */
    }
  }
  console.warn(line)
}
