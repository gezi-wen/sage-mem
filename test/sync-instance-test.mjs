#!/usr/bin/env node
/**
 * sync-instance-test.mjs — 3.0.0 跨设备推送的**设备身份**（`instance.js`）与**信任侧基线**
 * （`base.js` 的 `push-baseline.json` 那一节）。
 *
 * 这两件事是同一条链的两端，所以放在一份里：
 *   - 身份文件回答「这台库是不是上次那台」—— 它一旦被悄悄重建，所有记得这台设备的机器
 *     全部退回「需要确认」，而那次确认本来是可以避免的（`instance.js` 的设计约束 1 与 4）；
 *   - 推送基线回答「我确认过这条远程没有」—— 它做错的方向只有一个是危险的：**该问的时候不问**。
 *
 * 所以这里的断言分两类，密度都高于平均：
 *   ① **落盘字节**（`readFileSync` 比对，不只看返回值 —— 返回值说「写了」不等于磁盘上是那个样）；
 *   ② **抛错而不降级**（远端连不上 ≠ 远端不是 sage-mem 库，混在一起会指错方向）。
 *
 * 断言一律写成「读空对象也照样给出 FAIL 行」的形状（`?.` / `?? {}`）：
 * 实现被改坏时要看到一条红字说清坏在哪，而不是一串 TypeError 栈 —— 后者在 `run.mjs` 里
 * 只表现为「没有汇总行」，排错的人还得自己回去读栈。
 *
 * `readRemoteInstance` 一律注入假执行器，**不起真 ssh**：这一份在任何机器上都该是零网络。
 *
 * 用法: node test/sync-instance-test.mjs
 */
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import {
  PUSH_BASE_VERSION,
  pushBasePathOf,
  readConfirmedRemote,
  readPushBaseline,
  rememberConfirmedRemote,
  remoteKeyOf,
} from '../lib/sync/base.js'
import { INSTANCE_VERSION, buildGateCommand, parseInstanceJson, remoteStateDirOf } from '../lib/sync/gate.js'
import {
  ensureLocalInstance,
  instancePathOf,
  readLocalInstance,
  readRemoteInstance,
} from '../lib/sync/instance.js'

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
async function cleanup() {
  for (const dir of roots) await rm(dir, { recursive: true, force: true })
}
/** 空沙箱目录（mkdtemp 建出来就是空的 —— 正好当「什么都没写过的状态根」）。 */
async function sandbox(prefix = 'sage-instance-') {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  roots.push(dir)
  return dir
}
/** 读一份 JSON，读不出来就给空对象 —— 让断言去红，而不是让测试崩在 JSON.parse 上。 */
function readJsonSafe(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return {} }
}
/** 基线里的 remotes（任何形状都给数组）。 */
function remotesOf(base) {
  return Array.isArray(base?.remotes) ? base.remotes : []
}
function firstRemoteOf(base) {
  return remotesOf(base)[0] ?? {}
}

/** 一条合格的 instance.json（文本形态，断言「逐字读回」时要用原文比）。 */
const GOOD_JSON = JSON.stringify({
  instanceVersion: INSTANCE_VERSION,
  deviceId: '8f3a2c1e',
  deviceLabel: 'my-server',
  createdAt: '2026-12-05T13:20:00.000Z',
})

/**
 * 假的 ssh 执行器：记下每次调用的参数，回一段固定输出。
 *
 * @param {{stdout?: string, stderr?: string}|Error} reply
 */
function fakeRun(reply) {
  const calls = []
  const run = async (arg) => {
    calls.push(arg)
    if (reply instanceof Error) throw reply
    return { stdout: reply.stdout ?? '', stderr: reply.stderr ?? '' }
  }
  return { run, calls }
}

// ── A1. instancePathOf ─────────────────────────────────────────────
group('A1. instancePathOf：身份文件在状态根里，不在记忆目录里')
{
  const stateRoot = await sandbox()
  const p = instancePathOf(stateRoot)
  ok(p === join(stateRoot, 'instance.json'), '就是 <状态根>/instance.json', p)
  ok(basename(p) === 'instance.json', '文件名固定（门禁那条 ssh 命令写死了这个名字）')
  ok(dirname(p) === stateRoot, '直接挂在状态根下，不嵌套（换一层远端就找不到）')
  ok(instancePathOf(join(stateRoot, 'other')) !== p, '状态根不同则路径不同（每台机器各一份）')
  ok(!existsSync(p), '仅仅是算路径，不落盘')
}

// ── A2. readLocalInstance ──────────────────────────────────────────
group('A2. readLocalInstance：读不出来就说读不出来')
{
  const empty = await sandbox()
  const missing = await readLocalInstance(empty)
  ok(missing.ok === false, '文件不存在 → ok:false')
  ok(missing.error === 'missing', 'error 是 missing（调用方靠它决定「可以建」）', String(missing.error))
  ok(!existsSync(instancePathOf(empty)), '读不创建文件（创建是 ensureLocalInstance 的事）')

  const badJsonRoot = await sandbox()
  await writeFile(instancePathOf(badJsonRoot), '{oops', 'utf8')
  const badJson = await readLocalInstance(badJsonRoot)
  ok(badJson.ok === false, '坏 JSON → ok:false')
  ok(badJson.error === 'bad_json', 'error 是 bad_json', String(badJson.error))
  ok(readFileSync(instancePathOf(badJsonRoot), 'utf8') === '{oops', '读坏了也不改文件（一个字节都不动）')

  // 「透传 parseInstanceJson 的判据」：测试不自己编错误码，直接跟纯函数对表。
  const cases = [
    ['deviceId 不合法', JSON.stringify({ instanceVersion: INSTANCE_VERSION, deviceId: 'nope' }), 'bad_device_id'],
    ['缺 deviceId', JSON.stringify({ instanceVersion: INSTANCE_VERSION }), 'bad_device_id'],
    ['未来版本', JSON.stringify({ instanceVersion: INSTANCE_VERSION + 1, deviceId: '8f3a2c1e' }), 'bad_version'],
    ['JSON 数组', '[]', 'not_object'],
    ['纯空白', '   \n ', 'empty'],
  ]
  for (const [label, text, expect] of cases) {
    const root = await sandbox()
    await writeFile(instancePathOf(root), text, 'utf8')
    const got = await readLocalInstance(root)
    ok(got.ok === false && got.error === expect, `${label} → ${expect}`, String(got.error))
    ok(got.error === parseInstanceJson(text).error, `${label} 的 error 是 parseInstanceJson 透传的`)
  }

  const goodRoot = await sandbox()
  await writeFile(instancePathOf(goodRoot), GOOD_JSON, 'utf8')
  const good = await readLocalInstance(goodRoot)
  const inst = good.instance ?? {}
  ok(good.ok === true, '合格文件 → ok:true')
  ok(inst.deviceId === '8f3a2c1e', 'deviceId 读得回来', String(inst.deviceId))
  ok(inst.deviceLabel === 'my-server', 'deviceLabel 读得回来', String(inst.deviceLabel))
  ok(inst.instanceVersion === INSTANCE_VERSION, 'instanceVersion 读得回来', String(inst.instanceVersion))
  ok(inst.createdAt === '2026-12-05T13:20:00.000Z', 'createdAt 原样读回', String(inst.createdAt))
  ok(!('error' in good), '成功时没有 error 字段残留')
}

// ── A3. ensureLocalInstance ────────────────────────────────────────
group('A3. ensureLocalInstance：第一次建、此后一字不改')
{
  const stateRoot = await sandbox()
  const first = await ensureLocalInstance(stateRoot)
  const firstInst = first.instance ?? {}
  ok(first.ok === true, '空目录里调用 → ok:true')
  ok(first.created === true, 'created 是 true（这是第一次建）')

  // 不信返回值：磁盘上真的多了一个文件，且内容就是它说的那份。
  const p = instancePathOf(stateRoot)
  ok(existsSync(p), '磁盘上真的出现了 instance.json')
  const text = await readFile(p, 'utf8')
  const onDisk = readJsonSafe(p)
  ok(JSON.stringify(onDisk) === JSON.stringify(first.instance), '落盘内容与返回的 instance 一致')
  ok(text.endsWith('\n'), '文件以换行结尾（人手工改的时候不会咬到末行）')

  ok(onDisk.instanceVersion === INSTANCE_VERSION, 'instanceVersion 是当前版本', String(onDisk.instanceVersion))
  ok(/^[0-9a-f]{8}$/.test(String(onDisk.deviceId)), 'deviceId 是 8 位小写 hex', String(onDisk.deviceId))
  ok(parseInstanceJson(text).ok === true, '写出来的东西自己就能过门禁的判据（否则别的机器读它必坏）')
  ok(typeof onDisk.deviceLabel === 'string' && onDisk.deviceLabel.trim() !== '', 'deviceLabel 非空')
  ok(Number.isFinite(Date.parse(onDisk.createdAt)), 'createdAt 能被 Date.parse 解析', String(onDisk.createdAt))

  // 【最关键的一条】再调一次：不重建，id 一个字都不许变。
  const bytesBefore = readFileSync(p)
  const second = await ensureLocalInstance(stateRoot)
  ok(second.created === false, '第二次调用 created 是 false')
  ok(second.ok === true, '第二次调用 ok 是 true')
  ok(second.instance?.deviceId === firstInst.deviceId, 'deviceId 与第一次完全相同（变了 = 所有机器退回「要确认」）',
    `${firstInst.deviceId} → ${second.instance?.deviceId}`)
  ok(readFileSync(p).equals(bytesBefore), '第二次调用一个字节都没重写（幂等是字节级的）')
}

group('A4. ensureLocalInstance：deviceLabel 的取值口径')
{
  const labelled = await sandbox()
  const withLabel = await ensureLocalInstance(labelled, { label: 'my-box' })
  ok(withLabel.instance?.deviceLabel === 'my-box', "传 label: 'my-box' → deviceLabel 就是它",
    String(withLabel.instance?.deviceLabel))
  ok(readJsonSafe(instancePathOf(labelled)).deviceLabel === 'my-box', '落盘的也是 my-box')

  const spaced = await sandbox()
  const withSpace = await ensureLocalInstance(spaced, { label: '  my-box  ' })
  ok(withSpace.instance?.deviceLabel === 'my-box', '两端空白被 trim 掉', String(withSpace.instance?.deviceLabel))

  const defaulted = await sandbox()
  const noLabel = await ensureLocalInstance(defaulted)
  ok(noLabel.instance?.deviceLabel === hostname(), '不传 label → 等于 os.hostname()',
    `${noLabel.instance?.deviceLabel} vs ${hostname()}`)

  const blanked = await sandbox()
  const blank = await ensureLocalInstance(blanked, { label: '   ' })
  ok(blank.instance?.deviceLabel === hostname(), '纯空白的 label 也回落到 hostname（不留空标签给报告）',
    String(blank.instance?.deviceLabel))

  const fixed = await sandbox()
  const at = '2026-12-05T13:20:00.000Z'
  const withAt = await ensureLocalInstance(fixed, { at })
  ok(withAt.instance?.createdAt === at, '传 at 时凝固成那一刻（测试与可复现报告都要这个口子）',
    String(withAt.instance?.createdAt))
}

group('A5. ensureLocalInstance：坏文件不覆盖（要人看见，不许悄悄换一份新身份）')
{
  const broken = await sandbox()
  const p = instancePathOf(broken)
  const BROKEN = '{oops'
  await writeFile(p, BROKEN, 'utf8')
  const out = await ensureLocalInstance(broken)
  ok(out.ok === false, '坏 JSON → ok:false')
  ok(out.created === false, '也没有偷偷建一份')
  ok(out.error === 'bad_json', 'error 说明是 bad_json（不是 missing，所以不建）', String(out.error))
  ok(readFileSync(p).equals(Buffer.from(BROKEN, 'utf8')), '磁盘上那串坏内容逐字节没变',
    JSON.stringify(readFileSync(p, 'utf8')))
  ok(!existsSync(`${p}.tmp`), '没留下临时文件（写失败也不留垃圾）')

  // 未来版本同理：它可能是更新版本的 sage-mem 写的，我们读不懂不代表可以抹掉它。
  const future = await sandbox()
  const pf = instancePathOf(future)
  const FUTURE = JSON.stringify({ instanceVersion: INSTANCE_VERSION + 1, deviceId: 'deadbeef' })
  await writeFile(pf, FUTURE, 'utf8')
  const futureOut = await ensureLocalInstance(future)
  ok(futureOut.ok === false && futureOut.error === 'bad_version', '未来版本 → ok:false / bad_version',
    String(futureOut.error))
  ok(readFileSync(pf).equals(Buffer.from(FUTURE, 'utf8')), '未来版本的文件也没被覆盖')

  // 反向对照：同一个坏文件被修好之后，立刻就能正常建（坏文件只拦这一次，不长期污染）。
  await writeFile(pf, GOOD_JSON, 'utf8')
  const repaired = await ensureLocalInstance(future)
  ok(repaired.ok === true && repaired.created === false, '修好之后不重建，直接读它（created false）',
    `${repaired.ok} / ${repaired.created}`)
  ok(repaired.instance?.deviceId === '8f3a2c1e', '读回的是修好的那份身份', String(repaired.instance?.deviceId))
}

// ── A6. readRemoteInstance ────────────────────────────────────────
group('A6. readRemoteInstance：主机名与命令在两处被守住')
{
  for (const [label, host] of [
    ['空串', ''],
    ['只有空白', '   '],
    ['undefined', undefined],
    ['含空格', 'grey cloud'],
    ['含换行', 'grey\ncloud'],
    ['含回车', 'grey\rcloud'],
    ['含制表符', 'grey\tcloud'],
    ['以 - 开头（选项注入）', '-oProxyCommand=calc'],
    ['以 -- 开头', '--help'],
    ['含 NUL', 'grey\0cloud'],
    ['含 DEL', 'grey\u007fcloud'],
    ['含 shell 元字符', 'grey;rm'],
    ['超长（>255）', 'a'.repeat(256)],
  ]) {
    const { run, calls } = fakeRun({ stdout: 'NO_STATE\n' })
    const err = await rejects(() => readRemoteInstance({ host, remotePath: '~/mem', run }))
    ok(err !== null, `host ${label} → 抛错`)
    ok(String(err?.message ?? '').includes('主机'), `host ${label} 的错误文案点的是主机`, String(err?.message))
    ok(calls.length === 0, `host ${label} 时一次 ssh 都没发出去`)
  }

  // 命令里必须带状态目录 —— 否则远端探到的不是 sage-mem 的东西。
  const { run, calls } = fakeRun({ stdout: 'NO_STATE\n' })
  let out = null
  let probeErr = null
  try {
    out = await readRemoteInstance({ host: '  my-server  ', remotePath: '~/mem', run })
  } catch (err) {
    probeErr = err
  }
  ok(probeErr === null, 'host 两端空白被 trim 之后放行（不误判成非法主机名）', String(probeErr?.message))
  ok(calls.length === 1, '一次 ssh 同时问完两条硬闸（不为门禁多花一次往返）', String(calls.length))
  ok(String(calls[0]?.command ?? '').includes('.sage-mem'), '命令里带了状态目录（.sage-mem）', String(calls[0]?.command))
  ok(calls[0]?.command === buildGateCommand('~/mem'), '命令就是 buildGateCommand 的产物（判据只此一份）')
  ok(calls[0]?.host === 'my-server', 'host 两端空白被 trim 之后再交给执行器', String(calls[0]?.host))
  ok(out?.stateDir === remoteStateDirOf('~/mem'), '回执带上 stateDir（报告里要指名哪个目录）', String(out?.stateDir))
  ok(out?.stateDir === '~/.sage-mem', 'stateDir 是记忆目录的兄弟（POSIX 口径）', String(out?.stateDir))

  // 合法 user@host 与 Tailscale 名称不能被新判据误杀。
  const atRun = fakeRun({ stdout: 'NO_STATE\n' })
  const atOut = await readRemoteInstance({ host: 'ubuntu@my-server', remotePath: '~/mem', run: atRun.run })
  ok(atOut?.hasStateDir === false && atRun.calls[0]?.host === 'ubuntu@my-server',
    '合法 user@host 原样交给执行器', String(atRun.calls[0]?.host))
  const tsRun = fakeRun({ stdout: 'NO_STATE\n' })
  await readRemoteInstance({ host: 'my-server.tail1234.ts.net', remotePath: '~/mem', run: tsRun.run })
  ok(tsRun.calls[0]?.host === 'my-server.tail1234.ts.net', 'Tailscale MagicDNS 名称原样交给执行器')

  const relPath = fakeRun({ stdout: 'NO_STATE\n' })
  const badPath = await rejects(() => readRemoteInstance({
    host: 'my-server', remotePath: 'memory', run: relPath.run,
  }))
  ok(badPath !== null, '相对路径的远端记忆目录直接抛错（会随登录目录漂移）')
  ok(relPath.calls.length === 0, '路径不合法时也没有发出去一条命令')
}

group('A7. readRemoteInstance：三行式输出的三条分支')
{
  const noState = await readRemoteInstance({
    host: 'my-server', remotePath: '~/mem', run: fakeRun({ stdout: 'NO_STATE\n' }).run,
  })
  ok(noState?.hasStateDir === false, 'NO_STATE → hasStateDir false')
  ok(noState?.instanceText === null, 'NO_STATE → 没有正文')
  ok(noState?.status === 'no_state', 'status 是 no_state', String(noState?.status))

  const noInst = await readRemoteInstance({
    host: 'my-server', remotePath: '~/mem', run: fakeRun({ stdout: 'STATE\nNO_INSTANCE\n' }).run,
  })
  ok(noInst?.hasStateDir === true, 'STATE + NO_INSTANCE → hasStateDir true')
  ok(noInst?.instanceText === null, 'STATE + NO_INSTANCE → 没有正文')
  ok(noInst?.status === 'no_instance', 'status 是 no_instance', String(noInst?.status))

  const withBody = await readRemoteInstance({
    host: 'my-server', remotePath: '~/mem', run: fakeRun({ stdout: `STATE\nINSTANCE\n${GOOD_JSON}\n` }).run,
  })
  ok(withBody?.status === 'ok', 'STATE + INSTANCE → status ok', String(withBody?.status))
  ok(withBody?.instanceText === GOOD_JSON, '正文逐字等于 JSON（多了少了都不是同一份身份）',
    JSON.stringify(withBody?.instanceText))
  ok(withBody?.hasStateDir === true, 'hasStateDir 为 true')
  ok(parseInstanceJson(withBody?.instanceText).ok === true, '取回来的正文能直接喂给 parseInstanceJson')
  ok(withBody?.stateDir === '~/.sage-mem', '每一条分支都带 stateDir（回执形状固定）', String(withBody?.stateDir))

  const crlf = await readRemoteInstance({
    host: 'my-server', remotePath: '~/mem', run: fakeRun({ stdout: `STATE\r\nINSTANCE\r\n${GOOD_JSON}\r\n` }).run,
  })
  ok(crlf?.instanceText === GOOD_JSON, 'CRLF 的 ssh 客户端输出也能逐字取回', JSON.stringify(crlf?.instanceText))
}

group('A8. readRemoteInstance：失败一律抛错，不许降级成「不是 sage-mem 库」')
{
  // 这一条最值钱：空 stdout + 非空 stderr 是「远端 shell 起不来」，
  // 与「那台机器不是 sage-mem 库」是两件完全不同的事（处置方向也不同）。
  const STDERR = 'cd: No such file or directory'
  const shellDead = await rejects(() => readRemoteInstance({
    host: 'my-server', remotePath: '~/mem', run: fakeRun({ stdout: '', stderr: `${STDERR}\n` }).run,
  }))
  ok(shellDead !== null, '空 stdout + 非空 stderr → 抛错')
  ok(String(shellDead?.message ?? '').includes(STDERR), '错误消息带上那段 stderr（人能照着修）',
    String(shellDead?.message))
  ok(!String(shellDead?.message ?? '').includes('no_state'), '没有把它读成 no_state')

  const garbage = await rejects(() => readRemoteInstance({
    host: 'my-server', remotePath: '~/mem', run: fakeRun({ stdout: 'garbage\n' }).run,
  }))
  ok(garbage !== null, '第一行读不懂 → 抛错')
  ok(String(garbage?.message ?? '').includes('读不懂'), '错误文案说清了是输出读不懂', String(garbage?.message))

  const halfOutput = await rejects(() => readRemoteInstance({
    host: 'my-server', remotePath: '~/mem', run: fakeRun({ stdout: 'STATE\n' }).run,
  }))
  ok(halfOutput !== null, '只有 STATE 没有第二行 → 抛错（半截输出不能当结论）')

  const timedOutErr = new Error('ssh: connect timeout')
  timedOutErr.timedOut = true
  const timedOut = await rejects(() => readRemoteInstance({
    host: 'my-server', remotePath: '~/mem', timeoutMs: 1234, run: fakeRun(timedOutErr).run,
  }))
  ok(timedOut !== null, '执行器报超时 → 抛错')
  ok(String(timedOut?.message ?? '').includes('超时'), '错误消息点明是超时', String(timedOut?.message))
  ok(String(timedOut?.message ?? '').includes('1234'), '带上本次的 timeoutMs（排错要看是哪个数）',
    String(timedOut?.message))
  ok(String(timedOut?.message ?? '').includes('my-server'), '带上主机名（多机时才知道是哪条）')

  const rawErr = new Error('network unreachable')
  const unreachable = await rejects(() => readRemoteInstance({
    host: 'my-server', remotePath: '~/mem', run: fakeRun(rawErr).run,
  }))
  ok(unreachable !== null && String(unreachable.message).includes('network unreachable'),
    '执行器抛普通错误时也抛，且保留原文', String(unreachable?.message))
}

// ── B1. remoteKeyOf ───────────────────────────────────────────────
group('B1. remoteKeyOf：比较与存储走同一个归一（否则 ~/mem 与 ~/mem/ 是两个远端）')
{
  const a = remoteKeyOf('  my-server  ', '  ~/mem/  ')
  ok(a.host === 'my-server', 'host 两端 trim', JSON.stringify(a.host))
  ok(a.remotePath === '~/mem', 'remotePath 两端 trim 且去掉结尾斜杠', JSON.stringify(a.remotePath))
  ok(remoteKeyOf('my-server', '~/mem').remotePath === remoteKeyOf('my-server', '~/mem/').remotePath,
    '~/mem/ 与 ~/mem 归一成同一个远端')
  ok(remoteKeyOf('my-server', '~/mem///').remotePath === '~/mem', '多个结尾斜杠一起去掉')
  ok(remoteKeyOf('MyServer', '~/mem').host === 'MyServer', 'host 不改大小写（SSH 别名是大小写敏感的）')
  ok(remoteKeyOf('/srv/mem').remotePath === '', '缺 remotePath → 空串（调用方据此拒绝）')
  ok(remoteKeyOf().host === '', '无参调用不炸，给空串（不是 undefined）')
  ok(remoteKeyOf('my-server', '/').remotePath === '', '只有斜杠的 remotePath 归一成空串')
}

// ── B2. readPushBaseline ──────────────────────────────────────────
group('B2. readPushBaseline：读不出来就是「没确认过」（宁可多问一次，也不误放行）')
{
  const emptyRoot = await sandbox()
  const none = await readPushBaseline(emptyRoot)
  ok(none.version === PUSH_BASE_VERSION, '没有文件时 version 是当前版本', String(none?.version))
  ok(Array.isArray(none.remotes) && none.remotes.length === 0, '没有文件时 remotes 是空数组',
    JSON.stringify(none?.remotes))
  ok(!existsSync(pushBasePathOf(emptyRoot)), '读不创建文件')

  /** 写一份 push-baseline.json（手工造各种坏形状）。 */
  async function seed(body) {
    const root = await sandbox()
    await mkdir(join(root, 'sync'), { recursive: true })
    await writeFile(pushBasePathOf(root), typeof body === 'string' ? body : JSON.stringify(body), 'utf8')
    return root
  }

  const badJson = await readPushBaseline(await seed('{oops'))
  ok(remotesOf(badJson).length === 0 && badJson.version === PUSH_BASE_VERSION, '坏 JSON → 空表（不抛）')

  const oldVersion = await readPushBaseline(await seed({ version: PUSH_BASE_VERSION + 1, remotes: [] }))
  ok(remotesOf(oldVersion).length === 0, '版本不是当前版本 → 空表（旧结构不猜）')

  const noVersion = await readPushBaseline(await seed({ remotes: [{ host: 'my-server', remotePath: '~/mem' }] }))
  ok(remotesOf(noVersion).length === 0, '缺 version → 空表（不能凭一条记录的形状就当它可信）')

  const notArray = await readPushBaseline(await seed({ version: PUSH_BASE_VERSION, remotes: 'nope' }))
  ok(remotesOf(notArray).length === 0, 'remotes 不是数组 → 空表', JSON.stringify(notArray?.remotes))

  const nullBody = await readPushBaseline(await seed('null'))
  ok(remotesOf(nullBody).length === 0, 'JSON null → 空表')

  const full = await readPushBaseline(await seed({
    version: PUSH_BASE_VERSION,
    remotes: [{
      host: ' my-server ', remotePath: '~/mem/', deviceId: ' 8F3A2C1E ', confirmedAt: '2026-12-05T13:20:00.000Z',
    }],
  }))
  const one = firstRemoteOf(full)
  ok(remotesOf(full).length === 1, '一条合格记录读得回来', String(remotesOf(full).length))
  ok(one.host === 'my-server' && one.remotePath === '~/mem', '读的时候也归一（两侧都生效）',
    `${one.host} / ${one.remotePath}`)
  ok(one.deviceId === '8f3a2c1e', 'deviceId 归一小写', String(one.deviceId))
  ok(one.confirmedAt === '2026-12-05T13:20:00.000Z', 'confirmedAt 原样读出', String(one.confirmedAt))

  const partial = await readPushBaseline(await seed({
    version: PUSH_BASE_VERSION,
    remotes: [
      { host: '', remotePath: '~/mem' },
      { host: 'my-server', remotePath: '' },
      { host: 'my-server', remotePath: '~/mem' },
      'nope',
      null,
    ],
  }))
  const kept = firstRemoteOf(partial)
  ok(remotesOf(partial).length === 1, '无从匹配的条目（空 host / 空路径 / 非对象）被丢掉',
    String(remotesOf(partial).length))
  ok(kept.deviceId === '', '缺 deviceId → 空串（不是 undefined）', String(kept.deviceId))
  ok(kept.confirmedAt === null, '缺 confirmedAt → null', String(kept.confirmedAt))
}

// ── B3. rememberConfirmedRemote ───────────────────────────────────
group('B3. rememberConfirmedRemote：落盘结构与幂等')
{
  const AT1 = '2026-12-05T13:20:00.000Z'
  const AT2 = '2026-12-06T09:00:00.000Z'

  const root = await sandbox()
  const payload = await rememberConfirmedRemote(root, {
    host: 'my-server', remotePath: '~/mem', deviceId: '8f3a2c1e', at: AT1,
  })

  const p = pushBasePathOf(root)
  ok(existsSync(p), '真的落盘了 push-baseline.json')
  const text = await readFile(p, 'utf8')
  const onDisk = readJsonSafe(p)
  ok(onDisk.version === PUSH_BASE_VERSION, 'version 是当前版本', String(onDisk.version))
  ok(Array.isArray(onDisk.remotes) && onDisk.remotes.length === 1, 'remotes 是只有一个元素的数组',
    JSON.stringify(onDisk.remotes))
  ok(JSON.stringify(payload) === JSON.stringify(onDisk), '返回值就是落盘的那份 payload')
  const item = firstRemoteOf(onDisk)
  ok(Object.keys(item).sort().join(',') === 'confirmedAt,deviceId,host,remotePath', '每项只有四个字段',
    Object.keys(item).join(','))
  ok(item.host === 'my-server', 'host 落盘', String(item.host))
  ok(item.remotePath === '~/mem', 'remotePath 落盘', String(item.remotePath))
  ok(item.deviceId === '8f3a2c1e', 'deviceId 落盘', String(item.deviceId))
  ok(item.confirmedAt === AT1, 'confirmedAt 就是传进去的那一刻', String(item.confirmedAt))
  ok(text.endsWith('\n'), '文件以换行结尾')

  // 同一条远程确认两次：只留一条，时间取后一次。
  await rememberConfirmedRemote(root, { host: 'my-server', remotePath: '~/mem/', deviceId: '8f3a2c1e', at: AT2 })
  const again = await readPushBaseline(root)
  ok(remotesOf(again).length === 1, '同一 (host, remotePath) 确认两次仍是一条', String(remotesOf(again).length))
  ok(firstRemoteOf(again).confirmedAt === AT2, 'confirmedAt 取后一次', String(firstRemoteOf(again).confirmedAt))
  ok(firstRemoteOf(again).remotePath === '~/mem', '带尾斜杠写进去的也归一到同一条',
    String(firstRemoteOf(again).remotePath))
}

group('B4. rememberConfirmedRemote：一台机器两个库 = 两条记录')
{
  const root = await sandbox()
  await rememberConfirmedRemote(root, { host: 'my-server', remotePath: '~/work', deviceId: 'aaaaaaaa' })
  await rememberConfirmedRemote(root, { host: 'my-server', remotePath: '~/private', deviceId: 'bbbbbbbb' })
  const base = await readPushBaseline(root)
  ok(remotesOf(base).length === 2, '同一 host 的两个不同 remotePath 都在（确认一个不等于确认另一个）',
    String(remotesOf(base).length))
  ok(remotesOf(base).some((r) => r.remotePath === '~/work') && remotesOf(base).some((r) => r.remotePath === '~/private'),
    '两条路径各一条')
  ok(firstRemoteOf(base).remotePath === '~/private', '按 remotePath 排序（private 在 work 之前）',
    remotesOf(base).map((r) => r.remotePath).join(' > '))
}

group('B5. rememberConfirmedRemote：deviceId 归一 + 顺序稳定 + 坏输入抛错')
{
  const upper = await sandbox()
  await rememberConfirmedRemote(upper, { host: 'my-server', remotePath: '~/mem', deviceId: '8F3A2C1E' })
  ok(firstRemoteOf(readJsonSafe(pushBasePathOf(upper))).deviceId === '8f3a2c1e',
    '大写 hex 落盘成小写（否则同一次确认会认成两个身份）',
    String(firstRemoteOf(readJsonSafe(pushBasePathOf(upper))).deviceId))

  const blankId = await sandbox()
  await rememberConfirmedRemote(blankId, { host: 'my-server', remotePath: '~/mem', deviceId: '  8F3A2C1E  ' })
  ok(firstRemoteOf(readJsonSafe(pushBasePathOf(blankId))).deviceId === '8f3a2c1e',
    '两端空白也 trim 掉', String(firstRemoteOf(readJsonSafe(pushBasePathOf(blankId))).deviceId))

  // 顺序稳定：插入顺序相反的两条，落盘字节必须一模一样。
  const AT = '2026-12-05T13:20:00.000Z'
  const forward = await sandbox()
  await rememberConfirmedRemote(forward, { host: 'alpha', remotePath: '~/z', deviceId: 'aaaaaaaa', at: AT })
  await rememberConfirmedRemote(forward, { host: 'zeta', remotePath: '~/b', deviceId: 'bbbbbbbb', at: AT })
  const backward = await sandbox()
  await rememberConfirmedRemote(backward, { host: 'zeta', remotePath: '~/b', deviceId: 'bbbbbbbb', at: AT })
  await rememberConfirmedRemote(backward, { host: 'alpha', remotePath: '~/z', deviceId: 'aaaaaaaa', at: AT })
  ok(readFileSync(pushBasePathOf(forward)).equals(readFileSync(pushBasePathOf(backward))),
    '插入顺序相反 → 落盘字节完全相同（稳定排序，diff 无噪声）')
  const sorted = remotesOf(readJsonSafe(pushBasePathOf(forward)))
  ok(sorted[0]?.host === 'alpha' && sorted[1]?.host === 'zeta', '按 (host, remotePath) 排序',
    sorted.map((r) => r.host).join(' > '))

  // 空输入一律抛：一条无从匹配的确认比没有确认更糟（它会让门以为问过了）。
  const emptyRoot = await sandbox()
  for (const [label, input] of [
    ['host 空串', { host: '', remotePath: '~/mem', deviceId: 'aaaaaaaa' }],
    ['host 只有空白', { host: '   ', remotePath: '~/mem', deviceId: 'aaaaaaaa' }],
    ['remotePath 空串', { host: 'my-server', remotePath: '', deviceId: 'aaaaaaaa' }],
    ['remotePath 只有斜杠', { host: 'my-server', remotePath: '/', deviceId: 'aaaaaaaa' }],
    ['两个都空', { host: '', remotePath: '', deviceId: 'aaaaaaaa' }],
  ]) {
    const err = await rejects(() => rememberConfirmedRemote(emptyRoot, input))
    ok(err !== null, `${label} → 抛错`)
    ok(String(err?.message ?? '').includes('host'), `${label} 的错误文案说清缺的是 host/remotePath`,
      String(err?.message))
  }
  ok(!existsSync(pushBasePathOf(emptyRoot)), '抛错时没有落下任何文件（拒绝不等于确认）')
}

// ── B6. readConfirmedRemote ───────────────────────────────────────
group('B6. readConfirmedRemote：查得到 / 查不到')
{
  const AT = '2026-12-05T13:20:00.000Z'
  const root = await sandbox()
  const before = await readConfirmedRemote(root, { host: 'my-server', remotePath: '~/mem' })
  ok(before === null, '没有记录 → null（门据此判定首次推送）')

  await rememberConfirmedRemote(root, { host: 'my-server', remotePath: '~/mem', deviceId: '8F3A2C1E', at: AT })
  const hit = await readConfirmedRemote(root, { host: ' my-server ', remotePath: '~/mem/' })
  ok(hit !== null, '用带尾斜杠 / 带空白的路径去查 → 查得到（归一在两侧都生效）', JSON.stringify(hit))
  ok(hit?.deviceId === '8f3a2c1e', 'deviceId 是小写', String(hit?.deviceId))
  ok(hit?.confirmedAt === AT, 'confirmedAt 带回来', String(hit?.confirmedAt))
  ok(Object.keys(hit ?? {}).sort().join(',') === 'confirmedAt,deviceId', '只回这两个字段（门不需要别的）',
    Object.keys(hit ?? {}).join(','))

  ok(await readConfirmedRemote(root, { host: 'my-server', remotePath: '~/other' }) === null,
    '另一个 remotePath → null（同机两库互不代签）')
  ok(await readConfirmedRemote(root, { host: 'otherbox', remotePath: '~/mem' }) === null,
    '另一个 host → null')
  ok(await readConfirmedRemote(root) === null, '无参调用 → null（不炸成「查到了空对象」）')
  ok(await readConfirmedRemote(root, { host: '', remotePath: '~/mem' }) === null, '空 host → null')
}

// ── B7. 反向对照：坏文件不阻塞后续写入 ────────────────────────────
group('B7. 反向对照：坏基线不该阻塞后续写入')
{
  const root = await sandbox()
  await mkdir(join(root, 'sync'), { recursive: true })
  const p = pushBasePathOf(root)
  await writeFile(p, JSON.stringify({ version: 1, remotes: 'nope' }), 'utf8')

  const read = await readPushBaseline(root)
  ok(remotesOf(read).length === 0, 'remotes 是字符串 → 读出空表', JSON.stringify(read?.remotes))
  ok(read?.version === PUSH_BASE_VERSION, '版本仍报当前版本（空表是空表，不是「坏了」）', String(read?.version))
  ok(readFileSync(p, 'utf8').includes('nope'), '读的时候不修文件（只在自己这一侧当空表）')

  const written = await rememberConfirmedRemote(root, { host: 'my-server', remotePath: '~/mem', deviceId: '8f3a2c1e' })
  const out = readJsonSafe(p)
  ok(out.version === PUSH_BASE_VERSION, '坏文件被一份合格结构取代（坏基线不是终局）', String(out.version))
  ok(Array.isArray(out.remotes) && out.remotes.length === 1, '新结构里就有刚确认的那条', JSON.stringify(out.remotes))
  ok(JSON.stringify(written) === JSON.stringify(out), '返回值与落盘一致')
  const reread = await readPushBaseline(root)
  ok(remotesOf(reread).length === 1 && firstRemoteOf(reread).deviceId === '8f3a2c1e',
    '立刻能读回来（不是写了个谁也读不懂的东西）', JSON.stringify(remotesOf(reread)))
}

// ── 汇总 ───────────────────────────────────────────────────────────
console.log('')
console.log(`结果：${pass} passed, ${fail} failed`)
await cleanup()
if (fail > 0) process.exit(1)
