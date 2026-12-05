#!/usr/bin/env node
/**
 * conflict-origin-test.mjs — 3.0.0 第 4 步（裁决 UI）的**地基**：冲突记录的「来源」三字段
 * （`origin` / `host` / `remotePath`，2026-12-05 建）。
 *
 * 为什么要单开一份：这三个字段是**增量契约**（additive）—— 老记录没有它们也必须照读，
 * 读出来按 `'manual'` 处理。这类改动的坏法不是崩溃，而是「有的地方是 string、有的是
 * `undefined`」：`=== 'sync'` 看不出来，`typeof` / `startsWith` 的分支就崩了。所以每一组
 * 都带一条反向对照（不传 → 空串；认识的才归一，不认识的**原样保留**）。
 *
 * 七组：
 *   1. 三个字段写得进记录、也进 `summarizeConflict` 的摘要；
 *   2. 不传 → 三个字段都是 `''`（不是 `undefined`）；
 *   3. `origin` 传 `'weird-thing'` → 原样保留（不归一、不丢弃），且落盘往返仍是原值；
 *   4. `sameConflict` 不受 `origin` 影响（同一件事由不同来源发现，仍是同一条记录）；
 *   5. 老记录（手写、没有这三个键）照读：`readConflict` / `listConflicts` 都给空串；
 *   6. **端到端**：`runSyncPull` 造的 `both-changed` 冲突 → `origin === 'sync'` 且带
 *      `host` / `remotePath`；
 *   7. 长度上限：`host` 600 字符 → 截断到 512 字节且 `truncated === true`。
 *
 * 三个前提（与 `conflicts-test.mjs` 同）：
 *   1. 只碰 `mkdtemp` 出来的临时目录，不碰任何真实记忆 / 状态目录；
 *   2. 夹具一律合成 —— 本仓库是公开仓库，不许出现真实记忆内容或本机绝对路径；
 *   3. `stateRoot` 一律显式传，不依赖 `SAGE_MEM_STATE_DIR` 的降级路径。
 *
 * 用法: node test/conflict-origin-test.mjs
 */
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  CONFLICT_FIELD_LIMITS,
  CONFLICTS_DIR_NAME,
  buildConflict,
  listConflicts,
  readConflict,
  sameConflict,
  summarizeConflict,
  writeConflict,
} from '../lib/memory/conflicts.js'
import { revisionOfBytes } from '../lib/memory/write-protocol.js'
import { writeFileAtomic, writeFileExclusive } from '../lib/memory/util.js'
import { writeBase } from '../lib/sync/base.js'
import { fetchRemoteContents } from '../lib/sync/content.js'
import { runSyncPull } from '../lib/sync/pull.js'

let pass = 0
let fail = 0
const ok = (cond, name, extra = '') => {
  if (cond) {
    pass++
    console.log(`  PASS ${name}`)
  } else {
    fail++
    console.log(`  FAIL ${name}${extra ? `\n       ${extra}` : ''}`)
  }
}
const group = (t) => console.log(`== ${t} ==`)

// ── 沙箱：每组建自己的目录，收尾一次性删掉 ──────────────────────
const roots = []
async function sandbox() {
  const dir = await mkdtemp(join(tmpdir(), 'sage-conflict-origin-'))
  roots.push(dir)
  const memoryDir = join(dir, 'memory')
  const stateRoot = join(dir, 'state')
  await mkdir(memoryDir, { recursive: true })
  await mkdir(stateRoot, { recursive: true })
  return { dir, memoryDir, stateRoot }
}

const dirOf = (root) => join(root, CONFLICTS_DIR_NAME)
const pathOf = (root, id) => join(dirOf(root), `${id}.json`)
const sha = (body) => createHash('sha256').update(Buffer.from(body, 'utf8')).digest('hex')

/** 合成冲突输入（全部字段都是合成文本）。 */
const base = (extra = {}) => ({
  kind: 'stale_version',
  file: 'project_alpha.md',
  expectedVersion: 'sha256:111111111111',
  actualVersion: 'sha256:222222222222',
  incoming: '# 合成正文（我的版本）',
  onDisk: '# 合成正文（磁盘上的版本）',
  note: '合成说明：两个写入者碰到同一份记忆',
  tool: 'write_memory',
  at: '2026-12-05T08:00:00.000Z',
  ...extra,
})

// ────────────────────────── 1. 三个字段：写进记录、也进摘要 ──────────────────────────

group('1. buildConflict：来源三字段进记录，summarize 也带出来')
{
  const { stateRoot } = await sandbox()
  const rec = buildConflict(base({ origin: 'sync', host: 'node-a', remotePath: '/srv/sage/memory' }))

  ok(rec.origin === 'sync', '记录里 origin 是 sync', String(rec.origin))
  ok(rec.host === 'node-a', '记录里 host 是传进去的那台远端', String(rec.host))
  ok(rec.remotePath === '/srv/sage/memory', '记录里 remotePath 是传进去的目录', String(rec.remotePath))

  // 尾部追加：老读法（不认识这三个键）忽略它们，新读法照读 —— 顺序断言住「没有插在中间」。
  const keys = Object.keys(rec)
  const tail = keys.slice(-3)
  ok(JSON.stringify(tail) === JSON.stringify(['origin', 'host', 'remotePath']),
    '三个新字段在记录尾部（与 2.0.0 追加 otherFile / decision 同一个姿势）', keys.join(','))

  const sum = summarizeConflict(rec)
  ok(sum.origin === 'sync' && sum.host === 'node-a' && sum.remotePath === '/srv/sage/memory',
    'summarizeConflict 把三个字段带出来了（面板列表要用它）', JSON.stringify(sum))
  ok(!('incoming' in sum) && !('onDisk' in sum), '摘要里仍然没有两份正文（这条纪律没被新字段带歪）')

  // 落盘往返：写进去的是原值，读出来也是原值（不是「只在内存里对」）。
  const written = await writeConflict(rec, { stateRoot })
  ok(written.ok === true, '记录写得进沙箱目录', JSON.stringify(written))
  const back = await readConflict(rec.id, { stateRoot })
  ok(back.ok === true && back.record.origin === 'sync' && back.record.host === 'node-a' &&
    back.record.remotePath === '/srv/sage/memory',
    '整份 JSON 反序列化没把这三个字段丢掉（readConflict 不是挑字段返回）',
    back.ok ? JSON.stringify({ origin: back.record.origin, host: back.record.host }) : JSON.stringify(back))
}

// ────────────────────────── 2. 不传 → 空串，不是 undefined ──────────────────────────

group('2. 不传来源 → 三个字段都是空串（不是 undefined）')
{
  const rec = buildConflict(base())
  ok(rec.origin === '' && rec.host === '' && rec.remotePath === '',
    '三个字段都缺省成空串（缺省即「按 manual 处理」）',
    JSON.stringify({ origin: rec.origin, host: rec.host, remotePath: rec.remotePath }))
  ok(typeof rec.origin === 'string' && typeof rec.host === 'string' && typeof rec.remotePath === 'string',
    '类型是 string（面板不会拿到 undefined 去调 startsWith）')

  const sum = summarizeConflict(base())
  ok(sum.origin === '' && sum.host === '' && sum.remotePath === '',
    '摘要里也是空串（空记录的摘要同样补空串）', JSON.stringify(sum))
  // 非字符串按「缺」处理 —— 与 clampText 对其它字段的态度一致。
  const odd = buildConflict(base({ origin: { nope: 1 }, host: 42, remotePath: null }))
  ok(odd.origin === '' && odd.host === '' && odd.remotePath === '',
    '非字符串按「缺」处理（不去猜一个对象 / 数字的内容）', JSON.stringify({ o: odd.origin, h: odd.host }))
}

// ────────────────────────── 3. 不认识的 origin 原样保留 ──────────────────────────

group("3. origin 传 'weird-thing' → 原样保留（不归一、不丢弃）")
{
  const { stateRoot } = await sandbox()
  const rec = buildConflict(base({ origin: 'weird-thing' }))
  ok(rec.origin === 'weird-thing', '不认识的来源原样保留（与 kind 同一套哲学：不把未知伪装成已知）', String(rec.origin))
  ok(summarizeConflict(rec).origin === 'weird-thing', '摘要里也原样保留（不在这里偷偷归一成 manual）')

  const written = await writeConflict(rec, { stateRoot })
  ok(written.ok === true, '这种记录照样落得进盘', JSON.stringify(written))
  const back = await readConflict(rec.id, { stateRoot })
  ok(back.ok === true && back.record.origin === 'weird-thing',
    '落盘往返之后仍是原值（存储层没做归一）', back.ok ? String(back.record.origin) : JSON.stringify(back))
  ok(back.ok === true && back.record.origin !== 'manual',
    '【关键】不认识的来源**没有**被改写成 manual —— 那是把「未知」伪装成「已知」')
}

// ────────────────────────── 4. sameConflict 不受 origin 影响 ──────────────────────────

group('4. sameConflict 不受 origin 影响（同一起冲突由不同来源发现，仍是同一条）')
{
  const shared = base({ file: 'project_beta.md', incoming: '同一份我的版本', onDisk: '同一份盘上版本' })
  const fromSync = buildConflict({ ...shared, origin: 'sync', host: 'node-a', remotePath: '/srv/x' })
  const fromNowhere = buildConflict({ ...shared })

  ok(sameConflict(fromSync, fromNowhere) === true,
    '★ origin 不同（sync vs 空）→ 仍然是同一件事（否则同一起冲突会有两个身份）')
  ok(fromSync.id === fromNowhere.id,
    '连 id 都一样（origin / host / remotePath 不进 digestParts，与 otherFile 的「只在非空时进」同理）',
    `${fromSync.id} vs ${fromNowhere.id}`)

  // 反向对照：判据不是「永远 true」—— 换一个正文就该是另一件事。
  const other = buildConflict({ ...shared, incoming: '换了一份我的版本', origin: 'sync' })
  ok(sameConflict(fromSync, other) === false, '【反向对照】正文不同 → 不是同一件事（判据没有退化成恒真）')
  // 来源写在记录里，但**不进**比较列表：autodream 与同步撞上同一份时也能合并成一条。
  const fromDream = buildConflict({ ...shared, origin: 'autodream' })
  ok(sameConflict(fromSync, fromDream) === true && sameConflict(fromDream, fromNowhere) === true,
    'sync / autodream / 空 三者互判都是同一件事（去重判据没有跟着来源分裂）')
}

// ────────────────────────── 5. 老记录兼容 ──────────────────────────

group('5. 老记录（没有这三个键）照读，不给 undefined')
{
  const { stateRoot } = await sandbox()
  // 手写一份 2.x 形状的记录（**没有** origin / host / remotePath），直接落盘。
  const legacy = {
    v: 1,
    id: 'legacy-origin',
    kind: 'stale_version',
    status: 'open',
    file: 'project_legacy.md',
    expectedVersion: 'v1',
    actualVersion: 'v2',
    at: '2026-10-20T10:00:00.000Z',
    incoming: '想写进去的新内容',
    onDisk: '盘上的旧内容',
    note: '被版本守卫拒绝',
    tool: 'write_memory',
    truncated: false,
  }
  await mkdir(dirOf(stateRoot), { recursive: true })
  await writeFile(pathOf(stateRoot, 'legacy-origin'), `${JSON.stringify(legacy)}\n`, 'utf8')

  const read = await readConflict('legacy-origin', { stateRoot })
  ok(read.ok === true, '老记录读得出来（不抛错、不当坏文件）', JSON.stringify(read))
  ok(read.ok === true && read.record.origin === '' && read.record.host === '' && read.record.remotePath === '',
    'readConflict：三个字段补成空串（不是 undefined）',
    read.ok ? JSON.stringify({ o: read.record.origin, h: read.record.host }) : '')
  ok(read.ok === true && read.record.kind === 'stale_version' && read.record.incoming === '想写进去的新内容',
    '老记录原有的字段一个都没少（补字段没有冲掉正文）')

  const listed = await listConflicts({ stateRoot })
  const item = listed.ok ? listed.items.find((i) => i.id === 'legacy-origin') : null
  ok(item !== undefined && item !== null, 'listConflicts 里能看到老记录（没进 broken）',
    listed.ok ? JSON.stringify(listed.broken) : JSON.stringify(listed))
  ok(item?.origin === '' && item?.host === '' && item?.remotePath === '',
    'listConflicts 的 item 上就有 origin（空串），面板不用自己兜底 undefined',
    item ? JSON.stringify({ o: item.origin, h: item.host }) : '')
}

// ────────────────────────── 6. 端到端：runSyncPull 造的冲突带 origin: 'sync' ──────────────────────────

/** 假远端清单：`files` 是「名字 → 内容」。 */
function fakeManifest(files) {
  const lines = Object.entries(files).map(([name, body]) => `${sha(body)}  ./${name}`)
  return async () => ({ stdout: `${lines.join('\n')}\n`, stderr: '' })
}

/** 假 ssh 执行器：解析 `for f in …; do` 里的文件名，按 `sources` 输出「长度行 + 原始字节」。 */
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
    return encoding === 'buffer' ? { stdout: out, stderr: Buffer.alloc(0) } : { stdout: out.toString('utf8'), stderr: '' }
  }
  return { run, calls }
}

/** 与网关 `writeFile` 同一套语义的小实现：`create` 排他、`expectedRevision` 守卫。 */
function makeGateway(memoryDir) {
  const calls = []
  const writeMemory = async (name, content, opts = {}) => {
    calls.push({ name, content, opts })
    const full = join(memoryDir, name)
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

group("6. 端到端：runSyncPull 的 both-changed 冲突 → origin === 'sync'")
{
  const { memoryDir, stateRoot } = await sandbox()
  const HOST = 'node-a'
  const REMOTE_PATH = '/srv/sage/memory'
  const localBody = '本地这一版（两侧都动过）\n'
  const baseBody = '基线那一版（上次同步时的）\n'
  const remoteBody = '远端这一版（两侧都动过）\n'

  await writeFile(join(memoryDir, 'project_alpha.md'), localBody, 'utf8')
  await writeBase(stateRoot, {
    files: new Map([['project_alpha.md', sha(baseBody)]]),
    host: HOST,
    remotePath: REMOTE_PATH,
    at: '2026-12-05T07:00:00.000Z',
  })
  const gateway = makeGateway(memoryDir)
  const cat = fakeCat({ 'project_alpha.md': remoteBody })

  const out = await runSyncPull({
    memoryDir,
    stateRoot,
    host: HOST,
    remotePath: REMOTE_PATH,
    apply: true,
    now: Date.parse('2026-12-05T08:00:00.000Z'),
    deps: {
      fetchRemoteManifest: fakeManifest({ 'project_alpha.md': remoteBody }),
      fetchContents: fetchRemoteContents,
      contentRun: cat.run,
      writeMemory: gateway.writeMemory,
    },
  })

  ok(out.results?.[0]?.status === 'conflict', '这次拉取造出了一条冲突', JSON.stringify(out.results))
  ok(gateway.calls.length === 0, '冲突路径上一个写入都没发生（主库没被覆盖）')

  const listed = await listConflicts({ stateRoot })
  ok(listed.ok === true && listed.items.length === 1, '冲突队列里正好一条', listed.ok ? String(listed.items.length) : JSON.stringify(listed))
  const rec = listed.items[0]
  ok(rec?.kind === 'external_change', 'kind 是 external_change（与本地 autodream 撞上的那类同名）', String(rec?.kind))
  ok(rec?.origin === 'sync', "★ 从 listConflicts 拿到的 item 上 origin === 'sync'（面板能认出这是同步来的）", String(rec?.origin))
  ok(rec?.host === HOST, 'host 与传入的那台远端逐字一致', String(rec?.host))
  ok(rec?.remotePath === REMOTE_PATH, 'remotePath 与传入的目录逐字一致', String(rec?.remotePath))

  // 读一条也一样（面板点开详情走的是 readConflict）。
  const one = await readConflict(rec.id, { stateRoot })
  ok(one.ok === true && one.record.origin === 'sync' && one.record.host === HOST && one.record.remotePath === REMOTE_PATH,
    'readConflict 的 record 上也是这三个值', one.ok ? JSON.stringify({ o: one.record.origin, h: one.record.host }) : JSON.stringify(one))
}

// ────────────────────────── 7. 长度上限 ──────────────────────────

group('7. 长度上限：host 600 字符 → 截断且 truncated === true')
{
  const longHost = 'h'.repeat(600)
  const rec = buildConflict(base({ origin: 'sync', host: longHost, remotePath: '/r' }))
  ok(CONFLICT_FIELD_LIMITS.host === 512, `host 的单字段上限是 512 字节（实际 ${CONFLICT_FIELD_LIMITS.host}）`)
  ok(Buffer.byteLength(rec.host, 'utf8') <= 512, `截断后 ≤ 512 字节（实际 ${Buffer.byteLength(rec.host, 'utf8')}）`)
  ok(rec.host === 'h'.repeat(512), '截断的是尾部，前 512 字节原样保留')
  ok(rec.truncated === true, '★ truncated 置 true（新字段的 cut 也算进了判定）')
  ok(rec.remotePath === '/r', '没超限的字段照常写入（截断不是一刀切）')

  // 反向对照：不上限时 truncated 必须仍是 false —— 否则上面那条可能是「永远 true」。
  const short = buildConflict(base({ origin: 'sync', host: 'h', remotePath: '/r' }))
  ok(short.truncated === false, '【反向对照】不超限时 truncated 是 false，host 原样', String(short.truncated))

  // origin 只可能是那三个词，所以给它 16 字节的紧上限：超了同样留证据。
  const longOrigin = buildConflict(base({ origin: 'x'.repeat(20) }))
  ok(CONFLICT_FIELD_LIMITS.origin === 16, `origin 的上限是 16 字节（实际 ${CONFLICT_FIELD_LIMITS.origin}）`)
  ok(Buffer.byteLength(longOrigin.origin, 'utf8') <= 16 && longOrigin.truncated === true,
    'origin 超限同样截断并置 truncated', `${Buffer.byteLength(longOrigin.origin, 'utf8')} / ${longOrigin.truncated}`)
  // 多字节：按码点截，不许切出半个汉字（U+FFFD 会进面板与注入）。
  const cjk = buildConflict(base({ host: '远端'.repeat(200) }))
  ok(Buffer.byteLength(cjk.host, 'utf8') <= 512 && !cjk.host.includes('\uFFFD'),
    '中文路径按码点截（不会切出半个字 / 出现 U+FFFD）', `${Buffer.byteLength(cjk.host, 'utf8')} 字节`)
}

// ────────────────────────── 收尾 ──────────────────────────

for (const dir of roots) await rm(dir, { recursive: true, force: true })
console.log(`\n结果：${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
