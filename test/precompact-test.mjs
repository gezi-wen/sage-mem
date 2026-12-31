#!/usr/bin/env node
/**
 * 「压缩前记忆提醒」的断言（`lib/precompact/*` + `lib/assembly/precompact-mount.js`）。
 *
 * 组织原则同 `mmr-test.mjs`：重点不是「效果好不好」，而是**护栏**。这个功能的
 * 失败形态特别隐蔽 —— 它不报错，只是「该提醒的时候没提醒」或「提醒晚于压缩」，
 * 而这两种从界面上都看不出来。所以按五条护栏分块：
 *
 *   1. 触发线与宿主引擎**同一条公式**（数字对表，对齐 DSH 0.4.1-alpha.1：0.9 / 32768，不扣输出预留）；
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

// 对齐 DSH 0.4.1-alpha.1 的默认参数：窗口 1MiB、ratio 0.9、headroom 32768 → 943718（90.0%）。
const W = 1048576
// header 里的输出预留样例。0.4.1 起它不参与触发线；下面有「不同 maxTokens 线相同」的断言钉住。
const RESERVED = 256000
const MEM = '/tmp/sage-mem-test/memory'

// ── 1. 触发线：与宿主引擎同一条公式 ────────────────────────────────
console.log('== 1. 触发线（对表：DSH 0.4.1-alpha.1 默认 0.9 / 32768）==')
{
  const r = resolveThreshold({ contextWindow: W })
  ok(r !== null && r.thresholdTokens === 943718, '默认阈值 = floor(W×0.9) = 943718', String(r?.thresholdTokens))
  ok(r !== null && r.enginePct === 90, '换算成窗口百分比 = 90.0%', String(r?.enginePct))
  ok(DEFAULT_HEADROOM_TOKENS === 32768 && DEFAULT_THRESHOLD_RATIO === 0.9,
    '引擎默认值常量对齐 DSH 0.4.1-alpha.1：32768 / 0.9')

  const byRatio = resolveThreshold({ contextWindow: W, headroomTokens: 0 })
  ok(byRatio !== null && byRatio.thresholdTokens === Math.floor(W * DEFAULT_THRESHOLD_RATIO), 'headroom 为 0 时由 W×0.9 封顶', String(byRatio?.thresholdTokens))

  const hundredK = resolveThreshold({ contextWindow: 100000 })
  ok(hundredK !== null && hundredK.thresholdTokens === 67232, '100,000 窗口：headroom 主导 → 100000−32768 = 67232', String(hundredK?.thresholdTokens))
  ok(hundredK !== null && hundredK.enginePct === 67.2, '100,000 窗口 → 67.2%（不是 90%）', String(hundredK?.enginePct))

  const twoHundredK = resolveThreshold({ contextWindow: 200000 })
  ok(twoHundredK !== null && twoHundredK.thresholdTokens === 167232, '200,000 窗口 → 200000−32768 = 167232', String(twoHundredK?.thresholdTokens))
  ok(twoHundredK !== null && twoHundredK.enginePct === 83.6, '200,000 窗口 → 83.6%', String(twoHundredK?.enginePct))

  // 同一窗口、不同 maxTokens：输出预留不再进入公式（旧字段即使传进来也被忽略）。
  const a = resolveThreshold({ contextWindow: W, reservedTokens: 0 })
  const b = resolveThreshold({ contextWindow: W, reservedTokens: RESERVED })
  const c = resolveThreshold({ contextWindow: W, reservedTokens: W })
  ok(a !== null && b !== null && c !== null
    && a.thresholdTokens === 943718 && b.thresholdTokens === a.thresholdTokens && c.thresholdTokens === a.thresholdTokens,
    '同窗口不同 maxTokens → 触发线完全相同（输出预留不参与）',
    `${a?.thresholdTokens} / ${b?.thresholdTokens} / ${c?.thresholdTokens}`)
}

console.log('== 1b. 触发线的边界：拿不到就不猜 ==')
{
  ok(resolveThreshold({ contextWindow: undefined }) === null, '窗口未知 → null（不提醒）')
  ok(resolveThreshold({ contextWindow: 0 }) === null, '窗口 0 → null')
  ok(resolveThreshold({ contextWindow: NaN }) === null, '窗口 NaN → null')
  // 预算非正 = 引擎那个目标根本压不了（它会抛配置错），没有威胁就不打扰。
  ok(resolveThreshold({ contextWindow: 65536, headroomTokens: 65536 }) === null,
    '预算恰好为 0 → null（引擎那边会抛错而不是压缩）')
  ok(resolveThreshold({ contextWindow: 65536, headroomTokens: 70000 }) === null,
    'headroom 超过窗口 → null（不编一个负数预算）')
  const bad = resolveThreshold({ contextWindow: W, thresholdRatio: 3, headroomTokens: -1 })
  ok(bad !== null && bad.thresholdTokens === 943718, '非法 ratio / headroom 回落引擎默认值 0.9 / 32768', String(bad?.thresholdTokens))
  const zeroHeadroom = resolveThreshold({ contextWindow: W, thresholdRatio: 0.5, headroomTokens: 0 })
  ok(zeroHeadroom !== null && zeroHeadroom.thresholdTokens === Math.floor(W * 0.5),
    'headroom=0 是合法值（不是缺失），走 W×ratio', String(zeroHeadroom?.thresholdTokens))
  const overRatio = resolveThreshold({ contextWindow: W, thresholdRatio: 1.5, headroomTokens: 0 })
  ok(overRatio !== null && overRatio.thresholdTokens === Math.floor(W * 0.9),
    'ratio > 1 非法 → 回落 0.9', String(overRatio?.thresholdTokens))
}

// ── 2. 两条提醒线 ─────────────────────────────────────────────────
console.log('== 2. 两条提醒线：都在触发线之前，warn < urge ==')
{
  const lines = resolveLines({ contextWindow: W, thresholdTokens: 943718, leadPct: 8 })
  ok(lines !== null && lines.warnTokens < 943718, '预警线在触发线之前')
  ok(lines !== null && lines.urgeTokens < 943718, '催促线也在触发线之前')
  ok(lines !== null && lines.warnTokens < lines.urgeTokens, '预警线早于催促线（warn < urge）')
  ok(lines !== null && Math.round(lines.warnTokens) === 859832, '提前 8 个点 → warn = 859,832 tokens', String(lines?.warnTokens))
  ok(lines !== null && lines.warnPct === 82, '提前 8 个点 → 82.0%（触发线 90.0% 时）', String(lines?.warnPct))
  ok(lines !== null && Math.round(lines.urgeTokens) === 915756, '催促档 → urge = 915,756 tokens', String(lines?.urgeTokens))
  ok(lines !== null && lines.urgePct === 87.3, '催促档 → 87.3%', String(lines?.urgePct))

  const wide = resolveLines({ contextWindow: W, thresholdTokens: 943718, leadPct: 20 })
  ok(wide !== null && wide.warnPct === 70, '提前 20 个点 → 70.0%（上限值可用）', String(wide?.warnPct))

  ok(resolveLines({ contextWindow: W, thresholdTokens: 943718, leadPct: 0 }) === null, '提前量 0 → null（不编默认值）')
  ok(resolveLines({ contextWindow: W, thresholdTokens: 943718, leadPct: undefined }) === null, '提前量缺失 → null')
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
  ok(worthMeasuring({ totalTokens: W * 0.5, contextWindow: W, thresholdTokens: 943718 }) === true,
    '半个窗口、阈值 943718 → 值得测')
  ok(worthMeasuring({ totalTokens: 524287, contextWindow: W, thresholdTokens: 943718 }) === false,
    '差一点（524287 < 门槛 0.5W）→ 不测')
  ok(worthMeasuring({ totalTokens: 524288, contextWindow: W, thresholdTokens: 943718 }) === true,
    '正好 0.5W → 测（0.6×阈值被 0.5W 上限压住）')
  ok(worthMeasuring({ totalTokens: 100, contextWindow: undefined, thresholdTokens: 943718 }) === false,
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
  const warn = renderNudge({ tier: 'warn', memoryDir: MEM, totalTokens: 870000, windowTokens: W, enginePct: 90 })
  ok(warn.includes(MEM), '预警文案里有记忆目录路径')
  ok(warn.includes('90%'), '预警文案里有引擎触发点（人能对着数字核）')
  ok(warn.includes('忽略'), '预警文案给了「没有就忽略」的退路')
  ok(!warn.includes('{{'), '预警文案不含 {{（宿主会当模板变量解析）')

  const urge = renderNudge({ tier: 'urge', memoryDir: MEM, totalTokens: 920000, windowTokens: W, enginePct: 90 })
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
  ok(fmtTokens(943718) === '944k', '943718 → 944k')
  ok(fmtTokens(1048576) === '1M', '1048576 → 1M（一位小数取整）')
  ok(fmtTokens(500) === '500', '小数字原样')
  ok(pct(943718, W) === 90, '百分比一位小数：943718 / 1048576 → 90.0')
  ok(pct(1, 0) === 0, '窗口 0 不产生 NaN')
  ok(DEFAULT_HEADROOM_TOKENS === 32768 && DEFAULT_THRESHOLD_RATIO === 0.9, '引擎默认值常量与 DSH 0.4.1-alpha.1 一致')
}

// ── 6. 接线：mount 之后的行为 ────────────────────────────────────
console.log('== 6. 接线：开关 / 门槛 / 子代理 / 去重 / 复位 ==')

function mockCtx({ compactionConfig, modelInfo, noCompaction, agentPresets } = {}) {
  const handlers = new Map()
  // `warnings` / `measureHeaders` 是 D1 的取证点：logOnce 只响一次、measure 收到的 header
  // 必须是调用方当步取的那一个（不是重取的新对象）。
  const calls = { measure: 0, measureHeaders: [], warnings: [], modelInfo: [] }
  const config = compactionConfig ?? { thresholdRatio: 0.9, headroomTokens: 32768 }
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
  const hot = makeSession({ tokens: 870000 })
  const hotOut = await pre(payloadOf(hot), enterWith(['m1']))
  ok(hotOut.messages.length === 2, '跨过预警线：messages 多一条')
  const injected = hotOut.messages[1]
  ok(injected.role === 'user', '注入的是 user 消息')
  ok(injected.source?.kind === NUDGE_SOURCE_KIND, 'source.kind 是 sage-mem:precompact')
  ok(injected.source?.form === 'notice', 'source.form 是 notice（界面按通知渲染，不喧哗）')
  ok(typeof injected.id === 'string' && injected.id.length > 10, '消息带稳定 id')
  ok(injected.content[0].text.includes('90%'), '文案里带算出来的触发点（90%）')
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
  const rejected = await pre(payloadOf(makeSession({ tokens: 870000 })), rejecting)
  ok(rejected.kind === 'reject' && rejected.messages === undefined, '被 reject 的步骤不注入')

  // — 本步就压缩了：换成事后文案 —
  const flipping = makeSession({ tokens: 870000 })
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

// ── 7. 对齐 DSH 0.4.1-alpha.1：默认值、配置覆盖、输出预留不参与 ──────
console.log('== 7. 触发线边界：默认 0.9/32768、配置覆盖、输出预留不参与 ==')
{
  const base = resolveThreshold({ contextWindow: W })
  ok(base !== null && base.thresholdTokens === 943718 && base.enginePct === 90,
    '默认参数：1,048,576 → 943,718（90.0%）')
  ok(base !== null && base.thresholdTokens === Math.floor(Math.min(W * 0.9, W - 32768)),
    '公式 = min(floor(W×ratio), W−headroom)')

  // 同一窗口、不同 maxTokens：纯函数即使被塞入旧字段也忽略，线完全一致。
  for (const maxTokens of [0, 16384, RESERVED, W]) {
    const r = resolveThreshold({ contextWindow: W, reservedTokens: maxTokens })
    ok(r !== null && r.thresholdTokens === base.thresholdTokens,
      `同窗口 maxTokens=${maxTokens} → 触发线仍是 943718`)
  }

  // 配置覆盖生效（跟随引擎配置，不写死 90%）
  const overRatio = resolveThreshold({ contextWindow: W, thresholdRatio: 0.5, headroomTokens: 32768 })
  ok(overRatio !== null && overRatio.thresholdTokens === 524288 && overRatio.enginePct === 50,
    'thresholdRatio=0.5 覆盖生效 → 50.0%')
  const overHeadroom = resolveThreshold({ contextWindow: W, thresholdRatio: 0.9, headroomTokens: 200000 })
  ok(overHeadroom !== null && overHeadroom.thresholdTokens === 848576 && overHeadroom.enginePct === 80.9,
    'headroomTokens=200000 覆盖生效 → W−200000 = 848576（80.9%）')

  ok(resolveThreshold({ contextWindow: 65536, headroomTokens: 65536 }) === null,
    'headroom === 窗口 → 预算 0 → null')
  ok(resolveThreshold({ contextWindow: 65536, headroomTokens: 65537 }) === null,
    'headroom > 窗口 → null')

  const bad = resolveThreshold({ contextWindow: W, thresholdRatio: 2, headroomTokens: NaN })
  ok(bad !== null && bad.thresholdTokens === 943718, '非法 ratio / headroom 回落 0.9 / 32768')
}

// ── 8. 接线取数（D1）：maxTokens 不再影响触发线、W 回退、门槛阈值化 ──
console.log('== 8. 接线取数：maxTokens 不再影响触发线 / W 同源回退 / measure 收到同一 header ==')

function mountFresh(compactionConfig, opts = {}) {
  const made = mockCtx({ ...(compactionConfig ? { compactionConfig } : {}), ...opts })
  mountPreCompact(made.ctx, { memoryDir: MEM })
  return { ...made, pre: made.handlers.get('agent/pre-step').fn }
}

resetRuntimeExperimental()
applyRuntimeExperimental({ preCompact: 1, preCompactLead: 8 })
{
  // — 8a. header 的 maxTokens 完全不参与触发线：缺失 / 负数 / NaN / 不同值 → 线相同、零告警 —
  {
    const { pre, calls } = mountFresh()
    const texts = []
    const variants = [
      { label: '缺失', opts: { omitMaxTokens: true } },
      { label: '-1', opts: { maxTokens: -1 } },
      { label: 'NaN', opts: { maxTokens: NaN } },
      { label: '0', opts: { maxTokens: 0 } },
      { label: String(RESERVED), opts: { maxTokens: RESERVED } },
    ]
    for (const { label, opts } of variants) {
      const out = await pre(payloadOf(makeSession({ tokens: 900000, ...opts })), enterWith(['m1']))
      ok(out.messages.length === 2, `maxTokens=${label}：照常提醒`)
      const text = out.messages[1]?.content?.[0]?.text ?? ''
      texts.push(text)
      ok(text.includes('90%'), `maxTokens=${label}：触发线仍是 90%`, text.slice(0, 80))
    }
    ok(new Set(texts).size === 1, '不同 maxTokens 的提醒文案逐字相同（输出预留不再影响触发线）')
    ok(calls.warnings.length === 0, '不再为 maxTokens 告警（它不参与计算）', calls.warnings.join(' | '))
  }

  // — 8b. 默认配置：golden 一路通到文案 —
  {
    const { pre, calls } = mountFresh()
    const out = await pre(payloadOf(makeSession({ tokens: 900000 })), enterWith(['m1']))
    ok(out.messages.length === 2, '默认配置：900000 压力触发提醒')
    const text1 = out.messages[1]?.content?.[0]?.text ?? ''
    ok(text1.includes('90%'), '文案里的触发点是 90%（golden 没被改歪）', text1.slice(0, 60))
    ok(calls.warnings.length === 0, '默认配置：一条 warn 都没有（无噪音）', calls.warnings.join(' | '))
  }

  // — 8c. compaction.config 里的 maxTokens 不是 reserved（它是摘要输出上限）—
  {
    const { pre } = mountFresh({ thresholdRatio: 0.8, headroomTokens: 65536, maxTokens: 1024 })
    const out = await pre(payloadOf(makeSession({ tokens: 130000, window: 204800, omitMaxTokens: true })),
      enterWith(['m1']))
    ok(out.messages.length === 2, 'app 配置里另写的 maxTokens 不影响取数：仍会提醒')
    const text2 = out.messages[1]?.content?.[0]?.text ?? ''
    ok(text2.includes('68%') && !text2.includes('67.5'),
      '触发线 = min(0.8W, W−65536) = 68.0%；没把摘要输出上限 1024 当成输出预留', text2.slice(0, 60))
  }

  // — 8d. W 回退：contextPressure 缺窗口，用 requestContext 的同源容量 —
  {
    const { pre, calls } = mountFresh()
    const rc = { provider: 'deepseek', model: 'deepseek-v4', contextWindow: W }
    const s = makeSession({ tokens: 900000, window: null, requestContext: rc })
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
      tokens: 900000,
      window: null,
      requestContext: { provider: 'deepseek', model: '另一个模型', contextWindow: W },
    })
    const m1 = await pre(payloadOf(mismatchModel), enterWith(['m1']))
    ok(m1.messages.length === 1 && calls.measure === 0,
      'requestContext 的 model 与 header 不一致：不拿旧容量，跳过')

    const mismatchProvider = makeSession({
      tokens: 900000,
      window: null,
      requestContext: { provider: 'another-provider', model: 'deepseek-v4', contextWindow: W },
    })
    const m2 = await pre(payloadOf(mismatchProvider), enterWith(['m1']))
    ok(m2.messages.length === 1, 'provider 不一致：同样跳过')

    const noWindowField = makeSession({
      tokens: 900000,
      window: null,
      requestContext: { provider: 'deepseek', model: 'deepseek-v4' },
    })
    const m3 = await pre(payloadOf(noWindowField), enterWith(['m1']))
    ok(m3.messages.length === 1, '同源记录里没有 contextWindow：跳过（不猜容量）')

    const nothing = makeSession({ tokens: 900000, window: null })
    const m4 = await pre(payloadOf(nothing), enterWith(['m1']))
    ok(m4.messages.length === 1 && calls.measure === 0, '两个来源都缺：跳过，一次也不测压')
    ok(calls.warnings.length === 1, '取不到窗口只留一条日志（logOnce）', calls.warnings.join(' | '))
    ok(/窗口/.test(calls.warnings[0] ?? ''), '日志点明是窗口取不到', calls.warnings[0])
  }

  // — 8f. 投影还挂着旧路由的小窗口：信同源 requestContext（旧容量配新请求会算错线）—
  {
    const { pre } = mountFresh()
    const stale = makeSession({
      tokens: 900000,
      window: 131072,
      requestContext: { provider: 'deepseek', model: 'deepseek-v4', contextWindow: W },
    })
    const out = await pre(payloadOf(stale), enterWith(['m1']))
    const staleText = out.messages[1]?.content?.[0]?.text ?? ''
    ok(out.messages.length === 2 && staleText.includes('90%') && !staleText.includes('75%'),
      '投影窗口 131072 与同源 1048576 冲突时用同源的（否则会按旧容量把触发线算成 75%）', staleText.slice(0, 100))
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
    ok(text3.includes('50%') && !text3.includes('80%'),
      '触发线用策略的 thresholdRatio 0.5 → 50%（顶层 80% 不再生效）', text3.slice(0, 60))
  }

  // — 8h. 门槛阈值化：低阈值不再被 0.5W 整段吞掉 —
  {
    const { pre, calls } = mountFresh({ thresholdRatio: 0.8, headroomTokens: W - 4464 })
    const out = await pre(payloadOf(makeSession({ tokens: 5000 })), enterWith(['m1']))
    ok(calls.measure === 1, '阈值 4464（< 0.5W）：门槛随之下降，measure 被调用一次')
    ok(out.messages.length === 2, '阈值 4464：真的提醒了（旧门槛会整段吞掉）')
  }

  // — 8i. 普通路径不多调：门槛仍挡住大部分步数 —
  {
    const { pre, calls } = mountFresh()
    const coldOut = await pre(payloadOf(makeSession({ tokens: 400000 })), enterWith(['m1']))
    ok(calls.measure === 0 && coldOut.messages.length === 1,
      '普通路径：400000 < 门槛 524288 → 一次也不测压')
    const warmOut = await pre(payloadOf(makeSession({ tokens: 530000 })), enterWith(['m1']))
    ok(calls.measure === 1 && warmOut.messages.length === 1,
      '过了门槛才测压；未到预警线仍不注入')
  }

  // — 8j. 预算非正（阈值 null）：measure 调用次数必须为 0 —
  {
    const noBudget = mountFresh({ thresholdRatio: 0.8, headroomTokens: W })
    const nb = await noBudget.pre(payloadOf(makeSession({ tokens: 900000, maxTokens: 0 })), enterWith(['m1']))
    ok(noBudget.calls.measure === 0 && nb.messages.length === 1,
      'headroom 撑满窗口 → byBudget = 0：measure 调用次数 0')

    const over = mountFresh({ thresholdRatio: 0.8, headroomTokens: W + 1 })
    const overOut = await over.pre(payloadOf(makeSession({ tokens: 900000 })), enterWith(['m1']))
    ok(over.calls.measure === 0 && overOut.messages.length === 1,
      'headroom > 窗口 → byBudget < 0：measure 调用次数 0')

    const huge = mountFresh()
    const hugeOut = await huge.pre(payloadOf(makeSession({ tokens: 900000, maxTokens: W })), enterWith(['m1']))
    ok(hugeOut.messages.length === 2 && huge.calls.measure === 1,
      'maxTokens = 窗口本身也不再撑出负预算：照常提醒')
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
    const s = makeSession({ tokens: 900000 })
    const out = await pre(payloadOf(s), enterWith(['m1']))
    ok(out.messages.length === 2 && calls.measureHeaders.length === 1 && calls.measureHeaders[0] === s.lastHeader,
      '普通路径：measure 收到的就是当步 header（对象同一性）')
  }
}

// ── 9. D2：模型切换步与 modelPolicies（口径与宿主 0.4.1-alpha.1 一致）──────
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
    ok(ta.includes('80%') && !ta.includes('75.2'),
      '策略只写 headroomTokens：继承顶层 ratio 0.8，min(0.8W, W−4096) → 80.0%（输出预留不参与）', ta.slice(0, 80))

    const onlyRatio = mountFresh({
      thresholdRatio: 0.8,
      headroomTokens: 65536,
      modelPolicies: [{ provider: 'deepseek', model: 'deepseek-v4', thresholdRatio: 0.6 }],
    })
    const b = await onlyRatio.pre(payloadOf(makeSession({ tokens: 700000 })), enterWith(['m1']))
    const tb = b.messages[1]?.content?.[0]?.text ?? ''
    ok(tb.includes('60%') && !tb.includes('80%'),
      '策略只写 thresholdRatio：继承顶层 headroom，触发线 = W×0.6 → 60%（顶层 80%）', tb.slice(0, 80))

    for (const [label, policy] of [
      ['大小写不同', { provider: 'DeepSeek', model: 'deepseek-v4', thresholdRatio: 0.5 }],
      ['model 多空格', { provider: 'deepseek', model: ' deepseek-v4', thresholdRatio: 0.5 }],
    ]) {
      const m = mountFresh({
        thresholdRatio: 0.8,
        headroomTokens: 65536,
        modelPolicies: [policy],
      })
      const out = await m.pre(payloadOf(makeSession({ tokens: 800000 })), enterWith(['m1']))
      const text = out.messages[1]?.content?.[0]?.text ?? ''
      ok(text.includes('80%') && !text.includes('50%'),
        `modelPolicy 严格 ===：${label}不命中，回落顶层 80%`, text.slice(0, 80))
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
      'modelPolicy.maxTokens 是摘要上限，不参与触发线（min(0.8W, W−65536)=68.0%）', tc.slice(0, 80))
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

  // — 9d. 切换步：新路由窗口/measure 全走宿主同一口径（maxTokens 不参与）—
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
    ok(out.messages.length === 2, '切换步会按新路由提醒（旧路由 1M 窗口下 60k 不触发）')
    ok(text.includes('50%') && text.includes('131k') && !text.includes('90%'),
      '触发线/窗口用新路由：W=131072、headroom 65536 → min(0.8W, W−65536) = 50.0%', text.slice(0, 100))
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

  // — 9e. 切换步的 maxTokens / defaultMaxTokens 不再影响触发线 —
  {
    const mk = (defaultMaxTokens, oldMaxTokens) => {
      const { pre } = mountFresh({ thresholdRatio: 0.8, headroomTokens: 65536 }, {
        modelInfo: (provider, model) => ({
          provider, id: model, context: { contextWindow: 262144 }, defaultMaxTokens,
        }),
      })
      const old = makeSession({
        provider: 'old-p', model: 'old-m', tokens: 180000, window: W, maxTokens: oldMaxTokens,
      })
      return pre({ agent: { session: old }, signal: { aborted: false }, modelSelection: { provider: 'new-p', model: 'new-m' } },
        enterWith(['m1']))
    }
    const outA = await mk(8000, 131072)
    const outB = await mk(64000, 0)
    const textA = outA.messages[1]?.content?.[0]?.text ?? ''
    const textB = outB.messages[1]?.content?.[0]?.text ?? ''
    ok(outA.messages.length === 2 && outB.messages.length === 2, '切换步：180000 压力在新路由下触发预警')
    ok(textA.includes('75%') && !textA.includes('25%'),
      '新路由 W=262144、headroom 65536 → 75.0%（不再被旧 maxTokens 131072 拉到 25%）', textA.slice(0, 100))
    ok(textB.includes('75%') && textA === textB,
      'defaultMaxTokens 8000 vs 64000、旧 maxTokens 131072 vs 0 → 文案逐字相同（都不参与触发线）')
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
    ok(out.messages.length === 2 && text.includes('50%') && !text.includes('75%'),
      '切换步也走 resolvePolicy：新路由策略 ratio 0.5 → 50%（顶层会是 75%）', text.slice(0, 100))
  }

  // — 9g. 同一路由的 modelSelection 不算切换：不调 resolveModelInfo，照常走旧路径 —
  {
    const { pre, calls } = mountFresh({ thresholdRatio: 0.8, headroomTokens: 65536 }, {
      modelInfo: { provider: 'deepseek', id: 'deepseek-v4', context: { contextWindow: 131072 } },
    })
    const s = makeSession({ tokens: 800000 })
    const out = await pre({ agent: { session: s }, signal: { aborted: false }, modelSelection: { provider: 'deepseek', model: 'deepseek-v4' } },
      enterWith(['m1']))
    const text = out.messages[1]?.content?.[0]?.text ?? ''
    ok(out.messages.length === 2 && text.includes('80%') && calls.modelInfo.length === 0,
      'selection 与当前路由相同：不走切换分支，仍用当前 header 的 80%（顶层配置 0.8/65536）')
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
console.log('== 10. compaction 配置来源：agentPresets 定义（0.4.1-alpha.1 实装结构）==')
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
  const s = makeSession({ provider: 'deepseek-account', model: 'deepseek-v4-pro', tokens: 200000 })
  s.presetId = 'standard'
  const out = await made.pre(payloadOf(s), enterWith(['m1']))
  const text = out.messages[1]?.content?.[0]?.text ?? ''
  ok(made.calls.measure === 1 && out.messages.length === 2,
    '顶层 ctx.get(compaction) 为空：从会话所属 preset 的定义里读到配置，本步会提醒')
  ok(text.includes('26.8%') && !text.includes('90%'),
    '策略 headroomTokens=767576 → 阈值 min(0.8W, W−767576)=281000 / 1048576 = 26.8%（默认顶层会是 90.0%）', text.slice(0, 100))
  ok(made.calls.warnings.length === 0, '经 preset 定义取到配置时不告警', made.calls.warnings.join(' | '))

  // 找不到 preset 记录 / 服务形状不对 → 安全回落默认值，不抛、不造容量
  const missing = mountFresh(undefined, {
    noCompaction: true,
    agentPresets: { presetForSession: () => 'gone', definitions: new Map() },
  })
  const s2 = makeSession({ provider: 'deepseek-account', model: 'deepseek-v4-pro', tokens: 16000 })
  const out2 = await missing.pre(payloadOf(s2), enterWith(['m1']))
  ok(out2.messages.length === 1 && missing.calls.measure === 0,
    'preset 记录缺失：回落默认顶层阈值（90.0%），低压力下不提醒、不测压')

  // 同一份 preset 定义里新建一个未命中策略的模型 → 回落顶层
  const other = makeSession({ provider: 'deepseek-account', model: 'other-model', tokens: 16000 })
  other.presetId = 'standard'
  const out3 = await made.pre(payloadOf(other), enterWith(['m1']))
  ok(out3.messages.length === 1, '另一个模型未命中 modelPolicy：阈值按顶层 80.0%，低压力不提醒')
}
resetRuntimeExperimental()

console.log(`\n结果：${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
