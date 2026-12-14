/**
 * 「压缩前提醒」的判据 —— **纯函数，零 I/O，零 import**。
 *
 * ## 为什么要把引擎的公式抄一份
 *
 * 宿主的自动压缩没有对外事件（压缩发生在 `agent/pre-step` 的 waterfall 里，
 * 由 `dsh-compaction-basic` 就地判定）。想在压缩**之前**提醒，就只能自己算
 * 「引擎会在哪一点动手」。
 *
 * 抄的不是它的实现，是它公开的判据（`dsh-compaction-basic/lib/index.js:124-132`）：
 *
 *     threshold = min( floor(W × thresholdRatio), W − reserved − headroom )
 *
 * 三个输入全部可读：`W` 来自 `ctx.tokenMeter.contextPressure()`，
 * `thresholdRatio` / `headroom` 来自 `ctx.compaction.config`（本机没配过，走默认
 * 0.8 / 65536），`reserved` 来自 `session.requestHeader().config.maxTokens`。
 *
 * **对过表的一次**：窗口 1048576、输出预留 256000、headroom 65536
 * → 727040 tokens → 69.34%，与 dsh-context 面板显示的 69.3% 一致。
 * 也就是说：用户看到面板说「69.3% 触发」，提醒就会在 61.3%（提前 8 个点）出现
 * —— 两端同一个数，不是各算一套。
 *
 * ## 为什么 `pressureBudget <= 0` 时返回 null（不提醒）
 *
 * 那个分支里引擎**会抛错而不是压缩**（`TargetPressureConfigError`，见引擎
 * `:129-131`）。没有压缩威胁却去打扰模型，是把提醒当噪声发。宁可沉默。
 *
 * ## 为什么两档而不是一档
 *
 * 一档要么太早（写完了后面还有很长，白打扰一次）、要么太晚（只剩一两步，
 * 模型来不及写）。两档给模型一次「可以写」和一次「只写要紧的」，也让人
 * 在会话里看得出趋势。
 *
 * ## 提前量为什么不在这里定边界
 *
 * `{dflt, lo, hi}` 的唯一定义处是 `memory/experimental.js` 的 `EXPERIMENTAL_SPECS`
 * （它同时供解析、面板校验、环境变量兜底三处使用）。这里再存一份 `3/20/8`
 * 就是第二份真相 —— 改一处漏一处。所以本模块对外部传入的 `leadPct` 只做
 * **合法性判定**（非法就返回 null 让调用方跳过），不自己编一个默认值。
 */

/** 引擎的压缩预留默认值（token）。源：`dsh-compaction-basic` 的 `headroomTokens ?? 65536`。 */
export const DEFAULT_HEADROOM_TOKENS = 65536

/** 引擎的触发比例默认值。源：同文件 `thresholdRatio ?? 0.8`。 */
export const DEFAULT_THRESHOLD_RATIO = 0.8

/**
 * 便宜门槛的上限：窗口用量不到这个比例时，pre-step 连 `measure()` 都不调。
 *
 * 为什么要跟触发线挂钩（见 `worthMeasuring`）：固定 0.5 只对「触发线 ≥ 0.5W」
 * 的配置成立。一旦有人给某条路由配了小 headroom / 低 `thresholdRatio`，触发线会
 * 落到半个窗口以下，固定门槛就成了「提醒线在门槛之上」—— 该提醒的那段永远走不到
 * `measure()`，提醒静默丢失。所以 0.5 只是**上限**，真正的门槛取
 * `min(0.5W, max(0.6×阈值, 成本下限))`。
 */
export const NEAR_WINDOW_RATIO = 0.5

/**
 * 门槛的成本下限（token）：阈值极低时不让门槛塌成 0。
 *
 * 门槛 = `max(0.6×阈值, 下限)` 再夹到不超过阈值本身。没有这个下限，`threshold=1`
 * 这种配置会让门槛变成 0.6 —— 每一步都重算一遍 O(surface) 的 `measure()`。
 * 下限同时**不会把门槛抬到阈值之上**（取 `min(下限, 阈值)`），所以它只省开销，
 * 不会把该提醒的那段挡住。
 */
export const MIN_MEASURE_GATE = 1024

const isPos = (n) => typeof n === 'number' && Number.isFinite(n) && n > 0
const isNonNeg = (n) => typeof n === 'number' && Number.isFinite(n) && n >= 0

/**
 * 从 compaction 配置里取「这一条路由」生效的 thresholdRatio / headroomTokens。
 *
 * 与宿主 `dsh-compaction-basic` 的 `resolveTargetPolicy()` 同一口径（0.3.0-rc.1 源码核实）：
 *   - `modelPolicies.find(policy => policy.provider === target.provider && policy.model === target.model)`
 *   - 严格 `===`、大小写敏感、不 trim、不做 model id 规范化；
 *   - 命中后只覆盖 override 里有值的字段，其余继承顶层默认。
 *
 * 这里**只**合并压力判据用到的两个字段。`modelPolicies[].maxTokens` 是摘要生成的输出上限，
 * 不是请求自身的输出预留，绝不能混进 `reservedTokens`。
 *
 * @param {object} compactConfig — `ctx.get('compaction').config`（宿主已解析过的配置）
 * @param {{provider?: string, model?: string}} target
 * @returns {{thresholdRatio: number|undefined, headroomTokens: number|undefined}}
 */
export function resolvePolicy(compactConfig, target) {
  const policies = Array.isArray(compactConfig?.modelPolicies) ? compactConfig.modelPolicies : []
  const override = policies.find((policy) => policy
    && policy.provider === target?.provider
    && policy.model === target?.model)
  return {
    thresholdRatio: override?.thresholdRatio ?? compactConfig?.thresholdRatio,
    headroomTokens: override?.headroomTokens ?? compactConfig?.headroomTokens,
  }
}

/** 宿主 `completeRoute` 的同口径：provider / model 都得是非空字符串才算一条完整路由。 */
function completeRoute(route) {
  if (typeof route?.provider !== 'string' || route.provider.length === 0) return undefined
  if (typeof route?.model !== 'string' || route.model.length === 0) return undefined
  return { provider: route.provider, model: route.model }
}

/**
 * 复刻宿主 `switchedHeader(previous, selection)`（`dsh-compaction-basic` 0.3.0-rc.1）。
 *
 * 模型切换步里，`session.requestHeader()` 仍是**旧路由**；引擎会先用这个纯函数拼出
 * 「本步将要请求的 header」，再按它调用 `compactPressure(agent, switched, signal, true)`。
 * 我们要和引擎停在同一条触发线上，就只能用它同一份拼法：
 *   - 旧 header 缺失或不完整 → undefined（宿主走 `compactIfNeeded`，那里 header 为空直接
 *     返回 null，不压缩）；
 *   - provider/model 与旧路由相同 → undefined（不是切换步）；
 *   - 否则 `{...previous.config, ...selection}`：
 *       · selection 没带 reasoningEffort → 删掉旧的（不跨路由继承推理档位）；
 *       · 旧 header 的 `adapterDefaults.maxTokens === true` → 删掉旧的 maxTokens（由目标
 *         适配器按 `defaultMaxTokens` 重新物化）；
 *       · 删掉 `adapterDefaults`。
 *
 * @param {object|undefined} previous — `session.requestHeader()`
 * @param {{provider: string, model: string, reasoningEffort?: any}|undefined} selection — `payload.modelSelection`
 * @returns {object|undefined} 本步将要使用的新 header；undefined 表示「不是切换步」
 */
export function switchedHeader(previous, selection) {
  if (previous === undefined || completeRoute(previous.config) === undefined) return undefined
  if (!selection || typeof selection !== 'object') return undefined
  if (previous.config.provider === selection.provider && previous.config.model === selection.model) return undefined
  const config = {
    ...previous.config,
    ...selection,
  }
  if (selection.reasoningEffort === undefined) delete config.reasoningEffort
  if (previous.adapterDefaults?.maxTokens === true) delete config.maxTokens
  const header = {
    ...previous,
    config,
  }
  delete header.adapterDefaults
  return header
}

/**
 * 从「agent preset 的 plugins 定义」里找出 compaction-basic 的 config。
 *
 * 为什么需要这条取法（0.3.0-rc.1 实测）：compaction-basic 现在住在
 * `@deepseek-ai/dsh-agent-preset` 的 `config.plugins` 里、被一个 `cordis:group`
 * （`isolate.compaction = true`）包着；它注册的 `compaction` 服务是**组内私有**的，
 * 从 sage-mem 的 ctx（乃至 agent.ctx）`get('compaction')` 都拿不到（返回 undefined），
 * 于是旧实现永远走默认值，读不到用户的 thresholdRatio / headroomTokens / modelPolicies。
 * `ctx.get('agentPresets')` 是全局可达服务，`presetForSession(session)` 给出该会话的
 * preset id，其 definitions 记录里保留着（已被 profile patch 覆盖后的）声明——
 * 我们只从里面纯结构地找 `compaction-basic` 这一条，取它的 config。
 *
 * 只认 id === 'compaction-basic' 且 name 含 'compaction-basic' 的条目；递归进
 * 数组型 `config`（group）与 `plugins`，不碰别的东西。找不到返回 undefined。
 *
 * @param {unknown} plugins
 * @returns {object|undefined}
 */
export function findCompactionConfig(plugins) {
  let found
  const walk = (list) => {
    if (!Array.isArray(list) || found !== undefined) return
    for (const entry of list) {
      if (!entry || typeof entry !== 'object') continue
      if (
        entry.id === 'compaction-basic'
        && (typeof entry.name !== 'string' || entry.name.includes('compaction-basic'))
      ) {
        found = entry.config && typeof entry.config === 'object' && !Array.isArray(entry.config) ? entry.config : {}
        return
      }
      if (Array.isArray(entry.config)) walk(entry.config)
      if (Array.isArray(entry.plugins)) walk(entry.plugins)
    }
  }
  walk(plugins)
  return found
}

/**
 * 复刻引擎的触发线。
 *
 * @param {object} input
 * @param {number} input.contextWindow — 该路由模型的窗口（`tokenMeter.contextPressure` 给的）
 * @param {number} [input.thresholdRatio] — 引擎的触发比例，缺失/非法回落 0.8
 * @param {number} [input.headroomTokens] — 引擎的压缩预留，缺失/非法回落 65536
 * @param {number} [input.reservedTokens] — 模型最大输出预留，缺失按 0 算
 * @returns {{thresholdTokens:number, enginePct:number}|null} 窗口未知或预算非正 → null（不提醒）
 */
export function resolveThreshold({ contextWindow, thresholdRatio, headroomTokens, reservedTokens }) {
  if (!isPos(contextWindow)) return null
  const ratio = isPos(thresholdRatio) && thresholdRatio <= 1 ? thresholdRatio : DEFAULT_THRESHOLD_RATIO
  const headroom = isNonNeg(headroomTokens) ? headroomTokens : DEFAULT_HEADROOM_TOKENS
  // 输出预留不许超过窗口本身 —— 引擎那边用 Math.min(t, e) 做同一件事（`dsh-context:305575`）。
  const reserved = Math.min(isNonNeg(reservedTokens) ? reservedTokens : 0, contextWindow)
  const byRatio = Math.floor(contextWindow * ratio)
  const byBudget = contextWindow - reserved - headroom
  // 预算非正 = 引擎这个目标根本压不了（它会抛配置错）。没有威胁就不打扰。
  if (byBudget <= 0) return null
  const thresholdTokens = Math.min(byRatio, byBudget)
  if (thresholdTokens <= 0) return null
  return { thresholdTokens, enginePct: pct(thresholdTokens, contextWindow) }
}

/**
 * 把触发线换算成两条提醒线（绝对值，token）。
 *
 * @param {object} input
 * @param {number} input.contextWindow
 * @param {number} input.thresholdTokens — `resolveThreshold` 的 `thresholdTokens`
 * @param {number} input.leadPct — 提前多少个百分点（调用方按 `EXPERIMENTAL_SPECS` 收敛过的值）
 * @returns {{warnTokens:number, urgeTokens:number, warnPct:number, urgePct:number}|null}
 *   窗口或提前量非法 → null
 */
export function resolveLines({ contextWindow, thresholdTokens, leadPct }) {
  if (!isPos(contextWindow)) return null
  if (!isNonNeg(thresholdTokens) || thresholdTokens <= 0) return null
  if (!isPos(leadPct) || leadPct >= 100) return null
  // 催促档只提前 lead/3（默认 8 → 2.67 个点），夹在预警档与触发线之间。
  const warnTokens = Math.max(0, thresholdTokens - (contextWindow * leadPct) / 100)
  const urgeTokens = Math.max(0, thresholdTokens - (contextWindow * (leadPct / 3)) / 100)
  return {
    warnTokens,
    urgeTokens,
    warnPct: pct(warnTokens, contextWindow),
    urgePct: pct(urgeTokens, contextWindow),
  }
}

/**
 * 该发哪一档。**只判「还没发过」的档**，已发过的由 `armed` 挡住。
 *
 * 一次跨两档的情形（一步吃掉很多 token）只发 `urge` —— 更紧急的那条已经把
 * 话说全了，再补一条 `warn` 是同一步里发两条噪音。
 *
 * 还有一条单调性在这里兜底：**`urge` 发过之后 `warn` 也不必再发**。`state.js`
 * 的 `armTier('urge')` 会顺手把 `warn` 一起标上，两层都说同一件事是有意的 ——
 * 判据自身正确，才不依赖调用方记得先 arm。
 *
 * @param {object} input
 * @param {number} input.totalTokens — 当前压力（压缩**之前**取的）
 * @param {{warnTokens:number, urgeTokens:number}} input.lines
 * @param {Set<string>} input.armed — 本会话已发过的档
 * @returns {'warn'|'urge'|null}
 */
export function decideTier({ totalTokens, lines, armed }) {
  if (!isNonNeg(totalTokens) || !lines) return null
  if (armed.has('urge')) return null
  if (totalTokens >= lines.urgeTokens) return 'urge'
  if (totalTokens >= lines.warnTokens && !armed.has('warn')) return 'warn'
  return null
}

/**
 * 便宜门槛：这一步值得花 `measure()`（O(surface)）吗。
 *
 * 门槛 = `min(0.5W, max(0.6 × 阈值, min(MIN_MEASURE_GATE, 阈值)))`。
 *
 * 三个性质，都是有意的：
 *
 * 1. **阈值未知/非正 → 直接 false**。`resolveThreshold` 返回 null 表示引擎那个目标
 *    根本压不了（它会抛配置错），此时一次 `measure()` 都不该跑。
 * 2. **门槛永远低于触发线**：`0.6 × 阈值 < 阈值`，而成本下限又被夹到不超过阈值。
 *    否则「提醒线在门槛之上」= 该提醒的那段永远一次都不测，静默丢提醒。
 * 3. **门槛永远为正**：极小阈值也不会塌成 0，不会退化成每步重算 surface。
 *
 * 它仍然排在 `measure()` **之前**：这条顺序本身是设计的一部分，不是优化。
 *
 * @param {object} input
 * @param {number} input.totalTokens — 便宜的投影读数（`contextPressure().pressureTokens`）
 * @param {number} input.contextWindow
 * @param {number|null} input.thresholdTokens — `resolveThreshold` 的结果；null/非正 → 不测
 * @returns {boolean}
 */
export function worthMeasuring({ totalTokens, contextWindow, thresholdTokens }) {
  if (!isPos(contextWindow) || !isNonNeg(totalTokens)) return false
  if (!isPos(thresholdTokens)) return false
  const floor = Math.min(MIN_MEASURE_GATE, thresholdTokens)
  const gate = Math.min(contextWindow * NEAR_WINDOW_RATIO, Math.max(thresholdTokens * 0.6, floor))
  return totalTokens >= gate
}

/** 百分比，保留一位小数（与 dsh-context 面板的取整一致，好让人一眼对上）。 */
export function pct(tokens, window) {
  if (!isPos(window)) return 0
  return Math.min(100, Math.round((tokens / window) * 1000) / 10)
}

/**
 * token 数的显示形式（`727040` → `727k`）。
 *
 * 为什么不用 1024 进制：面板与模型都习惯看「1.0M / 69.3%」这种十进制读数，
 * 这里跟它保持一致，别让同屏出现两种口径。
 */
export function fmtTokens(n) {
  const v = typeof n === 'number' && Number.isFinite(n) ? n : 0
  if (v >= 1e6) return `${Math.round((v / 1e6) * 10) / 10}M`
  if (v >= 1e4) return `${Math.round(v / 1e3)}k`
  return String(Math.round(v))
}
