#!/usr/bin/env node
/**
 * 「时间线阶段完成 · 记忆自检」的断言（`lib/timeline/nudge.js` +
 * `lib/assembly/timeline-nudge-mount.js`）。
 *
 * 盯的是护栏：
 *   1. 只认「叶子完成」：status=done 或 done 满额；部分进度 / 改标题 / 改备注都不触发；
 *   2. 一次成功的 `timeline_tasks` 调用最多一张纸条；工具报错、别的工具都不触发；
 *   3. 开关关着、子代理、旧宿主没有 agent.inject 时不注入；
 *   4. 注入失败绝不冒泡到 `tools/result`（不能拖垮时间线工具本身）；
 *   5. 文案就是那两问，一字不多。
 *
 * 全部 mock，不碰真实记忆库；环境隔离先于动态 import（同 precompact-test 的纪律）。
 */
import { mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const SANDBOX = mkdtempSync(join(tmpdir(), 'sage-mem-timeline-nudge-'))
process.env.SAGE_MEM_DIR = join(SANDBOX, 'memory')
process.env.SAGE_MEM_STATE_DIR = join(SANDBOX, '.sage-mem')
delete process.env.SAGE_MEM_TIMELINE_NUDGE
mkdirSync(process.env.SAGE_MEM_DIR, { recursive: true })
mkdirSync(process.env.SAGE_MEM_STATE_DIR, { recursive: true })

const {
  TIMELINE_NUDGE_SOURCE_KIND,
  TIMELINE_NUDGE_SUMMARY,
  TIMELINE_NUDGE_TEXT,
  isCompletedTaskPatch,
  hasCompletedTimelineTask,
} = await import('../lib/timeline/nudge.js')
const { mountTimelineNudge } = await import('../lib/assembly/timeline-nudge-mount.js')
const { applyRuntimeExperimental, resetRuntimeExperimental } = await import('../lib/memory/experimental.js')

let pass = 0
let fail = 0
const ok = (cond, name, extra = '') => {
  if (cond) {
    pass++
    console.log(`  PASS ${name}`)
  } else {
    fail++
    console.log(`  FAIL ${name}${extra ? ' — ' + extra : ''}`)
  }
}
const group = (t) => console.log(`\n== ${t} ==`)

// ── 1. 纯判据 ─────────────────────────────────────────────────────
group('1. 完成判据')
ok(isCompletedTaskPatch({ status: 'done' }) === true, 'status=done → 完成')
ok(isCompletedTaskPatch({ done: [1, 1] }) === true, 'done=[1,1] 且没写 status → 完成')
ok(isCompletedTaskPatch({ done: [3, 3] }) === true, 'done=[3,3] → 完成')
ok(isCompletedTaskPatch({ done: [1, 2] }) === false, 'done=[1,2] 部分进度 → 不算完成')
ok(isCompletedTaskPatch({ done: [0, 2] }) === false, 'done=[0,2] → 不算完成')
ok(isCompletedTaskPatch({ status: 'active', done: [2, 2] }) === false, '显式写了 active → 不算完成（status 优先）')
ok(isCompletedTaskPatch({ status: 'pending' }) === false, 'pending → 不算完成')
ok(isCompletedTaskPatch({ status: 'retired' }) === false, 'retired → 不算完成')
ok(isCompletedTaskPatch({ status: 'blocked' }) === false, 'blocked → 不算完成')
ok(isCompletedTaskPatch({ note: '只是补了一句备注' }) === false, '只改备注 → 不算完成')
ok(isCompletedTaskPatch({ done: [1] }) === false, 'done 形状不合法 → 不算完成')
ok(isCompletedTaskPatch({ done: [1, 0] }) === false, 'total=0 → 不算完成')
ok(isCompletedTaskPatch(null) === false && isCompletedTaskPatch('done') === false && isCompletedTaskPatch([]) === false, '非对象 / 数组 → 不算完成')
ok(hasCompletedTimelineTask({ tasks: [{ id: 'a', status: 'active' }, { id: 'b', done: [1, 1] }] }) === true, '同一批里有一个完成 → 触发')
ok(hasCompletedTimelineTask({ tasks: [{ id: 'a', status: 'active' }] }) === false, '同一批都没完成 → 不触发')
ok(hasCompletedTimelineTask({}) === false && hasCompletedTimelineTask(null) === false, '缺 tasks → 不触发')
ok(TIMELINE_NUDGE_TEXT === '【阶段完成】有值得记进长期记忆的吗？有就记。', '文案就是约定好的那一句', JSON.stringify(TIMELINE_NUDGE_TEXT))
ok(TIMELINE_NUDGE_SOURCE_KIND === 'sage-mem:timeline-nudge' && TIMELINE_NUDGE_SUMMARY === '阶段完成 · 记忆自检', '来源标识与摘要稳定')

// ── 2. 挂载与注入 ────────────────────────────────────────────────
group('2. 挂载、开关与批量')
resetRuntimeExperimental()
let handlers = new Map()
const warnings = []
const ctx = {
  logger: { warn: (m) => warnings.push(m) },
  on(name, fn) { handlers.set(name, fn) },
}
const mounted = mountTimelineNudge(ctx)
ok(mounted.installed === true && typeof handlers.get('tools/result') === 'function', '挂上 tools/result 监听')

function agentOf(origin = 'user') {
  const injected = []
  return {
    injected,
    session: { header: { origin } },
    inject(m) { injected.push(m) },
  }
}
const fire = (exec, result = { isError: false }) => handlers.get('tools/result')(exec, result)

// 开关关着：什么都不做
let a = agentOf()
fire({ name: 'timeline_tasks', arguments: { tasks: [{ id: 'a', status: 'done' }] }, agent: a }, { isError: false })
ok(a.injected.length === 0, '开关关着 → 不注入')

applyRuntimeExperimental({ timelineNudge: 1 })
a = agentOf()
fire({ name: 'timeline_tasks', arguments: { tasks: [{ id: 'a', status: 'done' }] }, agent: a }, { isError: false })
ok(a.injected.length === 1, '开关打开 + 阶段完成 → 注入一次', String(a.injected.length))
const m = a.injected[0]
ok(!!m && m.role === 'user' && Array.isArray(m.content) && m.content[0]?.text === TIMELINE_NUDGE_TEXT, '注入的消息正文就是那一句')
ok(m?.source?.kind === TIMELINE_NUDGE_SOURCE_KIND && m?.source?.form === 'notice' && m?.source?.summary === TIMELINE_NUDGE_SUMMARY, 'source 是 notice 形态且 kind 不是 user')
ok(typeof m?.id === 'string' && m.id.length > 0, '消息带独立 id')

a = agentOf()
fire({ name: 'timeline_tasks', arguments: { tasks: [{ id: 'a', status: 'done' }] }, agent: a }, { isError: false })
ok(a.injected.length === 1 && a.injected[0]?.id !== m?.id, '两次触发各自带不同的独立 id（同一条注入不会复用消息 id）')

a = agentOf()
fire({ name: 'timeline_tasks', arguments: { tasks: [{ id: 'a', status: 'active' }, { id: 'b', done: [2, 2] }] }, agent: a }, { isError: false })
ok(a.injected.length === 1, '一次工具调用完成多个阶段 → 只注入一张纸条')

a = agentOf()
fire({ name: 'timeline_tasks', arguments: { tasks: [{ id: 'a', done: [1, 2] }] }, agent: a }, { isError: false })
ok(a.injected.length === 0, '只报部分进度 → 不注入')

a = agentOf()
fire({ name: 'timeline_tasks', arguments: { tasks: [{ id: 'a', status: 'done' }] }, agent: a }, { isError: true })
ok(a.injected.length === 0, 'timeline_tasks 失败 → 不注入')

a = agentOf()
fire({ name: 'timeline_read', arguments: { tree: 't' }, agent: a }, { isError: false })
ok(a.injected.length === 0, '别的工具 → 不注入')

// ── 3. 边界 ──────────────────────────────────────────────────────
group('3. 子代理、旧宿主、异常与坏输入')
a = agentOf('subagent')
fire({ name: 'timeline_tasks', arguments: { tasks: [{ id: 'a', status: 'done' }] }, agent: a }, { isError: false })
ok(a.injected.length === 0, '子代理会话 → 不注入')

a = agentOf()
delete a.inject
let threw = false
try {
  fire({ name: 'timeline_tasks', arguments: { tasks: [{ id: 'a', status: 'done' }] }, agent: a }, { isError: false })
} catch { threw = true }
ok(!threw, '旧宿主没有 agent.inject → 静默跳过，不抛错')

a = agentOf()
a.inject = () => { throw new Error('inbox closed') }
threw = false
try {
  fire({ name: 'timeline_tasks', arguments: { tasks: [{ id: 'a', status: 'done' }] }, agent: a }, { isError: false })
} catch { threw = true }
ok(!threw, 'agent.inject 抛错 → 不冒泡到 tools/result')
ok(warnings.length === 1, '注入失败只 warn 一次', String(warnings.length))

threw = false
try { fire(null, null) } catch { threw = true }
ok(!threw, '空 exec / 空 result 不抛错')

ok(mountTimelineNudge({ on() { throw new Error('no event surface') }, logger: { warn() {} } }).installed === false, '宿主没有 tools/result → installed:false')

resetRuntimeExperimental()
console.log(`\n结果：${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
