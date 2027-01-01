/**
 * sync 层 —— **纯逻辑**：三方比对分类器、清单解析、报告渲染（2.27.0）。
 *
 * 三层分工（见 `docs/2.27.0-plan.md`）：
 *   - 这里只有纯函数，**不 import 任何 `node:` 模块**，不起进程、不碰磁盘。
 *   - 拿不到磁盘的家伙（`manifest.js` / `base.js` / `remote.js`）负责把三个 Map 凑齐。
 *   - 分类与措辞的**唯一真相在这里**：别在 wiring 里另写一套判断。
 *
 * 为什么三方比对而不是两边比：只有「基线」能区分「我改的」与「本来就不一样」。
 * 基线是**每台机器各一份**的本地状态（`base.json`），天然不需要共享。
 *
 * 判据来源：本机《跨设备同步：决策级调研》（2026-11-24，不随仓库发布）§6 第 1 步。
 * 那一步的硬约束是**一个字节都不写** —— 本模块连写函数都没有。
 */
import { isValidSshHost } from './host.js'

/**
 * 一个文件在本次比对里的去向。
 *
 * 前 6 类对应报告 §6 第 1 步点名的四类（`remote-new` / `remote-changed` /
 * `local-changed` / `both-changed`），后 5 类是三态组合里剩下的现实情况 ——
 * 报告没点名不等于不会发生，**漏分类会让「未分类」静默消失**。
 */
export const SYNC_CLASSES = [
  'same',
  'remote-new',
  'local-new',
  'remote-changed',
  'local-changed',
  'both-changed',
  'both-new-diverged',
  'local-deleted-remote-changed',
  'local-changed-remote-deleted',
  'remote-deleted',
  'local-deleted',
  'inconsistent',
]

/** 需要人来裁决的类别（`same` 之外的差异里，这几类不能自动处理）。 */
export const CONFLICT_CLASSES = new Set([
  'both-changed',
  'both-new-diverged',
  'local-deleted-remote-changed',
  'local-changed-remote-deleted',
])

/** 会改变记忆目录内容的类别（2.27.0 只报告、不执行，`check.js` 据此打警告）。 */
export const ACTIONABLE_CLASSES = new Set([
  'remote-new',
  'local-new',
  'remote-changed',
  'local-changed',
  ...CONFLICT_CLASSES,
  'remote-deleted',
  'local-deleted',
])

/**
 * 一个位置的状态。
 *
 * `absent` 与 `new` 的区别：后者「有内容但没有基线」，不是「新增过」——
 * 首次同步时所有文件都是 `new`，这是正常的，不该刷成一片「两侧都改」。
 *
 * @param {string|undefined} value — 本次看到的 sha256
 * @param {string|undefined} base — 基线里的 sha256
 * @returns {'absent'|'new'|'same'|'changed'}
 */
export function stateOf(value, base) {
  if (value === undefined || value === null || value === '') return 'absent'
  if (base === undefined || base === null || base === '') return 'new'
  return value === base ? 'same' : 'changed'
}

/**
 * 三态 → 类别。纯查表，不含任何 IO。
 *
 * 表里出现 `inconsistent` 的组合是逻辑上矛盾的（例如「本地等于基线」+「远端没有基线」），
 * 真出现说明三个 Map 来源不一致 —— **宁可报出来，不要静默归进某一类**。
 *
 * @param {string} localSha
 * @param {string} remoteSha
 * @param {string} baseSha
 * @returns {string} 见 `SYNC_CLASSES`
 */
export function classifyOne(localSha, remoteSha, baseSha) {
  const L = stateOf(localSha, baseSha)
  const R = stateOf(remoteSha, baseSha)

  if (L === 'same' && R === 'same') return 'same'
  // 两边都没有、基线里有 = 两份都删了。对同步而言这是**一致**，
  // 不该因为「基线还记得它」就报成一个待处理差异。
  if (L === 'absent' && R === 'absent') return 'same'
  if (L === 'same' && R === 'absent') return 'remote-deleted'
  if (L === 'absent' && R === 'same') return 'local-deleted'
  if (L === 'same' && R === 'changed') return 'remote-changed'
  if (L === 'changed' && R === 'same') return 'local-changed'
  if (L === 'changed' && R === 'changed') return 'both-changed'
  if (L === 'absent' && R === 'new') return 'remote-new'
  if (L === 'new' && R === 'absent') return 'local-new'
  if (L === 'absent' && R === 'changed') return 'local-deleted-remote-changed'
  if (L === 'changed' && R === 'absent') return 'local-changed-remote-deleted'

  // 两侧都没有基线：两边各自新增。内容一致就当没差异（同一份记忆副本），
  // 不一致才是真歧义 —— 这正是「首次同步」最常见的形态。
  if (L === 'new' && R === 'new') return localSha === remoteSha ? 'same' : 'both-new-diverged'

  return 'inconsistent'
}

/** Map 取值，允许传普通对象（测试里手写更省事）。 */
function lookup(map, key) {
  if (!map) return undefined
  if (map instanceof Map) return map.get(key)
  return Object.prototype.hasOwnProperty.call(map, key) ? map[key] : undefined
}

/**
 * 三方比对。输入三张「文件名 → sha256」的表，输出逐文件结论。
 *
 * 名字集合取三张表的**并集** —— 只在基线和远端里有的文件（本地已删）也必须出现在结果里，
 * 只扫本地会看不见「远端把我删掉的东西改了」这类情况。
 *
 * @param {object} input
 * @param {Map<string,string>|object} input.local
 * @param {Map<string,string>|object} input.remote
 * @param {Map<string,string>|object} [input.base] — 缺省当空基线（首次同步）
 * @returns {{entries: Array<{name:string, class:string, local?:string, remote?:string, base?:string}>, counts: Record<string,number>, names: string[]}}
 */
export function classifySync({ local, remote, base } = {}) {
  const names = new Set([...keysOf(local), ...keysOf(remote), ...keysOf(base)])
  const sorted = [...names].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))

  const entries = []
  const counts = {}
  for (const c of SYNC_CLASSES) counts[c] = 0

  for (const name of sorted) {
    const localSha = lookup(local, name)
    const remoteSha = lookup(remote, name)
    const baseSha = lookup(base, name)
    const cls = classifyOne(localSha, remoteSha, baseSha)
    counts[cls] = (counts[cls] ?? 0) + 1
    entries.push({ name, class: cls, local: localSha, remote: remoteSha, base: baseSha })
  }

  return { entries, counts, names: sorted }
}

/** Map 或对象的键，统一成数组。 */
function keysOf(map) {
  if (!map) return []
  if (map instanceof Map) return [...map.keys()]
  return Object.keys(map)
}

/** 有差异的条目（`same` 之外的全部），按类别分组、组内按名字排序。 */
export function groupByClass(result) {
  const out = new Map()
  for (const c of SYNC_CLASSES) out.set(c, [])
  for (const e of result?.entries ?? []) {
    if (e.class === 'same') continue
    out.get(e.class).push(e.name)
  }
  for (const list of out.values()) list.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  return out
}

/** 有差异的条目总数（不含 `same`）。 */
export function diffCount(result) {
  return (result?.entries ?? []).filter((e) => e.class !== 'same').length
}

/** 需要人裁决的条目。 */
export function conflicts(result) {
  return (result?.entries ?? []).filter((e) => CONFLICT_CLASSES.has(e.class))
}

/**
 * 名字是否可接受：必须是一个 `.md` 基名。
 *
 * 不接受任何路径分隔符与 `..` —— 远端清单是**外部输入**，
 * 一个含 `../` 的名字就足够让后续步骤写到记忆目录之外。
 *
 * @param {string} name
 */
export function isSafeSyncName(name) {
  if (typeof name !== 'string') return false
  const n = name.trim()
  if (n === '' || n.length > 200) return false
  if (n.includes('/') || n.includes('\\') || n.includes('\0')) return false
  if (n === '.' || n === '..') return false
  /**
   * 扩展名判定，**不是名字比较**：上面三行已经拒掉了 `/` `\` `\0` 与 `.` / `..`，
   * 所以这里的 `.toLowerCase()` 与 `nameKey` 同义（本文件是零 import 的纯策略层，
   * 不为了字面统一去拉 `memory/naming.js` —— 它会经 `memory/config.js` 在 import 时读盘）。
   */
  if (!n.toLowerCase().endsWith('.md')) return false
  return true
}

/**
 * 解析 `sha256sum` 的输出（`<hex>  <path>` 每行一条）成 `名字 → sha256`。
 *
 * 容忍三件事：前后空行、`./` 前缀、路径里的空格（`sha256sum` 用两个空格分隔，
 * 所以要在**前 64 位之后的第一个双空格**处切，不能 `split(/\s+/)`）。
 *
 * 不安全或非 `.md` 的名字**直接丢掉并计数**，不抛错 —— 远端可能有编辑器备份
 * （`x.md~`）、隐藏文件、子目录产物，它们不该让整次同步失败。
 *
 * @param {string} text
 * @returns {{files: Map<string,string>, skipped: number}}
 */
export function parseRemoteManifest(text) {
  const files = new Map()
  let skipped = 0
  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line === '') continue
    const m = /^([0-9a-f]{64})\s+(.+)$/i.exec(line)
    if (!m) {
      skipped += 1
      continue
    }
    const sha = m[1].toLowerCase()
    let path = m[2].trim()
    // `tar`/`find` 有时给 `./名字`，统一去前缀
    while (path.startsWith('./')) path = path.slice(2)
    // 只认记忆目录**根**下的文件：子目录里的不算这次同步范围
    if (path.includes('/') || path.includes('\\')) {
      skipped += 1
      continue
    }
    if (!isSafeSyncName(path)) {
      skipped += 1
      continue
    }
    files.set(path, sha)
  }
  return { files, skipped }
}

// ── 拉取（2.28.0）────────────────────────────────────────────────
//
// 「看清楚」（2.27.0）之后的第一步动手。判断只有一条：
// **一侧动过、另一侧没动 = 可以搬；两侧都动过 = 人的事。**
//
// 为什么把动作表放在这里而不是 wiring 里：分类与处置必须共用同一张表。
// 一旦 `pull.js` 里另写一份 if 链，`classifyOne` 改了而处置没改，就会
// 悄悄搬一个本该留给人裁决的文件 —— 这类漂移没有任何功能测试能抓到。

/** 一个文件在这次拉取里能有的四种去向。 */
export const PULL_ACTIONS = ['import', 'overwrite', 'conflict', 'skip']

/**
 * 类别 → 动作（**唯一真相**）。
 *
 * 三条判据写在这，别处不许再判：
 *   1. `remote-new` 可以 import —— 本地根本没有这个文件，搬进来撞不到任何东西；
 *   2. `remote-changed` 可以 overwrite —— 本地等于基线 = 本地没动过（写入时还会再核一次 revision）；
 *   3. 其余一律不动。删除**永不自动执行**（远端删了我也不删本地），`inconsistent` 是逻辑矛盾，
 *      只报不猜。
 */
export const PULL_ACTION_OF = Object.freeze({
  same: 'skip',
  'remote-new': 'import',
  'local-new': 'skip',
  'remote-changed': 'overwrite',
  'local-changed': 'skip',
  'both-changed': 'conflict',
  'both-new-diverged': 'conflict',
  'local-deleted-remote-changed': 'conflict',
  // 远端已经删了 → 它那份正文根本不存在，凑不出「两份」。这类只报告，
  // 由人决定是「按远端删掉本地」还是「把本地这份推回去」—— 两个动作都不该自动做。
  'local-changed-remote-deleted': 'skip',
  'remote-deleted': 'skip',
  'local-deleted': 'skip',
  inconsistent: 'skip',
})

/** 类别的中文短名（报告与面板共用一处，别各写各的）。 */
export const CLASS_LABEL = {
  same: '一致',
  'remote-new': '远端新增',
  'local-new': '本地新增',
  'remote-changed': '仅远端改',
  'local-changed': '仅本地改',
  'both-changed': '两侧都改',
  'both-new-diverged': '两侧各自新增且内容不同',
  'local-deleted-remote-changed': '本地已删、远端改过',
  'local-changed-remote-deleted': '本地改过、远端已删',
  'remote-deleted': '远端已删',
  'local-deleted': '本地已删',
  inconsistent: '数据不一致（三张表对不上）',
}

/**
 * 渲染成 markdown 报告。
 *
 * 措辞纪律：**只陈述看见的事实，不给建议**。这一步不执行任何动作，
 * 写「建议合并」会让人以为插件要替它做决定。
 *
 * @param {object} input
 * @param {object} input.result — `classifySync()` 的返回值
 * @param {string} input.host
 * @param {string} input.remotePath
 * @param {string} [input.at] — ISO 时间
 * @param {boolean} [input.hasBase] — 之前有没有基线（决定首次同步的措辞）
 * @param {number} [input.skippedRemote] — 远端被跳过的条目数
 * @param {number} [input.skippedLocal] — 本地被跳过的条目数
 * @returns {string}
 */
export function renderSyncReport({ result, host, remotePath, at, hasBase, skippedRemote = 0, skippedLocal = 0 }) {
  const counts = result?.counts ?? {}
  const diff = diffCount(result)
  const risky = conflicts(result)
  const lines = []

  lines.push('# 跨设备同步 · 只读差异报告（2.27.0）')
  lines.push('')
  lines.push(`- 远端：\`${host}\` 的 \`${remotePath}\``)
  if (at) lines.push(`- 生成时间：${at}`)
  lines.push(`- 基线：${hasBase ? '有（上次同步的哈希表）' : '**无 —— 本次是首次同步，所有文件都按「新增」看**'}`)
  lines.push(`- 扫描：本地 ${countOf(result, 'local')} 个文件，已跳过 ${skippedLocal} 个；远端清单跳过 ${skippedRemote} 条`)
  lines.push('')

  if (diff === 0) {
    lines.push('**两侧完全一致，没有需要处理的差异。**')
    if (skippedRemote > 0 || skippedLocal > 0) {
      lines.push('')
      lines.push('> 注意：有被跳过的条目（非 `.md`、在子目录里、或名字不安全）。它们不在比对范围内。')
    }
    lines.push('')
    lines.push('> 这是只读检查。本次运行没有修改记忆目录里的任何文件。')
    return `${lines.join('\n')}\n`
  }

  lines.push(`共 **${diff}** 个文件有差异${risky.length > 0 ? `，其中 **${risky.length}** 个需要人来裁决` : ''}。`)
  lines.push('')
  lines.push('| 类别 | 数量 |')
  lines.push('|---|---|')

  const groups = groupByClass(result)
  for (const c of SYNC_CLASSES) {
    const n = groups.get(c)?.length ?? 0
    if (n === 0) continue
    const mark = CONFLICT_CLASSES.has(c) ? ' ⚠️' : ''
    lines.push(`| ${CLASS_LABEL[c] ?? c}${mark} | ${n} |`)
  }
  lines.push('')

  for (const c of SYNC_CLASSES) {
    const names = groups.get(c) ?? []
    if (names.length === 0) continue
    lines.push(`## ${CLASS_LABEL[c] ?? c}（${names.length}）`)
    lines.push('')
    for (const name of names) lines.push(`- \`${name}\``)
    lines.push('')
  }

  if (risky.length > 0) {
    lines.push('---')
    lines.push('')
    lines.push('> ⚠️ 标了 ⚠️ 的类别**不能自动处理**：两侧都动过同一个文件时，「谁赢」是人的决定，')
    lines.push('> 不是插件的决定。2.27.0 只出这份报告，一个字节都不写。')
    lines.push('')
  }

  lines.push('> 这是只读检查。本次运行没有修改记忆目录里的任何文件。')
  return `${lines.join('\n')}\n`
}

/** 统计某一边的有效条目数（报告抬头用）。 */
function countOf(result, side) {
  let n = 0
  for (const e of result?.entries ?? []) {
    if (e[side] !== undefined && e[side] !== null && e[side] !== '') n += 1
  }
  return n
}

/**
 * 把分类结果折成「每个文件一行、带去向」的清单（纯函数）。
 *
 * 返回**全部**条目（含 `skip`）：报告要把「我看见了但没动它」的也念出来，
 * 否则「本地新增的没搬回来」会变成一个看不见的洞 —— 那正是 2.18 那条
 * 「没写下来才叫遗漏」的同一个道理。
 *
 * @param {object} result — `classifySync()` 的返回值
 * @returns {Array<{name:string, class:string, action:string, local?:string, remote?:string}>}
 */
export function planPull(result) {
  return (result?.entries ?? []).map((e) => ({
    name: e.name,
    class: e.class,
    action: PULL_ACTION_OF[e.class] ?? 'skip',
    local: e.local,
    remote: e.remote,
  }))
}

/** 按去向计数（报告抬头与工具回执共用）。 */
export function pullSummary(plan = []) {
  const out = { import: 0, overwrite: 0, conflict: 0, skip: 0, total: 0 }
  for (const item of plan) {
    const a = PULL_ACTIONS.includes(item.action) ? item.action : 'skip'
    out[a] += 1
    out.total += 1
  }
  return out
}

/**
 * 渲染拉取报告。
 *
 * 措辞纪律与 2.27.0 的只读报告一致：**只陈述做了什么、没做什么**。
 * 差别只有一处 —— 这份报告在 `apply` 为真时说的是「已经发生的事」，
 * 所以动词要换成完成式；预演时全部用「将要」。
 *
 * @param {object} input
 * @param {Array} input.plan — `planPull()` 的结果
 * @param {string} input.host
 * @param {string} input.remotePath
 * @param {string} [input.at]
 * @param {boolean} [input.apply=false]
 * @param {boolean} [input.hasBase=true]
 * @param {Array<{name:string, status:string, code?:string, error?:string, conflictId?:string}>} [input.results]
 * @param {number} [input.skippedRemote]
 * @param {number} [input.skippedLocal]
 * @returns {string}
 */
export function renderPullReport({
  plan = [],
  host,
  remotePath,
  at,
  apply = false,
  hasBase = true,
  results = [],
  skippedRemote = 0,
  skippedLocal = 0,
}) {
  const summary = pullSummary(plan)
  const busy = summary.total - summary.skip
  const byName = new Map(results.map((r) => [r.name, r]))
  const lines = []

  lines.push(`# 跨设备同步 · 拉取报告（2.28.0）· ${apply ? '已执行' : '预演（dry-run）'}`)
  lines.push('')
  lines.push(`- 远端：\`${host}\` 的 \`${remotePath}\``)
  if (at) lines.push(`- 生成时间：${at}`)
  lines.push(`- 基线：${hasBase ? '有（上次同步的哈希表）' : '**无 —— 首次同步：只搬远端新增，不覆盖任何已有文件**'}`)
  lines.push(`- 扫描：本地 ${plan.length} 个参与比对；远端清单跳过 ${skippedRemote} 条，本地跳过 ${skippedLocal} 个`)
  lines.push('')

  if (busy === 0) {
    lines.push('**没有需要搬动的文件。**')
    if (summary.skip > 0) lines.push('')
    if (summary.skip > 0) lines.push(`> ${summary.skip} 个文件有差异但不该自动处理（见下），一个字节都没动。`)
    lines.push('')
    lines.push(apply ? '> 本次运行没有修改任何文件。' : '> 这是预演。加 `apply: true` 才会真的动手，但仍然只搬「一侧动过」的那些。')
    return `${lines.join('\n')}\n`
  }

  lines.push(
    `共 **${busy}** 个文件可以处理：搬入 **${summary.import}** / 覆盖 **${summary.overwrite}** / 留两份待裁决 **${summary.conflict}**；`
    + `另有 **${summary.skip}** 个差异项不处理。`,
  )
  lines.push('')

  const section = (title, action, note) => {
    const names = plan.filter((p) => p.action === action).map((p) => p.name)
    if (names.length === 0) return
    lines.push(`## ${title}（${names.length}）`)
    lines.push('')
    if (note) {
      lines.push(`> ${note}`)
      lines.push('')
    }
    for (const name of names) {
      const r = byName.get(name)
      lines.push(`- \`${name}\`${outcomeTail(r)}`)
    }
    lines.push('')
  }

  section('搬入（远端新增）', 'import', null)
  section('覆盖（本地没动过）', 'overwrite', apply ? '> 覆盖前已把本地原件备份到 `<状态根>/sync/backup/`。' : '> 本地那份会先备份到 `<状态根>/sync/backup/`。')
  section(
    '留两份待裁决（两侧都动过）',
    'conflict',
    '⚠️ 这些文件**没有**被任何一个版本覆盖。两份正文都写进了冲突记录，原件也另存一份；到「冲突」页签里裁决。',
  )

  const skipped = plan.filter((p) => p.action === 'skip' && p.class !== 'same')
  if (skipped.length > 0) {
    lines.push(`## 未处理（${skipped.length}）`)
    lines.push('')
    lines.push('> 这些差异**按设计不自动处理**：删除永不自动执行，本地新增要推出去是第 3 步的事。')
    lines.push('')
    for (const p of skipped) lines.push(`- \`${p.name}\`（${CLASS_LABEL[p.class] ?? p.class}）`)
    lines.push('')
  }

  lines.push(apply
    ? '> 本次运行只动了上面列出的文件；删除、索引重建、归档都没有发生。'
    : '> 这是预演，**记忆目录一个字节都没改**。确认清单无误后加 `apply: true`。')
  return `${lines.join('\n')}\n`
}

/** 一行尾巴：执行结果（冲突 / 失败）或空（成功与预演都不加尾巴）。 */
function outcomeTail(result) {
  if (!result) return ''
  if (result.status === 'conflict') return result.conflictId ? ` — 冲突记录 \`${result.conflictId}\`` : ' — 已留两份'
  if (result.status === 'failed') return ` — **未处理**：\`${result.code ?? 'error'}\` ${result.error ?? ''}`.trimEnd()
  return ''
}

// ── 推送（3.0.0）────────────────────────────────────────────────────
//
// 与拉取严格对称：**同一套分类、同一张三态表、同一批纪律**，只是动作方向相反。
// 这里不新增任何分类 —— 如果推送需要新的类别，说明分类器本身错了，该回去改它。

/** 一个文件在这次推送里能有的四种去向。 */
export const PUSH_ACTIONS = ['upload', 'overwrite', 'conflict', 'skip']

/**
 * 类别 → 推送动作（**唯一真相**）。
 *
 * 与 `PULL_ACTION_OF` 逐行对照着读：凡是拉取「搬进来」的，推送就「不处理」（那是对方的事）；
 * 凡是拉取「不处理」的，推送也不处理。只有两列真正反过来：
 *
 * | 类别 | 拉取 | 推送 |
 * |---|---|---|
 * | `local-new` | skip | **upload** |
 * | `local-changed` | skip | **overwrite** |
 * | `remote-new` | import | skip |
 * | `remote-changed` | overwrite | skip |
 *
 * 三条共同纪律（两个方向都不许破例）：
 *   1. **删除永不自动执行**。本地删了不推删除，远端删了也不替它删 —— 删除是唯一
 *      没有「留两份」兜底的破坏性动作，它必须由人明确做。
 *   2. **写之前核 revision**。拉取写本地要核本地 sha，推送写远端要核**远端** sha
 *      （清单是检查那一刻的事实，上传时可能已经变了）。
 *   3. **`inconsistent` 只报不猜**。
 *
 * `local-changed-remote-deleted` 推向 `skip` 而不是 conflict：远端那份正文已经不存在，
 * 凑不出「两份」。要「按远端删掉本地」还是「把本地推回去」，是人的决定，两个动作都不该自动做。
 */
export const PUSH_ACTION_OF = Object.freeze({
  same: 'skip',
  'remote-new': 'skip',
  'local-new': 'upload',
  'remote-changed': 'skip',
  'local-changed': 'overwrite',
  'both-changed': 'conflict',
  'both-new-diverged': 'conflict',
  'local-deleted-remote-changed': 'skip',
  'local-changed-remote-deleted': 'skip',
  'remote-deleted': 'skip',
  'local-deleted': 'skip',
  inconsistent: 'skip',
})

/**
 * 把分类结果折成「每个文件一行、带去向」的推送清单（纯函数）。
 *
 * 与 `planPull` 一样返回**全部**条目（含 `skip`）：报告要把「看见了但没动它」的也念出来，
 * 否则「本地删掉的那个没推出去」会变成一个看不见的洞。
 *
 * @param {object} result — `classifySync()` 的返回值
 * @returns {Array<{name:string, class:string, action:string, local?:string, remote?:string, base?:string}>}
 */
export function planPush(result) {
  return (result?.entries ?? []).map((e) => ({
    name: e.name,
    class: e.class,
    action: PUSH_ACTION_OF[e.class] ?? 'skip',
    local: e.local,
    remote: e.remote,
    base: e.base,
  }))
}

/** 按去向计数（报告抬头与工具回执共用）。 */
export function pushSummary(plan = []) {
  const out = { upload: 0, overwrite: 0, conflict: 0, skip: 0, total: 0 }
  for (const item of plan) {
    const a = PUSH_ACTIONS.includes(item.action) ? item.action : 'skip'
    out[a] += 1
    out.total += 1
  }
  return out
}

/**
 * 渲染推送报告。
 *
 * 与拉取报告同一套措辞纪律，多一节「门」：推送前必须先说清**凭什么**认为远端是自己的库
 * （状态目录 / 设备身份 / 是否已确认）。这一节不能省 —— 用户点「推送」时脑子里想的
 * 是「把我的记忆同步过去」，而插件必须让他看见「我确认过那是谁」。
 *
 * @param {object} input
 * @param {Array} input.plan — `planPush()` 的结果
 * @param {string} input.host
 * @param {string} input.remotePath
 * @param {string} [input.at]
 * @param {boolean} [input.apply=false]
 * @param {boolean} [input.hasBase=true]
 * @param {object} [input.gate] — `gateVerdict()` 的返回值（可缺省：预演前的早退路径）
 * @param {string} [input.gateLabel] — 门结论的中文短句（由 gate.js 提供，避免两处各写一份）
 * @param {string} [input.gateHint] — 门结论对应的「该怎么办」（同上，只有一份）
 * @param {Array<{name:string, status:string, code?:string, error?:string, conflictId?:string}>} [input.results]
 * @param {number} [input.bytes] — 将要 / 已经上传的总字节
 * @param {number} [input.skippedRemote]
 * @param {number} [input.skippedLocal]
 * @returns {string}
 */
export function renderPushReport({
  plan = [],
  host,
  remotePath,
  at,
  apply = false,
  hasBase = true,
  gate = null,
  gateLabel = '',
  gateHint = '',
  results = [],
  bytes = 0,
  skippedRemote = 0,
  skippedLocal = 0,
}) {
  const summary = pushSummary(plan)
  const busy = summary.total - summary.skip
  const byName = new Map(results.map((r) => [r.name, r]))
  const lines = []

  lines.push(`# 跨设备同步 · 推送报告（3.0.0）· ${apply ? '已执行' : '预演（dry-run）'}`)
  lines.push('')
  lines.push(`- 远端：\`${host}\` 的 \`${remotePath}\``)
  if (at) lines.push(`- 生成时间：${at}`)
  lines.push(`- 基线：${hasBase ? '有（上次同步的哈希表）' : '**无 —— 首次同步：只做排他新建，不覆盖远端任何已有文件**'}`)
  lines.push(`- 扫描：本地 ${plan.length} 个参与比对；远端清单跳过 ${skippedRemote} 条，本地跳过 ${skippedLocal} 个`)
  if (gate) {
    const who = gate.deviceId
      ? `（\`${gate.deviceId}\`${gate.deviceLabel ? ` · ${gate.deviceLabel}` : ''}）`
      : ''
    lines.push(`- 写入门：${gate.allow ? '✅' : '⛔️'} ${gateLabel || gate.reason}${who}`)
  }
  lines.push('')

  // 硬闸拦下时**不念计划**：计划是基于「远端可能是我的库」算出来的，而被拦下正是因为这个前提
  // 不成立。把一份「会传 12 个文件」的清单摆在一个拒绝回执里，读起来像是在建议照做。
  if (gate && gate.allow !== true && gate.needConfirm !== true) {
    lines.push('**推送被写入门拦下，什么都没做。**')
    lines.push('')
    if (gateHint) {
      lines.push(`> ${gateHint}`)
      lines.push('')
    }
    return `${lines.join('\n')}\n`
  }

  if (busy === 0) {
    lines.push('**没有需要推送的文件。**')
    if (summary.skip > 0) {
      lines.push('')
      lines.push(`> ${summary.skip} 个文件有差异但不该由推送处理（远端新增/改动是拉取的事，删除永不自动执行）。`)
    }
    lines.push('')
    lines.push(apply ? '> 本次运行没有修改任何文件。' : '> 这是预演。加 `apply: true` 才会真的动手。')
    return `${lines.join('\n')}\n`
  }

  lines.push(
    `共 **${busy}** 个文件可以处理：新建 **${summary.upload}** / 覆盖 **${summary.overwrite}** / 留两份待裁决 **${summary.conflict}**`
    + `（合计 ${bytes} 字节）；另有 **${summary.skip}** 个差异项不处理。`,
  )
  lines.push('')

  if (gate && gate.needConfirm === true) {
    lines.push('> ⛔️ 写入门还要一次**手工确认**：认过上面的远端身份之后，带 `confirm: true` 再来一次。')
    lines.push('> 预演不会留下任何痕迹 —— 只有带 `confirm` 的真推送才会把「这台设备是可信的」记进基线。')
    lines.push('')
  }

  const section = (title, action, note) => {
    const names = plan.filter((p) => p.action === action).map((p) => p.name)
    if (names.length === 0) return
    lines.push(`## ${title}（${names.length}）`)
    lines.push('')
    if (note) {
      lines.push(`> ${note}`)
      lines.push('')
    }
    for (const name of names) lines.push(`- \`${name}\`${outcomeTail(byName.get(name))}`)
    lines.push('')
  }

  section('新建（远端没有这个文件）', 'upload', '> 远端用**排他创建**：撞名一律转成冲突，不会覆盖任何已有文件。')
  section(
    '覆盖（远端等于基线，没动过）',
    'overwrite',
    apply
      ? '> 写入前已核对远端当前 revision；不一致的那几条没有覆盖。覆盖前旧版已备份到远端 `<状态根>/backup/`。'
      : '> 写入前会核对远端当前 revision；不一致就不覆盖。旧版会先备份到远端 `<状态根>/backup/`。',
  )
  section(
    '留两份待裁决（两侧都动过）',
    'conflict',
    '⚠️ 这些文件**不会**写到远端。远端那份正文已取回并存进冲突记录，到「冲突」页签里裁决。',
  )

  const skipped = plan.filter((p) => p.action === 'skip' && p.class !== 'same')
  if (skipped.length > 0) {
    lines.push(`## 未处理（${skipped.length}）`)
    lines.push('')
    lines.push('> 按设计不由推送处理：远端新增/改动归拉取；**删除永不自动执行**（两个方向都不）。')
    lines.push('')
    for (const p of skipped) lines.push(`- \`${p.name}\`（${CLASS_LABEL[p.class] ?? p.class}）`)
    lines.push('')
  }

  lines.push(apply
    ? '> 本次运行只动了上面列出的文件；删除、索引重建、归档都没有发生。'
    : '> 这是预演，**远端一个字节都没收，本地一个字节都没改**。确认清单无误后加 `apply: true`。')
  return `${lines.join('\n')}\n`
}

// ── 设置面（与 `mirror/policy.js` 的 resolveExternal / parseExternalPatch 对称）──
//
// 为什么放在 policy 里而不是 settings.js：**校验判据只有一份**。
// settings.js 负责读写文件，判「什么样的远端名算合法」由这里说了算。

/** 缺省同步设置：host 为空 = 没配，工具会明确拒绝而不是瞎猜一个远端。 */
export const DEFAULT_SYNC = { host: '', remotePath: '' }

/**
 * 把设置文件里那一段解析成生效值，顺带给出诊断。
 *
 * 坏值**不抛错**：把非法的那个字段清空并写进 `diagnostics`，
 * 让其余配置照常生效 —— 一个手滑的空格不该让整个同步功能消失。
 *
 * @param {unknown} raw — 设置文件里的 `sync` 段（任意值）
 * @returns {{sync: {host: string, remotePath: string}, diagnostics: string[]}}
 */
export function resolveSync(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const diagnostics = []

  let host = typeof input.host === 'string' ? input.host.trim() : ''
  let remotePath = typeof input.remotePath === 'string' ? input.remotePath.trim() : ''

  if (host !== '' && !isValidSshHost(host)) {
    diagnostics.push('远端主机名不合法（不能以 - 开头，不能含空白、控制字符或非法字符），已忽略')
    host = ''
  }
  if (remotePath !== '' && /[\0\n\r]/.test(remotePath)) {
    diagnostics.push('远端记忆目录不能含控制字符，已忽略')
    remotePath = ''
  }

  return { sync: { host, remotePath }, diagnostics }
}

/**
 * 面板/工具传来的补丁。与 `parseExternalPatch` 同一个返回形状（`{ok, patch}`），
 * 理由也一样：**绝不静默丢掉不认识的键** —— 手滑写错一个字段名却「保存成功」，
 * 比直接报错难受得多。
 *
 * @param {unknown} raw
 * @returns {{ok: boolean, patch?: object|null, error?: string}}
 */
export function parseSyncPatch(raw) {
  if (raw === undefined || raw === null) return { ok: true, patch: null }
  if (typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: 'sync 必须是一个对象' }
  const allowed = new Set(['host', 'remotePath'])
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) return { ok: false, error: `sync 里不认识的键：${key}` }
  }
  const out = {}
  if ('host' in raw) {
    if (typeof raw.host !== 'string') return { ok: false, error: 'sync.host 必须是字符串' }
    const host = raw.host.trim()
    // 空串允许（用来清空设置）；非空的一律过统一判据，免得前导 `-` 的选项注入
    // 与空白/控制字符绕过设置面，直到 ssh 那一层才炸。
    if (host !== '' && !isValidSshHost(host)) {
      return { ok: false, error: 'sync.host 不是合法的 SSH 主机名（不能以 - 开头，不能含空白、控制字符或非法字符）' }
    }
    out.host = host
  }
  if ('remotePath' in raw) {
    if (typeof raw.remotePath !== 'string') return { ok: false, error: 'sync.remotePath 必须是字符串' }
    out.remotePath = raw.remotePath.trim()
  }
  return { ok: true, patch: out }
}
