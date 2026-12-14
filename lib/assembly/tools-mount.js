/**
 * 检索工具（`search_memory` / `read_memory` / `trim_memory`）的挂载（1.2.0 从构造函数原样搬出）。
 *
 * 工具是否注册成功。拿不到宿主的 `tools` 服务时为 false —— 状态卡据此换文案：
 * 有工具就教它「用 search_memory 搜」，没有就退回「直接读记忆目录」。
 *
 * 为什么是个可变量：注册是**异步就绪**的（`ctx.inject` 要等依赖服务上线），而注入链
 * 每步都跑 —— 前几步可能还没就绪、后几步才就绪，这是正常的。
 * 因此返回 `{ ready: () => boolean }` 而不是一个布尔值：值拷贝会让注入链永远读到 false。
 *
 * ⚠️ **用 `ctx.inject` 挂子 fiber，绝不给本类加 `static inject = ['tools']`。**
 * 理由（`docs/decisions.md` D5，有官方依据）：`inject` 是**硬依赖** —— 声明了它的插件
 * 要等依赖就绪才会被加载。宿主没有 `tools` 服务时，整个 sage-mem 会一直待机，
 * **记忆注入跟着一起消失**。而工具只是锦上添花，不值得拿核心功能去换。
 * `ctx.inject` 只让这个子回调等依赖就绪，主插件照常工作；依赖永远不来就只有它不生效。
 *
 * 另一条实测事实（`docs/host-facts.md`）：不声明 inject 时 `ctx.get('tools')` 只给
 * `undefined`（那一刻服务还没被提供，而插件不会重跑），所以「先探测再注册」在这里
 * 是行不通的 —— 必须走 `ctx.inject`。
 */
import { createMemoryTools } from '../tools/memory-tools.js'
import { createSyncPullTool, createSyncPushTool, createSyncStagingCleanupTool, createSyncTool } from '../tools/sync-tool.js'
import { readSyncSettings } from '../settings.js'
import { warnLog } from '../memory/util.js'

/**
 * @param {object} ctx
 * @param {{memory?: object}} [opts] — 2.28.0 追加：网关注入（`writeFile`）。
 *   为什么走参数而不是 `ctx.get('memory')`：组合根构造 `MemoryGateway` 时**正在**注册
 *   这个服务，此时用 `ctx.get` 读自己会拿到 undefined 或半成品；把 `this` 直接传进来
 *   是唯一没有时序歧义的做法。
 */
export function mountMemoryTools(ctx, opts = {}) {
  const state = { ready: false }
  const memory = opts && typeof opts === 'object' ? opts.memory : null
  try {
    if (typeof ctx.inject === 'function') {
      ctx.inject(['tools'], (inner) => {
        try {
          const { searchMemory, readMemory, trimMemory } = createMemoryTools(ctx)
          inner.tools.register(searchMemory)
          inner.tools.register(readMemory)
          // 2.10.1：体积治理的模型入口。与检索工具同一个注册窗口 —— 缺它不会让注入链降级，
          // 只是模型少一条「把过大记忆裁小」的路（审计与做梦那边仍会照常提示）。
          inner.tools.register(trimMemory)
          // 2.27.0：跨设备只读检查。与检索工具同一个注册窗口 —— 它不参与注入链，
          // 少一个工具只是「模型少一条看差异的路」，不影响记忆照常注入。
          inner.tools.register(createSyncTool({ readSettings: readSyncSettings }))
          // 2.28.0：拉取。写入通道拿不到时**照样注册** —— 预演（不写盘）仍然可用，
          // 真动手时才在工具里报 `unsupported`。少注册会让「看一眼有没有差异」也没得看。
          inner.tools.register(createSyncPullTool({
            readSettings: readSyncSettings,
            writeMemory: typeof memory?.writeFile === 'function'
              ? (name, content, writeOpts) => memory.writeFile(name, content, writeOpts)
              : undefined,
          }))
          // 3.0.0：推送。**不需要写入通道** —— 它写的是远端（经 ssh），本机只写状态目录下的
          // 基线 / 冲突 / 身份，那些都走自己的 IO。所以它没有「拿不到通道就降级」这一档。
          inner.tools.register(createSyncPushTool({ readSettings: readSyncSettings }))
          // 3.1.9：远端暂存残骸维护。默认 dry-run；只有显式 apply + expectedDeviceId 才动手。
          inner.tools.register(createSyncStagingCleanupTool({ readSettings: readSyncSettings }))
          state.ready = true
        } catch (err) {
          // 注册失败 ≠ 注入失败。出声一次，然后什么也不做。
          warnLog(ctx, `检索工具注册失败（记忆注入不受影响）：${err?.message ?? err}`)
        }
      })
    }
  } catch (err) {
    warnLog(ctx, `检索工具挂载失败（记忆注入不受影响）：${err?.message ?? err}`)
  }
  return { ready: () => state.ready }
}
