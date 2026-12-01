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
            error: '错误：no_host — 还没配置远端主机。在「外部访问 → 跨设备」里填 SSH 别名，或这次直接传 host 参数。',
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
