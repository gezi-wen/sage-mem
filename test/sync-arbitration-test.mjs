#!/usr/bin/env node
/**
 * sync-arbitration-test.mjs — 3.0.0 第 4 步「冲突裁决」的后端（`lib/sync/resolve.js`）。
 *
 * 这里管的是**后果**，不是判据：
 *   - 失败时有没有真的「一个字节都不写」（记录仍 open、基线逐字节未变）；
 *   - 成功时基线推进到的是**写成功那一版**（不是检查时看到的那一版）；
 *   - 「手工合并」有没有真的不动任何文件。
 *
 * ⚠️ **U9 是这一份里最该绿的**：它把「不推基线 = 冲突复活」写成会红的断言。
 * 做法是「留远端」成功但故意让 `writeBase` 抛错，再用**真实的** `classifySync` 造下一次
 * 检查的三张表 —— 判据必须落到 `both-changed`（冲突复活）；对照组（基线推进成功）必须是
 * `same` / `remote-changed`。把 `advanceBase` 删掉，这条立刻红。
 *
 * 不起真 ssh：`sendUpload` 全部注入假实现，按 `OK overwrite` / `STALE` / `CONFLICT` / `FAIL` /
 * `FATAL` 五种回应。记录 JSON 是**手写**的（`origin` / `host` / `remotePath` 三个字段此刻
 * 还没进 `buildConflict`，不依赖那条并行改动）。
 *
 * 用法: node test/sync-arbitration-test.mjs
 */
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readConflict } from '../lib/memory/conflicts.js'
import { basePathOf, readBase, writeBase } from '../lib/sync/base.js'
import { classifySync } from '../lib/sync/policy.js'
import { RESOLVE_CHOICES, resolveSyncConflict } from '../lib/sync/resolve.js'

let pass = 0
let fail = 0
function ok(cond, name, extra) {
  if (cond) { pass++; console.log('  PASS ' + name) }
  else { fail++; console.log('  FAIL ' + name + (extra ? ' — ' + extra : '')) }
}
function group(t) { console.log('== ' + t + ' ==') }
const sha = (buf) => createHash('sha256').update(Buffer.isBuffer(buf) ? buf : Buffer.from(buf, 'utf8')).digest('hex')

const NOW = Date.parse('2026-12-05T17:00:00.000Z')
const HOST = 'greycloud'
const REMOTE_PATH = '/srv/sage/memory'

const roots = []
async function cleanup() {
  for (const dir of roots) await rm(dir, { recursive: true, force: true })
}

/** 目录里所有文件的「名字 → sha256」（用来证明「一个字节都没变」）。 */
function snapshot(dir) {
  if (!existsSync(dir)) return new Map()
  const out = new Map()
  for (const name of readdirSync(dir).sort()) {
    const p = join(dir, name)
    if (!statSync(p).isFile()) continue
    out.set(name, sha(readFileSync(p)))
  }
  return out
}
function sameSnapshot(a, b) {
  if (a.size !== b.size) return false
  for (const [k, v] of a) if (b.get(k) !== v) return false
  return true
}

/**
 * 手写一条记录（`buildConflict` 现在还不认 `origin` / `host` / `remotePath`，
 * 所以这里直接写盘上的 JSON —— 记录本身只是一份 JSON，`readConflict` 只校验 id 与 status）。
 */
function makeRecord({
  id,
  file,
  incoming = '',
  onDisk = '',
  expectedVersion = '',
  actualVersion = '',
  origin = 'sync',
  host = HOST,
  remotePath = REMOTE_PATH,
  status = 'open',
} = {}) {
  return {
    v: 1,
    id,
    kind: 'external_change',
    status,
    file,
    expectedVersion,
    actualVersion,
    at: '2026-12-05T16:59:00.000Z',
    incoming,
    onDisk,
    note: '跨设备同步：两侧都动过',
    tool: 'memory_sync_pull',
    truncated: false,
    otherFile: '',
    decision: '',
    decidedAt: '',
    appliedVersion: '',
    invalidatedFile: '',
    origin,
    host,
    remotePath,
  }
}

async function makeWorld({ records = [], local = {}, base = null } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'sage-resolve-'))
  roots.push(root)
  const memoryDir = join(root, 'memory')
  const stateRoot = join(root, 'state')
  await mkdir(memoryDir, { recursive: true })
  await mkdir(join(stateRoot, 'conflicts'), { recursive: true })

  for (const [name, body] of Object.entries(local)) await writeFile(join(memoryDir, name), body, 'utf8')
  if (base) {
    await writeBase(stateRoot, {
      files: new Map(Object.entries(base)),
      host: HOST,
      remotePath: REMOTE_PATH,
      at: '2026-12-05T16:00:00.000Z',
    })
  }
  for (const record of records) {
    writeFileSync(join(stateRoot, 'conflicts', `${record.id}.json`), `${JSON.stringify(record)}\n`)
  }

  return {
    root,
    memoryDir,
    stateRoot,
    resolve: (over = {}) => resolveSyncConflict({
      memoryDir,
      stateRoot,
      now: NOW,
      ...over,
      deps: { ...(over.deps ?? {}) },
    }),
  }
}

/** 解上行批次（帧是**交替**的：头① 正文① 头② …，见 `upload.js` 文件头）。 */
function decodeBatch(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input ?? ''), 'utf8')
  let pos = 0
  const readLine = () => {
    const nl = buf.indexOf(0x0a, pos)
    if (nl < 0) throw new Error('假远端：没有更多行')
    const line = buf.slice(pos, nl).toString('utf8')
    pos = nl + 1
    return line
  }
  const head = readLine()
  if (!head.startsWith('STAGE ')) throw new Error(`假远端：第一行不是 STAGE（${head}）`)
  const n = Number(head.slice('STAGE '.length))
  const metas = []
  const bodies = []
  for (let i = 0; i < n; i += 1) {
    const f = readLine().split('\t')
    const meta = { len: Number(f[0]), action: f[1], name: f[2], sha: f[3], expect: f[4] }
    metas.push(meta)
    bodies.push(buf.slice(pos, pos + meta.len))
    pos += meta.len
  }
  if (readLine() !== 'COMMIT') throw new Error('假远端：没有 COMMIT')
  return { metas, bodies }
}

/** 假上行：五种回应，供各条用例挑。 */
function fakeUpload(reply, calls = []) {
  return async ({ host, command, input } = {}) => {
    const { metas, bodies } = decodeBatch(input)
    calls.push({ host, command, metas, bodies })
    const name = metas[0]?.name ?? ''
    if (reply === 'ok') return { stdout: `OK overwrite ${name}\nDONE 20261205-170000\n`, stderr: '' }
    if (reply === 'stale') return { stdout: `STALE ${name}\nDONE_PARTIAL 20261205-170000\n`, stderr: '' }
    if (reply === 'conflict') return { stdout: `CONFLICT ${name}\nDONE_PARTIAL 20261205-170000\n`, stderr: '' }
    if (reply === 'fail') return { stdout: `FAIL backup ${name}\nDONE_PARTIAL 20261205-170000\n`, stderr: '' }
    if (reply === 'fatal') return { stdout: 'FATAL bad_header\n', stderr: '' }
    if (reply === 'noreport') return { stdout: '', stderr: '' }
    throw new Error(`未知回复：${reply}`)
  }
}

/** 假本地写入通道（与 `pull.js` 同一个签名：`(name, content, { expectedRevision })`）。 */
function fakeWriteMemory({ memoryDir, calls = [], mode = 'ok' } = {}) {
  return async (name, content, opts) => {
    calls.push({ name, content, opts })
    if (mode === 'stale_revision') {
      return { ok: false, code: 'stale_revision', error: '本文件在你检查之后又被改过' }
    }
    if (mode === 'already_exists') {
      return { ok: false, code: 'already_exists', error: '同名文件已存在' }
    }
    writeFileSync(join(memoryDir, name), content, 'utf8')
    return { ok: true }
  }
}

// ── 0. 常量 ───────────────────────────────────────────────────────
group('0. RESOLVE_CHOICES：三种方式，顺序即界面顺序')
{
  ok(RESOLVE_CHOICES.length === 3, '三项', String(RESOLVE_CHOICES.length))
  ok(RESOLVE_CHOICES.join(',') === 'local,remote,manual', 'local / remote / manual', RESOLVE_CHOICES.join(','))
}

// ── U5：留本地，远端写失败 ────────────────────────────────────────
group('U5 留本地：假上行回 STALE → 记录仍 open、基线逐字节未变')
{
  const record = makeRecord({
    id: 'u5-1',
    file: 'u5.md',
    incoming: 'remote-u5\n',
    onDisk: 'local-u5\n',
    expectedVersion: sha('base-u5\n'),
    actualVersion: sha('remote-u5-old\n'),
  })
  const w = await makeWorld({ records: [record], local: { 'u5.md': 'local-u5\n' }, base: { 'u5.md': sha('base-u5\n') } })
  const baseBefore = readFileSync(basePathOf(w.stateRoot), 'utf8')
  const localBefore = snapshot(w.memoryDir)
  const uploads = []

  const out = await w.resolve({ id: 'u5-1', choice: 'local', deps: { sendUpload: fakeUpload('stale', uploads) } })

  ok(out.ok === false, '整体失败', String(out.ok))
  ok(out.code === 'stale_remote', 'code 是 stale_remote', String(out.code))
  ok(String(out.error).startsWith('错误：stale_remote — '), '错误文案是「错误：code — 说明」', String(out.error))
  ok(out.wrote === 'none', 'wrote 是 none', String(out.wrote))
  ok(out.baseUpdated === false, 'baseUpdated=false')
  ok(out.status === 'open', '返回里的状态仍是 open', String(out.status))
  const after = await readConflict('u5-1', { stateRoot: w.stateRoot })
  ok(after.ok && after.record.status === 'open', '记录在盘上仍是 open', after.ok ? after.record.status : after.code)
  ok(readFileSync(basePathOf(w.stateRoot), 'utf8') === baseBefore, 'base.json 逐字节未变')
  ok(sameSnapshot(localBefore, snapshot(w.memoryDir)), '记忆目录逐字节未变')
  ok(uploads.length === 1, '确实发了一次上行（失败的是远端那一侧）', String(uploads.length))
  ok(uploads[0].metas[0].expect === record.actualVersion, '上行里声明的是记录中的远端 sha（STALE 是远端给出的）')
}

// ── U6：留远端，本地写被版本守卫拒 ────────────────────────────────
group('U6 留远端：本地写被 stale_revision 拒 → 记录仍 open、基线未变、expectedRevision 用的是记录里那一版')
{
  const record = makeRecord({
    id: 'u6-1',
    file: 'u6.md',
    incoming: 'remote-u6\n',
    onDisk: 'local-u6\n',
    expectedVersion: sha('local-u6\n'),
    actualVersion: sha('remote-u6\n'),
  })
  const w = await makeWorld({ records: [record], local: { 'u6.md': 'local-u6-later\n' }, base: { 'u6.md': sha('base-u6\n') } })
  const baseBefore = readFileSync(basePathOf(w.stateRoot), 'utf8')
  const localBefore = snapshot(w.memoryDir)
  const calls = []

  const out = await w.resolve({
    id: 'u6-1',
    choice: 'remote',
    deps: { writeMemory: fakeWriteMemory({ memoryDir: w.memoryDir, calls, mode: 'stale_revision' }) },
  })

  ok(out.ok === false, '整体失败', String(out.ok))
  ok(out.code === 'stale_revision', 'code 透传 stale_revision', String(out.code))
  ok(out.wrote === 'none', 'wrote 是 none', String(out.wrote))
  ok(out.baseUpdated === false, 'baseUpdated=false')
  ok(calls.length === 1, '写通道被调了一次', String(calls.length))
  ok(calls[0]?.opts?.expectedRevision === record.expectedVersion,
    'expectedRevision === record.expectedVersion', String(calls[0]?.opts?.expectedRevision))
  ok(calls[0]?.content === record.incoming, '写进去的是记录里的 incoming（远端那份）')
  const after = await readConflict('u6-1', { stateRoot: w.stateRoot })
  ok(after.ok && after.record.status === 'open', '记录在盘上仍是 open')
  ok(readFileSync(basePathOf(w.stateRoot), 'utf8') === baseBefore, 'base.json 逐字节未变')
  ok(sameSnapshot(localBefore, snapshot(w.memoryDir)), '记忆目录逐字节未变（本地那份保住了）')
}

// ── U7：手工合并，一个字节都不写 ─────────────────────────────────
group('U7 手工合并：记忆目录与基线都不动，记录变 resolved + decision:manual')
{
  const record = makeRecord({
    id: 'u7-1',
    file: 'u7.md',
    incoming: 'remote-u7\n',
    onDisk: 'local-u7\n',
    expectedVersion: sha('local-u7\n'),
    actualVersion: sha('remote-u7\n'),
  })
  const w = await makeWorld({ records: [record], local: { 'u7.md': 'local-u7\n' } })
  const localBefore = snapshot(w.memoryDir)

  // 三个写/读通道都换成「被调就炸」：手工合并连读都不该读。
  const out = await w.resolve({
    id: 'u7-1',
    choice: 'manual',
    deps: {
      sendUpload: async () => { throw new Error('不该上行') },
      writeMemory: async () => { throw new Error('不该写本地') },
      readLocalFile: async () => { throw new Error('不该读本地') },
      fetchRemoteContents: async () => { throw new Error('不该读远端') },
    },
  })

  ok(out.ok === true, '整体成功', String(out.code ?? ''))
  ok(out.wrote === 'none', 'wrote 是 none', String(out.wrote))
  ok(out.baseUpdated === false, 'baseUpdated=false')
  ok(out.status === 'resolved', '返回状态 resolved', String(out.status))
  ok(sameSnapshot(localBefore, snapshot(w.memoryDir)), '记忆目录逐字节未变（含 sha256 全表）')
  ok(!existsSync(basePathOf(w.stateRoot)), '基线文件本来不存在，现在仍然不存在')
  const after = await readConflict('u7-1', { stateRoot: w.stateRoot })
  ok(after.ok && after.record.status === 'resolved', '记录变 resolved', after.ok ? after.record.status : after.code)
  ok(after.ok && after.record.decision === 'manual', 'decision 是 manual', after.ok ? after.record.decision : '')
  ok(after.ok && after.record.incoming === 'remote-u7\n' && after.record.onDisk === 'local-u7\n',
    '两份正文原样留着（裁决不改正文）')
}

// ── U8：三个动作各成功一次，基线各自推进到「写成功那一版」 ────────
group('U8 三个动作各成功一次：每次之后基线等于写成功那一版的 sha')
{
  const records = [
    makeRecord({
      id: 'u8-local', file: 'u8-local.md', incoming: 'remote-u8l\n', onDisk: 'v-local\n',
      expectedVersion: sha('v-local\n'), actualVersion: sha('remote-u8l\n'),
    }),
    makeRecord({
      id: 'u8-remote', file: 'u8-remote.md', incoming: 'v-remote\n', onDisk: 'old-local\n',
      expectedVersion: sha('old-local\n'), actualVersion: sha('v-remote\n'),
    }),
    makeRecord({
      id: 'u8-manual', file: 'u8-manual.md', incoming: 'remote-u8m\n', onDisk: 'local-u8m\n',
      expectedVersion: sha('local-u8m\n'), actualVersion: sha('remote-u8m\n'),
    }),
  ]
  const w = await makeWorld({
    records,
    local: { 'u8-local.md': 'v-local\n', 'u8-remote.md': 'old-local\n', 'u8-manual.md': 'local-u8m\n' },
    base: { 'u8-local.md': sha('base\n'), 'u8-remote.md': sha('base\n'), 'u8-manual.md': sha('base\n') },
  })
  const uploads = []
  const writes = []

  const a = await w.resolve({ id: 'u8-local', choice: 'local', deps: { sendUpload: fakeUpload('ok', uploads) } })
  ok(a.ok === true && a.wrote === 'remote' && a.baseUpdated === true, '留本地：成功且基线推了', JSON.stringify(a))
  let base = await readBase(w.stateRoot)
  ok(base.files.get('u8-local.md') === sha('v-local\n'), '留本地之后基线 = 本地那份的 sha', String(base.files.get('u8-local.md')))
  ok(base.files.get('u8-remote.md') === sha('base\n'), '别的条目的基线没被顺手改掉（同一张表不是重建）')

  const b = await w.resolve({
    id: 'u8-remote', choice: 'remote',
    deps: { writeMemory: fakeWriteMemory({ memoryDir: w.memoryDir, calls: writes }) },
  })
  ok(b.ok === true && b.wrote === 'local' && b.baseUpdated === true, '留远端：成功且基线推了', JSON.stringify(b))
  base = await readBase(w.stateRoot)
  ok(base.files.get('u8-remote.md') === sha('v-remote\n'), '留远端之后基线 = 远端那份的 sha', String(base.files.get('u8-remote.md')))
  ok(readFileSync(join(w.memoryDir, 'u8-remote.md'), 'utf8') === 'v-remote\n', '本地文件真的是远端那份内容')

  const c = await w.resolve({ id: 'u8-manual', choice: 'manual' })
  ok(c.ok === true && c.wrote === 'none' && c.baseUpdated === false, '手工合并：成功但什么都没写', JSON.stringify(c))
  base = await readBase(w.stateRoot)
  ok(base.files.get('u8-manual.md') === sha('base\n'), '手工合并之后那条的基线停在原值（不推）')

  const s1 = await readConflict('u8-local', { stateRoot: w.stateRoot })
  const s2 = await readConflict('u8-remote', { stateRoot: w.stateRoot })
  const s3 = await readConflict('u8-manual', { stateRoot: w.stateRoot })
  ok(s1.ok && s1.record.status === 'resolved' && s1.record.decision === 'local', '留本地的记录：resolved + decision:local')
  ok(s2.ok && s2.record.status === 'resolved' && s2.record.decision === 'remote', '留远端的记录：resolved + decision:remote')
  ok(s3.ok && s3.record.status === 'resolved' && s3.record.decision === 'manual', '手工合并的记录：resolved + decision:manual')
}

// ── U9：反向对照 —— 不推基线，冲突复活 ───────────────────────────
group('U9 反向对照：基线没推进 → 下一次检查仍是 both-changed（冲突复活）')
{
  const record = makeRecord({
    id: 'u9-1',
    file: 'u9.md',
    incoming: 'remote-v2\n',
    onDisk: 'local-v2\n',
    expectedVersion: sha('local-v2\n'),
    actualVersion: sha('remote-v2\n'),
  })

  // ── A：写本地成功，但基线写失败（故意的）──
  const wA = await makeWorld({ records: [record], local: { 'u9.md': 'local-v2\n' }, base: { 'u9.md': sha('base\n') } })
  const baseBefore = readFileSync(basePathOf(wA.stateRoot), 'utf8')
  const outA = await wA.resolve({
    id: 'u9-1',
    choice: 'remote',
    deps: {
      writeMemory: fakeWriteMemory({ memoryDir: wA.memoryDir }),
      writeBase: async () => { throw new Error('U9：故意让基线写失败') },
    },
  })
  ok(outA.ok === true, '本地写成功，整体仍 ok', String(outA.code ?? ''))
  ok(outA.baseUpdated === false, 'baseUpdated=false（基线没推）')
  ok(typeof outA.baseError === 'string' && outA.baseError.includes('基线'), '返回里带了 baseError', String(outA.baseError))
  ok(readFileSync(basePathOf(wA.stateRoot), 'utf8') === baseBefore, 'base.json 逐字节未变（基线停在旧的第三份）')
  ok(readFileSync(join(wA.memoryDir, 'u9.md'), 'utf8') === 'remote-v2\n', '本地确实写成了远端那份')
  const recA = await readConflict('u9-1', { stateRoot: wA.stateRoot })
  ok(recA.ok && recA.record.status === 'resolved', '记录已裁决（写成功这件事是真的）')

  const localA = new Map([['u9.md', sha(readFileSync(join(wA.memoryDir, 'u9.md')))]])
  const remoteA = new Map([['u9.md', sha('remote-v2\n')]])
  const baseA = (await readBase(wA.stateRoot)).files
  const nextA = classifySync({ local: localA, remote: remoteA, base: baseA })
  ok(nextA.entries[0].class === 'both-changed', '下一次检查判成 both-changed（冲突复活）', nextA.entries[0].class)
  ok(nextA.counts['both-changed'] === 1, '正好一条 both-changed', String(nextA.counts['both-changed']))
  ok(nextA.entries[0].class !== 'same', '**不是** same —— 这就是「不推基线就没修好」的证据')

  // ── B：对照组，基线推进成功 ──
  const wB = await makeWorld({ records: [record], local: { 'u9.md': 'local-v2\n' }, base: { 'u9.md': sha('base\n') } })
  const outB = await wB.resolve({
    id: 'u9-1',
    choice: 'remote',
    deps: { writeMemory: fakeWriteMemory({ memoryDir: wB.memoryDir }) },
  })
  ok(outB.ok === true && outB.baseUpdated === true, '对照：基线推进成功', JSON.stringify(outB))
  const baseBSha = (await readBase(wB.stateRoot)).files.get('u9.md')
  ok(baseBSha === sha('remote-v2\n'), '对照：基线 = 写成功那一版', String(baseBSha))

  const localB = new Map([['u9.md', sha(readFileSync(join(wB.memoryDir, 'u9.md')))]])
  const sameB = classifySync({ local: localB, remote: new Map([['u9.md', sha('remote-v2\n')]]), base: (await readBase(wB.stateRoot)).files })
  ok(sameB.entries[0].class === 'same', '对照：下一次检查判成 same', sameB.entries[0].class)
  ok(sameB.entries[0].class !== 'both-changed', '对照：**不是** both-changed')

  // 远端在裁决之后又前进了一次：应当是 remote-changed（本地没动、远端动了），仍不是冲突。
  const movedB = classifySync({ local: localB, remote: new Map([['u9.md', sha('remote-v3\n')]]), base: (await readBase(wB.stateRoot)).files })
  ok(movedB.entries[0].class === 'remote-changed', '对照：远端又前进 → remote-changed', movedB.entries[0].class)
}

// ── 前置拒绝 ─────────────────────────────────────────────────────
group('前置拒绝：方式 / 状态 / 来源 / 远端身份，四条都在动手之前')
{
  const resolvedRecord = makeRecord({
    id: 'pre-resolved', file: 'pre.md', incoming: 'r\n', onDisk: 'l\n',
    expectedVersion: sha('l\n'), actualVersion: sha('r\n'), status: 'resolved',
  })
  const manualRecord = makeRecord({
    id: 'pre-nosync', file: 'pre.md', incoming: 'r\n', onDisk: 'l\n',
    expectedVersion: sha('l\n'), actualVersion: sha('r\n'), origin: '',
  })
  const noHostRecord = makeRecord({
    id: 'pre-nohost', file: 'pre.md', incoming: 'r\n', onDisk: 'l\n',
    expectedVersion: sha('l\n'), actualVersion: sha('r\n'), host: '', remotePath: '',
  })
  const w = await makeWorld({ records: [resolvedRecord, manualRecord, noHostRecord], local: { 'pre.md': 'l\n' } })
  const localBefore = snapshot(w.memoryDir)

  const invalid = await w.resolve({ id: 'pre-resolved', choice: 'nope' })
  ok(invalid.ok === false && invalid.code === 'invalid', '未知方式 → invalid', String(invalid.code))
  ok(invalid.error === '错误：invalid — 未知的裁决方式', 'invalid 的错误文案与契约逐字一致', String(invalid.error))

  const notOpen = await w.resolve({ id: 'pre-resolved', choice: 'manual' })
  ok(notOpen.ok === false && notOpen.code === 'not_open', '已 resolved → not_open', String(notOpen.code))
  ok(String(notOpen.error).includes('已经裁决过了'), '文案说清了「已经裁决过了」', String(notOpen.error))
  const resolvedAfter = await readConflict('pre-resolved', { stateRoot: w.stateRoot })
  ok(resolvedAfter.ok && resolvedAfter.record.decision === '', '记录没被二度改写')

  const notSync = await w.resolve({ id: 'pre-nosync', choice: 'manual' })
  ok(notSync.ok === false && notSync.code === 'not_sync', 'origin 不是 sync → not_sync', String(notSync.code))
  ok(String(notSync.error).includes('冲突队列'), '文案指向冲突队列', String(notSync.error))
  const manualAfter = await readConflict('pre-nosync', { stateRoot: w.stateRoot })
  ok(manualAfter.ok && manualAfter.record.status === 'open', '非 cross-device 记录没被改成 resolved')

  const noRemote = await w.resolve({
    id: 'pre-nohost',
    choice: 'local',
    deps: { sendUpload: async () => { throw new Error('不该上行') } },
  })
  ok(noRemote.ok === false && noRemote.code === 'no_remote', '缺 host / remotePath 的留本地 → no_remote', String(noRemote.code))
  ok(sameSnapshot(localBefore, snapshot(w.memoryDir)), '四条拒绝都没有碰记忆目录')

  const missing = await w.resolve({ id: 'nope-404', choice: 'manual' })
  ok(missing.ok === false && missing.code === 'missing', '记录不存在时透传 readConflict 的 code', String(missing.code))
  ok(String(missing.error).startsWith('错误：missing — '), '透传文案也走同一形状', String(missing.error))
}

// ── 留本地：盘上那份在冲突之后被改过 ────────────────────────────
group('留本地：推上去的是「现在盘上」那一份，不是记录里的 onDisk')
{
  const record = makeRecord({
    id: 'fresh-1',
    file: 'fresh.md',
    incoming: 'remote-fresh\n',
    onDisk: 'old-local\n',
    expectedVersion: sha('old-local\n'),
    actualVersion: sha('remote-fresh\n'),
  })
  const w = await makeWorld({ records: [record], local: { 'fresh.md': 'newer-local\n' }, base: { 'fresh.md': sha('old-local\n') } })
  const uploads = []
  const out = await w.resolve({ id: 'fresh-1', choice: 'local', deps: { sendUpload: fakeUpload('ok', uploads) } })

  ok(out.ok === true && out.wrote === 'remote', '成功且写到远端', JSON.stringify(out))
  ok(uploads.length === 1, '一次上行', String(uploads.length))
  ok(uploads[0].bodies[0]?.toString('utf8') === 'newer-local\n',
    '上行正文 = 现在盘上那一份', JSON.stringify(uploads[0].bodies[0]?.toString('utf8')))
  ok(uploads[0].metas[0]?.action === 'overwrite', '动作是 overwrite', String(uploads[0].metas[0]?.action))
  ok(uploads[0].metas[0]?.name === 'fresh.md', '名字是记录里的 file')
  ok(uploads[0].metas[0]?.expect === record.actualVersion, 'expect 用的是记录里的远端 sha')
  ok(uploads[0].metas[0]?.sha === sha('newer-local\n'), '帧头里的 sha 是编码器自己算的（新内容）')
  ok(String(uploads[0].command).startsWith("sh -c '"), '命令形状是 buildUploadCommand 的 sh -c', String(uploads[0].command).slice(0, 20))
  ok(String(uploads[0].command).includes("/srv/sage/memory"), '命令里带了远端记忆目录')
  ok(String(uploads[0].command).includes('/srv/sage/.sage-mem'), '命令里带了远端状态目录（remoteStateDirOf）')
  ok(uploads[0].host === HOST, '写在哪台远端来自记录里的 host', String(uploads[0].host))
  const base = await readBase(w.stateRoot)
  ok(base.files.get('fresh.md') === sha('newer-local\n'), '基线推进到新内容的 sha', String(base.files.get('fresh.md')))
  const rec = await readConflict('fresh-1', { stateRoot: w.stateRoot })
  ok(rec.ok && rec.record.status === 'resolved' && rec.record.decision === 'local', '记录 resolved + decision:local')
}

// ── 失败码映射 ───────────────────────────────────────────────────
group('留本地的失败码：CONFLICT / FAIL / FATAL / 没回报，各自一个码，且都不动基线')
{
  const CASES = [
    ['conflict', 'conflict'],
    ['fail', 'failed'],
    ['fatal', 'fatal'],
    ['noreport', 'no_report'],
  ]
  for (const [reply, expected] of CASES) {
    const id = `map-${reply}`
    const record = makeRecord({
      id, file: `${reply}.md`, incoming: 'r\n', onDisk: 'l\n',
      expectedVersion: sha('l\n'), actualVersion: sha('r\n'),
    })
    const w = await makeWorld({ records: [record], local: { [`${reply}.md`]: 'l\n' }, base: { [`${reply}.md`]: sha('base\n') } })
    const baseBefore = readFileSync(basePathOf(w.stateRoot), 'utf8')
    const out = await w.resolve({ id, choice: 'local', deps: { sendUpload: fakeUpload(reply) } })
    ok(out.ok === false && out.code === expected, `${reply} → ${expected}`, String(out.code))
    const rec = await readConflict(id, { stateRoot: w.stateRoot })
    ok(rec.ok && rec.record.status === 'open', `${reply}：记录仍 open`, rec.ok ? rec.record.status : rec.code)
    ok(readFileSync(basePathOf(w.stateRoot), 'utf8') === baseBefore, `${reply}：基线逐字节未变`)
  }
}

group('其余失败路径：本地没了 / 没有写通道 / 传输抛错')
{
  const gone = makeRecord({
    id: 'gone-1', file: 'gone.md', incoming: 'r\n', onDisk: 'l\n',
    expectedVersion: sha('l\n'), actualVersion: sha('r\n'),
  })
  const wGone = await makeWorld({ records: [gone] })
  const outGone = await wGone.resolve({
    id: 'gone-1', choice: 'local', deps: { sendUpload: async () => { throw new Error('不该上行') } },
  })
  ok(outGone.ok === false && outGone.code === 'local_missing', '本地文件读不到 → local_missing', String(outGone.code))
  const recGone = await readConflict('gone-1', { stateRoot: wGone.stateRoot })
  ok(recGone.ok && recGone.record.status === 'open', '记录仍 open')

  const remoteRec = makeRecord({
    id: 'nowrite-1', file: 'nowrite.md', incoming: 'r\n', onDisk: 'l\n',
    expectedVersion: sha('l\n'), actualVersion: sha('r\n'),
  })
  const wNo = await makeWorld({ records: [remoteRec], local: { 'nowrite.md': 'l\n' } })
  const localBefore = snapshot(wNo.memoryDir)
  const outNo = await wNo.resolve({ id: 'nowrite-1', choice: 'remote' })
  ok(outNo.ok === false && outNo.code === 'unsupported', '没给写通道 → unsupported', String(outNo.code))
  ok(sameSnapshot(localBefore, snapshot(wNo.memoryDir)), '记忆目录未被碰')

  const boom = makeRecord({
    id: 'boom-1', file: 'boom.md', incoming: 'r\n', onDisk: 'l\n',
    expectedVersion: sha('l\n'), actualVersion: sha('r\n'),
  })
  const wBoom = await makeWorld({ records: [boom], local: { 'boom.md': 'l\n' }, base: { 'boom.md': sha('base\n') } })
  const baseBefore = readFileSync(basePathOf(wBoom.stateRoot), 'utf8')
  const outBoom = await wBoom.resolve({
    id: 'boom-1',
    choice: 'local',
    deps: { sendUpload: async () => { throw Object.assign(new Error('ssh: connection lost'), { stderr: 'ssh: connect timeout' }) } },
  })
  ok(outBoom.ok === false && outBoom.code === 'upload_failed', '传输层抛错 → upload_failed', String(outBoom.code))
  ok(String(outBoom.error).includes('一个字节都没动'), '文案说清了远端没被改')
  ok(readFileSync(basePathOf(wBoom.stateRoot), 'utf8') === baseBefore, '传输失败不动基线')
}

console.log('')
console.log(`结果：${pass} passed, ${fail} failed`)
await cleanup()
if (fail > 0) process.exit(1)
