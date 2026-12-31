/**
 * mirror 的挂载（2.25.0）—— **只接线，不写业务**。
 *
 * 这一层回答三个问题，多一句都不该有：
 *   1. **什么时候跑**：主库目录有事件（再防抖 10s）或轮询到点（默认 45s）；
 *   2. **跑谁**：`export.js` 的导出器（唯一写盘点），端点由 `mcp.js` 起停；
 *   3. **现在什么状态**：给面板的一份 `status()`。
 *
 * 判据全在 `mirror/policy.js`，落盘全在 `mirror/export.js` —— 所以这一层坏了的后果是
 * 「不跑」或「跑得晚」，不是「导出错东西」。
 *
 * 开关与白名单**现读现用**（不进 `restartRequired`）：面板保存后由 `setSettings` 调 `refresh()`，
 * 这里重读一遍设置、按需起停端点、立刻导出一轮；改完立刻生效。
 */
import { MIRROR_DEBOUNCE_MS } from '../mirror/policy.js'
import { createMirrorExporter } from '../mirror/export.js'
import { createMirrorMcpServer } from '../mirror/mcp.js'
import { createDirWatcher } from '../memory/watch.js'
import { createIntakeStore } from '../intake/store.js'
import { createIntakeMerger } from '../intake/merge.js'
import { warnLog } from '../memory/util.js'

/**
 * @param {object} ctx — 宿主上下文
 * @param {object} opts
 * @param {string} opts.memoryDir — 主库目录（只读）
 * @param {string} opts.stateRoot — 状态根
 * @param {() => Promise<{external:object, diagnostics:string[]}>} opts.readExternal — 读当前生效的外部访问设置
 */
export function mountMirror(ctx, { memoryDir, stateRoot, readExternal }) {
  const exporter = createMirrorExporter({ ctx, memoryDir, stateRoot })
  // 2.26.0 写侧：提交只进 intake/，归并器只出提案；两者都不在主库之外自己写主库。
  const store = createIntakeStore({ ctx, stateRoot })
  const merger = createIntakeMerger({ ctx, memoryDir, store })
  /** 当前生效设置（null = 还没读过）。 */
  let external = null

  const mcp = createMirrorMcpServer({
    ctx,
    exporter,
    // 开关现读现用（与读侧同一个 external 段）：关着时 memory_submit 直接拒。
    intake: { store, acceptSubmissions: () => !!(external && external.acceptSubmissions) },
  })

  /** 端点用的端口（-1 = 没起过）。 */
  let mcpPort = -1
  let watcher = null
  let pollTimer = null
  let pollSeconds = 0
  let debounceTimer = null
  /** 最近一轮的结果（面板要的那份）。 */
  let last = { at: 0, ok: true, exposed: 0, written: 0, unchanged: 0, deleted: 0, indexed: false, errors: [] }
  /** 导出串行：一轮没跑完，后来的请求只置位，跑完再补一轮。 */
  let running = false
  let queued = false
  let disposed = false

  function clearDebounce() {
    if (debounceTimer) {
      clearTimeout(debounceTimer)
      debounceTimer = null
    }
  }

  /** 目录事件 → 10 秒防抖 → 跑一轮。第一次事件也等满窗口：导出的消费者不需要秒级。 */
  function scheduleExport() {
    if (disposed || !external?.enabled) return
    clearDebounce()
    debounceTimer = setTimeout(() => {
      debounceTimer = null
      runOnce().catch(() => {})
    }, MIRROR_DEBOUNCE_MS)
    if (typeof debounceTimer.unref === 'function') debounceTimer.unref()
  }

  function startWatcher() {
    if (watcher) return
    watcher = createDirWatcher(memoryDir, scheduleExport)
    if (!watcher.ok) {
      // 起不来不是错误：轮询仍在，只是延迟变大。如实记进状态里。
      warnLog(ctx, `外部访问：主库目录监视起不来（${watcher.reason}），只靠轮询`)
    }
  }

  function startPoll() {
    const seconds = external?.pollSeconds ?? 45
    if (pollTimer && pollSeconds === seconds) return
    if (pollTimer) clearInterval(pollTimer)
    pollSeconds = seconds
    pollTimer = setInterval(() => {
      runOnce().catch(() => {})
    }, seconds * 1000)
    if (typeof pollTimer.unref === 'function') pollTimer.unref()
  }

  function stopTimers() {
    clearDebounce()
    if (pollTimer) {
      clearInterval(pollTimer)
      pollTimer = null
      pollSeconds = 0
    }
    if (watcher) {
      watcher.dispose()
      watcher = null
    }
  }

  /** 跑一轮导出（串行；开关关着时什么都不做）。 */
  async function runOnce() {
    if (disposed || !external?.enabled) return last
    if (running) {
      queued = true
      return last
    }
    running = true
    try {
      last = await exporter.run(external)
    } catch (err) {
      // `run()` 自己不抛；这里兜的是「连它都炸了」的意外（比如内存耗尽）。
      last = { at: Date.now(), ok: false, exposed: 0, written: 0, unchanged: 0, deleted: 0, indexed: false, errors: [String(err?.message ?? err)] }
      warnLog(ctx, `外部访问：导出一轮失败（${err?.message ?? err}）`)
    } finally {
      running = false
      if (queued) {
        queued = false
        setTimeout(() => { runOnce().catch(() => {}) }, 0).unref?.()
      }
    }
    return last
  }

  /**
   * 重读设置并按需起停。**幂等**：可以在任何时刻反复调（面板保存、启动、定时）。
   */
  async function refresh() {
    if (disposed) return status()
    let next
    try {
      next = (await readExternal()).external
    } catch (err) {
      warnLog(ctx, `外部访问：读设置失败，按「关闭」处理（${err?.message ?? err}）`)
      next = null
    }
    // 读设置期间可能被卸载：每个 await 之后都复查 disposed，别把已停的 watcher / 端点又拉起来。
    if (disposed) return status()
    external = next ?? { ...(external ?? {}), enabled: 0 }
    if (!external.enabled) {
      stopTimers()
      if (mcp.status().listening) await mcp.stop()
      mcpPort = -1
      return status()
    }
    startWatcher()
    startPoll()
    if (mcpPort !== external.port || !mcp.status().listening) {
      await mcp.stop()
      if (disposed) return status()
      const started = await mcp.start(external.port)
      if (disposed) {
        await mcp.stop()
        mcpPort = -1
        return status()
      }
      mcpPort = started.listening ? started.port : -1
    }
    if (disposed) return status()
    await runOnce()
    return status()
  }

  /** 面板读的一份状态（不含任何记忆正文）。 */
  function status() {
    return {
      enabled: external?.enabled ? 1 : 0,
      mirrorDir: exporter.mirrorDir,
      exposed: last.exposed,
      // 当前暴露的**名字**：面板的逐条勾选直接用它判断「这条现在是不是给外面看」。
      // 不在这里另算一遍白名单（那就是第二份判据），用的就是上一轮导出的结果。
      exposedNames: Array.isArray(last.names) ? last.names.slice() : [],
      lastExportAt: last.at,
      lastOk: last.ok,
      written: last.written,
      unchanged: last.unchanged,
      deleted: last.deleted,
      indexed: last.indexed,
      errors: Array.isArray(last.errors) ? last.errors.slice(0, 8) : [],
      pollSeconds: external?.pollSeconds ?? 0,
      watcher: watcher ? { ok: watcher.ok !== false, reason: watcher.reason ?? '' } : { ok: false, reason: '未启动' },
      endpoint: mcp.status(),
    }
  }

  /** 停掉一切（宿主卸载 / 关掉开关都会走到）。幂等。 */
  async function dispose() {
    if (disposed) return
    disposed = true
    stopTimers()
    await mcp.stop()
    mcpPort = -1
  }

  return { refresh, status, runOnce, dispose, exporter, intake: { store, merger } }
}
