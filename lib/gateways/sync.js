/**
 * SyncGateway（跨设备同步面板入口，sync.* 2 个 remote）。
 * 阶段 3 从 lib/index.js 整段迁入。
 */
import { TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { MEMORY_DIR, STATE_ROOT } from '../memory/config.js'
import { listDevices } from '../sync/devices.js'
import { runSyncAction } from '../sync/panel.js'
import { readSyncSettings } from '../settings.js'
import { markRemote, textOf } from './mark-remote.js'

/**
 * 3.1.0：跨设备同步的面板面（`sync.*`）。业务全在 `lib/sync/`，这一层只做三件事：
 * 把参数收成字符串、把**设置的兜底**接上、把回来的收据补齐成结果 schema 的形状
 * （`runSyncAction` 的 `invalid` 分支不带 action/applied/report，`gateVerdict` 的
 * deviceId 可能是 null —— schema 不该替下游造值，归一化就落在这里）。
 */
export class SyncGateway extends TypertRemoteService {
  constructor(ctx) {
    super(ctx, 'sync')
  }

  /**
   * 设备候选（`tailscale status --json`）。`listDevices` 自己**不抛** ——
   * 没装 / 没登录 / JSON 坏都是值（`available:false` + 一句人话）。这里的 catch
   * 兜的是它之外的意外：面板拿到 `ok:false` 就知道该看日志，而不是去手打 host。
   */
  async devices() {
    try {
      const { available, devices, reason } = await listDevices()
      return { ok: true, available, devices, ...(typeof reason === 'string' && reason !== '' ? { reason } : {}) }
    } catch (err) {
      return { ok: false, available: false, devices: [], code: 'sync_failed', error: `错误：sync_failed — ${err?.message ?? err}` }
    }
  }

  /**
   * 一次同步动作。`host` / `remotePath` 的兜底顺序与工具面（`lib/tools/sync-tool.js`）一致：
   * **传了就用传的**（去空白后非空），否则读设置里「外部访问 → 跨设备」那两项。
   * 面板平时不传，只有用户临时改了没保存时才传 —— 所以这里不能反过来（设置优先）。
   */
  async run(opts) {
    const action = String(opts?.action ?? '')
    const configured = await readSyncSettings().catch(() => ({ sync: { host: '', remotePath: '' } }))
    const host = String(opts?.host ?? '').trim() || configured.sync.host
    const remotePath = String(opts?.remotePath ?? '').trim() || configured.sync.remotePath

    let out
    try {
      out = await runSyncAction({
        action,
        host,
        remotePath,
        apply: opts?.apply === true,
        confirm: opts?.confirm === true,
        memoryDir: MEMORY_DIR,
        stateRoot: STATE_ROOT,
      })
    } catch (err) {
      out = { ok: false, code: 'sync_failed', error: `错误：sync_failed — ${err?.message ?? err}` }
    }

    const gate = out?.gate
    return {
      ok: out?.ok === true,
      action: typeof out?.action === 'string' && out.action !== '' ? out.action : action,
      applied: out?.applied === true,
      report: typeof out?.report === 'string' ? out.report : '',
      ...(gate !== null && typeof gate === 'object'
        ? {
            gate: {
              allow: gate.allow === true,
              reason: String(gate.reason ?? ''),
              needConfirm: gate.needConfirm === true,
              deviceId: String(gate.deviceId ?? ''),
              deviceLabel: String(gate.deviceLabel ?? ''),
            },
          }
        : {}),
      // `code` / `error` 只在是字符串时才带上。**不用 `typeof x === 'string'` 的字面写法**：
      // `test/code-registry-test.mjs` 的第二个模式会把 `.code === '<任意文本>'` 当成
      // 「用了这个业务码」，于是 `'string'` 会被报成未登记的码（3.1.0 真踩过一次）。
      ...(textOf(out?.code) ? { code: out.code } : {}),
      ...(textOf(out?.error) ? { error: out.error } : {}),
    }
  }
}

markRemote(SyncGateway, 'devices', 'devices')
markRemote(SyncGateway, 'run', 'run')
