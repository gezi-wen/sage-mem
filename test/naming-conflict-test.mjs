#!/usr/bin/env node
/**
 * naming-conflict-test.mjs — 同步冲突副本不算记忆条目（2.23.0 建）
 *
 * 为什么单开一个套件：判据写在 `naming.js`，但它真正影响的是**扫描 / 台账 / 检索 /
 * 注入**四条路。只测 `isMemoryEntry` 是纯函数测法，抓不到「一个真文件躺在目录里会不会
 * 被读进来」—— 而那正是 3.0 调研 §2.1 用仓库自己的函数实测出来的缺陷形状：
 * `isMemoryEntry('x.sync-conflict-….md')` 返回 true。
 *
 * 所以这里两段都有：纯函数断言（认得出三种同步工具的命名）+ 落真文件跑
 * `scanMemoryDir`（确认它真的没被扫进来）。
 *
 * 必须知道的坑（与其它套件同源）：
 *   `SAGE_MEM_DIR` / `SAGE_MEM_STATE_DIR` 是**模块顶层**读的环境变量 —— 必须在动态
 *   import **之前**设好。
 *
 * 用法: node naming-conflict-test.mjs
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let pass = 0
let fail = 0
function ok(cond, name, extra) {
  if (cond) { pass++; console.log('  PASS ' + name) }
  else { fail++; console.log('  FAIL ' + name + (extra ? ' — ' + extra : '')) }
}
function group(t) { console.log('== ' + t + ' ==') }

// ── 沙箱 ────────────────────────────────────────────────────
const sandbox = mkdtempSync(join(tmpdir(), 'sage-mem-naming-conflict-'))
const memDir = join(sandbox, 'memory')
const stateDir = join(sandbox, '.sage-mem')
mkdirSync(memDir, { recursive: true })
mkdirSync(stateDir, { recursive: true })
process.env.SAGE_MEM_DIR = memDir
process.env.SAGE_MEM_STATE_DIR = stateDir
process.env.DSH_HOME = join(sandbox, 'dsh-home')

const { isMemoryEntry, isConflictCopy } = await import(new URL('../lib/memory/naming.js', import.meta.url).href)
const { scanMemoryDir } = await import(new URL('../lib/memory/scan.js', import.meta.url).href)

const seed = (name) =>
  writeFileSync(join(memDir, name), `---\nname: x\ndescription: y\ntype: project\n---\n\n正文\n`, 'utf8')

// ═══ 1. 三种同步工具的副本名都认得出 ═══
group('1. isConflictCopy 认三种来源')
ok(isConflictCopy('project_x.sync-conflict-20260101-120000-ABCDEF.md'), 'Syncthing 格式')
ok(isConflictCopy('project_x (conflicted copy 2026-01-01).md'), 'Dropbox 格式')
ok(isConflictCopy('project_x - 副本.md'), '资源管理器中文格式')
ok(isConflictCopy('project_x - Copy.md'), '资源管理器英文格式')
ok(!isConflictCopy('project_x.md'), '正常名不算副本')
ok(!isConflictCopy('project_x (1).md'), '纯编号不认 —— 会误伤按序号命名的正常文件')
ok(!isConflictCopy('project_x (2).md'), '纯编号不认（第二条）')

// ═══ 2. 冲突副本不是记忆条目 ═══
group('2. isMemoryEntry 对副本返回 false')
ok(isMemoryEntry('project_ok.md') === true, '正常 .md 仍是条目')
ok(isMemoryEntry('project_x.sync-conflict-20260101-120000-ABCDEF.md') === false, 'Syncthing 副本不是条目')
ok(isMemoryEntry('project_x (conflicted copy).md') === false, 'Dropbox 副本不是条目')
ok(isMemoryEntry('project_x - 副本.md') === false, '中文副本不是条目')
ok(isMemoryEntry('project_x (1).md') === true, '编号文件仍是条目（不误伤）')
ok(isMemoryEntry('MEMORY.md') === false, '索引仍被排除（原有口径不变）')
ok(isMemoryEntry('session-log.md') === false, '流水仍被排除（原有口径不变）')

// ═══ 3. 真文件：扫描不读副本 ═══
group('3. 落真文件：scanMemoryDir 不返回副本')
seed('project_real.md')
seed('project_real.sync-conflict-20260101-120000-ABCDEF.md')
seed('project_real - 副本.md')
seed('project_real (1).md')
const scanned = await scanMemoryDir({}, '', memDir)
const names = scanned.map((f) => f.file)
ok(names.includes('project_real.md'), '真条目被扫到', JSON.stringify(names))
ok(!names.some((n) => n.includes('sync-conflict')), 'Syncthing 副本没被扫到', JSON.stringify(names))
ok(!names.some((n) => n.includes('副本')), '中文副本没被扫到', JSON.stringify(names))
ok(names.includes('project_real (1).md'), '编号文件仍被扫到（不误伤）', JSON.stringify(names))
ok(names.length === 2, '目录里 4 个 .md，只认 2 个条目', `实际 ${names.length}：${JSON.stringify(names)}`)

// ═══ 4. 台账的 alive 快照与扫描同源 ═══
group('4. 判据同源：台账 alive 不会把副本当「文件还在」')
// access.js:228 的 alive 集合与扫描都走 `isMemoryEntry`，所以这一条由判据同源保证。
// 显式写出来是为了让后人知道「改这个名字判据会同时影响台账回收」。
ok(isMemoryEntry('project_real.sync-conflict-20260101-120000-ABCDEF.md') === false,
  '同一判据 → 台账不会因为副本存在而保留一条已被删的记忆')

console.log(`\n结果：${pass} passed, ${fail} failed`)
rmSync(sandbox, { recursive: true, force: true })
process.exit(fail ? 1 : 0)
