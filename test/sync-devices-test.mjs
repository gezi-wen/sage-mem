#!/usr/bin/env node
/**
 * sync-devices-test.mjs — 3.1.0「跨设备」面板的**后端两件**：
 *   ① `lib/sync/devices.js` —— Tailscale 候选（纯解析 + 一律不抛的 IO）；
 *   ② `lib/sync/panel.js` —— 一个入口、三种动作（校验 + 分派 + 补字段）。
 *
 * 分工说明：这里**不跑**真 ssh、也**不跑**真 tailscale（全部注入）。所以这些断言证明的是
 * 「形状、文案、分派、降级」四件事，不是「Tailscale 在这台机器上装没装」。
 * 门禁 / fetch / sha 的判据不在这里 —— 那三条各有自己的套件（`sync-gate-test.mjs` 等），
 * 面板这一层只负责「别把参数传歪、别把下游的结论盖掉」。
 *
 * 用法: node test/sync-devices-test.mjs
 */
import { TAILSCALE_ARGS, listDevices, parseTailscaleStatus } from '../lib/sync/devices.js'
import { PANEL_ACTIONS, runSyncAction } from '../lib/sync/panel.js'

let pass = 0
let fail = 0
function ok(cond, name, extra) {
  if (cond) { pass++; console.log('  PASS ' + name) }
  else { fail++; console.log('  FAIL ' + name + (extra ? ' — ' + extra : '')) }
}
function group(t) { console.log('== ' + t + ' ==') }

/** 与 `lib/tools/sync-tool.js` 的两个分支一字不差（改文案请两边一起改）。 */
const NO_HOST = '还没配置远端主机 —— 填一个 SSH 别名，或调用时直接传 host 参数。'
const NO_REMOTE_PATH = '还没配置远端记忆目录 —— 填一个远端路径，或调用时直接传 remotePath 参数。'

/**
 * 一份「真 Tailscale」形状的样本：两个在线 peer、一个离线 peer，外加本机 Self。
 * 字段名按 `tailscale status --json` 的真实拼写（PascalCase，DNSName 带尾点）。
 */
const SAMPLE = {
  Version: '1.76.1-t1234',
  Self: {
    ID: 'self-1',
    HostName: 'thinkbook',
    DNSName: 'thinkbook.tail1234.ts.net.',
    OS: 'windows',
    Online: true,
    TailscaleIPs: ['100.64.0.1'],
  },
  Peer: {
    'node-a': {
      ID: 'node-a',
      HostName: 'my-server',
      DNSName: 'my-server.tail1234.ts.net.',
      OS: 'linux',
      Online: true,
      TailscaleIPs: ['100.64.0.5', 'fd7a:115c:a1e0::5'],
    },
    'node-b': {
      ID: 'node-b',
      HostName: 'phone',
      DNSName: 'phone.tail1234.ts.net.',
      OS: 'android',
      Online: true,
      TailscaleIPs: ['100.64.0.9'],
    },
    'node-c': {
      ID: 'node-c',
      HostName: 'old-vps',
      DNSName: 'old-vps.tail1234.ts.net.',
      OS: 'linux',
      Online: false,
      TailscaleIPs: ['100.64.0.7'],
    },
  },
}

/** 只有 Peer 字段的 JSON 文本（省得每处都 JSON.stringify 一遍）。 */
const json = (value) => JSON.stringify(value)

// ── 0. 前置 ─────────────────────────────────────────────────────
group('0. 前置：常量与样本本身')
{
  ok(json(PANEL_ACTIONS) === json(['check', 'pull', 'push']),
    'PANEL_ACTIONS 恰好是 check / pull / push（顺序即 UI 顺序）', json(PANEL_ACTIONS))
  ok(json(TAILSCALE_ARGS) === json(['status', '--json']),
    '命令是 `tailscale status --json`，不带 shell 串联', json(TAILSCALE_ARGS))
  ok(TAILSCALE_ARGS.includes('--json'), '取的是机器可读面（人类格式会随版本变）')
}

// ── 1. parseTailscaleStatus：正常样本 ───────────────────────────
group('1. parseTailscaleStatus：正常样本（两个在线 + 一个离线）')
{
  const r = parseTailscaleStatus(json(SAMPLE))
  const hosts = r.devices.map((d) => d.host)

  ok(r.reason === null, 'reason 为 null 表示「拿到了候选」', String(r.reason))
  ok(r.devices.length === 2, `只留在线节点的两个（实际 ${r.devices.length}）`)
  ok(json(hosts) === json(['my-server', 'phone']), 'host 取 HostName（ssh 直接用）', json(hosts))
  ok(hosts.includes('old-vps') === false, '离线节点（old-vps）不出现')
  ok(hosts.includes('thinkbook') === false, 'Self（本机）不出现 —— 只列 peer')
  ok(r.devices.every((d) => d.online === true), '列出来的都是 online: true')

  const grey = r.devices.find((d) => d.host === 'my-server')
  ok(grey?.dnsName === 'my-server.tail1234.ts.net', 'dnsName 去掉了尾点', String(grey?.dnsName))
  ok(grey?.dnsName.endsWith('.') === false, 'dnsName 末尾没有点')
  ok(json(grey?.ips) === json(['100.64.0.5', 'fd7a:115c:a1e0::5']),
    'ips 保留 TailscaleIPs 的两条（IPv4 + IPv6，顺序不变）', json(grey?.ips))
  ok(grey?.os === 'linux', 'os 原样透出', String(grey?.os))

  const phone = r.devices.find((d) => d.host === 'phone')
  ok(phone?.os === 'android', '第二个节点的 os 也对', String(phone?.os))
  ok(json(phone?.ips) === json(['100.64.0.9']), '第二个节点只有一条 IP 也照收')

  // 一条反证：把「在线」改掉之后这个节点就不该进来（证明筛的是 Online，不是位置）
  const flipped = JSON.parse(json(SAMPLE))
  flipped.Peer['node-a'].Online = false
  const r2 = parseTailscaleStatus(json(flipped))
  ok(r2.devices.length === 1 && r2.devices[0].host === 'phone',
    '把 my-server 改成离线后只剩一个 —— 筛的是 Online 字段', json(r2.devices.map((d) => d.host)))

  // Tailscale 的 HostName 是外部输入：带前导 - 或空白的坏值不能进候选，也不能拖累合法节点。
  const mixed = JSON.parse(json(SAMPLE))
  mixed.Peer['node-bad-dash'] = { Online: true, HostName: '-oProxyCommand=calc', DNSName: 'bad.ts.net.' }
  mixed.Peer['node-bad-space'] = { Online: true, HostName: 'grey cloud', DNSName: 'bad2.ts.net.' }
  mixed.Peer['node-bad-ctl'] = { Online: true, HostName: 'grey\ncloud', DNSName: 'bad3.ts.net.' }
  const r3 = parseTailscaleStatus(json(mixed))
  ok(json(r3.devices.map((d) => d.host)) === json(['my-server', 'phone']),
    '前导 - / 空白 / 控制字符的 HostName 不进候选（合法节点不受影响）', json(r3.devices.map((d) => d.host)))
  const dotted = parseTailscaleStatus(json({ Peer: { x: { Online: true, HostName: 'node.tail1234.ts.net' } } }))
  ok(dotted.devices.length === 1 && dotted.devices[0].host === 'node.tail1234.ts.net',
    '合法 Tailscale MagicDNS 名称不被误杀', json(dotted.devices.map((d) => d.host)))
}

// ── 2. parseTailscaleStatus：非法输入 ───────────────────────────
group('2. parseTailscaleStatus：非法输入一律 devices 空 + reason 人话')
{
  /** 一个断言组：devices 必须为空、reason 必须是一句非空字符串、可选的「必须提到的词」。 */
  function empty(name, input, needle) {
    const r = parseTailscaleStatus(input)
    ok(Array.isArray(r.devices) && r.devices.length === 0, `${name}：devices 为空`)
    ok(typeof r.reason === 'string' && r.reason.trim() !== '', `${name}：给了一句 reason`, String(r.reason))
    if (needle) ok(String(r.reason).includes(needle), `${name}：reason 提到「${needle}」`, String(r.reason))
  }

  empty('空串', '', '没有任何输出')
  empty('只有空白', '   \n\t ', '没有任何输出')
  empty('截断的 JSON', '{"Peer": {"node-a": {"HostName"', 'JSON')
  empty('HTML 之类的非 JSON', '<html><body>tailscale: not found</body></html>', 'JSON')
  empty('数组而不是对象', '[]', '不是一个 JSON 对象')
  empty('字符串字面量', '"just a string"', '不是一个 JSON 对象')
  empty('null', 'null', '不是一个 JSON 对象')
  empty('Peer 是数组', json({ Peer: [] }), 'peer')
  empty('Peer 是空对象', json({ Peer: {} }), 'peer')
  empty('Peer 是字符串', json({ Peer: 'nope' }), 'peer')
  empty('没有 Peer 键', json({ Version: '1.76.1' }), 'peer')
  empty('Peer 里有 null 节点', json({ Peer: { x: null } }), '节点')
  empty('节点缺 HostName', json({ Peer: { x: { Online: true, DNSName: 'x.tail.ts.net.', TailscaleIPs: [] } } }), 'HostName')
  empty('HostName 是空白', json({ Peer: { x: { Online: true, HostName: '   ', DNSName: 'x.ts.net.' } } }), 'HostName')
  empty('HostName 不是字符串', json({ Peer: { x: { Online: true, HostName: 42 } } }), 'HostName')
  empty('HostName 以 - 开头', json({ Peer: { x: { Online: true, HostName: '-oProxyCommand=calc', DNSName: 'x.ts.net.' } } }), 'HostName')
  empty('HostName 以 -- 开头', json({ Peer: { x: { Online: true, HostName: '--help', DNSName: 'x.ts.net.' } } }), 'HostName')
  empty('HostName 含空格', json({ Peer: { x: { Online: true, HostName: 'grey cloud', DNSName: 'x.ts.net.' } } }), 'HostName')
  empty('HostName 含控制字符', json({ Peer: { x: { Online: true, HostName: 'grey\ncloud', DNSName: 'x.ts.net.' } } }), 'HostName')
  empty('HostName 含 shell 元字符', json({ Peer: { x: { Online: true, HostName: 'x;rm', DNSName: 'x.ts.net.' } } }), 'HostName')
  empty('全部离线', json({
    Peer: {
      a: { Online: false, HostName: 'a' },
      b: { Online: false, HostName: 'b' },
      c: { Online: false, HostName: 'c' },
    },
  }), '3 个节点')

  // 非字符串入参（纯函数的边界：绝不能因为 undefined 就抛）
  const notString = parseTailscaleStatus(undefined)
  ok(notString.devices.length === 0 && typeof notString.reason === 'string',
    'undefined 入参：devices 空 + reason（不抛）')
  const objectInput = parseTailscaleStatus({ Peer: {} })
  ok(objectInput.devices.length === 0 && typeof objectInput.reason === 'string',
    '对象入参：devices 空 + reason（纯函数只吃文本）')
}

// ── 3. listDevices：注入 run ────────────────────────────────────
group('3. listDevices：注入 run（成功 / 失败都不抛）')
{
  const seen = []
  const out = await listDevices({
    timeoutMs: 4321,
    run: async (input) => { seen.push(input); return { stdout: json(SAMPLE), stderr: '' } },
  })
  ok(out.available === true, 'available: true')
  ok(out.devices.length === 2, '两个候选')
  ok(out.reason === null, '成功时 reason 为 null', String(out.reason))
  ok(seen.length === 1, '只跑一次命令')
  ok(seen[0]?.command === 'tailscale', '命令名是 tailscale', String(seen[0]?.command))
  ok(json(seen[0]?.args) === json(['status', '--json']), '参数是 status --json', json(seen[0]?.args))
  ok(seen[0]?.timeoutMs === 4321, 'timeoutMs 传下去了', String(seen[0]?.timeoutMs))

  // run 直接返回字符串也算成功（注入点不必照模照样）
  const asText = await listDevices({ run: () => json(SAMPLE) })
  ok(asText.available === true && asText.devices.length === 2, 'run 直接返回字符串也能解析')

  // Peer 为空
  const noPeer = await listDevices({ run: async () => ({ stdout: json({ Peer: {} }) }) })
  ok(noPeer.available === false, 'Peer 空 → available: false')
  ok(noPeer.devices.length === 0, 'Peer 空 → devices 空')
  ok(String(noPeer.reason).includes('peer'), 'Peer 空 → reason 说没 peer', String(noPeer.reason))

  // JSON 坏
  const badJson = await listDevices({ run: async () => ({ stdout: 'not json' }) })
  ok(badJson.available === false && badJson.devices.length === 0, 'JSON 坏 → available: false')
  ok(String(badJson.reason).includes('JSON'), 'JSON 坏 → reason 提到 JSON', String(badJson.reason))

  // 命令不存在：抛错形态
  let threw = false
  let enoent
  try {
    enoent = await listDevices({
      run: async () => {
        const err = new Error('spawn tailscale ENOENT')
        err.code = 'ENOENT'
        throw err
      },
    })
  } catch {
    threw = true
  }
  ok(threw === false, 'ENOENT 不抛（失败是值，不是异常）')
  ok(enoent?.available === false && enoent.devices.length === 0, 'ENOENT → available: false + 空列表')
  ok(String(enoent?.reason).includes('tailscale'), 'ENOENT → reason 提到 tailscale', String(enoent?.reason))
  ok(String(enoent?.reason).includes('PATH'), 'ENOENT → reason 说清是「没装 / 不在 PATH」', String(enoent?.reason))

  // 命令不存在：返回值形态（`{ code: 'ENOENT' }`，没有 stdout）
  const enoent2 = await listDevices({ run: async () => ({ code: 'ENOENT' }) })
  ok(enoent2.available === false, '返回值带 ENOENT 也当失败')
  ok(String(enoent2.reason).includes('PATH'), '返回值带 ENOENT → 同一句人话', String(enoent2.reason))

  // 非零退出
  const nonZero = await listDevices({
    run: async () => {
      const err = new Error('Command failed: tailscale status --json')
      err.code = 3
      err.stderr = 'failed to connect to local tailscaled\nsecond line\n'
      throw err
    },
  })
  ok(nonZero.available === false && nonZero.devices.length === 0, '非零退出 → available: false')
  ok(String(nonZero.reason).includes('退出码 3'), '非零退出 → reason 带退出码', String(nonZero.reason))
  ok(String(nonZero.reason).includes('local tailscaled'), '非零退出 → reason 带 stderr 第一行', String(nonZero.reason))
  ok(String(nonZero.reason).includes('second line') === false, 'stderr 只取第一行（不把整段倒给人看）')

  // 超时
  const timedOut = await listDevices({
    timeoutMs: 1234,
    run: async () => {
      const err = new Error('Command failed: tailscale status --json')
      err.code = null
      err.timedOut = true
      throw err
    },
  })
  ok(timedOut.available === false, '超时 → available: false')
  ok(String(timedOut.reason).includes('超时'), '超时 → reason 说超时', String(timedOut.reason))
  ok(String(timedOut.reason).includes('1234'), '超时 → reason 带上这次的超时值', String(timedOut.reason))

  // 不认识的失败形态也不能抛
  let threw2 = false
  let weird
  try {
    weird = await listDevices({ run: async () => { throw new Error('boom') } })
  } catch {
    threw2 = true
  }
  ok(threw2 === false, '无 code 的异常也不抛')
  ok(weird?.available === false && String(weird?.reason).includes('boom'), '无 code 的异常 → reason 带原话', String(weird?.reason))
}

// ── 4. runSyncAction：参数校验 ──────────────────────────────────
group('4. runSyncAction：参数不全就停，一个下游都不碰')
{
  const calls = []
  const deps = {
    runSyncCheck: async (args) => { calls.push({ name: 'check', args }); return { ok: true, report: 'x' } },
    runSyncPull: async (args) => { calls.push({ name: 'pull', args }); return { ok: true, report: 'x' } },
    runSyncPush: async (args) => { calls.push({ name: 'push', args }); return { ok: true, report: 'x' } },
  }
  const base = { host: 'my-server', remotePath: '/srv/sage/memory', memoryDir: 'M', stateRoot: 'S', deps }

  const bad = await runSyncAction({ ...base, action: 'destroy' })
  ok(bad.ok === false, '未知动作 → ok: false')
  ok(bad.code === 'invalid', '未知动作 → code: invalid', String(bad.code))
  ok(bad.error === '错误：invalid — 未知的同步动作', '未知动作 → 文案与规格逐字一致', String(bad.error))
  ok(calls.length === 0, '未知动作 → 下游一次都没跑')

  const missing = await runSyncAction({ ...base, action: undefined })
  ok(missing.code === 'invalid', '缺 action 也是 invalid', String(missing.code))

  const noHost = await runSyncAction({ ...base, action: 'check', host: '' })
  ok(noHost.ok === false && noHost.code === 'no_host', 'host 空 → no_host', String(noHost.code))
  ok(noHost.error === NO_HOST, 'no_host 文案与 sync-tool 一字不差', String(noHost.error))

  const blankHost = await runSyncAction({ ...base, action: 'check', host: '   ' })
  ok(blankHost.code === 'no_host', '只有空白的 host 也算没填（resolveSync 去空白）', String(blankHost.code))

  const spacedHost = await runSyncAction({ ...base, action: 'check', host: 'grey cloud' })
  ok(spacedHost.code === 'no_host', 'host 里含空白被 resolveSync 判掉（判据只有一处）', String(spacedHost.code))

  const dashHost = await runSyncAction({ ...base, action: 'check', host: '-oProxyCommand=calc' })
  ok(dashHost.code === 'no_host', 'host 以 - 开头被 resolveSync 判掉 → no_host', String(dashHost.code))

  const noPath = await runSyncAction({ ...base, action: 'pull', remotePath: '' })
  ok(noPath.ok === false && noPath.code === 'no_remote_path', 'remotePath 空 → no_remote_path', String(noPath.code))
  ok(noPath.error === NO_REMOTE_PATH, 'no_remote_path 文案与 sync-tool 一字不差', String(noPath.error))

  const ctlPath = await runSyncAction({ ...base, action: 'pull', remotePath: '/srv/mem\u0000x' })
  ok(ctlPath.code === 'no_remote_path', 'remotePath 含控制字符也判 no_remote_path', String(ctlPath.code))

  ok(calls.length === 0, '参数不全的四条路径都没惊动下游')
}

// ── 5. runSyncAction：三种动作的分派 ────────────────────────────
group('5. runSyncAction：check 分派（updateBase 写死 false）')
{
  const seen = []
  const out = await runSyncAction({
    action: 'check',
    host: '  my-server  ',
    remotePath: '/srv/sage/memory/',
    memoryDir: 'M',
    stateRoot: 'S',
    now: 1700000000000,
    timeoutMs: 7777,
    deps: {
      runSyncCheck: async (args) => {
        seen.push(args)
        // 故意说自己 applied —— 面板必须把它盖成 false（check 没有写盘的路）
        return { ok: true, report: 'CHECK-REPORT', hasBase: true, applied: true }
      },
    },
  })
  const a = seen[0]
  ok(seen.length === 1, 'check 只调一次下游')
  ok(a?.host === 'my-server', 'host 去了空白之后才往下走', String(a?.host))
  ok(a?.remotePath === '/srv/sage/memory/', 'remotePath 原样（尾斜杠是路径的一部分）', String(a?.remotePath))
  ok(a?.memoryDir === 'M' && a?.stateRoot === 'S', '两个目录原样传给下游')
  ok(a?.now === 1700000000000, 'now 透传（测试可注入时间）', String(a?.now))
  ok(a?.timeoutMs === 7777, 'timeoutMs 透传', String(a?.timeoutMs))
  ok(a?.updateBase === false, 'updateBase 写死 false —— 面板不提供「重建基线」', String(a?.updateBase))
  ok(a?.apply === false, 'apply 原样传（默认 false；check 忽略它）')
  ok(out.action === 'check', '补了 action')
  ok(out.applied === false, 'check 的 applied 永远 false（哪怕下游说 true）', String(out.applied))
  ok(out.report === 'CHECK-REPORT', 'report 原样带出')
  ok(out.hasBase === true && out.ok === true, '下游其余字段照样透传（hasBase / ok）')
}

group('6. runSyncAction：pull 分派（apply 透传，不传 confirm）')
{
  const seen = []
  const out = await runSyncAction({
    action: 'pull',
    host: 'my-server',
    remotePath: '/srv/sage/memory',
    memoryDir: 'M',
    stateRoot: 'S',
    apply: true,
    deps: {
      runSyncPull: async (args) => {
        seen.push(args)
        return { ok: true, applied: true, report: 'PULL-REPORT', summary: { move: 2 } }
      },
      remoteRun: 'REMOTE-RUN-SENTINEL',
    },
  })
  const a = seen[0]
  ok(seen.length === 1, 'pull 只调一次下游')
  ok(a?.apply === true, 'pull 的 apply 原样透传（true）', String(a?.apply))
  ok(!('confirm' in (a ?? {})), 'pull 不传 confirm（那是推送的门）')
  ok(a?.timeoutMs === undefined, '没给 timeoutMs 就不塞这个键')
  ok(a?.deps?.remoteRun === 'REMOTE-RUN-SENTINEL', '下游自己的注入点照传')
  ok(!('runSyncPull' in (a?.deps ?? {})), '本层的桩名没有漏进下游 deps')
  ok(out.action === 'pull', '补了 action')
  ok(out.applied === true, 'pull 的 applied 取下游', String(out.applied))
  ok(out.report === 'PULL-REPORT', 'report 原样带出')
  ok(out.summary?.move === 2, '下游其余字段照样透传')

  const seenDefault = []
  await runSyncAction({
    action: 'pull', host: 'my-server', remotePath: '/srv/mem', memoryDir: 'M', stateRoot: 'S',
    deps: { runSyncPull: async (args) => { seenDefault.push(args); return { ok: true } } },
  })
  ok(seenDefault[0]?.apply === false, '没给 apply 就是 false（默认预演，不写盘）', String(seenDefault[0]?.apply))
}

group('7. runSyncAction：push 分派（confirm + apply 都透传）')
{
  const seen = []
  const out = await runSyncAction({
    action: 'push',
    host: 'my-server',
    remotePath: '/srv/sage/memory',
    memoryDir: 'M',
    stateRoot: 'S',
    apply: true,
    confirm: true,
    deps: {
      runSyncPush: async (args) => {
        seen.push(args)
        return { ok: true, applied: true, report: 'PUSH-REPORT', gate: { allow: true, reason: 'known_device' } }
      },
    },
  })
  const a = seen[0]
  ok(seen.length === 1, 'push 只调一次下游')
  ok(a?.confirm === true, 'push 的 confirm 原样透传（true）', String(a?.confirm))
  ok(a?.apply === true, 'push 的 apply 原样透传（true）', String(a?.apply))
  ok(a?.host === 'my-server' && a?.remotePath === '/srv/sage/memory', '目标主机与目录原样')
  ok(out.action === 'push', '补了 action')
  ok(out.applied === true, 'push 的 applied 取下游', String(out.applied))
  ok(out.report === 'PUSH-REPORT', 'report 原样带出')
  ok(out.gate?.allow === true, '门禁结论原样带出（面板要显示「门为什么过了」）')

  const seenIdle = []
  const idle = await runSyncAction({
    action: 'push', host: 'my-server', remotePath: '/srv/mem', memoryDir: 'M', stateRoot: 'S',
    deps: { runSyncPush: async (args) => { seenIdle.push(args); return { ok: true } } },
  })
  ok(seenIdle[0]?.confirm === false, '没给 confirm 就是 false（不替人点头）', String(seenIdle[0]?.confirm))
  ok(seenIdle[0]?.apply === false, '没给 apply 就是 false（默认预演）', String(seenIdle[0]?.apply))
  ok(idle.report === '', '下游没给 report 时补空串（UI 不会渲染出 undefined）', String(idle.report))
  ok(idle.applied === false, '下游没给 applied 时是 false，不会默认成「做过了」', String(idle.applied))
}

// ── 8. runSyncAction：下游抛错 ──────────────────────────────────
group('8. runSyncAction：下游抛错翻成一个码（UI 不用写两套分支）')
{
  let threw = false
  let out
  try {
    out = await runSyncAction({
      action: 'pull',
      host: 'my-server',
      remotePath: '/srv/mem',
      memoryDir: 'M',
      stateRoot: 'S',
      deps: {
        runSyncPull: async () => { throw new Error('连不上远端 `my-server`：超时（30000 ms）') },
      },
    })
  } catch {
    threw = true
  }
  ok(threw === false, '下游抛错时面板不跟着抛')
  ok(out?.ok === false && out?.code === 'sync_failed', '翻成 sync_failed（与工具那边同口径）', String(out?.code))
  ok(String(out?.error).includes('连不上远端'), '原话带出来（不吞细节）', String(out?.error))
  ok(out?.action === 'pull' && out?.applied === false && out?.report === '',
    '抛错时 action / applied / report 三个字段也在（UI 不用分支）')
}

console.log('')
console.log(`结果：${pass} passed, ${fail} failed`)
if (fail > 0) process.exit(1)
