/**
 * sync 层 —— **SSH 主机名的统一判据**（纯函数，无 IO）。
 *
 * 为什么单独一份：`policy.js`（设置读写与面板校验）、`remote.js`（拼 ssh argv）、
 * `devices.js`（Tailscale 候选）与 `instance.js`（探远端门禁）都会碰到主机名。
 * 判据分散在四处就会漂移 —— 设置面放行、执行面拒绝，或者反过来。
 *
 * 威胁模型：主机名最终作为 `ssh` 的参数。`ssh -oProxyCommand=... host` 这类写法
 * 只要主机名能以 `-` 开头就会被 ssh 当成选项；即使 argv 里已经加了 `--`，
 * 入口处也不放行前导 `-`。空白/控制字符会把一个参数拆成多个或破坏日志；
 * shell 元字符、路径分隔符等一律拒绝（ssh argv 不走 shell，但 SSH 别名没有理由包含它们）。
 *
 * 合法形状（不收窄已成事实的用法）：
 *   - 普通 SSH 别名 / 主机名：字母数字或下划线开头，允许 `.` `_` `-`，如 `my-server`、`host.example.com`
 *   - Tailscale MagicDNS：`my-server.tail1234.ts.net`
 *   - `user@host`：用户名与主机部分各自满足上面的规则
 *   - IPv4 / IPv6 字面量（IPv6 可裸写或加方括号）
 *
 * 不引入任何 `node:` 依赖：`policy.js` 要求保持纯（见 `sync-policy-test.mjs` 第 1 组）。
 */

/** 主机名（含可选 `user@` 与 IPv6 字面量）的长度上限。DNS 名上限 253，留一点余量。 */
const MAX_SSH_HOST_LENGTH = 255

/** 主机名/用户名的一段：字母数字或下划线开头，后面允许字母数字、点、下划线、连字符。 */
const NAME_PART = '[A-Za-z0-9_][A-Za-z0-9._-]*'

/** 裸 IPv6 字面量：至少含一个冒号，只放行十六进制、冒号、点（IPv4 映射地址用点）。 */
const IPV6_PART = '[0-9A-Fa-f.]*:[0-9A-Fa-f:.]*'

const SSH_HOST_RE = new RegExp(`^(?:${NAME_PART}@)?(?:\\[${IPV6_PART}\\]|${NAME_PART}|${IPV6_PART})$`)

/**
 * 主机名是不是一个可以安全交给 ssh 的 SSH 目标（别名 / 域名 / user@host / IP）。
 *
 * 注意：**不做 trim**。带首尾空白直接判非法；调用方应先把设置里的值 trim 掉
 * （`resolveSync` / `parseSyncPatch` / `fetchRemoteManifest` / `readRemoteInstance` 都这么做）。
 *
 * @param {unknown} host
 * @returns {boolean}
 */
export function isValidSshHost(host) {
  if (typeof host !== 'string') return false
  if (host.length === 0 || host.length > MAX_SSH_HOST_LENGTH) return false
  if (host.startsWith('-')) return false
  if (host !== host.trim()) return false
  if (/[\s\u0000-\u001f\u007f]/.test(host)) return false
  return SSH_HOST_RE.test(host)
}

