#!/usr/bin/env node
/**
 * sync-gate-test.mjs — 3.0.0 跨设备推送的**写入门**（纯判据，不起 ssh、不碰磁盘）。
 *
 * 这一份的全部意义是：门的每条拒绝路径都能用一条**会红的断言**钉住。
 * 门做错的方向只有一个 —— 该拦的时候放行，而那种错在真机上表现为
 * 「往别人的库里写了一次」，事后无法回滚。所以这里的断言密度高于平均：
 * 每个结论码都同时断言 `allow` / `needConfirm` / `reason` 三者。
 *
 * 用法: node test/sync-gate-test.mjs
 */
import {
  GATE_REASONS,
  GATE_REASON_LABEL,
  INSTANCE_VERSION,
  buildGateCommand,
  gateVerdict,
  parseGateOutput,
  parseInstanceJson,
  remoteStateDirOf,
} from '../lib/sync/gate.js'

let pass = 0
let fail = 0
function ok(cond, name, extra) {
  if (cond) { pass++; console.log('  PASS ' + name) }
  else { fail++; console.log('  FAIL ' + name + (extra ? ' — ' + extra : '')) }
}
function group(t) { console.log('== ' + t + ' ==') }
function throws(fn) {
  try { fn(); return null } catch (err) { return err }
}
/** 一条合格的 instance.json（测试里反复用）。 */
const INSTANCE = JSON.stringify({
  instanceVersion: INSTANCE_VERSION,
  deviceId: '8f3a2c1e',
  deviceLabel: 'workstation',
  createdAt: '2026-12-05T13:20:00.000Z',
})

// ── 1. 结论码表 ────────────────────────────────────────────────────
group('1. GATE_REASONS / GATE_REASON_LABEL 一一对应')
{
  ok(GATE_REASONS.length === 6, '六个结论码', String(GATE_REASONS.length))
  ok(new Set(GATE_REASONS).size === GATE_REASONS.length, '结论码不重复')
  ok(Object.keys(GATE_REASON_LABEL).length === GATE_REASONS.length,
    '每个码都有中文短句', String(Object.keys(GATE_REASON_LABEL).length))
  for (const r of GATE_REASONS) {
    ok(typeof GATE_REASON_LABEL[r] === 'string' && GATE_REASON_LABEL[r] !== '', `码 ${r} 有短句`)
  }
  ok(GATE_REASONS[0] === 'ok', '第一个是 ok（顺序是契约的一部分，报告按它排）')
}

// ── 2. parseInstanceJson ───────────────────────────────────────────
group('2. parseInstanceJson：只认写对的')
{
  const good = parseInstanceJson(INSTANCE)
  ok(good.ok === true, '合格样本通过')
  ok(good.deviceId === '8f3a2c1e', 'deviceId 原样读出')
  ok(good.deviceLabel === 'workstation', 'deviceLabel 读出')
  ok(good.instanceVersion === INSTANCE_VERSION, 'instanceVersion 读出')
  ok(good.createdAt === '2026-12-05T13:20:00.000Z', 'createdAt 读出')

  const upper = parseInstanceJson(JSON.stringify({ instanceVersion: 1, deviceId: '8F3A2C1E' }))
  ok(upper.ok === true && upper.deviceId === '8f3a2c1e', '大写 hex 归一成小写（否则同一台设备会被认成两台）')
  ok(parseInstanceJson(JSON.stringify({ instanceVersion: 1, deviceId: '8f3a2c1e' })).deviceLabel === '',
    '没有 deviceLabel 时是空串，不是 undefined（报告拼接不会出现 null）')
  ok(parseInstanceJson(JSON.stringify({ instanceVersion: 1, deviceId: '8f3a2c1e' })).createdAt === null,
    '没有 createdAt 时是 null')

  ok(parseInstanceJson(null).error === 'empty', 'null → empty')
  ok(parseInstanceJson('').error === 'empty', '空串 → empty')
  ok(parseInstanceJson('   \n ').error === 'empty', '纯空白 → empty')
  ok(parseInstanceJson('{oops').error === 'bad_json', '坏 JSON → bad_json')
  ok(parseInstanceJson('[]').error === 'not_object', '数组 → not_object')
  ok(parseInstanceJson('null').error === 'not_object', 'JSON null → not_object')
  ok(parseInstanceJson('"x"').error === 'not_object', 'JSON 字符串 → not_object')

  ok(parseInstanceJson(JSON.stringify({ instanceVersion: 2, deviceId: '8f3a2c1e' })).error === 'bad_version',
    '未来版本 → bad_version（不猜新格式）')
  ok(parseInstanceJson(JSON.stringify({ deviceId: '8f3a2c1e' })).error === 'bad_version',
    '缺 instanceVersion → bad_version')

  ok(parseInstanceJson(JSON.stringify({ instanceVersion: 1 })).error === 'bad_device_id', '缺 deviceId')
  ok(parseInstanceJson(JSON.stringify({ instanceVersion: 1, deviceId: 42 })).error === 'bad_device_id',
    'deviceId 不是字符串')
  ok(parseInstanceJson(JSON.stringify({ instanceVersion: 1, deviceId: '8f3a2c1' })).error === 'bad_device_id',
    '7 位（太短）拒绝')
  ok(parseInstanceJson(JSON.stringify({ instanceVersion: 1, deviceId: '../../../etc/passwd' })).error === 'bad_device_id',
    '带路径分隔符拒绝')
  ok(parseInstanceJson(JSON.stringify({ instanceVersion: 1, deviceId: 'zzzzzzzz' })).error === 'bad_device_id',
    '非 hex 拒绝')
  ok(parseInstanceJson(JSON.stringify({ instanceVersion: 1, deviceId: 'a'.repeat(64) })).ok === true,
    '64 位 hex 通过（前向容忍更长的 id）')
}

// ── 3. parseGateOutput ─────────────────────────────────────────────
group('3. parseGateOutput：三行式输出')
{
  const noState = parseGateOutput('NO_STATE\n')
  ok(noState.hasStateDir === false && noState.status === 'no_state', 'NO_STATE')
  ok(noState.instanceText === null, 'NO_STATE 时没有正文')

  const noInst = parseGateOutput('STATE\nNO_INSTANCE\n')
  ok(noInst.hasStateDir === true && noInst.status === 'no_instance', 'STATE + NO_INSTANCE')
  ok(noInst.instanceText === null, 'NO_INSTANCE 时没有正文')

  const withBody = parseGateOutput(`STATE\nINSTANCE\n${INSTANCE}\n`)
  ok(withBody.hasStateDir === true && withBody.status === 'ok', 'STATE + INSTANCE')
  ok(withBody.instanceText === INSTANCE, '正文逐字取回（末尾换行被去掉）')

  const pretty = parseGateOutput(`STATE\nINSTANCE\n${JSON.stringify(JSON.parse(INSTANCE), null, 2)}\n`)
  ok(pretty.status === 'ok' && parseInstanceJson(pretty.instanceText).ok === true,
    '多行 JSON（缩进版）也取全')

  const crlf = parseGateOutput(`STATE\r\nINSTANCE\r\n${INSTANCE}\r\n`)
  ok(crlf.status === 'ok' && parseInstanceJson(crlf.instanceText).ok === true, 'CRLF 输出照样解析')

  const leading = parseGateOutput(`\n\nSTATE\nINSTANCE\n${INSTANCE}\n`)
  ok(leading.status === 'ok', '开头空行被忽略')

  ok(parseGateOutput('').status === 'bad_output', '空输出 → bad_output（不能读成「没有状态目录」）')
  ok(parseGateOutput('garbage\n').status === 'bad_output', '垃圾第一行 → bad_output')
  ok(parseGateOutput('garbage\n').hasStateDir === false, 'bad_output 时按「没有状态目录」保守处理')
  ok(parseGateOutput('STATE\n').status === 'bad_output', '只有 STATE 没有第二行 → bad_output')
  ok(parseGateOutput('STATE\nINSTANCE\n   \n').status === 'no_instance', 'INSTANCE 但正文是空白 → no_instance')
}

// ── 4. remoteStateDirOf ────────────────────────────────────────────
group('4. remoteStateDirOf：兄弟目录规则（POSIX 分隔符）')
{
  ok(remoteStateDirOf('~/shengdian/memory') === '~/shengdian/.sage-mem', '~ 开头')
  ok(remoteStateDirOf('/home/u/.sage-mem/memory') === '/home/u/.sage-mem/.sage-mem',
    '默认布局：状态的兄弟仍是 .sage-mem（与本地 resolveStateRoot 同构）')
  ok(remoteStateDirOf('~/memory') === '~/.sage-mem', '一层深')
  ok(remoteStateDirOf('/home/u/memory/') === '/home/u/.sage-mem', '结尾斜杠被吃掉')
  ok(remoteStateDirOf('/home/u/memory///') === '/home/u/.sage-mem', '多个结尾斜杠')
  ok(throws(() => remoteStateDirOf('C:/Users/x/memory')) !== null,
    'Windows 风格路径被拒（这条路通向远端 POSIX，`C:` 在那边不是一个盘符）')
  ok(throws(() => remoteStateDirOf('')) !== null, '空路径抛错')
  ok(throws(() => remoteStateDirOf('memory')) !== null, '相对路径抛错（会随登录目录漂移）')
  ok(throws(() => remoteStateDirOf('~')) !== null, '单个 ~ 抛错（算不出兄弟）')
  ok(throws(() => remoteStateDirOf('/memory')) !== null, '根下一层抛错（宁可拒绝也不猜）')
}

// ── 5. buildGateCommand ────────────────────────────────────────────
group('5. buildGateCommand：一次 ssh 同时回答两条硬闸')
{
  const cmd = buildGateCommand('~/shengdian/memory')
  ok(cmd.includes('SD="$HOME"\'/shengdian/.sage-mem\''), '状态根赋给 SD 且 ~ 在引号外求值', cmd)
  ok(cmd.includes('[ -d "$SD" ]'), '查目录用 "$SD"（不重复拼路径）')
  ok(cmd.includes('[ -f "$SD/instance.json" ]'), '查 instance.json 用 "$SD"')
  ok(cmd.includes("printf '%s\\n' STATE") && cmd.includes("printf '%s\\n' NO_STATE"),
    '两条分支都打标记（不是靠退出码猜）')
  ok(cmd.includes('cat -- "$SD/instance.json"'), '正文用 cat 原样输出')
  ok(!cmd.includes('echo '), '不用 echo（正文里的反斜杠在 echo 下不可移植）')
  ok(!/[\r\n]/.test(cmd), '命令是单行（换行会把它拆成两条命令）')

  const abs = buildGateCommand('/srv/mem')
  ok(abs.includes("SD='/srv/.sage-mem'"), '绝对路径走单引号字面量', abs)

  const quoted = buildGateCommand("/srv/it's here/mem")
  ok(quoted.includes(`'/srv/it'\\''s here/.sage-mem'`), '含单引号的路径按 POSIX 规则转义')
  ok(throws(() => buildGateCommand('~/a\nb')) !== null, '含换行的路径被拒（否则能注入第二条命令）')
  ok(throws(() => buildGateCommand('')) !== null, '空路径被拒')
}

// ── 6. gateVerdict：拒绝路径（硬闸一） ───────────────────────────────────
group('6. gateVerdict：硬闸一（远端没有状态目录）')
{
  const v = gateVerdict({ hasStateDir: false, instanceText: INSTANCE, knownDeviceId: '8f3a2c1e', confirmed: true })
  ok(v.allow === false, '拒绝')
  ok(v.reason === 'no_state_dir', 'reason 是 no_state_dir')
  ok(v.needConfirm === false, '不需要确认（确认也过不去）')

  const forced = gateVerdict({ hasStateDir: false, instanceText: INSTANCE, confirmFlag: true })
  ok(forced.allow === false, '【反向对照】带 confirm 也照样拒绝 —— 硬闸不是恒真')
  ok(forced.reason === 'no_state_dir', 'reason 不变')

  ok(gateVerdict().reason === 'no_state_dir', '无参调用不炸，按没有状态目录处理')
}

group('7. gateVerdict：硬闸二（instance.json）')
{
  const missing = gateVerdict({ hasStateDir: true, instanceText: null, confirmFlag: true })
  ok(missing.allow === false && missing.reason === 'no_instance', '没有 instance.json → no_instance')
  ok(missing.needConfirm === false, 'no_instance 不需要确认')

  const broken = gateVerdict({ hasStateDir: true, instanceText: '{oops', confirmFlag: true })
  ok(broken.allow === false && broken.reason === 'bad_instance', '坏 JSON → bad_instance')
  ok(broken.detail === 'bad_json', 'detail 带上具体原因（排错用）')

  const oldVersion = gateVerdict({
    hasStateDir: true,
    instanceText: JSON.stringify({ instanceVersion: 9, deviceId: '8f3a2c1e' }),
    confirmFlag: true,
  })
  ok(oldVersion.allow === false && oldVersion.reason === 'bad_instance', '读不懂的版本 → bad_instance')
  ok(oldVersion.detail === 'bad_version', 'detail 说明是版本问题')
}

group('8. gateVerdict：体验层（首次 / 换库）')
{
  const first = gateVerdict({ hasStateDir: true, instanceText: INSTANCE })
  ok(first.allow === false, '首次且没带 confirm → 拒绝')
  ok(first.reason === 'first_push', 'reason 是 first_push')
  ok(first.needConfirm === true, '要求确认')
  ok(first.deviceId === '8f3a2c1e' && first.deviceLabel === 'workstation', '回执带上设备身份，人才能判断')

  const firstConfirmed = gateVerdict({ hasStateDir: true, instanceText: INSTANCE, confirmFlag: true })
  ok(firstConfirmed.allow === true, '首次但带了 confirm → 放行')
  ok(firstConfirmed.needConfirm === false, '不再要求确认')

  const remembered = gateVerdict({
    hasStateDir: true, instanceText: INSTANCE, knownDeviceId: '8f3a2c1e', confirmed: true,
  })
  ok(remembered.allow === true && remembered.reason === 'ok', '基线记得且 id 一致 → 直接放行（不再打扰）')
  ok(remembered.needConfirm === false, '不要求确认')

  const changed = gateVerdict({
    hasStateDir: true, instanceText: INSTANCE, knownDeviceId: 'deadbeef', confirmed: true,
  })
  ok(changed.allow === false, 'id 与基线不符且没带 confirm → 拒绝')
  ok(changed.reason === 'device_changed', 'reason 是 device_changed')
  ok(changed.needConfirm === true, '回到手工确认')
  ok(changed.deviceId === '8f3a2c1e', '回执给出**新** id（与旧 id 对比用）')

  const changedConfirmed = gateVerdict({
    hasStateDir: true, instanceText: INSTANCE, knownDeviceId: 'deadbeef', confirmed: true, confirmFlag: true,
  })
  ok(changedConfirmed.allow === true, '换库 + 人确认过 → 放行（重装是正常事件）')
  ok(changedConfirmed.reason === 'device_changed', 'reason 仍记为 device_changed（回执要说清为什么问了这一句）')

  const legacy = gateVerdict({ hasStateDir: true, instanceText: INSTANCE, confirmed: true })
  ok(legacy.allow === true, '有确认记录但没有 deviceId（老基线）→ 放行')
  ok(legacy.reason === 'ok', '按 ok 处理')

  const idOnly = gateVerdict({ hasStateDir: true, instanceText: INSTANCE, knownDeviceId: '8f3a2c1e' })
  ok(idOnly.allow === true, '只记了 deviceId、confirmed 没传 → 也当确认过（残基线不该把人卡在门外）')
}

group('9. gateVerdict：判据表是穷尽的')
{
  // 四条输入各自两种取值 = 16 种组合，每一种都必须落在 GATE_REASONS 里且形状完整。
  const texts = [null, INSTANCE, 'nope']
  let seen = 0
  for (const hasStateDir of [false, true]) {
    for (const instanceText of texts) {
      for (const knownDeviceId of [null, '8f3a2c1e', 'deadbeef']) {
        for (const confirmFlag of [false, true]) {
          for (const confirmed of [false, true]) {
            const v = gateVerdict({ hasStateDir, instanceText, knownDeviceId, confirmed, confirmFlag })
            seen += 1
            const bad = []
            if (!GATE_REASONS.includes(v.reason)) bad.push('reason=' + v.reason)
            if (typeof v.allow !== 'boolean') bad.push('allow')
            if (typeof v.needConfirm !== 'boolean') bad.push('needConfirm')
            if (!('deviceId' in v)) bad.push('deviceId')
            if (bad.length > 0) ok(false, `组合 ${seen} 形状不完整`, bad.join(','))
          }
        }
      }
    }
  }
  ok(seen === 72, '穷尽 72 种输入组合且形状全部完整', String(seen))

  // 硬闸恒定性：只要 hasStateDir 为假，任何其它输入都不许放行。
  let leaked = 0
  for (const instanceText of texts) {
    for (const knownDeviceId of [null, '8f3a2c1e']) {
      for (const confirmFlag of [false, true]) {
        for (const confirmed of [false, true]) {
          if (gateVerdict({ hasStateDir: false, instanceText, knownDeviceId, confirmed, confirmFlag }).allow) leaked += 1
        }
      }
    }
  }
  ok(leaked === 0, '【核心断言】没有状态目录时，24 种组合一个都不放行', String(leaked))

  // 体验层恒定性：带了 confirm 且过了硬闸，一定放行（否则用户永远出不去）。
  let stuck = 0
  for (const knownDeviceId of [null, '8f3a2c1e', 'deadbeef']) {
    for (const confirmed of [false, true]) {
      const v = gateVerdict({ hasStateDir: true, instanceText: INSTANCE, knownDeviceId, confirmed, confirmFlag: true })
      if (!v.allow) stuck += 1
    }
  }
  ok(stuck === 0, '过了硬闸 + 带 confirm → 一定放行（6 种组合）', String(stuck))
}

// ── 汇总 ───────────────────────────────────────────────────────────
console.log('')
console.log(`结果：${pass} passed, ${fail} failed`)
if (fail > 0) process.exit(1)
