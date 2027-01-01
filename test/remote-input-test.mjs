#!/usr/bin/env node
/**
 * remote-input-test.mjs — 3.0.0 推送的前置件：往 ssh 的 stdin 写原始字节（`spawnSshInput`）。
 *
 * 推送要把 N 个文件的正文一次性灌给远端的 `sh -s`，而 `spawnSsh` 走的 `execFile` 给不了
 * stdin。换成 `spawn` 之后多出三条**只在真机上才发作**的失败，这一份就是钉住它们：
 *
 *   ① **字节一个都不能变**：正文经 stdin 出去、结果行从 stdout 回来，中文 / CRLF / NUL
 *      逐字节过得去（所以假 ssh 用 base64 回程，纯 ASCII 传输、解回来比字节）；
 *   ② **远端早退时 EPIPE 不能崩进程**：门禁不过的脚本不读 stdin 就 `exit 3`，
 *      本端还在灌 4 MB —— 结论必须是「退出码 3」，不是宿主进程被未捕获的 error 干掉；
 *   ③ **超时归自己管**：`ConnectTimeout` 管不了「连上了但远端没动静」，到点必须 kill
 *      并带出 `timedOut: true`。
 *
 * 被 spawn 的「假 ssh」是 `node -e <脚本>`：不需要真 ssh、不需要密钥、不碰网络。
 *
 * 用法: node test/remote-input-test.mjs
 */
import { spawn as realSpawn } from 'node:child_process'
import { spawnSsh, spawnSshInput, sshArgv } from '../lib/sync/remote.js'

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

/**
 * 把「假 ssh」注入进去：真跑 `node -e <script>`，只把 argv / 命令换掉。
 * `args` 不转发 —— 正是要证明调用方拼出来的那条命令在这里无关紧要（我们测的是 stdin 通道）。
 */
function fakeSsh(script) {
  return (cmd, args, opts) => realSpawn(process.execPath, ['-e', script], opts)
}

/** 起一次 `spawnSshInput`，公共默认值集中在这里。 */
function call(script, extra) {
  return spawnSshInput({
    host: 'my-remote-host',
    command: 'sh -s',
    input: '',
    timeoutMs: 10000,
    spawn: fakeSsh(script),
    ...extra,
  })
}

// ── 1. 纯函数：ssh 的公共前缀 ────────────────────────────────────────
group('1. sshArgv —— 两条 ssh 通道共用的前缀（不变量）')
{
  // 逐项钉死：`spawnSsh` 与 `spawnSshInput` 都靠 `[...sshArgv(host), command]` 拼 argv，
  // 这里一变，两条通道就可能在「BatchMode / 超时 / 主机名」上悄悄分叉。
  const a = sshArgv('h')
  ok(Array.isArray(a), '返回数组')
  ok(a.length === 6, '前缀含 -- 与主机名、不含 command（6 个元素）', String(a.length))
  ok(a[0] === '-o' && a[1] === 'BatchMode=yes', '第 1 组是 BatchMode=yes（拿不到密钥就失败，不弹密码提示）')
  ok(a[2] === '-o' && a[3] === 'ConnectTimeout=10', '第 2 组是 ConnectTimeout=10')
  ok(a[4] === '--', '第 5 项是 --（在主机名之前终止选项解析）', String(a[4]))
  ok(a[5] === 'h', '最后一项是主机名本身')
  ok(JSON.stringify(a) === JSON.stringify(['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '--', 'h']),
    '整体逐项相等（钉住顺序与字面量）')
  // 每次返回新数组：调用方 `[..., command]` 展开后不该污染下一次。
  const b = sshArgv('h')
  b.push('污染')
  ok(sshArgv('h').length === 6, '返回的是新数组，调用方追加 command 不会污染下一次')

  // 阶段 1 同步安全：前导 - 会被 ssh 当成选项（-oProxyCommand=...），必须拒绝。
  const rejected = (host) => {
    try { sshArgv(host); return false } catch { return true }
  }
  ok(rejected('-oProxyCommand=calc') && rejected('--help') && rejected('-h'), '拒绝前导 - / --（ssh 选项注入）')
  ok(rejected('grey cloud') && rejected('grey\tcloud') && rejected('grey\ncloud') && rejected('grey\rcloud'), '拒绝空白与控制字符')
  ok(rejected('grey\0cloud') && rejected('grey\u007fcloud'), '拒绝 NUL / DEL')
  ok(rejected('') && rejected('   ') && rejected(undefined) && rejected(null) && rejected(42), '拒绝空串/非字符串')
  ok(rejected('  h') && rejected('h  '), '拒绝带首尾空白的值（调用方应先 trim）')
  ok(rejected('h'.repeat(256)), '拒绝超长主机名')
  // 合法形状不能被误杀：SSH 别名、域名、Tailscale MagicDNS、user@host、IP。
  ok(sshArgv('h')[5] === 'h' && sshArgv('my-server')[5] === 'my-server', '合法 SSH 别名原样通过')
  ok(sshArgv('my-server.tail1234.ts.net')[5] === 'my-server.tail1234.ts.net', 'Tailscale MagicDNS 名称原样通过')
  ok(sshArgv('ubuntu@my-server')[5] === 'ubuntu@my-server' && sshArgv('root@host.example.com')[5] === 'root@host.example.com', '合法 user@host 原样通过')
  ok(sshArgv('192.168.1.10')[5] === '192.168.1.10' && sshArgv('fd7a:115c:a1e0::5')[5] === 'fd7a:115c:a1e0::5' && sshArgv('[fd7a:115c:a1e0::5]')[5] === '[fd7a:115c:a1e0::5]', 'IPv4 / IPv6 字面量原样通过')
}

// ── 2. 字节往返 ──────────────────────────────────────────────────
group('2. stdin → stdout 逐字节往返（中文 / CRLF / NUL / 高位字节）')
{
  // 假 ssh：把 stdin 全部读完后用 base64 吐回来 —— 回程是纯 ASCII，收集成字符串不会
  // 被任何解码折损，于是比的就是真正的字节。
  const echoB64 = `
    const cs = []
    process.stdin.on('data', (c) => cs.push(c))
    process.stdin.on('end', () => process.stdout.write(Buffer.concat(cs).toString('base64')))
  `
  const payload = Buffer.concat([
    Buffer.from('--- 记忆正文 ---\r\n中文标题：跨设备推送\r\n', 'utf8'),
    Buffer.from([0x00, 0x00, 0x0d, 0x0a]),       // NUL 与 CRLF：正文里都可能出现
    Buffer.from([0xff, 0x80, 0xfe]),             // 非法 UTF-8 序列：先解码再编回去就会改写
    Buffer.from('尾部 😀\n', 'utf8'),             // 四字节 emoji
  ])
  const out = await call(echoB64, { input: payload })
  const back = Buffer.from(out.stdout, 'base64')
  ok(back.equals(payload), '回程字节与去程完全相同（含 NUL / 非法 UTF-8 / emoji）',
    `${back.length} vs ${payload.length}`)
  ok(out.stdout.length === Math.ceil(payload.length / 3) * 4, '回程长度与 base64 分块相符')
  ok(out.stderr === '', '假 ssh 没往 stderr 写东西')
  // 字符串输入按 utf8 编：同一个中文串，字符串与 Buffer 两条入口必须等价。
  const s = '中文\n'
  const viaStr = await call(echoB64, { input: s })
  ok(Buffer.from(viaStr.stdout, 'base64').equals(Buffer.from(s, 'utf8')),
    '字符串入参按 utf8 编（与等价的 Buffer 一致）')
}

// ── 3. 早退：EPIPE 存活 ───────────────────────────────────────────
group('3. 远端早退（不读 stdin 就 exit 3）—— EPIPE 不许崩进程')
{
  // 门禁不过的真实形状：脚本立刻退出，一个字节都不读。本端还在灌 4 MB，管道另一头已关。
  const earlyExit = `process.exit(3)`
  const err = await rejects(() => call(earlyExit, { input: Buffer.alloc(4 * 1024 * 1024, 0x41) }))
  ok(err !== null, '确实 reject（没有假装成功）')
  ok(err?.code === 3, '退出码原样带出来（code === 3）', String(err?.code))
  ok(err?.timedOut === false, '不是超时（timedOut === false）')
  ok(typeof err?.stderr === 'string', 'stderr 是字符串（即使它为空）', typeof err?.stderr)
  // 这一条是真正的判据：上面四条能跑到这儿，说明 EPIPE 没有把进程带走。
  ok(true, '灌 4 MB 到已关闭的管道之后，进程仍然活着并给出了结论')
}

// ── 4. 超时 ─────────────────────────────────────────────────────
group('4. 远端卡住 —— 到点自己 kill，带出 timedOut')
{
  // `ConnectTimeout=10` 管不到这一种：连上了、脚本却不干活。
  const slow = `process.stdin.resume(); setTimeout(() => {}, 5000)`
  const t0 = Date.now()
  const err = await rejects(() => call(slow, { timeoutMs: 300 }))
  const elapsed = Date.now() - t0
  ok(err !== null, '确实 reject')
  ok(err?.timedOut === true, 'timedOut === true（上层靠它区分「网断」与「远端没动静」）')
  ok(err?.code === null, '没有退出码（还没退就被我们杀了）', String(err?.code))
  ok(elapsed < 3000, '300 ms 就收工，没有陪着等满 5 秒', `${elapsed} ms`)
  ok(typeof err?.stderr === 'string', 'stderr 仍是字符串')
}

// ── 5. stdout 上限 ──────────────────────────────────────────────
group('5. 远端把正文当结果印出来 —— stdout 封顶 too_bige')
{
  // 真机上对应「脚本写错成 cat 正文」：不拦的话 1.36 MB 的记忆会先进内存再进上下文。
  const flood = `process.stdout.write(Buffer.alloc(6 * 1024 * 1024, 0x42))`
  const err = await rejects(() => call(flood))
  ok(err !== null, '确实 reject')
  ok(err?.code === 'too_big', 'code === "too_bige"（与超时、退出码可区分）', String(err?.code))
  ok(err?.timedOut === false, '不是超时')
}

// ── 6. stderr 原样与空输入 ────────────────────────────────────────
group('6. 成功路径的两个边角')
{
  // stderr 不 trim：上层要按原样判断（比如远端脚本用它做机器可读的结果行）。
  const noisy = `
    process.stdin.resume()
    process.stdin.on('end', () => {
      process.stderr.write('  两边留白 \\n')
      process.stdout.write('done')
    })
  `
  const out = await call(noisy, { input: 'x' })
  ok(out.stdout === 'done', 'stdout 收到结果行')
  ok(out.stderr === '  两边留白 \n', 'stderr 原样返回，首尾空白没有被 trim', JSON.stringify(out.stderr))
  // 空输入也要能把 stdin 关掉（否则远端 `sh -s` 会一直等，然后撞超时）。
  const noInput = `process.stdin.resume(); process.stdin.on('end', () => process.stdout.write('closed'))`
  const out2 = await call(noInput)
  ok(out2.stdout === 'closed', '空输入会立刻 end()，远端能读到 EOF')
}

group('7. spawnSsh 必须关掉 stdin —— 真机上 15% 概率等 EOF 挂满超时')
{
  // 这条不是洁癖：`execFile` 默认给子进程开一条 stdin 管道且从不关闭，Windows 的
  // `ssh.exe` 在某些时序下会等它，命令跑完了也不退出，一路挂到 timeout。
  // 2026-12-05 真机实测 20 次里 3 次白等满 30 秒，而报出来的字是「连不上远端」。
  // 用假的 execFile 验「关没关」，不需要真 ssh。
  const makeChild = () => {
    const state = { ended: 0 }
    return {
      state,
      child: { stdin: { end() { state.ended += 1 } } },
    }
  }

  const a = makeChild()
  let seen = null
  const okExec = (file, argv, opts, cb) => {
    seen = { file, argv, opts }
    setTimeout(() => cb(null, 'out', 'err'), 0)
    return a.child
  }
  const res = await spawnSsh({ host: 'my-host', command: 'echo hi', timeoutMs: 1234, exec: okExec })
  ok(a.state.ended === 1, 'stdin.end() 被调了一次（这是这条缺陷的修复本体）', String(a.state.ended))
  ok(res.stdout === 'out' && res.stderr === 'err', '返回值不受影响')
  ok(seen.file === 'ssh', '仍然是调 ssh')
  ok(seen.argv[seen.argv.length - 1] === 'echo hi', '命令仍追加在 sshArgv 之后')
  ok(seen.argv.includes('my-host'), '主机名在 argv 里')
  const dashAt = seen.argv.indexOf('--')
  ok(dashAt === 4, '-- 位于两个 -o 选项之后（第 5 项）', String(dashAt))
  ok(dashAt >= 0 && seen.argv[dashAt + 1] === 'my-host', '主机名紧跟在 -- 之后（顺序正确）', JSON.stringify(seen.argv))
  ok(seen.opts.timeout === 1234 && seen.opts.windowsHide === true, '超时与 windowsHide 语义没变')
  ok(seen.opts.encoding === 'utf8', '默认按 utf8 收（清单是文本）')

  const b = makeChild()
  const bufExec = (file, argv, opts, cb) => {
    setTimeout(() => cb(null, Buffer.from('bytes'), Buffer.from('')), 0)
    return b.child
  }
  const bufRes = await spawnSsh({ host: 'h', command: 'c', timeoutMs: 1, encoding: 'buffer', exec: bufExec })
  ok(Buffer.isBuffer(bufRes.stdout), 'encoding=buffer 时 stdout 原样是 Buffer（拉正文靠它算 sha256）')
  ok(b.state.ended === 1, 'buffer 通道同样关 stdin')

  const c = makeChild()
  const errExec = (file, argv, opts, cb) => {
    const err = Object.assign(new Error('Command failed'), { killed: true, signal: 'SIGTERM', code: null })
    setTimeout(() => cb(err, '', 'boom'), 0)
    return c.child
  }
  const err = await rejects(() => spawnSsh({ host: 'h', command: 'c', timeoutMs: 1, exec: errExec }))
  ok(err !== null, '失败仍然 reject')
  ok(err?.timedOut === true, 'timedOut 语义保留（killed / SIGTERM → true）')
  ok(err?.stderr === 'boom', 'stderr 带回去')
  ok(c.state.ended === 1, '失败路径也关了 stdin')

  // 子进程已经没了、管道已销毁：`stdin.end()` 抛错不该让整次调用炸掉。
  const d = { stdin: { end() { throw new Error('destroyed') } } }
  const throwExec = (file, argv, opts, cb) => {
    setTimeout(() => cb(null, 'still-ok', ''), 0)
    return d
  }
  const survived = await spawnSsh({ host: 'h', command: 'c', timeoutMs: 1, exec: throwExec })
  ok(survived.stdout === 'still-ok', 'end() 抛错被吞掉，结论仍看回调')

  // 非法主机名必须在起 ssh 之前就被拒绝：注入执行器一次都不能被调用。
  let called = false
  const badHost = await rejects(() => spawnSsh({
    host: '-oProxyCommand=calc', command: 'c', timeoutMs: 1,
    exec: () => { called = true; throw new Error('不该起 ssh') },
  }))
  ok(badHost !== null && String(badHost.message).includes('主机'), 'spawnSsh 对前导 - 的主机名直接拒绝', String(badHost?.message))
  ok(called === false, '主机名非法时执行器一次都没调')
}

// ── 8. stderr 缓冲上限 ──────────────────────────────────────────────
group('8. 远端狂写 stderr —— 64 KB 封顶，只追加一次截断标记，进程正常结束')
{
  // 两条 spawn 通道共用同一份 sshArgv：spawnSshInput 的 argv 里也必须带 --。
  let spawned = null
  const capture = (cmd, argv, opts) => {
    spawned = { cmd, argv }
    return realSpawn(process.execPath, ['-e', `process.stdin.resume(); process.stdin.on('end', () => process.exit(0))`], opts)
  }
  await spawnSshInput({ host: 'my-remote-host', command: 'sh -s', input: '', timeoutMs: 10000, spawn: capture })
  ok(spawned?.cmd === 'ssh' && JSON.stringify(spawned.argv) === JSON.stringify([...sshArgv('my-remote-host'), 'sh -s']),
    'spawnSshInput 也走同一份 sshArgv（-- 在主机名之前、command 在最后）', JSON.stringify(spawned?.argv))
  let badSpawned = false
  const badErr = await rejects(() => spawnSshInput({
    host: '-oProxyCommand=calc', command: 'sh -s', input: '',
    spawn: () => { badSpawned = true; throw new Error('不该起 ssh') },
  }))
  ok(badErr !== null && badSpawned === false, 'spawnSshInput 对前导 - 的主机名直接拒绝，spawn 一次都没调')

  const limit = 64 * 1024
  const flood = `
    process.stdin.resume()
    process.stdin.on('end', () => {
      const chunk = Buffer.alloc(16 * 1024, 0x45)
      let n = 12
      const pump = () => {
        if (n-- > 0) { process.stderr.write(chunk, pump); return }
        process.stdout.write('done')
      }
      pump()
    })
  `
  const out = await call(flood, { input: 'x' })
  const bytes = Buffer.byteLength(out.stderr, 'utf8')
  const marks = out.stderr.split('截断').length - 1
  ok(out.stdout === 'done', 'stderr 超限不影响 stdout 结果，进程正常退出')
  ok(bytes > limit, 'stderr 确实超过 64 KB 上限（用例有触发封顶）', `${bytes} > ${limit}`)
  ok(bytes <= limit + 256, 'stderr 正文只保留 64 KB 再加一条短标记', `${bytes} 字节`)
  ok(marks === 1, '截断标记只出现一次（不是每个超限 chunk 各加一次）', `${marks} 次`)
  ok(out.stderr.startsWith('EEEE'), '前 64 KB 的 stderr 内容按原样保留')

  // 非零退出路径：退出码语义不变，stderr 同样封顶且只带一次标记。
  const failFlood = `
    process.stdin.resume()
    process.stdin.on('end', () => {
      process.stderr.write(Buffer.alloc(200 * 1024, 0x46), () => process.exit(7))
    })
  `
  const err = await rejects(() => call(failFlood, { input: 'x' }))
  ok(err !== null && err.code === 7, '退出码仍原样带出（code === 7）', String(err?.code))
  ok(err?.timedOut === false, '不是超时（timedOut === false）')
  const errBytes = Buffer.byteLength(String(err?.stderr ?? ''), 'utf8')
  const errMarks = String(err?.stderr ?? '').split('截断').length - 1
  ok(errBytes <= limit + 256 && errMarks === 1, '失败路径的 stderr 同样封顶且标记只一次', `${errBytes} 字节 / ${errMarks} 次`)

  // 超时路径的现有语义不变：到点仍 kill 并带出 timedOut，stderr 照样封顶。
  const slowFlood = `
    process.stdin.resume()
    process.stderr.write(Buffer.alloc(200 * 1024, 0x47))
    setTimeout(() => {}, 5000)
  `
  const timedOut = await rejects(() => call(slowFlood, { input: 'x', timeoutMs: 300 }))
  ok(timedOut !== null && timedOut.timedOut === true, '狂写 stderr 时超时仍归自己管（timedOut === true）')
  ok(Buffer.byteLength(String(timedOut?.stderr ?? ''), 'utf8') <= limit + 256, '超时带出的 stderr 也被封顶', String(Buffer.byteLength(String(timedOut?.stderr ?? ''), 'utf8')))
}

console.log('')
console.log(`结果：${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
