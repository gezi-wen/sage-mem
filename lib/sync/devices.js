/**
 * sync 层 —— **设备候选**（`tailscale status --json` → 面板上的一排按钮）。
 *
 * 分工：`parseTailscaleStatus` 是**纯函数**（字符串进、结构出），测试靠它做逐条断言；
 * `listDevices` 才碰 IO，而且**一律不抛** —— 设备发现是体验层，没有它同步照样能做（手打 host）。
 *
 * ⚠️ **鉴权边界（这段注释别删）**：能列出候选，只说明「这个节点过了 Tailscale 的 ACL」，
 * 不说明「那一定是我的机器」—— 共享节点、退出前的旧设备都还留在网里。
 * 真正的写入门是 `gate.js`（远端 `.sage-mem/` + 读得懂的 `instance.json` + 首次 / 换库时的人点头）。
 * 所以这里只做**候选展示，不做鉴权**，也不把任何结果写进信任状态。
 * 出处：`docs/3.0.0-push-plan.md` §1.3、`docs/decisions.md` D64 ②。
 *
 * 同样按那份决定：**不做 mDNS / 广播**（§7）。降级路径就是让人手打 SSH 别名，
 * 所以每一种失败都翻成一句人话，而不是抛异常。
 */
import { execFile } from 'node:child_process'
import { DEFAULT_TIMEOUT_MS } from './remote.js'
import { isValidSshHost } from './host.js'

/** 要跑的命令。`--json` 是唯一的机器可读面（人类格式会随版本变）。 */
export const TAILSCALE_BIN = 'tailscale'
export const TAILSCALE_ARGS = Object.freeze(['status', '--json'])

/**
 * `tailscale status --json` 的输出上限。百来个节点的状态大约几十 KB，
 * 8 MB 是「万一它把什么东西都倒出来」的封顶，不是预期值。
 */
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024

/**
 * 超时的 errno 拼写。单独起名字只为一个理由：`code === '…'` 的字面量会被
 * `test/code-registry-test.mjs` 当成「业务码没登记」，而这是 **Node errno**，
 * 按 `lib/shared/codes.js` 头部的约定**不该**进清单（它不是我们的命名空间）。
 */
const E_TIMEOUT = 'ETIMEDOUT'

/**
 * 去掉 `DNSName` 的尾点。
 *
 * Tailscale 给的是**绝对** DNS 名（`xxx.tailxxxx.ts.net.`），尾点表示「这是完整名字」。
 * 留着它在面板上看着像笔误，拼进 `ssh` 里也容易被当成域名的一部分。
 *
 * @param {unknown} value
 * @returns {string} 非字符串一律空串（缺字段不是错误，只是没这个信息）
 */
function withoutTrailingDot(value) {
  if (typeof value !== 'string') return ''
  return value.endsWith('.') ? value.slice(0, -1) : value
}

/**
 * 解析 `tailscale status --json` 的文本。**纯函数**：不读盘、不跑命令、不看环境。
 *
 * 只收 **`Online === true` 且 `HostName` 合法** 的 `Peer`。两条理由：
 *   - 离线节点的按钮点下去只会等一次 ssh 超时（`spawnSsh` 的 ConnectTimeout 是 10 s）；
 *   - 没有 `HostName`（或它不合法：前导 `-`、空白/控制字符等）就没法安全地 `ssh <host>`，
 *     列出来不只是噪音，还可能变成 `ssh` 的选项注入面。
 *
 * **`Self` 不算候选**：本机不需要同步到自己（真要自测用本机路径，不经过 ssh）。
 * 实现上只遍历 `Peer`，所以 `Self` 天然不在结果里 —— 这条靠结构保证，不靠过滤。
 *
 * @param {unknown} text — 命令的原样 stdout
 * @returns {{devices: Array<{host: string, dnsName: string, ips: string[], os: string, online: boolean}>, reason: string|null}}
 *   `reason` 为 `null` 表示「拿到了候选」；否则是一句给人看的话，`devices` 必为空数组。
 */
export function parseTailscaleStatus(text) {
  if (typeof text !== 'string' || text.trim() === '') {
    return {
      devices: [],
      reason: '`tailscale status --json` 没有任何输出（命令没跑起来？）—— 手打 SSH 别名即可，同步不依赖它',
    }
  }

  let data
  try {
    data = JSON.parse(text)
  } catch {
    return {
      devices: [],
      reason: '`tailscale status --json` 的输出不是合法 JSON（Tailscale 版本不匹配？）—— 手打 SSH 别名即可',
    }
  }

  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    return {
      devices: [],
      reason: '`tailscale status --json` 的输出不是一个 JSON 对象 —— 手打 SSH 别名即可',
    }
  }

  const peers = data.Peer
  const nodes = peers !== null && typeof peers === 'object' && !Array.isArray(peers) ? Object.values(peers) : []
  if (nodes.length === 0) {
    return {
      devices: [],
      reason: 'Tailscale 没报告任何 peer（没登录，或这个网络里只有本机）—— 手打 SSH 别名即可',
    }
  }

  const devices = []
  for (const node of nodes) {
    if (node === null || typeof node !== 'object') continue
    if (node.Online !== true) continue
    const host = typeof node.HostName === 'string' ? node.HostName.trim() : ''
    // 设备发现来自外部命令输出：HostName 不能直接信，必须过统一的 SSH 主机名判据。
    if (!isValidSshHost(host)) continue
    devices.push({
      host,
      dnsName: withoutTrailingDot(node.DNSName),
      ips: Array.isArray(node.TailscaleIPs)
        ? node.TailscaleIPs.filter((ip) => typeof ip === 'string' && ip.trim() !== '')
        : [],
      os: typeof node.OS === 'string' ? node.OS : '', // 原样透出：这是给人认机器的线索，不做翻译
      online: true,
    })
  }

  if (devices.length === 0) {
    return {
      devices: [],
      reason: `Tailscale 里有 ${nodes.length} 个节点，但没有一个在线且带合法 HostName —— 手打 SSH 别名即可`,
    }
  }

  // 顺序沿用 JSON 里 peer 的顺序（Tailscale 按节点 ID 稳定输出），不在这里重排 ——
  // 面板的排序是 UI 的事，后端擅自排序只会让两处各有一套顺序。
  return { devices, reason: null }
}

/** 取错误 / stdout 的第一行，用来把长 stderr 压成一句话。 */
function firstLine(value) {
  if (Buffer.isBuffer(value)) return firstLine(value.toString('utf8'))
  if (typeof value !== 'string') return ''
  const line = value.split('\n').map((s) => s.trim()).filter(Boolean)[0]
  return line ?? ''
}

/**
 * 把一次失败翻成一句人话。四种失败各有各的处置建议，但**结论都一样**：
 * 回退手打 host，同步不受影响。
 *
 * @param {any} err
 * @param {number} timeoutMs
 * @returns {string}
 */
function reasonOfFailure(err, timeoutMs) {
  const code = err?.code
  const detail = firstLine(err?.stderr) || firstLine(err?.message)
  if (err?.timedOut === true || code === E_TIMEOUT) {
    return `tailscale status 超时（超过 ${timeoutMs} ms 没返回）—— 手打 SSH 别名即可，同步不依赖它`
  }
  if (code === 'ENOENT') {
    return '没找到 tailscale 命令（没装或不在 PATH 里）—— 手打 SSH 别名即可，同步不依赖它'
  }
  if (Number.isInteger(code)) {
    return `tailscale status 退出码 ${code}（可能未登录或 tailscaled 没起来）：${detail || '没有更多信息'}`
  }
  return `tailscale status 没跑起来：${detail || '没有更多信息'}`
}

/** 从注入点 / 默认实现的返回值里取出文本；取不出就是 `null`（交给失败处理）。 */
function stdoutOf(value) {
  if (typeof value === 'string') return value
  if (Buffer.isBuffer(value)) return value.toString('utf8')
  if (value !== null && typeof value === 'object') {
    if (typeof value.stdout === 'string') return value.stdout
    if (Buffer.isBuffer(value.stdout)) return value.stdout.toString('utf8')
  }
  return null
}

/**
 * 默认执行器：真跑 `tailscale status --json`。
 *
 * **给数组参数、不设 `shell: true`** —— 这条路不需要 shell（没有管道、没有通配），
 * 而一旦经过 shell，主机名 / 输出里的任何引号都成了语法的一部分。`execFile` 天然就是这条路。
 *
 * @param {{command: string, args: string[], timeoutMs: number}} input
 * @returns {Promise<{stdout: string, stderr: string}>}
 */
function runTailscale({ command, args, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      command,
      args,
      { timeout: timeoutMs, maxBuffer: MAX_OUTPUT_BYTES, windowsHide: true, encoding: 'utf8' },
      (err, stdout, stderr) => {
        if (err) {
          const e = new Error(err.message)
          e.stderr = stderr
          e.code = err.code
          // 与 `remote.js` 同一条判据：被 timeout 杀掉时 `code` 是 null，只有 signal。
          e.timedOut = err.killed === true || err.signal === 'SIGTERM'
          reject(e)
          return
        }
        resolve({ stdout, stderr })
      },
    )
    // 与 `spawnSsh` 同一条理由（那边有真机实测的详述）：`execFile` 默认开的 stdin 管道
    // 从不关闭，某些时序下 CLI 会等一个永远不会来的 EOF。tailscale 是本地进程，
    // 但给一个 EOF 的成本是零。
    try {
      child?.stdin?.end()
    } catch {
      // 子进程已经退出、管道已销毁：结论仍由回调决定。
    }
  })
}

/**
 * 列出 Tailscale 里**可作候选**的设备。
 *
 * 失败是值，不是异常（与检索工具同一条纪律）：没装 / 未登录 / 非零退出 / JSON 坏 /
 * `Peer` 为空，一律返回 `available: false` 加一句人话，调用方（面板）据此回退手打 host。
 *
 * @param {object} [input]
 * @param {number} [input.timeoutMs] — 整体超时（默认 `remote.js` 的 `DEFAULT_TIMEOUT_MS`；
 *   本地命令通常远快于此，这个上限只是兜底）
 * @param {(input: {command: string, args: string[], timeoutMs: number}) => Promise<{stdout: string, stderr: string}|string>|{stdout: string}|string} [input.run]
 *   — 注入点（测试用）。可以是 async 也可以同步返回；抛错或返回 `{ code }` / `{ error }` 都算失败。
 * @returns {Promise<{available: boolean, devices: Array<object>, reason: string|null}>}
 */
export async function listDevices({ timeoutMs = DEFAULT_TIMEOUT_MS, run = runTailscale } = {}) {
  let raw
  try {
    raw = await run({ command: TAILSCALE_BIN, args: [...TAILSCALE_ARGS], timeoutMs })
  } catch (err) {
    return { available: false, devices: [], reason: reasonOfFailure(err, timeoutMs) }
  }

  // 注入点也可能用「返回值告诉我失败」的方式（`{ code: 'ENOENT' }` / `{ error }`），
  // 而默认执行器只会抛 —— 两种都收，免得测试和实现各说一套。
  if (stdoutOf(raw) === null) {
    return { available: false, devices: [], reason: reasonOfFailure(raw, timeoutMs) }
  }

  const parsed = parseTailscaleStatus(stdoutOf(raw))
  return { available: parsed.reason === null, devices: parsed.devices, reason: parsed.reason }
}
