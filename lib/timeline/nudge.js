/**
 * 「时间线阶段完成 · 记忆自检」的纯判据与文案（零 IO）。
 *
 * 官方「时间线」插件把任务树更新写成 `timeline_tasks` 工具调用；本功能只认一件事：
 * 一次成功的更新里，是否有叶子任务被标成完成。有就由挂载层递一句极短的提醒给主代理。
 *
 * 为什么看完成而不是看任何更新：建树、改标题、写备注、标进行中都不该把模型拽回记忆；
 * 只有「一个阶段真的做完了」才是那个自然的落笔点。
 *
 * 为什么只认输入参数：`tools/result` 的 `exec` 没有成功字段，成功与否看第二个参数
 * `result.isError`；具体改了哪些任务则只能从 `exec.arguments` 取。时间线的工具入参是
 * 结构化的 `{ tree?, tasks: [...] }`，不需要解析自然语言，也不依赖它的内部会话记录格式。
 */

/** 注入消息的来源标识（与 precompact 同一套 notice 形态）。 */
export const TIMELINE_NUDGE_SOURCE_KIND = 'sage-mem:timeline-nudge'

/** 一句话摘要（UI 折叠时显示；同时也是读日志时的锚点）。 */
export const TIMELINE_NUDGE_SUMMARY = '阶段完成 · 记忆自检'

/**
 * 给主代理的提醒正文。**超级简短**是产品要求：只有两问，不铺开教程、不写工具名。
 * 是否值得写、写到哪条记忆、要不要更新索引，都由主代理按 sage-memory 技能自己判断。
 */
export const TIMELINE_NUDGE_TEXT = '【阶段完成】有值得记进长期记忆的吗？有就记。'

/**
 * 一个 `timeline_tasks` 更新项是否表示「这个叶子完成了」。
 *
 * 时间线的入参语义：
 *   - `status: 'done'` 完成全部单元；
 *   - 省略 `status` 时，`done: [completed, total]` 会推出 pending / active / done，满额才是 done；
 *   - 显式写了别的 `status`（active / pending / paused / blocked / retired）就不算完成。
 *
 * @param {unknown} item
 * @returns {boolean}
 */
export function isCompletedTaskPatch(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return false
  if (item.status === 'done') return true
  if (item.status !== undefined) return false
  if (!Array.isArray(item.done) || item.done.length !== 2) return false
  const [completed, total] = item.done
  return Number.isFinite(completed) && Number.isFinite(total) && total > 0 && completed >= total
}

/**
 * `timeline_tasks` 的参数里有没有至少一个完成项。
 * 同一批里完成多个阶段也只算一次——一次工具调用只递一张纸条。
 *
 * @param {unknown} args
 * @returns {boolean}
 */
export function hasCompletedTimelineTask(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return false
  return Array.isArray(args.tasks) && args.tasks.some(isCompletedTaskPatch)
}
