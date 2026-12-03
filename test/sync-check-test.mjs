#!/usr/bin/env node
/**
 * sync-check-test.mjs — 2.27.0 跨设备同步的 **IO 与 wiring**（本地清单 / 基线 / 端到端）。
 *
 * 这一份盯的是三条承诺：
 *   ① 分类在线装起来之后仍然对（跑真磁盘 + 假 ssh）；
 *   ② 记忆目录**一个字节都不变**（跑前跑后全量 sha256 比对）；
 *   ③ 远端不可达时**明确失败且不留半成品**（没有基线被写出来）。
 *
 * 用法: node test/sync-check-test.mjs
 */
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BASE_VERSION, basePathOf, readBase, writeBase } from '../lib/sync/base.js'
import { runSyncCheck } from '../lib/sync/check.js'
import { localManifest } from '../lib/sync/manifest.js'
import { buildRemoteCommand } from '../lib/sync/remote.js'

let pass = 0
let fail = 0
function ok(cond, name, extra) {
  if (cond) { pass++; console.log('  PASS ' + name) }
  else { fail++; console.log('  FAIL ' + name + (extra ? ' — ' + extra : '')) }
}
function group(t) { console.log('== ' + t + ' ==') }
async function rejects(fn) {
  try { await fn(); return null } catch (err) { return err }
}

const roots = []
async function sandbox() {
  const dir = await mkdtemp(join(tmpdir(), 'sage-sync-'))
  roots.push(dir)
  const memoryDir = join(dir, 'memory')
  const stateRoot = join(dir, 'state')
  await mkdir(memoryDir, { recursive: true })
  await mkdir(stateRoot, { recursive: true })
  return { dir, memoryDir, stateRoot }
}
async function write(dir, name, body) {
  await writeFile(join(dir, name), body, 'utf8')
}
function sha(body) {
  return createHash('sha256').update(Buffer.from(body, 'utf8')).digest('hex')
}
/** 目录里所有文件的「名字 → sha256」，用来证明「一个字节都没变」。 */
async function snapshot(dir) {
  const out = new Map()
  for (const name of (await readdir(dir)).sort()) {
    out.set(name, createHash('sha256').update(await readFile(join(dir, name))).digest('hex'))
  }
  return out
}
function sameSnapshot(a, b) {
  if (a.size !== b.size) return false
  for (const [k, v] of a) if (b.get(k) !== v) return false
  return true
}
/** 造一个假的远端执行器：`files` 是「名字 → 内容」，输出 sha256sum 格式。 */
function fakeRemote(files) {
  const lines = Object.entries(files).map(([name, body]) => `${sha(body)}  ./${name}`)
  return async () => ({ stdout: `${lines.join('\n')}\n`, stderr: '' })
}

// ── 0. 链路自检 ─────────────────────────────────────────────────────
group('0. 前置：测试自己算的 sha 与实现一致')
{
  const { memoryDir } = await sandbox()
  await write(memoryDir, 'a.md', '# a\n')
  const { files } = await localManifest(memoryDir)
  ok(files.get('a.md') === sha('# a\n'), 'localManifest 的哈希与测试助手一致')
}

// ── 1. localManifest ────────────────────────────────────────────────
group('1. localManifest：范围与跳过')
{
  const { memoryDir } = await sandbox()
  await write(memoryDir, 'project_a.md', 'A')
  await write(memoryDir, 'reference_b.md', 'B')
  await write(memoryDir, 'notmd.txt', 'x')
  await write(memoryDir, 'x.sync-conflict-20261124-193012-ABCDEFG.md', 'conflict')
  await write(memoryDir, 'y - 副本.md', 'copy')
  const { files, skipped } = await localManifest(memoryDir)

  ok(files.has('project_a.md') && files.has('reference_b.md'), '两个正常记忆都入表')
  ok(!files.has('notmd.txt'), '非 .md 不入表')
  ok(!files.has('x.sync-conflict-20261124-193012-ABCDEFG.md'), '冲突副本不入表（与 isMemoryEntry 同口径）')
  ok(!files.has('y - 副本.md'), '「副本」样式不入表')
  ok(skipped === 3, '跳过计数正确', String(skipped))
  ok(files.size === 2, '只收 2 个', String(files.size))
}

group('2. localManifest：目录不存在要报错，不是静默空表')
{
  const err = await rejects(() => localManifest(join(tmpdir(), 'sage-sync-does-not-exist-xyz')))
  ok(err !== null, '不存在的目录抛错')
  ok(String(err?.message).includes('读不到记忆目录'), '错误信息说清是哪一步', err?.message)
}

// ── 3. 基线往返 ─────────────────────────────────────────────────────
group('3. base：往返 / 坏文件 / 版本不符')
{
  const { stateRoot } = await sandbox()
  const files = new Map([['b.md', 'b'.repeat(64)], ['a.md', 'a'.repeat(64)]])
  await writeBase(stateRoot, { files, host: 'my-remote-host', remotePath: '~/mem', at: '2026-12-01T00:00:00Z' })
  const back = await readBase(stateRoot)
  ok(back !== null, '能读回来')
  ok(back.host === 'my-remote-host' && back.remotePath === '~/mem', 'host / 路径保留')
  ok([...back.files.keys()].join(',') === 'a.md,b.md', '文件按名字排序存', [...back.files.keys()].join(','))
  ok(back.files.get('a.md') === 'a'.repeat(64), '哈希原样')

  const raw = JSON.parse(await readFile(basePathOf(stateRoot), 'utf8'))
  ok(raw.version === BASE_VERSION, '带格式版本')
}

group('4. base：坏数据一律当「没有基线」')
{
  const { stateRoot } = await sandbox()
  ok((await readBase(stateRoot)) === null, '文件不存在 → null')
  await mkdir(join(stateRoot, 'sync'), { recursive: true })
  await writeFile(basePathOf(stateRoot), '{ not json', 'utf8')
  ok((await readBase(stateRoot)) === null, '坏 JSON → null')
  await writeFile(basePathOf(stateRoot), JSON.stringify({ version: 999, files: {} }), 'utf8')
  ok((await readBase(stateRoot)) === null, '版本不符 → null')
  await writeFile(basePathOf(stateRoot), JSON.stringify({ version: BASE_VERSION }), 'utf8')
  const empty = await readBase(stateRoot)
  ok(empty !== null && empty.files.size === 0, '缺 files 字段 → 空表而不是崩')
}

// ── 5. 远端命令构造 ─────────────────────────────────────────────────
group('5. buildRemoteCommand：转义与拒绝')
{
  const cmd = buildRemoteCommand('~/mem')
  ok(cmd.includes('sha256sum'), '用 sha256sum 算哈希')
  ok(cmd.includes("-maxdepth 1"), '只扫根目录')
  // 2026-12-03 真机踩到：`cd '~/mem'` 里单引号会**阻止** shell 展开 `~`，真机上直接
  // 「没有那个文件或目录」。所以开头的 `~` 换成留在引号外的 `$HOME`。
  ok(cmd.includes(`cd "$HOME"'/mem'`), '路径开头的 ~ 展开成引号外的 $HOME', cmd.split(' &&')[0])
  ok(buildRemoteCommand('/abs/path').startsWith("cd '/abs/path'"), '绝对路径仍整体单引号包裹')
  ok(buildRemoteCommand("/a b/c").includes("'/a b/c'"), '含空格的路径整体加引号')
  const quoted = buildRemoteCommand("/it's/x")
  ok(quoted.includes(`'/it'\\''s/x'`), '路径里的单引号被正确断开', quoted.split(' &&')[0])
  ok((await rejects(async () => buildRemoteCommand(''))) !== null, '空路径抛错')
  ok((await rejects(async () => buildRemoteCommand('/a\nb'))) !== null, '含换行抛错')
  ok((await rejects(async () => buildRemoteCommand('~someone/mem'))) !== null, '~用户 形式明确拒绝（不猜）')
}

// ── 6. 端到端：四类分类 + 一个字节都不写 ────────────────────────────
group('6. runSyncCheck：分类对着真磁盘')
{
  const { memoryDir, stateRoot } = await sandbox()
  // a.md 两边相同；b.md 只有远端改；c.md 只有本地改；d.md 两边都改；e.md 只有远端
  await write(memoryDir, 'a.md', 'A')
  await write(memoryDir, 'b.md', 'B-old')
  await write(memoryDir, 'c.md', 'C-new')
  await write(memoryDir, 'd.md', 'D-local')
  await writeBase(stateRoot, {
    files: new Map([
      ['a.md', sha('A')],
      ['b.md', sha('B-old')],
      ['c.md', sha('C-old')],
      ['d.md', sha('D-base')],
    ]),
    host: 'my-remote-host',
    remotePath: '~/mem',
    at: '2026-12-01T00:00:00Z',
  })
  const before = await snapshot(memoryDir)

  const out = await runSyncCheck({
    memoryDir,
    stateRoot,
    host: 'my-remote-host',
    remotePath: '~/mem',
    now: Date.parse('2026-12-01T12:00:00Z'),
    deps: {
      fetchRemoteManifest: fakeRemote({
        'a.md': 'A',
        'b.md': 'B-new',
        'c.md': 'C-old',
        'd.md': 'D-remote',
        'e.md': 'E',
      }),
    },
  })

  ok(out.ok === true, '返回 ok')
  ok(out.hasBase === true, '认出了基线')
  ok(out.counts.same === 1, 'a.md 一致', String(out.counts.same))
  ok(out.counts['remote-changed'] === 1, 'b.md 仅远端改', String(out.counts['remote-changed']))
  ok(out.counts['local-changed'] === 1, 'c.md 仅本地改', String(out.counts['local-changed']))
  ok(out.counts['both-changed'] === 1, 'd.md 两侧都改', String(out.counts['both-changed']))
  ok(out.counts['remote-new'] === 1, 'e.md 远端新增', String(out.counts['remote-new']))
  ok(out.diff === 4, '差异 4 条', String(out.diff))
  ok(out.report.includes('两侧都改'), '报告点名了冲突类')
  ok(out.localCount === 4 && out.remoteCount === 5, '两边条目数正确', `${out.localCount}/${out.remoteCount}`)
  ok(out.baseUpdated === false, '默认不写基线')

  const after = await snapshot(memoryDir)
  ok(sameSnapshot(before, after), '★ 记忆目录一个字节都没变')
}

// ── 7. 首次同步（无基线）────────────────────────────────────────────
group('7. runSyncCheck：无基线时不会刷成一片冲突')
{
  const { memoryDir, stateRoot } = await sandbox()
  await write(memoryDir, 'a.md', 'A')
  await write(memoryDir, 'only-local.md', 'L')
  const out = await runSyncCheck({
    memoryDir, stateRoot, host: 'h', remotePath: '/p',
    deps: { fetchRemoteManifest: fakeRemote({ 'a.md': 'A', 'only-remote.md': 'R' }) },
  })
  ok(out.hasBase === false, '没有基线')
  ok(out.report.includes('首次同步'), '报告说明了这是首次')
  ok(out.counts.same === 1, '内容相同的算一致')
  ok(out.counts['local-new'] === 1, '本地独有 → 本地新增', String(out.counts['local-new']))
  ok(out.counts['remote-new'] === 1, '远端独有 → 远端新增')
  ok(out.counts['both-changed'] === 0, '不会被误判成两侧都改')
}

// ── 8. 基线换了远端就不认 ───────────────────────────────────────────
group('8. runSyncCheck：基线属于另一个远端时当「没有基线」')
{
  const { memoryDir, stateRoot } = await sandbox()
  await write(memoryDir, 'a.md', 'A')
  await writeBase(stateRoot, { files: new Map([['a.md', 'f'.repeat(64)]]), host: 'ohterhost', remotePath: '/other', at: 'T' })
  const out = await runSyncCheck({
    memoryDir, stateRoot, host: 'my-remote-host', remotePath: '~/mem',
    deps: { fetchRemoteManifest: fakeRemote({ 'a.md': 'A' }) },
  })
  ok(out.hasBase === false, '不同主机的基线不被采用')
  ok(out.counts.same === 1, '按首次同步判 → 内容相同仍算一致')
}

// ── 9. 远端不可达：明确失败、不留半成品 ────────────────────────────
group('9. runSyncCheck：远端不可达')
{
  const { memoryDir, stateRoot } = await sandbox()
  await write(memoryDir, 'a.md', 'A')
  const before = await snapshot(memoryDir)
  let sawLocalScan = false

  const err = await rejects(() =>
    runSyncCheck({
      memoryDir, stateRoot, host: 'my-remote-host', remotePath: '~/mem', updateBase: true,
      deps: {
        // 注入到 `run` 这一层（不是替掉 fetchRemoteManifest），这样测的是真实的错误包装
        remoteRun: async () => { throw Object.assign(new Error('spawn ssh ENOENT'), { stderr: 'Could not resolve hostname my-remote-host', code: 'ENOENT' }) },
        localManifest: async (dir) => { sawLocalScan = true; return localManifest(dir) },
      },
    }),
  )

  ok(err !== null, '抛错而不是返回空报告')
  ok(String(err?.message).includes('连不上远端'), '错误信息说清是哪一步', err?.message)
  ok(sawLocalScan === false, '★ 远端先失败，本地清单根本没开始算')
  ok((await readBase(stateRoot)) === null, '★ 没留下基线（无半成品）')
  ok(sameSnapshot(before, await snapshot(memoryDir)), '记忆目录仍然没动')
}

// ── 10. 远端目录填错不能被读成「全都删了」────────────────────────────
group('10. runSyncCheck：空输出 + 非空 stderr = 错误')
{
  const { memoryDir, stateRoot } = await sandbox()
  await write(memoryDir, 'a.md', 'A')
  const err = await rejects(() =>
    runSyncCheck({
      memoryDir, stateRoot, host: 'h', remotePath: '/nope',
      deps: { remoteRun: async () => ({ stdout: '', stderr: 'cd: No such file or directory' }) },
    }),
  )
  ok(err !== null, '抛错')
  ok(String(err?.message).includes('远端执行失败'), '错误来自 stderr', err?.message)
}

// ── 11. updateBase ─────────────────────────────────────────────────
group('11. runSyncCheck：updateBase 写的是远端清单')
{
  const { memoryDir, stateRoot } = await sandbox()
  await write(memoryDir, 'local-only.md', 'L')
  const out = await runSyncCheck({
    memoryDir, stateRoot, host: 'my-remote-host', remotePath: '~/mem', updateBase: true,
    now: Date.parse('2026-12-01T13:00:00Z'),
    deps: { fetchRemoteManifest: fakeRemote({ 'remote-only.md': 'R' }) },
  })
  ok(out.baseUpdated === true, '报告里标了已写基线')
  const back = await readBase(stateRoot)
  ok(back.files.has('remote-only.md'), '基线里是远端的文件')
  ok(!back.files.has('local-only.md'), '本地独有的没被记进基线（否则下次再也报不出来）')
  ok(back.host === 'my-remote-host' && back.remotePath === '~/mem', '基线记了远端身份')
}

// ── 12. 一致时也是只读 ──────────────────────────────────────────────
group('12. 完全一致时的报告')
{
  const { memoryDir, stateRoot } = await sandbox()
  await write(memoryDir, 'a.md', 'A')
  const out = await runSyncCheck({
    memoryDir, stateRoot, host: 'h', remotePath: '/p',
    deps: { fetchRemoteManifest: fakeRemote({ 'a.md': 'A' }) },
  })
  ok(out.diff === 0, '没有差异')
  ok(out.report.includes('两侧完全一致'), '报告写明一致')
  ok(out.report.includes('没有修改记忆目录'), '报告写明只读')
}

// 收尾
for (const dir of roots) await rm(dir, { recursive: true, force: true })
console.log('')
console.log(`结果：${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
