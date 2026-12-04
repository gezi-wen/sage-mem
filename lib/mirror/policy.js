/**
 * mirror 层 —— 白名单判据、边界与副本索引文本（**纯逻辑层**：零 `node:` 内建 import）。
 *
 * 为什么这一层必须纯：它回答的是「**哪一条记忆可以被外面看见**」。这句话是安全判据，
 * 不能藏在任何一次 readdir 里 —— 一旦它和 IO 混在一起，就只能对着真实目录写测试，
 * 而「某个前缀写错导致 `user_*` 被导出去」这种事故，需要的恰恰是**对着字符串就能断言**。
 * 导出（`export.js`）、面板计数、MCP 的列表三处都调这里，判据只有一份。
 *
 * 边界来自 `docs/2.25.0-plan.md` §3；取舍见 `docs/decisions.md` D57。
 */
import { parseLimitValue } from '../shared/int-spec.js'
import { isPlainMdName } from '../shared/md-name.js'

/** 状态根下的目录名与三个点文件名（导出 / MCP / 面板都从这里取，别各写一份）。 */
export const MIRROR_DIR_NAME = 'mirror'
export const MIRROR_INDEX_NAME = 'MEMORY.md'
export const MIRROR_STATE_NAME = '.state.json'
export const MIRROR_MCP_NAME = 'mcp.json'

/**
 * 目录事件过来的再防抖窗口（毫秒）。
 *
 * `memory/watch.js` 自带的 50 ms 去抖是**为了缓存失效**（越快越好）；这里不一样 ——
 * 导出的消费者是别的 agent，分钟级延迟完全够用，而一次批量改动（比如一次归档 20 条）
 * 不该触发 20 轮导出。10 秒把「一次编辑动作的尾巴」全收进一轮。
 */
export const MIRROR_DEBOUNCE_MS = 10_000

/**
 * 三个整数项的**唯一定义**（默认值 + 边界 + 环境变量名）。
 *
 * 端口有意固定（不是 `0` 随机端口）：外部 agent 的 MCP 配置里要写死一个地址，
 * 每次重启都换端口等于每次都让人手动改配置。被占用时端点报错、面板显示原因，不做自动漂移。
 */
export const MIRROR_SPECS = Object.freeze({
  enabled: { env: 'SAGE_MEM_EXTERNAL', dflt: 0, lo: 0, hi: 1 },
  // 2.26.0：收不收外来提交。与 nabled 是两件事 —— 「能不能读副本」不等于「能不能往里塞东西」。
  acceptSubmissions: { env: 'SAGE_MEM_EXTERNAL_SUBMIT', dflt: 0, lo: 0, hi: 1 },
  port: { env: 'SAGE_MEM_EXTERNAL_PORT', dflt: 7461, lo: 1024, hi: 65535 },
  pollSeconds: { env: 'SAGE_MEM_EXTERNAL_POLL', dflt: 45, lo: 15, hi: 600 },
})

/** 三个列表的上限（防手滑把整份索引粘进 tags）。 */
export const MIRROR_LIST_LIMITS = Object.freeze({ prefixes: 12, tags: 20, files: 200 })

/** 前缀与标签的单条长度上限。 */
const PREFIX_MAX = 24
const TAG_MAX = 40

/** default 最小暴露面：只给「项目」与「参考」两类；`user_*` / `feedback_*` 默认不给。 */
export const DEFAULT_PREFIXES = Object.freeze(['project_', 'reference_'])

/**
 * 面板与启动解析共用的默认值。`enabled: 0` 是刻意的 —— 新装用户不该有半个端口在听。
 */
export const DEFAULT_EXTERNAL = Object.freeze({
  enabled: MIRROR_SPECS.enabled.dflt,
  acceptSubmissions: MIRROR_SPECS.acceptSubmissions.dflt,
  prefixes: DEFAULT_PREFIXES,
  tags: [],
  include: [],
  exclude: [],
  port: MIRROR_SPECS.port.dflt,
  pollSeconds: MIRROR_SPECS.pollSeconds.dflt,
})

/** 前缀的合法形状：文件名前缀，不许带路径成分。保留**原大小写**（面板要原样显示回去）。 */
function normalizePrefix(raw) {
  const s = String(raw ?? '').trim()
  if (s === '' || s.length > PREFIX_MAX) return null
  if (/[\\/:*?"<>|\u0000-\u001f]/.test(s)) return null
  if (s.startsWith('.')) return null
  return s
}

/** 标签：短、无控制字符。大小写保留，比较时再归一。 */
function normalizeTag(raw) {
  const s = String(raw ?? '').trim().replace(/^["']|["']$/g, '').trim()
  if (s === '' || s.length > TAG_MAX) return null
  if (/[\u0000-\u001f]/.test(s)) return null
  return s
}

/** 逐条名单：必须是单段 `.md` 名，且**不是**点文件（副本索引与状态文件永远不走逐条面）。 */
function normalizeFileName(raw) {
  const s = String(raw ?? '').trim()
  if (!isPlainMdName(s) || s.startsWith('.')) return null
  return s
}

/**
 * 归一一个字符串数组：去重（大小写不敏感，保留首次出现的写法）、丢非法、截到上限。
 *
 * @returns {{list:string[], dropped:number}}
 */
function normalizeList(value, kind) {
  const out = []
  const seen = new Set()
  const limit = MIRROR_LIST_LIMITS[kind === 'prefixes' ? 'prefixes' : kind === 'tags' ? 'tags' : 'files']
  const one = kind === 'prefixes' ? normalizePrefix : kind === 'tags' ? normalizeTag : normalizeFileName
  let dropped = 0
  for (const item of Array.isArray(value) ? value : []) {
    const norm = one(item)
    if (norm === null) { dropped += 1; continue }
    const key = norm.toLowerCase()
    if (seen.has(key)) continue
    if (out.length >= limit) { dropped += 1; continue }
    seen.add(key)
    out.push(norm)
  }
  return { list: out, dropped }
}

/**
 * 0/1 型开关的两个键：`enabled`（读侧端点）与 `acceptSubmissions`（收不收外来提交）。
 * 归一与严格校验都走同一套 —— 两个开关的语义不同，但**取值范围与笔误形态完全一样**。
 */
const FLAG_KEYS = new Set(['enabled', 'acceptSubmissions'])

/** 开关收数字或布尔（手改 JSON 时写成 `true` 是常见笔误，不该让整份设置失效）。 */
function normalizeEnabled(raw) {
  if (typeof raw === 'boolean') return raw ? 1 : 0
  // 两个开关的取值范围都是 {0, 1}；这里不借用任何一个 key 的 spec，免得日后某个开关改了边界
  // 把另一个开关的语义悄悄带走。
  return parseLimitValue(raw, { lo: 0, hi: 1 })
}

/**
 * 解析 `settings.json` 的 `external` 段：持久设置 > 环境变量 > 内置默认。
 *
 * 与 `resolveLimits` / `resolveExperimental` 同一套口径（含诊断文案的形状）：
 * 非法值回落下一层并留一条说明，越界收敛到边界并留一条说明，缺失是正常状态。
 * **不静默**是这里唯一不能让步的东西 —— 「开关明明打开了却导不出去」必须能自己说出来。
 *
 * @param {object|null|undefined} saved — `settings.json` 的 `external` 段
 * @param {object} [env] — 默认 `process.env`（测试可注入）
 * @returns {{external: object, diagnostics: string[]}}
 */
export function resolveExternal(saved, env = process.env) {
  const savedObj = saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : null
  const diagnostics = []
  const external = { ...DEFAULT_EXTERNAL, prefixes: [...DEFAULT_PREFIXES], tags: [], include: [], exclude: [] }

  // ── 三个整数项 ─────────────────────────────────────────────────────
  for (const key of ['enabled', 'acceptSubmissions', 'port', 'pollSeconds']) {
    const spec = MIRROR_SPECS[key]
    if (savedObj !== null && Object.prototype.hasOwnProperty.call(savedObj, key)) {
      const value = FLAG_KEYS.has(key) ? normalizeEnabled(savedObj[key]) : parseLimitValue(savedObj[key], spec)
      if (value !== undefined) {
        external[key] = value
        // 手写成 `true` / `"1"` 是合法的（归一成功），但写成 `" 1 "` 这种「看着像、其实被收敛过」
        // 的值要留一句 —— 与 limits 的判据同一条：收敛要出声。
        if (String(savedObj[key]).trim() !== String(value)) {
          diagnostics.push(`settings.json 的 external.${key}=${JSON.stringify(savedObj[key])} 不是 [${spec.lo}, ${spec.hi}] 内的整数，已收敛为 ${value}`)
        }
        continue
      }
      diagnostics.push(`settings.json 的 external.${key}=${JSON.stringify(savedObj[key])} 不是有效数字，已回落环境变量/默认值`)
    }
    const envValue = FLAG_KEYS.has(key) ? normalizeEnabled(env?.[spec.env]) : parseLimitValue(env?.[spec.env], spec)
    external[key] = envValue === undefined ? spec.dflt : envValue
  }

  // ── 四个列表 ───────────────────────────────────────────────────────
  for (const kind of ['prefixes', 'tags', 'include', 'exclude']) {
    if (savedObj === null || !Object.prototype.hasOwnProperty.call(savedObj, kind)) continue
    if (!Array.isArray(savedObj[kind])) {
      diagnostics.push(`settings.json 的 external.${kind} 不是数组，已用默认值`)
      continue
    }
    const { list, dropped } = normalizeList(savedObj[kind], kind)
    if (dropped > 0) diagnostics.push(`settings.json 的 external.${kind} 有 ${dropped} 项不是合法名字或超出上限，已忽略`)
    external[kind] = list
  }
  return { external, diagnostics }
}

/**
 * 校验 `setSettings({ external })` 的那一段。
 *
 * 与 limits / experimental 同一套严格语义：**绝不静默丢不认识的键**，越界直接报错不夹边界
 * （面板上手输的端口越界是笔误，静默改成别的端口比报错更让人困惑）。
 *
 * @returns {{ok:true, patch:object|null}|{ok:false, error:string}}
 */
export function parseExternalPatch(external) {
  if (external === undefined) return { ok: true, patch: null }
  if (!external || typeof external !== 'object' || Array.isArray(external)) {
    return { ok: false, error: 'sage-mem: external must be an object' }
  }
  const patch = {}
  for (const [key, value] of Object.entries(external)) {
    if (FLAG_KEYS.has(key)) {
      // ⚠️ 这里**不用** `parseLimitValue`：那条路的语义是「越界收敛到边界」，
      // 而补丁的语义是「笔误就报错」。用前者会让 `enabled: 2` 静默变成 1。
      if (value === true || value === 1) { patch.enabled = 1; continue }
      if (value === false || value === 0) { patch.enabled = 0; continue }
      return { ok: false, error: `sage-mem: external.enabled must be 0 / 1 (or a boolean), got ${JSON.stringify(value)}` }
    }
    if (key === 'port' || key === 'pollSeconds') {
      const spec = MIRROR_SPECS[key]
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        return { ok: false, error: `sage-mem: external.${key} must be a number, got ${typeof value}` }
      }
      const rounded = Math.round(value)
      if (rounded < spec.lo || rounded > spec.hi) {
        return { ok: false, error: `sage-mem: external.${key} must be an integer in [${spec.lo}, ${spec.hi}], got ${value}` }
      }
      patch[key] = rounded
      continue
    }
    if (key === 'prefixes' || key === 'tags' || key === 'include' || key === 'exclude') {
      if (!Array.isArray(value)) return { ok: false, error: `sage-mem: external.${key} must be an array` }
      const { list } = normalizeList(value, key)
      if (list.length !== value.length) {
        return { ok: false, error: `sage-mem: external.${key} 里有不合法或重复的项（名字必须是单段 .md / 前缀 / 标签，且不超过上限）` }
      }
      patch[key] = list
      continue
    }
    return { ok: false, error: `sage-mem: unknown external setting: ${key}` }
  }
  return { ok: true, patch: Object.keys(patch).length ? patch : null }
}

/**
 * 一条记忆**凭什么**算在白名单里 —— `'exclude' | 'include' | 'prefix' | 'tag' | 'none'`。
 *
 * 优先级（先命中先返回）：逐条排除 > 逐条包含 > 前缀 > 标签 > 不在白名单。
 * `exclude` 压过一切是刻意的：面板上「取消勾选」必须能压过「`project_` 整类打开」，
 * 否则用户会看到一个关不掉的开关。
 *
 * ⚠️ **本函数不看 `enabled`**。它回答的是「设置上算不算」，不是「现在导不导」。
 * 面板的勾选框要的正是这个：总开关关着的时候，用户仍然可以先勾名单，打开即生效
 * （2.29.0 定的语义）。「现在导不导」由 `isExposed` 负责。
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
   *
   * 为什么不图字面统一：本文件是 `structure-test` 第 5 组点名的**纯逻辑层**
   * （「纯函数：可对字符串断言、import 时不读环境」），而 `memory/naming.js` 会经
   * `memory/config.js` 在 import 时读 `reserved.json` 与环境变量。为了换一个等价的函数，
   * 把一个纯判据模块变成 import 就碰盘的模块 —— 代价比收益大，而且那种破坏不会让任何测试变红。
   * 真要统一，方向是让 `nameKey` 搬到零依赖的 `shared/`，而不是让 policy 往上伸手。
   */
  const lower = file.toLowerCase()
  if ((external.exclude ?? []).some((n) => String(n).toLowerCase() === lower)) return 'exclude'
  if ((external.include ?? []).some((n) => String(n).toLowerCase() === lower)) return 'include'
  if ((external.prefixes ?? []).some((p) => lower.startsWith(String(p).toLowerCase()))) return 'prefix'
  const own = (Array.isArray(tags) ? tags : []).map((t) => String(t).toLowerCase())
  if (own.length && (external.tags ?? []).some((t) => own.includes(String(t).toLowerCase()))) return 'tag'
  return 'none'
}

/**
 * 一条记忆**现在**要不要被导出 —— **唯一判据**。
 *
 * 2026-12-04 起它只是 `exposedByOf` + 总开关：原因与「导不导」共用同一张优先级表，
 * 不再各写一遍。面板也不再自己算（`listFiles` 会把 `exposedBy` 一起给出去）。
 *
 * @param {string} name — 文件名（`project_x.md`）
 * @param {string[]} [tags] — 该条 frontmatter 的 tags
 * @param {object} external — `resolveExternal` 的产物
 */
export function isExposed(name, tags, external) {
  if (!external || !external.enabled) return false
  const why = exposedByOf(name, tags, external)
  // ⚠️ `'exclude'` 也是**不暴露** —— 它表示「这条被显式排除了」。
  // 只写 `!== 'none'` 会把「被排除」判成「暴露」（2026-12-04 由 `mirror-policy-test` 抓到）。
  return why !== 'none' && why !== 'exclude'
}

/**
 * 一批条目的暴露情况（面板的计数与导出共用）。
 *
 * 与 `isExposed` 的分工：那个回答「这一条」，这个回答「这一批里都有谁、凭什么」——
 * 面板要说「当前暴露 37 条」，导出要知道该写哪几个文件，两处不各算一遍。
 *
 * @param {Array<{name:string, tags?:string[]}>} entries
 * @param {object} external
 * @returns {{names:string[], count:number}}
 */
export function exposureOf(entries, external) {
  const names = []
  for (const e of Array.isArray(entries) ? entries : []) {
    if (e && isExposed(e.name, e.tags, external)) names.push(String(e.name))
  }
  names.sort()
  return { names, count: names.length }
}

/**
 * 副本 `MEMORY.md` 的正文（**重新生成**，不是复制主库索引）。
 *
 * 为什么必须是生成而不是复制：主库索引列着 `user_*` / `feedback_*` 的条目名 ——
 * 复制过去等于把「存在哪些你不给看的文件」一起泄露出去。
 *
 * @param {Array<{name:string, title?:string, description?:string, tags?:string[]}>} entries — 已按白名单过滤
 * @param {{stamp:string}} opts — `stamp` 由调用方给（纯函数不读时钟）
 */
export function buildMirrorIndex(entries, { stamp } = {}) {
  const rows = (Array.isArray(entries) ? entries : [])
    .map((e) => ({ name: String(e?.name ?? ''), title: String(e?.title ?? '').trim(), description: String(e?.description ?? '').trim() }))
    .filter((e) => e.name !== '')
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  const lines = [
    '# 记忆副本索引',
    '',
    '> 这份索引由 sage-mem 按**白名单**从主库导出，只列可以被外部读取的条目。',
    '> 手改会在下一次导出时被覆盖；主库的真索引不在这里，也不该在这里。',
    `> 生成时间：${String(stamp ?? '')} · 条目数：${rows.length}`,
    '',
  ]
  for (const r of rows) {
    const title = r.title || r.name.replace(/\.md$/i, '')
    lines.push(`- [${title}](${r.name})${r.description ? ` — ${r.description}` : ''}`)
  }
  return `${lines.join('\n')}\n`
}

/**
 * MCP 工具面能不能碰这个名字。
 *
 * 三条拒绝都是「外部 agent 只能读白名单副本」这条边界的落点：点文件（状态 / 端点发现）、
 * 不是 `.md`、带路径成分。名字合法之后**仍然**要按 `isExposed` 再判一次 —— 因为副本目录里
 * 可能留着上一轮导出、现在已经退出白名单的文件。
 */
export function isMirrorReadableName(name) {
  // `isPlainMdName` 在前：名字到这里已经是单段，`toLowerCase()` 与 `nameKey` 同义（理由见
  // `exposedByOf` 里那段「有意不换」的注释）。
  return typeof name === 'string' && isPlainMdName(name) && !name.startsWith('.') && name.toLowerCase() !== MIRROR_INDEX_NAME.toLowerCase()
}
