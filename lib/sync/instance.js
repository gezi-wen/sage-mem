/**
 * sync 层 —— **设备身份**（IO，3.0.0）。
 *
 * 两台机器之间要能回答「我记住的还是不是同一台库」，就得有个能比对的东西。
 * 这个文件就是那个东西 —— 只记身份，**不记内容**：
 *
 * ```json
 * { "instanceVersion": 1, "deviceId": "8f3a2c1e", "deviceLabel": "workstation",
 *   "createdAt": "2026-12-05T13:20:00.000Z" }
 * ```
 *
 * 四条设计约束，每条都对应一个具体的坑：
 *
 *   1. **`deviceId` 本机生成一次、此后不变**。用途不是鉴权、不是加密，是让「同一台设备
 *      换了 IP / 换了 host 名 / 换了 SSH 别名」之后仍然认得出自己。所以 8 位随机 hex 就够。
 *   2. **文件在状态根里**（`<状态根>/instance.json`），不在记忆目录里 —— 它不同步、
 *      不进 mirror、不进 intake、不进白名单导出。身份是设备的，不是内容的。
 *   3. **不由别人替你写**。远端那份必须由那台机器自己装上 sage-mem 时创建：
 *      在远端凭空造一个身份文件，等于绕开了「这个库是 sage-mem 建的」那条硬闸。
 *   4. **读不出来就是读不出来**。坏 JSON 不猜、不修、不重建 —— 重建一份新身份会让
 *      所有记得这台设备的机器全部回到「需要确认」，而那次确认本来是可以避免的。
 */
import { randomBytes } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { writeFileAtomic } from '../memory/util.js'
import { INSTANCE_VERSION, buildGateCommand, parseGateOutput, parseInstanceJson, remoteStateDirOf } from './gate.js'
import { isValidSshHost } from './host.js'
import { DEFAULT_TIMEOUT_MS, spawnSsh } from './remote.js'

/**
 * 本机身份文件的位置。
 *
 * @param {string} stateRoot
 * @returns {string}
 */
export function instancePathOf(stateRoot) {
  return join(stateRoot, 'instance.json')
}

/**
 * 读本机身份（不创建）。
 *
 * @param {string} stateRoot
 * @returns {Promise<{ok: true, instance: object} | {ok: false, error: string}>}
 */
export async function readLocalInstance(stateRoot) {
  let text
  try {
    text = await readFile(instancePathOf(stateRoot), 'utf8')
  } catch (err) {
    return { ok: false, error: err?.code === 'ENOENT' ? 'missing' : String(err?.code ?? err) }
  }
  const parsed = parseInstanceJson(text)
  if (!parsed.ok) return { ok: false, error: parsed.error }
  return { ok: true, instance: parsed }
}

/**
 * 读本机身份，没有就建一份（幂等）。**装配期调用一次即可**，别在热路径上调。
 *
 * 写失败不抛：一份身份文件写不进去（只读盘、权限）不该让插件起不来 ——
 * 后果只是「别的机器推给我时要多确认一次」，那是个可接受的降级。
 *
 * @param {string} stateRoot
 * @param {object} [input]
 * @param {string} [input.label] — 人读的机器名（默认取 `os.hostname()`）
 * @param {string} [input.at] — ISO 时间
 * @returns {Promise<{ok: boolean, created: boolean, instance?: object, error?: string}>}
 */
export async function ensureLocalInstance(stateRoot, { label, at } = {}) {
  const existing = await readLocalInstance(stateRoot)
  if (existing.ok) return { ok: true, created: false, instance: existing.instance }

  // 坏文件不覆盖：它可能是手工改坏的，也可能是**未来版本**写的。两种情况都该由人看见，
  // 而不是被我们默默替换成一份新身份。
  if (existing.error !== 'missing') return { ok: false, created: false, error: existing.error }

  const instance = {
    instanceVersion: INSTANCE_VERSION,
    deviceId: randomBytes(4).toString('hex'),
    deviceLabel: String(label ?? '').trim() || hostname(),
    createdAt: at ?? new Date().toISOString(),
  }
  try {
    await mkdir(stateRoot, { recursive: true })
    await writeFileAtomic(instancePathOf(stateRoot), `${JSON.stringify(instance, null, 2)}\n`)
  } catch (err) {
    return { ok: false, created: false, error: String(err?.code ?? err?.message ?? err) }
  }
  return { ok: true, created: true, instance }
}

/**
 * 探远端的门：**一次 ssh 同时回答「有没有状态目录」与「身份文件长什么样」**。
 *
 * 失败一律抛错（连不上、输出读不懂），不返回半成品 —— 与 `check.js` / `remote.js` 同口径：
 * 「远端不可达」与「远端不是 sage-mem 库」是两件完全不同的事，混在一起会让用户
 * 按错误的方向去修。
 *
 * @param {object} input
 * @param {string} input.host — `~/.ssh/config` 里的主机别名
 * @param {string} input.remotePath — 远端记忆目录
 * @param {number} [input.timeoutMs]
 * @param {Function} [input.run] — 注入点（测试用假执行器替换真 ssh）
 * @returns {Promise<{hasStateDir: boolean, instanceText: string|null, status: string, stateDir: string}>}
 */
export async function readRemoteInstance({ host, remotePath, timeoutMs = DEFAULT_TIMEOUT_MS, run = spawnSsh }) {
  const h = String(host ?? '').trim()
  if (h === '') throw new Error('未配置远端主机（SSH 别名）')
  if (!isValidSshHost(h)) throw new Error('远端主机名不合法（不能以 - 开头，不能含空白、控制字符或非法字符）')

  const command = buildGateCommand(remotePath)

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
  // 空输出 + 非空 stderr：远端 shell 起不来（或者账户没有登录 shell）。
  // 不能读成 NO_STATE —— 那会把「连不上」说成「那台机器不是 sage-mem 库」，指错方向。
  if (stdout.trim() === '' && stderr !== '') {
    throw new Error(`远端执行失败：${stderr}`)
  }

  const parsed = parseGateOutput(stdout)
  if (parsed.status === 'bad_output') {
    throw new Error('远端的门禁输出读不懂（可能是极旧的 shell 或非 POSIX 环境）')
  }
  return { ...parsed, stateDir: remoteStateDirOf(remotePath) }
}
