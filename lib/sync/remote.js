/**
 * sync 层 —— **远端清单**（IO）。整个 sync 模块里**唯一会起子进程的地方**。
 *
 * 为什么是 ssh 而不是自研传输：2026-11-24 的决策级调研（§5.1 / §5.3）实测过本机现状 ——
 * `ssh` / `scp` / `tar` 都在，`rsync` 缺失，`~/.ssh/config` 里已有主机条目。
 * 传输零新增配置、零常驻进程，符合 D34「不引入第二个进程」。
 *
 * 为什么只拉清单不拉内容：2.27.0 的承诺是「一个字节都不写」。
 * 清单本身就是 130 个文件 × 72 字节 ≈ 10 KB，比整份记忆（1.36 MB）小两个数量级。
 *
 * 安全：`remotePath` 来自设置（人填的），但仍然是**要进远端 shell 的字符串** ——
 * 一律单引号包裹并转义内部单引号，拒绝换行与控制字符。主机名同样不拼进命令。
 */
import { execFile, spawn as spawnProcess } from 'node:child_process'
import { isValidSshHost } from './host.js'

/**
 * ssh 默认超时。跨公网也够，卡住时宁可报错也不要挂着。
 *
 * 20 → 30 秒（2.28.0，2026-12-03 真机实测）：经 Tailscale 到一台自建主机的 SSH 握手
 * 稳定要 5–6 秒、偶发 14 秒以上，20 秒的上限在连续调用时会真的撞上 —— 而它撞上时
 * 报的是「连不上远端」，读起来像主机挂了，实际只是握手慢。30 秒仍然有界，
 * 而且比「把慢当成断」更接近事实。
 */
export const DEFAULT_TIMEOUT_MS = 30000

/** 单次清单输出的上限。130 个文件约 10 KB，给 4 MB 是「绝不可能撞上」的量级。 */
const MAX_BUFFER = 4 * 1024 * 1024

/** stderr 的收集上限。错误信息通常几 KB；超限只保留前 64 KB，再拼一条截断标记。 */
const MAX_STDERR = 64 * 1024

/** stderr 超限时只追加一次的标记（不写进 errChunks，避免每个 chunk 各加一次）。 */
const STDERR_TRUNCATED_MARKER = '\n...[stderr 超过 64 KB，已截断]...\n'

/**
 * 把一个「要进远端 shell 的字符串」包成单引号字面量。
 *
 * 三条理由逐条对应一次真实失败：
 *   1. **控制字符一律拒**：换行能把一条命令拆成两条，而远端执行的是 `cd ... && ...` 的组合；
 *   2. **单引号内部转义**用 `'\''` —— POSIX shell 里单引号内不能转义，只能先闭合再拼；
 *      文件名的字符集里没有排除单引号，所以这不是理论问题；
 *   3. **错误里不回声原文**：路径来自设置、文件名来自远端清单，两者都可能是外部输入，
 *      把原文拼进异常消息会在日志里留下它（2.25.0 的审计纪律）。
 *
 * @param {string} value
 * @param {string} [label] — 错误文案里的字段名（默认「参数」）
 * @returns {string}
 */
export function quoteForShell(value, label = '参数') {
  const s = String(value ?? '').trim()
  if (s === '') throw new Error(`未配置${label}`)
  if (/[\0\n\r]/.test(s)) throw new Error(`${label}含控制字符，拒绝执行`)
  // `~` **不会**在单引号里被 shell 展开 —— 2026-12-03 真机踩到：
  //   `cd '~/sage-mem-sync-probe/memory'` → `没有那个文件或目录`
  // 所以把开头的 `~` 换成 `$HOME`，并且它必须留在引号**外**才会被求值：
  //   `cd "$HOME"'/sage-mem-sync-probe/memory'`
  // 其余部分照旧单引号包裹（拼接后仍是同一个词，空格与控制字符都不会漏出去）。
  if (s === '~') return '"$HOME"'
  if (s.startsWith('~/')) return `"$HOME"${quoteLiteral(s.slice(1))}`
  if (s.startsWith('~')) {
    // `~user/path` 的展开规则依赖远端账户表，猜错就是「默默读错目录」。明确拒绝。
    throw new Error(`${label}用了 \`~用户\` 形式，无法安全展开，请填绝对路径或只用 \`~\``)
  }
  return quoteLiteral(s)
}

/** 单引号字面量（`quoteForShell` 的底半截）。 */
function quoteLiteral(s) {
  return `'${s.replace(/'/g, `'\\''`)}'`
}

/**
 * 生成在**远端**执行的命令。
 *
 * `-exec sha256sum {} +` 比 `-exec ... \;` 少起 N-1 个进程；
 * `-maxdepth 1` 把子目录排除在外（与本地 `readdir` 的口径一致）。
 *
 * @param {string} remotePath — 远端记忆目录（绝对路径或 `~` 开头）
 * @returns {string}
 */
export function buildRemoteCommand(remotePath) {
  const quoted = quoteForShell(remotePath, '远端记忆目录')
  return `cd ${quoted} && find . -maxdepth 1 -type f -name '*.md' -exec sha256sum {} +`
}

/**
 * 跑一次 ssh，拿回 `sha256sum` 的原始输出。
 *
 * 失败一律**抛错**，不返回半成品 —— 报告的第 3 条验收判据是
 * 「远端不可达时明确报错退出，不产生任何半成品状态」。
 *
 * @param {object} input
 * @param {string} input.host — `~/.ssh/config` 里的主机别名
 * @param {string} input.remotePath
 * @param {number} [input.timeoutMs]
 * @param {Function} [input.run] — 注入点（测试用假执行器替换真 ssh）
 * @returns {Promise<{stdout: string, stderr: string}>}
 */
export async function fetchRemoteManifest({ host, remotePath, timeoutMs = DEFAULT_TIMEOUT_MS, run = spawnSsh }) {
  const h = String(host ?? '').trim()
  if (h === '') throw new Error('未配置远端主机（SSH 别名）')
  if (!isValidSshHost(h)) throw new Error('远端主机名不合法（不能以 - 开头，不能含空白、控制字符或非法字符）')

  const command = buildRemoteCommand(remotePath)

  let out
  try {
    out = await run({ host: h, command, timeoutMs })
  } catch (err) {
    const reason = err?.timedOut
      ? `超时（${timeoutMs} ms）`
      : String(err?.stderr ?? '').trim() || String(err?.message ?? err)
    throw new Error(`连不上远端 \`${h}\`：${reason}`)
  }

  const stdout = String(out?.stdout ?? '')
  const stderr = String(out?.stderr ?? '').trim()
  // `cd` 失败时 find 会静默输出空 —— 空输出 + 非空 stderr 一律当错误，
  // 否则「远端目录填错了」会被读成「远端一条记忆都没有」，然后本地全部显示为「远端已删」。
  if (stdout.trim() === '' && stderr !== '') {
    throw new Error(`远端执行失败：${stderr}`)
  }
  return { stdout, stderr }
}

/**
 * ssh 的**公共前缀**（不含远端命令本身）。
 *
 * 抽出来不是为了少打几个字，而是 3.0.0 的推送要走**另一条通道**：`execFile` 只能读、
 * 写不了 stdin，推送必须换成 `child_process.spawn`（`spawnSshInput`）。两条通道的
 * `BatchMode` / `ConnectTimeout` / 主机名必须**逐字节相同** —— 否则会出现「拉取连得上、
 * 推送连不上」这种只在一条腿上发作的问题，而它的现场最难复现。
 *
 * @param {string} host — `~/.ssh/config` 里的主机别名
 * @returns {string[]} 前缀（调用方自行追加 `command`）
 */
export function sshArgv(host) {
  // 前导 `-` 会被 ssh 当成选项（如 `-oProxyCommand=...`）。即使下面已经加 `--`，
  // 入口处也直接拒绝，别把「能不能当成选项」交给参数解析顺序。
  if (!isValidSshHost(host)) throw new Error('远端主机名不合法（不能以 - 开头，不能含空白、控制字符或非法字符）')
  return [
    '-o', 'BatchMode=yes',      // 绝不弹交互式密码提示：拿不到密钥就直接失败
    '-o', 'ConnectTimeout=10',
    '--',                       // 主机名之前的选项终止符：后面即使误传以 - 开头的词也只会被当作目标
    host,
  ]
}

/**
 * 真正调 ssh。抽成独立函数是为了让测试能整条绕开（`run` 注入点）。
 *
 * 2.28.0 起多一个 `encoding`：拉正文时要**原始字节**（sha256 必须按字节算，
 * 先解码成字符串再编回去会在非法 UTF-8 上悄悄改写内容）。默认仍按 utf8 ——
 * 清单是文本，调用方不必关心。
 *
 * ⚠️ **必须把 stdin 关掉**（2026-12-05 真机实测，别再删）：
 * `execFile` 默认给子进程开一条 stdin 管道并且**从不关闭**。Windows 上的 `ssh.exe`
 * 在某些时序下会等 stdin，命令早就跑完了它也不退出，一路挂到调用方的 `timeout`
 * 把它 SIGTERM 掉 —— 于是每 20 次里有 3 次白等满 30 秒，报出来的却是
 * 「连不上远端」，读起来像主机挂了。同一批命令关掉 stdin 之后 20/20 全通、
 * 中位耗时没变（≈0.4 s）。探门 / 清单 / 取正文三条路都走这个函数，
 * 一次推送要 2–4 条 ssh —— 不修的话单次推送有三到五成概率白等。
 *
 * @param {{host: string, command: string, timeoutMs: number, encoding?: string, exec?: Function}} input
 * @param {Function} [input.exec] — 注入点（测试用假 `execFile` 验「stdin 真的被关了」）
 * @returns {Promise<{stdout: string|Buffer, stderr: string|Buffer}>}
 */
export function spawnSsh({ host, command, timeoutMs, encoding = 'utf8', exec = execFile }) {
  return new Promise((resolve, reject) => {
    const child = exec(
      'ssh',
      [...sshArgv(host), command],
      { timeout: timeoutMs, maxBuffer: MAX_BUFFER, windowsHide: true, encoding },
      (err, stdout, stderr) => {
        if (err) {
          const e = new Error(err.message)
          e.stderr = stderr
          e.timedOut = err.killed === true || err.signal === 'SIGTERM'
          e.code = err.code
          reject(e)
          return
        }
        resolve({ stdout, stderr })
      },
    )
    // 见上面那段：这条管道不关，ssh 就会在某些时序下等一个永远不会来的 EOF。
    // 命令本身不需要 stdin（我们从不往里写），直接给一个 EOF 是最便宜的解法。
    try {
      child.stdin?.end()
    } catch {
      // 子进程已经退出、管道已销毁：与我们无关，结论仍由回调决定。
    }
  })
}

/**
 * 往 ssh 的 stdin 写**原始字节**，把它的 stdout / stderr 收回来（都是字符串）。
 *
 * 为什么需要它：3.0.0 的推送要把 N 个文件的正文**一次性**灌给远端的 `sh -s` 脚本 ——
 * 一次握手传完整批，而不是每个文件起一条 ssh。`spawnSsh` 走的是 `execFile`，
 * 它只能读 stdout、给不了 stdin，所以这条路必须换成 `child_process.spawn`。
 *
 * 三个坑，各对应一种真实失败：
 *
 *   1. **EPIPE 必须吞掉**。远端脚本通常先做门禁（版本、目录、锁）再读正文；门禁一不过就
 *      `exit 1` 收工。我们这边还在 `stdin.write`，管道另一头已经关了 —— 没人接的 `'error'`
 *      事件会**直接把宿主进程崩掉**，而真相只是「远端拒绝了这次推送」。所以 stdin 的 error
 *      一律丢弃，结论只看退出码与 stderr。
 *   2. **超时不能指望 ssh 自己**。`ConnectTimeout=10` 管的是 TCP 握手，管不了「连上了，
 *      但远端卡在读锁 / 等另一台机器」。到点必须自己 `kill`，并带出 `timedOut: true`，
 *      让上层分得清「网断了」和「远端还活着但没动静」。
 *   3. **stdout 只用来读脚本的结果行**，所以按 utf8 收字符串并封顶 `MAX_BUFFER`：
 *      远端脚本一旦写错成 `cat 正文`，这道闸门会在炸内存之前先掐掉它（`code: 'too_big'`）。
 *
 * 正文本身走 stdin，因此这里**不需要** `encoding: 'buffer'`；也不要设 `shell: true` ——
 * 那样 `command` 会被本机 shell 再解析一遍，引号规则全变。
 *
 * @param {object} input
 * @param {string} input.host — `~/.ssh/config` 里的主机别名
 * @param {string} input.command — 远端子命令（如 `sh -s`）
 * @param {Buffer|string} input.input — 写进 stdin 的内容；字符串按 utf8 编
 * @param {number} [input.timeoutMs]
 * @param {Function} [input.spawn] — 注入点（测试用 `node -e` 顶替真 ssh）
 * @returns {Promise<{stdout: string, stderr: string}>}
 */
export function spawnSshInput({ host, command, input, timeoutMs = DEFAULT_TIMEOUT_MS, spawn = spawnProcess }) {
  return new Promise((resolve, reject) => {
    const child = spawn('ssh', [...sshArgv(host), command], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })

    const outChunks = []
    const errChunks = []
    let outBytes = 0
    let errBytes = 0
    let errTruncated = false
    let settled = false
    let timer = null

    const stdoutText = () => Buffer.concat(outChunks).toString('utf8')
    // 截断标记不写进 errChunks：`stderrText()` 被调用多次（超时 / 失败 / close）时，
    // 靠 `errTruncated` 保证标记只拼一次。标记本身不计入 64 KB 正文上限，但很短。
    const stderrText = () => {
      const text = Buffer.concat(errChunks).toString('utf8')
      return errTruncated ? `${text}${STDERR_TRUNCATED_MARKER}` : text
    }

    function done(fn, value) {
      if (settled) return
      settled = true
      if (timer) { clearTimeout(timer); timer = null }
      fn(value)
    }

    function fail(message, fields) {
      const e = new Error(message)
      Object.assign(e, fields)
      done(reject, e)
    }

    // 见上面第 1 条：远端早退会让这里 EPIPE，宁可什么都没有也不能抛出去。
    child.stdin.on('error', () => {})

    child.stdout.on('data', (chunk) => {
      if (settled) return
      outBytes += chunk.length
      outChunks.push(chunk)
      if (outBytes > MAX_BUFFER) {
        try { child.kill('SIGTERM') } catch { /* 已经退出了就算了 */ }
        fail(`远端输出超过 ${MAX_BUFFER} 字节上限`, { code: 'too_big', stderr: stderrText(), timedOut: false })
      }
    })

    // stderr 是远端脚本可以随便写的流：不清空的话 `cat 大文件 >&2` 或 ssh 自己
    // 狂吐错误会无上限吃内存。只留前 64 KB；超限后停止累积，返回时只追加一次标记。
    child.stderr.on('data', (chunk) => {
      if (settled || errTruncated) return
      const remaining = MAX_STDERR - errBytes
      if (chunk.length > remaining) {
        if (remaining > 0) errChunks.push(chunk.subarray(0, remaining))
        errBytes = MAX_STDERR
        errTruncated = true
        return
      }
      errChunks.push(chunk)
      errBytes += chunk.length
    })

    timer = setTimeout(() => {
      try { child.kill('SIGTERM') } catch { /* 同上 */ }
      fail(`ssh 超时（${timeoutMs} ms）`, { code: null, stderr: stderrText(), timedOut: true })
    }, timeoutMs)

    child.on('error', (err) => {
      // 子进程压根没起来（ssh 不在 PATH、别名解析失败）：没有退出码，也没有 stderr。
      fail(String(err?.message ?? err), { code: err?.code ?? null, stderr: stderrText(), timedOut: false })
    })

    child.on('close', (code) => {
      if (settled) return
      if (code === 0) { done(resolve, { stdout: stdoutText(), stderr: stderrText() }); return }
      fail(`ssh 退出码 ${code}`, { code, stderr: stderrText(), timedOut: false })
    })

    const payload = Buffer.isBuffer(input) ? input : Buffer.from(String(input ?? ''), 'utf8')
    try {
      child.stdin.end(payload)
    } catch {
      // stdin 已随子进程销毁（极快的早退）：同样交给退出码判定。
    }
  })
}
