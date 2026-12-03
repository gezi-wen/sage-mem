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
import { execFile } from 'node:child_process'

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
  if (/\s|[\0\n\r]/.test(h)) throw new Error('远端主机名不合法（含空白或控制字符）')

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
 * 真正调 ssh。抽成独立函数是为了让测试能整条绕开（`run` 注入点）。
 *
 * 2.28.0 起多一个 `encoding`：拉正文时要**原始字节**（sha256 必须按字节算，
 * 先解码成字符串再编回去会在非法 UTF-8 上悄悄改写内容）。默认仍按 utf8 ——
 * 清单是文本，调用方不必关心。
 *
 * @param {{host: string, command: string, timeoutMs: number, encoding?: string}} input
 * @returns {Promise<{stdout: string|Buffer, stderr: string|Buffer}>}
 */
export function spawnSsh({ host, command, timeoutMs, encoding = 'utf8' }) {
  return new Promise((resolve, reject) => {
    execFile(
      'ssh',
      [
        '-o', 'BatchMode=yes',      // 绝不弹交互式密码提示：拿不到密钥就直接失败
        '-o', 'ConnectTimeout=10',
        host,
        command,
      ],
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
  })
}
