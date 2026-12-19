/**
 * 「时间线阶段完成 · 记忆自检」的挂载（实验性，默认关，live）。
 *
 * 接缝图（单向）：
 *
 *     memory/experimental.js     生命周期开关（liveExperimental）
 *     timeline/nudge.js          纯判据与文案（零 IO）
 *     memory/util.js             warnLog
 *            ↑
 *     assembly/timeline-nudge-mount.js   ← 本文件：只接线，不写判据
 *            ↑
 *     assembly/index.js          barrel
 *     index.js                   构造函数里一行调用
 *
 * 时机：官方时间线的任务树里一个叶子被标成完成后，时间线工具先返回结果、模型再进
 * 下一步（写中间消息或最终报告）。我们在 `tools/result` 的当下调用 `agent.inject`，
 * 把一条 notice 放进下一步——**搭下一趟模型请求的顺风车，不另开一轮、不晚于报告**。
 *
 * 失败纪律：纯锦上添花。开关关着时第一句就返回；任何异常只 warn 一次，绝不冒泡到
 * `tools/result`（更不许影响时间线工具本身的成功或主代理继续干活）。
 *
 * 边界：
 *   - 只认工具名 `timeline_tasks` 且参数里有完成的叶子；不依赖时间线的内部事件/记录格式；
 *   - 子代理（`session.header.origin === 'subagent'`）不提醒，避免污染主记忆；
 *   - 没有 `agent.inject` 的旧宿主静默跳过（没有可用的投递口）。
 */
import { randomUUID } from 'node:crypto'
import { liveExperimental } from '../memory/experimental.js'
import { warnLog } from '../memory/util.js'
import {
  TIMELINE_NUDGE_SOURCE_KIND,
  TIMELINE_NUDGE_SUMMARY,
  TIMELINE_NUDGE_TEXT,
  hasCompletedTimelineTask,
} from '../timeline/nudge.js'

/**
 * 造一条 notice 级用户消息。形态与 precompact / 时间线 priority 提醒相同：
 * role=user（宿主投递要求）、source.kind 非 user（不参与真人输入统计）、
 * source.form=notice（UI 可当提示而非对话气泡）。
 */
function notice() {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: TIMELINE_NUDGE_TEXT }],
    source: {
      kind: TIMELINE_NUDGE_SOURCE_KIND,
      form: 'notice',
      summary: TIMELINE_NUDGE_SUMMARY,
    },
  }
}

/**
 * 挂载时间线阶段完成提醒。
 *
 * @param {object} ctx — 宿主上下文
 * @returns {{installed: boolean}} `installed:false` 表示宿主缺 `tools/result` 事件面
 */
export function mountTimelineNudge(ctx) {
  let warned = false
  const warnOnce = (msg) => {
    if (warned) return
    warned = true
    warnLog(ctx, msg)
  }

  try {
    ctx.on('tools/result', (exec, result) => {
      try {
        if (liveExperimental('timelineNudge') !== 1) return
        if (exec?.name !== 'timeline_tasks') return
        if (result?.isError === true) return
        if (!hasCompletedTimelineTask(exec?.arguments)) return
        const agent = exec?.agent
        if (!agent || typeof agent.inject !== 'function') return
        if (agent.session?.header?.origin === 'subagent') return
        agent.inject(notice())
      } catch (err) {
        warnOnce(`阶段完成记忆自检注入失败：${err?.message ?? err}`)
      }
    })
  } catch (err) {
    warnOnce(`阶段完成记忆自检挂载失败：${err?.message ?? err}`)
    return { installed: false }
  }
  return { installed: true }
}
