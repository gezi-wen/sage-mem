#!/usr/bin/env node
/**
 * name-basename-test.mjs — 「名字比较只有一份基准」的守卫（2.33.4）
 *
 * ## 病根
 *
 * `lib/memory/naming.js:16` 的 `nameKey(raw) = basename(String(raw)).toLowerCase()` 自称
 * 「**唯一**的名字比较基准（保留名、非条目名、扫描过滤全走它）」，但 `lib/` 下有一批
 * `.toLowerCase()` 绕过它。两者的差别只在**带目录成分的输入**上露出来：
 *
 *     nameKey('../MEMORY.md')            === 'memory.md'    ← basename 那半挡掉路径
 *     '../MEMORY.md'.toLowerCase()       === '../memory.md' ← 原样留着
 *
 * 后果不是崩溃，而是**判据静默失配**：同一个文件在写侧与读侧得到两个不同的键。
 * 已发生过的形态（本套件钉的就是这些）：
 *   · 台账写侧存原始写法、读侧按小写查 → 名字带大写时「这条记忆从没被用过」，
 *     而自动归档阈值的唯一数据源就是这份台账；
 *   · 名字里带 `..` 时，台账的键会原样落盘，而回收死键那一步是
 *     `stat(join(memoryDir, key))` —— 键不是单段就等于让一个外部字符串决定 stat 的目标。
 *
 * ## 这一份守三件事
 *
 *   1. **归一基准本身**：三种写法（`../MEMORY.md` / `a/b.md` / `MEMORY.MD`）在
 *      保留名 / 非条目名 / safeName 上给出同一个结论；
 *   2. **写侧与读侧同一个基准**：台账键（`recordAccess` / `recordRead`）与查表
 *      （`pickReconcileCandidates` / `idleDays`）必须互相认得出来；
 *   3. **外部名字只认单段**：审计的索引链接、模型的 file 参数、MCP 面的 name
 *      都不许把带路径的写法**洗净**成合法条目（洗净比拒绝更糟：它会悄悄改名字）。
 *
 * ## 反向对照（判据不许恒真）
 *
 * 每条正向断言都配一条正常名字（`project_x.md`）的对照：它必须原样通过、且**不**被判成
 * 保留名。少了这一半，「把什么都判成保留名」也能让上半部分全绿 —— 那是更大的错误。
 *
 * 用法: node test/name-basename-test.mjs
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * 模块顶层读 env（`MEMORY_DIR` / `STATE_ROOT` / `ACCESS_LEDGER_FILE` 都是模块常量），
 * 所以三个目录必须在 import 之前定好，且全程只碰临时目录。
 */
const sandbox = join(tmpdir(), `sage-mem-name-basename-${process.pid}`)
const memDir = join(sandbox, 'memory')
const stateDir = join(sandbox, '.sage-mem')
mkdirSync(stateDir, { recursive: true })
// ⚠️ `memDir` **故意不创建**：`flushAccess` 的「回收死键」在扫不到目录时会整体跳过
// （`currentMemoryNames` 返回 null）。本套件要断言的是**写进去的是什么键**，
// 若顺手让它回收，三个输入里有两个会在断言之前就被删掉 —— 那样失败原因就不是我们要看的那个了。
mkdirSync(join(sandbox, 'dsh-home'), { recursive: true })
process.env.SAGE_MEM_DIR = memDir
process.env.SAGE_MEM_STATE_DIR = stateDir
process.env.DSH_HOME = join(sandbox, 'dsh-home')

const LIB = new URL('../lib/', import.meta.url)
const naming = await import(new URL('memory/naming.js', LIB).href)
const access = await import(new URL('memory/access.js', LIB).href)
const { pickReconcileCandidates } = await import(new URL('autodream/reconcile.js', LIB).href)
const { auditMemoryDir, indexLinks } = await import(new URL('autodream/audit.js', LIB).href)
const { safeMemoryPath } = await import(new URL('autodream/tools.js', LIB).href)
const mirror = await import(new URL('mirror/policy.js', LIB).href)

const { nameKey, isReserved, isNonEntry, safeName } = naming

let pass = 0
let fail = 0
function ok(cond, name, extra = '') {
  if (cond) { pass++; console.log(`  PASS ${name}`) }
  else { fail++; console.log(`  FAIL ${name}${extra ? ' — ' + extra : ''}`) }
}
function group(t) { console.log(`== ${t} ==`) }

/** 三种写法：带目录成分（相对上跳）/ 带目录成分（子目录）/ 大小写变体。 */
const PATHS = ['../MEMORY.md', 'a/b.md', 'MEMORY.MD']
/** 反向对照用的正常名字：它是记忆条目、不是保留名、没有路径成分。 */
const ORDINARY = 'project_x.md'

/** 名字里带路径成分吗（台账 / 索引目标一律不许带）。 */
const hasSeparator = (s) => String(s).includes('/') || String(s).includes('\\')

const LEDGER = access.ledgerFileFor(memDir)
const DAY = 86400000
const NOW = 1_700_000_000_000

// ─────────────────────────────────────────────────────────────
group('0. 归一基准本身：三种写法必须收敛到同一个键')
{
  ok(nameKey('../MEMORY.md') === 'memory.md', "nameKey('../MEMORY.md') → memory.md（basename 那半）", nameKey('../MEMORY.md'))
  ok(nameKey('a/b.md') === 'b.md', "nameKey('a/b.md') → b.md", nameKey('a/b.md'))
  ok(nameKey('MEMORY.MD') === 'memory.md', "nameKey('MEMORY.MD') → memory.md（大小写那半）", nameKey('MEMORY.MD'))
  for (const p of PATHS) ok(!hasSeparator(nameKey(p)), `nameKey(${JSON.stringify(p)}) 里没有路径成分`, nameKey(p))
  ok(isReserved('../MEMORY.md') && isReserved('MEMORY.MD'), '保留名：带路径的写法与大小写变体都算保留名')
  // `a/b.md` 的 basename 是 `b.md`，它不是保留名 —— 这一条同时证明「带路径 ≠ 一律算保留」。
  ok(!isReserved('a/b.md'), 'a/b.md 不是保留名（basename 是 b.md）')
  ok(isNonEntry('../MEMORY.md') && isNonEntry('MEMORY.MD'), '非条目名：同上两种写法都认')
  ok(safeName('../MEMORY.md') === null && safeName('a/b.md') === null, 'safeName：带路径的两条一律拒（不洗净）')
}

group('1. 【反向对照】正常名字必须原样通过，不许被判成保留名')
{
  ok(nameKey(ORDINARY) === ORDINARY, `nameKey(${ORDINARY}) 原样`, nameKey(ORDINARY))
  ok(!isReserved(ORDINARY), `${ORDINARY} 不是保留名（判据不是恒真）`)
  ok(!isNonEntry(ORDINARY), `${ORDINARY} 不是非条目名`)
  ok(safeName(ORDINARY) === ORDINARY, `safeName(${ORDINARY}) 原样返回`)
  // 正向对照的另一半：保留名集合本身不是空的（否则上面四条「不是保留名」毫无信息量）。
  ok(isReserved('MEMORY.md') && isReserved('session-log.md'), '保留名集合仍然认得两个内置名')
}

// ─────────────────────────────────────────────────────────────
group('2. 台账写侧：键必须是 nameKey（不是原文，也不是纯 toLowerCase）')
{
  /** 写一批 → 落盘 → 直接读 JSON（不走 `readAccessLedger`，读侧自己也做归一）。 */
  const keysAfter = async (write) => {
    access.__resetAccessPendingForTest()
    rmSync(LEDGER, { force: true })
    write()
    const r = await access.flushAccess(memDir)
    ok(r.ok === true, `  （前置）flushAccess 成功`, JSON.stringify(r))
    if (!r.ok) return null
    return Object.keys(JSON.parse(readFileSync(LEDGER, 'utf8')).files)
  }

  const k1 = await keysAfter(() => access.recordAccess(['../MEMORY.md'], NOW))
  ok(k1 && k1.length === 1 && k1[0] === 'memory.md',
    "recordAccess(['../MEMORY.md']) 落成键 memory.md（保留名语义）", JSON.stringify(k1))
  ok(k1 && !k1.some(hasSeparator), '台账键里没有路径成分（回收死键那步拿它 join 目录）', JSON.stringify(k1))

  const k2 = await keysAfter(() => access.recordAccess(['a/b.md'], NOW))
  ok(k2 && k2.length === 1 && k2[0] === 'b.md',
    "recordAccess(['a/b.md']) 落成键 b.md（basename，不是 a/b.md）", JSON.stringify(k2))
  ok(k2 && !k2.some(hasSeparator), '台账键里没有路径成分', JSON.stringify(k2))

  const k3 = await keysAfter(() => access.recordRead('MEMORY.MD', 'sha256:x', NOW))
  ok(k3 && k3.length === 1 && k3[0] === 'memory.md',
    "recordRead('MEMORY.MD') 落成键 memory.md（大小写归一）", JSON.stringify(k3))

  // 读侧（readAccessLedger）也走同一个基准：旧台账里手写的带路径键不许原样递出去。
  access.__resetAccessPendingForTest()
  rmSync(LEDGER, { force: true })
  mkdirSync(stateDir, { recursive: true })
  writeFileSync(LEDGER, JSON.stringify({ v: 2, files: { '../MEMORY.md': { injected: NOW, read: 0, readRev: '' } } }), 'utf8')
  const legacy = await access.readAccessLedger(LEDGER)
  ok(!Object.keys(legacy).some(hasSeparator), 'readAccessLedger 不把带路径的旧键原样递出去', JSON.stringify(Object.keys(legacy)))
  ok(access.injectedAt(legacy['memory.md']) === NOW, '旧键被归一成 memory.md', JSON.stringify(Object.keys(legacy)))
  rmSync(LEDGER, { force: true })
}

// ─────────────────────────────────────────────────────────────
group('3. 台账读侧：写侧与查侧必须认得同一份台账')
{
  const stale = (file) => ({ file, mtime: NOW - 30 * DAY })
  const fresh = { injected: NOW - 1 * DAY }
  const hit = (entries, ledger) => pickReconcileCandidates({ entries, ledger, now: NOW }).length

  // 目录扫描的名字带大写、台账键是小写（写侧归一之后的形态）
  ok(hit([stale('Project_X.md')], { 'project_x.md': fresh }) === 1,
    '对账：目录名 Project_X.md ↔ 台账键 project_x.md 认得出来')
  /**
   * 反过来那一半（台账是旧写法的大写）不靠直接喂假台账来验 —— 那样测的是「函数能不能
   * 吃任意写法」，而不是真实链路。真链路是：**盘上的旧键先过 `readAccessLedger` 的归一**，
   * 对账看到的一定是规范形。所以这里从一份真的旧台账文件走一遍。
   */
  rmSync(LEDGER, { force: true })
  writeFileSync(LEDGER, JSON.stringify({ v: 2, files: { 'Project_X.md': fresh } }), 'utf8')
  const legacyLedger = await access.readAccessLedger(LEDGER)
  ok(hit([stale('project_x.md')], legacyLedger) === 1,
    '对账：盘上旧写法（Project_X.md）的台账经读盘归一后仍然认得出来', JSON.stringify(Object.keys(legacyLedger)))
  rmSync(LEDGER, { force: true })

  // 三种写法作为目录名（接口 / 扫描的输入）时，都要落到 memory.md / b.md 这两个键上
  ok(hit([stale('../MEMORY.md')], { 'memory.md': fresh }) === 1,
    "对账：条目名 '../MEMORY.md' 归一到 memory.md 后命中台账")
  ok(hit([stale('MEMORY.MD')], { 'memory.md': fresh }) === 1,
    "对账：条目名 'MEMORY.MD' 归一到 memory.md 后命中台账")
  ok(hit([stale('a/b.md')], { 'b.md': fresh }) === 1,
    "对账：条目名 'a/b.md' 归一到 b.md 后命中台账")

  // 反向对照：完全不同的名字仍然不许命中（否则「同名归一」就变成了「都能对上」）
  ok(hit([stale('project_y.md')], { 'project_x.md': fresh }) === 0,
    '【反向对照】project_y.md 撞不上 project_x.md 的台账')

  /**
   * idleDays 与对账查的是同一份台账 —— 判据只有一份，两处都得认。
   * 夹具刻意让两条路给出**不同的数**：台账说 2 天、frontmatter 的 updated 说 10 天。
   * 这样「命中了台账」与「回落到 updated」在断言里分得开，不会因为两边恰好相等而假绿。
   */
  const T_LEDGER = Date.parse('2020-01-09T00:00:00Z')
  const T_NOW = Date.parse('2020-01-11T00:00:00Z')
  const LEDGER_DAYS = 2
  const FALLBACK_DAYS = 10
  const rec = (file) => ({ file, updated: '2020-01-01T00:00:00Z', mtimeMs: 0 })
  const idle = (file) => access.idleDays(rec(file), { 'memory.md': { injected: T_LEDGER } }, T_NOW)
  ok(idle('MEMORY.MD') === LEDGER_DAYS, "idleDays：'MEMORY.MD' 认得出 memory.md 的台账", String(idle('MEMORY.MD')))
  ok(idle('../MEMORY.md') === LEDGER_DAYS, "idleDays：'../MEMORY.md' 认得出 memory.md 的台账", String(idle('../MEMORY.md')))
  ok(idle('a/b.md') === FALLBACK_DAYS, "idleDays：'a/b.md' 用的是自己的记录（basename b.md，不是 memory.md）", String(idle('a/b.md')))
  ok(access.idleDays(rec(ORDINARY), { [ORDINARY]: { injected: T_LEDGER } }, T_NOW) === LEDGER_DAYS,
    '【反向对照】正常名字照旧认得出自己的台账')
}

// ─────────────────────────────────────────────────────────────
group('4. 审计入口：外部名字进来之前就已经被挡成单段')
{
  // 索引链接是审计里**唯一**的外部名字来源（其余来自 readdir，天生单段）。
  ok(indexLinks('- [x](../MEMORY.md)').length === 0, '索引链接带 ../ 的不进名字池')
  ok(indexLinks('- [x](a/b.md)').length === 0, '索引链接带子目录的不进名字池')
  // ⚠️ 这里用 `Memory.md`（扩展名小写）而不是 `MEMORY.MD`：`INDEX_LINK_RE` 的 `\.md`
  // 是区分大小写的，大写扩展名的链接压根不算链接 —— 那是扩展名判据的事，不是名字基准的事，
  // 本套件不该把两种口径混在一条断言里。
  ok(indexLinks('- [x](Memory.md)').length === 1 && nameKey(indexLinks('- [x](Memory.md)')[0].target) === 'memory.md',
    '索引链接的大小写变体进池，且归一后是 memory.md')

  let n = 0
  const auditDir = async (files) => {
    const dir = join(sandbox, `audit-${n++}`)
    mkdirSync(dir, { recursive: true })
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text, 'utf8')
    return auditMemoryDir(dir)
  }
  const fm = (type) => `---\nname: x\ntype: ${type}\ndescription: 夹具\n---\n\n# x\n\n正文\n`

  // 索引里写大小写变体的目标：两侧都按 nameKey 比，不该冒悬空/漏索引。
  const a = await auditDir({ 'project_a.md': fm('project'), 'MEMORY.md': '- [A](Project_A.md)\n' })
  ok(a.dangling.length === 0, '审计：索引链接 Project_A.md 不算悬空', JSON.stringify(a.dangling))
  ok(a.unlisted.length === 0, '审计：project_a.md 被列表里的小写变体裁到了', JSON.stringify(a.unlisted))

  // 索引本身的文件名是大小写变体时，仍然被认成索引（不是一条记忆）。
  const b = await auditDir({ 'project_a.md': fm('project'), 'Memory.MD': '- [A](project_a.md)\n' })
  ok(b.fileCount === 1, '审计：Memory.MD 被认成索引，不计入条目数', String(b.fileCount))

  // `Session-Log.MD`（大写变体）必须走 AUDIT_SKIP_FILES —— 那是**审计自己的**跳过名单，
  // 只有 session-log.md 一条，故意比 NON_ENTRY_FILES 窄（见 audit.js 的注释）。
  const c = await auditDir({ 'project_a.md': fm('project'), 'Session-Log.MD': '流水\n', 'MEMORY.md': '- [A](project_a.md)\n' })
  ok(c.fileCount === 1 && c.problems === 0, '审计：Session-Log.MD 按名字归一后被跳过，且不产问题', `fileCount=${c.fileCount} problems=${c.problems}`)

  // 反向对照：真条目一条不少。
  const d = await auditDir({ 'project_a.md': fm('project'), 'project_b.md': fm('project'), 'MEMORY.md': '- [A](project_a.md)\n- [B](project_b.md)\n' })
  ok(d.fileCount === 2, '【反向对照】两条真条目都数进来了', String(d.fileCount))
}

// ─────────────────────────────────────────────────────────────
group('5. 工具面与 MCP 面：带路径的名字一律拒，不许「洗净」成合法条目')
{
  const p1 = safeMemoryPath(memDir, '../MEMORY.md')
  ok(p1 === null, "safeMemoryPath('../MEMORY.md') → null（拒）", String(p1))
  const p2 = safeMemoryPath(memDir, 'a/b.md')
  ok(p2 === null, "safeMemoryPath('a/b.md') → null（拒）", String(p2))
  const p3 = safeMemoryPath(memDir, 'MEMORY.MD')
  ok(p3 !== null && nameKey(p3) === 'memory.md', "safeMemoryPath('MEMORY.MD') 归一后是 memory.md", String(p3))
  const p4 = safeMemoryPath(memDir, ORDINARY)
  ok(p4 !== null && nameKey(p4) === ORDINARY, `【反向对照】safeMemoryPath(${ORDINARY}) 原样通过`, String(p4))

  ok(mirror.isMirrorReadableName('../MEMORY.md') === false, "isMirrorReadableName('../MEMORY.md') → false")
  ok(mirror.isMirrorReadableName('a/b.md') === false, "isMirrorReadableName('a/b.md') → false")
  ok(mirror.isMirrorReadableName('MEMORY.MD') === false, "isMirrorReadableName('MEMORY.MD') → false（索引不是可读条目）")
  ok(mirror.isMirrorReadableName(ORDINARY) === true, `【反向对照】isMirrorReadableName(${ORDINARY}) → true`)
}

console.log('')
// 收尾：只删自己建的临时目录（ai 夹具与台账都在这一个 sandbox 里）。
try { rmSync(sandbox, { recursive: true, force: true }) } catch { /* 删不掉不影响判定 */ }
console.log(`结果：${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
