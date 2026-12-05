#!/usr/bin/env node
/**
 * sync-push-test.mjs — 3.0.0 跨设备**推送**的 wiring（门 → 看清 → 计划 → 预演 → 上行 → 基线）。
 *
 * 分工说明（重要，别把这里的断言当成线格式的证据）：
 *   - **线格式**（编码后的字节、远端脚本原文）由 `sync-upload-test.mjs` 逐条断言；
 *   - **门的判据**由 `sync-gate-test.mjs` 穷尽；
 *   - 这里管的是**顺序与后果**：门不过时有没有真的一个字节都不发、推成功之后基线推没推、
 *     失败时基线有没有被误推、冲突时远端有没有被碰。
 *
 * 假远端只模拟设计稿 §3.1 的四条提交判据（排他创建 / revision 复核 / 先备份 / 冲突留两份），
 * 它存在的意义是让「远端」有真实文件可以验字节，不是第二套实现。
 *
 * 用法: node test/sync-push-test.mjs
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readConflict, listConflicts } from '../lib/memory/conflicts.js'
import { pushBasePathOf, readBase, readPushBaseline, writeBase } from '../lib/sync/base.js'
import { INSTANCE_VERSION } from '../lib/sync/gate.js'
import { PUSH_ACTIONS, PUSH_ACTION_OF, SYNC_CLASSES, planPush, pushSummary } from '../lib/sync/policy.js'
import { runSyncPush } from '../lib/sync/push.js'

let pass = 0
let fail = 0
function ok(cond, name, extra) {
  if (cond) { pass++; console.log('  PASS ' + name) }
  else { fail++; console.log('  FAIL ' + name + (extra ? ' — ' + extra : '')) }
}
function group(t) { console.log('== ' + t + ' ==') }
function rejects(fn) {
  return fn().then(() => null, (err) => err)
}
const sha = (buf) => createHash('sha256').update(Buffer.isBuffer(buf) ? buf : Buffer.from(buf, 'utf8')).digest('hex')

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
 * 造一个世界：本地记忆目录 + 本地状态根 + 一个「远端」。
 *
 * ⚠️ `remotePath` 故意用 POSIX 绝对路径（`/srv/sage/memory`）：真机上的远端是 Linux，
 * 而 `assertRemotePath` 只认 `/` 与 `~` 开头。Windows 上的临时目录不能当远端路径用 ——
 * 脚本原文里的路径本来就不会被执行（假远端直接写本地目录），所以这样最贴近真实形态。
 */
async function makeWorld({ remote = {}, local = {}, base = null, instance, confirmed } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'sage-push-'))
  roots.push(root)
  const memoryDir = join(root, 'memory')
  const stateRoot = join(root, 'state')
  const remoteDir = join(root, 'remote')
  const remoteState = join(root, 'remote-state')
  for (const d of [memoryDir, stateRoot, remoteDir, remoteState]) await mkdir(d, { recursive: true })

  for (const [name, body] of Object.entries(local)) await writeFile(join(memoryDir, name), body, 'utf8')
  for (const [name, body] of Object.entries(remote)) await writeFile(join(remoteDir, name), body, 'utf8')

  if (base) {
    await writeBase(stateRoot, { files: new Map(Object.entries(base)), host: 'greycloud', remotePath: '/srv/sage/memory' })
  }

  const instanceText = instance === undefined
    ? JSON.stringify({ instanceVersion: INSTANCE_VERSION, deviceId: '8f3a2c1e', deviceLabel: 'greycloud', createdAt: 'T' })
    : instance

  if (confirmed) {
    await mkdir(join(stateRoot, 'sync'), { recursive: true })
    writeFileSync(pushBasePathOf(stateRoot), JSON.stringify({
      version: 1,
      remotes: [{ host: 'greycloud', remotePath: '/srv/sage/memory', deviceId: confirmed, confirmedAt: 'T' }],
    }, null, 2) + '\n')
  }

  const world = {
    root, memoryDir, stateRoot, remoteDir, remoteState,
    hasStateDir: instanceText !== null,
    instanceText,
    uploads: [],
    backups: [],
    calls: { probe: 0, manifest: 0, upload: 0, fetch: 0 },
  }

  // 假 ssh（只服务清单）：把远端目录现状算成 sha256sum 的样子。
  world.remoteRun = async () => {
    world.calls.manifest += 1
    const lines = readdirSync(remoteDir).filter((n) => n.endsWith('.md')).sort()
      .map((n) => `${sha(readFileSync(join(remoteDir, n)))}  ./${n}`)
    return { stdout: lines.length ? `${lines.join('\n')}\n` : '', stderr: '' }
  }

  world.readRemoteInstance = async () => {
    world.calls.probe += 1
    return {
      hasStateDir: world.hasStateDir,
      instanceText: world.instanceText,
      status: world.hasStateDir ? (world.instanceText === null ? 'no_instance' : 'ok') : 'no_state',
      stateDir: '/srv/sage/.sage-mem',
    }
  }

  // 假取正文：直接从「远端」目录读（真实现走 ssh，边界一样）。
  world.fetchContents = async ({ names = [] } = {}) => {
    world.calls.fetch += 1
    const out = new Map()
    for (const name of names) {
      const p = join(remoteDir, name)
      if (!existsSync(p)) {
        out.set(name, { ok: false, code: 'io_error', error: '远端没有这个文件' })
        continue
      }
      const buf = readFileSync(p)
      out.set(name, { ok: true, text: buf.toString('utf8'), sha256: sha(buf), bytes: buf.length })
    }
    return out
  }

  // 假上行：解 STAGE/头/正文/COMMIT，按设计稿 §3.1 的四条判据提交。
  world.sendUpload = async ({ input, command } = {}) => {
    world.calls.upload += 1
    world.lastCommand = String(command ?? '')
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
    if (!head.startsWith('STAGE ')) return { stdout: 'FATAL bad_header\n', stderr: '' }
    const n = Number(head.slice('STAGE '.length))
    // 帧是**交替**的：头① 正文① 头② 正文② …（远端脚本读一条头就立刻读正文写临时文件，
    // 这样 sh 里不需要保存 n 条头的数组 —— 见 `upload.js` 文件头）。
    const metas = []
    const bodies = []
    for (let i = 0; i < n; i += 1) {
      const f = readLine().split('\t')
      const meta = { len: Number(f[0]), action: f[1], name: f[2], sha: f[3], expect: f[4] }
      metas.push(meta)
      bodies.push(buf.slice(pos, pos + meta.len))
      pos += meta.len
    }
    if (readLine() !== 'COMMIT') return { stdout: 'FATAL no_commit\n', stderr: '' }

    const lines = []
    let failed = false
    metas.forEach((m, i) => {
      const body = bodies[i]
      if (sha(body) !== m.sha) { lines.push(`FATAL sha_mismatch:${m.name}`); failed = true; return }
      const target = join(remoteDir, m.name)
      if (m.action === 'upload') {
        if (existsSync(target)) { lines.push(`CONFLICT ${m.name}`); failed = true; return }
        writeFileSync(target, body)
        world.uploads.push({ name: m.name, body })
        lines.push(`OK upload ${m.name}`)
        return
      }
      if (!existsSync(target)) { lines.push(`STALE ${m.name}`); failed = true; return }
      if (sha(readFileSync(target)) !== m.expect) { lines.push(`STALE ${m.name}`); failed = true; return }
      world.backups.push({ name: m.name, body: readFileSync(target) })
      writeFileSync(target, body)
      world.uploads.push({ name: m.name, body })
      lines.push(`OK overwrite ${m.name}`)
    })
    if (failed) return { stdout: `${lines.filter((l) => !l.startsWith('FATAL')).join('\n')}\n`, stderr: '' }
    return { stdout: `${lines.join('\n')}\nDONE 20261205-170000\n`, stderr: '' }
  }

  world.push = (over = {}) => runSyncPush({
    memoryDir,
    stateRoot,
    host: 'greycloud',
    remotePath: '/srv/sage/memory',
    now: Date.parse('2026-12-05T17:00:00.000Z'),
    ...over,
    deps: {
      readRemoteInstance: world.readRemoteInstance,
      remoteRun: world.remoteRun,
      sendUpload: world.sendUpload,
      fetchContents: world.fetchContents,
      ...(over.deps ?? {}),
    },
  })

  return world
}

/** 一套标准夹具：四种类别各一个 + 一个一致项。 */
const FIXTURE = {
  remote: {
    'local-changed.md': 'v1\n',
    'both-changed.md': 'remote-both\n',
    'same.md': 'same\n',
    'remote-new.md': 'rn\n',
  },
  local: {
    'local-changed.md': 'v1-local\n',
    'both-changed.md': 'local-both\n',
    'same.md': 'same\n',
    'local-new.md': 'ln\n',
  },
  base: () => ({
    'local-changed.md': sha('v1\n'),
    'both-changed.md': sha('base\n'),
    'same.md': sha('same\n'),
  }),
}

// ── 0. 动作表 ─────────────────────────────────────────────────────
group('0. PUSH_ACTION_OF：十二个类别一个不漏，且与设计稿那张表逐格相等')
{
  // 这张表是**契约**：`classifyOne` 改了而这里没改，就会把一个本该留给人裁决的文件自动推出去。
  // 所以它逐格硬写，不许从实现里反推。
  const EXPECTED = {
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
  }
  ok(Object.keys(EXPECTED).length === SYNC_CLASSES.length, '期望表覆盖十二类', String(Object.keys(EXPECTED).length))
  ok(Object.keys(PUSH_ACTION_OF).length === SYNC_CLASSES.length, '实现表也是十二项', String(Object.keys(PUSH_ACTION_OF).length))
  for (const c of SYNC_CLASSES) {
    ok(PUSH_ACTION_OF[c] === EXPECTED[c], `${c} → ${EXPECTED[c]}`, String(PUSH_ACTION_OF[c]))
  }
  ok(PUSH_ACTIONS.length === 4 && PUSH_ACTIONS.includes('upload') && !PUSH_ACTIONS.includes('import'),
    '推送的四种去向与拉取不共用名字（import 只属于拉取）')

  // 只在这两类上动手，是这一版全部的风险面。
  const active = SYNC_CLASSES.filter((c) => PUSH_ACTION_OF[c] !== 'skip' && PUSH_ACTION_OF[c] !== 'conflict')
  ok(active.join(',') === 'local-new,local-changed', '真正会写远端的只有两类', active.join(','))
  const risky = SYNC_CLASSES.filter((c) => PUSH_ACTION_OF[c] === 'conflict')
  ok(risky.join(',') === 'both-changed,both-new-diverged', '留两份的只有两类', risky.join(','))

  const plan = planPush({ entries: [
    { name: 'a.md', class: 'local-new', local: 'L' },
    { name: 'b.md', class: 'remote-new', remote: 'R' },
  ] })
  ok(plan.length === 2 && plan[0].action === 'upload' && plan[1].action === 'skip', 'planPush 带上原文的 sha')
  ok(plan[0].local === 'L' && plan[1].remote === 'R', 'planPush 不丢字段（冲突记录要用）')
  const sum = pushSummary(plan)
  ok(sum.upload === 1 && sum.skip === 1 && sum.total === 2, 'pushSummary 计数', JSON.stringify(sum))
}

// ── 1. 预演（T9）──────────────────────────────────────────────────
group('1. 预演：远端一个字节都没收，本地一个字节都没改')
{
  const w = await makeWorld({ ...FIXTURE, base: FIXTURE.base() })
  const before = { remote: snapshot(w.remoteDir), local: snapshot(w.memoryDir) }
  const out = await w.push({ apply: false, confirm: true })

  ok(out.ok === true, '预演本身是成功')
  ok(out.applied === false, 'applied=false')
  ok(out.summary.upload === 1, 'upload 一条（local-new）', JSON.stringify(out.summary))
  ok(out.summary.overwrite === 1, 'overwrite 一条（local-changed）')
  ok(out.summary.conflict === 1, 'conflict 一条（both-changed）')
  ok(out.summary.skip === 2, 'skip 两条（same / remote-new）')
  ok(out.bytes === Buffer.byteLength('ln\n') + Buffer.byteLength('v1-local\n'), '总字节只算要传的那两条', String(out.bytes))
  ok(w.calls.upload === 0, '一次上行都没发')
  ok(w.calls.fetch === 0, '连冲突正文都没去取（预演不占带宽）')
  ok(sameSnapshot(before.remote, snapshot(w.remoteDir)), '远端目录逐字节未变')
  ok(sameSnapshot(before.local, snapshot(w.memoryDir)), '本地记忆目录逐字节未变')
  ok(!existsSync(pushBasePathOf(w.stateRoot)), '没有写下任何「确认痕迹」')
  ok(!existsSync(join(w.stateRoot, 'instance.json')), '预演不创建本机身份文件（它是一次写）')
  ok(out.report.includes('预演'), '报告写着预演')
  ok(out.report.includes('远端一个字节都没收'), '报告说清了「远端没收到东西」')
}

// ── 2. 首次推送没有 confirm（T6）──────────────────────────────────
group('2. 首次推送：没有 confirm 就拒绝，且什么都没发生')
{
  const w = await makeWorld({ ...FIXTURE, base: FIXTURE.base() })
  const before = snapshot(w.remoteDir)
  const out = await w.push({ apply: true })

  ok(out.ok === false, '拒绝')
  ok(out.code === 'need_confirm', 'code 是 need_confirm', String(out.code))
  ok(out.reason === 'first_push', 'reason 是 first_push')
  ok(String(out.error).includes('第一次'), '错误文案说了「第一次」', String(out.error).slice(0, 80))
  ok(w.calls.upload === 0, '没有上行')
  ok(sameSnapshot(before, snapshot(w.remoteDir)), '远端逐字节未变')
  ok(!existsSync(pushBasePathOf(w.stateRoot)), '没有记下确认（拒绝不等于确认）')
  ok(out.report.includes('手工确认'), '报告里点了「要手工确认」')
  ok(out.report.includes('8f3a2c1e'), '报告里给出远端 deviceId（人才能核对）')
}

// ── 3. 真推：upload / overwrite / conflict / 基线（T3 T4 T5）──────
group('3. 带 confirm 真推：三条动作各走各的路')
{
  const w = await makeWorld({ ...FIXTURE, base: FIXTURE.base() })
  const out = await w.push({ apply: true, confirm: true })

  ok(out.ok === true, '整体成功', String(out.code ?? '') + ' | ' + String(out.error ?? '').slice(0, 300))
  ok(out.applied === true, 'applied=true')
  ok(w.calls.upload === 1, '只发了一次上行（一次 ssh 写完全部正文）')
  ok(w.calls.manifest === 1, '清单也只读了一次')
  ok(String(w.lastCommand).startsWith("sh -c '"),
    '【回归】上行命令是 `sh -c <脚本>`，不是 `sh -s`（后者 stdin 归脚本解析器）',
    String(w.lastCommand).slice(0, 12))
  ok(String(w.lastCommand).includes('no_mem_dir'), '送上远端的是**脚本原文**，不是空壳')

  // T3：排他新建
  const ln = readFileSync(join(w.remoteDir, 'local-new.md'))
  ok(ln.toString('utf8') === 'ln\n', 'T3 新建的文件在远端逐字节相同')

  // T4：先备份再覆盖
  ok(readFileSync(join(w.remoteDir, 'local-changed.md'), 'utf8') === 'v1-local\n', 'T4 覆盖后远端是新内容')
  const bk = w.backups.find((b) => b.name === 'local-changed.md')
  ok(Boolean(bk), 'T4 旧版进了备份（不是被直接覆盖掉）')
  ok(bk && bk.body.toString('utf8') === 'v1\n', 'T4 备份里是覆盖**之前**那一版')

  // T5：两侧都改 → 远端不动，本地留一份记录
  ok(readFileSync(join(w.remoteDir, 'both-changed.md'), 'utf8') === 'remote-both\n', 'T5 冲突项远端一个字节没动')
  const c = out.results.find((r) => r.name === 'both-changed.md')
  ok(c?.status === 'conflict', 'T5 回执里是 conflict', JSON.stringify(c))
  ok(Boolean(c?.conflictId), 'T5 带上了冲突记录 id')
  const listed = await listConflicts({ stateRoot: w.stateRoot })
  const rec = listed.ok ? listed.items.find((r) => r.id === c.conflictId) : null
  ok(Boolean(rec), 'T5 记录真的落在状态目录里（走 listConflicts 读得回来）')
  ok(rec?.status === 'open', 'T5 记录是 open')
  ok(rec?.file === 'both-changed.md', 'T5 记录指向那个文件')
  ok(listed.items.filter((r) => r.file === 'both-changed.md').length === 1, 'T5 同一件事只留一条记录')
  const full = await readConflict(c.conflictId, { stateRoot: w.stateRoot })
  ok(full.ok && full.record.incoming === 'remote-both\n', 'T5 记录里有**远端**那一版正文', JSON.stringify(full.record?.incoming))
  ok(full.ok && full.record.onDisk === 'local-both\n', 'T5 记录里有**本地**那一版正文')
  ok(full.ok && full.record.tool === 'memory_sync_push', 'T5 记录标明是推送写的')
  ok(full.ok && String(full.record.note).includes('推送'), 'T5 备注说清是推送侧的冲突')

  // 基线
  ok(out.baseUpdated === true, '有文件写成功 → 基线推进了')
  const base = await readBase(w.stateRoot)
  ok(base.files.get('local-new.md') === sha('ln\n'), '基线里出现了新建那条（推的是本地那份）')
  ok(base.files.get('local-changed.md') === sha('v1-local\n'), '基线里覆盖项换成了新 sha')
  ok(base.files.get('both-changed.md') === sha('base\n'), '冲突项**没有**被推进（远端没变，还是原样）')
  ok(base.files.get('same.md') === sha('same\n'), '原来的基线条目没被抹掉')
  ok(!base.files.has('remote-new.md'), '远端新增那条不该进基线（推送没碰它）')

  // 确认痕迹 + 本机身份
  ok(out.confirmed === true, '回执说这次记下了确认')
  const pb = JSON.parse(readFileSync(pushBasePathOf(w.stateRoot), 'utf8'))
  ok(pb.remotes.length === 1 && pb.remotes[0].deviceId === '8f3a2c1e', '确认记的是远端的 deviceId')
  ok(existsSync(join(w.stateRoot, 'instance.json')), '本机身份文件被创建了（别的机器会来读它）')
  const inst = JSON.parse(readFileSync(join(w.stateRoot, 'instance.json'), 'utf8'))
  ok(/^[0-9a-f]{8}$/.test(inst.deviceId), 'deviceId 是 8 位 hex', String(inst.deviceId))
  ok(inst.instanceVersion === INSTANCE_VERSION, '带 instanceVersion')

  // 第二次推：不需要再 confirm
  const again = await w.push({ apply: false })
  ok(again.gate.reason === 'ok' && again.gate.allow === true, '第二次预演：门直接通过（基线记得）')
  ok(again.summary.upload === 0 && again.summary.overwrite === 0, '第二次没有任何可推的')
}

// ── 4. 硬闸一（T7）───────────────────────────────────────────────
group('4. 反向对照：远端没有 sage-mem 状态目录 → 连清单都不读')
{
  const w = await makeWorld({ ...FIXTURE, base: FIXTURE.base(), instance: null, confirmed: '8f3a2c1e' })
  w.hasStateDir = false
  let checkCalled = false
  const out = await w.push({
    apply: true,
    confirm: true,
    deps: { runSyncCheck: async () => { checkCalled = true; throw new Error('不该读清单') } },
  })

  ok(out.ok === false, '拒绝')
  ok(out.code === 'gate', 'code 是 gate')
  ok(out.reason === 'no_state_dir', 'reason 是 no_state_dir')
  ok(checkCalled === false, '【核心断言】清单一次都没读（门不过时不碰远端目录）')
  ok(w.calls.upload === 0, '没有上行')
  ok(out.report.includes('写入门拦下'), '报告明确说被拦下')
  ok(!out.report.includes('可以处理'), '报告不念计划（避免读成「照做就行」）')
}

group('5. 反向对照：instance.json 坏了 → 拒绝（confirm 也救不了）')
{
  const w = await makeWorld({ ...FIXTURE, base: FIXTURE.base(), instance: '{ oops' })
  const out = await w.push({ apply: true, confirm: true })
  ok(out.ok === false && out.reason === 'bad_instance', 'reason 是 bad_instance', String(out.reason))
  ok(w.calls.upload === 0, '没有上行')
  ok(out.report.includes('instance.json'), '报告点名是身份文件的问题')
}

// ── 6. 换库（T8）─────────────────────────────────────────────────
group('6. 反向对照：deviceId 变了 → 回到手工确认')
{
  const w = await makeWorld({ ...FIXTURE, base: FIXTURE.base(), confirmed: 'deadbeef' })

  const blocked = await w.push({ apply: true })
  ok(blocked.ok === false && blocked.code === 'need_confirm', '不给 confirm → 拒绝', String(blocked.code))
  ok(blocked.reason === 'device_changed', 'reason 是 device_changed')
  ok(blocked.report.includes('deadbeef') === false, '报告不念旧 id（人只需要核对新的那个）')
  ok(w.calls.upload === 0, '没有上行')

  const allowed = await w.push({ apply: true, confirm: true })
  ok(allowed.ok === true, '给了 confirm → 放行', String(allowed.code ?? ''))
  ok(allowed.gate.reason === 'device_changed', 'reason 仍记为 device_changed（回执要说清为什么又问了一句）')
  const pb = JSON.parse(readFileSync(pushBasePathOf(w.stateRoot), 'utf8'))
  ok(pb.remotes.length === 1 && pb.remotes[0].deviceId === '8f3a2c1e', '基线里的身份换成了新的')
  ok(readFileSync(join(w.remoteDir, 'local-new.md'), 'utf8') === 'ln\n', '真的推上去了')
}

group('7. 换库那一轮：旧基线必须当不存在')
{
  // 旧基线说 local-changed.md 的远端是 "v1"，但远端其实已经被换成了别的内容。
  // 若照旧基线分类，会判成 local-changed → 覆盖掉远端那份；正确做法是当「两侧各自新增」→ 冲突。
  const w = await makeWorld({
    ...FIXTURE,
    remote: { ...FIXTURE.remote, 'local-changed.md': 'someone-else\n' },
    base: FIXTURE.base(),
    confirmed: 'deadbeef',
  })
  const out = await w.push({ apply: true, confirm: true })
  ok(readFileSync(join(w.remoteDir, 'local-changed.md'), 'utf8') === 'someone-else\n',
    '远端那份没被覆盖（旧基线没有被拿来分类）')
  const hit = out.results.find((r) => r.name === 'local-changed.md')
  ok(hit?.status === 'conflict', '它被判成冲突，留两份待裁决', JSON.stringify(hit))
  ok(out.hasBase === false, '回执老实说「这一轮没有可用基线」')
}

// ── 8. 上限 ──────────────────────────────────────────────────────
group('8. 上限：只在真动手时判')
{
  const many = {}
  const localMany = {}
  for (let i = 0; i < 51; i += 1) localMany[`m${String(i).padStart(2, '0')}.md`] = `body ${i}\n`
  const w = await makeWorld({ remote: many, local: localMany, confirmed: '8f3a2c1e' })

  const preview = await w.push({ apply: false })
  ok(preview.ok === true, '预演不拒绝（它没有风险）')
  ok(preview.summary.upload === 51, '预演如实报 51 条', String(preview.summary.upload))

  const applied = await w.push({ apply: true })
  ok(applied.ok === false && applied.code === 'too_many', '真动手时拒绝', String(applied.code))
  ok(String(applied.error).includes('51'), '错误里带上实际条数')
  ok(w.calls.upload === 0, '没有上行')
}

// ── 9. 传输层失败 / 远端脚本 FATAL ───────────────────────────────
group('9. 上行失败：基线不许被误推')
{
  const w = await makeWorld({ ...FIXTURE, base: FIXTURE.base() })
  const baseBefore = readFileSync(join(w.stateRoot, 'sync', 'base.json'), 'utf8')
  const out = await w.push({
    apply: true,
    confirm: true,
    deps: { sendUpload: async () => { throw Object.assign(new Error('boom'), { stderr: 'Connection reset' }) } },
  })
  ok(out.ok === false && out.code === 'upload_failed', 'code 是 upload_failed', String(out.code))
  ok(String(out.error).includes('Connection reset'), '错误里带上了 ssh 的原话')
  ok(out.baseUpdated === false, '基线没推')
  ok(readFileSync(join(w.stateRoot, 'sync', 'base.json'), 'utf8') === baseBefore, '基线文件逐字节未变')
  ok(readFileSync(join(w.remoteDir, 'both-changed.md'), 'utf8') === 'remote-both\n', '远端也没动')
}

group('10. 远端脚本 FATAL：一个字节都不写进记忆目录')
{
  const w = await makeWorld({ ...FIXTURE, base: FIXTURE.base() })
  const before = snapshot(w.remoteDir)
  const out = await w.push({
    apply: true,
    confirm: true,
    deps: { sendUpload: async () => ({ stdout: 'FATAL sha_mismatch:local-new.md\n', stderr: '' }) },
  })
  ok(out.ok === false && out.code === 'upload_failed', 'code 是 upload_failed', String(out.code))
  ok(String(out.error).includes('sha_mismatch'), '错误里点出远端给的原因码')
  ok(String(out.error).includes('一个字节都没动'), '错误里说清了远端没被改')
  ok(sameSnapshot(before, snapshot(w.remoteDir)), '远端逐字节未变')
  ok(out.baseUpdated === false, '基线没推')
}

group('11. STALE：远端在检查之后变了 → 不覆盖、不推基线')
{
  const w = await makeWorld({ ...FIXTURE, base: FIXTURE.base() })
  // 让远端 revision 在「清单之后、提交之前」变掉：假上行看到 expect 不匹配就会 STALE。
  w.sendUpload = (() => {
    const inner = w.sendUpload
    return async (args) => {
      writeFileSync(join(w.remoteDir, 'local-changed.md'), 'changed-during-push\n')
      return inner(args)
    }
  })()
  const out = await w.push({
    apply: true,
    confirm: true,
    deps: { sendUpload: w.sendUpload },
  })
  ok(readFileSync(join(w.remoteDir, 'local-changed.md'), 'utf8') === 'changed-during-push\n',
    '远端那份保住了（没有被那份过期的判断覆盖）')
  const r = out.results.find((x) => x.name === 'local-changed.md')
  ok(r?.status === 'failed' && r.code === 'stale_remote', '回执里是 stale_remote', JSON.stringify(r))
  ok(out.baseUpdated === true, '另一条（新建）成功了，所以基线还是推了')
  const base = await readBase(w.stateRoot)
  ok(base.files.get('local-changed.md') === sha('v1\n'), 'STALE 那条的基线仍是旧值（没有被误推进）')
}

// ── 12. 本地在报告之后被改过 ─────────────────────────────────────
group('12. 本地文件在报告之后被改过 → 不推那一条')
{
  const w = await makeWorld({ ...FIXTURE, base: FIXTURE.base() })
  // 分类用的清单是「检查那一刻」的真实内容；这里让读文件时看到一个不同的版本。
  const out = await w.push({
    apply: true,
    confirm: true,
    deps: {
      readLocalFile: async (name) => {
        if (name === 'local-new.md') return Buffer.from('edited-after-check\n', 'utf8')
        return readFile(join(w.memoryDir, name))
      },
    },
  })
  const r = out.results.find((x) => x.name === 'local-new.md')
  ok(r?.status === 'failed' && r.code === 'stale_local', '回执里是 stale_local', JSON.stringify(r))
  ok(!existsSync(join(w.remoteDir, 'local-new.md')), '那一份没有出现在远端')
  ok(readFileSync(join(w.remoteDir, 'local-changed.md'), 'utf8') === 'v1-local\n', '其余条目照常推进')
}

// ── 13. 报告措辞 ─────────────────────────────────────────────────
group('13. 报告：该说的都在，不该说的不提')
{
  const w = await makeWorld({ ...FIXTURE, base: FIXTURE.base() })
  const out = await w.push({ apply: true, confirm: true })
  ok(out.report.includes('推送报告（3.0.0）'), '标题带版本')
  ok(out.report.includes('已执行'), '标明是执行不是预演')
  ok(out.report.includes('写入门：✅'), '门的状态写在抬头')
  ok(out.report.includes('排他创建'), '新建那一节说清了远端是排他创建')
  ok(out.report.includes('备份到远端'), '覆盖那一节说清了备份')
  ok(out.report.includes('删除永不自动执行'), '未处理那一节说清了删除纪律')
  ok(out.report.includes('远端新增'), 'skip 条目点了类别的中文名')
  ok(out.report.includes('remote-new.md'), 'skip 条目逐个列名')
  ok(!out.report.includes('undefined'), '文案里没有 undefined 漏出来')
}

group('14. 参数与路径：配置错误立刻抛，不留半成品')
{
  const w = await makeWorld({ ...FIXTURE, base: FIXTURE.base() })
  const bad = await rejects(() => runSyncPush({
    memoryDir: w.memoryDir, stateRoot: w.stateRoot, host: 'greycloud', remotePath: 'memory',
    deps: { readRemoteInstance: w.readRemoteInstance },
  }))
  ok(bad !== null, '相对路径抛错')
  ok(String(bad.message).includes('绝对路径'), '错误文案说清要绝对路径')

  const empty = await rejects(() => runSyncPush({
    memoryDir: w.memoryDir, stateRoot: w.stateRoot, host: 'greycloud', remotePath: '',
    deps: { readRemoteInstance: w.readRemoteInstance },
  }))
  ok(empty !== null, '空路径抛错')

  // 远端连不上 → 抛（与 check/pull 同口径：这是「连不上」，不是「不是 sage-mem 库」）
  const unreachable = await rejects(() => w.push({
    deps: { readRemoteInstance: async () => { throw new Error('连不上远端 `greycloud`：超时（30000 ms）') } },
  }))
  ok(unreachable !== null && String(unreachable.message).includes('连不上'), '连不上就抛，不返回半成品')
}

console.log('')
console.log(`结果：${pass} passed, ${fail} failed`)
await cleanup()
if (fail > 0) process.exit(1)
