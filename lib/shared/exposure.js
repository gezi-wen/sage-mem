/**
 * 外部访问白名单的**纯判据**：一条记忆凭什么算在白名单里。
 *
 * 为什么住在 shared/：这是 memory/scan.js 与 mirror/policy.js 都要用的纯函数。
 * 原来长在 mirror/policy.js 里，scan → mirror/policy 构成 memory 层对 mirror 层的
 * 反向依赖；下沉到 shared/ 后两处都向下依赖它，判据仍只有一份。
 * 只依赖 shared/md-name.js 的 `isPlainMdName`，零 IO、零环境读取。
 */
import { isPlainMdName } from './md-name.js'

/**
 * 一条记忆**凭什么**算在白名单里 —— `'exclude' | 'include' | 'prefix' | 'tag' | 'none'`。
 *
 * 优先级（先命中先返回）：逐条排除 > 逐条包含 > 前缀 > 标签 > 不在白名单。
 * `exclude` 压过一切是刻意的：面板上「取消勾选」必须能压过「`project_` 整类打开」，
 * 否则用户会看到一个关不掉的开关。
 *
 * ⚠️ **本函数不看 `enabled`**。它回答的是「设置上算不算」，不是「现在导不导」。
 * 面板的勾选框要的正是这个：总开关关着的时候，用户仍然可以先勾名单，打开即生效
 * （2.29.0 定的语义）。「现在导不导」由 `mirror/policy.js` 的 `isExposed` 负责。
 *
 * @param {string} name — 文件名（`project_x.md`）
 * @param {string[]} [tags] — 该条 frontmatter 的 tags
 * @param {object} external — `resolveExternal` 的产物
 * @returns {'exclude'|'include'|'prefix'|'tag'|'none'}
 */
export function exposedByOf(name, tags, external) {
  if (!external) return 'none'
  const file = String(name ?? '')
  if (file === '') return 'none'
  // 前缀只是「看起来像」，名字本身还得是**单段 .md**：`project_../../etc/passwd` 以
  // `project_` 开头，但它不是一个记忆名。导出层拿到的名字来自 `scan.js`（已经过滤过），
  // 这道判定是给面板逐条勾选与将来的调用方兜底的 —— 判据只有一份，就别指望上游一定干净。
  if (!isPlainMdName(file)) return 'none'
  /**
   * 下面这段的 `.toLowerCase()` 与 `nameKey`（`memory/naming.js` 的唯一基准）**等价，且有意不换**：
   * 上一行已经用 `isPlainMdName` 把名字压成单段，剩下的差别只有大小写。
   * 本文件是纯逻辑层，`memory/naming.js` 会经 `memory/config.js` 在 import 时读
   * `reserved.json` 与环境变量；为了换一个等价的函数把纯判据变成 import 就碰盘的模块，
   * 代价比收益大。真要统一，方向是让 `nameKey` 也搬到零依赖的 `shared/`。
   */
  const lower = file.toLowerCase()
  if ((external.exclude ?? []).some((n) => String(n).toLowerCase() === lower)) return 'exclude'
  if ((external.include ?? []).some((n) => String(n).toLowerCase() === lower)) return 'include'
  if ((external.prefixes ?? []).some((p) => lower.startsWith(String(p).toLowerCase()))) return 'prefix'
  const own = (Array.isArray(tags) ? tags : []).map((t) => String(t).toLowerCase())
  if (own.length && (external.tags ?? []).some((t) => own.includes(String(t).toLowerCase()))) return 'tag'
  return 'none'
}
