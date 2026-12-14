#!/usr/bin/env node
/**
 * sync-staging-isolation-test.mjs — P0-A：远端暂存区**按 runId 隔离**（3.1.9）。
 *
 * ## 这一份与 `sync-upload-test.mjs` 的分工
 *
 * `sync-upload-test.mjs` 盯线格式与脚本原文的**结构**（纯字符串）。
 * 这里盯的是**后果**：两个 run 同时推送时，谁的暂存被谁删了、谁的 `.plan` 被谁读了。
 * 所以本套件有一个「假远端」——它**从脚本原文里读出行为**（`INC=` 是共享还是 per-run、
 * 启动有没有全局清扫、`mkdir` 排他不排他、trap 清几个目录），然后按读到的形状执行。
 *
 * 这样做的关键收益：**同一个假远端可以跑父提交 `5e5a635` 生成的真实脚本**
 * （`git show` 取源码 → 临时模块 → 调它自己的 `buildUploadScript`），
 * 于是「旧实现会串线」不是一段文字说明，而是同一个测试在旧脚本上的实测失败。
 * 见第 7 组。
 *
 * 假远端**不是**第二套实现：它只模拟本修复涉及的那几步（排他 mkdir / 启动清扫 /
 * trap 清理 / 暂存 / 按 `.plan` 提交 / 备份目录命名），提交期的 `[ -e ] → mv`
 * 竞争（既存 TOCTOU，不属本项）没有模拟，也没有假装解决。
 *
 * ⚠️ 本机没有可用的 `sh` / WSL（见 `sync-staging-isolation` 报告「未验证」一节）。
 * 第 10 组是**可选**的真 shell 冒烟：找不到 shell 就 SKIP，绝不算通过。
 *
 * 用法: node test/sync-staging-isolation-test.mjs
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { rememberConfirmedRemote, writeBase } from '../lib/sync/base.js'
import { INSTANCE_VERSION } from '../lib/sync/gate.js'
import { runSyncPush } from '../lib/sync/push.js'
import {
  RUN_ID_MAX_LENGTH,
  RUN_ID_RE,
  assertRunId,
  buildUploadCommand,
  buildUploadScript,
  defaultRunId,
  encodeUploadBatch,
  parseUploadOutput,
  resolveRunId,
} from '../lib/sync/upload.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const PARENT_COMMIT = '5e5a635'
const REMOTE_PATH = '/srv/sage/memory'
const HOST = 'my-server'
const DEVICE_ID = '8f3a2c1e'
const TS = '20261214-163000'

let pass = 0
let fail = 0
let skipped = 0
let parentDiffSkipped = false
function ok(cond, name, extra) {
  if (cond) { pass++; console.log('  PASS ' + name) }
  else { fail++; console.log('  FAIL ' + name + (extra ? ' — ' + extra : '')) }
}
function skip(name, why) {
  skipped++
  console.log('  SKIP ' + name + (why ? ' — ' + why : ''))
}
function group(t) { console.log('== ' + t + ' ==') }
function throws(fn) {
  try { fn(); return null } catch (err) { return err }
}
const sha = (buf) => createHash('sha256').update(Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf), 'utf8')).digest('hex')

const roots = []
async function cleanup() {
  for (const dir of roots) await rm(dir, { recursive: true, force: true })
}

/** 等一个条件成立（真实 push 要走几层 await 才到 sendUpload，不靠固定 sleep）。 */
async function waitFor(fn, { tries = 400, gap = 5 } = {}) {
  for (let i = 0; i < tries; i += 1) {
    if (fn()) return true
    await new Promise((r) => setTimeout(r, gap))
  }
  return false
}

// ── 脚本形状读取：假远端只看脚本**自己说了什么** ──────────────────
/**
 * 把 `sh -c '<脚本>'` 还原成脚本原文。不是 `sh -c` 形状就原样返回
 * （父提交的脚本是直接喂进来的）。
 */
function unwrapCommand(command) {
  const s = String(command ?? '')
  if (!s.startsWith("sh -c '")) return s
  const body = s.slice("sh -c '".length, -1)
  return body.replace(/'\\''/g, "'")
}

/**
 * 从脚本原文里读出本修复关心的那几个决定。
 *
 * 刻意**不按版本号判断**，而是按文本判断 —— 父提交的脚本没有这段代码，
 * 自然读出 `perRun:false` / `startupClean:true`，而不是靠一套 if(version<3.1.9)。
 */
function readShape(subject) {
  const script = unwrapCommand(subject)
  const pick = (re) => {
    const m = re.exec(script)
    return m === null ? null : m[1]
  }
  const runRaw = pick(/^RUN=(.+)$/m)
  const runQuoted = runRaw !== null && /^'.*'$/.test(runRaw)
  const run = runQuoted ? runRaw.slice(1, -1) : runRaw
  const inc = pick(/^INC=(.+)$/m)
  const bk = pick(/^BK=(.+)$/m)
  const trapLine = pick(/^trap '(.+)' EXIT$/m)
  return {
    script,
    run,
    runRaw,
    runQuoted,
    inc,
    bk,
    perRun: inc === '"$SD/incoming/$RUN"',
    shared: inc === '"$SD/incoming"',
    // 启动清扫 = 在 trap 之外还清一遍 `$INC/*.tmp`（旧实现：清全场）
    startupClean: /^rm -f "\$INC"\/\*\.tmp "\$INC"\/\.plan/m.test(script),
    runGate: /case "\$RUN" in/.test(script),
    exclusiveMkdir: /^(?:if ! )?mkdir "\$INC"/m.test(script),
    mkdirParent: /mkdir -p "\$SD\/incoming"/.test(script),
    trapRmdir: /rmdir "\$INC"/.test(trapLine ?? ''),
    bkPerRun: bk === '"$SD/backup/$RUN-$TS"',
  }
}

// ── 假远端：按脚本形状执行，记录每一次暂存与提交 ──────────────────
class FakeRemote {
  constructor({ memory = {} } = {}) {
    /** 记忆目录：name → Buffer */
    this.memory = new Map(Object.entries(memory).map(([k, v]) => [k, Buffer.from(String(v), 'utf8')]))
    /** 暂存区：incKey → Map(fileName → Buffer)。共享模式下 incKey 恒为 'incoming' */
    this.incoming = new Map()
    /** 备份：bkKey → Map(name → Buffer) */
    this.backups = new Map()
    this.sessions = []
  }

  dirOf(key) {
    if (!this.incoming.has(key)) this.incoming.set(key, new Map())
    return this.incoming.get(key)
  }

  /** 这个暂存目录里现在有什么（名字排序，供断言逐字比对）。 */
  listingOf(key) {
    const dir = this.incoming.get(key)
    if (!dir) return []
    return [...dir.keys()].sort()
  }

  /**
   * 开始一次远端执行：先把输入读完（= 暂存段跑完），提交留给 `session.settle()`。
   * 这样测试才能在「A 暂存完、还没提交」的窗口里插入 B。
   */
  begin(subject, input) {
    const shape = readShape(subject)
    const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input ?? ''), 'utf8')
    const run = shape.run
    const incKey = shape.perRun ? `incoming/${run}` : 'incoming'
    const s = {
      shape, run, incKey, armed: false, state: 'open', lines: [], fatal: null,
      staged: [], settled: null,
    }
    this.sessions.push(s)

    const die = (code) => {
      s.fatal = code
      s.lines = [`FATAL ${code}`]
      if (s.armed) this.trap(s)
      s.state = 'settled'
      s.settled = { stdout: `FATAL ${code}\n`, stderr: '' }
      return s
    }

    // ① RUN 闸（旧脚本没有这段，假远端也不替它检查）
    if (shape.runGate) {
      const bad = run === null || run === '' || run === '.' || run === '..'
        || run.includes('..') || /^[^A-Za-z0-9]/.test(run) || /[^A-Za-z0-9_-]/.test(run)
        || run.length > 64
      if (bad) return die('run_id_invalid')
    }

    // ② 启动清扫（旧实现：把「全场」的 .tmp/.plan 清掉 —— 这就是串线的开关）
    if (shape.startupClean) this.incoming.set(incKey, new Map())

    // ③ mkdir：排他时撞名即 run_exists，且**一个字节都不动**已有内容
    if (shape.exclusiveMkdir && this.incoming.has(incKey)) return die('run_exists')
    const dir = this.dirOf(incKey)
    s.armed = true

    // ④ 帧解码（**交替**：头、正文、头、正文…… COMMIT）
    let pos = 0
    const readLine = () => {
      const nl = buf.indexOf(0x0a, pos)
      if (nl < 0) return null
      const line = buf.slice(pos, nl).toString('utf8')
      pos = nl + 1
      return line
    }
    const head = readLine()
    if (head === null) return die('truncated_header')
    if (!head.startsWith('STAGE ')) return die('bad_header')
    const n = Number(head.slice('STAGE '.length))
    if (!Number.isInteger(n) || n < 0) return die('bad_count')

    const staged = []
    for (let i = 0; i < n; i += 1) {
      const line = readLine()
      if (line === null) return die('truncated_meta')
      const f = line.split('\t')
      if (f.length !== 5) return die('bad_len')
      const meta = { len: Number(f[0]), action: f[1], name: f[2], sha: f[3], expect: f[4] }
      if (!Number.isInteger(meta.len) || meta.len < 0) return die('bad_len')
      // 真脚本用 `head -c <len>`：输入提前结束时拿到的是**变短的正文**，
      // 于是落在 sha 校验上（`sha_mismatch:<name>`），不是另一条「截断」错误码。
      const body = buf.slice(pos, pos + meta.len)
      pos += meta.len
      if (sha(body) !== meta.sha) {
        dir.delete(`${meta.name}.tmp`)
        return die(`sha_mismatch:${meta.name}`)
      }
      dir.set(`${meta.name}.tmp`, body)
      staged.push(meta)
      s.staged.push({ name: meta.name, body })
    }
    const commitLine = readLine()
    if (commitLine !== 'COMMIT') return die('no_commit')

    const planLines = staged.map((m) => `${m.action}\t${m.name}\t${m.expect}\t${incKey}/${m.name}.tmp`)
    dir.set('.plan', Buffer.from(`${planLines.join('\n')}\n`, 'utf8'))

    s.settle = () => {
      if (s.state === 'settled') return s.settled
      const d = this.incoming.get(incKey) ?? new Map()
      const plan = d.get('.plan')
      let failed = 0
      const apply = (action, name, expect) => {
        const tmp = d.get(`${name}.tmp`)
        const target = name
        if (action === 'upload') {
          if (this.memory.has(target)) { s.lines.push(`CONFLICT ${name}`); failed = 1; return }
          this.memory.set(target, tmp ?? Buffer.alloc(0))
          s.lines.push(`OK upload ${name}`)
          return
        }
        if (!this.memory.has(target)) { s.lines.push(`STALE ${name}`); failed = 1; return }
        if (sha(this.memory.get(target)) !== expect) { s.lines.push(`STALE ${name}`); failed = 1; return }
        const bkKey = s.shape.bkPerRun ? `backup/${run}-${TS}` : `backup/${TS}`
        if (!this.backups.has(bkKey)) this.backups.set(bkKey, new Map())
        this.backups.get(bkKey).set(name, this.memory.get(target))
        this.memory.set(target, tmp ?? Buffer.alloc(0))
        s.lines.push(`OK overwrite ${name}`)
      }
      if (plan) {
        for (const line of plan.toString('utf8').split('\n')) {
          if (line === '') continue
          const [action, name, expect] = line.split('\t')
          apply(action, name, expect)
        }
      }
      d.delete('.plan')
      for (const k of [...d.keys()]) if (k.endsWith('.tmp')) d.delete(k)
      if (d.size === 0) this.incoming.delete(incKey)
      s.lines.push(`${failed === 0 ? 'DONE' : 'DONE_PARTIAL'} ${TS}`)
      s.state = 'settled'
      s.settled = { stdout: `${s.lines.join('\n')}\n`, stderr: '' }
      return s.settled
    }
    return s
  }

  /** trap：只清 `$INC`（per-run 时自然只清自己）。 */
  trap(s) {
    const d = this.incoming.get(s.incKey)
    if (!d) return
    d.delete('.plan')
    for (const k of [...d.keys()]) if (k.endsWith('.tmp')) d.delete(k)
    if (s.shape.trapRmdir && d.size === 0) this.incoming.delete(s.incKey)
  }
}

// ── 推送世界（最小版：够走到 sendUpload 那一步）──────────────────
async function makeWorld({ remote, memory = {}, remotePath = REMOTE_PATH } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'sage-stg-'))
  roots.push(root)
  const memoryDir = join(root, 'memory')
  const stateRoot = join(root, 'state')
  await mkdir(memoryDir, { recursive: true })
  await mkdir(stateRoot, { recursive: true })
  for (const [name, body] of Object.entries(memory)) await writeFile(join(memoryDir, name), body, 'utf8')
  // 让门放行：记一条「人已经点头过」的确认痕迹（真实 API，不手拼路径）
  await rememberConfirmedRemote(stateRoot, { host: HOST, remotePath, deviceId: DEVICE_ID, at: 'T' })

  const world = {
    root, memoryDir, stateRoot, remotePath, remote,
    commands: [],
  }

  world.deps = (over = {}) => ({
    readRemoteInstance: async () => ({
      hasStateDir: true,
      instanceText: JSON.stringify({ instanceVersion: INSTANCE_VERSION, deviceId: DEVICE_ID, deviceLabel: 'r', createdAt: 'T' }),
      status: 'ok',
      stateDir: '/srv/sage/.sage-mem',
    }),
    // 清单：远端记忆目录现状（sha256sum 形态）
    remoteRun: async () => {
      const lines = [...remote.memory.keys()].sort().map((n) => `${sha(remote.memory.get(n))}  ./${n}`)
      return { stdout: lines.length > 0 ? `${lines.join('\n')}\n` : '', stderr: '' }
    },
    // 上行：交给假远端，**暂存后挂起**等测试放行
    sendUpload: async ({ input, command } = {}) => {
      world.commands.push(String(command))
      const session = remote.begin(command, input)
      // 早退（run_exists / bad_header…）时脚本已经走完，没有可等的提交段
      if (session.state === 'settled') return session.settled
      world.pending.push(session)
      return new Promise((resolve) => { session.resolve = () => resolve(session.settle()) })
    },
    fetchContents: async () => new Map(),
    ...over,
  })
  world.pending = []

  world.push = (over = {}) => runSyncPush({
    memoryDir,
    stateRoot,
    host: HOST,
    remotePath,
    now: Date.parse('2026-12-14T16:30:00.000Z'),
    ...over,
    deps: world.deps({ ...(over.deps ?? {}) }),
  })
  return world
}

/** 等到某个 world 的 sendUpload 落地（即已经暂存完、等提交）。 */
async function waitPending(world, n = 1) {
  const got = await waitFor(() => world.pending.length >= n)
  return got
}

// ══════════════════════════════════════════════════════════════════
group('0. runId 白名单：合法的一律收，注入字符一律拒')
{
  const GOOD = ['a', 'Z', '0', 'r1', 'run-1', 'run_1', 'A-z_09', 'x'.repeat(64), 'a'.repeat(RUN_ID_MAX_LENGTH)]
  for (const v of GOOD) {
    ok(throws(() => assertRunId(v)) === null, `接受合法 runId ${JSON.stringify(v.length > 12 ? `${v.slice(0, 12)}…` : v)}`)
  }
  const BAD = [
    '', '.', '..', '../x', 'a/b', 'a\\b', '.hidden', 'a.b', 'a b', "a'b", 'a"b', 'a$b', 'a`b`',
    'a\nb', 'a\rb', 'a\tb', 'a;b', 'a|b', 'a&b', 'a>b', 'a<b', 'a*b', '-a', '_a', ' a', 'a ',
    `${'a'.repeat(64)}b`, '中文', 'a\u0000b', 'abc\n', 'abc\nxyz', '\nabc',
  ]
  for (const v of BAD) {
    const err = throws(() => assertRunId(v))
    ok(err !== null, `拒绝 ${JSON.stringify(v.length > 14 ? `${v.slice(0, 14)}…` : v)}`)
  }
  ok(throws(() => assertRunId(123)) !== null, '非字符串直接拒（数字不是 runId）')
  ok(throws(() => assertRunId(null)) !== null, 'assertRunId(null) 拒（null 只在 resolveRunId 里算「没给」）')

  ok(RUN_ID_RE.test('run1') && !RUN_ID_RE.test('.') && !RUN_ID_RE.test('a.b') && !RUN_ID_RE.test('..'),
    '判据本身不含点号（`.` `..` 从字符集层面出局，不需要特判）')
  ok(!RUN_ID_RE.test('a'.repeat(65)), '65 字符超长被拒')

  const a = defaultRunId()
  const b = defaultRunId()
  ok(a !== b, '默认 runId 每次不同（固定常量会让忘传的调用方退回共享目录）', `${a} / ${b}`)
  ok(RUN_ID_RE.test(a), '默认值本身合法', a)
  ok(!a.includes('.'), '默认值没有点号', a)
  ok(resolveRunId(undefined) !== resolveRunId(null), 'undefined / null 都现生成，且互不相同')
  ok(resolveRunId('fixed') === 'fixed', '显式给了就原样用（测试可复现）')
}

// ══════════════════════════════════════════════════════════════════
group('1. 脚本结构：per-run 暂存 / 排他建目录 / 不再全局清扫')
{
  const cmd = buildUploadCommand({ remotePath: REMOTE_PATH, stateDir: '/srv/sage/.sage-mem', runId: 'runAAA' })
  const shape = readShape(cmd)
  ok(shape.perRun, 'INC 指向 per-run 子目录 `$SD/incoming/$RUN`', String(shape.inc))
  ok(shape.run === 'runAAA', 'RUN 字面量就是传进来的 runId', String(shape.run))
  // NB-5：RUN 必须是带引号的字面量赋值（`RUN='runAAA'`），不能让 `$()` / 反引号在赋值行先执行
  ok(shape.runQuoted && shape.runRaw === "'runAAA'",
    '【NB-5】RUN 是带引号的字面量赋值 `RUN=\'runAAA\'`（第二道守卫对字面 $() 才生效）', String(shape.runRaw))
  ok(!shape.shared, '不再是共享的 `INC="$SD/incoming"`')
  ok(shape.mkdirParent, '保留父目录 `mkdir -p "$SD/incoming"`')
  ok(shape.exclusiveMkdir, 'per-run 目录用排他 `mkdir "$INC"`（不是 `mkdir -p`）')
  ok(shape.runGate, '脚本里有 `$RUN` 的运行期校验（防绕过 JS 的调用方）')
  ok(/run_id_invalid/.test(shape.script), '校验失败走 `FATAL run_id_invalid`')
  ok(/\*\.\.\*/.test(shape.script), '校验含 `*..*` 一条（点号逃逸）')
  ok(/\[!A-Za-z0-9\]\*/.test(shape.script), '校验含首字符判据 `[!A-Za-z0-9]*`')
  ok(/"\$\{#RUN\}" -gt 64/.test(shape.script), '校验含长度上限 `${#RUN} -gt 64`')
  ok(/\[ -d "\$INC" \] && die run_exists/.test(shape.script) || /die run_exists/.test(shape.script),
    '撞名（残骸 / 并发）报 `run_exists`，不清理不覆盖')
  ok(shape.bkPerRun, '备份目录带 runId：`$SD/backup/$RUN-$TS`', String(shape.bk))
  const doneLine = shape.script.split('\n').find((l) => l.includes("printf 'DONE")) ?? ''
  ok(doneLine.includes('"$TS"') && !doneLine.includes('RUN'),
    'DONE 戳仍是纯时间戳（runId 不塞进 stamp）', doneLine.trim())

  ok(!shape.startupClean, '【核心】启动时不再有 `rm -f "$INC"/*.tmp` 全局清扫')
  ok(!shape.script.includes('incoming/*'), '脚本文本里没有任何 `incoming/*` 形态的清扫')
  const trapLine = /^trap '(.+)' EXIT$/m.exec(shape.script)?.[1] ?? ''
  ok(trapLine.includes('"$INC"') && !trapLine.includes('incoming'), 'trap 只引用 `$INC`（per-run 目录）', trapLine)
  ok(shape.trapRmdir, 'trap 里也 `rmdir "$INC"`（不留空目录残骸）')

  // 新旧对比：同名不同 runId → INC/BK 不同
  const s1 = readShape(buildUploadScript({ remotePath: REMOTE_PATH, stateDir: '/srv/.s', runId: 'run111' }))
  const s2 = readShape(buildUploadScript({ remotePath: REMOTE_PATH, stateDir: '/srv/.s', runId: 'run222' }))
  ok(s1.run !== s2.run && s1.inc === s2.inc && s1.bk === s2.bk,
    '两个 runId 下 INC/BK 的**模板**相同、RUN 不同（隔离来自 RUN，不来自写死的路径）')
  ok(s1.script.includes("RUN='run111'") && s2.script.includes("RUN='run222'"),
    'RUN 各自以带引号的字面量写死进脚本')
  ok(s1.script !== s2.script, '两个 runId 生成两份不同脚本原文')

  // 不传 runId：旧调用形状可用，且每次唯一
  const legacy1 = buildUploadScript({ remotePath: REMOTE_PATH, stateDir: '/srv/.s' })
  const legacy2 = buildUploadScript({ remotePath: REMOTE_PATH, stateDir: '/srv/.s' })
  const r1 = readShape(legacy1).run
  const r2 = readShape(legacy2).run
  ok(typeof r1 === 'string' && RUN_ID_RE.test(r1), '不传 runId 也能生成可用脚本（默认值合法）', String(r1))
  ok(r1 !== r2, '不传 runId 时每次唯一（绝不共用同一个暂存目录）')

  // 明确拒绝：空串不能退化成共享目录
  ok(throws(() => buildUploadScript({ remotePath: REMOTE_PATH, stateDir: '/srv/.s', runId: '' })) !== null,
    '`runId: ""` 被拒（空串会让 $INC 变成 `$SD/incoming/`，等于退回共享）')
  ok(throws(() => buildUploadCommand({ remotePath: REMOTE_PATH, stateDir: '/srv/.s', runId: '..' })) !== null,
    '`runId: ".."` 在 buildUploadCommand 这一层就被拒')
}

// ══════════════════════════════════════════════════════════════════
group('2. 两个 run 交错：A 暂存 → B 暂存 → A 提交 → B 提交')
{
  const remote = new FakeRemote()
  const world = await makeWorld({ remote, memory: { 'a.md': 'A 的正文\n' } })
  const world2 = await makeWorld({ remote, memory: { 'b.md': 'B 的正文\n' } })

  const pA = world.push({ apply: true, confirm: true, deps: { runId: 'runAAA' } })
  const gotA = await waitPending(world, 1)
  ok(gotA, 'A 已经暂存完（挂在提交之前）')

  const pB = world2.push({ apply: true, confirm: true, deps: { runId: 'runBBB' } })
  const gotB = await waitPending(world2, 1)
  ok(gotB, 'B 也暂存完')

  const dirA = world.pending[0].incKey
  const dirB = world2.pending[0].incKey
  ok(dirA === 'incoming/runAAA' && dirB === 'incoming/runBBB', '两个 run 落在各自的子目录', `${dirA} / ${dirB}`)
  ok(remote.listingOf('incoming/runAAA').includes('a.md.tmp'),
    '【核心】B 启动后，A 的暂存文件**还在**（旧实现这里会被清掉）', JSON.stringify(remote.listingOf('incoming/runAAA')))
  ok(remote.listingOf('incoming/runBBB').includes('b.md.tmp'), 'B 的暂存文件也在')
  ok(remote.listingOf('incoming/runAAA').includes('.plan'), 'A 的 .plan 还在（计划没被串）')

  // A 提交
  world.pending[0].resolve()
  const outA = await pA
  ok(outA.ok === true, 'A 推送成功', String(outA.code ?? outA.error ?? ''))
  const parsedA = parseUploadOutput(world.pending[0].settled.stdout)
  ok(parsedA.files.get('a.md')?.status === 'uploaded', 'A 得到 `OK upload a.md`')
  ok(parsedA.fatal === null && parsedA.done === true, 'A 有 DONE、没有 FATAL')
  ok(!parsedA.files.has('b.md'), '【不串】A 的结果里没有 B 的文件')

  // B 提交
  world2.pending[0].resolve()
  const outB = await pB
  ok(outB.ok === true, 'B 推送成功', String(outB.code ?? outB.error ?? ''))
  const parsedB = parseUploadOutput(world2.pending[0].settled.stdout)
  ok(parsedB.files.get('b.md')?.status === 'uploaded', 'B 得到 `OK upload b.md`')
  ok(!parsedB.files.has('a.md'), '【不串】B 的结果里没有 A 的文件')
  ok(parsedB.unparsed === 0 && outB.unparsedLines === undefined, '没有 unparsed 行（版本一致）')

  ok(remote.memory.get('a.md').toString('utf8') === 'A 的正文\n', '远端 a.md 是 A 的正文')
  ok(remote.memory.get('b.md').toString('utf8') === 'B 的正文\n', '远端 b.md 是 B 的正文')
  ok(!remote.incoming.has('incoming/runAAA') && !remote.incoming.has('incoming/runBBB'),
    '两个 run 结束后子目录都被 rmdir（自己清自己）')
  ok(outA.results.every((r) => r.code !== 'no_report'), 'A 没有被误判成 no_report')
  ok(outB.results.every((r) => r.code !== 'no_report'), 'B 没有被误判成 no_report')
}

// ══════════════════════════════════════════════════════════════════
group('3. 同名不同正文：各自的 tmp / plan / 备份互不覆盖')
{
  const remote = new FakeRemote({ memory: { 'same.md': 'base\n' } })
  const worldA = await makeWorld({ remote, memory: { 'same.md': 'AAA\n' } })
  const worldB = await makeWorld({ remote, memory: { 'same.md': 'BBB\n' } })

  // 两个都走 overwrite（远端已有同名，且基线让一侧动过）
  const baseSha = sha('base\n')
  for (const w of [worldA, worldB]) {
    await writeBase(w.stateRoot, {
      files: new Map([['same.md', baseSha]]), host: HOST, remotePath: REMOTE_PATH, at: 'T',
    })
  }

  const pA = worldA.push({ apply: true, confirm: true, deps: { runId: 'runA2' } })
  ok(await waitPending(worldA, 1), 'A 暂存完')
  const pB = worldB.push({ apply: true, confirm: true, deps: { runId: 'runB2' } })
  ok(await waitPending(worldB, 1), 'B 暂存完')

  const stagedA = remote.incoming.get('incoming/runA2')?.get('same.md.tmp')?.toString('utf8')
  const stagedB = remote.incoming.get('incoming/runB2')?.get('same.md.tmp')?.toString('utf8')
  ok(stagedA === 'AAA\n', 'A 的 tmp 是自己的正文', JSON.stringify(stagedA))
  ok(stagedB === 'BBB\n', 'B 的 tmp 是自己的正文', JSON.stringify(stagedB))
  ok(remote.incoming.get('incoming/runA2')?.has('.plan') && remote.incoming.get('incoming/runB2')?.has('.plan'),
    '两份 .plan 同时存在（各在自己的目录里）')

  worldA.pending[0].resolve()
  const outA = await pA
  worldB.pending[0].resolve()
  const outB = await pB
  ok(outA.ok === true, 'A 的 overwrite 成功', String(outA.code ?? outA.error ?? ''))
  ok(outA.results[0]?.status === 'overwritten', 'A 报 overwritten')
  ok(remote.memory.get('same.md').toString('utf8') === 'AAA\n', '远端落到 A 的正文')

  // B 手里的 `expect` 是它分类时看到的 base，而远端此刻已是 AAA —— 必须有且只有 A 成功。
  // 这就是「计划串用」最坏的症状：如果 B 读到 A 的计划，它会用 A 的 expect 判自己的正文。
  ok(outB.results[0]?.status === 'failed' && outB.results[0]?.code === 'stale_remote',
    'B 因为 expect 不符被判 STALE（没有静默覆盖 A）', JSON.stringify(outB.results[0]))
  ok(remote.memory.get('same.md').toString('utf8') === 'AAA\n', 'STALE 之后远端仍是 A 的正文')

  const bkKeys = [...remote.backups.keys()].sort()
  ok(bkKeys.length === 1 && bkKeys[0] === `backup/runA2-${TS}`,
    '只有真正覆盖成功的那一个 run 产生备份目录（B 一次都没写）', JSON.stringify(bkKeys))
  ok(remote.backups.get(`backup/runA2-${TS}`)?.get('same.md')?.toString('utf8') === 'base\n',
    'A 的备份是覆盖前那份（不是 B 的正文）')
  ok(!remote.incoming.has('incoming/runA2') && !remote.incoming.has('incoming/runB2'),
    '两个 run 的暂存目录都清干净了')
}

// ══════════════════════════════════════════════════════════════════
group('3b. 同一秒、两个 run 各覆盖一个文件：备份目录按 runId 分开（不互相盖）')
{
  const remote = new FakeRemote({ memory: { 'x.md': 'x-base\n', 'y.md': 'y-base\n' } })
  const worldX = await makeWorld({ remote, memory: { 'x.md': 'x-new\n' } })
  const worldY = await makeWorld({ remote, memory: { 'y.md': 'y-new\n' } })
  for (const [w, file, body] of [
    [worldX, 'x.md', 'x-base\n'],
    [worldY, 'y.md', 'y-base\n'],
  ]) {
    await writeBase(w.stateRoot, {
      files: new Map([[file, sha(body)]]), host: HOST, remotePath: REMOTE_PATH, at: 'T',
    })
  }

  const pX = worldX.push({ apply: true, confirm: true, deps: { runId: 'runX' } })
  await waitPending(worldX, 1)
  const pY = worldY.push({ apply: true, confirm: true, deps: { runId: 'runY' } })
  await waitPending(worldY, 1)
  worldX.pending[0].resolve()
  const outX = await pX
  worldY.pending[0].resolve()
  const outY = await pY

  ok(outX.ok === true && outY.ok === true, '两条 overwrite 都成功')
  const keys = [...remote.backups.keys()].sort()
  ok(keys.length === 2, '同一秒内两个 run 各有一个备份目录', JSON.stringify(keys))
  ok(keys[0] === `backup/runX-${TS}` && keys[1] === `backup/runY-${TS}`,
    '备份目录名带 runId（旧的 `$SD/backup/<TS>` 会撞成一个）', JSON.stringify(keys))
  ok(remote.backups.get(`backup/runX-${TS}`)?.get('x.md')?.toString('utf8') === 'x-base\n', 'X 的备份是 x-base')
  ok(remote.backups.get(`backup/runY-${TS}`)?.get('y.md')?.toString('utf8') === 'y-base\n', 'Y 的备份是 y-base')
  ok(!remote.backups.get(`backup/runX-${TS}`)?.has('y.md'), 'X 的备份目录里没有 Y 的文件')
}

// ══════════════════════════════════════════════════════════════════
group('4. 预置 other-run 残骸：本 run 成功或 FATAL 都不动它')
{
  // 成功路径
  const remote = new FakeRemote()
  remote.incoming.set('incoming/other-run', new Map([
    ['orphan.md.tmp', Buffer.from('别人的残骸\n', 'utf8')],
    ['.plan', Buffer.from('upload\torphan.md\t-\t/srv/x\n', 'utf8')],
  ]))
  const before = remote.listingOf('incoming/other-run')
  const world = await makeWorld({ remote, memory: { 'mine.md': '我的\n' } })
  const p = world.push({ apply: true, confirm: true, deps: { runId: 'runMine' } })
  await waitPending(world, 1)
  ok(remote.listingOf('incoming/other-run').join(',') === before.join(','),
    '本 run 暂存期间，other-run 的残骸逐字未动', before.join(','))
  world.pending[0].resolve()
  const out = await p
  ok(out.ok === true, '本 run 成功')
  ok(remote.listingOf('incoming/other-run').join(',') === before.join(','),
    '本 run 成功结束后，other-run 的残骸仍然逐字未动', remote.listingOf('incoming/other-run').join(','))
  ok(remote.incoming.get('incoming/other-run').get('orphan.md.tmp').toString('utf8') === '别人的残骸\n',
    '残骸正文也没被改写')

  // FATAL 早退路径（帧截断）
  const remote2 = new FakeRemote()
  remote2.incoming.set('incoming/other-run', new Map([
    ['orphan.md.tmp', Buffer.from('别人的残骸\n', 'utf8')],
    ['.plan', Buffer.from('upload\torphan.md\t-\t/srv/x\n', 'utf8')],
  ]))
  const session = remote2.begin(
    buildUploadScript({ remotePath: REMOTE_PATH, stateDir: '/srv/.s', runId: 'runBroken' }),
    Buffer.from('STAGE 2\n10\tupload\tbroken.md\tdeadbeef\t-\nshort', 'utf8'),
  )
  ok(session.fatal === 'sha_mismatch:broken.md', '正文短于声明长度 → sha 校验失败（不是另一条码）', String(session.fatal))
  ok(remote2.listingOf('incoming/other-run').length === 2, 'FATAL 后 other-run 的残骸还在')
  ok(!remote2.incoming.has('incoming/runBroken'), '自己的空目录被 trap 的 rmdir 收掉（不留残骸）')
}

// ══════════════════════════════════════════════════════════════════
group('5. 同 runId 第二次：FATAL run_exists，已有残骸逐字不动')
{
  const remote = new FakeRemote()
  const residue = new Map([
    ['left.md.tmp', Buffer.from('上次断线的半截\n', 'utf8')],
    ['.plan', Buffer.from('upload\tleft.md\t-\t/srv/x\n', 'utf8')],
  ])
  remote.incoming.set('incoming/runDup', residue)
  const before = remote.listingOf('incoming/runDup')
  const beforeBytes = new Map([...residue].map(([k, v]) => [k, sha(v)]))

  const script = buildUploadScript({ remotePath: REMOTE_PATH, stateDir: '/srv/.s', runId: 'runDup' })
  const { buffer } = encodeUploadBatch({
    items: [{ name: 'new.md', action: 'upload', content: Buffer.from('新正文\n', 'utf8') }],
  })
  const session = remote.begin(script, buffer)
  ok(session.fatal === 'run_exists', '第二次用同一个 runId → `FATAL run_exists`', String(session.fatal))
  const parsed = parseUploadOutput(session.settled.stdout)
  ok(parsed.fatal?.code === 'run_exists', '解析器把 run_exists 带回来（不是 mkdir_incoming）', String(parsed.fatal?.code))
  ok(parsed.done === false, 'run_exists 没有 DONE（什么都没做）')
  ok(remote.listingOf('incoming/runDup').join(',') === before.join(','), '残骸的文件清单逐字不变', remote.listingOf('incoming/runDup').join(','))
  const afterBytes = new Map([...remote.incoming.get('incoming/runDup')].map(([k, v]) => [k, sha(v)]))
  ok([...beforeBytes].every(([k, v]) => afterBytes.get(k) === v), '残骸正文的 sha 逐条不变（既不删也不覆盖）')
  ok(remote.memory.size === 0, '记忆目录一个字节都没写')

  // 不同 runId 才谈隔离
  const other = remote.begin(buildUploadScript({ remotePath: REMOTE_PATH, stateDir: '/srv/.s', runId: 'runFresh' }), buffer)
  ok(other.fatal === null && other.incKey === 'incoming/runFresh', '换一个 runId 就正常进（不退化、不共用一个目录）')
  ok(remote.listingOf('incoming/runDup').length === 2, '新 run 的进入不影响 runDup 的残骸')
  other.settle()
}

/**
 * 父提交反向对照缺失时的判定（NB-7）：
 *   - `SAGE_MEM_REQUIRE_PARENT=1`：CI 主动承诺「有历史」，缺了就 FAIL；
 *   - 完整仓库（非浅克隆）里取不到父提交：真实回归，FAIL；
 *   - 浅克隆 / 无 git：环境缺失，醒目 WARN + skipped 计数，不误红。
 */
function parentAvailabilityVerdict({ requireParent, shallow }) {
  if (requireParent) return { fail: true, warn: true, reason: 'strict' }
  if (shallow === false) return { fail: true, warn: true, reason: 'missing_in_full_clone' }
  return { fail: false, warn: true, reason: 'shallow_or_no_git' }
}

// ══════════════════════════════════════════════════════════════════
group('6. 反向对照：父提交 5e5a635 的真实脚本，同一个假远端上会串线')
{
  /**
   * 把父提交的 `upload.js` 装进临时目录并 import —— 拿它**自己的** `buildUploadScript`，
   * 而不是在测试里手抄一段「类似于旧实现」的字符串。相对 import 重写成绝对 file URL。
   */
  async function loadParentUpload() {
    const src = execFileSync('git', ['show', `${PARENT_COMMIT}:lib/sync/upload.js`], {
      cwd: ROOT, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024,
    })
    const patched = src.replace(/from '(\.\/[^']+)'/g, (_m, rel) => `from '${pathToFileURL(join(ROOT, 'lib', 'sync', rel)).href}'`)
    const dir = await mkdtemp(join(tmpdir(), 'sage-old-'))
    roots.push(dir)
    const file = join(dir, 'parent-upload.mjs')
    writeFileSync(file, patched, 'utf8')
    return import(pathToFileURL(file).href)
  }

  let old = null
  let why = ''
  try {
    old = await loadParentUpload()
  } catch (err) {
    why = String(err?.message ?? err).slice(0, 120)
  }

  if (old === null) {
    parentDiffSkipped = true
    skip('父提交脚本可载入', why)
    const requireParent = process.env.SAGE_MEM_REQUIRE_PARENT === '1'
    let shallow = null
    try {
      shallow = execFileSync('git', ['rev-parse', '--is-shallow-repository'], {
        cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
      }).trim() === 'true'
    } catch {
      shallow = null
    }
    const verdict = parentAvailabilityVerdict({ requireParent, shallow })
    if (verdict.fail) {
      fail++
      console.log(verdict.reason === 'strict'
        ? '  FAIL 父提交反向对照缺失：SAGE_MEM_REQUIRE_PARENT=1 要求仓库里有 5e5a635 的历史'
        : '  FAIL 非浅克隆仓库里取不到父提交 5e5a635 —— 反向对照消失是真实回归，不是环境缺失')
    } else {
      console.log('  ⚠️ WARN 父提交反向对照被跳过（第 6 组）：' + why)
      console.log('  ⚠️ 本组证据缺失（不是通过）。浅克隆 / 无 git 默认不判红；'
        + 'CI 要强制它可复现，请 fetch 足够历史并设 SAGE_MEM_REQUIRE_PARENT=1')
    }
    ok(parentAvailabilityVerdict({ requireParent: true, shallow: true }).fail === true,
      '【NB-7】缺失判定真值表：strict 模式 → fail')
    ok(parentAvailabilityVerdict({ requireParent: false, shallow: false }).fail === true,
      '【NB-7】缺失判定真值表：非浅克隆却缺失 → fail（真实回归）')
    ok(parentAvailabilityVerdict({ requireParent: false, shallow: true }).fail === false,
      '【NB-7】缺失判定真值表：浅克隆默认 → 只 WARN，不误红')
    ok(parentAvailabilityVerdict({ requireParent: false, shallow: null }).fail === false,
      '【NB-7】缺失判定真值表：无 git 环境 → 只 WARN，不误红')
  } else {
    const oldScript = old.buildUploadScript({ remotePath: REMOTE_PATH, stateDir: '/srv/.sage-mem' })
    const shape = readShape(oldScript)
    ok(shape.shared === true, '父提交的 INC 是共享的 `$SD/incoming`', String(shape.inc))
    ok(shape.startupClean === true, '父提交启动时清全场 `$INC/*.tmp` `$INC/.plan`')
    ok(shape.perRun === false && shape.exclusiveMkdir === false, '父提交没有 per-run 目录，也没有排他 mkdir')
    ok(shape.runGate === false, '父提交没有 RUN 的运行期校验')
    ok(shape.bkPerRun === false, '父提交的备份目录不带 runId（同秒会撞）')

    // 同一个交错场景，喂旧脚本
    const remote = new FakeRemote()
    const bufA = encodeUploadBatch({ items: [{ name: 'a.md', action: 'upload', content: Buffer.from('A 的正文\n', 'utf8') }] }).buffer
    const bufB = encodeUploadBatch({ items: [{ name: 'b.md', action: 'upload', content: Buffer.from('B 的正文\n', 'utf8') }] }).buffer

    const sA = remote.begin(oldScript, bufA)
    ok(sA.fatal === null, '旧脚本：A 暂存成功')
    ok(remote.listingOf('incoming').includes('a.md.tmp'), '旧脚本：A 的 tmp 落在共享目录')
    const sB = remote.begin(oldScript, bufB)
    ok(sB.fatal === null, '旧脚本：B 也暂存「成功」')
    ok(!remote.listingOf('incoming').includes('a.md.tmp'),
      '【串线证据 1】B 一启动就把 A 的 tmp 清掉了', JSON.stringify(remote.listingOf('incoming')))
    ok(remote.listingOf('incoming').includes('.plan'),
      '【串线证据 2】共享目录里只剩一份 .plan（A 的那份被 B 的启动清扫换掉）')

    // A 的提交循环 re-open `$INC/.plan` —— 它读到的是 **B 的计划**
    const outA = sA.settle()
    const parsedA = parseUploadOutput(outA.stdout)
    ok(parsedA.files.has('b.md'), '【串线后果 A】A 提交时读到 B 的计划，把 B 的文件当成自己的提交',
      JSON.stringify([...parsedA.files.keys()]))
    ok(!parsedA.files.has('a.md'), '【串线后果 A】A 自己那条一条 OK 都没有')

    const outB = sB.settle()
    const parsedB = parseUploadOutput(outB.stdout)
    ok(parsedB.files.size === 0 && !remote.memory.has('a.md'),
      '【串线后果 B】A 提交时顺手删了共享 .plan，B 提交时一条 OK 都没有 → 客户端只能报 no_report',
      JSON.stringify({ files: [...parsedB.files.keys()], memory: [...remote.memory.keys()] }))
    ok(remote.memory.has('b.md'), '【串线后果 B】b.md 反而是被 A 那次提交写进去的')

    // 同一个场景在新实现上必须两条都成
    const remote2 = new FakeRemote()
    const newScript = buildUploadScript({ remotePath: REMOTE_PATH, stateDir: '/srv/.sage-mem', runId: 'runA' })
    const newScriptB = buildUploadScript({ remotePath: REMOTE_PATH, stateDir: '/srv/.sage-mem', runId: 'runB' })
    const nA = remote2.begin(newScript, bufA)
    const nB = remote2.begin(newScriptB, bufB)
    ok(remote2.listingOf('incoming/runA').includes('a.md.tmp'), '【对照】新实现：B 启动后 A 的 tmp 还在')
    nA.settle()
    nB.settle()
    ok(remote2.memory.has('a.md') && remote2.memory.has('b.md'), '【对照】新实现：两条都落地')
    ok(parseUploadOutput(remote2.sessions[0].settled.stdout).files.has('a.md'),
      '【对照】新实现：A 只提交自己的文件')
  }
}

// ══════════════════════════════════════════════════════════════════
group('7. 解析与结果映射：run_exists 走既有的 fatal 通道，不新增 stdout 前缀')
{
  const out = parseUploadOutput('FATAL run_exists\n')
  ok(out.fatal?.code === 'run_exists' && out.fatal?.detail === '', '`FATAL run_exists` 被解析（无细节）')
  ok(out.done === false && out.files.size === 0, '没有 DONE、没有文件结论')
  ok(!/run_exists/.test('OK upload a.md'), 'run_exists 不出现在任何 OK/CONFLICT/STALE 前缀里')

  const { CODES } = await import('../lib/shared/codes.js')
  ok(CODES.run_exists === 'run_exists', '`run_exists` 已登记进 lib/shared/codes.js')
  ok(CODES.mkdir_incoming === undefined, '`mkdir_incoming` 不是业务码（它是远端 FATAL 文本，不进清单）')
  ok(CODES.run_id_invalid === undefined,
    '`run_id_invalid` 同属远端 FATAL 文本、且是 API 不可达的防御分支，不登记业务码')

  // 失败路径不回归：FATAL / STALE / CONFLICT / DONE_PARTIAL 在有 runId 时语义不变
  const remote = new FakeRemote({ memory: { 'stale.md': 'changed\n' } })
  const script = buildUploadScript({ remotePath: REMOTE_PATH, stateDir: '/srv/.s', runId: 'runFail' })
  const { buffer } = encodeUploadBatch({
    items: [
      { name: 'stale.md', action: 'overwrite', content: Buffer.from('mine\n', 'utf8'), expect: sha('other\n') },
      { name: 'dup.md', action: 'upload', content: Buffer.from('x\n', 'utf8') },
    ],
  })
  remote.memory.set('dup.md', Buffer.from('already\n', 'utf8'))
  const s = remote.begin(script, buffer)
  ok(s.fatal === null, '暂存段通过（sha 对得上）')
  const res = parseUploadOutput(s.settle().stdout)
  ok(res.files.get('stale.md')?.status === 'stale_remote', 'STALE 语义不变')
  ok(res.files.get('dup.md')?.status === 'conflict', 'CONFLICT 语义不变')
  ok(res.partial === true && res.done === true, '有失败 → DONE_PARTIAL，仍然有 DONE')
  ok(res.stamp === TS, 'DONE 戳仍是纯时间戳', String(res.stamp))
  ok(remote.memory.get('stale.md').toString('utf8') === 'changed\n', 'STALE 那条一个字都没写')
  ok(remote.backups.size === 0, 'STALE 不产生备份')
}

// ══════════════════════════════════════════════════════════════════
group('8. 两个调用方（push / resolve）都传 runId，且支持注入')
{
  const remote = new FakeRemote()
  const world = await makeWorld({ remote, memory: { 'p.md': '推我\n' } })
  const p = world.push({ apply: true, confirm: true, deps: { runId: 'runInjected' } })
  await waitPending(world, 1)
  ok(world.commands.length === 1, 'push 发了一次上行')
  ok(readShape(world.commands[0]).run === 'runInjected', 'push 把注入的 runId 传到了脚本里', String(readShape(world.commands[0]).run))
  ok(readShape(world.commands[0]).perRun === true, 'push 走的是 per-run 形状')
  world.pending[0].resolve()
  const out = await p
  ok(out.ok === true, '这次推送成功')

  // 不注入时：两次推送各自现生成（不共用目录）
  const remote2 = new FakeRemote()
  const w1 = await makeWorld({ remote: remote2, memory: { 'x.md': 'x\n' } })
  const w2 = await makeWorld({ remote: remote2, memory: { 'y.md': 'y\n' } })
  const q1 = w1.push({ apply: true, confirm: true })
  await waitPending(w1, 1)
  const q2 = w2.push({ apply: true, confirm: true })
  await waitPending(w2, 1)
  const run1 = readShape(w1.commands[0]).run
  const run2 = readShape(w2.commands[0]).run
  ok(run1 !== null && run2 !== null && run1 !== run2,
    '不注入 runId 的两次推送，默认值不同（忘传也不会退回共享目录）', `${run1} / ${run2}`)
  ok(w1.pending[0].incKey !== w2.pending[0].incKey, '两个 run 的暂存目录不同')
  w1.pending[0].resolve()
  w2.pending[0].resolve()
  await Promise.all([q1, q2])

  // resolve.js：留本地那条路也要传
  const { resolveSyncConflict } = await import('../lib/sync/resolve.js')
  const seen = []
  const res = await resolveSyncConflict({
    id: 'rec-1',
    choice: 'local',
    memoryDir: world.memoryDir,
    stateRoot: world.stateRoot,
    deps: {
      readConflict: async () => ({
        ok: true,
        record: {
          id: 'rec-1', status: 'open', origin: 'sync', file: 'a.md', host: HOST,
          remotePath: REMOTE_PATH, actualVersion: sha('remote\n'),
        },
      }),
      // 探针：记录参数后立刻中断（不关心后续步骤）
      buildUploadCommand: (args) => {
        seen.push(args)
        throw new Error('probe-stop')
      },
      runId: 'runResolve',
    },
  })
  ok(seen.length === 1, 'resolve 调了一次 buildUploadCommand', String(seen.length))
  ok(seen[0]?.runId === 'runResolve', 'resolve 把注入的 runId 传下去了', JSON.stringify(seen[0]))
  ok(seen[0]?.remotePath === REMOTE_PATH && typeof seen[0]?.stateDir === 'string',
    'resolve 仍然传 remotePath / stateDir（原有字段没丢）')
  ok(res.ok === false && res.code === 'invalid', '探针抛出后按 invalid 收（原有失败通道没变）', String(res.code))
}

// ══════════════════════════════════════════════════════════════════
group('9. 可选：真 shell 冒烟（找不到 POSIX shell 就 SKIP，绝不算通过）')
{
  const candidates = []
  if (process.env.SAGE_MEM_TEST_SH) candidates.push([process.env.SAGE_MEM_TEST_SH, []])
  candidates.push(['sh', []], ['dash', []], ['bash', []], ['wsl', ['sh']])

  let use = null
  for (const [bin, pre] of candidates) {
    const probe = spawnSync(bin, [...pre, '-c', 'printf ok'], { encoding: 'utf8', timeout: 5000 })
    if (probe?.status === 0 && String(probe.stdout).trim() === 'ok') { use = [bin, pre]; break }
  }

  if (use === null) {
    skip('真 shell 执行 buildUploadScript 的输出', '本机没有可用 POSIX shell（无 sh / WSL 未启用）')
    skip('真 shell 上验证 trap / rmdir / 排他 mkdir', '同上 —— 本报告按「未验证」登记')
  } else {
    const [bin, pre] = use
    const dir = await mkdtemp(join(tmpdir(), 'sage-sh-'))
    roots.push(dir)
    const remoteRoot = join(dir, 'remote').replace(/\\/g, '/')
    await mkdir(join(remoteRoot, 'memory'), { recursive: true })
    await mkdir(join(remoteRoot, '.sage-mem'), { recursive: true })
    if (!/^[A-Za-z]:/.test(remoteRoot)) {
      skip('真 shell 路径转换', `临时目录不是 POSIX 形态：${remoteRoot}`)
    } else {
      const { buffer } = encodeUploadBatch({
        items: [{ name: 'shell.md', action: 'upload', content: Buffer.from('shell 正文\n', 'utf8') }],
      })
      const script = buildUploadScript({ remotePath: remoteRoot, stateDir: `${remoteRoot}/.sage-mem`, runId: 'runShell1' })
      const run = spawnSync(bin, [...pre, '-c', script], { input: buffer, encoding: 'utf8', timeout: 20000 })
      const parsed = parseUploadOutput(run.stdout)
      ok(parsed.fatal === null, '脚本没有 FATAL', String(run.stdout).slice(0, 200))
      ok(parsed.files.get('shell.md')?.status === 'uploaded', '真 shell 上 OK upload')
      ok(existsSync(join(remoteRoot, 'memory', 'shell.md')), '文件真的落地了')
      ok(!existsSync(join(remoteRoot, '.sage-mem', 'incoming', 'runShell1')), '暂存目录被 rmdir（trap 也没留残骸）')
      ok(!existsSync(join(remoteRoot, '.sage-mem', 'incoming', 'shell.md.tmp')), '没有残留 .tmp')
    }
  }
}

await cleanup()
console.log(`\n结果：${pass} passed, ${fail} failed, ${skipped} skipped`)
if (skipped > 0) {
  console.log(`⚠️ 注意：有 ${skipped} 项 SKIP —— SKIP 不计入 passed，也不等于验证通过。`)
  if (parentDiffSkipped) {
    console.log('⚠️ 其中包含父提交反向对照缺失（第 6 组 WARN）：CI 可 fetch 足够历史后设 '
      + 'SAGE_MEM_REQUIRE_PARENT=1 让它不可跳过；浅克隆默认不判红，但报告必须写明。')
  }
  if (skipped > (parentDiffSkipped ? 1 : 0) + 1) {
    console.log('⚠️ 其余 SKIP 见上（多为本机没有 POSIX sh 的可选真 shell 组，未验证不等于通过）。')
  }
}
process.exit(fail ? 1 : 0)
