/**
 * sync 层 —— **基线**（IO）。`<状态根>/sync/base.json`，只在本机、不同步。
 *
 * 基线是三张表里唯一「不是从磁盘现状读出来的」那张：它记的是**上次检查时两边长什么样**。
 * 没有它，就只能两边硬比 —— 分不清「我改的」和「本来就不一样」。
 *
 * 三条纪律：
 *   1. **每台机器各一份**。它不进记忆目录、不进 mirror、不进 intake，天然不需要共享。
 *   2. **只有显式要求才写**。`check.js` 默认不落盘 —— 第 1 步的承诺是「一个字节都不写」，
 *      基线是唯一例外，且必须由调用方点名。
 *   3. **坏基线当没有基线**。读到坏 JSON 就当首次同步（最坏后果是多看几行「新增」），
 *      绝不因为基线坏了而拒绝出报告。
 */
import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { writeFileAtomic } from '../memory/util.js'

/** 基线格式版本。改了结构要 +1，旧版会被当成「没有基线」。 */
export const BASE_VERSION = 1

/**
 * @param {string} stateRoot
 * @returns {string} `base.json` 的绝对路径
 */
export function basePathOf(stateRoot) {
  return join(stateRoot, 'sync', 'base.json')
}

/**
 * 读基线。没有 / 坏了 / 版本不对 → 都返回 `null`（调用方按首次同步处理）。
 *
 * @param {string} stateRoot
 * @returns {Promise<{version:number, at:string|null, host:string|null, remotePath:string|null, files:Map<string,string>}|null>}
 */
export async function readBase(stateRoot) {
  let raw
  try {
    raw = await readFile(basePathOf(stateRoot), 'utf8')
  } catch {
    return null
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object') return null
  if (parsed.version !== BASE_VERSION) return null
  const filesRaw = parsed.files && typeof parsed.files === 'object' ? parsed.files : {}
  const files = new Map()
  for (const [name, sha] of Object.entries(filesRaw)) {
    if (typeof name === 'string' && typeof sha === 'string' && sha !== '') files.set(name, sha)
  }
  return {
    version: BASE_VERSION,
    at: typeof parsed.at === 'string' ? parsed.at : null,
    host: typeof parsed.host === 'string' ? parsed.host : null,
    remotePath: typeof parsed.remotePath === 'string' ? parsed.remotePath : null,
    files,
  }
}

/**
 * 写基线（**只在 `updateBase: true` 时由 `check.js` 调用**）。
 *
 * 写的是「这一次检查看到的**远端**清单」—— 基线的语义是「上次同步确认过的远端状态」。
 * 用本地清单当基线会把本地刚改的东西记成「已同步」，下次就再也报不出来了。
 *
 * @param {string} stateRoot
 * @param {object} input
 * @param {Map<string,string>} input.files — 远端清单
 * @param {string} input.host
 * @param {string} input.remotePath
 * @param {string} [input.at] — ISO 时间
 */
export async function writeBase(stateRoot, { files, host, remotePath, at }) {
  const dir = join(stateRoot, 'sync')
  await mkdir(dir, { recursive: true })
  const payload = {
    version: BASE_VERSION,
    at: at ?? new Date().toISOString(),
    host: String(host ?? ''),
    remotePath: String(remotePath ?? ''),
    files: Object.fromEntries([...files.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
  }
  await writeFileAtomic(basePathOf(stateRoot), `${JSON.stringify(payload, null, 2)}\n`)
  return payload
}

// ── 推送侧的基线（3.0.0）────────────────────────────────────────────
//
// 与上面的 `base.json` **不是一件事**，别合并：
//   - `base.json` 记的是「上次同步时远端长什么样」（内容侧，用来分类）；
//   - `push-baseline.json` 记的是「我确认过这台远端是我的库」（信任侧，用来决定要不要问人）。
//
// 为什么信任侧不写到远端去：写远端正是这道门要拦的事。确认是**本机**的决定，
// 痕迹也只该留在本机 —— 换句话说，B 机相不相信 A 机，是 B 机自己的事。
//
// 为什么按 (host, remotePath) 记而不是只按 host：同一台机器上可以有两个记忆库
// （比如一份工作用、一份私人），确认过其中一个不等于确认过另一个。

/** 推送基线格式版本。改了结构要 +1，旧版会被当成「没确认过」（最多多问一次，不会误放行）。 */
export const PUSH_BASE_VERSION = 1

/**
 * @param {string} stateRoot
 * @returns {string} `push-baseline.json` 的绝对路径
 */
export function pushBasePathOf(stateRoot) {
  return join(stateRoot, 'sync', 'push-baseline.json')
}

/**
 * 归一一个远程标识。**比较与存储都走它**，否则 `~/mem` 与 `~/mem/` 会变成两个远端。
 *
 * @param {string} host
 * @param {string} remotePath
 * @returns {{host: string, remotePath: string}}
 */
export function remoteKeyOf(host, remotePath) {
  return {
    host: String(host ?? '').trim(),
    remotePath: String(remotePath ?? '').trim().replace(/\/+$/, ''),
  }
}

/**
 * 读推送基线。没有 / 坏了 / 版本不对 → 空表（**宁可多问一次确认，也不要误放行**）。
 *
 * @param {string} stateRoot
 * @returns {Promise<{version:number, remotes: Array<{host:string, remotePath:string, deviceId:string, confirmedAt:string|null}>}>}
 */
export async function readPushBaseline(stateRoot) {
  const empty = { version: PUSH_BASE_VERSION, remotes: [] }
  let raw
  try {
    raw = await readFile(pushBasePathOf(stateRoot), 'utf8')
  } catch {
    return empty
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    return empty
  }
  if (!parsed || typeof parsed !== 'object' || parsed.version !== PUSH_BASE_VERSION) return empty

  const remotes = []
  for (const item of Array.isArray(parsed.remotes) ? parsed.remotes : []) {
    if (!item || typeof item !== 'object') continue
    const key = remoteKeyOf(item.host, item.remotePath)
    if (key.host === '' || key.remotePath === '') continue
    remotes.push({
      ...key,
      deviceId: typeof item.deviceId === 'string' ? item.deviceId.trim().toLowerCase() : '',
      confirmedAt: typeof item.confirmedAt === 'string' ? item.confirmedAt : null,
    })
  }
  return { version: PUSH_BASE_VERSION, remotes }
}

/**
 * 查「这条远程确认过没有」。
 *
 * @param {string} stateRoot
 * @param {{host: string, remotePath: string}} where
 * @returns {Promise<{deviceId: string, confirmedAt: string|null} | null>}
 */
export async function readConfirmedRemote(stateRoot, { host, remotePath } = {}) {
  const key = remoteKeyOf(host, remotePath)
  if (key.host === '' || key.remotePath === '') return null
  const base = await readPushBaseline(stateRoot)
  const hit = base.remotes.find((r) => r.host === key.host && r.remotePath === key.remotePath)
  if (!hit) return null
  return { deviceId: hit.deviceId, confirmedAt: hit.confirmedAt }
}

/**
 * 记下「人已经确认过这条远程」。**只在 `apply` 且带了 `confirm` 时调**——
 * 一次预演不该产生信任。
 *
 * 幂等：同一条远程重复确认只保留一条，`confirmedAt` 取最后一次。
 * 换了 `deviceId` 也照写（人刚刚重新点头的就是新身份）。
 *
 * @param {string} stateRoot
 * @param {object} input
 * @param {string} input.host
 * @param {string} input.remotePath
 * @param {string} input.deviceId
 * @param {string} [input.at]
 * @returns {Promise<object>} 落盘的那份 payload
 */
export async function rememberConfirmedRemote(stateRoot, { host, remotePath, deviceId, at }) {
  const key = remoteKeyOf(host, remotePath)
  if (key.host === '' || key.remotePath === '') throw new Error('记确认需要一个 host 与 remotePath')
  const base = await readPushBaseline(stateRoot)
  const rest = base.remotes.filter((r) => !(r.host === key.host && r.remotePath === key.remotePath))
  const remotes = [...rest, {
    ...key,
    deviceId: String(deviceId ?? '').trim().toLowerCase(),
    confirmedAt: at ?? new Date().toISOString(),
  }].sort((a, b) => {
    if (a.host !== b.host) return a.host < b.host ? -1 : 1
    return a.remotePath < b.remotePath ? -1 : a.remotePath > b.remotePath ? 1 : 0
  })

  const payload = { version: PUSH_BASE_VERSION, remotes }
  await mkdir(join(stateRoot, 'sync'), { recursive: true })
  await writeFileAtomic(pushBasePathOf(stateRoot), `${JSON.stringify(payload, null, 2)}\n`)
  return payload
}
