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

/** ssh 默认超时。跨公网也够，卡住时宁可报错也不要挂着。 */
export const DEFAULT_TIMEOUT_MS = 20000

/** 单次清单输出的上限。130 个文件约 10 KB，给 4 MB 是「绝不可能撞上」的量级。 */
const MAX_BUFFER = 4 * 1024 * 1024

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
  const p = String(remotePath ?? '').trim()
  if (p === '') throw new Error('未配置远端记忆目录')
  if (/[\0\n\r]/.test(p)) throw new Error('远端记忆目录含控制字符，拒绝执行')
  const quoted = `'${p.replace(/'/g, `'\\''`)}'`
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
export async function fetchRemoteManifest({ host, remotePath, timeoutMs = DEFAULT_TIMEOUT_MS, run = defaultRun }) {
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
 * @param {{host: string, command: string, timeoutMs: number}} input
 * @returns {Promise<{stdout: string, stderr: string}>}
 */
function defaultRun({ host, command, timeoutMs }) {
  return new Promise((resolve, reject) => {
    execFile(
      'ssh',
      [
        '-o', 'BatchMode=yes',      // 绝不弹交互式密码提示：拿不到密钥就直接失败
        '-o', 'ConnectTimeout=10',
        host,
        command,
      ],
      { timeout: timeoutMs, maxBuffer: MAX_BUFFER, windowsHide: true },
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
