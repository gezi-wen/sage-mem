/**
 * sage-mem —— `memory_sync_check`（2.27.0 跨设备只读检查）。
 *
 * 定位：**这是「看清楚」，不是「动手」**。它跑完只产出一份报告，
 * 记忆目录一个字节都不碰 —— 这条承诺由 `sync/check.js` 的顺序保证（先拉远端，
 * 失败就止步），这里只负责把参数收齐、把错误翻成人话。
 *
 * 为什么单独成文件而不并进 `memory-tools.js`：那个文件已经是「检索三件套」的家
 * （428 行），同步是完全不相干的一件事 —— 并进去只会让它继续长。
 *
 * 失败是值，不是异常（与检索工具同一条纪律）：连不上远端不该打断模型那一轮。
 */
import { join } from 'node:path'
import { MEMORY_DIR, STATE_ROOT } from '../memory/config.js'
import { runSyncCheck } from '../sync/check.js'
import { DEFAULT_SYNC, resolveSync } from '../sync/policy.js'
import { runSyncPull } from '../sync/pull.js'
import { runSyncPush } from '../sync/push.js'
import {
  STAGING_MIN_RETENTION_DAYS,
  STAGING_RETENTION_DAYS,
  runStagingCleanup,
} from '../sync/staging-gc.js'

const text = (s) => [{ type: 'text', text: String(s ?? '') }]

/**
 * @param {object} input
 * @param {() => Promise<{sync: object}>} input.readSettings — 读当前生效设置（settings.js 提供）
 * @param {object} [input.overrides] — 测试注入：`{ memoryDir, stateRoot, deps }`
 */
export function createSyncTool({ readSettings, overrides = {} }) {
  return {
    name: 'memory_sync_check',
    description:
      '跨设备只读检查：把远端（ssh 主机）记忆目录的 sha256 清单，与本地清单、以及上次同步基线做三方比对，'
      + '报出「远端新增 / 仅远端改 / 仅本地改 / 两侧都改」等差异。**只读，一个字节都不写记忆目录**。'
      + '一侧动过、另一侧没动 = 可安全搬运；两侧都动过 = 需要人裁决，工具不会替你决定。'
      + '主机与远端目录来自设置（外部访问 → 跨设备），也可以临时传参覆盖。',
    parameters: {
      type: 'object',
      properties: {
        host: {
          type: 'string',
          description: 'SSH 主机别名（~/.ssh/config 里的名字）。省略则用设置里的值。',
        },
        remotePath: {
          type: 'string',
          description: '远端记忆目录的绝对路径。省略则用设置里的值。',
        },
        updateBase: {
          type: 'boolean',
          description:
            '把本次看到的远端清单记为新的基线。默认 false。'
            + '只在「你已经把差异处理完、两边的现状就是你要的基线」时才该传 true。',
        },
      },
      required: [],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object' },
      render: (args, value) => text(typeof value === 'string' ? value : JSON.stringify(value ?? {}, null, 2)),
    },
    async execute(args = {}) {
      try {
        const settings = await readSettings().catch(() => ({ sync: DEFAULT_SYNC }))
        const resolved = resolveSync(settings?.sync)

        const host = String(args.host ?? '').trim() || resolved.sync.host
        const remotePath = String(args.remotePath ?? '').trim() || resolved.sync.remotePath

        if (host === '') {
          return {
            ok: false,
            code: 'no_host',
            error: '还没配置远端主机 —— 填一个 SSH 别名，或调用时直接传 host 参数。',
          }
        }
        if (remotePath === '') {
          return {
            ok: false,
            code: 'no_remote_path',
            error: '错误：no_remote_path — 还没配置远端记忆目录。在设置里填，或这次直接传 remotePath 参数。',
          }
        }

        const out = await runSyncCheck({
          memoryDir: overrides.memoryDir ?? MEMORY_DIR,
          stateRoot: overrides.stateRoot ?? STATE_ROOT,
          host,
          remotePath,
          updateBase: args.updateBase === true,
          deps: overrides.deps ?? {},
        })

        const note = out.baseUpdated
          ? '\n> 已把本次的远端清单记为新的基线。\n'
          : out.hasBase
            ? ''
            : '\n> 这次没有基线。确认差异无误后，用 `updateBase: true` 跑一次，之后就能分清「谁改的」。\n'

        return {
          ok: true,
          ...pickNumbers(out),
          content: text(`${out.report}${note}`),
        }
      } catch (err) {
        const message = String(err?.message ?? err)
        return {
          ok: false,
          code: 'sync_failed',
          error: `错误：sync_failed — ${message}`,
        }
      }
    },
  }
}

/** 只把摘要字段带回去（`entries` 可能上百条，不该塞进工具返回值）。 */
function pickNumbers(out) {
  return {
    at: out.at,
    host: out.host,
    remotePath: out.remotePath,
    hasBase: out.hasBase,
    baseUpdated: out.baseUpdated,
    diff: out.diff,
    counts: out.counts,
    localCount: out.localCount,
    remoteCount: out.remoteCount,
  }
}

/** 给 `assembly` 用的默认装配（真实磁盘 + 真实 ssh）。 */
export function defaultSyncPaths() {
  return { memoryDir: MEMORY_DIR, stateRoot: join(STATE_ROOT) }
}

/**
 * `memory_sync_pull` —— 跨设备第 2 步：把远端搬过来（2.28.0）。
 *
 * 与 `memory_sync_check` 的分工写在名字里：check 只看，pull 会写。
 * **默认仍然是看的**（`apply: false`）：跑一次拿到清单，确认无误再传 `apply: true`。
 * 这样「我不小心点到它」的后果最多是多一份报告。
 *
 * 为什么不是给 check 加一个 `apply` 参数：一个工具名字里带 `check` 却能写盘，
 * 是最容易被误用的形态 —— 工具描述是模型唯一会读的契约，不该在这里埋歧义。
 *
 * @param {object} input
 * @param {() => Promise<{sync: object}>} input.readSettings — 读当前生效设置
 * @param {(name:string, content:string, opts:object) => Promise<object>} input.writeMemory — 网关写入通道
 * @param {object} [input.overrides] — 测试注入：`{ memoryDir, stateRoot, deps }`
 */
export function createSyncPullTool({ readSettings, writeMemory, overrides = {} }) {
  return {
    name: 'memory_sync_pull',
    description:
      '跨设备拉取（**默认只预演**）：把远端（ssh 主机）记忆目录里「一侧动过、另一侧没动」的文件搬进本机主库 —— '
      + '远端新增 → 新建并补索引；仅远端改 → 先备份再覆盖；两侧都动过 → **一个字节都不覆盖**，'
      + '两份正文都留成一条冲突记录，等你在「冲突」页签裁决。永不删除任何文件。'
      + '不传 `apply: true` 时只出清单、记忆目录一个字节都不写。'
      + '主机与远端目录来自设置（外部访问 → 跨设备），也可以临时传参覆盖。',
    parameters: {
      type: 'object',
      properties: {
        host: {
          type: 'string',
          description: 'SSH 主机别名（~/.ssh/config 里的名字）。省略则用设置里的值。',
        },
        remotePath: {
          type: 'string',
          description: '远端记忆目录的绝对路径。省略则用设置里的值。',
        },
        apply: {
          type: 'boolean',
          description:
            '默认 false = 只预演（不拉正文、不写盘、不动基线）。'
            + 'true = 真的执行：搬入远端新增、覆盖本地没动过的、其余留两份进冲突记录。',
        },
      },
      required: [],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object' },
      render: (args, value) => text(typeof value === 'string' ? value : JSON.stringify(value ?? {}, null, 2)),
    },
    async execute(args = {}) {
      try {
        const settings = await readSettings().catch(() => ({ sync: DEFAULT_SYNC }))
        const resolved = resolveSync(settings?.sync)

        const host = String(args.host ?? '').trim() || resolved.sync.host
        const remotePath = String(args.remotePath ?? '').trim() || resolved.sync.remotePath

        if (host === '') {
          return {
            ok: false,
            code: 'no_host',
            error: '还没配置远端主机 —— 填一个 SSH 别名，或调用时直接传 host 参数。',
          }
        }
        if (remotePath === '') {
          return {
            ok: false,
            code: 'no_remote_path',
            error: '错误：no_remote_path — 还没配置远端记忆目录。在设置里填，或这次直接传 remotePath 参数。',
          }
        }

        const deps = { ...(overrides.deps ?? {}) }
        if (typeof writeMemory === 'function') deps.writeMemory = writeMemory

        const out = await runSyncPull({
          memoryDir: overrides.memoryDir ?? MEMORY_DIR,
          stateRoot: overrides.stateRoot ?? STATE_ROOT,
          host,
          remotePath,
          apply: args.apply === true,
          deps,
        })

        if (!out.ok) {
          return {
            ok: false,
            code: out.code ?? 'sync_failed',
            error: out.error ?? '错误：sync_failed',
            content: text(out.report ?? ''),
          }
        }

        const note = out.applied
          ? ''
          : '\n> 这是预演，**记忆目录一个字节都没改**。确认清单无误后，再调一次并传 `apply: true`。\n'

        return {
          ok: true,
          applied: out.applied,
          at: out.at,
          host,
          remotePath,
          hasBase: out.hasBase,
          baseUpdated: out.baseUpdated,
          summary: out.summary,
          results: countByStatus(out.results),
          content: text(`${out.report}${note}`),
        }
      } catch (err) {
        const message = String(err?.message ?? err)
        return {
          ok: false,
          code: 'sync_failed',
          error: `错误：sync_failed — ${message}`,
        }
      }
    },
  }
}

/**
 * `memory_sync_push` —— 跨设备第 3 步：把本地动过的推出去（3.0.0）。
 *
 * 与 `memory_sync_pull` 对称，但多一道**写入门**：拉取写的是自己的库，推送写的是**别人机器上的目录**。
 * 所以这个工具的三层判据（状态目录 / `instance.json` / 首次确认）不是可选项，
 * 它们就是「为什么可以碰别人的机器」的全部回答。
 *
 * 为什么 `confirm` 不在设置里而是每次参数：确认是**一次决定**，不是一个配置项。
 * 设成配置就会变成「当初勾过一次，此后永远放行」，而门存在的理由是「这次这台机器还是不是我的库」。
 *
 * @param {object} input
 * @param {() => Promise<{sync: object}>} input.readSettings — 读当前生效设置
 * @param {object} [input.overrides] — 测试注入：`{ memoryDir, stateRoot, deps }`
 */
export function createSyncPushTool({ readSettings, overrides = {} }) {
  return {
    name: 'memory_sync_push',
    description:
      '跨设备推送（**默认只预演**）：把本机记忆目录里「一侧动过、另一侧没动」的文件推到远端（ssh 主机）—— '
      + '本地新增 → 远端排他新建（撞名转冲突）；仅本地改 → 先核对远端版本、备份旧文件、再覆盖；'
      + '两侧都动过 → **远端一个字节都不写**，两份正文留成一条冲突记录。永不删除任何文件。'
      + '写之前要过三道门：远端有 sage-mem 状态目录、身份文件读得出、这台设备已确认过 —— '
      + '第一次向某台设备推送（或它换了库）必须显式传 `confirm: true`。'
      + '不传 `apply: true` 时只出清单、远端一个字节都不收。',
    parameters: {
      type: 'object',
      properties: {
        host: {
          type: 'string',
          description: 'SSH 主机别名（~/.ssh/config 里的名字）。省略则用设置里的值。',
        },
        remotePath: {
          type: 'string',
          description: '远端记忆目录的绝对路径（或 `~` 开头）。省略则用设置里的值。',
        },
        confirm: {
          type: 'boolean',
          description:
            '默认 false。第一次向这台设备推送、或远端的 deviceId 与基线不符时必须传 true —— '
            + '确认的是「那是我的库」。预演永远不需要它，也永远不会记下确认。',
        },
        apply: {
          type: 'boolean',
          description:
            '默认 false = 只预演（不读冲突正文、不传任何字节、不动基线）。'
            + 'true = 真的执行：新建远端没有的、覆盖远端没动过的、其余留两份进冲突记录。',
        },
      },
      required: [],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object' },
      render: (args, value) => text(typeof value === 'string' ? value : JSON.stringify(value ?? {}, null, 2)),
    },
    async execute(args = {}) {
      try {
        const settings = await readSettings().catch(() => ({ sync: DEFAULT_SYNC }))
        const resolved = resolveSync(settings?.sync)

        const host = String(args.host ?? '').trim() || resolved.sync.host
        const remotePath = String(args.remotePath ?? '').trim() || resolved.sync.remotePath

        if (host === '') {
          return {
            ok: false,
            code: 'no_host',
            error: '还没配置远端主机 —— 填一个 SSH 别名，或调用时直接传 host 参数。',
          }
        }
        if (remotePath === '') {
          return {
            ok: false,
            code: 'no_remote_path',
            error: '错误：no_remote_path — 还没配置远端记忆目录。在设置里填，或这次直接传 remotePath 参数。',
          }
        }

        const out = await runSyncPush({
          memoryDir: overrides.memoryDir ?? MEMORY_DIR,
          stateRoot: overrides.stateRoot ?? STATE_ROOT,
          host,
          remotePath,
          confirm: args.confirm === true,
          apply: args.apply === true,
          deps: { ...(overrides.deps ?? {}) },
        })

        if (!out.ok) {
          return {
            ok: false,
            code: out.code ?? 'sync_failed',
            error: out.error ?? '错误：sync_failed',
            gate: out.gate,
            content: text(out.report ?? ''),
          }
        }

        const note = out.applied
          ? ''
          : '\n> 这是预演，**远端一个字节都没收，本地一个字节都没改**。确认清单无误后，再调一次并传 `apply: true`。\n'

        return {
          ok: true,
          applied: out.applied,
          confirmed: out.confirmed,
          at: out.at,
          host,
          remotePath,
          hasBase: out.hasBase,
          baseUpdated: out.baseUpdated,
          gate: out.gate,
          summary: out.summary,
          results: countByStatus(out.results),
          content: text(`${out.report}${note}`),
        }
      } catch (err) {
        const message = String(err?.message ?? err)
        return {
          ok: false,
          code: 'sync_failed',
          error: `错误：sync_failed — ${message}`,
        }
      }
    },
  }
}

/**
 * `memory_sync_cleanup` —— 远端暂存残骸的维护（3.1.9，P0-A §4.4.1）。
 *
 * 默认 dry-run，只出 manifest；传 `apply: true` 且带上 dry-run manifest 里的
 * `expectedDeviceId` 才真的清理。只清每个 per-run 目录里的 `*.tmp` 与 `.plan` 再
 * rmdir；目录里有任何别的文件就整目录保留；**永不递归删除**。它不嵌入上传脚本。
 */
export function createSyncStagingCleanupTool({ readSettings, overrides = {} }) {
  return {
    name: 'memory_sync_cleanup',
    description:
      '远端暂存残骸维护（**默认只预演**）：列出 `<状态根>/incoming/` 下每个 per-run 残骸目录的'
      + '绝对路径、basename、mtime、文件清单与是否超保留期（默认 7 天），一个字节都不删。'
      + '传 `apply: true` 且带上 dry-run manifest 里的 `deviceId` 才会真的清理：'
      + '只删其中的 `*.tmp` 与 `.plan` 再 rmdir；目录里有任何别的文件就整目录保留并报告；'
      + '近期目录、活动 run、非法 basename、deviceId 不符一律跳过。永不递归删除，不动记忆目录。',
    parameters: {
      type: 'object',
      properties: {
        host: { type: 'string', description: 'SSH 主机别名。省略则用设置里的值。' },
        remotePath: { type: 'string', description: '远端记忆目录的绝对路径（或 `~` 开头）。省略则用设置里的值。' },
        apply: {
          type: 'boolean',
          description: '默认 false = 只预演。true = 真的清理，必须同时给 expectedDeviceId。',
        },
        expectedDeviceId: {
          type: 'string',
          description: 'dry-run manifest 里的 deviceId。没有它就无法证明「这次清的是同一份库」，会拒绝 apply。',
        },
        retentionDays: {
          type: 'number',
          description:
            `保留期天数（默认 ${STAGING_RETENTION_DAYS}，最小 ${STAGING_MIN_RETENTION_DAYS}）。比它新的目录一律跳过。`
            + '不传或传 null 走默认；0 / 负数 / 非数字一律拒绝（invalid），不会把保留期压到活动窗口以内。',
        },
      },
      required: [],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object' },
      render: (args, value) => text(typeof value === 'string' ? value : JSON.stringify(value ?? {}, null, 2)),
    },
    async execute(args = {}) {
      try {
        const settings = await readSettings().catch(() => ({ sync: DEFAULT_SYNC }))
        const resolved = resolveSync(settings?.sync)
        const host = String(args.host ?? '').trim() || resolved.sync.host
        const remotePath = String(args.remotePath ?? '').trim() || resolved.sync.remotePath
        if (host === '') return { ok: false, code: 'no_host', error: '还没配置远端主机 —— 填一个 SSH 别名，或调用时直接传 host 参数。' }
        if (remotePath === '') return { ok: false, code: 'no_remote_path', error: '错误：no_remote_path — 还没配置远端记忆目录。' }

        // retentionDays：显式 null / undefined 走默认 7 天；给值就必须是 ≥ 1 的有限数字。
        // 不能 Number(false) === 0 或 Number(null) === 0 把保留期压到 0 —— 那会让超期判据
        // 只剩 10 分钟活动窗口，一趟慢链路暂存就可能在 apply 时被当成残骸删掉。
        let retentionMs
        if (args.retentionDays !== undefined && args.retentionDays !== null) {
          const raw = args.retentionDays
          // schema 声明为 number；容忍数字字符串（旧调用方），但布尔 / 对象 / 空串不 Number() 硬转。
          const days = typeof raw === 'number'
            ? raw
            : (typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN)
          if (!Number.isFinite(days) || days < STAGING_MIN_RETENTION_DAYS) {
            return {
              ok: false,
              code: 'invalid',
              error: `错误：invalid — retentionDays 必须是 ≥ ${STAGING_MIN_RETENTION_DAYS} 的有限数字`
                + `（默认 ${STAGING_RETENTION_DAYS} 天）；不会把保留期压到活动窗口以内。`,
            }
          }
          retentionMs = days * 86400000
        }
        const out = await runStagingCleanup({
          host,
          remotePath,
          apply: args.apply === true,
          expectedDeviceId: args.expectedDeviceId,
          ...(retentionMs !== undefined ? { retentionMs } : {}),
          deps: { ...(overrides.deps ?? {}) },
        })
        return out.ok ? out : { ...out, error: out.error }
      } catch (err) {
        return { ok: false, code: 'sync_failed', error: `错误：sync_failed — ${String(err?.message ?? err)}` }
      }
    },
  }
}

/** 执行结果的条数摘要（工具返回值里只给数，正文清单在报告里）。 */
function countByStatus(results = []) {
  // 拉取与推送的状态集合都在这儿：一个函数两处用，省得两份「摘要」慢慢长歪。
  const out = { imported: 0, uploaded: 0, overwritten: 0, conflict: 0, failed: 0 }
  for (const r of results) {
    if (out[r.status] === undefined) continue
    out[r.status] += 1
  }
  return out
}
