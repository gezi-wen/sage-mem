/**
 * sync 层 —— **面板的一个入口**：一次调用，三种动作。
 *
 * 这个文件只做三件事：**校验参数、分派、补字段**。fetch / sha / 门禁 / 计划 / 报告
 * 全在各自的模块里（`check.js` / `pull.js` / `push.js`），这里**不许**再写一遍 ——
 * 面板与工具必须走同一条链路，否则「面板上看到的」与「工具里跑出来的」会各说各话，
 * 而同步出错时最贵的成本就是「不知道看的和跑的是不是同一件事」。
 *
 * 为什么 `check` 不给 `updateBase`：面板上**不放**「重建基线」这种按钮。
 * 那个开关会把差异一键抹平成「没有差异」，而差异恰恰是面板存在的理由。
 * 要重建基线就明确去调工具（`memory_sync_check` 的 `updateBase: true`），
 * 那里至少还要求人自己写下这个参数。
 */
import { resolveSync } from './policy.js'
import { runSyncCheck } from './check.js'
import { runSyncPull } from './pull.js'
import { runSyncPush } from './push.js'

/** 面板能发起的三种动作。顺序即 UI 上的顺序：先看清楚，再搬。 */
export const PANEL_ACTIONS = ['check', 'pull', 'push']

/**
 * 这两句文案**与 `lib/tools/sync-tool.js` 逐字一致**（`no_host` / `no_remote_path` 两个分支）：
 * 同一个失败在工具里和面板里读出两套说法，是最容易让人以为「这里的东西坏了」的那种。
 * 改文案请两边一起改。
 *
 * 为什么**不带** `错误：<code> —` 前缀（2026-12-06 改）：面板自己的模板已经是
 * 「这一步没走通：{code} {error}」，error 再自述一遍 code 就会打印成
 * 「这一步没走通：no_host 错误：no_host — …」。code 由调用方单独展示，error 只说人话。
 *
 * 为什么**不写**「在某某地方填」（同日改）：那句话在工具面（对话里调）是对的，
 * 但在这张卡片里是循环指引 —— 用户就在那个地方，让他「去那里填」等于没说。
 * 现在只说「填一个 SSH 别名」，位置由各自的界面负责提示（卡片上方就是输入框）。
 */
const NO_HOST_ERROR = '还没配置远端主机 —— 填一个 SSH 别名，或调用时直接传 host 参数。'
const NO_REMOTE_PATH_ERROR = '还没配置远端记忆目录 —— 填一个远端路径，或调用时直接传 remotePath 参数。'

/**
 * 剥掉本层自己的注入点，其余原样交给下游。
 *
 * 三个桩名（`runSyncCheck` / `runSyncPull` / `runSyncPush`）只有这一层认识；
 * 混进下游的 `deps` 里虽然不会有人读，但「一个层的开关在下下一层也看得见」迟早会被误用。
 *
 * @param {object} deps
 * @returns {object}
 */
function downstreamDeps(deps) {
  const {
    runSyncCheck: _check,
    runSyncPull: _pull,
    runSyncPush: _push,
    ...rest
  } = deps
  return rest
}

/**
 * 跑一次同步动作。**返回下游的返回**，只补三个字段：`action` / `applied` / `report`。
 *
 * 补字段的理由：
 *   - `action`：三种动作共用一张卡片，UI 得知道刚才点的是哪个；
 *   - `applied`：`check` 永远是 `false`（它一个字节都不写），拉取 / 推送取下游的 `applied` ——
 *     于是 UI 只要看这一个布尔就知道「这次是真做了还是只是预演」；
 *   - `report`：下游给的是 markdown，缺了就补空串，免得 UI 渲染出 `undefined`。
 *
 * `apply` **原样传给三个动作**（`check` 忽略它 —— 它没有写盘的路），`confirm` 只给 `push`。
 * 这两条不在这里加工：预演与确认都是下游的判据，这一层越权改写等于偷偷替人点了头。
 *
 * @param {object} [input]
 * @param {'check'|'pull'|'push'} input.action — 动作名（必须是 `PANEL_ACTIONS` 之一）
 * @param {string} [input.host] — ssh 主机别名
 * @param {string} [input.remotePath] — 远端记忆目录
 * @param {string} input.memoryDir — 本地记忆目录
 * @param {string} input.stateRoot — 状态根（基线 / 备份 / 冲突 / 身份）
 * @param {boolean} [input.apply=false] — 默认预演
 * @param {boolean} [input.confirm=false] — 首次 / 换库时的人点头（只有 `push` 用）
 * @param {number} [input.now]
 * @param {number} [input.timeoutMs]
 * @param {object} [input.deps] — 注入点。除下游自己的键外，本层认识
 *   `runSyncCheck` / `runSyncPull` / `runSyncPush`（测试用来断言「真的被调用了、参数对不对」）
 * @returns {Promise<object>}
 */
export async function runSyncAction({
  action,
  host,
  remotePath,
  memoryDir,
  stateRoot,
  apply = false,
  confirm = false,
  now = Date.now(),
  timeoutMs,
  deps = {},
} = {}) {
  if (!PANEL_ACTIONS.includes(action)) {
    return { ok: false, code: 'invalid', error: '错误：invalid — 未知的同步动作' }
  }

  // host / remotePath 的判据只有一处：`policy.js` 的 `resolveSync`（去空白、拒控制字符）。
  // 这里不再自己 `trim()` —— 两套判据意味着「工具里能过、面板里过不去」这类只在一条腿上发作的毛病。
  const target = resolveSync({ host, remotePath }).sync
  if (target.host === '') return { ok: false, code: 'no_host', error: NO_HOST_ERROR }
  if (target.remotePath === '') return { ok: false, code: 'no_remote_path', error: NO_REMOTE_PATH_ERROR }

  const inject = deps !== null && typeof deps === 'object' ? deps : {}
  const call = {
    memoryDir,
    stateRoot,
    host: target.host,
    remotePath: target.remotePath,
    apply,
    now,
    deps: downstreamDeps(inject),
    ...(Number.isFinite(timeoutMs) ? { timeoutMs } : {}),
  }

  let out
  try {
    if (action === 'check') {
      const fn = inject.runSyncCheck ?? runSyncCheck
      // `updateBase: false` 写死 —— 见文件头：面板不提供「重建基线」。
      out = await fn({ ...call, updateBase: false })
    } else if (action === 'pull') {
      const fn = inject.runSyncPull ?? runSyncPull
      out = await fn(call)
    } else {
      const fn = inject.runSyncPush ?? runSyncPush
      out = await fn({ ...call, confirm: confirm === true })
    }
  } catch (err) {
    // 连不上 / 配置错误在下游是抛（与 `check.js` / `push.js` 同口径：那是异常，不是结论）。
    // 面板不能把异常递给 UI —— 翻成一个码，形状与工具那边一致。
    const message = String(err?.message ?? err)
    return {
      ok: false,
      code: 'sync_failed',
      error: `错误：sync_failed — ${message}`,
      action,
      applied: false,
      report: '',
    }
  }

  return {
    ...out,
    action,
    // check 永远 false（它没有写盘的路）；拉取 / 推送只看下游怎么说。
    applied: action === 'check' ? false : out?.applied === true,
    report: typeof out?.report === 'string' ? out.report : '',
  }
}
