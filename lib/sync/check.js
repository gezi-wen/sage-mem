/**
 * sync 层 —— **wiring**（把三张表凑齐、跑比对、出报告）。
 *
 * 这里只做顺序与错误处理，**不含任何判据**：分类在 `policy.js`，
 * sha 在 `manifest.js` / `remote.js`，基线在 `base.js`。
 *
 * 顺序是有意为之：**先拉远端**。远端不可达就立刻抛错，此时本地清单还没算、
 * 基线还没读、报告还没生成 —— 「不产生任何半成品状态」这条判据靠顺序保证，
 * 不靠事后清理。
 *
 * 2.27.0 的硬承诺：**记忆目录一个字节都不写**。本文件里除了可选的 `writeBase`
 * （写的是状态根下的基线，不是记忆目录）没有任何写操作。
 */
import { readBase, writeBase } from './base.js'
import { localManifest } from './manifest.js'
import { classifySync, diffCount, parseRemoteManifest, renderSyncReport } from './policy.js'
import { fetchRemoteManifest } from './remote.js'

/**
 * 跑一次只读跨设备检查。
 *
 * @param {object} input
 * @param {string} input.memoryDir — 记忆目录（读）
 * @param {string} input.stateRoot — 状态根（基线落这里）
 * @param {string} input.host — ssh 主机别名
 * @param {string} input.remotePath — 远端记忆目录
 * @param {boolean} [input.updateBase] — 显式要求才把本次远端清单记成新基线
 * @param {number} [input.now] — 时间戳（测试可注入）
 * @param {number} [input.timeoutMs] — ssh 整体超时（默认见 `remote.js`；慢链路可放大）
 * @param {object} [input.deps] — 注入点，测试用来替掉 ssh / 磁盘
 * @returns {Promise<object>}
 */
export async function runSyncCheck({
  memoryDir,
  stateRoot,
  host,
  remotePath,
  updateBase = false,
  now = Date.now(),
  timeoutMs,
  deps = {},
}) {
  const remoteFetch =
    deps.fetchRemoteManifest ?? ((args) => fetchRemoteManifest({ ...args, run: deps.remoteRun, timeoutMs }))
  const localScan = deps.localManifest ?? localManifest
  const baseRead = deps.readBase ?? readBase
  const baseWrite = deps.writeBase ?? writeBase

  const at = new Date(now).toISOString()

  // ① 远端先来：不可达就在这里失败，后面一步都还没发生
  const raw = await remoteFetch({ host, remotePath })
  const { files: remoteFiles, skipped: skippedRemote } = parseRemoteManifest(raw?.stdout ?? '')

  // ② 本地清单
  const { files: localFiles, skipped: skippedLocal } = await localScan(memoryDir)

  // ③ 基线。存的是**另一个远端**的基线时按「没有基线」处理 ——
  //    拿 A 机器的基线去判 B 机器，会把两边的独立改动全判成「两侧都改」。
  const stored = await baseRead(stateRoot)
  const usable = stored && (!stored.host || stored.host === host) && (!stored.remotePath || stored.remotePath === remotePath)
  const baseFiles = usable ? stored.files : null
  const hasBase = baseFiles !== null

  // ④ 三方比对
  const result = classifySync({ local: localFiles, remote: remoteFiles, base: baseFiles })

  // ⑤ 报告
  const report = renderSyncReport({
    result,
    host,
    remotePath,
    at,
    hasBase,
    skippedRemote,
    skippedLocal,
  })

  // ⑥ 基线（显式要求才写；写的是远端清单，不是本地 —— 见 base.js 的说明）
  let baseUpdated = false
  if (updateBase) {
    await baseWrite(stateRoot, { files: remoteFiles, host, remotePath, at })
    baseUpdated = true
  }

  return {
    ok: true,
    at,
    host,
    remotePath,
    hasBase,
    baseUpdated,
    skippedRemote,
    skippedLocal,
    localCount: localFiles.size,
    remoteCount: remoteFiles.size,
    baseCount: baseFiles ? baseFiles.size : 0,
    diff: diffCount(result),
    counts: result.counts,
    result,
    report,
  }
}
