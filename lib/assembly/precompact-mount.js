/**
 * 「压缩前记忆提醒」的挂载（2.17.0）。
 *
 * ## 接缝图（谁 import 谁，单向）
 *
 *     memory/experimental.js   开关边界与生效值（唯一定义处）
 *     memory/util.js           warnLog
 *            ↑
 *     precompact/policy.js     纯判据：触发线 / 两档线 / 该发哪档（零 IO、零 import）
 *     precompact/text.js       纯文案（import policy 的 fmtTokens / pct）
 *     precompact/state.js      会话账（WeakMap，无 IO）
 *            ↑
 *     assembly/precompact-mount.js   ← 本文件：只接线，不写业务判据
 *            ↑
 *     assembly/index.js        barrel
 *     index.js                 构造函数里一行调用
 *
 * 判据只有 `policy.js` 一份、文案只有 `text.js` 一份、账只有 `state.js` 一份；
 * 本文件除了「取数 → 问判据 → 交文案 → 造消息」之外不做别的。
 *
 * ## 为什么 `{ prepend: true }`
 *
 * 压缩就发生在 `agent/pre-step` 的同一条 waterfall 里（`dsh-compaction-basic`
 * 的监听器）。`prepend` 把我们排到**它前面**，于是 `next()` 之前拿到的是
 * **压缩前**的真实压力。排在后面就只能看到压缩后的低压力 —— 那时提醒已经没有
 * 意义（要写的细节刚被砍掉）。这是整套设计成立的前提，不是性能优化。
 *
 * ## 为什么要两个监听器
 *
 * 一个测压提醒（pre-step），一个复位（session 事件里的 `compaction/start`）。
 * 少了后者，一条长会话只会在头一次逼近触发线时提醒，之后再也不会 —— 因为账
 * 一直挂着。压缩把压力砍回去了，账也该跟着清。
 *
 * ## 失败纪律
 *
 * 这是锦上添花的功能：任何异常都必须**回到 `next()` 的原有结果**上，绝不因为
 * 提醒出问题而让某一步走不动。每类异常只 warn 一次（`logOnce`），免得一条会话
 * 刷出几百行。
 *
 * ## 取数纪律（D1 + D2）
 *
 * provider / model / maxTokens **全部从当步同一个 `requestHeader()`** 取，不分别
 * 重取：路由刚切换时，分两次取会把 A 的 provider 和 B 的 maxTokens 拼在一起。
 * 窗口容量先看 `contextPressure()` 的投影；但投影**没有 provider/model 字段**，无法自证
 * 路由；一旦 `session.requestContext()` 证明自己与当前 header 同路由并给出容量，就以它为准
 * （见 `resolveWindowCapacity`；投影可能还挂着旧路由的容量）。输出预留**只有** `header.config.maxTokens` 一个
 * 来源 —— `modelPolicies[].maxTokens` 是摘要生成上限，`compaction.config` 里的同名
 * 字段也不是请求自身的输出预留，撞车了宁可不用。
 *
 * ## D2：模型切换步走宿主自己的入口（不是 agent/request）
 *
 * 实装 DSH 0.3.0-rc.1 的 `dsh-compaction-basic` 没有 `agent/request` 压缩监听（那事件已
 * @deprecated 且 payload 不带目标路由）；它的模型切换压缩在 `agent/pre-step` 里：
 *   switchedHeader(session.requestHeader(), payload.modelSelection) → compactPressure(agent, switched, signal, true)
 * 于是本挂载也读 `payload.modelSelection`：
 *   - 用 `switchedHeader()` 的同口径拼出本步「将要请求的 header」；
 *   - 新路由的窗口与（适配器物化的）默认输出上限来自 `ctx.llm.resolveModelInfo(provider, model, signal)`
 *     —— 与引擎 `compactPressure` 调用的同一个服务方法；
 *   - `measure(session, switchedHeader)` 也显式传这份 header；
 *   - `modelPolicies` 按 `resolvePolicy()` 的严格精确匹配合并（口径取自主机源码）。
 * 普通步不改：窗口仍由 `resolveWindowCapacity` 从投影/同源 requestContext 取，reserved 仍只认
 * `header.config.maxTokens`（缺失按 0，方向偏晚）。首轮 header 整缺时宿主本来也不做压力压缩，
 * 本挂载直接静默跳过、不测压、不告警。
 */
import { randomUUID } from 'node:crypto'
import { EXPERIMENTAL_SPECS, liveExperimental } from '../memory/experimental.js'
import { warnLog } from '../memory/util.js'
import {
  decideTier,
  findCompactionConfig,
  resolveLines,
  resolvePolicy,
  resolveThreshold,
  switchedHeader,
  worthMeasuring,
} from '../precompact/policy.js'
import { armTier, isArmed, resetSession, stateOf } from '../precompact/state.js'
import {
  NUDGE_SOURCE_KIND,
  NUDGE_SUMMARY,
  renderAfterCompaction,
  renderNudge,
} from '../precompact/text.js'

/** 本插件注入的消息来源标识（会话里认它用）。 */
const SOURCE = Object.freeze({ kind: NUDGE_SOURCE_KIND, form: 'notice', summary: NUDGE_SUMMARY })

const isPosTokens = (n) => typeof n === 'number' && Number.isFinite(n) && n > 0

/**
 * 解析「当前这条路由」的窗口容量 —— 两个现成来源，**不自建缓存**。
 *
 * 1. `tokenMeter.contextPressure()` 的 `contextWindow` 最便宜，但它是一份**按字段
 *    last-wins** 的投影：刚切换模型时，容量与压力可能分属两条路由。
 * 2. `session.requestContext()` 把 provider / model / contextWindow 当成同一条
 *    `request/context` 记录归并，且适配器不公布容量时会以「缺失」记录 —— 于是新记录
 *    可以清除旧路由的容量（`session.zh.md:210-226`）。所以它的容量**只有**在
 *    provider/model 与当步 header 完全一致时才算当前路由的。
 *
 * 规则：投影有值先用投影；一旦同源记录给出了当前路由的容量，就以同源为准 —— 投影
 * 还挂着旧路由的容量时，拿「旧容量配新请求」算出来的线比不提醒更坏。两个来源都不
 * 可用 → null，由调用方跳过并留痕。
 *
 * 为什么不缓存：缓存会在模型切换后把旧容量带到新路由上，正是这套回退要避免的错配。
 */
function resolveWindowCapacity({ session, pressure, provider, model }) {
  const fromPressure = pressure?.contextWindow
  if (typeof session.requestContext === 'function') {
    const rc = session.requestContext()
    if (
      rc
      && typeof provider === 'string' && typeof model === 'string'
      && rc.provider === provider && rc.model === model
      && isPosTokens(rc.contextWindow)
    ) {
      return rc.contextWindow
    }
  }
  return isPosTokens(fromPressure) ? fromPressure : null
}

/**
 * 挂载压缩前提醒。
 *
 * @param {object} ctx — 宿主上下文
 * @param {{memoryDir: string}} opts — 记忆目录（文案里要写给人/模型看的那条路径）
 * @returns {{installed: boolean}} `installed:false` 表示宿主缺事件面，功能整体不生效
 */
export function mountPreCompact(ctx, { memoryDir }) {
  const seen = new Set()
  const logOnce = (key, msg) => {
    if (seen.has(key)) return
    seen.add(key)
    warnLog(ctx, msg)
  }

  /** 开关与提前量：每步现读，改完立刻生效（见 `experimental.js` 的运行期覆盖）。 */
  const readEnabled = () => Number(liveExperimental('preCompact')) > 0
  const readLeadPct = () => {
    const spec = EXPERIMENTAL_SPECS.preCompactLead
    const v = Math.round(Number(liveExperimental('preCompactLead')))
    // 边界只在 `EXPERIMENTAL_SPECS` 定义一处；这里只判「在不在里面」，不另编默认值。
    return Number.isFinite(v) && v >= spec.lo && v <= spec.hi ? v : spec.dflt
  }

  /**
   * 压缩**之前**的一次取样。返回 null 表示「本步不关心」。
   *
   * 顺序是按代价排的：开关 → 会话类型 → 服务 → 取数 → 触发线 → 便宜门槛 →
   * measure → 精确线。`measure()` 是 O(surface) 的，只在压力过了**跟着阈值走**的
   * 便宜门槛之后才跑。
   */
  async function sampleBefore(agent, modelSelection, signal) {
    const session = agent?.session
    if (!session) return null
    if (!readEnabled()) return null
    // 子代理不提醒：它的写入会污染主记忆，而且它通常活不过这一轮。
    if (session.header?.origin === 'subagent') return null
    const get = typeof ctx.get === 'function' ? (name) => ctx.get(name) : () => undefined
    const meter = get('tokenMeter')
    if (!meter || typeof meter.measure !== 'function' || typeof meter.contextPressure !== 'function') return null

    // —— 取数：先判断这是不是模型切换步（宿主在 pre-step 的 modelSelection 分支做切换压缩）——
    // 首轮/新会话还没有记录的 header：宿主 compactIfNeeded 直接返回 null，不做压力压缩，
    // 这里也什么都不测、不告警。
    const previousHeader = session.requestHeader?.()
    if (!previousHeader) return null
    const switched = switchedHeader(previousHeader, modelSelection)
    const header = switched ?? previousHeader
    const headerConfig = header?.config
    const provider = headerConfig?.provider
    const model = headerConfig?.model

    let contextWindow = null
    let reservedRaw
    if (switched !== undefined) {
      // 切换步：引擎按新路由的模型信息算窗口与预留，不看此刻仍挂着旧路由的投影/记录。
      const llm = get('llm')
      if (!llm || typeof llm.resolveModelInfo !== 'function') {
        logOnce('switch-llm', `压缩前提醒：模型切换到 ${provider}/${model}，但取不到 llm.resolveModelInfo，本步跳过。`)
        return null
      }
      let info
      try {
        info = await llm.resolveModelInfo(provider, model, signal)
      } catch (err) {
        if (signal?.aborted) return null
        logOnce('switch-info', `压缩前提醒：解析新路由 ${provider}/${model} 的模型信息失败，本步跳过（${err?.message ?? err}）。`)
        return null
      }
      if (signal?.aborted) return null
      const w = info?.context?.contextWindow
      if (!isPosTokens(w)) {
        logOnce('switch-window', `压缩前提醒：新路由 ${provider ?? '?'}/${model ?? '?'} 没有可用的窗口容量，本步跳过。`)
        return null
      }
      contextWindow = w
      // 与引擎 `reservedCompletionTokens(header, info.defaultMaxTokens)` 同口径：
      // 有效 header 自己带 maxTokens 就用它，否则用目标适配器物化的默认输出上限。
      reservedRaw = headerConfig?.maxTokens ?? info?.defaultMaxTokens
    } else {
      // 普通步：输出预留的**唯一来源**是 `header.config.maxTokens`。拿 `modelPolicies[].maxTokens`
      // 或 `compaction.config.maxTokens` 当 reserved 会把触发线整体算歪（那是摘要生成上限，
      // 不是这个请求的输出预留）。
      reservedRaw = headerConfig?.maxTokens
    }
    const reservedOk = typeof reservedRaw === 'number' && Number.isFinite(reservedRaw) && reservedRaw >= 0
    const reservedTokens = reservedOk ? reservedRaw : 0
    if (!reservedOk) {
      // 0 兜底不是「准确」，是「比静默好」。边界要说清：真实预留很大时 reserved 记成 0
      // 会把触发线算高、提醒可能偏晚于压缩（`W > 5×headroom` 的大窗口无感区里完全无害）。
      // 旧实现是在这里整段 `return null` —— 那等于「提醒永久消失」，比偏晚更坏。
      logOnce('reserved', `压缩前提醒：当前请求 header 取不到合法的 maxTokens（${String(reservedRaw)}），输出预留按 0 计算；真实预留很大时触发线会被算高，提醒可能偏晚于压缩。`)
    }

    // `contextPressure` 是投影直读（便宜），`measure` 要重算整个 surface（O(surface)）。
    // 所以先用前者的 `pressureTokens` 过便宜门槛 —— 顺序反了的话门槛就白设了
    // （那正是这条测试第一次跑出来的失败：measure 被调了一次）。
    // 注意：`pressureTokens` 是上一次落定请求的 prompt 侧读数，与路由无关（宿主文档）；
    // 切换步也用它过门槛，但窗口与触发线一律用新路由的（上面 contextWindow 已取好），
    // 判定用下面的 `measure()` 精确值。
    const pressure = meter.contextPressure(session) ?? {}
    if (contextWindow === null) contextWindow = resolveWindowCapacity({ session, pressure, provider, model })
    if (contextWindow === null) {
      // 新路由容量未知就不猜：拿旧容量硬填 = 「旧容量配新请求」，算出来的线谁都不是。
      logOnce('window', `压缩前提醒：取不到当前路由（${provider ?? '?'}/${model ?? '?'}）的窗口容量，本步跳过。`)
      return null
    }

    // compaction-basic 在 0.3.0-rc.1 住在 agent preset 的隔离组里，sage-mem 的 ctx.get('compaction')
    // 实测返回 undefined（旧实现因此只读到默认值，用户配的 thresholdRatio / headroomTokens /
    // modelPolicies 全被无视）。按「同 agent ctx → 旧宿主顶层服务 → agentPresets 定义」取：
    // 最后一条是 rc.1 上实际可达的那条；前两条保留给旧宿主/单测接缝。
    let compactConfig = {}
    try {
      const direct = (typeof agent?.ctx?.get === 'function' ? agent.ctx.get('compaction') : undefined)
        ?? get('compaction')
      if (direct?.config) compactConfig = direct.config
    } catch { /* 服务隔离/未提供：继续找下一条 */ }
    if (Object.keys(compactConfig).length === 0) {
      try {
        const presets = get('agentPresets')
        const presetId = typeof presets?.presetForSession === 'function' ? presets.presetForSession(session) : undefined
        const record = presetId && presets?.definitions && typeof presets.definitions.get === 'function'
          ? presets.definitions.get(presetId)
          : undefined
        const fromPreset = record ? findCompactionConfig(record?.config?.plugins) : undefined
        if (fromPreset !== undefined) compactConfig = fromPreset
      } catch { /* 老宿主没有 agentPresets：按默认值算 */ }
    }
    // `modelPolicies` 的严格精确匹配口径已从实装 0.3.0-rc.1 源码与探针核实；只合并
    // thresholdRatio / headroomTokens（见 policy.js 的 resolvePolicy）。
    const policy = resolvePolicy(compactConfig, { provider, model })
    const threshold = resolveThreshold({
      contextWindow,
      thresholdRatio: policy.thresholdRatio,
      headroomTokens: policy.headroomTokens,
      reservedTokens,
    })
    if (threshold === null) return null
    // 门槛排在 measure 之前，且跟着阈值走：阈值低于半个窗口时门槛必须一起降下来，
    // 否则「提醒线在门槛之上」，该提醒的那段永远走不到 measure。
    if (!worthMeasuring({ totalTokens: pressure.pressureTokens, contextWindow, thresholdTokens: threshold.thresholdTokens })) {
      return null
    }
    // 过了门槛才精确测一次。`pressureTokens` 只算 prompt 侧，可能低估 —— 所以用它
    // 只是省开销，真正的判定一律用这里的 `totalTokens`（与引擎同一个函数）。
    // 显式传当步 header：不传的话 measure 会按已记录的那份 envelope 计价，路由刚换时
    // 那是**另一条路由**的 header。
    const totalTokens = meter.measure(session, header)?.totalTokens
    const lines = resolveLines({
      contextWindow,
      thresholdTokens: threshold.thresholdTokens,
      leadPct: readLeadPct(),
    })
    if (lines === null) return null
    return {
      session,
      totalTokens,
      contextWindow,
      enginePct: threshold.enginePct,
      lines,
      // surface 代次：`next()` 之后拿它对比，就知道这一步有没有真的压缩过。
      generation: session.surface?.replaceGeneration,
    }
  }

  /** 造一条 notice 级的用户消息（与 `dsh-time-context` / `dsh-repeat-tool-reminder` 同形）。 */
  function notice(text) {
    return {
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text }],
      source: { ...SOURCE },
    }
  }

  /** 该发哪条文案（不注入就返回 null）。 */
  function textFor(before, compacted) {
    const { session } = before
    if (compacted) {
      // 本步就压了：细节已经没了，换成「要补记就现在，记不清就别编」。
      if (isArmed(session, 'after')) return null
      armTier(session, 'after')
      return renderAfterCompaction({ memoryDir })
    }
    const tier = decideTier({ totalTokens: before.totalTokens, lines: before.lines, armed: stateOf(session).armed })
    if (tier === null) return null
    armTier(session, tier)
    return renderNudge({
      tier,
      memoryDir,
      totalTokens: before.totalTokens,
      windowTokens: before.contextWindow,
      enginePct: before.enginePct,
    })
  }

  const onPreStep = async (payload, next) => {
    let before = null
    try {
      before = await sampleBefore(payload?.agent, payload?.modelSelection, payload?.signal)
    } catch (err) {
      logOnce('sample', `压缩前提醒：取样失败，本步跳过（${err?.message ?? err}）`)
      before = null
    }
    // 不关心就走人：不 await、不再算任何东西。
    if (before === null) return next()

    const decision = await next()
    try {
      if (decision?.kind === 'reject') return decision
      if (payload?.signal?.aborted) return decision
      // 异步边界之后 fiber 可能已经被销毁（`dsh-time-context` 同款守卫）。
      if (typeof ctx.fiber?.assertActive === 'function') ctx.fiber.assertActive()
      const compacted = before.session.surface?.replaceGeneration !== before.generation
      const text = textFor(before, compacted)
      if (text === null) return decision
      const messages = Array.isArray(decision?.messages) ? decision.messages : []
      return { ...decision, messages: [...messages, notice(text)] }
    } catch (err) {
      logOnce('emit', `压缩前提醒：注入失败，本步照常继续（${err?.message ?? err}）`)
      return decision
    }
  }

  const onSessionEvent = (session, event) => {
    try {
      if (event?.type !== 'compaction/start') return
      // 压缩把压力砍回去了：账也清掉，下一次逼近是新的危险。
      resetSession(session)
    } catch { /* 清账失败不该有任何存在感 */ }
  }

  let installed = false
  try {
    ctx.on('agent/pre-step', onPreStep, { prepend: true })
    ctx.on('session/event', onSessionEvent)
    installed = true
  } catch (err) {
    // 老宿主没有这两条事件面：功能整体不生效，但记忆注入照常。
    warnLog(ctx, `压缩前提醒挂载失败（记忆注入不受影响）：${err?.message ?? err}`)
  }
  return { installed }
}

/** 测试用：暴露消息来源标识，免得测试里另写一份字面量。 */
export const __testables = { SOURCE }
