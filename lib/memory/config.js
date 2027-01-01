/**
 * sage-mem 记忆层 —— 目录位置、各项上限与引用纪律。
 *
 * 记忆目录 / 状态根怎么定、注入条数与体积上限是多少、`reserved.json` 保护名单怎么读，
 * 全在这儿。常量值与拆分前逐字一致。
 *
 * 3.6.x（审计阶段 3）：导入期所有「读 env / homedir / settings.json / reserved.json」
 * 收进 `createRuntimeConfig({ env, overrides })`。模块顶层导出仍是默认实例的兼容视图；
 * 传入显式 `env` 的实例不会再读 `process.env`，两套目录与上限可以在同一进程内互不污染地单测。
 */

import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, posix as posixPath, win32 as win32Path } from 'node:path'
import { INDEX_FILE_KEY, SESSION_LOG_KEY, isPlainMdName } from '../shared/md-name.js'
import { parseLimitValue } from '../shared/int-spec.js'

/**
 * 两个目录路径是否指向同一位置（Q09 归一化修复）。
 *
 * `resolveStateRoot` 旧写法是字符串全等 `memoryDir === MEMORY_DIR`：尾斜杠、Windows 的
 * 正反分隔符、或盘符 / 目录名大小写只要有一处不同，就会被判成「调用方传了别的目录」，
 * `SAGE_MEM_STATE_DIR` 覆写静默失效，状态根悄悄回到 `<dirname(memoryDir)>/.sage-mem`。
 * 这里先按平台用 path.resolve 归一化，再在 win32 语义下忽略大小写比较（NTFS 不区分大小写）。
 * 第三参可注入平台，便于在任意 CI 上单测 win32 语义（纯函数，不读 process.env / 不碰盘）。
 *
 * @param {unknown} a
 * @param {unknown} b
 * @param {string} [platform] — 默认 process.platform；可传 'win32' / 'posix' 做跨平台单测
 * @returns {boolean}
 */
export function isSameDir(a, b, platform = process.platform) {
  if (typeof a !== 'string' || typeof b !== 'string' || a === '' || b === '') return false
  const win = platform === 'win32'
  const paths = win ? win32Path : posixPath
  const ra = paths.resolve(a)
  const rb = paths.resolve(b)
  return win ? ra.toLowerCase() === rb.toLowerCase() : ra === rb
}

/** 只认非空字符串（空白串保持原样，沿用既有 `x || 默认` 的真值语义）。 */
function nonEmptyString(value) {
  return typeof value === 'string' && value !== '' ? value : ''
}

/**
 * 解析 home：overrides.home > 显式 env 的 USERPROFILE / HOME；只有默认实例（env === process.env）
 * 才调 homedir()。显式 env 下**绝不**回落到 process.env —— 即使调用方什么 home 都没给，
 * 也宁可得到相对路径 `.sage-mem/memory`，而不是偷偷读到本进程残留的 HOME/USERPROFILE。
 */
function resolveHome(envObj, overridesHome, envIsLive) {
  const fixed = nonEmptyString(overridesHome)
  if (fixed) return fixed
  if (envIsLive) return homedir()
  if (process.platform === 'win32') return nonEmptyString(envObj.USERPROFILE) || nonEmptyString(envObj.HOME)
  return nonEmptyString(envObj.HOME) || nonEmptyString(envObj.USERPROFILE)
}

/** 读一个整数型环境变量并在范围内收敛；取不到或非法就用默认值。 */
export function envInt(name, dflt, lo, hi, env = process.env) {
  // ⚠️ 必须先 trim：`Number('   ')` 是 **0** 而不是 NaN，于是纯空格的值会被
  // 当成「用户填了 0」——低于下限、被夹到 lo，静默变成「最小而不是默认」。
  // 实测过：`SAGE_MEM_MAX_RESULTS="   "` → 1。那与这行注释承诺的「非法就用默认值」相反。
  const raw = env?.[name]?.trim()
  if (raw === undefined || raw === '') return dflt
  const n = Number(raw)
  if (!Number.isFinite(n)) return dflt
  return Math.max(lo, Math.min(hi, Math.round(n)))
}

/**
 * 面板可改的 5 项注入上限 —— **唯一定义**（值 + 边界）。
 * 面板（`lib/settings.js`）、组合根、环境变量三处都从这里取，不再各写一份。
 */
export const LIMIT_SPECS = {
  maxResults: { env: 'SAGE_MEM_MAX_RESULTS', dflt: 10, lo: 1, hi: 30 },
  maxChars: { env: 'SAGE_MEM_MAX_CHARS', dflt: 1500, lo: 200, hi: 20000 },
  maxBaseline: { env: 'SAGE_MEM_MAX_BASELINE', dflt: 8, lo: 1, hi: 50 },
  maxSessionBytes: { env: 'SAGE_MEM_MAX_SESSION_BYTES', dflt: 60 * 1024, lo: 4096, hi: 512 * 1024 },
  staleDays: { env: 'SAGE_MEM_STALE_DAYS', dflt: 1, lo: 0, hi: 365 },
}
/**
 * 单项上限的**唯一**校验：非法返回 `undefined`，合法返回收敛到 `[lo, hi]` 的整数。
 *
 * 2.25.0 起实现在 `lib/shared/int-spec.js`：`mirror/policy.js`（纯逻辑层，不许 import 本模块，
 * 因为本模块在加载时就读盘）也要用同一套语义。这里 import 进来自己用、并原样转出 ——
 * `resolveLimits` 用的仍是同一个函数，判据没有第二份。
 */
export { parseLimitValue }

/**
 * 五项上限的**单一解析器**：持久设置 > 环境变量 > 内置默认。
 *
 * 为什么必须只有这一份（Q04）：旧实现里「启动生成的常量」只读环境变量，而面板的
 * `pendingLimits` 另写一套读 settings.json —— 于是 UI 永远显示「待重启」，
 * 重启却永远不会加载它。两处共用本函数后，优先级与校验不可能再各说一套。
 *
 * 诊断不静默：持久值不是数字 → 回落环境变量/默认并说明；越界 → 收敛到边界并说明。
 * 缺失（`hasOwnProperty` 为假）是正常状态，不产生诊断。
 *
 * @param {object|null|undefined} saved — `settings.json` 的 `limits` 段
 * @param {object} [env] — 默认 `process.env`（测试可注入，避免污染进程环境）
 * @returns {{limits: Record<string, number>, diagnostics: string[]}}
 */
export function resolveLimits(saved, env = process.env) {
  const limits = {}
  const diagnostics = []
  const savedObj = saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : null
  for (const [key, spec] of Object.entries(LIMIT_SPECS)) {
    const hasSaved = savedObj !== null && Object.prototype.hasOwnProperty.call(savedObj, key)
    let note = ''
    if (hasSaved) {
      const value = parseLimitValue(savedObj[key], spec)
      if (value !== undefined) {
        if (String(savedObj[key]).trim() !== String(value)) {
          note = `settings.json 的 ${key}=${JSON.stringify(savedObj[key])} 不是 [${spec.lo}, ${spec.hi}] 内的整数，已收敛为 ${value}`
        }
        limits[key] = value
        if (note) diagnostics.push(note)
        continue
      }
      note = `settings.json 的 ${key}=${JSON.stringify(savedObj[key])} 不是有效数字，已回落环境变量/默认值`
      diagnostics.push(note)
    }
    const envValue = parseLimitValue(env?.[spec.env], spec)
    limits[key] = envValue === undefined ? spec.dflt : envValue
  }
  return { limits, diagnostics }
}

/**
 * 启动期同步读 `<状态根>/settings.json`（模块常量只能同步取）。
 *
 * 「文件不存在」是正常状态（还未从面板保存过）；坏 JSON / 不是对象 / 读不动都返回
 * 一条诊断 —— **不静默回落默认**是 Q04 的验收项之一。
 */
function readSettingsFileAt(stateRoot) {
  const file = join(stateRoot, 'settings.json')
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch (err) {
    if (err?.code === 'ENOENT') return { file, data: null, diagnostics: [] }
    return { file, data: null, diagnostics: [`读 ${file} 失败（${err?.code || err?.message}），本次按环境变量/默认值生效`] }
  }
  try {
    const parsed = JSON.parse(text)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { file, data: null, diagnostics: [`${file} 不是 JSON 对象，本次按环境变量/默认值生效`] }
    }
    return { file, data: parsed, diagnostics: [] }
  } catch (err) {
    return { file, data: null, diagnostics: [`${file} 解析失败（${err?.message ?? err}），本次按环境变量/默认值生效`] }
  }
}

/**
 * 读使用者自己声明的额外保护名单：`<状态根>/reserved.json`，形如 `["a.md","b.md"]`。
 *
 * 读不到、JSON 坏、不是数组 —— 一律当空数组返回。**一份可选的保护名单，
 * 绝不该有能力让插件加载失败。**
 */
function readExtraReservedAt(stateRoot) {
  try {
    const arr = JSON.parse(readFileSync(join(stateRoot, 'reserved.json'), 'utf8'))
    if (!Array.isArray(arr)) return []
    return arr
      .map((s) => String(s).trim().toLowerCase())
      .filter((s) => isPlainMdName(s) && !s.startsWith('..'))
  } catch {
    return []
  }
}

/**
 * 构造一份完整、自洽的运行时配置（审计阶段 3：把导入期的 IO 与全局 env 收进显式参数）。
 *
 * - `env` 默认 `process.env`；传显式对象时，SAGE_MEM_DIR / SAGE_MEM_STATE_DIR / DSH_HOME /
 *   五项上限全部只从该对象读，settings.json 与 reserved.json 也只从该配置的 stateRoot 读。
 * - `overrides` 支持 memoryDir / stateRoot / sessionsRoot / home，优先级 overrides > env > 默认。
 * - 五项上限的优先级仍是 settings.json > env > 内置默认（与面板 pending 同一套 resolveLimits）。
 * - 返回的 resolveStateRoot / resolvePaths / readExtraReserved / readSettingsFileSync 都绑定
 *   本配置；其他子模块仍可继续 import 顶层兼容导出。
 *
 * @param {{env?: Record<string, string|undefined>, overrides?: {memoryDir?: string, stateRoot?: string, sessionsRoot?: string, home?: string}}} [options]
 */
export function createRuntimeConfig({ env = process.env, overrides = {} } = {}) {
  const envIsLive = env === process.env
  const envObj = env && typeof env === 'object' ? env : {}
  const o = overrides && typeof overrides === 'object' ? overrides : {}

  const home = resolveHome(envObj, o.home, envIsLive)

  const memoryDir = nonEmptyString(o.memoryDir)
    || nonEmptyString(envObj.SAGE_MEM_DIR)
    || join(home, '.sage-mem', 'memory')

  // sessionsRoot 的显式空串是合法覆写（「没有会话根」），与旧 resolvePaths 一致。
  const sessionsRoot = o.sessionsRoot !== undefined
    ? o.sessionsRoot
    : (nonEmptyString(envObj.DSH_HOME) ? join(envObj.DSH_HOME, 'sessions') : '')

  const fixedStateRoot = nonEmptyString(o.stateRoot)
  const capturedStateDirEnv = nonEmptyString(envObj.SAGE_MEM_STATE_DIR)
  const deriveStateRoot = (dir) => join(dirname(dir), '.sage-mem')

  // 默认实例（env === process.env）沿用旧行为：resolveStateRoot 每次现读 SAGE_MEM_STATE_DIR。
  // 显式 env 实例用创建时捕获的值 —— 配置是快照，之后改 env 对象不影响它。
  const currentStateDirEnv = () => {
    if (fixedStateRoot) return fixedStateRoot
    if (envIsLive) return nonEmptyString(process.env.SAGE_MEM_STATE_DIR)
    return capturedStateDirEnv
  }

  const stateRoot = currentStateDirEnv() || deriveStateRoot(memoryDir)

  /**
   * 状态根：覆写优先；等价路径（尾斜杠 / 分隔符 / win32 大小写）仍认作本配置的默认记忆目录。
   * 调用方显式传了**别的**目录时，状态跟着那个目录走（dirname(memoryDir)/.sage-mem）。
   */
  function resolveStateRootFor(dir = memoryDir) {
    if (isSameDir(dir, memoryDir)) {
      const explicit = currentStateDirEnv()
      return explicit || deriveStateRoot(memoryDir)
    }
    return deriveStateRoot(dir)
  }

  /** 路径组：memoryDir / stateRoot / sessionsRoot，显式覆写依次生效。 */
  function resolvePathsFor(pathOverrides = {}) {
    const p = pathOverrides && typeof pathOverrides === 'object' ? pathOverrides : {}
    const md = p.memoryDir || memoryDir
    const sr = typeof p.stateRoot === 'string' && p.stateRoot !== ''
      ? p.stateRoot
      : resolveStateRootFor(md)
    const sessions = p.sessionsRoot !== undefined ? p.sessionsRoot : sessionsRoot
    return { memoryDir: md, stateRoot: sr, sessionsRoot: sessions }
  }

  const STARTUP_SETTINGS = readSettingsFileAt(stateRoot)
  const STARTUP_LIMITS = resolveLimits(STARTUP_SETTINGS.data?.limits, envObj)
  const STARTUP_LIMIT_DIAGNOSTICS = [...STARTUP_SETTINGS.diagnostics, ...STARTUP_LIMITS.diagnostics]

  const MAX_RESULTS = STARTUP_LIMITS.limits.maxResults
  const MAX_CHARS_PER_FILE = STARTUP_LIMITS.limits.maxChars
  const MAX_BASELINE = STARTUP_LIMITS.limits.maxBaseline
  const MAX_SESSION_BYTES = STARTUP_LIMITS.limits.maxSessionBytes
  const STALE_DAYS = STARTUP_LIMITS.limits.staleDays

  const STATUS_RESERVE_RATIO = 0.05
  const STATUS_RESERVE = Math.max(1024, Math.min(4096, Math.round(MAX_SESSION_BYTES * STATUS_RESERVE_RATIO)))
  const CONTENT_BUDGET = MAX_SESSION_BYTES - STATUS_RESERVE

  const readSettingsFileSync = (root = stateRoot) => readSettingsFileAt(root)
  const readExtraReserved = (root = stateRoot) => readExtraReservedAt(root)
  const RESERVED_FILES = new Set([INDEX_FILE_KEY, SESSION_LOG_KEY, ...readExtraReserved()])

  const PATHS = Object.freeze(resolvePathsFor())
  const STATE_ROOT = PATHS.stateRoot

  return {
    memoryDir,
    stateRoot,
    sessionsRoot,
    home,
    PATHS,
    STATE_ROOT,
    STARTUP_SETTINGS,
    STARTUP_LIMITS,
    STARTUP_LIMIT_DIAGNOSTICS,
    MAX_RESULTS,
    MAX_CHARS_PER_FILE,
    MAX_BASELINE,
    MAX_SESSION_BYTES,
    STALE_DAYS,
    STATUS_RESERVE_RATIO,
    STATUS_RESERVE,
    CONTENT_BUDGET,
    RESERVED_FILES,
    NON_ENTRY_FILES,
    LIMIT_SPECS,
    resolveStateRoot: resolveStateRootFor,
    resolvePaths: resolvePathsFor,
    readExtraReserved,
    readSettingsFileSync,
  }
}

/**
 * 非记忆条目：不参与检索 / 不进星图 / 不出现在设置页列表里，读写也一律不通。
 *
 * 是 RESERVED_FILES 的子集，区别在「列不列出来」：MEMORY.md 是索引、
 * session-log.md 是追加型流水，两者都不是一条记忆；
 * 而使用者手写维护的重要记忆是正常记忆条目（它们该被检索到）。
 * （要出现在列表与星图里、要能读），只是不许从表单写/删。
 */
export const NON_ENTRY_FILES = new Set([
  INDEX_FILE_KEY,
  SESSION_LOG_KEY,
])

/**
 * 注入文本开头的引用纪律 —— **必须独立成节，不能压成一条 bullet**。
 *
 * Claude Code 对这条做过 A/B：同一句内容埋成 bullet 命中 0/3，独立成节 3/3，
 * 连标题措辞都验过。原因很实在：陈旧记忆被当事实引用时，「引用」这个动作本身
 * 会让它显得更权威而不是更可疑 —— 规矩得在**读这批内容之前**先立。
 *
 * 每次注入都带（约 150 字符），不按会话只带一次：它约束的是「这一批」怎么用，
 * 与批次绑定比与会话绑定更不容易失效。
 */
export const RECALL_DISCIPLINE = [
  '> **引用纪律**：以下是过去某一刻写下的记录，不是当前事实。',
  '> 提到文件路径先确认存在，提到函数 / 配置项先 grep，要据此动手前先核实当前代码。',
  '> 标了「保存于 N 天前」的尤其注意：其中的 `文件:行号` 很可能已经过期。',
  '> 「记忆里写着 X 存在」不等于「X 现在存在」。',
].join('\n')

/**
 * 2.0.0：有效性过滤（`invalid_at`）与矛盾抑制的总开关（设计稿 §11.2 Q8）。
 *
 * 为什么要有：这是本版唯一会**让注入内容变少**的行为变更。用户遇到「某条记忆怎么不来了」
 * 时，最便宜的处置应该是关掉它、而不是降级整个包（降级还会丢掉本版其它修复）。
 *
 * 只认**明确的关闭值**（`0` / `false` / `off`），其余一律当作开启 —— 「设了但拼错」
 * 不该悄悄把行为改回旧版；反过来，空值 / 未设 与 1.9.x 的差别只是多解析了三个键。
 *
 * ⚠️ **每次调用现读** `process.env`：测试要在子进程里设它，模块加载时读死就测不了。
 * （它不参与 createRuntimeConfig：消费方按次调用，作用域不是模块常量。）
 */
export function validityEnabled() {
  const raw = String(process.env.SAGE_MEM_VALIDITY ?? '').trim().toLowerCase()
  return !(raw === '0' || raw === 'false' || raw === 'off')
}

// ── 默认实例：模块加载时解析一次，既有顶层导出全部是它的兼容视图 ──────────────

const DEFAULT_CONFIG = createRuntimeConfig()

export const MEMORY_DIR = DEFAULT_CONFIG.memoryDir
/**
 * DSH 会话记录根目录。autodream 的门控靠它数「上次整理之后有几个会话更新」，
 * `memory+sessions` 输入源下也会在里面做定向搜索。取不到就是空串，
 * 门控会退化成「会话数 0 → 不触发」，而不是报错。
 */
export const SESSIONS_ROOT = DEFAULT_CONFIG.sessionsRoot
export const PATHS = DEFAULT_CONFIG.PATHS
export const STATE_ROOT = DEFAULT_CONFIG.STATE_ROOT

export const resolveStateRoot = DEFAULT_CONFIG.resolveStateRoot
export const resolvePaths = DEFAULT_CONFIG.resolvePaths
export const readSettingsFileSync = DEFAULT_CONFIG.readSettingsFileSync
export const readExtraReserved = DEFAULT_CONFIG.readExtraReserved

/**
 * 启动期一次性解析的结果。**面板与引擎看到的是同一份**（`getSettings` 的 pending
 * 走同一个 `resolveLimits`，只是输入换了下一次读到的文件内容）。
 */
export const STARTUP_SETTINGS = DEFAULT_CONFIG.STARTUP_SETTINGS
export const STARTUP_LIMITS = DEFAULT_CONFIG.STARTUP_LIMITS
export const STARTUP_LIMIT_DIAGNOSTICS = DEFAULT_CONFIG.STARTUP_LIMIT_DIAGNOSTICS

/**
 * 一次注入最多带几条记忆。
 *
 * 5 → 10：**记忆条数 ÷ 注入名额 ≈ 命中率上限**，名额 5 时那个上限低到
 * 的根因就在这个比值上。名额翻倍是提升召回最直接的一手，代价是每轮多约 7.5K
 * 字符的上下文。**这个数字该由实测决定**，所以留了设置页（`settings.json`）与
 * `SAGE_MEM_MAX_RESULTS` 两个覆写口（优先级：设置页 > 环境变量 > 默认值）。
 */
export const MAX_RESULTS = DEFAULT_CONFIG.MAX_RESULTS

/** 单条记忆注入的字符上限。 */
export const MAX_CHARS_PER_FILE = DEFAULT_CONFIG.MAX_CHARS_PER_FILE

/**
 * baseline 名额。
 *
 * baseline 条目通常不多，卡在 5 只会让靠后的条目永不出现——
 * 而 baseline 恰恰是短问题、恢复会话时唯一的兜底。现在放到 8，
 * 排序见下面「按显式优先级排，不按文件名」那段。
 */
export const MAX_BASELINE = DEFAULT_CONFIG.MAX_BASELINE

/**
 * 单会话累计注入字节上限 —— 到顶以后这个会话就不再注入新的记忆。
 *
 * 为什么要有：条数上限（MAX_RESULTS）管的是「一次」注入多少，管不了「一场会话注
 * 多少次」。长会话里问题一直在换、检索签名一直在变，于是走一步注一批，累积没有
 * 上限 —— 实测某个高重合的短问题一次就注 7,700 字符，八次就到 60 KB。
 * Claude Code 有同一层闸门（`MAX_SESSION_BYTES = 60 * 1024`，到顶**彻底停止**预取），
 * 本插件此前只有单条上限、没有会话上限。
 *
 * 60 KB 是与 CC 对齐的起点、不是实测出来的数字 —— 留了 SAGE_MEM_MAX_SESSION_BYTES
 * 覆写口，量过再定。
 */
export const MAX_SESSION_BYTES = DEFAULT_CONFIG.MAX_SESSION_BYTES

/**
 * 状态卡预留占总预算的比例，以及它的上下夹逼区间。
 *
 * **为什么要把 60 KB 拆成两本账**：到顶之后旧行为是 `parts.length === 0` → 一个字都不注，
 * 连「为什么没注、还能怎么查」都没有。而那个上限是本插件**自己定的**（不是宿主约束），
 * 所以完全可以给它留一份固定额度。
 *
 * 5% 与 [1 KB, 4 KB] 的取值：状态卡单张上限 512 字节，4 KB 够发 8 张；而 4 KB 在
 * 60 KB 里占 6.7%，不至于挤掉正文。**总上限数字保持不变** —— 面板滑杆、既有文档、
 * 用户对「60 KB」的直觉都不用改。
 */
export const STATUS_RESERVE_RATIO = DEFAULT_CONFIG.STATUS_RESERVE_RATIO
export const STATUS_RESERVE = DEFAULT_CONFIG.STATUS_RESERVE

/**
 * 正文可用额度 = 总上限 − 状态卡预留。
 *
 * 两本账**互不借用**：正文池满了仍然发得出卡（卡的额度本来就留着，这正是预留的意义），
 * 而卡池满了不会再从正文池借 —— 借了等于把「预留」这件事作废。
 */
export const CONTENT_BUDGET = DEFAULT_CONFIG.CONTENT_BUDGET

/**
 * 注入文本里标「保存于 N 天前」的门槛（天）。超了才标；0 = 每条都标。
 *
 * 为什么用「N 天前」而不是日期：模型不擅长日期算术，绝对时间戳几乎不触发陈旧
 * 推理，相对天数才会。为什么需要它：陈旧记忆被当事实引用时，「引用」这个动作
 * 本身会让它显得更权威、而不是更可疑。
 */
export const STALE_DAYS = DEFAULT_CONFIG.STALE_DAYS

/**
 * 结构性保留名：设置页的写/删方法一律不得触碰。
 *
 * 只列**结构决定必须保护**的两个：
 *   1. `MEMORY.md` —— 索引。它被整份覆盖就等于索引没了（「+ 添加记忆」表单是照
 *      buildFrontmatter() 重建 frontmatter 的，原有内容一个字都留不下）。
 *   2. `session-log.md` —— 追加型流水，体量最大，同样经不起一份重建。
 *
 * ⚠️ **除了这两个，别把任何具体记忆的文件名写死在这里。**
 * 「哪几条记忆特别要紧」是**使用者的私事**——把它编进随包发布的代码，等于把作者的
 * 记忆主题发给每一个装这个插件的人。
 * 用户自己的保护名单放在 `<状态根>/reserved.json`（JSON 字符串数组），见上。
 *
 * ⚠️ 全部小写存放，比较一律走 nameKey()（NTFS 不区分大小写，集合里放 'MEMORY.md'
 * 而拿 'memory.md' 去 has() 是查不到的 —— 曾经就是这个漏洞：表单里填 memory.md
 * 就能整份覆盖索引，deleteFile 还能不可逆删掉它）。
 */
export const RESERVED_FILES = DEFAULT_CONFIG.RESERVED_FILES

/**
 * 单文件体积上限（字节）。定 512 KB 的理由：
 *   - 单条正文通常在几十 KB 以内，索引与流水都排除在外，
 *     512 KB 是它的 26 倍，任何正常记忆都够用；
 *   - 记忆是要塞进 system prompt 的，一条 512 KB 的记忆本身就等于把上下文撑爆——
 *     到这个量级基本可以判定是写错了目标（比如把日志、代码贴进来）。
 * 与 lib/typert.host.js 的 fileContentSchema.max(512 * 1024) 保持一致。
 */
export { MAX_FILE_BYTES } from '../shared/limits.js'
