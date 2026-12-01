/**
 * 整数型配置项的**唯一**校验：非法返回 `undefined`，合法返回收敛到 `[lo, hi]` 的整数。
 *
 * 为什么单独一个文件（2.25.0 从 `memory/config.js` 抽出）：`mirror/policy.js` 也必须能用同一套
 * 语义校验它自己的三个整数（开关 / 端口 / 轮询秒数），而 `policy.js` 是**纯逻辑层**——
 * 它一个 `node:` 内建都不许 import（`test/structure-test.mjs` 第 5 组看着），
 * 而 `memory/config.js` 在模块加载时就会读盘。判据只有一份，位置得能让两边都干净地引用。
 *
 * 语义与原来逐字一致：**必须先 trim** —— `Number('   ')` 是 0 而不是 NaN，
 * 不 trim 的话纯空格会被当成「用户填了 0」。
 */

/**
 * @param {unknown} raw — 持久设置里的值（数字或字符串）或环境变量的值
 * @param {{lo:number, hi:number}} spec
 * @returns {number|undefined} 合法 → 收敛后的整数；非法 → undefined（由调用方决定回落谁）
 */
export function parseLimitValue(raw, spec) {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? Math.max(spec.lo, Math.min(spec.hi, Math.round(raw))) : undefined
  }
  if (typeof raw !== 'string') return undefined
  const text = raw.trim()
  if (text === '') return undefined
  const n = Number(text)
  if (!Number.isFinite(n)) return undefined
  return Math.max(spec.lo, Math.min(spec.hi, Math.round(n)))
}
