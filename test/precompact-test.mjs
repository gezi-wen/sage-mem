#!/usr/bin/env node
/**
 * 「压缩前记忆提醒」的断言（`lib/precompact/*` + `lib/assembly/precompact-mount.js`）。
 *
 * 组织原则同 `mmr-test.mjs`：重点不是「效果好不好」，而是**护栏**。这个功能的
 * 失败形态特别隐蔽 —— 它不报错，只是「该提醒的时候没提醒」或「提醒晚于压缩」，
 * 而这两种从界面上都看不出来。所以按五条护栏分块：
 *
 *   1. 触发线与宿主引擎**同一条公式**（数字对表，含本机真实参数）；
 *   2. 两条提醒线永远落在触发线之前，且 warn < urge；
 *   3. 档位判定：同档只发一次、跨档只发一条；
 *   4. 开关关着时**一次测压都不做**（不是「测了但不发」）；
 *   5. 子代理会话、低于便宜门槛的步骤、被 reject 的步骤都不注入。
 *
 * 全部 mock，不碰磁盘、不真启动宿主。
 */
import { mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// 环境隔离必须**先于**任何 lib 的 import：`STARTUP_SETTINGS` / `STARTUP_EXPERIMENTAL`
// 是模块加载时读 `<状态根>/settings.json` 算出来的常量。不隔离就会读到开发机上的真实
// 设置（本机就开着 preCompact），「开关关」那条用例会假红 —— 而这跟被测代码无关。
// 动态 import 是这里唯一能保证顺序的写法（静态 import 全部先于模块体执行）。
const SANDBOX = mkdtempSync(join(tmpdir(), 'sage-mem-precompact-'))
process.env.SAGE_MEM_DIR = join(SANDBOX, 'memory')
process.env.SAGE_MEM_STATE_DIR = join(SANDBOX, '.sage-mem')
mkdirSync(process.env.SAGE_MEM_DIR, { recursive: true })
mkdirSync(process.env.SAGE_MEM_STATE_DIR, { recursive: true })

const {
  DEFAULT_HEADROOM_TOKENS,
  DEFAULT_THRESHOLD_RATIO,
  decideTier,
  findCompactionConfig,
  fmtTokens,
  pct,
  resolveLines,
  resolvePolicy,
  resolveThreshold,
  switchedHeader,
  worthMeasuring,
} = await import('../lib/precompact/policy.js')
const { armTier, forgetSession, isArmed, resetSession, stateOf } = await import('../lib/precompact/state.js')
const { NUDGE_SOURCE_KIND, renderAfterCompaction, renderNudge } = await import('../lib/precompact/text.js')
const { applyRuntimeExperimental, resetRuntimeExperimental } = await import('../lib/memory/experimental.js')
const { mountPreCompact } = await import('../lib/assembly/precompact-mount.js')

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

// 本机实测的那一组参数：窗口 1MiB、输出预留 256k、headroom 64k → 面板显示 69.3%。
const W = 1048576
const RESERVED = 256000
const MEM = '/tmp/sage-mem-test/memory'

// ── 1. 触发线：与宿主引擎同一条公式 ────────────────────────────────
console.log('== 1. 触发线（对表：本机真实参数 = 面板的 69.3%）==')
{
  const r = resolveThreshold({
    contextWindow: W,
    thresholdRatio: 0.8,
    headroomTokens: 65536,
    reservedTokens: RESERVED,
  })
  ok(r !== null && r.thresholdTokens === 727040, '阈值 = W−reserved−headroom = 727040', String(r?.thresholdTokens))
  ok(r !== null && r.enginePct === 69.3, '换算成窗口百分比 = 69.3（与 dsh-context 面板一致）', String(r?.enginePct))

  const byRatio = resolveThreshold({ contextWindow: W, reservedTokens: 0 })
  ok(byRatio !== null && byRatio.thresholdTokens === Math.floor(W * DEFAULT_THRESHOLD_RATIO), '输出预留为 0 时改由 W×0.8 封顶', String(byRatio?.thresholdTokens))

  const small = resolveThreshold({ contextWindow: 204800, reservedTokens: 131072, headroomTokens: 65536 })
  ok(small !== null && small.thresholdTokens === 8192, '小窗口下预算分支生效（204800−131072−65536=8192）', String(small?.thresholdTokens))
}

console.log('== 1b. 触发线的边界：拿不到就不猜 ==')
{
  ok(resolveThreshold({ contextWindow: undefined }) === null, '窗口未知 → null（不提醒）')
  ok(resolveThreshold({ contextWindow: 0 }) === null, '窗口 0 → null')
  ok(resolveThreshold({ contextWindow: NaN }) === null, '窗口 NaN → null')
  // 预算非正 = 引擎那个目标根本压不了（它会抛配置错），没有威胁就不打扰。
  ok(resolveThreshold({ contextWindow: 65536, reservedTokens: 0, headroomTokens: 65536 }) === null,
    '预算恰好为 0 → null（引擎那边会抛错而不是压缩）')
  const bad = resolveThreshold({ contextWindow: W, thresholdRatio: 3, headroomTokens: -1, reservedTokens: RESERVED })
  ok(bad !== null && bad.thresholdTokens === 727040, '非法 ratio / headroom 回落引擎默认值', String(bad?.thresholdTokens))
  const over = resolveThreshold({ contextWindow: W, reservedTokens: W * 2 })
  ok(over === null, '输出预留超过窗口 → null（不编一个负数预算）')
}

// ── 2. 两条提醒线 ─────────────────────────────────────────────────
console.log('== 2. 两条提醒线：都在触发线之前，warn < urge ==')
{
  const lines = resolveLines({ contextWindow: W, thresholdTokens: 727040, leadPct: 8 })
  ok(lines !== null && lines.warnTokens < 727040, '预警线在触发线之前')
  ok(lines !== null && lines.urgeTokens < 727040, '催促线也在触发线之前')
  ok(lines !== null && lines.warnTokens < lines.urgeTokens, '预警线早于催促线（warn < urge）')
  ok(lines !== null && lines.warnPct === 61.3, '提前 8 个点 → 61.3%（面板 69.3% 时）', String(lines?.warnPct))

  const wide = resolveLines({ contextWindow: W, thresholdTokens: 727040, leadPct: 20 })
  ok(wide !== null && wide.warnPct === 49.3, '提前 20 个点 → 49.3%（上限值可用）', String(wide?.warnPct))

  ok(resolveLines({ contextWindow: W, thresholdTokens: 727040, leadPct: 0 }) === null, '提前量 0 → null（不编默认值）')
  ok(resolveLines({ contextWindow: W, thresholdTokens: 727040, leadPct: undefined }) === null, '提前量缺失 → null')
  ok(resolveLines({ contextWindow: W, thresholdTokens: 0, leadPct: 8 }) === null, '阈值 0 → null')
}

// ── 3. 档位判定 ───────────────────────────────────────────────────
console.log('== 3. 档位：同档只发一次，跨档只发一条 ==')
{
  const lines = { warnTokens: 643154, urgeTokens: 699078 }
  const empty = new Set()
  ok(decideTier({ totalTokens: 500000, lines, armed: empty }) === null, '未到预警线 → null')
  ok(decideTier({ totalTokens: 650000, lines, armed: empty }) === 'warn', '到预警线 → warn')
  ok(decideTier({ totalTokens: 700000, lines, armed: empty }) === 'urge', '到催促线 → urge')
  ok(decideTier({ totalTokens: 700000, lines, armed: new Set(['urge']) }) === null, 'urge 已发 → null')
  ok(decideTier({ totalTokens: 650000, lines, armed: new Set(['warn']) }) === null, 'warn 已发 → null')
  // 一步跨两档：只发更紧急的那条，别在同一步里发两条。
  const jumped = decideTier({ totalTokens: 700000, lines, armed: new Set() })
  ok(jumped === 'urge', '一步跨两档只发 urge（不叠发 warn）')
  ok(decideTier({ totalTokens: NaN, lines, armed: empty }) === null, '非数字压力 → null')
  ok(decideTier({ totalTokens: 700000, lines: null, armed: empty }) === null, '线缺失 → null')
}

console.log('== 3b. 便宜门槛：跟着触发线走（先门槛、后 measure）==')
{
  // 门槛 = min(0.5W, max(0.6×阈值, 成本下限))：阈值低于半个窗口时门槛必须跟着降，
  // 否则「触发线在 4464、门槛却在 0.5W」—— 提醒在门槛之前就该发，却永远发不出来。
  ok(worthMeasuring({ totalTokens: W * 0.5, contextWindow: W, thresholdTokens: 727040 }) === true,
    '半个窗口、阈值 727040 → 值得测')
  ok(worthMeasuring({ totalTokens: 436223, contextWindow: W, thresholdTokens: 727040 }) === false,
    '差一点（436223 < 0.6×阈值）→ 不测')
  ok(worthMeasuring({ totalTokens: 436224, contextWindow: W, thresholdTokens: 727040 }) === true,
    '正好 0.6×阈值 → 测')
  ok(worthMeasuring({ totalTokens: 100, contextWindow: undefined, thresholdTokens: 727040 }) === false,
    '窗口未知 → 不测')
  ok(worthMeasuring({ totalTokens: 5000, contextWindow: W, thresholdTokens: 4464 }) === true,
    '阈值 4464（< 0.5W）→ 门槛降到 2678，5000 值得测（旧的固定 0.5W 会整段吞掉）')
  ok(worthMeasuring({ totalTokens: 2677, contextWindow: W, thresholdTokens: 4464 }) === false,
    '阈值 4464 → 2677 还没到降下来的门槛')
  // 阈值未知/非正 = 引擎那边不会压缩（`resolveThreshold` 已经返回 null）。此时一次都别测。
  ok(worthMeasuring({ totalTokens: 900000, contextWindow: W, thresholdTokens: null }) === false,
    '阈值 null → 不测（measure 调用次数必须为 0）')
  ok(worthMeasuring({ totalTokens: 900000, contextWindow: W, thresholdTokens: 0 }) === false, '阈值 0 → 不测')
  ok(worthMeasuring({ totalTokens: 900000, contextWindow: W, thresholdTokens: -1 }) === false, '阈值负数 → 不测')
  ok(worthMeasuring({ totalTokens: 900000, contextWindow: W, thresholdTokens: undefined }) === false, '阈值缺失 → 不测')
  // 阈值极小（1）时门槛不许塌成 0，否则每一步都要重算一遍 surface。
  ok(worthMeasuring({ totalTokens: 0, contextWindow: 65536, thresholdTokens: 1 }) === false,
    '阈值 1：压力 0 → 不测（门槛不是 0）')
  ok(worthMeasuring({ totalTokens: 1, contextWindow: 65536, thresholdTokens: 1 }) === true,
    '阈值 1：压力 1 → 测（极小阈值不被吞掉）')
}

// ── 4. 会话账 ─────────────────────────────────────────────────────
console.log('== 4. 会话账：按会话隔离、可复位 ==')
{
  const a = { id: 'a' }
  const b = { id: 'b' }
  forgetSession(a)
  forgetSession(b)
  ok(!isArmed(a, 'warn'), '新会话初始未发光')
  armTier(a, 'urge')
  ok(isArmed(a, 'urge') && isArmed(a, 'warn'), '发过 urge 自动带上 warn（不补发重复话术）')
  ok(!isArmed(b, 'warn'), '另一个会话不受影响（按 session 记账，不按 agent）')
  armTier(a, 'after')
  ok(isArmed(a, 'after'), '事后档也能单独记')
  resetSession(a)
  ok(!isArmed(a, 'warn') && !isArmed(a, 'urge') && !isArmed(a, 'after'), 'resetSession 清空全部档（压缩后重新武装）')
  ok(stateOf(a).armed.size === 0, '复位后账本为空')
  forgetSession(a)
  forgetSession(b)
}

// ── 5. 文案 ───────────────────────────────────────────────────────
console.log('== 5. 文案：带实际数字、带记忆目录、不含模板花括号 ==')
{
  const warn = renderNudge({ tier: 'warn', memoryDir: MEM, totalTokens: 650000, windowTokens: W, enginePct: 69.3 })
  ok(warn.includes(MEM), '预警文案里有记忆目录路径')
  ok(warn.includes('69.3'), '预警文案里有引擎触发点（人能对着面板核）')
  ok(warn.includes('忽略'), '预警文案给了「没有就忽略」的退路')
  ok(!warn.includes('{{'), '预警文案不含 {{（宿主会当模板变量解析）')

  const urge = renderNudge({ tier: 'urge', memoryDir: MEM, totalTokens: 700000, windowTokens: W, enginePct: 69.3 })
  ok(urge.includes('随时'), '催促文案点明「随时会压」')
  ok(!urge.includes('{{'), '催促文案不含 {{')
  ok(urge !== warn, '两档文案不同（不是同一段重复发两次）')

  const after = renderAfterCompaction({ memoryDir: MEM })
  ok(after.includes('压缩'), '事后文案说明已经压过')
  ok(after.includes('别凭印象编'), '事后文案禁止编造（被摘要替换后模型没有原文）')
  ok(!after.includes('{{'), '事后文案不含 {{')
}

console.log('== 5b. 数字显示 ==')
{
  ok(fmtTokens(727040) === '727k', '727040 → 727k')
  ok(fmtTokens(1048576) === '1M', '1048576 → 1M（一位小数取整）')
  ok(fmtTokens(500) === '500', '小数字原样')
  ok(pct(727040, W) === 69.3, '百分比一位小数，与面板同一口径')
  ok(pct(1, 0) === 0, '窗口 0 不产生 NaN')
  ok(DEFAULT_HEADROOM_TOKENS === 65536 && DEFAULT_THRESHOLD_RATIO === 0.8, '引擎默认值常量与宿主一致')
}

// ── 6. 接线：mount 之后的行为 ────────────────────────────────────
console.log('== 6. 接线：开关 / 门槛 / 子代理 / 去重 / 复位 ==')

function mockCtx({ compactionConfig, modelInfo, noCompaction, agentPresets } = {}) {
  const handlers = new Map()
  // `warnings` / `measureHeaders` 是 D1 的取证点：logOnce 只响一次、measure 收到的 header
  // 必须是调用方当步取的那一个（不是重取的新对象）。
  const calls = { measure: 0, measureHeaders: [], warnings: [], modelInfo: [] }
  const config = compactionConfig ?? { thresholdRatio: 0.8, headroomTokens: 65536 }
  const ctx = {
    logger: {
      warn(msg) { calls.warnings.push(String(msg)) },
      info() {},
      debug() {},
    },
    fiber: { assertActive() {} },
    on(name, fn, opts) { handlers.set(name, { fn, opts }) },
    get(name) {
      if (name === 'tokenMeter') {
        return {
          // 投影直读：便宜。真实宿主里 `pressureTokens` 是「上次落定请求的 prompt 大小」。
          contextPressure: (s) => ({ contextWindow: s.window, pressureTokens: s.pressure ?? s.tokens }),
          measure: (s, header) => {
            calls.measure += 1
            calls.measureHeaders.push(header)
            return { totalTokens: s.tokens }
          },
        }
      }
      if (name === 'compaction' && !noCompaction) return { config }
      if (name === 'agentPresets') return agentPresets
      if (name === 'llm' && modelInfo !== null) {
        return {
          async resolveModelInfo(provider, model, signal) {
            calls.modelInfo.push({ provider, model, signal })
            const info = typeof modelInfo === 'function' ? await modelInfo(provider, model, signal) : modelInfo
            if (info instanceof Error) throw info
            return info ?? { provider, id: model }
          },
        }
      }
      return undefined
    },
  }
  return { ctx, handlers, calls }
}

/**
 * 造一个假会话。
 *
 * - `window: null` 模拟 `contextPressure` 还没落到本路由（真实场景：刚切模型）。
 * - `omitMaxTokens: true` 模拟 header 还没填 maxTokens（真实场景：首轮 / 非对话请求）。
 * - `requestContext` 模拟 `session.requestContext()` 的返回值（同一条 request/context 记录）。
 * - `lastHeader` 是 `requestHeader()` 每次返回的**同一个**对象，用来断言 measure 收到的是它。
 */
function makeSession({
  tokens = 0,
  pressure,
  origin,
  generation = 0,
  maxTokens = RESERVED,
  omitMaxTokens = false,
  provider = 'deepseek',
  model = 'deepseek-v4',
  window = W,
  requestContext,
  adapterDefaults,
} = {}) {
  const headerConfig = { provider, model }
  if (!omitMaxTokens) headerConfig.maxTokens = maxTokens
  const lastHeader = { config: headerConfig }
  if (adapterDefaults !== undefined) lastHeader.adapterDefaults = adapterDefaults
  const session = {
    window,
    tokens,
    pressure,
    header: { origin },
    surface: { replaceGeneration: generation },
    lastHeader,
    requestHeader: () => lastHeader,
  }
  if (requestContext !== undefined) session.requestContext = () => requestContext
  return session
}

const payloadOf = (session, extra = {}) => ({ agent: { session }, signal: { aborted: false }, ...extra })
const enterWith = (messages = []) => async () => ({ kind: 'enter', messages })

{
  // — 开关关：一次测压都不做（这是最重要的一条：关掉就是零开销）—
  resetRuntimeExperimental()
  const { ctx, handlers, calls } = mockCtx()
  ok(mountPreCompact(ctx, { memoryDir: MEM }).installed === true, '挂载成功')
  ok(handlers.get('agent/pre-step')?.opts?.prepend === true, 'pre-step 用 prepend（抢在压缩之前取样）')
  const pre = handlers.get('agent/pre-step').fn

  const offSession = makeSession({ tokens: 900000 })
  const offOut = await pre(payloadOf(offSession), enterWith(['m1']))
  ok(offOut.messages.length === 1, '开关关：messages 不变')
  ok(calls.measure === 0, '开关关：measure 一次都没调（不是「测了但不发」）')

  // — 打开开关（走运行期覆盖，顺带验 live 生效）—
  applyRuntimeExperimental({ preCompact: 1, preCompactLead: 8 })

  const lowSession = makeSession({ tokens: 100000 })
  calls.measure = 0
  const lowOut = await pre(payloadOf(lowSession), enterWith(['m1']))
  ok(lowOut.messages.length === 1 && calls.measure === 0, '低于便宜门槛：不测压、不注入')

  const subSession = makeSession({ tokens: 900000, origin: 'subagent' })
  calls.measure = 0
  const subOut = await pre(payloadOf(subSession), enterWith(['m1']))
  ok(subOut.messages.length === 1 && calls.measure === 0, '子代理会话：不测压、不注入')

  // — 跨过预警线：注入一条 notice —
  const hot = makeSession({ tokens: 650000 })
  const hotOut = await pre(payloadOf(hot), enterWith(['m1']))
  ok(hotOut.messages.length === 2, '跨过预警线：messages 多一条')
  const injected = hotOut.messages[1]
  ok(injected.role === 'user', '注入的是 user 消息')
  ok(injected.source?.kind === NUDGE_SOURCE_KIND, 'source.kind 是 sage-mem:precompact')
  ok(injected.source?.form === 'notice', 'source.form 是 notice（界面按通知渲染，不喧哗）')
  ok(typeof injected.id === 'string' && injected.id.length > 10, '消息带稳定 id')
  ok(injected.content[0].text.includes('61.3') || injected.content[0].text.includes('69.3'), '文案里带算出来的百分比')
  ok(hotOut.messages[0] === 'm1', '原有消息顺序没被改（追加，不是插队）')

  // — 同档不重复 —
  const again = await pre(payloadOf(hot), enterWith(['m1']))
  ok(again.messages.length === 1, '同一档位不重复提醒')

  // — 压缩发生后复位，可以再提醒 —
  const onEvent = handlers.get('session/event').fn
  onEvent(hot, { type: 'compaction/start' })
  ok(!isArmed(hot, 'warn'), 'compaction/start 后账已清')
  const afterReset = await pre(payloadOf(hot), enterWith(['m1']))
  ok(afterReset.messages.length === 2, '复位后能再次提醒')

  // — reject 步骤不注入 —
  const rejecting = async () => ({ kind: 'reject' })
  const rejected = await pre(payloadOf(makeSession({ tokens: 650000 })), rejecting)
  ok(rejected.kind === 'reject' && rejected.messages === undefined, '被 reject 的步骤不注入')

  // — 本步就压缩了：换成事后文案 —
  const flipping = makeSession({ tokens: 700000 })
  const flipNext = async () => {
    flipping.surface.replaceGeneration = 1
    return { kind: 'enter', messages: [] }
  }
  const flipOut = await pre(payloadOf(flipping), flipNext)
  ok(flipOut.messages.length === 1, '压缩发生的那一步仍会给一条')
  ok(flipOut.messages[0].content[0].text.includes('刚才这一步上下文被压缩了'), '用的是事后文案（不说「快压缩了」这种假话）')

  // — 宿主缺服务时整体降级，不抛 —
  const { ctx: bareCtx, handlers: bareHandlers } = mockCtx()
  bareCtx.get = () => undefined
  mountPreCompact(bareCtx, { memoryDir: MEM })
  const barePre = bareHandlers.get('agent/pre-step').fn
  const bareOut = await barePre(payloadOf(makeSession({ tokens: 900000 })), enterWith(['m1']))
  ok(bareOut.messages.length === 1, '宿主没有 tokenMeter 时静默跳过（不抛、不注入）')

  resetRuntimeExperimental()
}

// ── 7. reserved 的语义：唯一来源、0 兜底的方向 ────────────────────
console.log('== 7. reserved：只来自 header.config.maxTokens，缺失/非法按 0（方向是偏晚）==')
{
  // reserved = 0 时触发线被 W×0.8 封顶 = 80%。这不是「准确」，是「比静默好」：
  // 真实预留越大，0 兜底把线算得越高、提醒越晚。方向必须锁死，不能反过来。
  const zero = resolveThreshold({ contextWindow: W, reservedTokens: undefined })
  ok(zero !== null && zero.thresholdTokens === Math.floor(W * DEFAULT_THRESHOLD_RATIO),
    'reserved 缺失 → 按 0 算，仍能给出触发线（不再让调用方整段跳过）', String(zero?.thresholdTokens))
  ok(zero !== null && zero.enginePct === 80, 'reserved=0 → 触发线 80%（真实预留下才 69.3%）', String(zero?.enginePct))

  // 大窗口无感区：W > 5×headroom 时，reserved 从 0 涨到 (0.2W − headroom) 都不改变阈值。
  const noSense = resolveThreshold({ contextWindow: W, reservedTokens: 144179, headroomTokens: 65536 })
  ok(noSense !== null && noSense.thresholdTokens === zero.thresholdTokens,
    '大窗口无感区：reserved 144179 与 0 的触发线完全相同（0 兜底在这段完全无害）',
    String(noSense?.thresholdTokens))
  const edge = resolveThreshold({ contextWindow: W, reservedTokens: 144180, headroomTokens: 65536 })
  ok(edge !== null && edge.thresholdTokens === zero.thresholdTokens, '无感区上边界 144180 仍相同')
  const bite = resolveThreshold({ contextWindow: W, reservedTokens: 144181, headroomTokens: 65536 })
  ok(bite !== null && bite.thresholdTokens === zero.thresholdTokens - 1, '越过无感区才 1:1 往下掉')

  // 有偏区间：真实预留很大时，0 兜底把线推高 → 提醒可能晚于压缩。
  const real = resolveThreshold({ contextWindow: W, reservedTokens: RESERVED, headroomTokens: 65536 })
  ok(real !== null && real.thresholdTokens === 727040 && real.thresholdTokens < zero.thresholdTokens,
    'reserved=256000 → 727040，严格低于 0 兜底的 838860（偏差方向：偏晚，不偏早）')
  ok(real !== null && real.enginePct < zero.enginePct, '真实预留让触发点更早（69.3% < 80%）')

  // 非法值一律归 0，不许把 NaN 漏进公式（会算出 NaN 阈值并静默吞掉提醒）。
  const nan = resolveThreshold({ contextWindow: W, reservedTokens: NaN })
  ok(nan !== null && nan.thresholdTokens === zero.thresholdTokens, 'reserved NaN → 按 0')
  const neg = resolveThreshold({ contextWindow: W, reservedTokens: -1 })
  ok(neg !== null && neg.thresholdTokens === zero.thresholdTokens, 'reserved 负数 → 按 0')
  const inf = resolveThreshold({ contextWindow: W, reservedTokens: Infinity })
  ok(inf !== null && inf.thresholdTokens === zero.thresholdTokens, 'reserved Infinity → 按 0')
}

// ── 8. 接线取数（D1）：同源 header、W 回退、门槛阈值化 ────────────
console.log('== 8. 接线取数：reserved 唯一来源 / W 同源回退 / measure 收到同一 header ==')

function mountFresh(compactionConfig, opts = {}) {
  const made = mockCtx({ ...(compactionConfig ? { compactionConfig } : {}), ...opts })
  mountPreCompact(made.ctx, { memoryDir: MEM })
  return { ...made, pre: made.handlers.get('agent/pre-step').fn }
}

resetRuntimeExperimental()
applyRuntimeExperimental({ preCompact: 1, preCompactLead: 8 })
{
  // — 8a. header 缺 maxTokens：旧实现在这里静默 return null，提醒整段消失 —
  {
    const { pre, calls } = mountFresh()
    const s = makeSession({ tokens: 800000, omitMaxTokens: true })
    const out = await pre(payloadOf(s), enterWith(['m1']))
    ok(out.messages.length === 2, 'header 缺 maxTokens：不再静默丢弃，照常提醒（reserved 按 0）')
    ok(calls.measure === 1, 'header 缺 maxTokens：只测一次压')
    ok(calls.warnings.length === 1, 'header 缺 maxTokens：恰好 warn 一次（logOnce）',
      calls.warnings.join(' | '))
    ok(/maxTokens/.test(calls.warnings[0] ?? '') && /偏晚/.test(calls.warnings[0] ?? ''),
      '缺 maxTokens 的日志点了原因，也写明「可能偏晚」的边界', calls.warnings[0])
    const text0 = out.messages[1]?.content?.[0]?.text ?? ''
    ok(text0.includes('80%'), '记成 0 之后触发线是 80%（不是 69.3%），偏差方向可见', text0.slice(0, 60))

    // 负数 / NaN 走同一条回退，且不再刷第二条日志。
    const neg = await pre(payloadOf(makeSession({ tokens: 800000, maxTokens: -1 })), enterWith(['m1']))
    ok(neg.messages.length === 2, 'reserved 负数：按 0 兜底，仍会提醒')
    const nanOut = await pre(payloadOf(makeSession({ tokens: 800000, maxTokens: NaN })), enterWith(['m1']))
    ok(nanOut.messages.length === 2, 'reserved NaN：按 0 兜底，仍会提醒')
    ok(calls.warnings.length === 1, '同一类回退只 warn 一次（不刷屏）', calls.warnings.join(' | '))
  }

  // — 8b. 正常预留：golden 一路通到文案 —
  {
    const { pre, calls } = mountFresh()
    const out = await pre(payloadOf(makeSession({ tokens: 700000 })), enterWith(['m1']))
    ok(out.messages.length === 2, 'reserved=256000：700000 压力触发提醒')
    const text1 = out.messages[1]?.content?.[0]?.text ?? ''
    ok(text1.includes('69.3'), '文案里的触发点还是 69.3%（golden 没被改歪）', text1.slice(0, 60))
    ok(calls.warnings.length === 0, '正常预留：一条 warn 都没有（无噪音）', calls.warnings.join(' | '))
  }

  // — 8c. compaction.config 里的 maxTokens 不是 reserved（它是摘要输出上限）—
  {
    const { pre } = mountFresh({ thresholdRatio: 0.8, headroomTokens: 65536, maxTokens: 1024 })
    const out = await pre(payloadOf(makeSession({ tokens: 130000, window: 204800, omitMaxTokens: true })),
      enterWith(['m1']))
    ok(out.messages.length === 2, 'app 配置里另写的 maxTokens 不影响取数：仍会提醒')
    const text2 = out.messages[1]?.content?.[0]?.text ?? ''
    ok(text2.includes('68%') && !text2.includes('67.5'),
      '触发线 = 68.0%（reserved 取 0）；没把摘要输出上限 1024 当成输出预留', text2.slice(0, 60))
  }

  // — 8d. W 回退：contextPressure 缺窗口，用 requestContext 的同源容量 —
  {
    const { pre, calls } = mountFresh()
    const rc = { provider: 'deepseek', model: 'deepseek-v4', contextWindow: W }
    const s = makeSession({ tokens: 800000, window: null, requestContext: rc })
    const out = await pre(payloadOf(s), enterWith(['m1']))
    ok(out.messages.length === 2, 'contextPressure 缺窗口：回退 requestContext 同源窗口后仍能算线')
    ok(calls.measure === 1, '回退路径同样只测一次压')
    ok(calls.measureHeaders.length === 1 && calls.measureHeaders[0] === s.lastHeader,
      'measure 收到当前这个 header（同一对象，不是重取的新对象）')
  }

  // — 8e. 路由对不上 / 两个来源都缺：跳过 + logOnce，绝不自建缓存硬填 —
  {
    const { pre, calls } = mountFresh()
    const mismatchModel = makeSession({
      tokens: 800000,
      window: null,
      requestContext: { provider: 'deepseek', model: '另一个模型', contextWindow: W },
    })
    const m1 = await pre(payloadOf(mismatchModel), enterWith(['m1']))
    ok(m1.messages.length === 1 && calls.measure === 0,
      'requestContext 的 model 与 header 不一致：不拿旧容量，跳过')

    const mismatchProvider = makeSession({
      tokens: 800000,
      window: null,
      requestContext: { provider: 'another-provider', model: 'deepseek-v4', contextWindow: W },
    })
    const m2 = await pre(payloadOf(mismatchProvider), enterWith(['m1']))
    ok(m2.messages.length === 1, 'provider 不一致：同样跳过')

    const noWindowField = makeSession({
      tokens: 800000,
      window: null,
      requestContext: { provider: 'deepseek', model: 'deepseek-v4' },
    })
    const m3 = await pre(payloadOf(noWindowField), enterWith(['m1']))
    ok(m3.messages.length === 1, '同源记录里没有 contextWindow：跳过（不猜容量）')

    const nothing = makeSession({ tokens: 800000, window: null })
    const m4 = await pre(payloadOf(nothing), enterWith(['m1']))
    ok(m4.messages.length === 1 && calls.measure === 0, '两个来源都缺：跳过，一次也不测压')
    ok(calls.warnings.length === 1, '取不到窗口只留一条日志（logOnce）', calls.warnings.join(' | '))
    ok(/窗口/.test(calls.warnings[0] ?? ''), '日志点明是窗口取不到', calls.warnings[0])
  }

  // — 8f. 投影还挂着旧路由的小窗口：信同源 requestContext（旧容量配新请求会算错线）—
  {
    const { pre } = mountFresh()
    const stale = makeSession({
      tokens: 800000,
      window: 131072,
      requestContext: { provider: 'deepseek', model: 'deepseek-v4', contextWindow: W },
    })
    const out = await pre(payloadOf(stale), enterWith(['m1']))
    ok(out.messages.length === 2,
      '投影窗口 131072 与同源 1048576 冲突时用同源的（否则 reserved 撑满小窗口、阈值算成 null）')
  }

  // — 8g. D2：modelPolicies 严格精确比中后覆盖 thresholdRatio / headroomTokens —
  {
    const { pre } = mountFresh({
      thresholdRatio: 0.8,
      headroomTokens: 65536,
      modelPolicies: [{ provider: 'deepseek', model: 'deepseek-v4', thresholdRatio: 0.5, headroomTokens: 4096 }],
    })
    const out = await pre(payloadOf(makeSession({ tokens: 700000 })), enterWith(['m1']))
    ok(out.messages.length === 2, 'modelPolicy 命中：本步会提醒')
    const text3 = out.messages[1]?.content?.[0]?.text ?? ''
    ok(text3.includes('50%') && !text3.includes('69.3'),
      '触发线用策略的 thresholdRatio 0.5 → 50%（顶层 69.3% 不再生效）', text3.slice(0, 60))
  }

  // — 8h. 门槛阈值化：低阈值不再被 0.5W 整段吞掉 —
  {
    const { pre, calls } = mountFresh({ thresholdRatio: 0.8, headroomTokens: W - RESERVED - 4464 })
    const out = await pre(payloadOf(makeSession({ tokens: 5000 })), enterWith(['m1']))
    ok(calls.measure === 1, '阈值 4464（< 0.5W）：门槛随之下降，measure 被调用一次')
    ok(out.messages.length === 2, '阈值 4464：真的提醒了（旧门槛会整段吞掉）')
  }

  // — 8i. 普通路径不多调：门槛仍挡住大部分步数 —
  {
    const { pre, calls } = mountFresh()
    const coldOut = await pre(payloadOf(makeSession({ tokens: 400000 })), enterWith(['m1']))
    ok(calls.measure === 0 && coldOut.messages.length === 1,
      '普通路径：400000 < 门槛 436224 → 一次也不测压')
    const warmOut = await pre(payloadOf(makeSession({ tokens: 500000 })), enterWith(['m1']))
    ok(calls.measure === 1 && warmOut.messages.length === 1,
      '过了门槛才测压；未到预警线仍不注入')
  }

  // — 8j. 预算非正（阈值 null）：measure 调用次数必须为 0 —
  {
    const { pre, calls } = mountFresh()
    const full = await pre(payloadOf(makeSession({ tokens: 900000, maxTokens: W })), enterWith(['m1']))
    ok(calls.measure === 0 && full.messages.length === 1,
      'reserved 撑满窗口 → byBudget ≤ 0：measure 调用次数 0')

    const noBudget = mountFresh({ thresholdRatio: 0.8, headroomTokens: W })
    const nb = await noBudget.pre(payloadOf(makeSession({ tokens: 900000, maxTokens: 0 })), enterWith(['m1']))
    ok(noBudget.calls.measure === 0 && nb.messages.length === 1,
      'headroom 撑满窗口 → byBudget = 0：measure 调用次数 0')
  }

  // — 8k. threshold = 1：门槛不塌成 0，但极小阈值也不被吞 —
  {
    const { pre, calls } = mountFresh({ thresholdRatio: 0.8, headroomTokens: 65535 })
    const cold = await pre(payloadOf(makeSession({ tokens: 0, window: 65536, maxTokens: 0 })), enterWith(['m1']))
    ok(calls.measure === 0 && cold.messages.length === 1,
      'threshold=1：压力 0 时 measure 调用次数 0（门槛没有塌成 0）')
    const warmS = makeSession({ tokens: 1, window: 65536, maxTokens: 0 })
    const warm = await pre(payloadOf(warmS), enterWith(['m1']))
    ok(calls.measure === 1, 'threshold=1：压力 1 时恰好调一次 measure')
    ok(warm.messages.length === 2, 'threshold=1：极小阈值仍会提醒（尊重阈值，不永远沉默）')
  }

  // — 8l. N4：首轮/新会话 header 整缺 → 宿主不做压力压缩，本挂载静默跳过 —
  {
    const { pre, calls } = mountFresh()
    const s = makeSession({ tokens: 900000 })
    s.requestHeader = () => undefined
    const out = await pre(payloadOf(s), enterWith(['m1']))
    ok(out.messages.length === 1 && calls.measure === 0 && calls.warnings.length === 0,
      'header 整缺：不测压、不提醒、不告警（与宿主 compactIfNeeded 的行为一致）')
  }

  // — 8m. N5：普通路径（窗口来自投影）也把同一个 header 对象传给 measure —
  {
    const { pre, calls } = mountFresh()
    const s = makeSession({ tokens: 700000 })
    const out = await pre(payloadOf(s), enterWith(['m1']))
    ok(out.messages.length === 2 && calls.measureHeaders.length === 1 && calls.measureHeaders[0] === s.lastHeader,
      '普通路径：measure 收到的就是当步 header（对象同一性）')
  }
}

// ── 9. D2：模型切换步与 modelPolicies（口径与宿主 0.3.0-rc.1 一致）──────
console.log('== 9. D2：切换步按新路由取数 / modelPolicies 精确匹配 ==')
{
  // — 9a. modelPolicy 只覆盖它带了的字段，其余继承顶层；未命中/近似不误命中 —
  {
    const onlyHeadroom = mountFresh({
      thresholdRatio: 0.8,
      headroomTokens: 65536,
      modelPolicies: [{ provider: 'deepseek', model: 'deepseek-v4', headroomTokens: 4096 }],
    })
    const a = await onlyHeadroom.pre(payloadOf(makeSession({ tokens: 790000 })), enterWith(['m1']))
    const ta = a.messages[1]?.content?.[0]?.text ?? ''
    ok(ta.includes('75.2') && !ta.includes('69.3'),
      '策略只写 headroomTokens：触发线 = (W−reserved−4096) → 75.2%', ta.slice(0, 80))

    const onlyRatio = mountFresh({
      thresholdRatio: 0.8,
      headroomTokens: 65536,
      modelPolicies: [{ provider: 'deepseek', model: 'deepseek-v4', thresholdRatio: 0.6 }],
    })
    const b = await onlyRatio.pre(payloadOf(makeSession({ tokens: 700000 })), enterWith(['m1']))
    const tb = b.messages[1]?.content?.[0]?.text ?? ''
    ok(tb.includes('60%') && !tb.includes('69.3'),
      '策略只写 thresholdRatio：继承顶层 headroom，触发线 = W×0.6 → 60%', tb.slice(0, 80))

    for (const [label, policy] of [
      ['大小写不同', { provider: 'DeepSeek', model: 'deepseek-v4', thresholdRatio: 0.5 }],
      ['model 多空格', { provider: 'deepseek', model: ' deepseek-v4', thresholdRatio: 0.5 }],
    ]) {
      const m = mountFresh({
        thresholdRatio: 0.8,
        headroomTokens: 65536,
        modelPolicies: [policy],
      })
      const out = await m.pre(payloadOf(makeSession({ tokens: 700000 })), enterWith(['m1']))
      const text = out.messages[1]?.content?.[0]?.text ?? ''
      ok(text.includes('69.3') && !text.includes('50%'),
        `modelPolicy 严格 ===：${label}不命中，回落顶层 69.3%`, text.slice(0, 80))
    }

    const withSummaryCap = mountFresh({
      thresholdRatio: 0.8,
      headroomTokens: 65536,
      modelPolicies: [{ provider: 'deepseek', model: 'deepseek-v4', maxTokens: 1024 }],
    })
    const c = await withSummaryCap.pre(payloadOf(makeSession({ tokens: 130000, window: 204800, omitMaxTokens: true })),
      enterWith(['m1']))
    const tc = c.messages[1]?.content?.[0]?.text ?? ''
    ok(tc.includes('68%') && !tc.includes('67.5'),
      'modelPolicy.maxTokens 是摘要上限，绝不混进 reserved（reserved 仍按 header 缺失→0）', tc.slice(0, 80))
  }

  // — 9b. 纯函数 switchedHeader：与宿主同形（删旧推理档位、按 adapterDefaults 删 maxTokens）—
  {
    const prev = {
      config: { provider: 'a', model: 'x', maxTokens: 100, reasoningEffort: 'high' },
      adapterDefaults: { maxTokens: true },
      extra: 1,
    }
    const h1 = switchedHeader(prev, { provider: 'b', model: 'y' })
    ok(h1 !== undefined && h1.config.provider === 'b' && h1.config.model === 'y',
      'switchedHeader：provider/model 换成 selection 的')
    ok(h1 !== undefined && h1.config.reasoningEffort === undefined,
      'selection 没带 reasoningEffort → 旧的被删掉，不跨路由继承')
    ok(h1 !== undefined && h1.config.maxTokens === undefined && h1.adapterDefaults === undefined,
      '旧 header 的 adapterDefaults.maxTokens=true → 新 header 删掉 maxTokens 与 adapterDefaults')
    ok(prev.config.maxTokens === 100 && prev.config.reasoningEffort === 'high' && prev.adapterDefaults?.maxTokens === true,
      '不改原 header（纯函数、无副作用）')
    const h2 = switchedHeader({ config: { provider: 'a', model: 'x', maxTokens: 100, reasoningEffort: 'high' } },
      { provider: 'b', model: 'y', reasoningEffort: 'low' })
    ok(h2 !== undefined && h2.config.maxTokens === 100 && h2.config.reasoningEffort === 'low',
      'selection 带了 reasoningEffort / 旧 adapterDefaults 不为 true → 保留 maxTokens、用新档位')
    ok(switchedHeader(prev, { provider: 'a', model: 'x' }) === undefined, '同一路由 → 不是切换步')
    ok(switchedHeader(undefined, { provider: 'b', model: 'y' }) === undefined, '旧 header 缺失 → undefined')
    ok(switchedHeader({ config: { provider: '', model: 'x' } }, { provider: 'b', model: 'y' }) === undefined,
      '旧路由不完整 → undefined')
  }

  // — 9c. 纯函数 resolvePolicy：精确匹配、字段级回落 —
  {
    const cfg = {
      thresholdRatio: 0.8,
      headroomTokens: 65536,
      modelPolicies: [
        { provider: 'p1', model: 'm1', thresholdRatio: 0.5, headroomTokens: 4096, maxTokens: 1024 },
        { provider: 'p2', model: 'm2', headroomTokens: 2048 },
      ],
    }
    const p1 = resolvePolicy(cfg, { provider: 'p1', model: 'm1' })
    ok(p1.thresholdRatio === 0.5 && p1.headroomTokens === 4096, '命中策略取它自己的两个字段')
    const p2 = resolvePolicy(cfg, { provider: 'p2', model: 'm2' })
    ok(p2.thresholdRatio === 0.8 && p2.headroomTokens === 2048, '策略缺 thresholdRatio → 继承顶层')
    const miss = resolvePolicy(cfg, { provider: 'P1', model: 'm1' })
    ok(miss.thresholdRatio === 0.8 && miss.headroomTokens === 65536, '大小写不同不命中，回落顶层')
    ok(resolvePolicy(undefined, { provider: 'p1', model: 'm1' }).thresholdRatio === undefined, '配置缺失安全返回 undefined')
  }

  // — 9d. 切换步：新路由窗口/默认输出上限/reserved/measure 全走宿主同一口径 —
  {
    const cfg = {
      thresholdRatio: 0.8,
      headroomTokens: 65536,
      modelPolicies: [],
    }
    const { pre, calls } = mountFresh(cfg, {
      modelInfo: (provider, model) => ({
        provider,
        id: model,
        context: { contextWindow: 131072 },
        defaultMaxTokens: 16384,
      }),
    })
    const old = makeSession({
      provider: 'old-p', model: 'old-m', tokens: 60000, window: W, maxTokens: 256000,
      adapterDefaults: { maxTokens: true },
    })
    const selection = { provider: 'new-p', model: 'new-m' }
    const signal = { aborted: false }
    const out = await pre({ agent: { session: old }, signal, modelSelection: selection }, enterWith(['m1']))
    const text = out.messages[1]?.content?.[0]?.text ?? ''
    ok(out.messages.length === 2, '切换步会按新路由提醒（旧路由 1M 窗口下 60k 本来不触发）')
    ok(text.includes('37.5%') && text.includes('131k') && !text.includes('69.3'),
      '触发线/窗口用新路由：W=131072、默认输出 16384、headroom 65536 → 37.5%', text.slice(0, 100))
    ok(calls.modelInfo.length === 1 && calls.modelInfo[0].provider === 'new-p' && calls.modelInfo[0].model === 'new-m'
      && calls.modelInfo[0].signal === signal, 'resolveModelInfo 收到 selection 的新 provider/model 与当步 signal')
    const measured = calls.measureHeaders[0]
    ok(measured !== undefined && measured !== old.lastHeader
      && measured.config.provider === 'new-p' && measured.config.model === 'new-m',
      'measure 收到切换后的 header（不是仍挂着旧路由的 requestHeader()）')
    ok(measured !== undefined && measured.config.maxTokens === undefined && measured.adapterDefaults === undefined,
      '切换 header 按 adapterDefaults.maxTokens=true 删掉了旧 maxTokens 与 adapterDefaults')
    ok(old.lastHeader.config.provider === 'old-p' && old.lastHeader.config.maxTokens === 256000,
      '不改动会话记录的旧 header')
  }

  // — 9e. 切换步沿用旧 maxTokens（宿主不删时），不拿 defaultMaxTokens 冒充它 —
  {
    const { pre } = mountFresh({ thresholdRatio: 0.8, headroomTokens: 65536 }, {
      modelInfo: (provider, model) => ({
        provider, id: model, context: { contextWindow: 262144 }, defaultMaxTokens: 8000,
      }),
    })
    const old = makeSession({
      provider: 'old-p', model: 'old-m', tokens: 100000, window: W, maxTokens: 131072,
    })
    const out = await pre({ agent: { session: old }, signal: { aborted: false }, modelSelection: { provider: 'new-p', model: 'new-m' } },
      enterWith(['m1']))
    const text = out.messages[1]?.content?.[0]?.text ?? ''
    ok(out.messages.length === 2 && text.includes('25%') && !text.includes('80%'),
      '旧 header 没标 adapterDefaults.maxTokens=true → 新路由沿用 maxTokens 131072 → 触发线 25%（不是 80%）',
      text.slice(0, 100))
  }

  // — 9f. 切换步命中新路由的 modelPolicy：headroom/ratio 都按策略算 —
  {
    const { pre } = mountFresh({
      thresholdRatio: 0.8,
      headroomTokens: 65536,
      modelPolicies: [{ provider: 'new-p', model: 'new-m', thresholdRatio: 0.5 }],
    }, {
      modelInfo: (provider, model) => ({
        provider, id: model, context: { contextWindow: 262144 }, defaultMaxTokens: 16384,
      }),
    })
    const old = makeSession({
      provider: 'old-p', model: 'old-m', tokens: 190000, window: W, maxTokens: 256000,
      adapterDefaults: { maxTokens: true },
    })
    const out = await pre({ agent: { session: old }, signal: { aborted: false }, modelSelection: { provider: 'new-p', model: 'new-m' } },
      enterWith(['m1']))
    const text = out.messages[1]?.content?.[0]?.text ?? ''
    ok(out.messages.length === 2 && text.includes('50%') && !text.includes('68.8'),
      '切换步也走 resolvePolicy：新路由策略 ratio 0.5 → 50%（顶层会是 68.8%）', text.slice(0, 100))
  }

  // — 9g. 同一路由的 modelSelection 不算切换：不调 resolveModelInfo，照常走旧路径 —
  {
    const { pre, calls } = mountFresh({ thresholdRatio: 0.8, headroomTokens: 65536 }, {
      modelInfo: { provider: 'deepseek', id: 'deepseek-v4', context: { contextWindow: 131072 } },
    })
    const s = makeSession({ tokens: 700000 })
    const out = await pre({ agent: { session: s }, signal: { aborted: false }, modelSelection: { provider: 'deepseek', model: 'deepseek-v4' } },
      enterWith(['m1']))
    const text = out.messages[1]?.content?.[0]?.text ?? ''
    ok(out.messages.length === 2 && text.includes('69.3') && calls.modelInfo.length === 0,
      'selection 与当前路由相同：不走切换分支，仍用当前 header 的 69.3%')
  }

  // — 9h. 切换步取不到新路由信息：失败关闭（跳过 + logOnce，不拿旧容量凑数）—
  {
    const selection = { provider: 'new-p', model: 'new-m' }
    const mkOld = () => makeSession({
      provider: 'old-p', model: 'old-m', tokens: 300000, window: W, maxTokens: 256000,
      adapterDefaults: { maxTokens: true },
    })

    const noLlm = mountFresh({ thresholdRatio: 0.8, headroomTokens: 65536 }, { modelInfo: null })
    const o1 = await noLlm.pre({ agent: { session: mkOld() }, signal: { aborted: false }, modelSelection: selection }, enterWith(['m1']))
    ok(o1.messages.length === 1 && noLlm.calls.measure === 0 && noLlm.calls.warnings.length === 1
      && /resolveModelInfo/.test(noLlm.calls.warnings[0]),
    '取不到 llm 服务：跳过、不测压、warn 一次', noLlm.calls.warnings.join(' | '))

    const reject = mountFresh({ thresholdRatio: 0.8, headroomTokens: 65536 }, {
      modelInfo: () => new Error('adapter down'),
    })
    const o2 = await reject.pre({ agent: { session: mkOld() }, signal: { aborted: false }, modelSelection: selection }, enterWith(['m1']))
    ok(o2.messages.length === 1 && reject.calls.measure === 0 && reject.calls.warnings.length === 1
      && /adapter down/.test(reject.calls.warnings[0]),
    'resolveModelInfo 抛错：失败关闭、不注入、warn 带原因', reject.calls.warnings.join(' | '))

    const noWindow = mountFresh({ thresholdRatio: 0.8, headroomTokens: 65536 }, {
      modelInfo: (provider, model) => ({ provider, id: model, defaultMaxTokens: 8000 }),
    })
    const o3 = await noWindow.pre({ agent: { session: mkOld() }, signal: { aborted: false }, modelSelection: selection }, enterWith(['m1']))
    ok(o3.messages.length === 1 && noWindow.calls.measure === 0 && noWindow.calls.warnings.length === 1
      && /窗口容量/.test(noWindow.calls.warnings[0]),
    '新路由没有 context.contextWindow：不猜容量、跳过并 warn', noWindow.calls.warnings.join(' | '))
  }
}

// ── 10. 实装宿主取配置：compaction 服务在 preset 隔离组里，ctx.get('compaction') 拿不到 ──
console.log('== 10. compaction 配置来源：agentPresets 定义（0.3.0-rc.1 实装结构）==')
{
  const presetPlugins = [
    { id: 'persona', name: '@deepseek-ai/dsh-persona', config: { prefix: 'x' } },
    {
      id: 'compaction',
      name: 'cordis:group',
      group: true,
      isolate: { compaction: true, toolResultPruner: true },
      config: [
        {
          id: 'compaction-basic',
          name: '@deepseek-ai/dsh-compaction-basic',
          config: {
            thresholdRatio: 0.8,
            headroomTokens: 65536,
            maxTokens: 4096,
            modelPolicies: [
              { provider: 'deepseek-account', model: 'deepseek-v4-pro', headroomTokens: 767576 },
            ],
          },
        },
        { id: 'command-compact', name: '@deepseek-ai/dsh-command-compact' },
      ],
    },
    { id: 'tool-todo', name: '@deepseek-ai/dsh-tool-todo' },
  ]
  const cfg = findCompactionConfig(presetPlugins)
  ok(cfg !== undefined && cfg.headroomTokens === 65536
    && cfg.modelPolicies?.[0]?.provider === 'deepseek-account'
    && cfg.modelPolicies?.[0]?.headroomTokens === 767576,
  'findCompactionConfig：从 group 的 config 数组里找到 compaction-basic 的 config')
  ok(findCompactionConfig([{ id: 'compaction-basic', name: '@deepseek-ai/dsh-compaction-basic' }]) !== undefined,
    'findCompactionConfig：条目存在但没有 config → 返回空对象（走默认值，不当成没找到）')
  ok(findCompactionConfig([{ id: 'other', name: 'x' }]) === undefined, 'findCompactionConfig：没有该条目 → undefined')

  const presets = {
    presetForSession: (s) => s.presetId,
    definitions: new Map([
      ['standard', { config: { id: 'standard', plugins: presetPlugins } }],
    ]),
  }
  const made = mountFresh(undefined, { noCompaction: true, agentPresets: presets })
  const s = makeSession({ provider: 'deepseek-account', model: 'deepseek-v4-pro', tokens: 16000 })
  s.presetId = 'standard'
  const out = await made.pre(payloadOf(s), enterWith(['m1']))
  const text = out.messages[1]?.content?.[0]?.text ?? ''
  ok(made.calls.measure === 1 && out.messages.length === 2,
    '顶层 ctx.get(compaction) 为空：从会话所属 preset 的定义里读到配置，本步会提醒')
  ok(text.includes('2.4%') && !text.includes('69.3'),
    '策略 headroomTokens=767576 → 阈值 25000 / 1048576 = 2.4%（默认顶层会是 69.3%）', text.slice(0, 100))
  ok(made.calls.warnings.length === 0, '经 preset 定义取到配置时不告警', made.calls.warnings.join(' | '))

  // 找不到 preset 记录 / 服务形状不对 → 安全回落默认值，不抛、不造容量
  const missing = mountFresh(undefined, {
    noCompaction: true,
    agentPresets: { presetForSession: () => 'gone', definitions: new Map() },
  })
  const s2 = makeSession({ provider: 'deepseek-account', model: 'deepseek-v4-pro', tokens: 16000 })
  const out2 = await missing.pre(payloadOf(s2), enterWith(['m1']))
  ok(out2.messages.length === 1 && missing.calls.measure === 0,
    'preset 记录缺失：回落默认顶层阈值（69.3%），低压力下不提醒、不测压')

  // 同一份 preset 定义里新建一个未命中策略的模型 → 回落顶层
  const other = makeSession({ provider: 'deepseek-account', model: 'other-model', tokens: 16000 })
  other.presetId = 'standard'
  const out3 = await made.pre(payloadOf(other), enterWith(['m1']))
  ok(out3.messages.length === 1, '另一个模型未命中 modelPolicy：阈值按顶层 69.3%，低压力不提醒')
}
resetRuntimeExperimental()

console.log(`\n结果：${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
