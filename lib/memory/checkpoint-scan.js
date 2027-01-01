/**
 * sage-mem 记忆层 —— 检查点只读聚合（待办看板的「未完成」收集）。
 *
 * 从 scan.js 拆出：CHECKPOINT_TASK_LIMIT / CHECKPOINT_ITEM_LIMIT / scanCheckpointOpen
 * 与私有上限 CHECKPOINT_READ_LIMIT 都在这里。解析与路径规则仍由 checkpoint.js 一处负责，
 * 本模块只读、不写、不合并、不改任何检查点。
 *
 * 依赖注入：检查点扫描要过记忆文件的形状闸门（inspectMemoryEntry / readVerified）
 * 与告警出口（warnLog）。它们目前住在 scan.js；若本模块反向 import scan.js，而
 * scan.js 又要 re-export 本模块，就会形成 scan.js ↔ checkpoint-scan.js 的新环。
 * 因此由 scan.js 装配时把这三个函数传进来（createScanCheckpointOpen），本模块
 * 不认识 scan.js，依赖方向保持单向。
 */
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { CHECKPOINT_FILE_NAME, TASKS_DIR_NAME, TODO_SECTION, itemsOf, normalizeTaskId, parseCheckpoint } from './checkpoint.js'

/** 最多列几个任务检查点（面板一屏放得下，也免得一次读几百份文件）。 */
export const CHECKPOINT_TASK_LIMIT = 12
/** 每个任务最多列几条「未完成」（这是提示，不是完整清单 —— 全文在那份检查点里）。 */
export const CHECKPOINT_ITEM_LIMIT = 20
/** 单份检查点的读取上限：正常 64 KB 就该拆了，超过这个数一律不读。 */
const CHECKPOINT_READ_LIMIT = 256 * 1024

/**
 * 扫一遍所有任务检查点，收集「未完成」条目（2.15.0 · 待办看板只读聚合）。
 *
 * 待办看板除了那份 `project_session-state.md`，还要让人看见别的文件里欠着的活 ——
 * `<状态根>/tasks/<taskId>/WORKING.md` 的「未完成」节就是那种东西。三条纪律：
 *   1. **只读**。不写、不合并、不改任何检查点 —— 那些文件各有自己的 revision 与写协议
 *      （`writeCheckpoint`），看板不是它们的作者。
 *   2. **失败就跳过那一条**，不让整块聚合失败（一个坏文件不该让看板空掉）。
 *   3. **坏检查点不显示**：`malformedReason` 非空就不算待办 —— 与 `readCheckpoint`
 *      同一条判据（读不出来的东西比读不到更危险）。
 *
 * @param {string} [stateRoot] 状态根（调用方传 `STATE_ROOT`）
 * @returns {Promise<{ok: boolean, tasks: Array<{taskId: string, project: string, revision: number, items: string[]}>,
 *   truncated: boolean, error?: string}>} **绝不抛**
 */
export function createScanCheckpointOpen({ inspectMemoryEntry, readVerified, warnLog }) {
  return async function scanCheckpointOpen(stateRoot, ctx) {
    const dir = join(typeof stateRoot === 'string' && stateRoot !== '' ? stateRoot : '.', TASKS_DIR_NAME)
    let entries = []
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch (err) {
      // 没有 tasks 目录是**正常状态**（从没用过检查点），不是错误。
      if (err && err.code === 'ENOENT') return { ok: true, tasks: [], truncated: false }
      return { ok: false, tasks: [], truncated: false, error: String((err && err.message) || err) }
    }
    const ids = entries
      .filter((e) => e && typeof e.isDirectory === 'function' && e.isDirectory() && normalizeTaskId(e.name) !== null)
      .map((e) => e.name)
      .sort()
    const truncated = ids.length > CHECKPOINT_TASK_LIMIT
    const tasks = []
    let itemsTruncated = false
    let skipped = 0
    for (const id of ids.slice(0, CHECKPOINT_TASK_LIMIT)) {
      const full = join(dir, id, CHECKPOINT_FILE_NAME)
      // 2.15.2：走别的记忆文件同一套**形状闸门**（符号链接 / 目录联接一律不读，
      // 体积在**读之前**按字节判）。原先这里裸 `readFile` 再比 `text.length`：
      // 链接能被读成任意文件，而且 `length` 是 UTF-16 码元、不是字节（中文差三倍）。
      const gate = await inspectMemoryEntry(full, { limitBytes: CHECKPOINT_READ_LIMIT })
      if (!gate.ok) {
        // 「这个任务没有 WORKING.md」是正常状态；别的失败要出声，否则面板会说「没有欠活」。
        // ⚠️ 2.33.2：`warnLog(ctx, msg, sessionId)` 是**三个参数**，原来只传了一个字符串 ——
        // `ctx` 收到消息、`msg` 是 undefined，日志里永远是 `sage-mem: undefined`。
        // 待办看板「某个检查点坏了」这条信息从 2.15.2 加闸门起就没打出来过。
        if (gate.code !== 'missing') {
          skipped += 1
          warnLog(ctx, `checkpoints: skip ${id}: ${gate.error}`)
        }
        continue
      }
      let text = ''
      try {
        text = await readVerified(full, gate, 'utf8')
      } catch (err) {
        skipped += 1
        warnLog(ctx, `checkpoints: skip ${id}: ${(err && err.message) || err}`)
        continue
      }
      const parsed = parseCheckpoint(text)
      if (parsed.malformedReason !== '') continue
      const all = itemsOf(parsed.sections[TODO_SECTION] || '')
      const items = all.slice(0, CHECKPOINT_ITEM_LIMIT)
      if (items.length === 0) continue
      if (all.length > CHECKPOINT_ITEM_LIMIT) itemsTruncated = true
      tasks.push({ taskId: id, project: parsed.project, revision: parsed.revision, items })
    }
    // `truncated` 现在同时表达「任务被截」「某任务的条目被截」—— 面板据此说「还有更多」。
    const out = { ok: true, tasks, truncated: truncated || itemsTruncated }
    if (skipped > 0) out.skipped = skipped
    return out
  }
}
