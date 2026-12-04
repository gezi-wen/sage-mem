#!/usr/bin/env node
/**
 * sync-pull-test.mjs — 2.28.0 跨设备**拉取**（计划 / 预演 / 搬入 / 覆盖 / 留两份 / 基线）。
 *
 * 这一份盯的是五条承诺：
 *   ① 预演**不拉正文、不写盘**（记录 ssh 调用次数 + 全量 sha256 快照）；
 *   ② 只有「一侧动过」的被执行：`remote-new` → 新建、`remote-changed` → 覆盖（先备份）；
 *   ③ 两侧都动过 → 主库**一个字节都不变**，两份正文都进冲突记录，原件另存一份；
 *   ④ 报告之后本地被改 → 版本守卫拒下，降级成冲突而不是覆盖；
 *   ⑤ 基线只推进真正落进主库的那些（冲突项不推进）。
 *
 * 用法: node test/sync-pull-test.mjs
 */
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { listConflicts } from '../lib/memory/conflicts.js'
import { revisionOfBytes } from '../lib/memory/write-protocol.js'
import { writeFileAtomic, writeFileExclusive } from '../lib/memory/util.js'
import { basePathOf, readBase, writeBase } from '../lib/sync/base.js'
import { fetchRemoteContents } from '../lib/sync/content.js'
import { planPull, pullSummary, renderPullReport } from '../lib/sync/policy.js'
import { runSyncPull } from '../lib/sync/pull.js'
import { quoteForShell } from '../lib/sync/remote.js'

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
  const dir = await mkdtemp(join(tmpdir(), 'sage-pull-'))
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
/** 目录里所有文件的「名字 → sha256」（含索引、基线之外的任何东西）。 */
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
/** 假远端清单：`files` 是「名字 → 内容」。 */
function fakeManifest(files) {
  const lines = Object.entries(files).map(([name, body]) => `${sha(body)}  ./${name}`)
  return async () => ({ stdout: `${lines.join('\n')}\n`, stderr: '' })
}
/**
 * 假 ssh 执行器：解析 `for f in …; do` 里的文件名，按 `sources` 输出
 * 「长度行 + 原始字节」，缺的给 `ERR`（与真实命令同协议）。同时记录调用次数 ——
 * 「预演一条命令都不发」「N 个文件只走一次往返」这两条判据靠它。
 */
function fakeCat(sources) {
  const calls = []
  const run = async ({ command, encoding }) => {
    calls.push(command)
    const seg = /for f in (.*?); do/.exec(command)?.[1] ?? ''
    const names = [...seg.matchAll(/'((?:[^']|'\\'')*)'/g)].map((m) => m[1].replace(/'\\''/g, "'"))
    const chunks = []
    for (const name of names) {
      if (Object.prototype.hasOwnProperty.call(sources, name)) {
        const buf = Buffer.from(sources[name], 'utf8')
        chunks.push(Buffer.from(`${buf.length}\n`, 'utf8'), buf)
      } else {
        chunks.push(Buffer.from('ERR\n', 'utf8'))
      }
    }
    const out = Buffer.concat(chunks)
    if (encoding === 'buffer') return { stdout: out, stderr: Buffer.alloc(0) }
    return { stdout: out.toString('utf8'), stderr: '' }
  }
  return { run, calls }
}
/**
 * 与网关 `writeFile` **同一套语义**的小实现：`create` 排他、`expectedRevision` 守卫。
 * 用它而不是真网关，是因为 `MemoryGateway` 要宿主上下文；语义由 write-protocol 的
 * 既有测试守着，这里只验 pull 传的参数对不对。
 */
function makeGateway(memoryDir) {
  const calls = []
  const writeMemory = async (name, content, opts = {}) => {
    calls.push({ name, content, opts })
    const full = join(memoryDir, name)
    await mkdir(dirname(full), { recursive: true })
    if (opts.create === true) {
      try {
        await writeFileExclusive(full, content)
      } catch (err) {
        if (err?.code === 'EEXIST') return { ok: false, code: 'already_exists', error: '已存在' }
        return { ok: false, code: 'io_error', error: String(err?.message ?? err) }
      }
      return { ok: true, file: name, revision: revisionOfBytes(Buffer.from(content, 'utf8')), created: true }
    }
    if (opts.expectedRevision) {
      const cur = await readFile(full).catch(() => null)
      if (!cur) return { ok: false, code: 'stale_revision', error: '不在盘上了' }
      if (revisionOfBytes(cur) !== opts.expectedRevision) return { ok: false, code: 'stale_revision', error: '版本变了' }
    }
    await writeFileAtomic(full, content)
    return { ok: true, file: name, revision: revisionOfBytes(Buffer.from(content, 'utf8')) }
  }
  return { writeMemory, calls }
}
/** 一次拉取的通用 deps。 */
function deps({ remoteFiles = {}, gateway, cat }) {
  const out = {
    fetchRemoteManifest: fakeManifest(remoteFiles),
    fetchContents: fetchRemoteContents,
    contentRun: cat.run,
  }
  if (gateway) out.writeMemory = gateway.writeMemory
  return out
}

// ── 0. 计划表：12 类全覆盖，未知类不许静默 ──────────────────────────
group('0. planPull：类别 → 动作')
{
  const expect = {
    same: 'skip',
    'remote-new': 'import',
    'local-new': 'skip',
    'remote-changed': 'overwrite',
    'local-changed': 'skip',
    'both-changed': 'conflict',
    'both-new-diverged': 'conflict',
    'local-deleted-remote-changed': 'conflict',
    'local-changed-remote-deleted': 'skip',
    'remote-deleted': 'skip',
    'local-deleted': 'skip',
    inconsistent: 'skip',
  }
  const entries = Object.keys(expect).map((c) => ({ name: `${c}.md`, class: c, local: 'L', remote: 'R' }))
  const plan = planPull({ entries, counts: {}, names: [] })
  for (const item of plan) {
    ok(item.action === expect[item.class], `${item.class} → ${expect[item.class]}`, item.action)
  }
  const unknown = planPull({ entries: [{ name: 'x.md', class: 'brand-new-class' }] })
  ok(unknown[0].action === 'skip', '不认识的类别一律 skip（不猜、不搬）')

  const sum = pullSummary(plan)
  ok(sum.import === 1 && sum.overwrite === 1 && sum.conflict === 3 && sum.skip === 7, '去向计数正确', JSON.stringify(sum))
  ok(sum.total === 12, '总数 = 全部条目')
}

// ── 1. 预演：不拉正文、不写盘 ───────────────────────────────────────
group('1. 预演（apply: false）')
{
  const { memoryDir, stateRoot } = await sandbox()
  await write(memoryDir, 'a.md', '本地版本\n')
  const gateway = makeGateway(memoryDir)
  const cat = fakeCat({ 'a.md': '远端版本\n', 'new.md': '新しい\n' })
  const before = await snapshot(memoryDir)

  const out = await runSyncPull({
    memoryDir, stateRoot, host: 'h', remotePath: '/p',
    deps: deps({ remoteFiles: { 'a.md': '远端版本\n', 'new.md': '新しい\n' }, gateway, cat }),
  })

  ok(out.ok === true && out.applied === false, '返回 ok 且标记为未执行')
  ok(cat.calls.length === 0, '预演一条 ssh 正文命令都没发（实际 ' + cat.calls.length + '）')
  ok(gateway.calls.length === 0, '预演没有调用任何写入')
  ok(sameSnapshot(before, await snapshot(memoryDir)), '★ 记忆目录一个字节都没变')
  ok(await rejects(() => readFile(basePathOf(stateRoot))) !== null, '预演不写基线')
  ok(out.summary.import === 1 && out.summary.conflict === 1, '计划里 1 个搬入、1 个留两份', JSON.stringify(out.summary))
  ok(out.report.includes('预演'), '报告写明这是预演')
  ok(out.report.includes('一个字节都没改'), '报告写明零写入')
}

// ── 2. 搬入：远端新增 → 新建 + 补索引 + 推进基线 ────────────────────
group('2. apply：remote-new 搬入')
{
  const { memoryDir, stateRoot } = await sandbox()
  await write(memoryDir, 'MEMORY.md', '# 记忆索引\n\n- [已有的](old.md)\n')
  const gateway = makeGateway(memoryDir)
  const cat = fakeCat({ 'new.md': '---\nname: 新的\n---\n\n正文\n' })
  const remoteFiles = { 'new.md': '---\nname: 新的\n---\n\n正文\n' }

  const out = await runSyncPull({
    memoryDir, stateRoot, host: 'h', remotePath: '/p', apply: true,
    deps: deps({ remoteFiles, gateway, cat }),
  })

  const landed = await readFile(join(memoryDir, 'new.md'), 'utf8').catch(() => null)
  ok(out.applied === true, '标记为已执行')
  ok(out.results.length === 1 && out.results[0].status === 'imported', '结果是 imported', JSON.stringify(out.results))
  ok(landed === remoteFiles['new.md'], '正文逐字落盘')
  ok(gateway.calls[0].opts.create === true, '走的是排他创建（create: true）')
  const index = await readFile(join(memoryDir, 'MEMORY.md'), 'utf8')
  ok(index.includes('new.md'), '索引补了这一条')
  ok(index.includes('old.md'), '原索引行还在（只追加，不重写）')
  const base = await readBase(stateRoot)
  ok(base && base.files.get('new.md') === sha(remoteFiles['new.md']), '基线推进到新文件的远端 sha')
  ok(base.host === 'h' && base.remotePath === '/p', '基线记了远端身份')
  ok(out.baseUpdated === true, '回执里标了基线已更新')
}

// ── 3. 覆盖：仅远端改 → 先备份再覆盖 ────────────────────────────────
group('3. apply：remote-changed 覆盖（先备份）')
{
  const { memoryDir, stateRoot } = await sandbox()
  await write(memoryDir, 'a.md', 'B\n')
  const gateway = makeGateway(memoryDir)
  const B = 'B\n'
  const R = 'R\n'
  await writeBase(stateRoot, { files: new Map([['a.md', sha(B)]]), host: 'h', remotePath: '/p', at: 'T' })
  const cat = fakeCat({ 'a.md': R })

  const out = await runSyncPull({
    memoryDir, stateRoot, host: 'h', remotePath: '/p', apply: true,
    deps: deps({ remoteFiles: { 'a.md': R }, gateway, cat }),
  })

  const now = await readFile(join(memoryDir, 'a.md'), 'utf8')
  ok(out.results[0]?.status === 'overwritten', '结果是 overwritten', JSON.stringify(out.results))
  ok(now === R, '本地被覆盖成远端版本')
  ok(gateway.calls[0].opts.expectedRevision === sha(B), '覆盖带了检查那一刻的 revision')

  const backupRoot = join(stateRoot, 'sync', 'backup')
  const stamps = await readdir(backupRoot).catch(() => [])
  ok(stamps.length === 1, '生成了一个备份目录', String(stamps))
  const backup = await readFile(join(backupRoot, stamps[0], 'a.md'), 'utf8').catch(() => null)
  ok(backup === B, '备份里是被覆盖前的本地原件')

  const base = await readBase(stateRoot)
  ok(base.files.get('a.md') === sha(R), '基线推进到远端新版本')
}

// ── 4. 留两份：both-changed → 主库一个字节不变 ──────────────────────
group('4. apply：both-changed 留两份')
{
  const { memoryDir, stateRoot } = await sandbox()
  await write(memoryDir, 'a.md', '本地这边\n')
  const gateway = makeGateway(memoryDir)
  const B = 'B\n'
  const L = '本地这边\n'
  const R = '远端那边\n'
  await writeBase(stateRoot, { files: new Map([['a.md', sha(B)]]), host: 'h', remotePath: '/p', at: 'T' })
  const cat = fakeCat({ 'a.md': R })
  const before = await snapshot(memoryDir)

  const out = await runSyncPull({
    memoryDir, stateRoot, host: 'h', remotePath: '/p', apply: true,
    deps: deps({ remoteFiles: { 'a.md': R }, gateway, cat }),
  })

  ok(out.results[0]?.status === 'conflict', '结果是 conflict', JSON.stringify(out.results))
  ok(out.results[0]?.conflictId, '回执里带了冲突记录 id')
  ok(gateway.calls.length === 0, '★ 一个写入都没发生')
  ok(sameSnapshot(before, await snapshot(memoryDir)), '★ 主库一个字节都没变')

  const listed = await listConflicts({ stateRoot })
  ok(listed.ok && listed.items.length === 1, '冲突队列里正好一条')
  const rec = listed.items[0]
  ok(rec.kind === 'external_change', 'kind 是 external_change')
  ok(rec.incoming === R, 'incoming = 远端那份')
  ok(rec.onDisk === L, 'onDisk = 本地那份')
  ok(rec.expectedVersion === sha(L) && rec.actualVersion === sha(R), '两个版本 sha 都记了（本地那份 / 远端那份）')
  ok(rec.status === 'open', '状态是待裁决')

  const incomingRoot = join(stateRoot, 'sync', 'incoming')
  const stamps = await readdir(incomingRoot).catch(() => [])
  ok(stamps.length === 1, '远端正文另存了一份（记录只有 48 KB，原件不截断）')
  const kept = await readFile(join(incomingRoot, stamps[0], 'a.md'), 'utf8').catch(() => null)
  ok(kept === R, '另存的那份是远端正文')

  const base = await readBase(stateRoot)
  ok(base.files.get('a.md') === sha(B), '★ 冲突项**没有**推进基线（否则下次看不见了）')
}

// ── 5. TOCTOU：报告之后本地被改 → 拒覆盖，降级成冲突 ────────────────
group('5. apply：写入瞬间本地被改（版本守卫）')
{
  const { memoryDir, stateRoot } = await sandbox()
  await write(memoryDir, 'a.md', 'B\n')
  const B = 'B\n'
  const R = 'R\n'
  const X = '别人刚改的\n'
  await writeBase(stateRoot, { files: new Map([['a.md', sha(B)]]), host: 'h', remotePath: '/p', at: 'T' })
  const cat = fakeCat({ 'a.md': R })
  const gateway = makeGateway(memoryDir)
  // 在真正写入之前，模拟「另一个进程刚改了这个文件」。
  const raced = async (name, content, opts) => {
    await write(memoryDir, name, X)
    return gateway.writeMemory(name, content, opts)
  }

  const out = await runSyncPull({
    memoryDir, stateRoot, host: 'h', remotePath: '/p', apply: true,
    deps: { ...deps({ remoteFiles: { 'a.md': R }, gateway, cat }), writeMemory: raced },
  })

  ok(out.results[0]?.status === 'conflict', '被拒之后降级成冲突', JSON.stringify(out.results))
  ok((await readFile(join(memoryDir, 'a.md'), 'utf8')) === X, '★ 本地新内容没被覆盖')
  const listed = await listConflicts({ stateRoot })
  ok(listed.items.length === 1, '冲突记录已建')
  ok(listed.items[0].onDisk === X, '记录里的 onDisk 是**被改之后**的正文（不是报告那一刻的）')
  const base = await readBase(stateRoot)
  ok(base.files.get('a.md') === sha(B), '基线没推进')
}

// ── 6. 拉回来的正文 sha 不符 → 拒收 ────────────────────────────────
group('6. apply：远端正文与清单不符')
{
  const { memoryDir, stateRoot } = await sandbox()
  await write(memoryDir, 'a.md', 'B\n')
  const B = 'B\n'
  await writeBase(stateRoot, { files: new Map([['a.md', sha(B)]]), host: 'h', remotePath: '/p', at: 'T' })
  // 清单说远端是 `R\n`，但 cat 回来的是被改过的 `R2\n`。
  const cat = fakeCat({ 'a.md': 'R2\n' })
  const gateway = makeGateway(memoryDir)
  const out = await runSyncPull({
    memoryDir, stateRoot, host: 'h', remotePath: '/p', apply: true,
    deps: deps({ remoteFiles: { 'a.md': 'R\n' }, gateway, cat }),
  })
  ok(out.results[0]?.status === 'failed', '结果是 failed', JSON.stringify(out.results))
  ok(out.results[0]?.code === 'stale_remote', 'code 是 stale_remote')
  ok(gateway.calls.length === 0, '一个写入都没发生')
  ok((await readFile(join(memoryDir, 'a.md'), 'utf8')) === B, '本地原样')
  ok(out.report.includes('stale_remote'), '报告点名了原因')
}

// ── 7. 名字闸门：不安全的文件名连命令都不发 ────────────────────────
group('7. content：名字不安全就不发命令')
{
  const cat = fakeCat({})
  const out = await fetchRemoteContents({
    host: 'h', remotePath: '/p',
    names: ['../evil.md', 'a/b.md', 'ok.md'],
    run: cat.run,
  })
  ok(out.get('../evil.md')?.code === 'invalid_name', '../ 被拒')
  ok(out.get('a/b.md')?.code === 'invalid_name', '含分隔符被拒')
  ok(cat.calls.length === 1, '只有合法的那一个发了命令（实际 ' + cat.calls.length + '）')
  ok(out.get('ok.md')?.ok === false, '合法但远端没有 → 失败而不是空内容')
  ok(String(out.get('ok.md')?.error ?? '').includes('远端没有这个文件'), '错误说清了是远端没有')
}

// ── 8. 远端不可达：明确失败、零写入 ─────────────────────────────────
group('8. 远端不可达')
{
  const { memoryDir, stateRoot } = await sandbox()
  await write(memoryDir, 'a.md', 'A\n')
  const before = await snapshot(memoryDir)
  const err = await rejects(() => runSyncPull({
    memoryDir, stateRoot, host: 'h', remotePath: '/p', apply: true,
    deps: {
      fetchRemoteManifest: async () => { throw new Error('连不上远端') },
      fetchContents: fetchRemoteContents,
      writeMemory: async () => { throw new Error('不该被调用') },
    },
  }))
  ok(err !== null, '抛出了错误（工具层会翻成人话）')
  ok(String(err?.message ?? '').includes('连不上远端'), '错误原因保留')
  ok(sameSnapshot(before, await snapshot(memoryDir)), '记忆目录没变')
  ok(await rejects(() => readFile(basePathOf(stateRoot))) !== null, '基线没被写出来')
}

// ── 9. 幂等：连跑两次 ───────────────────────────────────────────────
group('9. 幂等：第二次没有可搬的')
{
  const { memoryDir, stateRoot } = await sandbox()
  const gateway = makeGateway(memoryDir)
  const remote = { 'new.md': '内容\n' }
  const first = await runSyncPull({
    memoryDir, stateRoot, host: 'h', remotePath: '/p', apply: true,
    deps: deps({ remoteFiles: remote, gateway, cat: fakeCat(remote) }),
  })
  ok(first.results[0]?.status === 'imported', '第一次搬了')

  const second = await runSyncPull({
    memoryDir, stateRoot, host: 'h', remotePath: '/p', apply: true,
    deps: deps({ remoteFiles: remote, gateway, cat: fakeCat(remote) }),
  })
  ok(second.summary.import === 0 && second.summary.overwrite === 0 && second.summary.conflict === 0, '第二次没有可处理的', JSON.stringify(second.summary))
  ok(second.results.length === 0, '第二次没有任何动作')
  ok(second.baseUpdated === false, '基线没再被改（没有可推进的）')
}

// ── 10. 冲突去重：同一冲突跑两次只有一条记录 ────────────────────────
group('10. 冲突记录按「是不是同一件事」去重')
{
  const { memoryDir, stateRoot } = await sandbox()
  await write(memoryDir, 'a.md', 'L\n')
  await writeBase(stateRoot, { files: new Map([['a.md', sha('B\n')]]), host: 'h', remotePath: '/p', at: 'T' })
  const gateway = makeGateway(memoryDir)
  const remote = { 'a.md': 'R\n' }
  const ids = []
  // 两次的 `now` **故意不同**：id 的时间戳前缀会不同，去重只能靠「是不是同一件事」。
  for (const stamp of ['2026-12-03T05:00:00Z', '2026-12-03T06:30:00Z']) {
    const out = await runSyncPull({
      memoryDir, stateRoot, host: 'h', remotePath: '/p', apply: true,
      now: Date.parse(stamp),
      deps: deps({ remoteFiles: remote, gateway, cat: fakeCat(remote) }),
    })
    ids.push(out.results[0]?.conflictId)
  }
  ok(ids[0] && ids[0] === ids[1], '两次不同时间跑，复用同一条记录', JSON.stringify(ids))
  const listed = await listConflicts({ stateRoot })
  ok(listed.items.length === 1, '队列里仍然只有一条（指纹去重）', String(listed.items.length))
}

// ── 11. 上限：一次要搬太多就停下 ────────────────────────────────────
group('11. 单次搬动上限')
{
  const { memoryDir, stateRoot } = await sandbox()
  const remote = {}
  for (let i = 0; i < 51; i++) remote[`m${String(i).padStart(2, '0')}.md`] = `内容 ${i}\n`
  const gateway = makeGateway(memoryDir)
  const before = await snapshot(memoryDir)
  const out = await runSyncPull({
    memoryDir, stateRoot, host: 'h', remotePath: '/p', apply: true,
    deps: deps({ remoteFiles: remote, gateway, cat: fakeCat(remote) }),
  })
  ok(out.ok === false && out.code === 'too_many', '明确拒绝', JSON.stringify({ ok: out.ok, code: out.code }))
  ok(gateway.calls.length === 0, '一个都没搬')
  ok(sameSnapshot(before, await snapshot(memoryDir)), '记忆目录没变')
  ok(String(out.error).includes('超过单次上限'), '错误说清了原因')
}

// ── 12. 报告：每个差异有且只有一行 ──────────────────────────────────
group('12. renderPullReport 的措辞')
{
  const result = {
    entries: [
      { name: 'r1.md', class: 'remote-new', local: undefined, remote: 'a' },
      { name: 'r2.md', class: 'remote-changed', local: 'b', remote: 'c' },
      { name: 'c1.md', class: 'both-changed', local: 'd', remote: 'e' },
      { name: 's1.md', class: 'local-new', local: 'f', remote: undefined },
      { name: 's2.md', class: 'same', local: 'g', remote: 'g' },
    ],
    counts: {},
    names: [],
  }
  const plan = planPull(result)
  const text = renderPullReport({ plan, host: 'h', remotePath: '/p', at: 'T', apply: true, hasBase: true })
  ok((text.match(/r1\.md/g) ?? []).length === 1, 'r1 只出现一次')
  ok((text.match(/c1\.md/g) ?? []).length === 1, 'c1 只出现一次')
  ok(text.includes('留两份待裁决'), '有冲突小节')
  ok(text.includes('未处理'), '有未处理小节（本地新增不能静默消失）')
  ok(!text.includes('s2.md'), '一致的文件不出现在报告里')
  ok(text.includes('删除、索引重建、归档都没有发生'), '写清了「没做什么」')
}

// ── 13. shell 引号：`~` 必须在引号外展开 ───────────────────────────
group('13. quoteForShell：~ 展开与拒绝')
{
  ok(quoteForShell('/a/b') === "'/a/b'", '绝对路径整体单引号包裹')
  ok(quoteForShell('~/mem') === `"$HOME"'/mem'`, '~/ 换成引号外的 $HOME', quoteForShell('~/mem'))
  ok(quoteForShell('~') === '"$HOME"', '单独的 ~')
  ok(quoteForShell("/it's") === `'/it'\\''s'`, '内部单引号断开', quoteForShell("/it's"))
  ok((await rejects(async () => quoteForShell('~someone/mem'))) !== null, '~用户 形式明确拒绝')
  ok((await rejects(async () => quoteForShell('/a\nb'))) !== null, '含换行拒绝')
  ok((await rejects(async () => quoteForShell('   '))) !== null, '空白拒绝')
}

// 收尾
for (const dir of roots) await rm(dir, { recursive: true, force: true })
console.log('')
console.log(`结果：${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
