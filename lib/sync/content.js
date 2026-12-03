/**
 * sync 层 —— **远端正文**（IO，2.28.0）。
 *
 * 2.27.0 只拉清单（130 × 72 字节 ≈ 10 KB）。要搬文件就得把正文拉回来，
 * 但**只拉需要处理的那些**：清单给了 sha256，能算出「哪几个文件值得占用带宽」。
 *
 * 四条纪律：
 *   1. **一条 ssh 拉完全部正文**。2026-12-03 真机踩到：经 Tailscale 到一台自建主机
 *      单次握手 5–20 秒且会抖动，每个文件一条命令时「第 3 次往返」就卡到超时。
 *      把 N 次往返压成 1 次，是这个功能真实可用与否的分界。
 *   2. **按字节比 sha256**。先解码成字符串再编回去，会在非法 UTF-8 上悄悄改写内容 ——
 *      而 sha256 正是唯一的传输校验手段，改写了就再也验不出来。
 *   3. **长度前缀而不是分隔符**。文件正文里出现分隔符只是时间问题；`wc -c` 给的是
 *      字节数，按字节切永远对得上（文件末尾有没有换行都一样）。
 *   4. **失败是值，不是异常**（除配置不合法外）。单个文件失败不该让整批失败 ——
 *      其余文件照搬，报告点名这一个。
 *
 * 安全：文件名来自远端清单（**外部输入**），必须先过 `isSafeSyncName`；
 * 远端目录与文件名进 shell 前都过 `quoteForShell`。
 */
import { createHash } from 'node:crypto'
import { isSafeSyncName } from './policy.js'
import { DEFAULT_TIMEOUT_MS, quoteForShell, spawnSsh } from './remote.js'

/**
 * 单个文件的字节上限。
 *
 * 记忆条目上限是 512 KB（注入侧的单文件上限），这里给 8 MB 是「正常文件绝不可能撞上、
 * 但恶意大文件也进不来」的量级。超了不截断 —— 截断一份记忆等于悄悄改内容。
 */
const MAX_CONTENT_BYTES = 8 * 1024 * 1024

/**
 * 生成远端取正文的命令。
 *
 * 每个文件输出「长度行 + 原样字节」；文件不存在时输出 `ERR` 行（**不输出正文**），
 * 这样后面文件的偏移量不会被带歪。
 *
 * @param {string} remotePath
 * @param {string[]} names
 * @returns {string}
 */
export function buildContentsCommand(remotePath, names = []) {
  const dir = quoteForShell(remotePath, '远端记忆目录')
  const list = names.map((n) => quoteForShell(n, '文件名')).join(' ')
  return `cd ${dir} && for f in ${list}; do `
    + 'if [ -f "$f" ]; then printf \'%s\\n\' "$(wc -c < "$f")"; cat -- "$f"; else printf \'ERR\\n\'; fi; '
    + 'done'
}

/**
 * 批量拉正文。
 *
 * @param {object} input
 * @param {string} input.host — `~/.ssh/config` 里的主机别名
 * @param {string} input.remotePath — 远端记忆目录
 * @param {string[]} input.names — 要拉的文件名（调用方已按分类筛过）
 * @param {number} [input.timeoutMs]
 * @param {Function} [input.run] — 注入点（测试用假执行器替换真 ssh）
 * @returns {Promise<Map<string, {ok:true, text:string, sha256:string, bytes:number}
 *   | {ok:false, code:string, error:string}>>}
 */
export async function fetchRemoteContents({ host, remotePath, names = [], timeoutMs = DEFAULT_TIMEOUT_MS, run = spawnSsh } = {}) {
  const h = String(host ?? '').trim()
  if (h === '') throw new Error('未配置远端主机（SSH 别名）')
  if (/\s|[\0\n\r]/.test(h)) throw new Error('远端主机名不合法（含空白或控制字符）')

  const out = new Map()
  const safe = []
  const canonical = new Map() // 归一后的名字 → 调用方给的原名（Map 的键必须与调用方一致）
  for (const rawName of names) {
    const name = String(rawName ?? '').trim()
    if (!isSafeSyncName(name)) {
      // 不安全的名字**不回显**原文：它可能就是那段 `../` 攻击串。
      out.set(String(rawName ?? ''), { ok: false, code: 'invalid_name', error: '文件名不安全（非单段 .md），拒绝拉取' })
      continue
    }
    safe.push(name)
    canonical.set(name, String(rawName ?? ''))
  }
  if (safe.length === 0) return out

  let res
  try {
    res = await run({
      host: h,
      command: buildContentsCommand(remotePath, safe),
      timeoutMs,
      encoding: 'buffer',
    })
  } catch (err) {
    const stderr = textOf(err?.stderr).trim()
    const reason = err?.timedOut ? `超时（${timeoutMs} ms）` : stderr || String(err?.message ?? err)
    for (const name of safe) out.set(canonical.get(name) ?? name, { ok: false, code: 'io_error', error: `拉取失败：${reason}` })
    return out
  }

  const buf = Buffer.isBuffer(res?.stdout) ? res.stdout : Buffer.from(textOf(res?.stdout), 'utf8')
  // 整批没有任何字节 + 非空 stderr：`cd` 失败（目录填错 / 远端盘掉线）。
  // 不能当成「每个文件都是空的」—— 空文件写进主库等于把一条记忆清空。
  const stderr = textOf(res?.stderr).trim()
  if (buf.length === 0 && stderr !== '') {
    for (const name of safe) out.set(canonical.get(name) ?? name, { ok: false, code: 'io_error', error: `远端读不出来：${stderr}` })
    return out
  }

  const raw = new Map()
  parseStream(buf, safe, raw)
  for (const [name, value] of raw) out.set(canonical.get(name) ?? name, value)
  return out
}

/**
 * 按「长度行 + 字节」切分流。
 *
 * 一旦对不上（找不到换行 / 长度不是数字 / 剩余字节不够），**从这一刻起后面全部记失败**：
 * 偏移一旦错位，再猜就是拿错的字节当正文写进主库。
 *
 * @param {Buffer} buf
 * @param {string[]} names
 * @param {Map<string, object>} out
 */
function parseStream(buf, names, out) {
  let pos = 0
  let broken = null
  for (const name of names) {
    if (broken) {
      out.set(name, { ok: false, code: broken.code, error: broken.error })
      continue
    }
    const nl = buf.indexOf(0x0a, pos)
    if (nl < 0) {
      broken = { code: 'io_error', error: '输出被截断（没读到长度行）' }
      out.set(name, { ok: false, code: broken.code, error: broken.error })
      continue
    }
    const line = buf.slice(pos, nl).toString('utf8').trim()
    pos = nl + 1

    if (line === 'ERR') {
      out.set(name, { ok: false, code: 'io_error', error: '远端没有这个文件（拉取期间被删或改名）' })
      continue
    }
    if (!/^\d+$/.test(line)) {
      broken = { code: 'io_error', error: '输出无法解析（长度行不是数字）' }
      out.set(name, { ok: false, code: broken.code, error: broken.error })
      continue
    }

    const len = Number(line)
    if (len > MAX_CONTENT_BYTES) {
      broken = { code: 'too_big', error: `后面有一个文件超过 ${MAX_CONTENT_BYTES} 字节上限，整批无法定位` }
      out.set(name, { ok: false, code: 'too_big', error: `单文件 ${len} 字节，超过 ${MAX_CONTENT_BYTES} 上限，未写入` })
      continue
    }
    if (pos + len > buf.length) {
      broken = { code: 'io_error', error: '输出被截断（正文不完整）' }
      out.set(name, { ok: false, code: broken.code, error: broken.error })
      continue
    }

    const chunk = buf.slice(pos, pos + len)
    pos += len
    out.set(name, { ok: true, text: chunk.toString('utf8'), sha256: sha256Of(chunk), bytes: chunk.length })
  }
}

/** 按字节算 sha256（与 `manifest.js` / `sha256sum` 同口径）。 */
export function sha256Of(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

/** Buffer / 字符串 / undefined 统一成字符串（只为拼错误文案）。 */
function textOf(value) {
  if (Buffer.isBuffer(value)) return value.toString('utf8')
  if (value === undefined || value === null) return ''
  return String(value)
}
