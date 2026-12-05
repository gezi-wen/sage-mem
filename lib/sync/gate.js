/**
 * sync 层 —— **写入门**（纯判据，3.0.0）。
 *
 * 拉取错了最多是把别人的东西读进来；推送错了是**往别人的库里写东西**。
 * 所以第 3 步（本地 → 远端）新增的东西里，唯一真正重要的是这道门。
 *
 * 三层判据，前两层是硬闸，后一层是体验：
 *   1. 远端有 `<状态根>/.sage-mem/` —— 语义不是「这个路径存在」，而是
 *      **「这个目录是 sage-mem 建的」**。`.sage-mem` 是本插件自己的状态根名，
 *      随便哪个记忆库都不会恰好有这么个子目录。
 *   2. 里面有 `instance.json` 且能读、`deviceId` 认得出 —— 光有状态目录还不够：
 *      同一台机器上可能装着两个记忆库，或者远端重装过。
 *   3. 首次推送 / `deviceId` 变了 → 要人手工确认一次。确认痕迹记在**本机**的
 *      `<状态根>/sync/push-baseline.json` 里，不是写到远端去（见 `base.js`）。
 *
 * 为什么 `gateVerdict` 必须是纯函数：五种挡下的结论要么需要起 ssh、要么需要改状态才能触发，
 * 那样就只能靠「人肉点一遍」来验。做成纯函数后，每条路径都是一条能红的字符串断言
 * （`test/sync-gate-test.mjs`）。它与 `policy.js` 同样是零 IO 的判据层，
 * 只是允许 import `quoteForShell`（纯字符串函数）与 `resolveStateRoot`（路径口径）。
 */
import { quoteForShell } from './remote.js'

/**
 * 门的结论码（**唯一真相**；报告文案与工具回执都按这张表取）。
 *
 * `ok` 之外每个码都对应一种「推送被拦下」的具体原因 —— 不要把它们合并成一句
 * 「门禁不通过」：用户要做的事完全不同（一个去装 sage-mem，一个去确认，一个去查版本）。
 */
export const GATE_REASONS = [
  'ok',
  'no_state_dir',
  'no_instance',
  'bad_instance',
  'device_changed',
  'first_push',
]

/** 结论码 → 中文短句（报告与面板共用一处）。 */
export const GATE_REASON_LABEL = {
  ok: '通过',
  no_state_dir: '远端没有 sage-mem 状态目录',
  no_instance: '远端没有 instance.json（那台机器还没跑过 sage-mem 3.0.0）',
  bad_instance: '远端 instance.json 读不出来',
  device_changed: '远端的设备身份变了（不是上次那台库）',
  first_push: '首次向这台设备推送，需要手工确认一次',
}

/**
 * 结论码 → **该怎么办**（报告里的那句提示）。
 *
 * 与 `GATE_REASON_LABEL` 分开：标签说的是「发生了什么」，这里说的是「你该做什么」。
 * 合成一句会变成「远端没有状态目录，请先在那儿装 sage-mem 并跑一次」这种又长又难摘的句子，
 * 而面板只要短标签、报告要完整提示。
 */
export const GATE_REASON_HINT = {
  ok: '',
  no_state_dir:
    '远端那个目录不是 sage-mem 建的。推送只对**已经跑过 sage-mem 的库**开放 —— '
    + '先在那台机器上装好 sage-mem 并让它建出自己的状态目录，再来推。',
  no_instance:
    '那台机器上的 sage-mem 是 3.0.0 之前的版本（没有身份文件）。'
    + '升级之后再推一次即可；`instance.json` 只能由那台机器自己写，我们不代写。',
  bad_instance:
    '远端身份文件读不懂（版本不认识 / 内容坏了）。先在那台机器上跑一次 `memory_sync_check` 确认它能正常工作，'
    + '再回来推 —— 身份不明的时候不写任何东西。',
  device_changed:
    '这个路径下的库和上次确认过的**不是同一个**（重装 / 换机 / 换了库）。'
    + '确认那确实是你自己的新库之后，带 `confirm: true` 再来一次；确认会记下新的设备身份。',
  first_push:
    '第一次向这台设备推送。核对上面的 `deviceId` 与机器名，确认是你自己的机器之后，带 `confirm: true` 再来一次。',
}

/** `instance.json` 的结构版本。读到别的版本一律拒绝 —— 宁可停下，也不猜新格式。 */
export const INSTANCE_VERSION = 1

/**
 * 远端记忆目录对应的**状态根**（gate 一的判据来源）。
 *
 * ⚠️ 设计稿写的是 `<remotePath>/.sage-mem`，那是笔误：状态根按
 * `resolveStateRoot()` 是 `dirname(memoryDir)/.sage-mem`。默认布局下
 * 记忆在 `~/.sage-mem/memory`、状态在 `~/.sage-mem`，若照稿子拼就会去查
 * `~/.sage-mem/memory/.sage-mem` —— 一个永远不存在的路径，于是**所有**推送
 * 都会被硬闸一拒掉。
 *
 * ⚠️ 这里**不能**调 `resolveStateRoot()`：那条口径用 `node:path` 的 `join`，在 Windows 上
 * 拼出来的分隔符是反斜杠 —— 而这条路是**远端的 POSIX 路径**，`~/a\b` 在那边是一个文件名。
 * 所以规则只有一条、在这里自己实现：「记忆目录的兄弟目录，名字叫 `.sage-mem`」。
 * 它与 `resolveStateRoot()` 对本地目录的规则**同构**（记忆在 `X/memory` → 状态在 `X/.sage-mem`），
 * 所以两边算出来的东西是一致的；不一致的只有分隔符，而分隔符由「谁在解释这个路径」决定。
 *
 * 只接受绝对路径或 `~` 开头：相对路径在远端会随登录目录漂移，算出来的状态根毫无意义。
 *
 * @param {string} remotePath — 远端**记忆目录**
 * @returns {string}
 */
export function remoteStateDirOf(remotePath) {
  const p = assertRemotePath(remotePath, '远端记忆目录')
  const cut = p.lastIndexOf('/')
  if (cut <= 0) {
    throw new Error('远端记忆目录得是绝对路径或 `~` 开头（相对路径在远端会随登录目录漂移）')
  }
  return `${p.slice(0, cut)}/.sage-mem`
}

/**
 * 远端路径的形状校验（**唯一一份**：`remoteStateDirOf` 与上行的 `buildUploadScript` 共用）。
 *
 * 三条：非空、不含控制字符、绝对路径或 `~` 开头。
 * 控制字符必须在解析之前拒 —— `~/a\nb` 的最后一段虽然可能被丢掉、进不了 shell，
 * 但同一份配置还会喂给清单/上传那几条命令，与其在两个地方给出不一致的结论，不如在这里就拒。
 *
 * @param {string} value
 * @param {string} label — 报错文案里的字段名
 * @returns {string} 去掉结尾斜杠后的路径
 */
export function assertRemotePath(value, label) {
  const p = String(value ?? '').trim().replace(/\/+$/, '')
  if (p === '') throw new Error(`未配置${label}`)
  if (/[\0\n\r]/.test(p)) throw new Error(`${label}含控制字符，拒绝执行`)
  if (!p.startsWith('/') && !p.startsWith('~')) {
    throw new Error(`${label}得是绝对路径或 \`~\` 开头（相对路径在远端会随登录目录漂移）`)
  }
  return p
}

/**
 * 生成「探门」的远端命令：**一次 ssh 同时回答两条硬闸**。
 *
 * 为什么不拆成两条命令：经 Tailscale 到一台自建主机的握手稳定要 5–6 秒、偶发 14 秒
 * （2.28.0 实测，见 `remote.js` 的 `DEFAULT_TIMEOUT_MS` 注释）。推送本来就要跑一次清单、
 * 一次上行，再为门禁多花一次往返，慢链路上每次点击就多十秒。
 *
 * 输出三行式（第一行说状态目录，第二行说身份文件，之后是 JSON 正文）：
 *
 * ```
 * NO_STATE
 * ```
 * 或
 * ```
 * STATE
 * INSTANCE
 * {"instanceVersion":1,"deviceId":"8f3a2c1e",...}
 * ```
 *
 * @param {string} remotePath — 远端记忆目录
 * @returns {string}
 */
export function buildGateCommand(remotePath) {
  const stateDir = quoteForShell(remoteStateDirOf(remotePath), '远端状态目录')
  // 变量只赋一次，后面全部走 `"$SD/..."` —— `quoteForShell` 对 `~/x` 返回的是
  // `"$HOME"'/x'` 这种「引号外求值 + 引号内字面量」的拼接，直接再拼后缀会散架。
  // `printf` 而不是 `echo`：`echo` 对内含反斜杠的正文不是可移植的。
  return `SD=${stateDir}; `
    + 'if [ -d "$SD" ]; then printf \'%s\\n\' STATE; '
    + 'if [ -f "$SD/instance.json" ]; then printf \'%s\\n\' INSTANCE; cat -- "$SD/instance.json"; '
    + 'else printf \'%s\\n\' NO_INSTANCE; fi; '
    + 'else printf \'%s\\n\' NO_STATE; fi'
}

/**
 * 解析探门输出（`buildGateCommand` 的逆运算，纯函数）。
 *
 * 容错只做三件事：逐行去掉尾部 `\r`（Windows 侧 ssh 客户端偶尔会带回来）、
 * 忽略开头的空行、JSON 正文按「第二行之后的全部内容」取（正文里可以有换行）。
 *
 * @param {string} text
 * @returns {{hasStateDir: boolean, instanceText: string|null, status: 'ok'|'no_state'|'no_instance'|'bad_output'}}
 */
export function parseGateOutput(text) {
  const lines = String(text ?? '').split('\n').map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l))
  while (lines.length > 0 && lines[0].trim() === '') lines.shift()

  const first = lines[0] ?? ''
  if (first === 'NO_STATE') return { hasStateDir: false, instanceText: null, status: 'no_state' }
  if (first !== 'STATE') return { hasStateDir: false, instanceText: null, status: 'bad_output' }

  const second = lines[1] ?? ''
  if (second === 'NO_INSTANCE') return { hasStateDir: true, instanceText: null, status: 'no_instance' }
  if (second !== 'INSTANCE') return { hasStateDir: true, instanceText: null, status: 'bad_output' }

  const body = lines.slice(2).join('\n').trim()
  if (body === '') return { hasStateDir: true, instanceText: null, status: 'no_instance' }
  return { hasStateDir: true, instanceText: body, status: 'ok' }
}

/**
 * 解析 `instance.json`（纯函数）。
 *
 * 只认**明确写对的**内容：`deviceId` 必须是 8 位以上 hex。远端文件是外部输入，
 * 一个 `deviceId: null` 或 `deviceId: "../../x"` 如果被当成合法身份放行，
 * 门禁二的「换库就会认出来」这条判据就作废了。
 *
 * 版本号不兼容时**拒绝而不是猜**：这条判据的意义是「确定这是同一台设备」，
 * 读不懂的结构谈不上确定。
 *
 * @param {string|null|undefined} text
 * @returns {{ok: true, deviceId: string, deviceLabel: string, instanceVersion: number, createdAt: string|null}
 *   | {ok: false, error: 'empty'|'bad_json'|'not_object'|'bad_version'|'bad_device_id'}}
 */
export function parseInstanceJson(text) {
  const raw = typeof text === 'string' ? text : ''
  if (raw.trim() === '') return { ok: false, error: 'empty' }

  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { ok: false, error: 'bad_json' }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false, error: 'not_object' }

  const version = parsed.instanceVersion
  if (version !== INSTANCE_VERSION) return { ok: false, error: 'bad_version' }

  const deviceId = typeof parsed.deviceId === 'string' ? parsed.deviceId.trim().toLowerCase() : ''
  if (!/^[0-9a-f]{8,64}$/.test(deviceId)) return { ok: false, error: 'bad_device_id' }

  return {
    ok: true,
    deviceId,
    deviceLabel: typeof parsed.deviceLabel === 'string' ? parsed.deviceLabel.trim() : '',
    instanceVersion: version,
    createdAt: typeof parsed.createdAt === 'string' ? parsed.createdAt : null,
  }
}

/**
 * 门的裁决（**纯函数**，五个非 `ok` 结论全在这里）。
 *
 * 两个输入的区别别搞混：
 *   - `confirmed` —— **基线里有没有这条远程的记录**（= 以前确认过）；
 *   - `confirmFlag` —— **这一次调用有没有带 `confirm: true`**。
 * 前者是历史，后者是这一次的点头。
 *
 * 判据表：
 *
 * | 情况 | allow | needConfirm |
 * |---|---|---|
 * | 没有状态目录 | false（`confirm` 也救不了） | false |
 * | 没有 instance.json / 读不出 | false（同上） | false |
 * | `deviceId` 与基线不符 | 只有带 `confirm` 才放行 | 不带时 true |
 * | 首次推送（基线里没记录） | 只有带 `confirm` 才放行 | 不带时 true |
 * | 其余 | true | false |
 *
 * 为什么 `device_changed` 带 `confirm` 也放行：远端重装是**正常**事件（换机、重装系统）。
 * 放行之后基线会记下新 id，下次不再问。而「是不是同一台库」这个判断，本来就只有人能下。
 *
 * @param {object} input
 * @param {boolean} input.hasStateDir
 * @param {string|null} [input.instanceText]
 * @param {string|null} [input.knownDeviceId] — 基线里记着的 deviceId
 * @param {boolean} [input.confirmed] — 基线里有这台远端的确认记录
 * @param {boolean} [input.confirmFlag] — 这次调用带了 confirm
 * @returns {{allow: boolean, reason: string, needConfirm: boolean, deviceId: string|null, deviceLabel: string}}
 */
export function gateVerdict({
  hasStateDir = false,
  instanceText = null,
  knownDeviceId = null,
  confirmed = false,
  confirmFlag = false,
} = {}) {
  const base = { allow: false, needConfirm: false, deviceId: null, deviceLabel: '' }

  if (hasStateDir !== true) return { ...base, reason: 'no_state_dir' }
  if (instanceText === null || instanceText === undefined || String(instanceText).trim() === '') {
    return { ...base, reason: 'no_instance' }
  }

  const parsed = parseInstanceJson(instanceText)
  if (!parsed.ok) return { ...base, reason: 'bad_instance', detail: parsed.error }

  const seen = { deviceId: parsed.deviceId, deviceLabel: parsed.deviceLabel }
  const known = typeof knownDeviceId === 'string' && knownDeviceId.trim() !== ''
    ? knownDeviceId.trim().toLowerCase()
    : null

  // 基线里有记录就算「确认过」；反过来只要记了 deviceId 也回推为确认过 ——
  // 两个字段理论上同来同去，但一条残缺的基线不该把用户卡在门外。
  const remembers = confirmed === true || known !== null

  if (known !== null && known !== parsed.deviceId) {
    return {
      ...base,
      ...seen,
      allow: confirmFlag === true,
      needConfirm: confirmFlag !== true,
      reason: 'device_changed',
    }
  }

  if (!remembers) {
    return {
      ...base,
      ...seen,
      allow: confirmFlag === true,
      needConfirm: confirmFlag !== true,
      reason: 'first_push',
    }
  }

  return { ...base, ...seen, allow: true, needConfirm: false, reason: 'ok' }
}
