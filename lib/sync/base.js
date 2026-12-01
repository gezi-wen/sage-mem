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
