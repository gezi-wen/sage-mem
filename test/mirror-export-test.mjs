#!/usr/bin/env node
/**
 * mirror-export-test.mjs — 2.25.0 读侧的**导出层**（唯一写 `mirror/` 的地方）。
 *
 * 为什么用真实目录而不是 mock：这一层的全部风险都在「拿不准的时候到底动没动手」——
 * 主库读不出来时会不会把副本清空、副本被改坏后下一轮会不会恢复、退出白名单的文件
 * 会不会真的从副本里消失。这些都在磁盘上，mock 不出来。
 *
 * 覆盖：首轮导出 / 增量 / 退出白名单 / 主库删除 / 主库不可读时零改动 / 副本被改坏后自愈 /
 * 开关关着时零改动 / MCP 视图面（只读副本、不越界）/ 增量账。
 *
 * 用法: node test/mirror-export-test.mjs
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMirrorExporter } from '../lib/mirror/export.js'
import { MIRROR_INDEX_NAME, MIRROR_STATE_NAME, resolveExternal } from '../lib/mirror/policy.js'

let pass = 0
let fail = 0
function ok(cond, name, extra) {
  if (cond) { pass++; console.log('  PASS ' + name) }
  else { fail++; console.log('  FAIL ' + name + (extra ? ' — ' + extra : '')) }
}
function group(t) { console.log('== ' + t + ' ==') }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const ROOT = mkdtempSync(join(tmpdir(), 'sage-mem-mirror-'))
const MEM = join(ROOT, 'memory')
const STATE = join(ROOT, '.sage-mem')
mkdirSync(MEM, { recursive: true })
mkdirSync(STATE, { recursive: true })

/** 收到的告警（断言「失败要出声」时用；顺便让测试输出干净）。 */
const warnings = []
const ctx = { logger: { warn: (line) => warnings.push(line) } }

const fm = (name, desc, type = 'project', extra = '') => `---\nname: ${name}\ndescription: ${desc}\ntype: ${type}\n${extra}---\n\n# ${name}\n\n正文：${desc}\n`
const writeMem = (name, content) => { writeFileSync(join(MEM, name), content); return content }

const PROJECT_A = writeMem('project_a.md', fm('项目甲', '第一份项目记忆'))
const REFERENCE_B = writeMem('reference_b.md', fm('参考乙', '一份参考', 'reference'))
writeMem('user_secret.md', fm('用户私密', '不该被导出', 'user'))
writeMem('feedback_x.md', fm('反馈丙', '也不该被导出', 'feedback'))
writeMem('MEMORY.md', '# 主库索引\n\n- [项目甲](project_a.md) — 第一份项目记忆\n- [用户私密](user_secret.md) — 不该被导出\n')
mkdirSync(join(MEM, 'archive'), { recursive: true })
writeFileSync(join(MEM, 'archive', 'project_old.md'), fm('旧项目', '归档件不该被导出'))

const exporter = createMirrorExporter({ ctx, memoryDir: MEM, stateRoot: STATE })
const MIRROR = exporter.mirrorDir
const ext = (patch = {}) => resolveExternal({ enabled: 1, ...patch }, {}).external
/** 副本目录里现有的名字（排序）。 */
const listNames = () => (existsSync(MIRROR) ? readdirSync(MIRROR).sort() : [])
const readMirror = (n) => readFileSync(join(MIRROR, n), 'utf8')

// ── 1. 首轮导出 ─────────────────────────────────────────────────────
group('1. 首轮：只导出白名单，副本与主库逐字节相同')
{
  const r = await exporter.run(ext())
  ok(r.ok === true, '首轮导出成功')
  ok(r.exposed === 2, `暴露 2 条（实际 ${r.exposed}）`, r.errors.join('；'))
  ok(r.written === 2, `写了 2 个副本（实际 ${r.written}）`)
  ok(listNames().join(',') === `${MIRROR_STATE_NAME},${MIRROR_INDEX_NAME},project_a.md,reference_b.md`, '副本目录里只有两条记忆 + 索引 + 账', listNames().join(','))
  ok(readMirror('project_a.md') === PROJECT_A, '副本内容与主库逐字节相同')
  ok(readMirror('reference_b.md') === REFERENCE_B, '第二份也逐字节相同')
  ok(!listNames().includes('user_secret.md'), '`user_*` 没有被导出去')
  ok(!listNames().includes('feedback_x.md'), '`feedback_*` 没有被导出去')
  ok(readMirror(MIRROR_INDEX_NAME) !== readFileSync(join(MEM, 'MEMORY.md'), 'utf8'), '主库索引没有被原样复制过去（副本索引是重新生成的）')
  ok(!listNames().some((n) => n.includes('project_old')), '子目录（archive/）里的记忆没有被导出（不递归）')
}

// ── 2. 副本索引 ─────────────────────────────────────────────────────
group('2. 副本索引：重新生成，只列暴露的条目')
{
  const index = readMirror(MIRROR_INDEX_NAME)
  ok(index.startsWith('# 记忆副本索引'), '副本索引存在且标题正确', index.slice(0, 40))
  ok(index.includes('(project_a.md)') && index.includes('(reference_b.md)'), '列了两条暴露的条目')
  ok(!index.includes('user_secret') && !index.includes('feedback_x'), '不出现未暴露的条目名')
  ok(!index.includes('主库索引'), '不是主库索引的复制（首行是本副本自己的标题）')
}


// ── 3. 增量：没变就不写，变了才写 ───────────────────────────────────
group('3. 增量：sha 相同不写，内容变了才写')
{
  const again = await exporter.run(ext())
  ok(again.written === 0 && again.unchanged === 2, `第二轮 0 写 2 未变（实际写 ${again.written} / 未变 ${again.unchanged}）`)
  const changed = PROJECT_A.replace('正文：第一份项目记忆', '正文：第一份项目记忆（改过）')
  writeMem('project_a.md', changed)
  await sleep(120)
  const third = await exporter.run(ext())
  ok(third.written === 1 && third.unchanged === 1, `改一条只写一条（实际写 ${third.written} / 未变 ${third.unchanged}）`)
  ok(readMirror('project_a.md') === changed, '副本跟着变了（逐字节）')
}

// ── 4. 退出白名单 / 主库删除 ────────────────────────────────────────
group('4. 退出白名单与主库删除：副本同步消失')
{
  const narrowed = await exporter.run(ext({ prefixes: ['project_'] }))
  ok(narrowed.deleted === 1, `关掉 reference_ 后删掉 1 个副本（实际 ${narrowed.deleted}）`)
  ok(!listNames().includes('reference_b.md'), '`reference_b.md` 已从副本里消失')
  ok(!readMirror(MIRROR_INDEX_NAME).includes('reference_b'), '副本索引也同步摘掉了它')
  unlinkSync(join(MEM, 'project_a.md'))
  await sleep(120)
  const removed = await exporter.run(ext({ prefixes: ['project_'] }))
  ok(removed.deleted === 1 && removed.exposed === 0, `主库删了之后副本也删（实际 deleted ${removed.deleted} / exposed ${removed.exposed}）`)
  ok(!listNames().includes('project_a.md'), '主库删掉的那条不在副本里了')
  ok(readMirror(MIRROR_INDEX_NAME).includes('条目数：0'), '副本索引变成 0 条')
}

// ── 5. 拿不准就不动手 ──────────────────────────────────────────────
group('5. 主库不可读 / 不存在时：一个字节都不动')
{
  const before = listNames().map((n) => readMirror(n))
  const gone = createMirrorExporter({ ctx, memoryDir: join(ROOT, 'not-there'), stateRoot: STATE })
  // 用真扫描：目录不存在 → missing
  const missing = await gone.run(ext())
  ok(missing.ok === false && missing.errors.some((e) => e.includes('不存在')), '主库目录不存在 → 报错不回空', missing.errors.join('；'))
  // 目录级失败（EACCES / 盘掉线）用注入的 scan 模拟 —— 真造一个读不了的目录在 Windows 上不可靠。
  const broken = createMirrorExporter({
    ctx, memoryDir: MEM, stateRoot: STATE,
    scan: async () => ({ files: [], namesKey: null, complete: false, missing: false, errors: [{ code: 'EACCES', message: 'denied' }], skipped: 0 }),
  })
  const failed = await broken.run(ext())
  ok(failed.ok === false && failed.errors.some((e) => e.includes('读不出来')), '目录级读取失败 → 报错不回空', failed.errors.join('；'))
  const after = listNames().map((n) => readMirror(n))
  ok(JSON.stringify(before) === JSON.stringify(after), '两轮失败之后副本一个字节都没变')
  ok(warnings.length > 0, '失败进了告警出口（不静默）', warnings.slice(0, 2).join(' | '))
}

// ── 6. 副本被改坏 → 下一轮自愈 ─────────────────────────────────────
group('6. 副本被外部改坏：下一轮按主库覆盖')
{
  writeMem('project_c.md', fm('项目丙', '第三份'))
  await sleep(120)
  await exporter.run(ext({ prefixes: ['project_'] }))
  ok(readMirror('project_c.md').includes('第三份'), '先有一份正常副本')
  writeFileSync(join(MIRROR, 'project_c.md'), '被改坏了')
  const healed = await exporter.run(ext({ prefixes: ['project_'] }))
  ok(healed.written === 1, `被改坏的那份被重写（实际写 ${healed.written}）`)
  ok(readMirror('project_c.md').includes('第三份'), '内容恢复成主库那一版')
}

// ── 7. 开关关着 → 什么都不碰 ────────────────────────────────────────
group('7. 开关关着：不清副本、不写账')
{
  const before = listNames().map((n) => readMirror(n))
  const off = await exporter.run({ ...ext(), enabled: 0 })
  ok(off.disabled === true, '报告里明说「因为关着所以没跑」')
  ok(off.written === 0 && off.deleted === 0, '关着时既不写也不删')
  ok(JSON.stringify(before) === JSON.stringify(listNames().map((n) => readMirror(n))), '副本与账原样不动')
}

// ── 8. MCP 视图面 ──────────────────────────────────────────────────
group('8. 工具面：只看见副本里的条目，点文件与越界名字都不认')
{
  const entries = await exporter.listMirrorEntries()
  ok(entries.every((e) => e.name.endsWith('.md')), '列出来的都是 .md')
  ok(!entries.some((e) => e.name === MIRROR_INDEX_NAME || e.name === MIRROR_STATE_NAME), '索引与账不在条目面里')
  ok(entries.some((e) => e.name === 'project_c.md' && e.description === '第三份'), '条目带 name / description / type')
  ok((await exporter.readMirrorEntry('project_c.md')).includes('第三份'), 'readMirrorEntry 读得到副本全文')
  ok((await exporter.readMirrorEntry('user_secret.md')) === null, '主库里存在但副本里没有的条目读不到（不是越级去读主库）')
  ok((await exporter.readMirrorEntry('../memory/project_c.md')) === null, '带路径的名字读不到')
  ok((await exporter.readMirrorEntry(MIRROR_STATE_NAME)) === null, '点文件读不到')
}

// ── 9. 增量账 ──────────────────────────────────────────────────────
group('9. 增量账：形状固定、只记暴露的条目')
{
  const state = JSON.parse(readFileSync(join(MIRROR, MIRROR_STATE_NAME), 'utf8'))
  ok(state.version === 1, '账的格式版本是 1')
  ok(typeof state.at === 'number' && state.at > 0, '账里有时间戳')
  ok(Object.keys(state.entries).join(',') === 'project_c.md', '账里只有当前暴露的条目', Object.keys(state.entries).join(','))
  ok(typeof state.entries['project_c.md'].sha === 'string' && state.entries['project_c.md'].sha.length === 64, '每条记了 sha256')
}

console.log('')
console.log(`结果：${pass} passed, ${fail} failed`)
try { rmSync(ROOT, { recursive: true, force: true }) } catch { /* Windows 上偶尔有句柄没放 */ }
process.exit(fail ? 1 : 0)
