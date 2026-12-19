/**
 * D1 行为断言：面板 API 六条 remote（体检 / 归档候选 / 设置 / 保留名原样读写）。
 *
 * 全部只碰临时目录（SAGE_MEM_DIR / SAGE_MEM_STATE_DIR，必须在 import lib 之前设好）。
 * 重点守三件事：① 体检与候选**不另写一套实现**；② 设置项的「已生效 vs 待生效」诚实；
 * ③ 保留名原样读写：逐字节进、逐字节出，且体积上限**不是** 512 KB。
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fsIsCaseInsensitive } from './_platform.mjs'

const sandbox = join(tmpdir(), `sage-mem-panel-test-${process.pid}`)
// 先清自己的沙盒：PID 可能被复用；上一次若崩在同一 PID，残留的 settings.json
// 会让「默认值」类断言假红（2026-12-14 全量实测）。
rmSync(sandbox, { recursive: true, force: true })
const memDir = join(sandbox, 'memory')
const stateDir = join(sandbox, '.sage-mem')
mkdirSync(memDir, { recursive: true })
mkdirSync(stateDir, { recursive: true })
mkdirSync(join(sandbox, 'dsh-home'), { recursive: true })
process.env.SAGE_MEM_DIR = memDir
process.env.SAGE_MEM_STATE_DIR = stateDir
process.env.DSH_HOME = join(sandbox, 'dsh-home')

const LIB = new URL('../lib/', import.meta.url)
const mod = await import(new URL('index.js', LIB).href)
const access = await import(new URL('memory/access.js', LIB).href)
const scan = await import(new URL('memory/scan.js', LIB).href)
const { auditMemoryDir } = await import(new URL('autodream/audit.js', LIB).href)
const { DEFAULT_CONFIG } = await import(new URL('autodream/config.js', LIB).href)

let pass = 0
let fail = 0
const ok = (cond, name, extra = '') => {
  if (cond) { pass++; console.log(`  PASS ${name}`) }
  else { fail++; console.log(`  FAIL ${name}${extra ? ' — ' + extra : ''}`) }
}
const group = (t) => console.log(`== ${t} ==`)
const SETTINGS_FILE = join(stateDir, 'settings.json')
const RESERVED_FILE = join(stateDir, 'reserved.json')
const daysAgo = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10)

/** 假 ctx（cordis 的 Service 构造要 ctx.reflect.*，未知成员给可调用的桩）。 */
function makeCtx() {
  const base = { on: () => {}, get: () => undefined, logger: { warn: () => {}, error: () => {}, info: () => {}, debug: () => {} }, effect: () => {} }
  let stub
  stub = new Proxy(function () {}, { get: (t, p) => (typeof p === 'string' && p !== 'then' ? stub : undefined), apply: () => undefined })
  return new Proxy(base, { get(t, p) { return p in t ? t[p] : stub } })
}

const gw = new mod.default(makeCtx())

// ── 夹具：故意造出三类审计问题 ────────────────────────────────
writeFileSync(join(memDir, 'project_x.md'), '---\nname: x\ntype: project\ndescription: 一条正常记忆\n---\n\n# x\n\n正文\n', 'utf8')
writeFileSync(join(memDir, 'project_crlf.md'), '---\r\nname: crlf\r\ntype: project\r\n---\r\n\r\n# crlf\r\n\r\nCRLF 正文\r\n', 'utf8')
writeFileSync(join(memDir, 'project_linker.md'), '---\nname: linker\ntype: project\n---\n\n# linker\n\n见 [[missing_target]]\n', 'utf8')
writeFileSync(join(memDir, 'project_old.md'), `---\nname: old\ntype: project\nupdated: ${daysAgo(200)}\n---\n\n# old\n\n很久没用了\n`, 'utf8')
writeFileSync(join(memDir, 'MEMORY.md'), '---\nname: memory\n---\n\n# 索引\n\n- [悬空](missing.md)\n', 'utf8')
writeFileSync(join(memDir, 'session-log.md'), '# 流水\n\n旧内容\n', 'utf8')

const sha256 = (p) => createHash('sha256').update(readFileSync(p)).digest('hex')
const allHashes = () => Object.fromEntries(readdirSync(memDir).filter((f) => f.endsWith('.md')).map((f) => [f, sha256(join(memDir, f))]))

// ── 1. audit：如实报问题 + 一个字节都不改 ────────────────────
group('1. audit()：如实报出问题，且一个文件都没被改')
{
  const before = allHashes()
  const report = await gw.audit()
  const after = allHashes()
  ok(JSON.stringify(before) === JSON.stringify(after), '体检前后所有记忆文件 sha256 全等（只读）')
  ok(report.problems > 0, '人为制造的问题被报出来了', `problems=${report.problems}`)
  ok(report.unlisted.some((r) => r.file === 'project_x.md'), '「漏索引」里能看到 project_x.md', JSON.stringify(report.unlisted))
  ok(report.crlf.some((r) => r.file === 'project_crlf.md'), '「CRLF」里能看到 project_crlf.md', JSON.stringify(report.crlf))
  ok(report.dangling.some((r) => r.file === 'missing.md'), '「索引悬空」里能看到 missing.md', JSON.stringify(report.dangling))
  ok(report.brokenLinks.some((r) => r.file === 'project_linker.md' && r.target === 'missing_target'),
    '「双链断链」里能看到 project_linker.md → missing_target', JSON.stringify(report.brokenLinks))
  // 与复用实现同源：同一时刻直接调 auditMemoryDir 必须逐字节相同
  const direct = await auditMemoryDir(memDir)
  ok(JSON.stringify(report) === JSON.stringify(direct), 'audit() 与 auditMemoryDir() 的输出完全一致（没有第二套检查）')
}

// ── 2. archiveCandidates：与纯函数同源、阈值取配置 ───────────
group('2. archiveCandidates()：与 access.js 的纯函数同源')
{
  const res = await gw.archiveCandidates()
  const files = await scan.scanMemoryFiles(makeCtx(), '')
  const ledger = await access.readAccessLedger()
  const thresholds = {
    project: DEFAULT_CONFIG.archiveAfterDaysProject,
    reference: DEFAULT_CONFIG.archiveAfterDaysReference,
    user: DEFAULT_CONFIG.archiveAfterDaysUser,
  }
  const direct = access.pickArchiveCandidates(files, ledger, { thresholds })
  ok(JSON.stringify(res.candidates) === JSON.stringify(direct), 'candidates 与 pickArchiveCandidates 同源（同一份输入两边一致）')
  ok(res.count === direct.length, 'count 与清单长度一致')
  ok(res.candidates.some((c) => c.file === 'project_old.md'), '200 天没用的 project 进了候选', JSON.stringify(res.candidates))
  ok(res.autoArchive === 'report', '回传当前策略（默认 report）', String(res.autoArchive))
  ok(JSON.stringify(res.thresholds) === JSON.stringify(thresholds), '回传实际阈值（取自配置）', JSON.stringify(res.thresholds))
}

// ── 3. getSettings：默认值 / 已生效 vs 待生效 / 环境变量 ─────
group('3. getSettings()：默认值、已生效值 vs 待生效值、环境变量优先级')
{
  const s = await gw.getSettings()
  const builtin = { maxResults: 10, maxChars: 1500, maxBaseline: 8, maxSessionBytes: 60 * 1024, staleDays: 1 }
  ok(JSON.stringify(s.limits) === JSON.stringify(builtin), 'limits 与内置默认逐项相等', JSON.stringify(s.limits))
  ok(JSON.stringify(s.pendingLimits) === JSON.stringify(builtin), '没有任何覆盖时 pendingLimits 也等于默认')
  ok(s.restartRequired === false, '一切与已生效值一致时不喊重启')
  ok(Array.isArray(s.reserved) && s.reserved.includes('memory.md') && s.reserved.includes('session-log.md'),
    'reserved 至少含两个内置保护名', JSON.stringify(s.reserved))

  // 环境变量 > 默认：进程里现设一个（模块常量已固化，所以只会体现在 pending 上）
  process.env.SAGE_MEM_MAX_RESULTS = '7'
  const s2 = await gw.getSettings()
  ok(s2.pendingLimits.maxResults === 7 && s2.limits.maxResults === 10,
    '环境变量进 pendingLimits，已生效值不变（模块加载时固化）', JSON.stringify({ pending: s2.pendingLimits.maxResults, active: s2.limits.maxResults }))
  ok(s2.restartRequired === true, '两者不一致时 restartRequired=true（不骗用户说立刻生效）')

  // settings.json > 环境变量
  const set = await gw.setSettings({ limits: { maxResults: 12 } })
  ok(set.ok === true && set.restartRequired === true, 'setSettings 写盘成功并提示重启', JSON.stringify({ ok: set.ok, rr: set.restartRequired }))
  ok(existsSync(SETTINGS_FILE) && JSON.parse(readFileSync(SETTINGS_FILE, 'utf8')).limits.maxResults === 12, '落到 <状态根>/settings.json')
  const s3 = await gw.getSettings()
  ok(s3.pendingLimits.maxResults === 12 && s3.limits.maxResults === 10,
    '文件优先于环境变量（12 而不是 7），已生效值仍是 10', JSON.stringify(s3.pendingLimits))
  ok(JSON.stringify(set.settings.pendingLimits) === JSON.stringify(s3.pendingLimits), 'setSettings 回传的 settings 与随后 getSettings 一致')
  delete process.env.SAGE_MEM_MAX_RESULTS
}

// ── 4. setSettings：非法值拒绝且不写盘 ───────────────────────
group('4. setSettings()：非法值一律拒绝、文件一个字节都不动')
{
  const before = readFileSync(SETTINGS_FILE, 'utf8')
  const cases = [
    ['超范围', { limits: { maxResults: 999 } }, 'must be an integer'],
    ['低于下限', { limits: { maxChars: 1 } }, 'must be an integer'],
    ['类型不对', { limits: { staleDays: '三天' } }, 'must be a number'],
    ['未知项', { limits: { nope: 1 } }, 'unknown setting'],
    ['reserved 不是数组', { reserved: 'x.md' }, 'must be an array'],
    ['reserved 带路径', { reserved: ['a/b.md'] }, 'invalid reserved file name'],
    ['空补丁', {}, 'empty patch'],
  ]
  for (const [label, patch, needle] of cases) {
    let res = null
    let threw = null
    try { res = await gw.setSettings(patch) } catch (e) { threw = e }
    ok(threw === null && res?.ok === false && String(res.error).includes(needle),
      `非法值被拒（${label}）`, threw ? `抛了 ${threw.message}` : JSON.stringify(res))
  }
  ok(readFileSync(SETTINGS_FILE, 'utf8') === before, '被拒的这批一次都没写盘（settings.json 逐字节未变）')

  // reserved 合法写入 +「改了要重启」的诚实体现
  const set = await gw.setSettings({ reserved: ['my_secret.md'] })
  ok(set.ok === true, '写入 reserved 成功', JSON.stringify(set).slice(0, 120))
  const s = await gw.getSettings()
  ok(JSON.stringify(s.reservedExtra) === JSON.stringify(['my_secret.md']), 'reservedExtra 原样读回', JSON.stringify(s.reservedExtra))
  ok(s.reserved.includes('my_secret.md') && s.restartRequired === true, '生效清单里算上它、并提示重启')
  // 未重启前 isReserved 还是旧的那份 → readRaw 不该放行（诚实：设置要重启才生效）
  const r = await gw.readRaw('my_secret.md')
  ok(r.ok === false, '未重启前 readRaw 不认新加的保护名（设置要重启才生效）', JSON.stringify(r))
}

// ── 5. readRaw：原样读、只对保留名开口 ──────────────────────
group('5. readRaw()：保留名原样读、普通记忆被拒')
{
  const disk = readFileSync(join(memDir, 'MEMORY.md'), 'utf8')
  const r = await gw.readRaw('MEMORY.md')
  ok(r.name === 'MEMORY.md' && r.content === disk, '读到 MEMORY.md 且逐字节等于盘上内容')
  const sl = await gw.readRaw('session-log.md')
  ok(sl.name === 'session-log.md' && sl.content.includes('旧内容'), 'session-log.md 也读得到')
  const bad = await gw.readRaw('project_x.md')
  ok(bad.ok === false && /readFile|form/.test(String(bad.error)), '普通记忆 → {ok:false} 且文案指路', JSON.stringify(bad))
  let threw = null
  try { await gw.readRaw('memory.md') } catch (e) { threw = e }
  // ⚠️ 这一段是**文件系统语义**，不是代码语义：不区分大小写的卷上 `memory.md` 就是
  // `MEMORY.md`（同一个文件），区分大小写的卷上它是另一个名字、读不到才对。
  // 判据必须运行时探测，猜平台会在别人的机器上给出相反结论。
  const caseInsensitive = await fsIsCaseInsensitive(memDir)
  ok(
    caseInsensitive ? threw === null : threw !== null,
    caseInsensitive
      ? '保留名用大小写变体也读得到（本机文件系统不区分大小写）'
      : '大小写变体读不到（本机文件系统区分大小写：那是另一个文件名，读不到才对）',
    String(threw?.message ?? '(没抛)'),
  )
  // 读不到要抛（与 readFile 一致）
  rmSync(join(memDir, 'session-log.md'))
  let missingThrew = null
  try { await gw.readRaw('session-log.md') } catch (e) { missingThrew = e }
  ok(missingThrew !== null, '保留名读不到 → 抛错（不静默返回空串）', String(missingThrew?.message))
}

// ── 6. writeRaw：大文件能存、原样、非保留名被拒 ──────────────
group('6. writeRaw()：>512KB 能存、逐字节原样、非保留名被拒')
{
  // ① 守那个上限坑：600 KB > MAX_FILE_BYTES(512 KB)，但必须写得进去
  const big = `# 流水\n${'甲'.repeat(200 * 1024)}\n` // 中文 3 字节/字 → 约 600 KB
  ok(Buffer.byteLength(big, 'utf8') > 512 * 1024, '前置：这段内容确实超过 512 KB', String(Buffer.byteLength(big, 'utf8')))
  const w = await gw.writeRaw('session-log.md', big)
  ok(w.ok === true && w.file === 'session-log.md', '大内容写得进去（上限不是 512 KB）', JSON.stringify(w))
  const back = await gw.readRaw('session-log.md')
  ok(back.content === big, '写回后逐字节相同')
  ok(statSync(join(memDir, 'session-log.md')).size === Buffer.byteLength(big, 'utf8'), '盘上字节数与写入一致')

  // ② 绝不重建 frontmatter：奇怪缩进 / 注释 / 重复键都原样
  const weird = '---\nname:   memory\n# 这是注释\nmetadata:\n    node_type: memory\n\ttype:\tproject\n---\n\n# 索引\n\n- 缩进   保留\n\n\n'
  const w2 = await gw.writeRaw('MEMORY.md', weird)
  ok(w2.ok === true, '奇怪文本写得进去', JSON.stringify(w2))
  const back2 = await gw.readRaw('MEMORY.md')
  ok(back2.content === weird, '逐字节原样读回（没有 frontmatter 重建）')
  ok(readFileSync(join(memDir, 'MEMORY.md'), 'utf8') === weird, '盘上也是逐字节相同')

  // ③ 非保留名被拒 + 目标文件未被碰
  const xBefore = readFileSync(join(memDir, 'project_x.md'), 'utf8')
  const bad = await gw.writeRaw('project_x.md', '改掉你')
  ok(bad.ok === false && /readFile|form/.test(String(bad.error)), '普通记忆 → {ok:false}', JSON.stringify(bad))
  ok(readFileSync(join(memDir, 'project_x.md'), 'utf8') === xBefore, '被拒的写入没有碰那个文件')

  // ④ 独立的大上限：超过 4 MB 才拒，且文案能看出是哪个上限
  const tooBig = 'x'.repeat(4 * 1024 * 1024 + 1)
  const over = await gw.writeRaw('session-log.md', tooBig)
  ok(over.ok === false && /raw limit/.test(String(over.error)), '超过 4 MB 才拒，文案写明 raw limit', JSON.stringify(over).slice(0, 160))
  ok((await gw.readRaw('session-log.md')).content === big, '越界的写入没有落盘（还是上一份内容）')
}

// ── 7. 2.7.0 ui（界面入口三选一）：默认 / 迁移 / 严格校验 / typert 往返 ──
group('7. ui.entry：默认两个都显示、旧字段迁移、严格校验、typert strict schema 往返')
{
  const s = await gw.getSettings()
  ok(s.ui && s.ui.entry === 'both' && s.ui.sidebarEntry === true,
    '默认 ui.entry=both 且派生 sidebarEntry=true（文件里还没有该字段）', JSON.stringify(s.ui))

  // 配置文件是用户可手改的：旧字段按 true→both / false→settings 迁移；坏值 / 坏对象回落 both。
  const raw = JSON.parse(readFileSync(SETTINGS_FILE, 'utf8'))
  writeFileSync(SETTINGS_FILE, JSON.stringify({ ...raw, ui: { sidebarEntry: false } }, null, 2), 'utf8')
  const legacyOff = await gw.getSettings()
  ok(legacyOff.ui.entry === 'settings' && legacyOff.ui.sidebarEntry === false,
    '旧文件 sidebarEntry=false 迁移为 entry=settings', JSON.stringify(legacyOff.ui))
  writeFileSync(SETTINGS_FILE, JSON.stringify({ ...raw, ui: { sidebarEntry: true } }, null, 2), 'utf8')
  ok((await gw.getSettings()).ui.entry === 'both', '旧文件 sidebarEntry=true 迁移为 entry=both')
  writeFileSync(SETTINGS_FILE, JSON.stringify({ ...raw, ui: { entry: 'nope' } }, null, 2), 'utf8')
  ok((await gw.getSettings()).ui.entry === 'both', '文件里的坏枚举值回落 both')
  writeFileSync(SETTINGS_FILE, JSON.stringify({ ...raw, ui: null }, null, 2), 'utf8')
  ok((await gw.getSettings()).ui.entry === 'both', 'ui 不是对象时回落 both')
  writeFileSync(SETTINGS_FILE, JSON.stringify(raw, null, 2), 'utf8')

  // 严格校验：非法枚举 / 旧字段非布尔 / 两键冲突 / 未知键 / ui 不是对象 / 空对象 → 一律 {ok:false} 且不写盘。
  const before = readFileSync(SETTINGS_FILE, 'utf8')
  const cases = [
    ['ui 不是对象', { ui: 'off' }, 'must be an object'],
    ['entry 非法枚举', { ui: { entry: 'left' } }, 'must be one of'],
    ['entry 不是字符串', { ui: { entry: true } }, 'must be one of'],
    ['旧字段不是布尔', { ui: { sidebarEntry: 'off' } }, 'must be a boolean'],
    ['两键冲突', { ui: { entry: 'sidebar', sidebarEntry: false } }, 'conflicts'],
    ['未知 ui 键', { ui: { entry: 'both', nope: 1 } }, 'unknown ui setting'],
    ['空 ui 对象', { ui: {} }, 'empty patch'],
  ]
  for (const [label, patch, needle] of cases) {
    const res = await gw.setSettings(patch)
    ok(res?.ok === false && String(res.error).includes(needle), `ui 非法值被拒（${label}）`, JSON.stringify(res))
  }
  ok(readFileSync(SETTINGS_FILE, 'utf8') === before, '被拒的 ui 补丁一次都没写盘（settings.json 逐字节未变）')

  // 纯 ui 补丁不改「要不要重启」的语义：把 limits / reserved 两处覆盖都清掉后 restartRequired 仍是 false。
  const clean = JSON.parse(readFileSync(SETTINGS_FILE, 'utf8'))
  writeFileSync(SETTINGS_FILE, JSON.stringify({ ui: clean.ui?.entry ? { entry: clean.ui.entry } : { entry: 'both' }, updatedAt: clean.updatedAt }, null, 2), 'utf8')
  rmSync(RESERVED_FILE, { force: true })
  const c0 = await gw.getSettings()
  ok(c0.restartRequired === false, '前置：清掉 limits 覆盖后不喊重启', JSON.stringify(c0.restartRequired))
  const set = await gw.setSettings({ ui: { entry: 'settings' } })
  ok(set.ok === true && set.settings.ui.entry === 'settings' && set.settings.ui.sidebarEntry === false,
    'ui 合法写入并原样回传（sidebarEntry 派生为 false）', JSON.stringify(set).slice(0, 180))
  ok(set.restartRequired === false, '纯 ui 补丁不喊重启（界面入口是客户端行为，立即生效）', String(set.restartRequired))
  const reread = await gw.getSettings()
  ok(reread.ui.entry === 'settings', '落盘后 getSettings 读回 settings')
  const disk0 = JSON.parse(readFileSync(SETTINGS_FILE, 'utf8'))
  ok(disk0.ui.entry === 'settings' && disk0.ui.sidebarEntry === undefined,
    '落盘只写 canonical entry，不再写 sidebarEntry', JSON.stringify(disk0.ui))

  // 旧写法仍然接受：true → both，false → settings。
  const legacySet = await gw.setSettings({ ui: { sidebarEntry: true } })
  ok(legacySet.ok === true && legacySet.settings.ui.entry === 'both',
    '旧写法 {ui:{sidebarEntry:true}} 仍被接受并映射为 both', JSON.stringify(legacySet).slice(0, 160))

  // limits 与 ui 出现在同一个 patch：先全验、后一起写；limits 仍要重启。
  const both = await gw.setSettings({ limits: { maxResults: 11 }, ui: { entry: 'sidebar' } })
  ok(both.ok === true && both.restartRequired === true, 'limits+ui 同补丁：都写入，limits 仍提示重启', JSON.stringify({ ok: both.ok, rr: both.restartRequired }))
  const s2 = await gw.getSettings()
  ok(s2.ui.entry === 'sidebar' && s2.pendingLimits.maxResults === 11, '两者同时生效（entry=sidebar, pending maxResults=11）', JSON.stringify({ ui: s2.ui, pending: s2.pendingLimits.maxResults }))
  const disk = JSON.parse(readFileSync(SETTINGS_FILE, 'utf8'))
  ok(disk.ui.entry === 'sidebar' && disk.ui.sidebarEntry === undefined && disk.limits.maxResults === 11 && typeof disk.updatedAt === 'number',
    'settings.json 结构 = { limits, ui: { entry }, updatedAt }', JSON.stringify(disk))

  // typert 层：result schema 与 patch schema 都必须认得 entry（浏览器侧是手写 codec，host 侧是 zod）。
  const { TYPERT } = await import(new URL('typert.host.js', LIB).href)
  const inv = new Map(TYPERT.invocations.map((i) => [i.method, i]))
  const rs = inv.get('getSettings').result.schema.safeParse(await gw.getSettings())
  ok(rs.success, 'getSettings 返回值过 MemorySettings strict schema', rs.success ? '' : JSON.stringify(rs.error.issues.slice(0, 4)))
  const patchCodec = inv.get('setSettings').parameters[0].codec.schema
  ok(patchCodec.safeParse({ ui: { entry: 'sidebar' } }).success,
    'setSettings({ui:{entry:\'sidebar\'}}) 过 MemorySettingsPatch strict schema')
  ok(patchCodec.safeParse({ ui: { sidebarEntry: false } }).success,
    '旧写法 setSettings({ui:{sidebarEntry:false}}) 也过 patch schema')
  ok(patchCodec.safeParse({ limits: { maxResults: 12 }, ui: { entry: 'both' } }).success,
    'limits 与 ui 可同时出现在 patch schema 里')
  ok(patchCodec.safeParse({ ui: { entry: 'nope' } }).success === false,
    '非法枚举在 typert schema 层就被拒（不会漏进 host）')
  ok(patchCodec.safeParse({ ui: { sidebarEntry: 'off' } }).success === false,
    '非布尔旧字段在 typert schema 层就被拒')
}

// ── 8. 2.9.0 实验性 MMR：默认关 / 落盘 / 生效与待生效分离 / 严格校验 / typert 往返 ──
group('8. experimental.mmr：默认关、写盘、待生效与已生效分离、严格校验')
{
  // 环境变量若在跑测试的机器上被设过，默认值就不是 0 了 —— 这里先清掉，测的是「默认」。
  delete process.env.SAGE_MEM_MMR
  const e0 = await gw.getSettings()
  ok(e0.experimental && e0.experimental.mmr === 0, '默认 mmr=0（实验性功能默认关）', JSON.stringify(e0.experimental))
  ok(e0.pendingExperimental && e0.pendingExperimental.mmr === 0, 'pendingExperimental 与已生效值同源', JSON.stringify(e0.pendingExperimental))

  const set = await gw.setSettings({ experimental: { mmr: 35 } })
  ok(set.ok === true && set.restartRequired === true, '写入 mmr=35 成功并提示重启', JSON.stringify({ ok: set.ok, rr: set.restartRequired }))
  const disk = JSON.parse(readFileSync(SETTINGS_FILE, 'utf8'))
  ok(disk.experimental && disk.experimental.mmr === 35, '落到 settings.json.experimental.mmr', JSON.stringify(disk.experimental))
  ok(disk.ui !== undefined && disk.limits !== undefined, '同一份文件里的 limits / ui 没被这次写入挤掉', JSON.stringify(Object.keys(disk)))

  const e1 = await gw.getSettings()
  ok(e1.pendingExperimental.mmr === 35 && e1.experimental.mmr === 0,
    '待生效 35、已生效仍 0（模块加载时固化的值要重启才变）', JSON.stringify({ pending: e1.pendingExperimental, active: e1.experimental }))

  const before = readFileSync(SETTINGS_FILE, 'utf8')
  const bads = [
    ['越界', { experimental: { mmr: 101 } }, 'must be an integer in [0, 100]'],
    ['负值', { experimental: { mmr: -1 } }, 'must be an integer in [0, 100]'],
    ['类型不对', { experimental: { mmr: '七十' } }, 'must be a number'],
    ['未知键', { experimental: { nope: 1 } }, 'unknown experimental setting'],
    ['不是对象', { experimental: 70 }, 'must be an object'],
  ]
  for (const [label, patch, expect] of bads) {
    const r = await gw.setSettings(patch)
    ok(r.ok === false && String(r.error).includes(expect), `拒绝：${label}（含 "${expect}"）`, JSON.stringify(r))
  }
  ok(readFileSync(SETTINGS_FILE, 'utf8') === before, '被拒的这批一次都没写盘（settings.json 逐字节未变）')

  // typert 层：result 与 patch 两侧都声明了 experimental —— 只加一侧会被 strict 静默剥掉。
  const { TYPERT } = await import(new URL('typert.host.js', LIB).href)
  const inv = new Map(TYPERT.invocations.map((i) => [i.method, i]))
  const rs = inv.get('getSettings').result.schema.safeParse(await gw.getSettings())
  ok(rs.success, 'getSettings 返回值（含 experimental / pendingExperimental）过 strict schema', rs.success ? '' : JSON.stringify(rs.error.issues.slice(0, 4)))
  const patchCodec = inv.get('setSettings').parameters[0].codec.schema
  ok(patchCodec.safeParse({ experimental: { mmr: 35 } }).success, 'patch schema 认得 experimental.mmr')
  ok(patchCodec.safeParse({ experimental: { mmr: '70' } }).success === false, 'patch schema 拒非数字')
  // zod 默认是 strip 不是 reject：未知键会被静默**剥掉**（parse 成功、字段消失），
  // 真正的拦截在宿主 `parseExperimentalPatch`（上面那条 `unknown experimental setting` 已验）。
  // 断言语义写清楚，免得下一个人以为 schema 会拒。
  const stripped = patchCodec.safeParse({ experimental: { nope: 1 } })
  ok(stripped.success === true && stripped.data.experimental.nope === undefined, 'patch schema 把未知键剥掉（不让它进 host），不是拒')
}

// ── 9. 2.11.0 实验性 todoBoard：默认关 / 写盘 / 不参与 restartRequired / 严格校验 ──
// 与第 8 组的分工：那组钉 mmr（选材开关，要重启）；这组钉 todoBoard（界面开关，client 半当场应用）。
// 最关键的一条断言是「restartRequired 必须为 false」：说「要重启」而实际已经生效，比不说更糟。
group('9. experimental.todoBoard：默认关、写盘、不触发重启、严格校验')
{
  delete process.env.SAGE_MEM_TODO_BOARD
  // 前置：把前面几组留下的漂移归零（mmr 被第 8 组写成 35；limits.maxResults 被前一组改成 11）。
  // 不归零的话 `restartRequired` 会因为**别的**字段差异为真，这组就测不到自己想要的那一条。
  const zero = await gw.setSettings({ experimental: { mmr: 0 }, limits: { maxResults: 10 } })
  ok(zero.ok === true, '前置：mmr 与 limits.maxResults 归零成功', JSON.stringify(zero))

  const t0 = await gw.getSettings()
  ok(t0.experimental && t0.experimental.todoBoard === 0, '默认 todoBoard=0（实验性功能默认关）', JSON.stringify(t0.experimental))

  const set = await gw.setSettings({ experimental: { todoBoard: 1 } })
  ok(set.ok === true, '写入 todoBoard=1 成功', JSON.stringify(set))
  if (process.env.SMEM_DEBUG) console.log('DEBUG settings:', JSON.stringify(await gw.getSettings(), null, 1))
  ok(set.restartRequired === false, 'todoBoard 带 live 标记 → 不提示重启（client 半当场应用）', JSON.stringify({ rr: set.restartRequired }))
  const disk = JSON.parse(readFileSync(SETTINGS_FILE, 'utf8'))
  ok(disk.experimental && disk.experimental.todoBoard === 1, '落到 settings.json.experimental.todoBoard', JSON.stringify(disk.experimental))

  const t1 = await gw.getSettings()
  ok(t1.pendingExperimental.todoBoard === 1, 'pendingExperimental 看到 1（面板据此显示「已开启」）', JSON.stringify(t1.pendingExperimental))
  ok(t1.restartRequired === false, 'getSettings 回读时 restartRequired 仍为 false', JSON.stringify({ rr: t1.restartRequired }))

  const before = readFileSync(SETTINGS_FILE, 'utf8')
  const bads = [
    ['越界', { experimental: { todoBoard: 2 } }, 'must be an integer in [0, 1]'],
    ['负值', { experimental: { todoBoard: -1 } }, 'must be an integer in [0, 1]'],
    ['类型不对', { experimental: { todoBoard: '开' } }, 'must be a number'],
  ]
  for (const [label, patch, expect] of bads) {
    const r = await gw.setSettings(patch)
    ok(r.ok === false && String(r.error).includes(expect), `拒绝：${label}（含 "${expect}"）`, JSON.stringify(r))
  }
  ok(readFileSync(SETTINGS_FILE, 'utf8') === before, '被拒的这批一次都没写盘（settings.json 逐字节未变）')

  // typert 两侧：只加一侧会被 strict 静默剥掉 —— 这条是 2.9.0 踩过的原文坑。
  const { TYPERT } = await import(new URL('typert.host.js', LIB).href)
  const inv = new Map(TYPERT.invocations.map((i) => [i.method, i]))
  const rs = inv.get('getSettings').result.schema.safeParse(await gw.getSettings())
  ok(rs.success, 'getSettings 返回值过 strict schema（todoBoard 已在 result 侧声明）', rs.success ? '' : JSON.stringify(rs.error.issues.slice(0, 4)))
  const parsed = inv.get('getSettings').result.schema.safeParse(await gw.getSettings())
  ok(parsed.success && typeof parsed.data.experimental.todoBoard === 'number',
    'result 侧真的保留了 todoBoard（被剥掉时这个键会整个消失，不是回 undefined 的同名键）',
    parsed.success ? JSON.stringify(parsed.data.experimental) : '')
  const patchCodec = inv.get('setSettings').parameters[0].codec.schema
  ok(patchCodec.safeParse({ experimental: { todoBoard: 1 } }).success, 'patch schema 认得 experimental.todoBoard')
  ok(patchCodec.safeParse({ experimental: { todoBoard: 1 } }).data.experimental.todoBoard === 1, 'patch 侧不剥 todoBoard')
}

// ── 10. 3.2.x 写后体检面板开关：传输层不剥、live 生效、默认关、严格校验 ──
group('10. experimental.writeHygiene：面板开关可读可写、live 生效、默认关')
{
  delete process.env.SAGE_MEM_WRITE_HYGIENE
  // 先归零前几组留下的实验性漂移（mmr=35 等），让 restartRequired 只反映本组。
  await gw.setSettings({ experimental: { mmr: 0 }, limits: { maxResults: 10 } })
  const w0 = await gw.getSettings()
  ok(w0.experimental && w0.experimental.writeHygiene === 0, '默认 writeHygiene=0（公开默认关）', JSON.stringify(w0.experimental))
  ok(w0.pendingExperimental && w0.pendingExperimental.writeHygiene === 0, 'pendingExperimental 也带 writeHygiene=0',
    JSON.stringify(w0.pendingExperimental))

  const set = await gw.setSettings({ experimental: { writeHygiene: 1 } })
  ok(set.ok === true, '面板写 {experimental:{writeHygiene:1}} 成功', JSON.stringify(set))
  ok(set.restartRequired === false, 'writeHygiene 带 live 标记 → 不提示重启', JSON.stringify({ rr: set.restartRequired }))
  const disk = JSON.parse(readFileSync(SETTINGS_FILE, 'utf8'))
  ok(disk.experimental && disk.experimental.writeHygiene === 1, '落到 settings.json.experimental.writeHygiene',
    JSON.stringify(disk.experimental))
  const w1 = await gw.getSettings()
  ok(w1.experimental.writeHygiene === 1 && w1.pendingExperimental.writeHygiene === 1,
    '改完立刻生效：experimental 与 pending 都是 1（live 覆盖层生效，不用重启）',
    JSON.stringify({ active: w1.experimental.writeHygiene, pending: w1.pendingExperimental.writeHygiene }))

  const before = readFileSync(SETTINGS_FILE, 'utf8')
  for (const [label, patch, expect] of [
    ['越界', { experimental: { writeHygiene: 2 } }, 'must be an integer in [0, 1]'],
    ['负值', { experimental: { writeHygiene: -1 } }, 'must be an integer in [0, 1]'],
    ['类型不对', { experimental: { writeHygiene: '开' } }, 'must be a number'],
  ]) {
    const r = await gw.setSettings(patch)
    ok(r.ok === false && String(r.error).includes(expect), `拒绝：writeHygiene ${label}`, JSON.stringify(r))
  }
  ok(readFileSync(SETTINGS_FILE, 'utf8') === before, '被拒的 writeHygiene 一次都没写盘')

  const { TYPERT } = await import(new URL('typert.host.js', LIB).href)
  const inv = new Map(TYPERT.invocations.map((i) => [i.method, i]))
  const rs = inv.get('getSettings').result.schema.safeParse(await gw.getSettings())
  ok(rs.success && rs.data.experimental.writeHygiene === 1 && rs.data.pendingExperimental.writeHygiene === 1,
    'getSettings 的 strict schema 保留了 writeHygiene（没被 zod 剥掉）',
    rs.success ? JSON.stringify({ a: rs.data.experimental.writeHygiene, p: rs.data.pendingExperimental.writeHygiene }) : JSON.stringify(rs.error?.issues?.slice(0, 3)))
  const patchCodec = inv.get('setSettings').parameters[0].codec.schema
  const parsed = patchCodec.safeParse({ experimental: { writeHygiene: 1 } })
  ok(parsed.success && parsed.data.experimental.writeHygiene === 1, 'setSettings 的 patch schema 认得并保留 experimental.writeHygiene')
  await gw.setSettings({ experimental: { writeHygiene: 0 } })
}

// ── 11. 3.5.2 时间线阶段提醒：传输层不剥、live 生效、默认关、严格校验 ──
group('11. experimental.timelineNudge：面板开关可读可写、live 生效、默认关')
{
  delete process.env.SAGE_MEM_TIMELINE_NUDGE
  const t0 = await gw.getSettings()
  ok(t0.experimental && t0.experimental.timelineNudge === 0, '默认 timelineNudge=0（公开默认关）', JSON.stringify(t0.experimental))
  ok(t0.pendingExperimental && t0.pendingExperimental.timelineNudge === 0, 'pendingExperimental 也带 timelineNudge=0',
    JSON.stringify(t0.pendingExperimental))

  const set = await gw.setSettings({ experimental: { timelineNudge: 1 } })
  ok(set.ok === true, '面板写 {experimental:{timelineNudge:1}} 成功', JSON.stringify(set))
  ok(set.restartRequired === false, 'timelineNudge 带 live 标记 → 不提示重启', JSON.stringify({ rr: set.restartRequired }))
  const disk = JSON.parse(readFileSync(SETTINGS_FILE, 'utf8'))
  ok(disk.experimental && disk.experimental.timelineNudge === 1, '落到 settings.json.experimental.timelineNudge',
    JSON.stringify(disk.experimental))
  const t1 = await gw.getSettings()
  ok(t1.experimental.timelineNudge === 1 && t1.pendingExperimental.timelineNudge === 1,
    '改完立刻生效：experimental 与 pending 都是 1（live 覆盖层生效，不用重启）',
    JSON.stringify({ active: t1.experimental.timelineNudge, pending: t1.pendingExperimental.timelineNudge }))

  const before = readFileSync(SETTINGS_FILE, 'utf8')
  for (const [label, patch, expect] of [
    ['越界', { experimental: { timelineNudge: 2 } }, 'must be an integer in [0, 1]'],
    ['负值', { experimental: { timelineNudge: -1 } }, 'must be an integer in [0, 1]'],
    ['类型不对', { experimental: { timelineNudge: '开' } }, 'must be a number'],
  ]) {
    const r = await gw.setSettings(patch)
    ok(r.ok === false && String(r.error).includes(expect), `拒绝：timelineNudge ${label}`, JSON.stringify(r))
  }
  ok(readFileSync(SETTINGS_FILE, 'utf8') === before, '被拒的 timelineNudge 一次都没写盘')

  const { TYPERT } = await import(new URL('typert.host.js', LIB).href)
  const inv = new Map(TYPERT.invocations.map((i) => [i.method, i]))
  const rs = inv.get('getSettings').result.schema.safeParse(await gw.getSettings())
  ok(rs.success && rs.data.experimental.timelineNudge === 1 && rs.data.pendingExperimental.timelineNudge === 1,
    'getSettings 的 strict schema 保留了 timelineNudge（没被 zod 剥掉）',
    rs.success ? JSON.stringify({ a: rs.data.experimental.timelineNudge, p: rs.data.pendingExperimental.timelineNudge }) : JSON.stringify(rs.error?.issues?.slice(0, 3)))
  const patchCodec = inv.get('setSettings').parameters[0].codec.schema
  const parsed = patchCodec.safeParse({ experimental: { timelineNudge: 1 } })
  ok(parsed.success && parsed.data.experimental.timelineNudge === 1, 'setSettings 的 patch schema 认得并保留 experimental.timelineNudge')
  await gw.setSettings({ experimental: { timelineNudge: 0 } })
}


console.log(`\n结果：${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
