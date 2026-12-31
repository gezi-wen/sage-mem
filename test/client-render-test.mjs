/**
 * sage-mem 客户端 UI 的**真执行渲染**测试（仓库内，随 npm test 一起跑）。
 *
 * 为什么要有它：client-exec-test 只证明「apply 跑得起来、描述符对得上」，
 * 证明不了「界面真的渲染出该有的东西、点了真的有反应」。这个脚本把组件树真的跑起来：
 *   - 副作用真的执行（Section 的 load() 会去打假 remote，promise 回来后 setState 再渲染）
 *   - 点击真的走 onClick（视图切换 / 归档 / 恢复 / 星图开关 / 工具抽屉 / 二级分组 / 画布命中）
 *   - canvas2d 兜底渲染器真的跑（假 2d context 记录每次 arc 的圆心/半径/alpha），
 *     用来断言「归档星只画一个暗点、没有辉光」以及「点得中」
 *
 * 做法：vm 里跑 lib/client.js（假 window.__ModuleLoader__ / 假 react / 假 document），
 * apply(ctx) 拿到注册的 Section 组件，再用一套带 state 与 effect 的迷你 react 渲染。
 *
 * 用法：node test/client-render-test.mjs
 *       node test/client-render-test.mjs --preview   # 额外把静态预览写进
 *                                                    # $SAGE_MEM_PREVIEW_DIR（默认系统临时目录）
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import vm from 'node:vm'

const CLIENT = fileURLToPath(new URL('../lib/client.js', import.meta.url))

let pass = 0
let fail = 0
const ok = (cond, name, extra = '') => {
  if (cond) { pass++; console.log('  PASS ' + name) }
  else { fail++; console.log('  FAIL ' + name + (extra ? '\n       ' + extra : '')) }
}
const group = (t) => console.log('\n── ' + t + ' ──')

/**
 * 固定的「现在」。
 *
 * 渲染器把 `(Date.now() - t0) / 1000` 当**动画相位**用：活星的辉光 alpha 与脉冲环半径
 * 都带 `Math.sin(phase …)` —— 也就是说同一份数据、同一个界面，**墙钟不同画出来的像素就不同**。
 * 出图要求逐字节可复现，所以在 harness 这一侧把时间钉死：相位恒为 0，渲染参数一个没动
 * （归档星 alpha 0.52、星核颜色/半径都照旧），只是让「哪一帧」这件事不再随机。
 * 假数据的时间基准也用它，freshness 的算法与实测值完全不变。
 */
const FIXED_NOW = Date.UTC(2026, 9, 8, 12, 0, 0)
/** 冻结的 Date：沙箱里 `Date.now()` 恒为 FIXED_NOW，`new Date()` 也落在同一时刻。 */
const FrozenDate = class extends Date {
  constructor(...a) { super(...(a.length ? a : [FIXED_NOW])) }
  static now() { return FIXED_NOW }
}

// ════════════════════════════════════════════════════════════════════════════
// 迷你 react：hooks 按调用序存，effect 带依赖比对；setState 让调和循环再跑一轮。
// ════════════════════════════════════════════════════════════════════════════
function makeReact(nodeFactory = makeFakeNode) {
  const stateStore = new Map()
  const effectStore = new Map()
  const refStore = new Map()
  // useMemo / useCallback 必须**真的记住**（按 hook 路径 + 依赖比对）。
  // 原先写成「直接返回入参」：于是每次渲染 `useCallback` 都给出新函数 → 依赖它的 effect
  // 每次都重跑 → load() 每次都 setState → `settle` 永远不收敛。待办看板（右栏页签）就是
  // 被这一点挡在预览之外的（`test/_client-vm-harness.mjs` 在 2.15.0 已经改成记住，
  // 这份内联 runtime 当时没跟着改）。真实 React 是记住的 —— 这里是量具向真实语义看齐，
  // 不是给被测代码开后门。
  const memoStore = new Map()
  const nodeCache = new Map() // 宿主节点（canvas 之类）按渲染路径复用，避免 ref 反复换对象
  let n = 0
  let dirty = false
  let pending = []
  // hook 的键 = 「当前组件路径 + 该组件内第几个 hook」。原先只有全局序号（`n++`）：
  // 任何一个组件**多一个 useState**，它后面所有组件的状态就整体错位，上一屏的 state
  // 会被下一屏读到。2.12.0 实测过：Section 加了一个 useState 之后，星图那头把别的
  // 状态当成 `data`，报 `Cannot read properties of undefined (reading 'filter')`。
  let hookCtx = 'root'
  const hookKey = () => hookCtx + '#' + (n++)

  const depsEqual = (a, b) => {
    if (!a || !b || a.length !== b.length) return false
    return a.every((v, k) => v === b[k])
  }

  const api = {
    // `props.children` 是 React 的语义，宿主的 `h()` 也一样：组件里想拿到「调用方塞进来的
    // 内容」只有这一个入口（`Confirm` 的正文就是靠它）。早先的假 runtime 只把子节点挂在
    // 返回的 `element.children` 上，于是任何用 `props.children` 的组件在这里都渲染成空 ——
    // 不是组件写错了，是假 runtime 少了 React 的这一半。这里补齐。
    createElement: (type, props, ...children) => {
      const p = props || {}
      if (children.length === 1) p.children = children[0]
      else if (children.length > 1) p.children = children
      return { type, props: p, children }
    },
    useState(init) {
      const i = hookKey()
      if (!stateStore.has(i)) stateStore.set(i, typeof init === 'function' ? init() : init)
      const set = (v) => {
        const cur = stateStore.get(i)
        const nv = typeof v === 'function' ? v(cur) : v
        if (nv !== cur) { stateStore.set(i, nv); dirty = true }
      }
      return [stateStore.get(i), set]
    },
    useEffect(fn, deps) { pending.push({ i: hookKey(), fn, deps }) },
    useMemo: (fn, deps) => {
      const i = hookKey()
      const prev = memoStore.get(i)
      if (prev && !deps && !prev.deps) return prev.value
      if (prev && depsEqual(prev.deps, deps)) return prev.value
      const value = fn()
      memoStore.set(i, { deps: deps || null, value })
      return value
    },
    useCallback: (fn, deps) => {
      const i = hookKey()
      const prev = memoStore.get(i)
      if (prev && !deps && !prev.deps) return prev.value
      if (prev && depsEqual(prev.deps, deps)) return prev.value
      memoStore.set(i, { deps: deps || null, value: fn })
      return fn
    },
    // ref 必须跨渲染保持同一个对象（真实 react 语义）：星图的 visBox/drawBox 靠它传状态
    useRef(init) {
      const i = hookKey()
      if (!refStore.has(i)) refStore.set(i, { current: init })
      return refStore.get(i)
    },
    Fragment: 'Fragment',
  }

  function flattenKids(arr) {
    const out = []
    for (const x of arr) {
      if (Array.isArray(x)) out.push(...flattenKids(x))
      else out.push(x)
    }
    return out
  }

  function expand(el, path) {
    if (el === null || el === undefined || el === false || el === true) return el
    if (typeof el !== 'object') return el
    if (Array.isArray(el)) return el.map((x, i) => expand(x, path + '.' + i))
    if (typeof el.type === 'function') {
      // 进组件前把「当前路径」交给 hook 存储：同一个组件实例跨渲染拿到同一批状态槽，
      // 不同实例（列表里的每张卡）各自独立 —— 与真实 React 的语义一致。
      const prev = hookCtx
      hookCtx = path
      try {
        return expand(el.type(el.props || {}), path)
      } finally {
        hookCtx = prev
      }
    }
    const props = el.props || {}
    // 宿主元素：有 ref 就给一个稳定的假节点（canvas 需要 getContext / getBoundingClientRect）
    if (typeof props.ref === 'function') {
      if (!nodeCache.has(path)) nodeCache.set(path, nodeFactory())
      props.ref(nodeCache.get(path))
    }
    const kids = flattenKids(el.children || []).filter((k) => k !== null && k !== undefined && k !== false && k !== true)
    return { type: el.type, props, children: kids.map((k, i) => expand(k, path + '.' + i)) }
  }

  function runEffects() {
    const list = pending
    pending = []
    for (const e of list) {
      const prev = effectStore.get(e.i)
      const changed = !prev || !e.deps || !prev.deps || e.deps.length !== prev.deps.length ||
        e.deps.some((d, k) => d !== prev.deps[k])
      if (!changed) continue
      if (prev && typeof prev.cleanup === 'function') prev.cleanup()
      const cleanup = e.fn()
      effectStore.set(e.i, { deps: e.deps, cleanup })
    }
  }

  const rafQueue = []
  const flushRaf = () => {
    const q = rafQueue.splice(0, rafQueue.length)
    for (const fn of q) fn(FIXED_NOW)
  }

  /** 反复「渲染 → 跑 effect → 让 promise 落地」，直到没有新的 setState。 */
  async function settle(comp, props, maxPasses = 40) {
    let tree = null
    for (let k = 0; k < maxPasses; k++) {
      dirty = false
      n = 0
      pending = []
      tree = expand(comp(props), 'root')
      runEffects()
      await new Promise((r) => setTimeout(r, 0))
      await new Promise((r) => setTimeout(r, 0))
      if (!dirty) return tree
    }
    throw new Error('settle 未收敛（组件一直在 setState）')
  }

  return {
    api, settle, flushRaf, nodeCache, stateStore,
    requestAnimationFrame: (fn) => { rafQueue.push(fn); return rafQueue.length },
    cancelAnimationFrame: () => {},
  }
}

// ════════════════════════════════════════════════════════════════════════════
// 假 DOM / 假 remote
// ════════════════════════════════════════════════════════════════════════════
function make2dCtx() {
  const ctx = {
    arcs: [], renders: 0, rects: 0,
    globalAlpha: 1, fillStyle: '', strokeStyle: '', lineWidth: 1,
    setTransform() { ctx.renders++ }, beginPath() {}, moveTo() {}, lineTo() {},
    stroke() {}, fill() {}, fillRect() { ctx.rects++ }, clearRect() {},
    createLinearGradient() { return { addColorStop() {} } },
    createRadialGradient() { return { addColorStop() {} } },
    arc(x, y, r) { ctx.arcs.push({ x, y, r, render: ctx.renders, alpha: ctx.globalAlpha, fill: String(ctx.fillStyle), stroke: String(ctx.strokeStyle) }) },
  }
  return ctx
}

function makeFakeNode() {
  const node = {
    width: 0, height: 0, ctx2d: null,
    // webgl 返回 null → 走 canvas2d 兜底，这样每一次 arc 都能被记录
    getContext(kind) {
      if (kind === 'webgl') return null
      if (!node.ctx2d) node.ctx2d = make2dCtx()
      return node.ctx2d
    },
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 940, height: 520, right: 940, bottom: 520 }),
    addEventListener() {}, removeEventListener() {},
  }
  return node
}

/** 假 WebGL：让主路径（不是兜底）也被真跑一遍，并记录 shader 源码与顶点数据。 */
function makeFakeGl() {
  const gl = {
    _shaders: [], _bufferData: [], _draws: 0,
    createShader: (t) => ({ type: t, src: '' }),
    shaderSource: (s, src) => { s.src = src; gl._shaders.push(s) },
    compileShader() {}, getShaderParameter: () => true, getShaderInfoLog: () => '',
    createProgram: () => ({}), attachShader() {}, linkProgram() {},
    getProgramParameter: () => true, getProgramInfoLog: () => '',
    getAttribLocation: () => 0, getUniformLocation: () => ({}),
    createBuffer: () => ({}), bindBuffer() {},
    bufferData: (target, data) => { gl._bufferData.push(data ? Array.from(data) : []) },
    enableVertexAttribArray() {}, vertexAttribPointer() {}, drawArrays() { gl._draws++ },
    disable() {}, enable() {}, blendFunc() {}, useProgram() {},
    uniform1f() {}, uniform2f() {}, viewport() {},
    deleteBuffer() {}, deleteProgram() {}, getExtension: () => null,
    ARRAY_BUFFER: 34962, STATIC_DRAW: 35044, DYNAMIC_DRAW: 35048, FLOAT: 5126,
    TRIANGLES: 4, LINES: 1, SRC_ALPHA: 770, ONE: 1, BLEND: 3042,
    VERTEX_SHADER: 35633, FRAGMENT_SHADER: 35632, COMPILE_STATUS: 35713, LINK_STATUS: 35714,
  }
  return gl
}

function makeGlNode() {
  const gl = makeFakeGl()
  return {
    gl,
    width: 0, height: 0,
    getContext: (kind) => (kind === 'webgl' ? gl : null),
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 940, height: 520, right: 940, bottom: 520 }),
    addEventListener() {}, removeEventListener() {},
  }
}

/** 把 uploadStars 写进 GPU 的顶点摊平：每个顶点 13 个 float。 */
function parseVerts(gl) {
  const out = []
  for (const arr of gl._bufferData) {
    if (!arr.length || arr.length % 13 !== 0) continue
    for (let i = 0; i < arr.length; i += 13) {
      out.push({
        cx: arr[i + 2], cy: arr[i + 3], r: arr[i + 4], a: arr[i + 8],
        fresh: arr[i + 10], idx: arr[i + 11], birth: arr[i + 12],
      })
    }
  }
  return out
}

/**
 * 设置快照的默认值（宿主 2.25.0 起 `getSettings()` 必带 `external` 与 `externalDiagnostics`）。
 * 抽成函数是因为 `setSettings` 里也要一份 —— 两处各写一遍就会漂成「读得到、写不回」。
 */
function DEFAULT_SETTINGS() {
  return {
    limits: {}, pendingLimits: {}, restartRequired: false,
    reserved: ['memory.md', 'session-log.md'], reservedExtra: [],
    ui: { entry: 'both', sidebarEntry: true },
    external: { enabled: 0, prefixes: ['project_', 'reference_'], tags: [], include: [], exclude: [], port: 7461, pollSeconds: 45 },
    externalDiagnostics: [],
    // 3.1.0：跨设备同步的两项配置与它们的诊断（宿主 `readSettingsSnapshot` 同形）。
    // 默认「没配过」—— 于是既有断言只看得到「还没跑过」那一版空态。
    sync: { host: '', remotePath: '' },
    syncDiagnostics: [],
  }
}

function makeMemoryRemote(active, archived, raw) {
  const st = {
    active: active.map((x) => ({ ...x })), archived: archived.map((x) => ({ ...x })),
    calls: [], raw: { ...(raw || {}) },
    audit: null, cand: null, settings: null, update: null,
    // 2.25.0：外部访问（读侧）的运行状态。默认「关着 + 没导出过」——
    // 既有断言（界面快照）因此只看得到那张卡在关闭态的样子。
    externalStatus: null,
    // 「彻底删除」的拒绝分支开关（模拟宿主发现代次对不上）
    refuseDelete: false,
  }
  return {
    st,
    // 2.30.0：后端在 listFiles 里给出 exposedBy（白名单去向）。mock 照同样的优先级算一份，
    // 这样界面拿到的是「后端说什么」，而不是自己再算一遍 —— 被测的正是「前端零判据」。
    listFiles() {
      st.calls.push(['listFiles'])
      // 与 DEFAULT_EXTERNAL 同形：没拿到设置时后端也会按默认白名单（project_ + reference_）判。
      const ext = (st.settings && st.settings.external) || { enabled: 0, prefixes: ['project_', 'reference_'], tags: [], include: [], exclude: [] }
      const lower = (s) => String(s).toLowerCase()
      const ex = (ext.exclude || []).map(lower)
      const inc = (ext.include || []).map(lower)
      return Promise.resolve(st.active.map((f) => {
        const name = String((f && f.file) || '')
        const low = name.toLowerCase()
        let exposedBy = 'none'
        if (ex.indexOf(low) >= 0) exposedBy = 'exclude'
        else if (inc.indexOf(low) >= 0) exposedBy = 'include'
        else if ((ext.prefixes || []).some((p) => low.startsWith(lower(p)))) exposedBy = 'prefix'
        else {
          const own = (Array.isArray(f && f.tags) ? f.tags : []).map(lower)
          if (own.length && (ext.tags || []).some((x) => own.indexOf(lower(x)) >= 0)) exposedBy = 'tag'
        }
        return Object.assign({}, f, { exposedBy })
      }))
    },
    listArchived() {
      st.calls.push(['listArchived'])
      return Promise.resolve({ count: st.archived.length, files: st.archived })
    },
    audit() {
      st.calls.push(['audit'])
      return Promise.resolve(st.audit || {
        dir: '/tmp/memory', fileCount: 0, skipped: [], archivedCount: 0, indexEntries: 0, problems: 0,
        dangling: [], unlisted: [], typeMismatch: [], crlf: [], brokenLinks: [], archivedLinks: [],
        hashHazards: [], noFrontmatter: [], unreadable: [],
      })
    },
    archiveCandidates() {
      st.calls.push(['archiveCandidates'])
      return Promise.resolve(st.cand || { count: 0, candidates: [], autoArchive: 'report', thresholds: { project: 90, reference: 180, user: 365 } })
    },
    getSettings() {
      st.calls.push(['getSettings'])
      return Promise.resolve(st.settings || DEFAULT_SETTINGS())
    },
    // 2.26.0：外部来件的总览与两个动作。默认空列表 —— 既有断言（界面快照）因此只看得到空态。
    externalSubmissions() {
      st.calls.push(['externalSubmissions'])
      return Promise.resolve(st.submissions || { pending: 0, items: [], scanError: '', reports: [] })
    },
    intakeApprove(id) {
      st.calls.push(['intakeApprove', id])
      return Promise.resolve({ ok: true, action: 'create', targetFile: 'project_new.md' })
    },
    intakeReject(id, reason) {
      st.calls.push(['intakeReject', id, reason])
      return Promise.resolve({ ok: true, id })
    },
    // 2.25.0：外部访问的运行状态（只读）。默认关闭、没有导出过、端点没起来。
    externalStatus() {
      st.calls.push(['externalStatus'])
      return Promise.resolve(st.externalStatus || {
        enabled: 0, mirrorDir: '/tmp/.sage-mem/mirror', exposed: 0, exposedNames: [],
        lastExportAt: 0, lastOk: true, written: 0, unchanged: 0, deleted: 0, indexed: false,
        errors: [], pollSeconds: 45, watcher: { ok: false, reason: '未启动' },
        endpoint: { listening: false, port: 0, url: '', since: 0, error: '' },
      })
    },
    // 更新检查：默认「没有新版」，所以不进面板也不会让任何既有断言多出一条横幅
    checkUpdate() {
      st.calls.push(['checkUpdate'])
      return Promise.resolve(st.update || {
        current: '0.0.0', latest: null, updateAvailable: false, rateLimited: false,
        error: '', releasesUrl: 'https://github.com/gezi-wen/sage-mem/releases',
      })
    },
    // 1.7.0：注入调试账。默认「开关关着」= 空账，所以既有断言（抽屉两项、界面快照）
    // 一个都不受影响；要看调试视图的用例自己往 st.recallDebug 里喂数据。
    recallDebug() {
      st.calls.push(['recallDebug'])
      return Promise.resolve(st.recallDebug || { enabled: false, records: [] })
    },
    // 上锁 / 解锁：改的是 fixture 里的 locked，所以面板重取列表后状态保持得住
    setLocked(name, locked) {
      st.calls.push(['setLocked', name, locked])
      const hit = st.active.find((x) => x.file === name)
      if (hit) hit.locked = !!locked
      return Promise.resolve({ ok: true, file: name, locked: !!locked })
    },
    setSettings(patch) {
      st.calls.push(['setSettings', patch])
      const cur = st.settings || DEFAULT_SETTINGS()
      const next = JSON.parse(JSON.stringify(cur))
      if (patch && patch.limits) {
        next.pendingLimits = Object.assign({}, next.pendingLimits, patch.limits)
        next.restartRequired = true
      }
      if (patch && Array.isArray(patch.reserved)) {
        next.reservedExtra = patch.reserved.slice()
        next.reserved = ['memory.md', 'session-log.md'].concat(patch.reserved.map((x) => String(x).toLowerCase()))
        next.restartRequired = true
      }
      // 1.8.0 / 2.7.0：ui 是客户端行为，写进去但**不**把 restartRequired 抬成 true。
      // 与真宿主同一套迁移：entry 优先，旧 sidebarEntry 按 true→both / false→settings。
      if (patch && patch.ui) {
        const curEntry = next.ui && next.ui.entry ? next.ui.entry : 'both'
        const entry = typeof patch.ui.entry === 'string'
          ? patch.ui.entry
          : typeof patch.ui.sidebarEntry === 'boolean'
            ? (patch.ui.sidebarEntry ? 'both' : 'settings')
            : curEntry
        next.ui = { entry: entry, sidebarEntry: entry !== 'settings' }
      }
      // 2.25.0：external 是**现读现用**的一层（挂载层每轮重读），所以写进去但同样不抬
      // restartRequired；合并语义与宿主一致 —— 只覆盖这次给出的键。
      if (patch && patch.external) {
        next.external = Object.assign({}, next.external || DEFAULT_SETTINGS().external, patch.external)
      }
      // 3.1.0：sync 同样是**现读现用**的一层（`sync.run` 每次重新读设置），所以写进去、
      // 不抬 restartRequired；合并语义与宿主一致 —— 只覆盖这次给出的键。
      if (patch && patch.sync) {
        next.sync = Object.assign({}, next.sync || DEFAULT_SETTINGS().sync, patch.sync)
      }
      st.settings = next
      const forced = !!(patch && (patch.limits || Array.isArray(patch.reserved)))
      return Promise.resolve({ ok: true, settings: next, restartRequired: forced ? true : !!next.restartRequired })
    },
    readRaw(name) {
      st.calls.push(['readRaw', name])
      if (!(name in st.raw)) return Promise.reject(new Error('ENOENT: no such file or directory: ' + name))
      return Promise.resolve({ name, content: st.raw[name] })
    },
    writeRaw(name, content, opts) {
      // 原样记录交回来的内容：测试要比对「逐字节一致」
      st.calls.push(['writeRaw', name, content, opts])
      // 2.1.10（Q10）：与真宿主同一条 createIfAbsent 语义 —— 已有文件绝不覆盖，
      // 明确回 already_exists（面板据此提示「已存在」）。旧协议（不带 opts）照旧覆盖。
      if (opts && opts.create === true && name in st.raw) {
        return Promise.resolve({ ok: false, code: 'already_exists', file: name })
      }
      st.raw[name] = content
      return Promise.resolve({ ok: true, file: name })
    },
    readArchived(name) {
      st.calls.push(['readArchived', name])
      if (!(name in st.raw)) return Promise.reject(new Error('sage-mem: archived file not found: ' + name))
      return Promise.resolve({ name, content: st.raw[name] })
    },
    writeArchived(name, content) {
      // 原样记录交回来的内容：测试要比对「一字不差」
      st.calls.push(['writeArchived', name, content])
      st.raw[name] = content
      return Promise.resolve({ ok: true, file: name })
    },
    archive(name, reason) {
      st.calls.push(['archive', name, reason])
      const i = st.active.findIndex((x) => x.file === name)
      if (i < 0) return Promise.resolve({ ok: false, error: 'sage-mem: file not found: ' + name })
      const [it] = st.active.splice(i, 1)
      st.archived.unshift({ ...it, archivedAt: '2026-10-08 21:00', archivedReason: reason || '手动归档', revision: '0123456789abcdef@sha256:fedcba987654' })
      return Promise.resolve({ ok: true, file: name })
    },
    restore(name) {
      st.calls.push(['restore', name])
      const i = st.archived.findIndex((x) => x.file === name)
      if (i < 0) return Promise.resolve({ ok: false, error: 'sage-mem: not archived: ' + name })
      const [it] = st.archived.splice(i, 1)
      const rest = { ...it }
      delete rest.archivedAt
      delete rest.archivedReason
      delete rest.revision
      st.active.unshift(rest)
      return Promise.resolve({ ok: true, file: name })
    },
    // v1.1.0：彻底删除（不可恢复）。第二、第三个参数是身份判据 —— 真宿主会拿它们核对
    // 「要删的是不是用户确认过的那一版」（2.1.6 起 archivedAt 是展示时间、revision 是内容身份），
    // 这里只记录、并对拒绝分支留一个开关。
    deleteArchived(name, archivedAt, revision) {
      st.calls.push(['deleteArchived', name, archivedAt, revision])
      if (st.refuseDelete) {
        return Promise.resolve({ ok: false, error: 'sage-mem: ' + name + ' 在确认之后被换成了另一版，本次一个字节都没删 —— 请刷新列表再看一眼。' })
      }
      const i = st.archived.findIndex((x) => x.file === name)
      if (i < 0) return Promise.resolve({ ok: false, error: 'sage-mem: not archived: ' + name })
      st.archived.splice(i, 1)
      return Promise.resolve({ ok: true, file: name })
    },
    // 活跃记忆的「删除」（不是彻底删除归档件）：真宿主是 memory.deleteFile，直接抹掉这个文件。
    // 之前 fixture 里没有它，所以「删除」那条两段式确认一直没人验（2.5.0 补上）。
    deleteFile(name, opts) {
      st.calls.push(['deleteFile', name, opts])
      const i = st.active.findIndex((x) => x.file === name)
      if (i < 0) return Promise.resolve({ ok: false, error: 'sage-mem: file not found: ' + name })
      if (st.refuseActiveDelete) {
        return Promise.resolve({ ok: false, code: 'stale_revision', error: 'sage-mem: 文件在确认之后被改过，没有删除' })
      }
      st.active.splice(i, 1)
      return Promise.resolve({ ok: true, file: name })
    },
    readFile() { return Promise.resolve({ content: '# x' }) },
  }
}

function makeAutodreamRemote() {
  const st = {
    calls: [],
    // 'ignoreAutoArchive' = 模拟「setConfig 静默忽略了这次改动、值没变」那条路
    ignoreAutoArchive: false,
    config: {
      enabled: true, trigger: 'manual', apply: false, source: 'memory',
      autoArchive: 'report', provider: '', model: '',
      // 自动归档的三个阈值（天）—— v0.9.9 起在「自动归档」页签里可改
      archiveAfterDaysProject: 90, archiveAfterDaysReference: 180, archiveAfterDaysUser: 365,
    },
  }
  return {
    st,
    status() {
      st.calls.push(['status'])
      return Promise.resolve({ running: false, phase: '', config: { ...st.config }, route: null })
    },
    getConfig() {
      st.calls.push(['getConfig'])
      return Promise.resolve({ config: { ...st.config }, route: null })
    },
    setConfig(p) {
      st.calls.push(['setConfig', p])
      if (!st.ignoreAutoArchive) Object.assign(st.config, p)
      return Promise.resolve({ config: { ...st.config } })
    },
    listReports() { return Promise.resolve([]) },
    listSnapshots() { return Promise.resolve([]) },
    listRuns() { return Promise.resolve([]) },
    listModels() { return Promise.resolve({ catalogAvailable: false, routes: [], note: '' }) },
    runNow() { return Promise.resolve({ ok: true }) },
    readReport() { return Promise.resolve({ content: '' }) },
    readDeclaration() { return Promise.resolve({ markdown: '' }) },
    rollback(p) { st.calls.push(['rollback', p]); return Promise.resolve({ ok: true }) },
  }
}

function makeStarmapRemote(mem, meta) {
  const st = { calls: [], reads: [] }
  const starOf = (f, archived) => {
    const m = meta[f.file] || {}
    const s = {
      file: f.file,
      kind: m.kind || 'special',
      title: m.title || f.file,
      desc: m.desc || '',
      bytes: f.size || 0,
      mtimeMs: m.mtimeMs || FIXED_NOW,
      archived: archived === true,
    }
    // 归档留痕只对归档星出现 —— 与宿主 listStars 的形状一致
    if (s.archived) { s.archivedAt = f.archivedAt; s.archivedReason = f.archivedReason; s.revision = f.revision }
    return s
  }
  return {
    st,
    // 星表直接从记忆 remote 的当前状态推导：归档/恢复之后星图跟着变，跟宿主一致
    listStars(includeArchived) {
      st.calls.push(includeArchived)
      const stars = mem.st.active.map((f) => starOf(f, false))
      if (includeArchived === true) stars.push(...mem.st.archived.map((f) => starOf(f, true)))
      return Promise.resolve({ count: stars.length, stars })
    },
    readFile(name) {
      st.reads.push(name)
      return Promise.resolve({ name, content: '# ' + name })
    },
  }
}

// ── 2.0.0 冲突面：假 conflict remote ────────────────────────────────────────
// 形状照冻结契约（也是宿主 manifest 的形状）：item 12 个字段，read 的 record 再加
// 两份正文。`fail` 让每个动作都能按码失败（stale_version / write_denied / unsupported
// 的「出路」文案要靠它验）；`listPending` 用来钉加载态。
//
// 3.0.0 追加三件事，都只加不改（additive 契约）：
//   - `origin` / `host` / `remotePath`：跨设备那几条的「谁造的 / 哪台机器 / 远端路径」；
//   - 第一条是 `origin:'sync'`（新的「跨设备差异」卡只认它）；
//   - 第二条是 `origin:'autodream'`，第三条**故意不写 origin** —— 老记录按 `'manual'`
//     处理，两条都不许出现在那张卡里（U1 / U2 的反向对照就靠这两条）。
const CONFLICT_ITEMS = [
  {
    id: '20261027-aaaa1111', at: '2026-10-27 11:30', kind: 'contradiction', status: 'open',
    file: 'project_beta.md', otherFile: 'reference_gamma.md',
    note: '乙说项目还在跑，丙说已经停了', decision: '', decidedAt: '', appliedVersion: '',
    invalidatedFile: '', truncated: true,
    origin: 'sync', host: 'workstation', remotePath: '/srv/sage-mem/memory',
  },
  {
    id: '20261026-bbbb2222', at: '2026-10-26 09:10', kind: 'stale_version', status: 'open',
    file: 'user_alpha.md', otherFile: '', note: '写的时候盘上已经是新版',
    decision: '', decidedAt: '', appliedVersion: '', invalidatedFile: '', truncated: false,
    origin: 'autodream', host: '', remotePath: '',
  },
  {
    id: '20261025-cccc3333', at: '2026-10-25 20:00', kind: 'contradiction', status: 'resolved',
    file: 'feedback_old.md', otherFile: 'project_beta.md', note: '已裁决：旧说法作废',
    decision: 'invalidate', decidedAt: '2026-10-25 21:00', appliedVersion: 'v7',
    invalidatedFile: 'feedback_old.md', truncated: false,
  },
]
const CONFLICT_BODIES = {
  '20261027-aaaa1111': { incoming: '新说法：' + '甲'.repeat(2500), onDisk: '旧说法：' + '乙'.repeat(2500) },
  '20261026-bbbb2222': { incoming: '待写入的那一版正文（很短）', onDisk: '盘上现行正文（很短）' },
  '20261025-cccc3333': { incoming: '新说法正文', onDisk: '旧说法正文' },
}

/**
 * 3.0.0「跨设备差异」那张卡的**出图夹具**（只有 `emitPreview` 的 ⑫ 屏用）。
 *
 * 为什么不复用 `CONFLICT_ITEMS`：那一组是「库健康 → 冲突队列」的夹具，两条记录的正文
 * 各只有一行（5000 个重复字）。那张卡要证的是「两份正文摊开对照」，这张卡要证的是
 * **单栏 diff 流**——必须有上下文、有折叠、有一处 −/+，否则图上什么也看不出来。
 *
 * 两件事刻意写进夹具里：
 *   - 第二条是**折叠态**的第二个来源（两台机器各一条，`host` 不同）；
 *   - 正文里那两处差异只隔一行：既能看到「差异块」长什么样，也能看到块前 / 块后的 skip。
 */
const SYNC_PREVIEW_ITEMS = [
  {
    id: '20261205-sync0001', at: '2026-12-05 09:41', kind: 'external_change', status: 'open',
    file: 'project_beta.md', otherFile: '', note: '跨设备同步：两侧都改过',
    decision: '', decidedAt: '', appliedVersion: '', invalidatedFile: '', truncated: false,
    origin: 'sync', host: 'workstation', remotePath: '/srv/sage-mem/memory',
  },
  {
    id: '20261205-sync0002', at: '2026-12-05 10:02', kind: 'external_change', status: 'open',
    file: 'reference_gamma.md', otherFile: '', note: '跨设备同步：两边各自新建了这个文件',
    decision: '', decidedAt: '', appliedVersion: '', invalidatedFile: '', truncated: false,
    origin: 'sync', host: 'laptop', remotePath: '/srv/sage-mem/memory',
  },
]
const SYNC_PREVIEW_BODIES = {
  '20261205-sync0001': {
    // a = 本地（onDisk）、b = 远端（incoming）；差两处、只隔一行。
    onDisk: [
      '---', 'name: project-beta', 'description: 乙项目进度', '---', '',
      '# 乙项目', '',
      '- 阶段：联调',
      '- 截止：2026-12-20',
      '- 部署：staging',
      '- 负责人：维护者',
      '- 备注：等遥感数据',
      '- 依赖：Prithvi-EO-2.0',
      '- 风险：标注人力',
      '- 下一步：写报告',
      '- 归档：否',
    ].join('\n'),
    incoming: [
      '---', 'name: project-beta', 'description: 乙项目进度', '---', '',
      '# 乙项目', '',
      '- 阶段：联调（12-04 起）',
      '- 截止：2026-12-20',
      '- 部署：prod',
      '- 负责人：维护者',
      '- 备注：等遥感数据',
      '- 依赖：Prithvi-EO-2.0',
      '- 风险：标注人力',
      '- 下一步：写报告',
      '- 归档：否',
    ].join('\n'),
  },
  // 第二条不展开，只作「列表里不止一条」的对照；正文给空串即可（不会去读）。
  '20261205-sync0002': { onDisk: '', incoming: '' },
}

/**
 * 3.1.0「跨设备同步」卡的**出图夹具**（只有 `emitPreview` 的 ⑫ 屏用它）。
 *
 * 报告是 markdown、面板原样放进等宽 `<pre>`（不解析），所以这段要写得**像真报告**但**短**：
 * ⑫ 屏现在是整页外部访问，再叠一份 30 行的报告，图会长得没法看。
 * 内容取自宿主 `renderCheckReport` 的真实结构（标题 / 远端 / 计数 / 一节差异），不编字段。
 */
const SYNC_PANEL_CHECK_REPORT = [
  '# 跨设备同步 · 检查报告 · 2026-12-05 22:40',
  '',
  '- 远端：`my-server` 的 `~/sage-mem/memory`',
  '- 本地 27 个参与比对，远端 25 个',
  '- 差异 3 个：本地新 1 / 远端新 1 / 两侧都动过 1',
  '',
  '## 两侧都动过（1）',
  '',
  '> 这两个文件**不互相覆盖**：远端那份正文已取回并存成冲突记录，到「跨设备差异」里裁决。',
  '',
  '- `project_beta.md`',
].join('\n')

function makeConflictRemote(cfg) {
  const c = cfg || {}
  const st = {
    calls: [],
    items: (c.items || []).map((x) => ({ ...x })),
    broken: c.broken || [],
    ignored: c.ignored || [],
    records: Object.assign({}, c.records || {}),
    warnings: c.warnings || [],
    // action → 失败码（模拟宿主返回 {ok:false, code} 而不是抛）
    fail: Object.assign({}, c.fail || {}),
    // 永不落地的 list（钉加载态）
    listPending: c.listPending === true,
  }
  const itemOf = (id) => st.items.find((x) => x.id === id)
  const counts = () => ({
    open: st.items.filter((x) => x.status === 'open').length,
    total: st.items.length,
  })
  // ⚠️ 真宿主的 typert remote 传输层会把返回值包成 `{ok:true, value:<方法返回值>}`。
  // 假 remote 必须照这个形状返回，否则渲染测试会绕开 `unwrap` —— 2026-10-27 真机就是
  // 这样漏掉的：面板把信封当 payload 读，队列永远渲染 0 条，而 445 条渲染断言全绿。
  const env = (v) => Promise.resolve({ ok: true, value: v })
  const failed = (action) => (st.fail[action]
    ? env({ ok: false, code: st.fail[action], error: 'fake host: ' + st.fail[action] })
    : null)
  return {
    st,
    list() {
      st.calls.push(['list'])
      if (st.listPending) return new Promise(() => {})
      const bad = failed('list')
      if (bad) return bad
      return env({
        ok: true,
        items: st.items.map((x) => ({ ...x })),
        broken: st.broken.slice(),
        ignored: st.ignored.slice(),
        counts: counts(),
      })
    },
    read(opts) {
      st.calls.push(['read', opts])
      const bad = failed('read')
      if (bad) return bad
      const it = itemOf(opts && opts.id)
      if (!it) return env({ ok: false, code: 'missing', error: 'no such record' })
      return env({
        ok: true,
        record: Object.assign({}, it, st.records[opts.id] || { incoming: '', onDisk: '' }),
        warnings: st.warnings.slice(),
      })
    },
    invalidate(opts) {
      st.calls.push(['invalidate', opts])
      const bad = failed('invalidate')
      if (bad) return bad
      const it = itemOf(opts && opts.id)
      if (!it) return env({ ok: false, code: 'missing', error: 'no such record' })
      const file = (opts && opts.file) || it.file
      it.status = 'resolved'
      it.decision = 'invalidate'
      it.decidedAt = '2026-10-27 12:00'
      it.appliedVersion = 'v5'
      it.invalidatedFile = file
      return env({
        ok: true,
        record: Object.assign({}, it),
        wrote: { file, invalidAt: '2026-10-27T12:00:00+08:00', version: 'v5' },
      })
    },
    dismiss(opts) {
      st.calls.push(['dismiss', opts])
      const bad = failed('dismiss')
      if (bad) return bad
      const it = itemOf(opts && opts.id)
      if (!it) return env({ ok: false, code: 'missing', error: 'no such record' })
      it.status = 'dismissed'
      it.decision = 'dismiss'
      it.decidedAt = '2026-10-27 12:05'
      return env({ ok: true, record: Object.assign({}, it) })
    },
    undo(opts) {
      st.calls.push(['undo', opts])
      const bad = failed('undo')
      if (bad) return bad
      const it = itemOf(opts && opts.id)
      if (!it) return env({ ok: false, code: 'missing', error: 'no such record' })
      const file = it.invalidatedFile || it.file
      it.status = 'dismissed'
      it.decision = ''
      it.decidedAt = ''
      it.appliedVersion = ''
      it.invalidatedFile = ''
      return env({ ok: true, record: Object.assign({}, it), cleared: { file } })
    },
    removeRecord(opts) {
      st.calls.push(['removeRecord', opts])
      const bad = failed('remove')
      if (bad) return bad
      const i = st.items.findIndex((x) => x.id === (opts && opts.id))
      if (i < 0) return env({ ok: false, code: 'missing', error: 'no such record' })
      st.items.splice(i, 1)
      return env({ ok: true })
    },
    /**
     * 3.0.0：跨设备裁决。**只记录参数并把记录标成 resolved** —— 真宿主会推 / 写文件，
     * 这里要证的是「按钮点得动、参数对、列表跟着刷新」这三件事。
     *
     * `wrote` 按三个动作的真实语义给：`local` 写远端、`remote` 写本地、`manual` 一个字节都不写。
     * 方向不给对，界面就没法靠它区分「写了」与「没写」（client/20-codecs.js 的校验也认这三个值）。
     */
    applyResolution(opts) {
      st.calls.push(['applyResolution', opts])
      const bad = failed('applyResolution')
      if (bad) return bad
      const it = itemOf(opts && opts.id)
      if (!it) return env({ ok: false, code: 'missing', error: 'no such record' })
      const choice = String((opts && opts.choice) || '')
      it.status = 'resolved'
      it.decision = choice
      it.decidedAt = '2026-12-05 16:40'
      return env({
        ok: true,
        choice,
        wrote: choice === 'local' ? 'remote' : (choice === 'remote' ? 'local' : 'none'),
        baseUpdated: choice !== 'manual',
        status: 'resolved',
        recordId: it.id,
      })
    },
  }
}

/**
 * 3.1.0：跨设备同步面（`sync.devices` / `sync.run`）。
 *
 * 两条量具纪律：
 *   - 返回值照真宿主包一层 `{ok:true, value}`（与 `makeConflictRemote` 同一条理由：不包的话
 *     渲染测试会绕开 `unwrap`，「面板把信封当 payload 读」这类错就永远看不见）；
 *   - `queue` 是**下一次 run 回什么**的队列：推送那道「首次要人点头」的门只能是**第二次调用
 *     才放行**，不给队列就没法验「第一次 apply:false / 第二次 confirm+apply」。
 */
function makeSyncRemote(cfg) {
  const c = cfg || {}
  const st = {
    calls: [],
    // 默认「两台机器，一在线一离线」：chip 的两种状态在一屏里都看得到。
    devices: c.devices || {
      ok: true,
      available: true,
      devices: [
        { host: 'my-server', dnsName: 'my-server.tailnet.ts.net', ips: ['100.64.0.2'], os: 'linux', online: true },
        { host: 'laptop', dnsName: 'laptop.tailnet.ts.net', ips: ['100.64.0.3'], os: 'windows', online: false },
      ],
    },
    queue: (c.queue || []).slice(),
    // 「永不落地」的 run：钉住进行中的按钮态与进度文案
    pending: c.pending === true,
  }
  const env = (v) => Promise.resolve({ ok: true, value: v })
  const defaultReply = (opts) => {
    const action = String((opts && opts.action) || 'check')
    const apply = !!opts && opts.apply === true
    return {
      ok: true,
      action: action,
      applied: apply,
      report: '# 跨设备同步 · ' + action + (apply ? '（已执行）' : '（预演）') + '\n\n'
        + '- 远端：`my-server` 的 `~/sage-mem/memory`\n',
    }
  }
  return {
    st,
    devices() {
      st.calls.push(['devices'])
      return env(st.devices)
    },
    run(opts) {
      st.calls.push(['run', opts])
      if (st.pending) return new Promise(() => {})
      const next = st.queue.length > 0 ? st.queue.shift() : null
      return env(next || defaultReply(opts))
    },
  }
}

/**
 * 2.6.0：复制提示词的两件量具。
 *
 * - `fakeClip.calls` 记下 `navigator.clipboard.writeText` 真收到了什么（断言的是**内容**，
 *   不是「调用过」）；`mode='reject'` 模拟浏览器不给写，用来验兜底模态。
 * - `fakeTimers` 收下 10 秒自动收条的计时器：测试自己触发，不让进程多活 10 秒。
 */
const FAKE_TOAST_TIMER_ID = 90001
const fakeTimers = []
const fakeClip = {
  calls: [],
  mode: 'ok',
  navigator: {
    clipboard: {
      writeText(v) {
        fakeClip.calls.push(v)
        return fakeClip.mode === 'ok' ? Promise.resolve() : Promise.reject(new Error('clipboard denied'))
      },
    },
  },
}

const fakeDoc = {
  hidden: false,
  _created: [],  // 星图按 body 上的 data-ds-dark-theme 判主题（与宿主的挂钩一致），所以假 document
  // 也得有 body —— 否则主题 effect 会第一句就短路，两档色板永远测不到。
  // 默认不挂属性 = 浅色档；用例里手动 setAttribute 模拟宿主切主题。
  body: {
    _attrs: {},
    hasAttribute(k) { return Object.prototype.hasOwnProperty.call(this._attrs, String(k)) },
    setAttribute(k) { this._attrs[String(k)] = '' },
    removeAttribute(k) { delete this._attrs[String(k)] },
  },
  // 文档级监听按类型记账：抽屉的「点外部 / Esc 关闭」只有真的挂上监听才可能被断言到，
  // 也才能断言「关着时一个监听都不挂」（否则点外部关闭就会变成点哪儿都没反应）。
  _listeners: {},
  addEventListener(type, fn) {
    const k = String(type)
    fakeDoc._listeners[k] = fakeDoc._listeners[k] || []
    fakeDoc._listeners[k].push(fn)
  },
  removeEventListener(type, fn) {
    const a = fakeDoc._listeners[String(type)] || []
    const i = a.indexOf(fn)
    if (i >= 0) a.splice(i, 1)
  },
  /** 测试用：模拟一次文档级事件（点外部 / 按 Esc）。 */
  fire(type, ev) {
    const a = (fakeDoc._listeners[String(type)] || []).slice()
    a.forEach((fn) => fn(ev || {}))
    return a.length
  },
  listenerCount(type) { return (fakeDoc._listeners[String(type)] || []).length },
  querySelector() { return null },
  createElement() { const el = { dataset: {}, style: {}, textContent: '' }; fakeDoc._created.push(el); return el },
  head: { appendChild() {} },
}
const capturedCss = []

/** 假 MutationObserver：只记回调与断连，用例里手动触发一次模拟「宿主切主题」。 */
const fakeObservers = []
class FakeMutationObserver {
  constructor(cb) { this.cb = cb; fakeObservers.push(this) }
  observe() {}
  disconnect() { const i = fakeObservers.indexOf(this); if (i >= 0) fakeObservers.splice(i, 1) }
}

/**
 * 2.1.0：只做真宿主那一件事的假 locale —— 收下插件 register 的 {zh, en}，bind 时返回 en。
 *
 * 为什么需要它：字典键集 / 「en 无中日韩字符」只能证明**数据**对；这两屏是否有
 * 真的还有写死的文案，只有在 en 绑定下渲染一次才看得见（1.9.0 的 pilot 就是这么验的）。
 */
function makeEnLocale() {
  let dicts = null
  return {
    register: (ns, d) => { dicts = d; return () => {} },
    bind: (ns) => (key, params) => {
      const tpl = dicts && Object.prototype.hasOwnProperty.call(dicts.en, key) ? dicts.en[key] : key
      const text = String(tpl)
      return params
        ? text.replace(/\{(\w+)\}/g, (m, n) => (Object.prototype.hasOwnProperty.call(params, n) ? String(params[n]) : m))
        : text
    },
  }
}

async function loadClient(rt, remotes) {
  const code = readFileSync(CLIENT, 'utf8')
  let loaded = null
  // 2.6.0：复制提示词的两件量具 —— 剪贴板调用记录（真收到什么）与被拦下的 10s 计时器。
  // 10s 的自动收条不在测试里真等：拦下来自己触发，既证明「排了 10 秒」也不让进程多活 10 秒。
  fakeClip.calls.length = 0
  fakeClip.mode = 'ok'
  fakeTimers.length = 0
  // 每个运行时都从一份干净的 document 记录开始：监听表与注入记录不许跨运行时串。
  // （--preview 会先跑好几遍渲染，若不清，section 14 那句「关着时不挂监听」就会拿到
  //   上一轮残留的监听 —— 那是量具的脏，不是产品的错。）
  fakeDoc._listeners = {}
  fakeDoc._created = []
  const sandbox = {
    window: {
      __ModuleLoader__: { load: (def) => { loaded = def } },
      requestAnimationFrame: rt.requestAnimationFrame,
      cancelAnimationFrame: rt.cancelAnimationFrame,
    },
    document: fakeDoc,
    navigator: fakeClip.navigator,
    MutationObserver: FakeMutationObserver,
    console: { log() {}, warn() {}, error() {} },
    setTimeout: (fn, ms) => {
      if (ms === 10000) { fakeTimers.push(fn); return FAKE_TOAST_TIMER_ID }
      return setTimeout(fn, ms)
    },
    clearTimeout: (id) => { if (id === FAKE_TOAST_TIMER_ID) return; clearTimeout(id) },
    setInterval, clearInterval,
    Symbol, Object, Array, JSON, Math, Date: FrozenDate, Map, Set, Promise, Error,
    String, Number, Boolean, RegExp, isNaN, parseInt, parseFloat,
  }
  sandbox.globalThis = sandbox
  vm.createContext(sandbox)
  vm.runInContext(code, sandbox, { filename: CLIENT })
  const requireFn = (name) => (name === 'react' ? rt.api : new Proxy({}, { get: () => () => ({}) }))
  const mod = loaded.factory(requireFn)
  const mounts = []
  const regs = []
  const ctx = {
    remote: { $mount: (m) => mounts.push(m) },
    slots: {
      // 真的可注销：inject 返回清理器，register 返回的清理器会把条目从 regs 里摘掉。
      // 1.8.0 的侧栏开关靠这两个句柄工作，假槽位必须支持「注销后重注册」而不是只能追加。
      inject: (name, cb) => {
        // 2.7.0：模拟「宿主没有这个槽」—— 侧栏能力探测必须能接住抛错。
        const support = (remotes && remotes.slotSupport) || {}
        if (support[name] === false) throw new Error('unknown slot: ' + name)
        let disposeEntry = null
        if (typeof cb === 'function') disposeEntry = cb()
        return () => { if (typeof disposeEntry === 'function') disposeEntry() }
      },
      register: (spec, comp) => {
        const rec = { spec, comp }
        regs.push(rec)
        return () => {
          const i = regs.indexOf(rec)
          if (i >= 0) regs.splice(i, 1)
        }
      },
    },
    // 注册组件是 `(props) => react.createElement(Section, { ...props, ctx })`：
    // ctx 在 apply 时就闭包进去了，所以 remote 只能从这里给。
    get: (name) => {
      const r = remotes ? remotes[String(name).replace(/^remote\./, '')] : undefined
      /**
       * `remotes.unstableRemoteRefs`：模拟**真实宿主**的行为 —— 每次 `ctx.get()` 都返回一个
       * 新的包装对象（原型链上带着方法）。
       *
       * 默认返回同一个对象是**假的安全**：issue #3 那个「effect 依赖 remote → 无限 RPC 风暴」
       * 就是这么被漏掉的（渲染期取一次 + 依赖它 → 每次渲染都重跑 effect）。
       */
      if (r && remotes && remotes.unstableRemoteRefs) return Object.create(r)
      return r
    },
  }
  await mod.apply(ctx)
  // 面板与星图的 CSS 都是模块里 injectCss / apply 注入的：这里顺手留一份给静态预览
  for (const el of fakeDoc._created) {
    if (el.textContent && capturedCss.indexOf(el.textContent) < 0) capturedCss.push(el.textContent)
  }
  // 2.7.0：入口模式为「只显示侧栏」时 settings.section 本来就不注册 —— comp 允许缺省，
  // 需要渲染面板的用例从 main 槽取组件。
  const sec = regs.find((r) => r.spec && r.spec.name === 'settings.section' && r.spec.id === 'sage-mem')
  const comp = sec ? sec.comp : null
  return { comp, mounts, regs, ctx, clip: fakeClip, timers: fakeTimers }
}

// ════════════════════════════════════════════════════════════════════════════
// 静态预览用：把渲染出来的元素树写成 HTML（只给「归档视图 + 星图暗星」两块走查）
// ════════════════════════════════════════════════════════════════════════════
function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}
function serHtml(el) {
  if (el === null || el === undefined || el === false || el === true) return ''
  if (typeof el === 'string' || typeof el === 'number') return esc(el)
  if (Array.isArray(el)) return el.map(serHtml).join('')
  const p = el.props || {}
  const tag = el.type
  const attrs = []
  if (p.className) attrs.push('class="' + esc(p.className) + '"')
  if (p.placeholder) attrs.push('placeholder="' + esc(p.placeholder) + '"')
  if (p.value !== undefined && p.value !== null && p.value !== '') attrs.push('value="' + esc(p.value) + '"')
  if (p.title) attrs.push('title="' + esc(p.title) + '"')
  if (p['aria-pressed'] !== undefined) attrs.push('aria-pressed="' + esc(p['aria-pressed']) + '"')
  if (p['data-on'] !== undefined) attrs.push('data-on="' + esc(p['data-on']) + '"')
  // 2026-12-18 UI 改版：预览也如实输出 data-* / aria-*（data-tab / data-kind / aria-selected…），
  // 否则静态预览无法反映新主题里靠这些属性驱动的样式（Dock 图标、类型色、悬停细线）。
  for (const k of Object.keys(p)) {
    if (k === 'data-on') continue
    if (!/^(data-|aria-)/.test(k)) continue
    const v = p[k]
    if (v === undefined || v === null || typeof v === 'function' || typeof v === 'object') continue
    if (v === false) continue
    attrs.push(k + '="' + esc(v === true ? 'true' : v) + '"')
  }
  if (p.open === true) attrs.push('open')
  if (p.type) attrs.push('type="' + esc(p.type) + '"')
  else if (tag === 'button') attrs.push('type="button"')
  // 2026-12-18 UI 改版：内联 SVG 图标的几何/描边属性也要进预览（否则预览里只剩空 <svg><path></path></svg>）
  for (const [k, a] of [['viewBox', 'viewBox'], ['d', 'd'], ['cx', 'cx'], ['cy', 'cy'], ['r', 'r'], ['x', 'x'], ['y', 'y'], ['rx', 'rx'], ['width', 'width'], ['height', 'height'], ['fill', 'fill'], ['stroke', 'stroke'], ['strokeWidth', 'stroke-width'], ['strokeLinecap', 'stroke-linecap'], ['strokeLinejoin', 'stroke-linejoin'], ['focusable', 'focusable']]) {
    if (p[k] !== undefined && p[k] !== null && p[k] !== '') attrs.push(a + '="' + esc(p[k]) + '"')
  }
  if (p.checked) attrs.push('checked')
  if (p.disabled) attrs.push('disabled')
  if (tag === 'canvas') return '<canvas ' + attrs.join(' ') + ' width="940" height="520"></canvas>'
  if (tag === 'input') return '<input ' + attrs.join(' ') + '>'
  if (tag === 'textarea') return '<textarea ' + attrs.join(' ') + '>' + esc(p.value || '') + '</textarea>'
  return '<' + tag + (attrs.length ? ' ' + attrs.join(' ') : '') + '>' + (el.children || []).map(serHtml).join('') + '</' + tag + '>'
}

// ════════════════════════════════════════════════════════════════════════════
// 树查询工具
// ════════════════════════════════════════════════════════════════════════════
function walk(el, fn) {
  if (el === null || el === undefined || typeof el !== 'object') return
  if (Array.isArray(el)) { el.forEach((x) => walk(x, fn)); return }
  fn(el)
  ;(el.children || []).forEach((x) => walk(x, fn))
}
function textOf(el) {
  if (el === null || el === undefined || typeof el !== 'object') return typeof el === 'string' ? el : ''
  if (Array.isArray(el)) return el.map(textOf).join('')
  return (el.children || []).map(textOf).join('')
}
function all(root, pred) {
  const out = []
  walk(root, (n) => { if (n.type && pred(n)) out.push(n) })
  return out
}
const byClass = (cls) => (n) => String((n.props && (n.props.className || n.props.class)) || '').split(/\s+/).indexOf(cls) >= 0
/** 按钮：文案**完全相等**（「归档」不能匹配到「已归档」chip）。 */
const btn = (root, text) => all(root, (n) => n.type === 'button' && textOf(n) === text)
/** 按钮：文案包含。 */
const btnHas = (root, text) => all(root, (n) => n.type === 'button' && textOf(n).indexOf(text) >= 0)
const findText = (root, text) => {
  let hit = null
  walk(root, (n) => { if (!hit && n.type && typeof n.type === 'string' && textOf(n).indexOf(text) >= 0) hit = n })
  return hit
}
const treeText = (root) => textOf(root)
/** 按 key 找一张卡（自动做梦 / 事实上的稳定锚点）。 */
const cardByKeyOf = (t, k) => all(t, (n) => n.props && n.props.key === k)[0]
/**
 * 打开着的模态确认框（2.5.0 起所有危险动作都走它，行内确认条已全删）。
 * 返回**对话框卡片本身**（`.smem-modal` 的标题 / 正文 / 两个按钮），不是整层遮罩 ——
 * 于是「按钮在框里」「文案在框里」这类断言不会误命中页面其他地方的同名文字。
 */
const modalOf = (root) => {
  const host = all(root, byClass('smem-modal-host'))[0]
  return host ? all(host, (n) => n.props && n.props.role === 'dialog')[0] : undefined
}
/** 模态标题那一行的文字（「问的是哪一条」写在这里）。 */
const modalTitleOf = (root) => textOf(all(modalOf(root) || {}, byClass('smem-modal-title'))[0] || {})
/**
 * B3 之后三个工具入口都收进了「工具 ▾」抽屉：
 * 关着时零占位（入口不在 DOM 里），点开才出现。这两个小工具函数把这一步收在一处。
 */
const drawerItem = (tree, label) => all(tree, (n) => n.type === 'button' && byClass('smem-drawer-item')(n) && textOf(n).indexOf(label) === 0)[0]
async function openDrawer(rt, C, tree) {
  click(btnHas(tree, '工具')[0])
  return rt.settle(C, {})
}
/** 抽屉里点开某个工具（内含「打开抽屉 → 点条目」两步）。 */
async function openTool(rt, C, tree, label) {
  let t = await openDrawer(rt, C, tree)
  click(drawerItem(t, label))
  return rt.settle(C, {})
}
/** 自动做梦的二级分段。 */
const segTab = (tree, label) => all(tree, (n) => n.type === 'button' && byClass('smem-subtab')(n) && textOf(n).indexOf(label) === 0)[0]
async function gotoSeg(rt, C, tree, label) {
  click(segTab(tree, label))
  return rt.settle(C, {})
}

function click(el) {
  if (!el) throw new Error('click: 元素不存在')
  if (typeof el.props.onClick !== 'function') throw new Error('click: 元素没有 onClick（' + el.type + '）')
  return el.props.onClick({ target: el, currentTarget: el, stopPropagation() {}, preventDefault() {} })
}
function typeInto(el, value) {
  if (!el) throw new Error('typeInto: 元素不存在')
  el.props.onChange({ target: { value } })
}

// ════════════════════════════════════════════════════════════════════════════
// 假数据
// ════════════════════════════════════════════════════════════════════════════
// ⚠️ 活动条目的 `revision` 是**W 域**（写守卫域）：宿主 `listFiles` / `readFile` 给的是
// 正文字节的 sha256，**64 位裸 hex**。这里曾经写成 `sha256:<12>`（那是 C 域，展示 / 缓存用），
// 于是这份夹具教会的是「短形也能当 expectedRevision」—— 而真宿主会一律回 stale_revision。
// 两个域同源（前 12 位相同）但不可互换，别再改回短形。归档条目的 revision 另有一套：
// `<归档代次>@sha256:<12>`（archive.js 的 archivedRevisionOf），那是第二个身份，别混。
const ACTIVE = [
  { file: 'user_alpha.md', type: 'user', description: '甲：用户偏好', size: 1200, tags: ['用户'], revision: 'a'.repeat(64) },
  { file: 'project_beta.md', type: 'project', description: '乙：进行中的项目', size: 3400, tags: ['项目', 'dsh'], revision: 'b'.repeat(64) },
  { file: 'reference_gamma.md', type: 'reference', description: '丙：外部资料指针', size: 800, tags: ['参考'], revision: 'c'.repeat(64) },
]
const ARCHIVED = [
  // revision 是 2.1.6（外部审查 Q07）起的内容身份：面板的「彻底删除」必须把它原样交回宿主。
  { file: 'feedback_old.md', type: 'feedback', description: '丁：已被推翻的反馈', size: 640, tags: ['归档'], archivedAt: '2026-10-01 09:30', archivedReason: '结论已被 project_beta 取代', revision: '9f8e7d6c5b4a3210@sha256:0123456789ab' },
  { file: 'project_dead.md', type: 'project', description: '戊：停掉的项目', size: 900, tags: ['项目'], archivedAt: '2026-09-20 18:05', archivedReason: '手动归档', revision: '1a2b3c4d5e6f7788@sha256:abcdefabcdef' },
]
// 归档文件的**原始全文**：带自定义字段（重建式编辑器会吞掉它）与两行归档留痕。
// 一字不改地喂进去 / 一字不改地比出来，就是 R4 的验收判据。
const RAW_ARCHIVED = {
  'feedback_old.md': '---\nname: "feedback_old"\ndescription: "丁：已被推翻的反馈"\nmetadata:\n  node_type: memory\n  type: feedback\n  custom_field: keep-me\narchived_at: 2026-10-01 09:30\narchived_reason: \'结论已被 project_beta 取代\'\n---\n\n# 丁\n\n正文最后一行。\n',
}

// 保留名的**原始全文**：带 frontmatter 注释、baseline 与 archived_at 这类
// 「重建式编辑器一定会吞掉」的东西。逐字节比进出，就是原样编辑的判据。
const RAW_RESERVED = {
  'memory.md': '// 这份索引是手写的，注释也要留住\n---\nname: "MEMORY"\nbaseline: true\ncustom_field: keep-me\narchived_at: 2026-01-02 03:04\n---\n\n# 记忆索引\n\n- [[user_alpha]]\n- [[project_beta]]\n',
}

/**
 * 待办看板（2.11.0 右栏页签）的正文夹具。
 *
 * 为什么要有它：看板此前**没有屏定义**，于是既没有 README 图、也没有快照守卫 ——
 * 结构（分组卡 / 勾选框 / 检查点聚合 / 统计行）改了只有 hand-written 断言那一份会响，
 * 而它读的是文案，读不出「摆在哪」。这里喂一份带富文本（行内代码 / [[双链]]）、
 * 三个分组（含一个「已完成，待删除」组）与一个检查点任务（两条条目）的稿子，
 * 让快照能盯住整块结构。
 */
const TODO_DEMO = [
  '---',
  'name: session-state',
  'description: 跨会话【代办清单】',
  '---',
  '',
  '# 代办清单',
  '',
  '## ⏳ 等你一句话',
  '- **甲任务** —— 说明一。',
  '- **乙任务** —— 说明二，带 `SAGE_MEM_DIR` 与 [[project_beta]] 两个标记。',
  '',
  '## 长期约束（不是待办，别删）',
  '- ⚠️ **约束一** —— 别动这一节。',
  '',
  '## 已完成，待删除',
  '- **丙任务** —— 已经做完，等着搬进流水。',
  '',
].join('\n')

const AUDIT_WITH_PROBLEMS = {
  dir: '/tmp/memory', fileCount: 12, skipped: ['session-log.md'], archivedCount: 2, indexEntries: 9, problems: 4,
  dangling: [{ file: 'dangling_one.md' }, { file: 'dangling_two.md' }],
  unlisted: [{ file: 'unlisted_one.md' }],
  typeMismatch: [],
  crlf: [],
  brokenLinks: [{ file: 'project_beta.md', target: 'not_there' }],
  // 指向归档 = 提示，不计入 problems
  archivedLinks: [{ file: 'reference_gamma.md', target: 'feedback_old' }],
  hashHazards: [],
  noFrontmatter: [],
  unreadable: [],
}

const AUDIT_CLEAN = {
  dir: '/tmp/memory', fileCount: 12, skipped: [], archivedCount: 2, indexEntries: 12, problems: 0,
  dangling: [], unlisted: [], typeMismatch: [], crlf: [], brokenLinks: [], archivedLinks: [],
  hashHazards: [], noFrontmatter: [], unreadable: [],
}

/**
 * 2.14.0 治理夹具：**没有硬问题**，只有孤儿归档件（②）与索引瘦身提案（③）。
 * 这两项按设计都不进 problems —— 所以「有提案、没问题」是常态，界面必须照样把它们露出来。
 */
const AUDIT_GOVERNANCE = {
  dir: '/tmp/memory', fileCount: 12, skipped: [], archivedCount: 6, archiveReferenced: 2,
  indexEntries: 40, problems: 0,
  dangling: [], unlisted: [], typeMismatch: [], crlf: [], brokenLinks: [], archivedLinks: [],
  hashHazards: [], noFrontmatter: [], unreadable: [],
  orphans: [
    { file: 'project_dead-旧段-20261001-cd34.md', kind: 'no_source', from: 'project_dead.md' },
    { file: 'reference_dup.20261102.md', kind: 'duplicate', with: 'reference_dup.md' },
  ],
  indexProposals: [
    { kind: 'dangling', line: 4, target: 'gone.md' },
    { kind: 'long_line', line: 42, chars: 254, head: '- [某某记忆](project_x.md) — 一句话' },
  ],
}

/**
 * 2.14.0 补的两个哑巴分类：`indexConflicts` 与 `oversize` 原先**进了 problems 却没有渲染位置** ——
 * 结果是「问题 N」徽标亮着、下面一行都没有。
 */
const AUDIT_UNMAPPED = {
  ...AUDIT_CLEAN,
  problems: 2,
  indexConflicts: [{ file: 'memory.md' }],
  oversize: [{ file: 'project_big.md', bytes: 44100, level: 'force' }],
}

const CANDIDATES = {
  count: 2,
  autoArchive: 'report',
  thresholds: { project: 90, reference: 180, user: 365 },
  // 候选指向**活动**里的文件：执行归档才会真的把它们移进档案馆
  candidates: [
    { file: 'project_beta.md', type: 'project', days: 212, limit: 90, reason: '已 212 天未被注入（project 阈值 90 天）' },
    { file: 'reference_gamma.md', type: 'reference', days: 190, limit: 180, reason: '已 190 天未被注入（reference 阈值 180 天）' },
  ],
}

// 注入设置的假数据：当前生效 10、重启后 12（故意留一处差别），并有待生效标记
const LIMITS_FIXTURE = {
  limits: { maxResults: 10, maxChars: 1500, maxBaseline: 8, maxSessionBytes: 61440, staleDays: 1 },
  pendingLimits: { maxResults: 12, maxChars: 1500, maxBaseline: 8, maxSessionBytes: 61440, staleDays: 2 },
  restartRequired: true,
  reserved: ['memory.md', 'session-log.md', 'project_notes.md'],
  reservedExtra: ['project_notes.md'],
  // 2.7.0：默认设置形状跟着新接口走（entry 在、sidebarEntry 派生）。旧接口另有专门用例。
  ui: { entry: 'both', sidebarEntry: true },
}

const STAR_META = {  'user_alpha.md': { kind: 'user', title: '甲', desc: '用户偏好', mtimeMs: FIXED_NOW - 86400000 },
  'project_beta.md': { kind: 'project', title: '乙', desc: '项目', mtimeMs: FIXED_NOW - 3 * 86400000 },
  'reference_gamma.md': { kind: 'reference', title: '丙', desc: '资料', mtimeMs: FIXED_NOW - 5 * 86400000 },
  'feedback_old.md': { kind: 'feedback', title: '丁', desc: '旧反馈', mtimeMs: FIXED_NOW - 30 * 86400000 },
  'project_dead.md': { kind: 'project', title: '戊', desc: '停掉的项目', mtimeMs: FIXED_NOW - 40 * 86400000 },
}

/**
 * 星图 demo 用的假数据（**只有静态稿用它**，不参与任何断言）。
 *
 * 为什么单独一份：星位是渲染器按数据算的，星星太少时右侧详情面板会把它们全遮住 ——
 * 9 活 + 4 归档时左侧可见区有 3 颗亮星（亮像素约 115），星野才撑得起来。
 * 位置一个都没手挑，全是渲染器的输出。
 */
const STAR_DEMO = (() => {
  const KINDS = ['user', 'project', 'reference', 'feedback']
  const BYTES = [2600, 3400, 1800, 6200, 4200, 3000, 5100, 2400, 4600, 2900, 5800, 3300, 4400]
  const active = []
  const archived = []
  const meta = {}
  let i = 0
  const mk = (kind, k, isArch) => {
    const file = 'demo_' + kind + '_' + String(k).padStart(2, '0') + '.md'
    const it = { file, size: BYTES[i % BYTES.length], mtimeMs: FIXED_NOW - i * 86400000 }
    if (isArch) { it.archivedAt = '2026-10-01 09:30'; it.archivedReason = '演示：结论已被新条目取代'; it.revision = 'feedfacecafebeef@sha256:0123456789ab' }
    i++
    meta[file] = { kind, title: '演示 ' + k, desc: '演示条目', mtimeMs: it.mtimeMs }
    return it
  }
  for (let k = 0; k < 9; k++) active.push(mk(KINDS[k % KINDS.length], k, false))
  for (let k = 0; k < 4; k++) archived.push(mk(KINDS[(k + 1) % KINDS.length], k, true))
  return { active, archived, meta }
})()

/**
 * 把**真渲染器**最后一帧画过的星抓出来（同心的多条 arc 取最小半径那条为核心），
 * 交给预览页回放 —— 星位/半径/颜色都是产品算的，不是手挑的。
 */
function starReplay(rt) {
  rt.flushRaf()
  const node = [...rt.nodeCache.values()].find((nd) => nd.ctx2d)
  const arcs = node ? node.ctx2d.arcs : []
  const last = arcs.reduce((m, a) => Math.max(m, a.render), 0)
  const byCenter = new Map()
  for (const a of arcs) {
    if (a.render !== last || !/^#|^rgb\(/.test(String(a.fill)) || !(a.r >= 1)) continue
    const k = Math.round(a.x) + ',' + Math.round(a.y)
    if (!byCenter.has(k) || a.r < byCenter.get(k).r) byCenter.set(k, a)
  }
  return [...byCenter.values()].map((a) => ({
    x: Math.round(a.x), y: Math.round(a.y), r: Number(a.r.toFixed(2)),
    f: String(a.fill), a: Number(Number(a.alpha).toFixed(2)),
  }))
}

/** 把回放数据塞进那一屏的 HTML（只有星图两屏有）。 */
function replayTag(replay) {
  return '<script>window.__SMAP_REPLAY__ = ' + JSON.stringify(replay) + ';</script>'
}

/**
 * 图**里面**那行短说明（README 里图下的长说明另有一份，在 manifest 的 caption 里）。
 * 图上放短句、README 放解释，两边不重复；这也让「重出」与已提交的图逐像素对得上。
 */
const README_HEADLINE = {
  'files-list': '文件列表：每条记忆是一个 Markdown 文件；默认看「活动中」，切到「已归档」可见灰底的归档条目',
  'edit-drawer': '编辑记忆：右侧抽屉 —— 字段没变，列表不再被顶下去',
  'confirm-modal': '危险动作统一模态：按钮是第一段、模态是第二段，两段永不合并；按第一下不写盘',
  'tools-drawer': '工具抽屉：归档候选 / 保留名编辑 —— 关着时零占位，开了各带状态',
  audit: '库健康：要你裁决的冲突在上，机器扫出的结构问题在下 —— 一屏回答「这个库有没有事」',
  'archive-candidates': '归档候选：每条都写清「为什么建议归档」，确认后才动文件',
  'starmap-archive': '时间线（星空视角）：暗星是已归档的记忆，点开看归档时间、理由与恢复入口',
  'autodream-settings': '自动做梦 · 设置：运行 / 设置 / 记录 二级分组，参数两列并写清「当前 → 重启后」',
  'sync-arbitration': '跨设备同步：配好主机与远端目录，跑一次检查看差在哪；拉取 / 推送先预演再执行，下面那张卡裁决它造出来的差异',
}

/**
 * 手搓的「价值图」（1200×630）—— **不来自渲染树**，是手写的一页海报。
 *
 * 为什么单独手写：其余屏都是界面截图，回答「它长什么样」；这一张要回答「它能给我什么」，
 * 所以它不进 `serHtml()`、不套预览页的标题与「界面预览 · 演示数据」标注，也不进合并预览页。
 * 出图脚本按 manifest 里的 `raw: true` 原样落盘、按 `width: 1200` 单独开窗（其余屏仍是 1120）。
 *
 * 三条硬约束（都写在下面的 CSS 里，改文案时别破坏）：
 *   1. **只用系统字体**（`system-ui` / 微软雅黑 / Noto Sans CJK SC），不引外部字体 —— 离线可出图；
 *   2. 卡片底是**纯色**，渐变只给一块顶部光晕：出图脚本按「从底部往上找第一行有内容的像素，
 *      再留 26px」收高，整页若是纵向渐变，每一行都算「有内容」，就永远裁不到 630；
 *   3. 底部那条细线是**最后一行内容**，它必须正好落在 y=604（604 + 26 = 630）；
 *      所以 `.foot` 的底边在 604 之上，细线以下全是空行。
 *
 * 配色取自插件自己的壳：icon 的暖金 `#F6CF74` / `#E3B043`，星图的深底 `#0B1026` 再压暗一档。
 */
function promoPage() {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<title>sage-mem · 记忆不该止于这一轮对话</title>
<style>
*{box-sizing:border-box;margin:0;padding:0}
html,body{background:#0B0F18}
body{overflow:hidden}
.card{position:relative;width:1200px;height:630px;overflow:hidden;background:#0B0F18;color:#EDF0F6;
  font-family:system-ui,"Microsoft YaHei","Noto Sans CJK SC",sans-serif}
/* 光晕只盖上半页：它在 y=560 之前已经透明，底部细线以下才不会被算成「有内容」 */
.glow{position:absolute;left:0;top:0;width:1200px;height:560px;
  background:radial-gradient(640px 420px at 82% 4%,rgba(243,201,105,.15),rgba(243,201,105,0) 70%)}
.mark{position:absolute;left:72px;top:92px;width:54px;height:3px;border-radius:3px;
  background:linear-gradient(90deg,#F6CF74,#D9A63F)}
h1{position:absolute;left:72px;top:110px;font-size:60px;line-height:1.2;font-weight:700;
  letter-spacing:1px;white-space:nowrap}
h1 em{font-style:normal;color:#F3C969}
.sub{position:absolute;left:72px;top:204px;font-size:22px;line-height:1.6;color:#A6B0C2;white-space:nowrap}
.steps{position:absolute;left:72px;top:316px;width:1056px;display:grid;
  grid-template-columns:1fr 44px 1fr 44px 1fr;align-items:start}
.step{min-width:0}
.n{display:flex;align-items:center;justify-content:center;width:50px;height:50px;border-radius:50%;
  border:1px solid rgba(243,201,105,.5);background:rgba(243,201,105,.07);color:#F3C969;
  font-size:18px;font-weight:600;font-variant-numeric:tabular-nums}
.step h2{margin-top:20px;font-size:32px;line-height:1.3;font-weight:600;letter-spacing:1px}
/* 句子里用 <br> 断行：中文可以在任意字间断，交给浏览器断就会出现「可检 / 索」这种切法 */
.step p{margin-top:12px;font-size:16.5px;line-height:1.75;color:#A6B0C2}
.arrow{line-height:50px;text-align:center;color:rgba(243,201,105,.62);font-size:22px}
.foot{position:absolute;right:72px;top:566px;font-size:13.5px;letter-spacing:.3px;color:#8A93A6}
.rule{position:absolute;left:72px;top:604px;width:1056px;height:1px;background:rgba(255,255,255,.12)}
.rule i{position:absolute;left:0;top:0;width:54px;height:1px;background:#D9A63F}
</style></head>
<body>
<main class="card">
  <div class="glow"></div>
  <div class="mark"></div>
  <h1><em>记忆</em>不该止于这一轮对话</h1>
  <p class="sub">会话会结束，记忆不会 —— 每条记忆就是一个 markdown 文件，提问时先检索再注入。</p>
  <div class="steps">
    <div class="step">
      <span class="n">1</span>
      <h2>记住</h2>
      <p>每轮对话结束自动整理成 markdown，<br>可检索、可注入、可手改。</p>
    </div>
    <div class="arrow">→</div>
    <div class="step">
      <span class="n">2</span>
      <h2>想起来</h2>
      <p>按问题检索再注入，<br>附「保存于 N 天前」，旧的不被当成现状。</p>
    </div>
    <div class="arrow">→</div>
    <div class="step">
      <span class="n">3</span>
      <h2>带得走</h2>
      <p>跨设备一条 ssh：先看清差异，<br>再拉或推；冲突留两份等你裁决。</p>
    </div>
  </div>
  <p class="foot">sage-mem · Apache-2.0 · npm i sage-mem</p>
  <div class="rule"><i></i></div>
</main>
</body></html>`
}

// ════════════════════════════════════════════════════════════════════════════
// 静态预览（--preview）：把真渲染出来的树写成 HTML，配上面板与星图自己的 CSS
// ════════════════════════════════════════════════════════════════════════════
async function emitPreview() {
  const outDir = process.env.SAGE_MEM_PREVIEW_DIR || join(tmpdir(), 'sage-mem-preview')
  mkdirSync(outDir, { recursive: true })
  // ── 屏定义（**唯一一份**）────────────────────────────────────────────────
  // --preview 与 scripts/make-readme-images.mjs 共用这一份：出图脚本只认 manifest 里的
  // id，不按下标取图 —— 「插一屏导致 4 张静默换内容」那个坑就死在这一点上。
  //   out     = 发布到仓库的路径（README / 市场用的那 7 张）；null = 只出现在开发预览里
  //   caption = README 图下那一行说明
  //   raw     = 这一屏的 body **本身就是一整份文档**（手搓的 promo），不套预览页外壳
  //   width   = 这一屏单独开窗的宽度（其余屏一律用出图脚本的默认宽度）
  //   height  = 这一屏单独开窗的高度（比一屏还长的整页要把窗口开够，否则底下被切掉）
  //   anchor  = 视口从哪个元素开始（值是 id；anchorClass 指定把 id 挂到哪个现成的 class 上）
  const secs = []
  const S = (id, out, caption, title, body, opts) => secs.push({
    id, out: out || null, caption: caption || '', title, body,
    raw: !!(opts && opts.raw), width: (opts && opts.width) || 0,
    height: (opts && opts.height) || 0, anchor: (opts && opts.anchor) || '',
    anchorClass: (opts && opts.anchorClass) || '',
  })

  /**
   * 出图锚点：给**只用于 README 图的那份 HTML** 里第一个带该 class 的元素补一个 id。
   *
   * 为什么不在产品里加 id：`client/**` 是界面本身，锚点只有「出图时要滚到哪」这一条需求，
   * 属于出图产物的事，所以只改预览 HTML；开发预览与快照哈希都不受影响。
   * 找不到就抛：产品结构改了就当场知道，而不是安静地出一张「从页首开始」的错图。
   */
  const withAnchor = (html, cls, id) => {
    const needle = 'class="' + cls + '"'
    const at = html.indexOf(needle)
    if (at < 0) throw new Error('出图锚点：序列化结果里没有 ' + needle + '（产品结构改了？）')
    const tagStart = html.lastIndexOf('<', at)
    return html.slice(0, tagStart) + '<' + html.slice(tagStart + 1, at) + 'id="' + id + '" ' + html.slice(at)
  }

  /**
   * 把锚点卡**以上**的节点从 README 图那份 HTML 里删掉 —— 于是这张图就从那张卡开始，不用滚动。
   *
   * 为什么不用 URL 的 `#id` 让浏览器自己滚过去：实测不行。同一个页面、同一份 HTML，
   * `#smem-sync-page-anchor` + `--window-size=1120,1400`，`--virtual-time-budget` 取 3000 / 8000
   * 两次截出来的图**完全一样、且前 1109 行全是底色**（实际内容只有底下 291 行），
   * 说明 headless 在「URL 带 fragment」时截的不是滚过去的那一帧。所以 fragment 只当标记留在 URL 上
   * （它仍能让人点开就知道看哪儿），真正决定取景的是这段同步脚本。
   *
   * 往上走到 `.frame` 就停：那里以上是「一句说明 + 演示数据标注」，与其余 15 张图一致，留着。
   */
  const anchorScript = (id) => `<script>(function(){var a=document.getElementById(${JSON.stringify(id)});`
    + 'if(!a)return;for(var n=a;n&&n.parentElement&&!n.parentElement.classList.contains("frame");n=n.parentElement){'
    + 'while(n.previousElementSibling)n.previousElementSibling.remove();}})();</script>'

  // ① 文件列表 · 常态（抽屉关着）：看头部带徽标够不够显眼 + 列表起点
  {
    const rt = makeReact()
    const mem = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
    mem.st.audit = AUDIT_WITH_PROBLEMS
    mem.st.settings = LIMITS_FIXTURE
    // 2.0.0：真宿主有 conflict 面 —— 预览也要有「冲突 2 待裁决」徽标与第 6 个页签，
    // 否则 2.0.0 的界面图还停在 1.9.x 的五页签。
    const cf = makeConflictRemote({ items: CONFLICT_ITEMS })
    const { comp: C } = await loadClient(rt, { memory: mem, autodream: makeAutodreamRemote(), conflict: cf })
    const tree = await rt.settle(C, {})
    S('files-list', 'docs/images/files-list.png', '文件列表 —— 头部带常显「体检 N 个问题」「冲突 N 待裁决」与「待重启生效」，不用点开就知道该不该处理；灰底条目是已归档，随时可以恢复，也可以彻底删除（要再确认一次）。', '① 文件列表 · 常态（工具抽屉关着，头部带常显「体检 4 个问题」与「冲突 2 待裁决」）', serHtml(tree))
  }
  // ② 文件列表 · 抽屉打开（两项各带状态）
  {
    const rt = makeReact()
    const mem = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
    mem.st.audit = AUDIT_WITH_PROBLEMS
    mem.st.settings = LIMITS_FIXTURE
    const { comp: C } = await loadClient(rt, { memory: mem, autodream: makeAutodreamRemote() })
    let tree = await rt.settle(C, {})
    tree = await openDrawer(rt, C, tree)
    S('tools-drawer', 'docs/images/tools-drawer.png', '工具抽屉 —— 关着时只占一个按钮，展开后两项各带状态：归档候选 2 条 / 保留名 3 个。（体检不在这里：它自己有一屏。）', '② 文件列表 · 工具抽屉打开（每项带状态；关着时零占位）', serHtml(tree))
  }
  // ③ 库健康（2.5.0：冲突 + 体检并成一屏）。这张图要**两卡都在** ——
  //    「两件事一屏回答」正是这一版的结构性变化，只出一张卡等于把变化抹掉。
  //    顺序固定：冲突（要你裁决的有限队列）在上、体检（长清单）在下。
  {
    const rt = makeReact()
    const mem = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
    mem.st.audit = AUDIT_WITH_PROBLEMS
    mem.st.settings = LIMITS_FIXTURE
    const cf = makeConflictRemote({ items: CONFLICT_ITEMS, records: CONFLICT_BODIES })
    const { comp: C } = await loadClient(rt, { memory: mem, autodream: makeAutodreamRemote(), conflict: cf })
    let tree = await rt.settle(C, {})
    click(all(tree, (n) => n.type === 'button' && byClass('smem-tab')(n) && textOf(n) === '库健康')[0])
    tree = await rt.settle(C, {})
    S('audit', 'docs/images/audit.png', '库健康 —— 要你裁决的冲突在上，机器扫出的结构问题在下；「指向已归档」只作提示、不计入问题。头部徽标后会多一颗「复制修复提示词」（2.6.0）：把这一屏要处理的事整理成提示词交给智能体，**仍然没有一键修补** —— 改哪条由你决定。', '③ 库健康（冲突 + 体检同屏；冲突在上、体检在下）', serHtml(tree))
  }
  // ③f 「冲突」卡（2.0.0 矛盾检测）：待裁决列表 + 两份正文对照 + 只标不删的裁决动作
  {
    const rt = makeReact()
    const mem = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
    const cf = makeConflictRemote({ items: CONFLICT_ITEMS, records: CONFLICT_BODIES })
    const { comp: C } = await loadClient(rt, { memory: mem, conflict: cf })
    let tree = await rt.settle(C, {})
    click(all(tree, (n) => n.type === 'button' && byClass('smem-tab')(n) && textOf(n) === '库健康')[0])
    tree = await rt.settle(C, {})
    // 展开第一条的两份正文：预览要能看到「新说法 / 旧说法」对照与「已截断」标记。
    click(btn(all(tree, byClass('smem-conf-item')).find((c) => textOf(c).indexOf('aaaa1111') >= 0), '展开两份正文')[0])
    tree = await rt.settle(C, {})
    S('conflict', null, '', '⑩ 冲突（「库健康」一屏里的冲突卡）：待裁决列表 + 两份正文对照 + 「只标不删」的裁决动作', serHtml(tree))
  }
  // ③e 自动归档卡（2.5.0：它与自动做梦同屏，所以图只出这一张卡）：用处说明 + 两档 + 三个阈值
  {
    const rt = makeReact()
    const mem = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
    const { comp: C } = await loadClient(rt, { memory: mem, autodream: makeAutodreamRemote() })
    let tree = await rt.settle(C, {})
    click(all(tree, (n) => n.type === 'button' && byClass('smem-tab')(n) && textOf(n) === '自动整理')[0])
    tree = await rt.settle(C, {})
    S('archive-settings', 'docs/images/archive-settings.png', '自动归档 —— 「自动整理」屏上的第二张卡，自带「运行 / 设置」两段（与自动做梦同一个形状）。运行段说清它做什么（移进 archive/、不删除、随时能恢复）与两档策略；三个闲置阈值在设置段，保存即生效、不用重启。', '⑥ 自动归档 · 运行段（自动整理屏上的第二张卡；阈值在设置段）', serHtml(all(tree, byClass('smem-archive-settings'))[0]))
  }
  // ③d 锁定：卡片按钮排在「编辑」与「归档」之间
  {
    const rt = makeReact()
    // 第一条锁上，第二条不锁 —— 一张图里同时看到两种状态
    const active = ACTIVE.map((x, i) => (i === 0 ? Object.assign({}, x, { locked: true }) : x))
    const mem = makeMemoryRemote(active, ARCHIVED, RAW_ARCHIVED)
    const { comp: C } = await loadClient(rt, { memory: mem })
    const tree = await rt.settle(C, {})
    S('lock-card', 'docs/images/lock-card.png', '锁定 —— 按钮排在「编辑」与「归档」之间；锁上的那条显示「已锁定」且「归档」被禁用，自动归档的候选也不再选它。', '⑤ 文件列表 · 锁定一条记忆（拒绝归档）', serHtml(tree))
  }
  // ③h 编辑记忆（2.5.0，D39）：页面内联表单 → 右侧抽屉。
  //    字段、校验、保存路径一个字没动，换的只是它挂在哪 —— 这张图要证明的正是「列表没被顶下去」，
  //    所以底层列表必须**在**（遮罩压暗它，不替换它）。
  {
    const rt = makeReact()
    const mem = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
    // 抽屉里显示什么由 readFile 决定；公共 fixture 只回一句 `# x`（够断言、不够看图）。
    // 只在这一屏给它一份像样的正文 —— 不动 fixture，别的屏与断言都不跟着变。
    mem.readFile = (name) => Promise.resolve({
      content: '---\nname: "user_alpha"\ndescription: "甲：用户偏好"\nmetadata:\n  node_type: memory\n  type: user\ntags: [用户]\n---\n\n# 甲\n\n偏好：先给结论，再补细节；代码示例要能直接跑。\n',
      revision: 'd'.repeat(64),
    })
    const { comp: C } = await loadClient(rt, { memory: mem })
    let tree = await rt.settle(C, {})
    // 默认就落在「文件列表」页签上（tab 初值 files），不必再点页签；
    // 点第一张卡的「编辑」（卡片动作按钮在 .smem-actions 里）→ 右侧抽屉打开。
    click(btn(all(tree, byClass('smem-card'))[0], '编辑')[0])
    tree = await rt.settle(C, {})
    if (!all(tree, byClass('smem-drawer-panel')).length) {
      throw new Error('编辑抽屉没打开（这张图会出成一张没有抽屉的文件列表）')
    }
    S('edit-drawer', 'docs/images/edit-drawer.png', '编辑 —— 这一版把页面里的编辑表单搬进右侧抽屉：类型 / 文件名 / 描述 / 标签 / 正文五个字段一个没变，校验与保存路径也没变；变的是它不再把列表顶下去，取消 / 点遮罩 / Esc 三条出口都能关，关掉等于放弃草稿。', '④ 编辑记忆（右侧抽屉：取消 / 点遮罩 / Esc 三条出口）', serHtml(tree))
  }
  // ③i 危险动作的确认（2.5.0，D39）：就地确认条 → 模态。
  //    触发按钮留在原地（第一段），模态是第二段 —— 两段永不合一，按第一下不写盘。
  {
    const rt = makeReact()
    const mem = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
    const { comp: C } = await loadClient(rt, { memory: mem })
    let tree = await rt.settle(C, {})
    // 第一张活动卡（user_alpha.md）的「删除」：危险色按钮 + 默认不是焦点，问句写在模态标题里。
    click(btn(all(tree, byClass('smem-card'))[0], '删除')[0])
    tree = await rt.settle(C, {})
    if (!all(tree, byClass('smem-modal-host')).length) {
      throw new Error('删除确认的模态没打开（这张图会出成一张没有确认框的文件列表）')
    }
    S('confirm-modal', 'docs/images/confirm-modal.png', '危险动作统一模态 —— 动文件的九个动作（归档 / 彻底删除 / 删除 / 回滚 / 归档候选单条与批量 / 冲突失效、撤销、删记录）全部改成「先点按钮、再在模态里确认」；触发按钮原地不动，两段式没有合并成一段，按第一下不写盘。', '⑤ 危险动作统一模态：两段式不变（按钮是第一段，模态是第二段）', serHtml(tree))
  }
  // ③c 更新提示（有新版本时的一条横幅）
  {
    const rt = makeReact()
    const mem = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
    mem.st.audit = AUDIT_WITH_PROBLEMS
    mem.st.update = {
      current: '0.9.6', latest: '0.9.7', updateAvailable: true, rateLimited: false, error: '',
      releasesUrl: 'https://github.com/gezi-wen/sage-mem/releases',
    }
    const { comp: C } = await loadClient(rt, { memory: mem, autodream: makeAutodreamRemote() })
    const tree = await rt.settle(C, {})
    S('update-banner', 'docs/images/update-banner.png', '更新提示 —— 只在**真有新版本**时出现一条横幅，写明新版本与当前版本；「看更新内容」开新标签页，「×」只是这次不看（下次进面板还会提示）。', '④ 文件列表 · 发现新版本', serHtml(tree))
  }
  // ③b 文件列表 · 归档候选（勾一条 → 执行归档；每条带「为什么建议归档」）
  {
    const rt = makeReact()
    const mem = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
    mem.st.audit = AUDIT_WITH_PROBLEMS
    mem.st.settings = LIMITS_FIXTURE
    mem.st.cand = CANDIDATES
    const { comp: C } = await loadClient(rt, { memory: mem, autodream: makeAutodreamRemote() })
    let tree = await rt.settle(C, {})
    tree = await openTool(rt, C, tree, '归档候选')
    const boxes = all(tree, (n) => n.type === 'input' && n.props.type === 'checkbox')
    if (boxes[0]) boxes[0].props.onChange()
    tree = await rt.settle(C, {})
    S('archive-candidates', 'docs/images/archive-candidates.png', '归档候选 —— 每条都写清「为什么建议归档」（闲置天数 vs 该类型阈值），逐条或全选后确认才动文件；归档是把文件移进 archive/，不删除。', '③b 文件列表 · 归档候选（每条写清为什么建议归档）', serHtml(tree))
  }
  // ④ 自动做梦 · 运行段
  {
    const rt = makeReact()
    const mem = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
    mem.st.settings = LIMITS_FIXTURE
    const ad = makeAutodreamRemote()
    const { comp: C } = await loadClient(rt, { memory: mem, autodream: ad })
    let tree = await rt.settle(C, {})
    click(btn(tree, '自动整理')[0])
    tree = await rt.settle(C, {})
    S('ad-run', null, '', '④ 自动做梦 · 运行（启用 / 触发 / 改动方式 / 输入源 / 模型 / 立即整理）', serHtml(all(tree, byClass('smem-autodream'))[0]))
  }
  // ⑤ 自动做梦 · 设置段（自动归档 + 两列注入参数 + 保留名名单）
  {
    const rt = makeReact()
    const mem = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
    mem.st.settings = LIMITS_FIXTURE
    const ad = makeAutodreamRemote()
    ad.st.config.autoArchive = 'auto'
    const cf = makeConflictRemote({ items: CONFLICT_ITEMS })
    const { comp: C } = await loadClient(rt, { memory: mem, autodream: ad, conflict: cf })
    let tree = await rt.settle(C, {})
    click(btn(tree, '自动整理')[0])
    tree = await rt.settle(C, {})
    tree = await gotoSeg(rt, C, tree, '设置')
    S('autodream-settings', 'docs/images/autodream-settings.png', '自动做梦 · 设置 —— 运行 / 设置 / 记录 二级分组；五个注入参数两列排开，并写清「当前生效」与「重启后」，不会让人误以为改完立刻生效。', '⑤ 自动做梦 · 设置（自动归档三档 + 两列参数「当前 → 重启后」+ 保留名名单）', serHtml(all(tree, byClass('smem-autodream'))[0]))
  }
  // ⑥ 自动做梦 · 记录段
  {
    const rt = makeReact()
    const mem = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
    mem.st.settings = LIMITS_FIXTURE
    const { comp: C } = await loadClient(rt, { memory: mem, autodream: makeAutodreamRemote() })
    let tree = await rt.settle(C, {})
    click(btn(tree, '自动整理')[0])
    tree = await rt.settle(C, {})
    tree = await gotoSeg(rt, C, tree, '记录')
    S('ad-records', null, '', '⑥ 自动做梦 · 记录（回滚点 / 整理记录 / 历史报告）', serHtml(all(tree, byClass('smem-autodream'))[0]))
  }
  // ⑦ 时间线 · **默认视角（列表）** —— 打开这个标签第一眼看到的就是这一屏。
  //    它必须单独出图：拿星空版当「默认界面」展示，是拿一个要用户点一下才出现的东西冒充入口。
  {
    const rt = makeReact()
    const mem = makeMemoryRemote(STAR_DEMO.active, STAR_DEMO.archived)
    const smap = makeStarmapRemote(mem, STAR_DEMO.meta)
    const { comp: C } = await loadClient(rt, { memory: mem, starmap: smap })
    let tree = await rt.settle(C, {})
    click(btn(tree, '时间线')[0])
    tree = await rt.settle(C, {})
    // 出图前先断言「这一屏真的没有画布」——否则这张图不配叫「默认视角」。
    if (all(tree, byClass('smap-canvas')).length) throw new Error('时间线默认视角里出现了画布，这张图就不能叫「默认」')
    if (!all(tree, byClass('smap-tl-item')).length) throw new Error('时间线默认视角里没有条目列表，图会是一张空屏')
    S('starmap-list', 'docs/images/starmap-list.png', '时间线（默认视角）—— 打开这个标签先看见按更新时间倒序的条目列表；星空是右上角可切的第二个视角。', '⑦ 时间线（默认视角：列表）', serHtml(tree))
  }
  // ⑧ / ⑩ 时间线（星空视角）：docs/starmap.png 与「点中暗星看详情」版（README 展示图）。
  //    画布不手挑坐标 —— 把**真渲染器**最后一帧画过的星核抓出来回放（见 starReplay）。
  for (const [id, out, caption, clickDim] of [
    ['starmap-sky', 'docs/starmap.png', '', false],
    ['starmap-archive', 'docs/images/starmap-archive.png', '时间线（星空视角）—— 暗星是已归档的记忆；点开看归档时间、理由与「恢复到活动记忆」。', true],
  ]) {
    const rt = makeReact()
    const mem = makeMemoryRemote(STAR_DEMO.active, STAR_DEMO.archived)
    const smap = makeStarmapRemote(mem, STAR_DEMO.meta)
    const { comp: C } = await loadClient(rt, { memory: mem, starmap: smap })
    let tree = await rt.settle(C, {})
    click(btn(tree, '时间线')[0])
    tree = await rt.settle(C, {})
    // 这两张 README 展示图都是**星空**视角 —— 2.4.1 起默认是列表，先切过去再抓帧。
    click(btn(tree, '星空')[0])
    tree = await rt.settle(C, {})
    const replay = starReplay(rt)
    if (clickDim) {
      // 点**可视区里那颗归档暗星**：详情面板盖住画布右侧约 45%，点右边的只会被面板压住 ——
      // 那样图里就只剩亮星，与「暗星是已归档的记忆」这句说明对不上。
      // 可视区（图像 x 60–360 / y 230–800）换算到逻辑坐标 ≈ x<285 且 y∈(35,484)。
      const dims = replay.filter((a) => a.f[0] !== '#')
      const inView = dims.filter((a) => a.x < 285 && a.y > 35 && a.y < 484)
      if (!inView.length) {
        throw new Error('星图：可视区里没有归档暗星（图会与说明不符）—— 调 STAR_DEMO 或画布尺寸')
      }
      const dim = inView.slice().sort((a, b) => a.x - b.x)[0] // 取最左那颗，离面板最远
      const cv = all(tree, byClass('smap-canvas'))[0]
      if (!cv || typeof cv.props.onClick !== 'function') throw new Error('星图：画布没有 onClick')
      cv.props.onClick({
        currentTarget: { getBoundingClientRect: () => ({ left: 0, top: 0, width: 940, height: 520 }) },
        clientX: dim.x + 14, clientY: dim.y,
      })
      tree = await rt.settle(C, {})
    }
    S(id, out, caption, (id === 'starmap-sky' ? '⑧ 时间线（切到星空 + 显示档案馆开）' : '⑩ 时间线（星空视角 · 点中暗星看详情）'), serHtml(tree) + replayTag(replay))
  }
  // ⑧ 保留名「将新建」（走抽屉的回归）
  {
    const rt = makeReact()
    const mem = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_RESERVED) // session-log.md 不存在
    mem.st.settings = { limits: {}, pendingLimits: {}, restartRequired: false, reserved: ['memory.md', 'session-log.md'], reservedExtra: [] }
    const { comp: C } = await loadClient(rt, { memory: mem })
    let tree = await rt.settle(C, {})
    tree = await openTool(rt, C, tree, '保留名编辑')
    click(btn(tree, 'session-log.md')[0])
    tree = await rt.settle(C, {})
    S('raw-new', null, '', '⑧ 保留名还不存在时：明确标注「保存会新建它」（原样编辑器不变）', serHtml(tree))
  }

  // ⑨ 外部访问（2.25.0 读侧 + 2.26.0 写侧同屏）—— 这一屏此前**连屏定义都没有**。
  //    于是它既没有 README 图、也不在快照里：卡片顺序、状态行与逐条清单的相对位置、
  //    来件卡与它的分隔，改了只有那一大段文案断言还在跑，而文案断言读不出「摆在哪」。
  //    两份夹具都取**打开态**：关闭态（默认）下的空壳看不出排布，等于没守住。
  {
    const rt = makeReact()
    const mem = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
    mem.st.settings = DEFAULT_SETTINGS()
    mem.st.settings.external = { enabled: 1, prefixes: ['project_', 'reference_'], tags: [], include: [], exclude: [], port: 7461, pollSeconds: 45 }
    // 时间戳一律取**冻结的现在**（FIXED_NOW）：画面里有「最后导出 N 秒前」这类相对时间，
    // 用墙钟取基准会让每次跑出来的哈希都不一样。
    mem.st.externalStatus = {
      enabled: 1, mirrorDir: '/tmp/.sage-mem/mirror', exposed: 2, exposedNames: ['project_beta.md', 'reference_gamma.md'],
      lastExportAt: FIXED_NOW - 60000, lastOk: true, written: 2, unchanged: 1, deleted: 0, indexed: true,
      errors: [], pollSeconds: 45, watcher: { ok: true, reason: '' },
      endpoint: { listening: true, port: 7461, url: 'http://127.0.0.1:7461/mcp', since: FIXED_NOW - 50000, error: '' },
    }
    mem.st.submissions = {
      pending: 2, scanError: '', reports: [],
      items: [
        {
          id: 'id-new', source: 'claude-code', kind: 'new', name: 'project_new', description: '新条目', type: 'project',
          submittedAt: '2026-12-01T10:00:00.000Z', action: 'create', targetFile: 'project_new.md',
          reason: '新条目；批准后会排他创建', excerpt: '来自别的 agent 的经验', suggestion: '',
        },
        {
          id: 'id-patch', source: 'cursor', kind: 'patch', name: 'project_beta', description: '', type: '',
          submittedAt: '2026-12-01T11:00:00.000Z', action: 'manual', targetFile: 'project_beta.md',
          reason: '目标是已有记忆；建议需人工并入', excerpt: '要改的地方…', suggestion: '这一句应该改成那样',
        },
      ],
    }
    const { comp: C } = await loadClient(rt, { memory: mem, sync: makeSyncRemote() })
    let tree = await rt.settle(C, {})
    click(btn(tree, '外部访问')[0])
    tree = await rt.settle(C, {})
    // 出图前先自检「这一屏真的画出来了」：空屏拍成快照，守护的是一张白纸。
    if (!all(tree, byClass('smem-external')).length) throw new Error('外部访问：卡片没渲染出来（快照会拍成空屏）')
    if (!all(tree, byClass('smem-intake')).length) throw new Error('外部访问：来件卡没渲染出来（快照会少半边）')
    // 3.1.0：这一屏多了「跨设备同步」卡（配置 + 三个动作）。它没配过 host → 空态那一版。
    if (!all(tree, byClass('smem-syncp')).length) throw new Error('外部访问：跨设备同步卡没渲染出来（快照会少一张卡）')
    S('ext', null, '', '⑨ 外部访问（读侧白名单 + 端点状态 / 写侧来件 / 跨设备同步同屏；整屏只读）', serHtml(tree))
  }
  // ⑫ 跨设备同步 + 差异（3.0.0 第 4 步 / 3.1.0 第 5 步）—— **整页外部访问**。
  //    3.1.0 起这张图的要求变了：它不再只是「跨设备差异卡」的特写，而是这一屏的整页
  //    （配置 → 跑一次检查 → 看差异 → 裁决），以后当市场图用。所以夹具要**配好 host 与
  //    远端目录**并**真的跑一次检查**：空态的卡放进市场图上什么也说明不了。
  {
    const rt = makeReact()
    const mem = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
    mem.st.settings = DEFAULT_SETTINGS()
    mem.st.settings.sync = { host: 'my-server', remotePath: '~/sage-mem/memory' }
    const cf = makeConflictRemote({ items: SYNC_PREVIEW_ITEMS, records: SYNC_PREVIEW_BODIES })
    const sy = makeSyncRemote({
      queue: [{ ok: true, action: 'check', applied: false, report: SYNC_PANEL_CHECK_REPORT }],
    })
    const { comp: C } = await loadClient(rt, { memory: mem, conflict: cf, sync: sy })
    let tree = await rt.settle(C, {})
    click(btn(tree, '外部访问')[0])
    tree = await rt.settle(C, {})
    // 出图前先自检：整页四张卡都得在，否则拍的是一张「少了一半」的整页。
    for (const cls of ['smem-external', 'smem-intake', 'smem-syncp', 'smem-sync']) {
      if (!all(tree, byClass(cls)).length) throw new Error('整页外部访问：' + cls + ' 没渲染出来（图会缺一块）')
    }
    // 跑一次检查：报告摊在卡里，正好演示「先跑，再裁决」。
    click(btn(all(tree, byClass('smem-syncp'))[0], '检查')[0])
    tree = await rt.settle(C, {})
    if (!all(tree, byClass('smem-syncp-report')).length) throw new Error('跨设备同步：检查报告没渲染出来（图里没有结果）')
    // 差异卡展开第一条：单栏 diff 流是 3.0.0 那半边要证的事，别因为加了新卡就把它丢了。
    click(btn(all(tree, byClass('smem-sync-item'))[0], '逐行对比')[0])
    tree = await rt.settle(C, {})
    if (!all(tree, byClass('smem-sync-diffbody')).length) throw new Error('跨设备差异：逐行对比没渲染出来（图里没有 diff）')
    // 3.1.1：这一页比一屏长得多（1120 宽下约 2480），1500 的窗口会把「差异卡」整块切在图外 ——
    // 而差异卡正是 3.0.0 要证的那半边。两个可选字段解决它：
    //   height = 1400 只取「跨设备同步 + 跨设备差异」两张卡的范围（整页 2480 的长条在画廊缩略图里糊成一条竖线）；
    //   anchor = 视口从「跨设备同步」卡开始 —— 锚点 id 由 withAnchor() 补进预览 HTML，
    //            产品（client/**）里不加 id，那不属于界面本身。
    const anchorId = 'smem-sync-page-anchor'
    S('sync-arbitration', 'docs/images/sync-arbitration.png',
      '跨设备同步 —— 上半张卡是「怎么让两台机器对上」：填 SSH 别名与远端记忆目录（失焦即存，也可以点「看看有哪些设备」从 Tailscale 候选里挑）；三个动作里「检查」只跑只读的 ssh，拉取 / 推送都先预演、报告出来再点「执行…」，写盘前还要过一道确认；首次向一台新设备推送时，门会停下来要一句「这是我自己的库」。下半张卡是它造出来的差异：只列跨设备来源的记录，单栏 diff 流看两份正文差在哪，「留本地 / 留远端」都要二次确认，「手工合并」一个字节都不写。',
      '⑫ 跨设备同步（两张卡：配置 → 跑一次检查 → 单栏 diff 流 + 三个裁决动作）',
      serHtml(tree),
      { height: 1400, anchor: anchorId, anchorClass: 'smem-syncp smem-module-card' })
  }
  // ⑩ 待办看板（2.11.0 右栏页签）—— 同样此前没有屏定义。它住在**右栏页签**而不是设置页，
  //    所以正文要从注册表里取：`experimental.todoBoard` 打开时 apply 才把正文挂进
  //    `sidebar.right.pane.tab` 槽（key = sage-mem-todo）。这也正是「这一屏没人守」的原因：
  //    它不在设置页那棵树里，任何从设置页渲染的屏都拍不到它。
  {
    const rt = makeReact()
    const mem = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
    // 看板的唯一真相是 project_session-state.md；搬进流水的落点是保留名 session-log.md。
    mem.readFile = (name) => Promise.resolve({
      content: name === 'project_session-state.md' ? TODO_DEMO : '# x',
      revision: 'e'.repeat(64),
    })
    mem.st.raw['session-log.md'] = '# 会话日志\n\n## 2026-12-01 22:29 · 上一段\n\n**做法**：啥也没干。\n'
    // 检查点聚合是可选能力（宿主没有 memory/checkpoints 就整块不出现）—— 这一屏要它出现，
    // 所以给它一个**带信封**的返回值：真宿主回的是 typert 的 `{ok, value}`，
    // 直接回裸对象的话 `unwrap()` 会把它当成 `value` 取出来 → undefined → 整块被当成「读不到」。
    mem.checkpoints = () => Promise.resolve({
      ok: true,
      value: {
        ok: true, truncated: false, skipped: 0,
        tasks: [
          { taskId: 'task-a', project: '合成项目', revision: 2, items: ['把看板接上', '补一条断言'] },
        ],
      },
    })
    mem.st.settings = DEFAULT_SETTINGS()
    mem.st.settings.experimental = { todoBoard: 1 }
    const loadedTodo = await loadClient(rt, {
      memory: mem,
      // 宿主侧的右栏注册表：没有它，apply 里那句 registerTodoBoardDefinition 直接返回 false，
      // 正文槽同样不会挂 —— 缺了它这一屏渲染不出来，且失败得很安静。
      sidebarRightTabs: { register: () => () => {} },
    })
    const reg = loadedTodo.regs.find((r) => r.spec && r.spec.key === 'sage-mem-todo')
    if (!reg) throw new Error('待办看板：正文组件没注册（experimental.todoBoard 没生效？）')
    let tree = await rt.settle(reg.comp, {})
    // 分组默认是收起的（看板的设计：先看组、再点开）。要拿来当结构守卫，条目本身也得在场 ——
    // 否则快照守住的只有「组标题卡」这一层，勾选框 / 行内标记 / 那几个小按钮一个都没守。
    click(btn(tree, '全部展开')[0])
    tree = await rt.settle(reg.comp, {})
    // 检查点那块同样是收起的（标题 + 条数）。展开它，快照才有「任务名 · 条目」这两层可守。
    const cpToggle = all(tree, (n) => n.type === 'button' && byClass('smem-todo-group-toggle')(n)
      && textOf(n).indexOf('检查点') >= 0)[0]
    if (!cpToggle) throw new Error('待办看板：检查点那块没渲染出来（夹具的信封形状又不对了？）')
    click(cpToggle)
    tree = await rt.settle(reg.comp, {})
    if (!all(tree, byClass('smem-todo-cp-item')).length) throw new Error('待办看板：检查点条目没画出来（快照会少一层）')
    if (!all(tree, byClass('smem-todo-group')).length) throw new Error('待办看板：一组都没画出来（快照会拍成空看板）')
    if (!all(tree, byClass('smem-todo-item')).length) throw new Error('待办看板：展开后一条待办都没画出来（快照会拍成空看板）')
    S('todo', null, '', '⑩ 待办看板（右栏页签：分组 / 勾选即搬家 / 检查点聚合）', serHtml(tree))
  }
  // ⑪ 初始记忆卡片（2.12.0）—— **README 一直在引用 `docs/images/initial-guide.png`，但这一屏
  //    从来没有屏定义**：那张图从 2.12.0 起就没再更新过，2026-12-04 清点生成物时才被发现。
  //    它落在「实验性」页签顶部，空库时卡片默认展开（那正是它要对人说的话）。
  //    夹具取**空库**：卡片展开态就是要给「刚装完、库里什么都没有」的人看的那一版。
  {
    const rt = makeReact()
    const mem = makeMemoryRemote([], [], {})
    mem.st.settings = DEFAULT_SETTINGS()
    const { comp: C } = await loadClient(rt, { memory: mem })
    let tree = await rt.settle(C, {})
    click(all(tree, (n) => n.type === 'button' && byClass('smem-tab')(n) && textOf(n) === '实验性')[0])
    tree = await rt.settle(C, {})
    // 自检：空屏拍成快照，守护的是一张白纸。
    if (!all(tree, byClass('smem-guide')).length) throw new Error('初始记忆：卡片没渲染出来（快照会拍成空屏）')
    if (!all(tree, byClass('smem-guide-preview')).length) throw new Error('初始记忆：提示词正文没摊开（卡片应该是展开态）')
    S('initial-guide', 'docs/images/initial-guide.png', '初始记忆 —— 空库时这张卡默认展开：一段可复制 / 可下载的提示词，粘给会话里的 agent，它会先读你已有的库再动手。插件自己一个记忆文件都不写。', '⑪ 初始记忆（空库默认展开；复制 / 下载 / 复制失败兜底）', serHtml(tree), { height: 1700 })
  }
  // ⑬ 手搓的价值图（1200×630）—— 唯一一屏**不来自渲染树**的图：其余屏是界面截图，
  //    回答「长什么样」；这一张要回答「它能给我什么」，所以 HTML 自己写（见 promoPage()）。
  //    它也是唯一会进市场首页的「非截图」，`screenshots.json` 排第一。
  S('promo', 'docs/images/promo.png', '一页说清它能给你什么：每轮结束整理成 markdown、按问题检索注入、跨设备一条 ssh 带走。', '⑬ 价值图（手写 HTML：一句主标题 + 三步，1200×630）', promoPage(), { raw: true, width: 1200 })

  const head = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<title>sage-mem 档案馆界面 · 静态预览（假数据）</title>
<style>
/* 只为脱离宿主也能看：宿主主题变量的近似值（浅色档）。形状/间距/层级全部来自插件自己的 CSS。 */
:root{--dsw-alias-border-l1:#e3e6ec;--dsw-alias-border-l2:#cfd4de;--dsw-alias-bg-base:#fff;--dsw-alias-bg-layer-1:#fafbfc;--dsw-alias-bg-layer-2:#f4f6f9;--dsw-alias-bg-layer-3:#eef1f5;--dsw-alias-label-primary:#1f2430;--dsw-alias-label-secondary:#6b7280;--dsw-alias-brand-primary:#4d76e6;--dsw-alias-state-error-primary:#dc2626;--dsw-alias-state-success-primary:#16a34a;--dsw-alias-state-warning-primary:#d97706;}
body{margin:0;padding:24px 28px;background:#f7f8fa;color:#1f2430;font:14px/1.6 -apple-system,"Segoe UI",system-ui,sans-serif;}
h1{font-size:17px;margin:0 0 4px;}
.note{font-size:12px;color:#6b7280;margin-bottom:10px;}
h2{font-size:13.5px;margin:26px 0 8px;color:#374151;}
.frame{border:1px solid #e3e6ec;border-radius:12px;background:#fff;padding:16px 18px;}
/* README 展示图用：一句说明 + 「界面预览 · 演示数据」标注，随图一起被截进去。 */
.caption{font-size:15px;font-weight:600;color:#1f2430;margin:0 0 4px;}
.watermark{font-size:11.5px;color:#9aa3af;margin:0 0 10px;}
</style>
<style>${capturedCss.join('\n')}</style>
</head><body>`

  const mock = `<script>
// 星图 canvas：把**真渲染器**画过的星核原样回放（位置/半径/颜色都来自渲染器），
// 底色与星尘只是近似 —— 这样静态稿上的星野就是产品算出来的那一张。
function hx(h, a){ var n = parseInt(h.slice(1), 16); return 'rgba(' + ((n>>16)&255) + ',' + ((n>>8)&255) + ',' + (n&255) + ',' + a + ')'; }
var REPLAY = (window.__SMAP_REPLAY__ || []);
document.querySelectorAll('canvas.smap-canvas').forEach(function(cv){
  var c = cv.getContext('2d'); if (!c) return;
  var W = 940, H = 520; cv.width = W*2; cv.height = H*2; c.setTransform(2,0,0,2,0,0);
  var bg = c.createLinearGradient(0,0,0,H); bg.addColorStop(0,'#0b1026'); bg.addColorStop(1,'#101731');
  c.fillStyle = bg; c.fillRect(0,0,W,H);
  for (var i = 0; i < 150; i++){ c.globalAlpha = 0.08 + 0.22*((i*37 % 100)/100); c.fillStyle = '#9fb3dd'; c.fillRect((i*97)%W, (i*53)%H, 1, 1); }
  c.globalAlpha = 1;
  REPLAY.forEach(function(p){
    var g = c.createRadialGradient(p.x,p.y,0,p.x,p.y,p.r*4.2);
    g.addColorStop(0, hx(p.f, 0.45)); g.addColorStop(1, hx(p.f, 0));
    c.fillStyle = g; c.beginPath(); c.arc(p.x,p.y,p.r*4.2,0,6.283); c.fill();
    c.globalAlpha = p.a; c.fillStyle = p.f; c.beginPath(); c.arc(p.x,p.y,p.r,0,6.283); c.fill(); c.globalAlpha = 1;
  });
});
</script>`

  // 一份屏定义 → 三种产物：开发预览（合并页 + 一屏一个文件）、README 图用 HTML、manifest。
  const manifest = []
  for (const s of secs) {
    const devFile = join(outDir, 'client-preview-' + s.id + '.html')
    // `raw` 那一屏（promo）自带整份文档：不套标题 / 假数据标注 / `.frame` —— 它不是截图。
    writeFileSync(devFile, s.raw ? s.body : head + `
<h1>${esc(s.title)}</h1>
<div class="note">假数据 · 静态预览，只这一屏。</div>
<div class="frame">${s.body}</div>
` + mock + `
</body></html>`, 'utf8')
    const rec = { id: s.id, title: s.title, caption: s.caption, out: s.out, file: devFile }
    if (s.width) rec.width = s.width
    if (s.height) rec.height = s.height
    if (s.anchor) rec.anchor = s.anchor
    if (s.raw) rec.raw = true
    if (s.out) {
      rec.readmeFile = join(outDir, 'client-readme-' + s.id + '.html')
      // 带锚点的屏：只改 README 图这份 HTML（补 id + 删掉锚点以上），开发预览与快照哈希不动。
      const fig = s.anchor ? withAnchor(s.body, s.anchorClass, s.anchor) + anchorScript(s.anchor) : s.body
      writeFileSync(rec.readmeFile, s.raw ? s.body : head + `
<div class="caption">${esc(README_HEADLINE[s.id] || '')}</div>
<div class="watermark">界面预览 · 演示数据（假数据，非真实记忆目录）</div>
<div class="frame">${fig}</div>
` + mock + `
</body></html>`, 'utf8')
    }
    manifest.push(rec)
  }
  const allFile = join(outDir, 'client-preview.html')
  writeFileSync(allFile, head + `
<h1>sage-mem 界面 · 静态预览</h1>
<div class="note">假数据。看的是「按钮找不找得到、信息层级清不清楚」。</div>
${secs.map((s) => '<h2>' + esc(s.title) + '</h2>'
    + (s.raw ? '<div class="note">（手搓的一页说明图，整页见 client-preview-promo.html —— 它不在这张合并页里）</div>'
      : '<div class="frame">' + s.body + '</div>')).join('\n')}
` + mock + `
</body></html>`, 'utf8')
  const mf = join(outDir, 'client-preview-manifest.json')
  writeFileSync(mf, JSON.stringify(manifest, null, 2) + '\n', 'utf8')
  console.log('preview written: ' + allFile)
  console.log('manifest written: ' + mf + '（' + manifest.length + ' 屏，其中发布 ' + manifest.filter((m) => m.out).length + ' 张）')
}

// ════════════════════════════════════════════════════════════════════════════
async function main() {
  if (process.argv.includes('--preview')) await emitPreview()

  // ── 1. 归档是筛选维度：状态 / 类型 / 标签 组内 OR、组间 AND ────────────────
  group('1. 状态筛选（默认 活动中 → 已归档 → 全部）+ 混合列表')
  {
    const rt = makeReact()
    const mem = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
    const { comp: C } = await loadClient(rt, { memory: mem })
    const props = {}
    let tree = await rt.settle(C, props)

    const filters = all(tree, byClass('smem-filters'))[0]
    ok(!!filters, '文件列表有筛选条')
    const chips = all(filters, (n) => n.type === 'button' && String(n.props.className).indexOf('smem-chip') >= 0)
    ok(textOf(chips[0]) === '活动中3' && textOf(chips[1]) === '已归档2' && textOf(chips[2]) === '全部5',
      `状态组三项齐全且顺序是 活动中 → 已归档 → 全部（实际 ${chips.slice(0, 3).map(textOf).join(' / ')}）`)
    ok(chips[0].props['data-on'] === '1', '状态默认「活动中」（第一项）')
    ok(all(tree, byClass('smem-filters-label')).map(textOf).join(',').indexOf('状态') >= 0, '筛选条第一组标着「状态」')

    const toolbar = all(tree, byClass('smem-toolbar'))[0]
    ok(!!toolbar && all(toolbar, byClass('smem-chip')).length === 0,
      'R2：工具栏里不再有页签式视图切换（归档已变成筛选 chips）')

    ok(all(tree, byClass('smem-card')).length === 3 && all(tree, byClass('smem-card--archived')).length === 0,
      `默认「活动中」只显示活动卡、不混入档案馆（${all(tree, byClass('smem-card')).length} 张，其中归档 ${all(tree, byClass('smem-card--archived')).length} 张）`)
    ok(btn(tree, '归档').length === 3, '每张活动卡一个「归档」按钮')
    ok(all(tree, byClass('smem-filter-summary')).length === 0, '默认「活动中」不算筛选：不亮筛选摘要、不亮清除')
    const badge = all(tree, byClass('smem-badge'))[0]
    ok(textOf(badge).indexOf('活动中 3') >= 0 && textOf(badge).indexOf('已归档 2') >= 0, `头部两边计数都在（${textOf(badge)}）`)

    const chipIn = (t, text) => all(all(t, byClass('smem-filters'))[0], (n) => n.type === 'button' && String(n.props.className).indexOf('smem-chip') >= 0 && textOf(n) === text)[0]

    // 「全部」是显式筛选（偏离默认）：活动与归档同屏，并出现可撤掉的状态摘要
    click(chipIn(tree, '全部5'))
    tree = await rt.settle(C, props)
    ok(all(tree, byClass('smem-card')).length === 5, `选「全部」时活动与归档同屏（${all(tree, byClass('smem-card')).length} 张卡）`)
    ok(all(tree, byClass('smem-card--archived')).length === 2, '其中 2 张是归档卡（灰系）')
    const archCards0 = all(tree, byClass('smem-card--archived'))
    ok(archCards0.length === 2 && archCards0.every((c) => btn(c, '编辑').length === 1 && btn(c, '恢复').length === 1),
      '两张归档卡各带「编辑」「恢复」')
    ok(all(tree, byClass('smem-filter-summary')).length === 1 && textOf(all(tree, byClass('smem-filter-summary'))[0]).indexOf('状态：全部') >= 0,
      '选「全部」后摘要写明 状态：全部（可单独撤掉）')

    click(chipIn(tree, '已归档2'))
    tree = await rt.settle(C, props)
    ok(all(tree, byClass('smem-card')).length === 2 && all(tree, byClass('smem-card--archived')).length === 2,
      '状态=已归档：只剩 2 张归档卡')
    ok(treeText(tree).indexOf('档案馆里的记忆不参与检索与星图') >= 0, '专看归档时有一句「这是什么」的说明')
    ok(btn(tree, '归档').length === 0, '状态=已归档时不出现活动卡的「归档」按钮')

    click(chipIn(tree, '项目1'))
    tree = await rt.settle(C, props)
    ok(all(tree, byClass('smem-card--archived')).length === 1, '组间 AND：已归档 × 项目 = 1 条')
    ok(textOf(all(tree, byClass('smem-badge'))[0]).indexOf('筛出 1 / 2') >= 0, '筛选后头部给出「筛出 x / y」')

    typeInto(all(tree, byClass('smem-search'))[0], '停掉')
    tree = await rt.settle(C, props)
    ok(all(tree, byClass('smem-card--archived')).length === 1, '再与搜索框 AND（仍 1 条）')
    typeInto(all(tree, byClass('smem-search'))[0], '不存在的词')
    tree = await rt.settle(C, props)
    ok(all(tree, byClass('smem-card')).length === 0 && treeText(tree).indexOf('没有符合搜索或筛选条件的文件') >= 0, '搜不到时给的是筛选空态')

    click(btn(tree, '清除筛选')[0])
    tree = await rt.settle(C, props)
    ok(all(tree, byClass('smem-card')).length === 3 && all(tree, byClass('smem-card--archived')).length === 0,
      '「清除筛选」把状态复位到默认「活动中」（回到 3 张活动卡）')
    ok(chipIn(tree, '活动中3').props['data-on'] === '1' && all(tree, byClass('smem-filter-summary')).length === 0,
      '清除后第一项「活动中」重新选中、摘要收起')
  }

  // ── 2. 归档条目灰系 + 两个按钮绝不跟着灰 ─────────────────────────────────
  group('2. 归档条目：灰的是内容，不是按钮')
  {
    const rt = makeReact()
    const mem = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
    const { comp: C } = await loadClient(rt, { memory: mem })
    let tree = await rt.settle(C, {})
    // 界面改版：默认「活动中」不显示归档卡 —— 要看归档条，先切到「已归档」
    click(all(tree, (n) => n.type === 'button' && byClass('smem-chip')(n) && textOf(n) === '已归档2')[0])
    tree = await rt.settle(C, {})
    const card = all(tree, byClass('smem-card--archived'))[0]
    ok(!!card && String(card.props.className).indexOf('smem-card--archived') >= 0, '归档卡带灰系 class')
    const editBtn = btn(card, '编辑')[0]
    const restBtn = btn(card, '恢复')[0]
    const purgeBtn = btn(card, '彻底删除')[0]
    ok(!!editBtn && !!restBtn, '归档卡同时有「编辑」与「恢复」')
    ok(editBtn && editBtn.props.disabled !== true && restBtn && restBtn.props.disabled !== true, '两个按钮都不是禁用态')
    ok(!!purgeBtn, '归档卡多一个「彻底删除」入口（v1.1.0）')
    ok(purgeBtn && purgeBtn.props.disabled !== true, '「彻底删除」不是禁用态（先点开确认条，不会当场删）')
    ok(btn(card, '删除').length === 0, '没有裸的「删除」：归档上的不可逆动作必须自称「彻底删除」')

    const css = capturedCss.join('\n')
    const rule = (css.match(/\.smem-card--archived\{([^}]*)\}/) || [])[1] || ''
    ok(!!rule && !/opacity|filter|grayscale/.test(rule), `灰系不给整张卡加 opacity/filter（实际：${rule}）`)
    ok(!/\.smem-card--archived[^{]*\.smem-btn/.test(css), '灰系规则一条都不点按钮类')
    ok(/\.smem-card--archived .smem-card-title/.test(css), '灰系只点内容（标题/类型章/标签/正文）')
    void tree
  }

  // ── 2b. 彻底删除：两段式确认 + 带上归档代次 ──────────────────────────────
  // 为什么单独成组：这是归档卡上**唯一不可逆**的动作。点一下不能删，
  // 而且请求里必须带 `archivedAt` —— 宿主拿它核对「删的是不是用户确认过的这一版」。
  group('2b. 彻底删除：先问再删，且带上归档代次')
  {
    const rt = makeReact()
    const mem = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
    const { comp: C } = await loadClient(rt, { memory: mem })
    let tree = await rt.settle(C, {})
    const chipIn = (t, text) => all(all(t, byClass('smem-filters'))[0], (n) => n.type === 'button' && String(n.props.className).indexOf('smem-chip') >= 0 && textOf(n) === text)[0]
    click(chipIn(tree, '已归档2'))
    tree = await rt.settle(C, {})
    const cardOf = (t) => all(t, byClass('smem-card--archived')).find((c) => textOf(c).indexOf('feedback_old.md') >= 0)

    click(btn(cardOf(tree), '彻底删除')[0])
    tree = await rt.settle(C, {})
    const confirm = modalOf(tree)
    ok(!!confirm, '点「彻底删除」只弹出模态确认框，不直接删')
    ok(!!confirm && textOf(confirm).indexOf('不能恢复') >= 0 && textOf(confirm).indexOf('archive/') >= 0,
      '确认框写清「从 archive/ 里真的删掉、不能恢复」')
    ok(!!confirm && textOf(confirm).indexOf('恢复') >= 0, '确认框同时给出退路（要留就先恢复）')
    ok(!!confirm && modalTitleOf(tree).indexOf('feedback_old.md') >= 0,
      `模态标题写明要删的是哪一条（实际：${modalTitleOf(tree)}）`)
    ok(mem.st.calls.filter((c) => c[0] === 'deleteArchived').length === 0, '弹出确认框时没有发 deleteArchived 请求')
    ok(!!confirm && btn(confirm, '确认彻底删除').length === 1 && btn(confirm, '取消').length === 1,
      '确认框里是「确认彻底删除 / 取消」两个按钮')

    const callsBefore = mem.st.calls.length
    click(btn(confirm, '取消')[0])
    tree = await rt.settle(C, {})
    ok(all(tree, byClass('smem-modal-host')).length === 0, '取消后确认框收起（遮罩层一起消失）')
    ok(mem.st.archived.length === 2, '取消后归档区一条都没少')
    ok(mem.st.calls.length === callsBefore, '取消不产生任何写请求')

    click(btn(cardOf(tree), '彻底删除')[0])
    tree = await rt.settle(C, {})
    click(btn(modalOf(tree), '确认彻底删除')[0])
    tree = await rt.settle(C, {})
    const call = mem.st.calls.find((c) => c[0] === 'deleteArchived')
    ok(!!call && call[1] === 'feedback_old.md', `确认后调了 deleteArchived（${JSON.stringify(call)}）`)
    ok(!!call && call[2] === '2026-10-01 09:30', '请求带上列表里那条的展示时间 archivedAt')
    // 2.1.6（外部审查 Q07）：只带时间不够 —— 宿主真正拿来核对的是内容身份 revision。
    ok(!!call && call[3] === '9f8e7d6c5b4a3210@sha256:0123456789ab',
      '请求同时带上内容身份 revision（缺它宿主会拒绝，旧实现根本没传）', JSON.stringify(call?.[3]))
    ok(mem.st.archived.length === 1 && !mem.st.archived.some((x) => x.file === 'feedback_old.md'), '归档区里那条真的没了')
    ok(treeText(tree).indexOf('已彻底删除 feedback_old.md') >= 0, '删除后有明确反馈')
    ok(all(tree, byClass('smem-card--archived')).length === 1, '卡片从列表里消失')

    // 拒绝分支：宿主发现代次对不上 → 界面必须原样转述，且卡片还在
    const rt2 = makeReact()
    const mem2 = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
    mem2.st.refuseDelete = true
    const { comp: C2 } = await loadClient(rt2, { memory: mem2 })
    let t2 = await rt2.settle(C2, {})
    click(chipIn(t2, '已归档2'))
    t2 = await rt2.settle(C2, {})
    const card2 = all(t2, byClass('smem-card--archived')).find((c) => textOf(c).indexOf('feedback_old.md') >= 0)
    click(btn(card2, '彻底删除')[0])
    t2 = await rt2.settle(C2, {})
    click(btn(modalOf(t2), '确认彻底删除')[0])
    t2 = await rt2.settle(C2, {})
    ok(treeText(t2).indexOf('请在刷新') >= 0 || treeText(t2).indexOf('请刷新列表') >= 0, '宿主拒绝时把理由原样显示出来')
    ok(mem2.st.archived.length === 2, '被拒绝时归档区一条都没少')
    ok(all(t2, byClass('smem-card--archived')).length === 2, '被拒绝时卡片仍在列表里')
  }

  // ── 2c. 归档 / 删除 / 回滚 三种确认都走模态（2.5.0 起全部就地确认条改成模态）────
  // 与 2b 同一族：**两段式**没变（第一段是那颗按钮，第二段永远是模态），
  // 变的只是第二段挂在哪 —— 所以断言问的是「模态里有什么」「点一下有没有写盘」。
  group('2c. 归档 / 删除 / 回滚：确认都走模态，且「点第一下不写盘」')
  {
    const cardOf = (t, file) => all(t, byClass('smem-card')).find((c) => textOf(c).indexOf(file) >= 0)

    // a) 归档：理由输入框必须搬进模态，且理由随请求交给宿主
    {
      const rt = makeReact()
      const mem = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
      const { comp: C } = await loadClient(rt, { memory: mem })
      let tree = await rt.settle(C, {})
      click(btn(cardOf(tree, 'user_alpha.md'), '归档')[0])
      tree = await rt.settle(C, {})
      const m = modalOf(tree)
      ok(!!m, '点「归档」弹出模态确认框（不再在那一行里展开）')
      ok(modalTitleOf(tree).indexOf('user_alpha.md') >= 0, `标题写明归档哪一条（实际：${modalTitleOf(tree)}）`)
      ok(!!m && textOf(m).indexOf('随时可以恢复') >= 0, '正文仍写清「随时可以恢复」')
      ok(!!m && textOf(m).indexOf('归档理由（可留空）') >= 0, '「归档理由（可留空）」跟着输入框一起进了模态')
      const reasonInput = all(m || {}, (n) => n.type === 'input' && byClass('smem-input')(n))[0]
      ok(!!reasonInput, '模态里有理由输入框')
      ok(!mem.st.calls.some((c) => c[0] === 'archive'), '弹出确认框时不发 archive 请求')
      // Esc 是第三条出口（遮罩与「取消」之外）：document 级 keydown 由面板那一条 effect 统一收
      ok(fakeDoc.listenerCount('keydown') >= 1, '确认框打开时挂着 Esc 监听')
      fakeDoc.fire('keydown', { key: 'Escape' })
      tree = await rt.settle(C, {})
      ok(all(tree, byClass('smem-modal-host')).length === 0, '按 Esc 关掉确认框')
      ok(fakeDoc.listenerCount('keydown') === 0, '关掉后监听跟着摘掉（不留悬挂监听）')
      ok(!mem.st.calls.some((c) => c[0] === 'archive'), 'Esc 关闭同样一个字节都没动')

      click(btn(cardOf(tree, 'user_alpha.md'), '归档')[0])
      tree = await rt.settle(C, {})
      const reasonInput2 = all(modalOf(tree), (n) => n.type === 'input' && byClass('smem-input')(n))[0]
      ok(!!reasonInput2 && reasonInput2.props.value === '', '重新打开时理由框是空的（上次的草稿已清）')
      typeInto(reasonInput2, '已被新的偏好取代')
      tree = await rt.settle(C, {})
      ok(all(modalOf(tree) || {}, (n) => n.type === 'input')[0].props.value === '已被新的偏好取代',
        '输入框是受控的（打字立刻生效）')
      click(btn(modalOf(tree), '确认归档')[0])
      tree = await rt.settle(C, {})
      const aCall = mem.st.calls.find((c) => c[0] === 'archive')
      ok(!!aCall && aCall[1] === 'user_alpha.md' && aCall[2] === '已被新的偏好取代',
        `确认后带着模态里填的理由调 archive（${JSON.stringify(aCall)}）`)
      ok(all(tree, byClass('smem-modal-host')).length === 0, '归档完成后确认框收起')
    }

    // c) 删除：模态是危险色，取消一个字节都不动
    {
      const rt = makeReact()
      const mem = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
      const { comp: C } = await loadClient(rt, { memory: mem })
      let tree = await rt.settle(C, {})
      click(btn(cardOf(tree, 'project_beta.md'), '删除')[0])
      tree = await rt.settle(C, {})
      const m = modalOf(tree)
      ok(!!m, '点「删除」弹出模态确认框')
      ok(modalTitleOf(tree).indexOf('project_beta.md') >= 0, `标题写明删哪一条（实际：${modalTitleOf(tree)}）`)
      ok(!!m && textOf(m).indexOf('不进档案馆') >= 0, '正文说清删除与归档的区别（不进档案馆）')
      const okBtn = all(m || {}, (n) => n.type === 'button')[1]
      ok(!!okBtn && String(okBtn.props.className).indexOf('smem-btn-danger') >= 0, '确认键是危险色')
      ok(!mem.st.calls.some((c) => c[0] === 'deleteFile'), '弹出确认框时不发 deleteFile')
      click(btn(m, '取消')[0])
      tree = await rt.settle(C, {})
      ok(all(tree, byClass('smem-modal-host')).length === 0 && !mem.st.calls.some((c) => c[0] === 'deleteFile'),
        '取消后确认框收起、一个字节都没删')
      click(btn(cardOf(tree, 'project_beta.md'), '删除')[0])
      tree = await rt.settle(C, {})
      click(btn(modalOf(tree), '确认删除')[0])
      tree = await rt.settle(C, {})
      const dCall = mem.st.calls.find((c) => c[0] === 'deleteFile')
      ok(!!dCall && dCall[1] === 'project_beta.md', `确认后才调 deleteFile（${JSON.stringify(dCall)}）`)
      ok(!!dCall && dCall[2] && dCall[2].expectedRevision === 'b'.repeat(64),
        '删除带着确认时看到的内容版本（不是只交文件名）', JSON.stringify(dCall?.[2]))
      ok(treeText(tree).indexOf('已删除 project_beta.md') >= 0, '删除后有明确反馈')
    }

    // c2) 宿主发现内容版本已变：拒绝删除，文件仍在列表里
    {
      const rt = makeReact()
      const mem = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
      mem.st.refuseActiveDelete = true
      const { comp: C } = await loadClient(rt, { memory: mem })
      let tree = await rt.settle(C, {})
      click(btn(cardOf(tree, 'project_beta.md'), '删除')[0])
      tree = await rt.settle(C, {})
      click(btn(modalOf(tree), '确认删除')[0])
      tree = await rt.settle(C, {})
      const dCall = mem.st.calls.find((c) => c[0] === 'deleteFile')
      ok(!!dCall && dCall[2]?.expectedRevision === 'b'.repeat(64),
        '被拒绝的删除同样带着确认版本', JSON.stringify(dCall?.[2]))
      ok(treeText(tree).indexOf('文件在确认之后被改过') >= 0, '界面显示宿主的拒绝原因')
      ok(!!cardOf(tree, 'project_beta.md'), '拒绝后文件仍在列表里（没有假装删掉）')
    }

    // d) 回滚：模态标题写明哪个回滚点，正文写明作用范围
    {
      const rt = makeReact()
      const mem = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
      const ad = makeAutodreamRemote()
      ad.listSnapshots = () => Promise.resolve([{ name: 'snap-a', atHuman: '2026-10-30 12:00', files: 3, runId: 'run-1' }])
      const { comp: C } = await loadClient(rt, { memory: mem, autodream: ad })
      let tree = await rt.settle(C, {})
      click(btn(tree, '自动整理')[0])
      tree = await rt.settle(C, {})
      tree = await gotoSeg(rt, C, tree, '记录')
      click(btn(tree, '回滚')[0])
      tree = await rt.settle(C, {})
      const m = modalOf(tree)
      ok(!!m, '点「回滚」弹出模态确认框')
      ok(modalTitleOf(tree).indexOf('2026-10-30 12:00') >= 0, `标题写明回滚到哪个点（实际：${modalTitleOf(tree)}）`)
      ok(!!m && textOf(m).indexOf('范围：') >= 0, '正文写明这次回滚的作用范围')
      ok(!!m && textOf(m).indexOf('保护快照') >= 0, '正文说明会先存一份保护快照（这一步本身也可退）')
      ok(!ad.st.calls.some((c) => c[0] === 'rollback'), '弹出确认框时不发 rollback')
      click(btn(m, '取消')[0])
      tree = await rt.settle(C, {})
      ok(all(tree, byClass('smem-modal-host')).length === 0, '取消后确认框收起')
      click(btn(tree, '回滚')[0])
      tree = await rt.settle(C, {})
      click(btn(modalOf(tree), '确认回滚')[0])
      tree = await rt.settle(C, {})
      const rb = ad.st.calls.find((c) => c[0] === 'rollback')
      ok(!!rb && rb[1] && rb[1].snapshotId === 'snap-a', `确认后才调 rollback({snapshotId})（${JSON.stringify(rb)}）`)
    }
  }

  // ── 3. R4：归档编辑 = 原样文本进、原样文本出 ─────────────────────────────
  group('3. 归档编辑：原样文本（绝不重建 frontmatter）')
  {
    const rt = makeReact()
    const mem = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
    const { comp: C } = await loadClient(rt, { memory: mem })
    let tree = await rt.settle(C, {})
    const chipIn = (t, text) => all(all(t, byClass('smem-filters'))[0], (n) => n.type === 'button' && String(n.props.className).indexOf('smem-chip') >= 0 && textOf(n) === text)[0]
    click(chipIn(tree, '已归档2'))
    tree = await rt.settle(C, {})

    const card = all(tree, byClass('smem-card--archived')).find((c) => textOf(c).indexOf('feedback_old.md') >= 0)
    click(btn(card, '编辑')[0])
    tree = await rt.settle(C, {})
    const readCall = mem.st.calls.find((c) => c[0] === 'readArchived')
    ok(!!readCall && readCall[1] === 'feedback_old.md', `点「编辑」调了 readArchived（${JSON.stringify(readCall)}）`)
    const ta = all(tree, byClass('smem-ar-editor'))[0]
    ok(!!ta, '归档卡里出现原样文本编辑框（等宽 textarea）')
    ok(ta && ta.props.value === RAW_ARCHIVED['feedback_old.md'], '读到的全文与编辑框内容一字不差')
    ok(ta && ta.props.value.indexOf('custom_field: keep-me') >= 0 && ta.props.value.indexOf('archived_at:') >= 0,
      '（喂进去的正文带着自定义字段与归档留痕）')
    ok(!!findText(tree, '原样文本编辑'), '编辑框旁写明「原样文本编辑，不会被重新生成」')

    const SAVED = RAW_ARCHIVED['feedback_old.md'] + '\n改了一行：这条结论已经作废。\n'
    typeInto(ta, SAVED)
    tree = await rt.settle(C, {})
    const ta2 = all(tree, byClass('smem-ar-editor'))[0]
    ok(ta2 && ta2.props.value === SAVED, '编辑框内容是受控的（改完立刻生效）')
    click(btn(all(tree, byClass('smem-ar-edit'))[0], '保存')[0])
    tree = await rt.settle(C, {})
    const w = mem.st.calls.find((c) => c[0] === 'writeArchived')
    ok(!!w && w[1] === 'feedback_old.md', `保存调了 writeArchived（${w && w[1]}）`)
    ok(w && w[2] === SAVED, '交回的内容与编辑框里的一字不差（没有被重建）')
    ok(w && w[2].indexOf('custom_field: keep-me') >= 0 && w[2].indexOf("archived_reason: '结论已被 project_beta 取代'") >= 0,
      '自定义字段与 archived_reason 原样保留')
    ok(treeText(tree).indexOf('已保存 feedback_old.md') >= 0, '保存后有明确反馈')
    ok(all(tree, byClass('smem-ar-editor')).length === 0, '保存后编辑框收起')
  }

  // ── 4. 零归档项：状态 chip 仍在，编辑/恢复不出现 ─────────────────────────
  group('4. 空态：一个归档项都没有')
  {
    const rt = makeReact()
    const mem = makeMemoryRemote(ACTIVE, [])
    const { comp: C } = await loadClient(rt, { memory: mem })
    let tree = await rt.settle(C, {})
    const chipIn = (t, text) => all(all(t, byClass('smem-filters'))[0], (n) => n.type === 'button' && String(n.props.className).indexOf('smem-chip') >= 0 && textOf(n) === text)[0]
    ok(!!chipIn(tree, '已归档0'), '没有归档项时状态 chip 仍显示「已归档 0」')
    click(chipIn(tree, '已归档0'))
    tree = await rt.settle(C, {})
    ok(treeText(tree).indexOf('档案馆是空的') >= 0, '给的是「怎么放进来」的指引，不是空白')
    ok(all(tree, byClass('smem-card')).length === 0, '空态下没有卡片')
    ok(btn(tree, '编辑').length === 0 && btn(tree, '恢复').length === 0, '空态下没有「编辑 / 恢复」')
    click(chipIn(tree, '活动中3'))
    tree = await rt.settle(C, {})
    ok(all(tree, byClass('smem-card')).length === 3 && all(tree, byClass('smem-card--archived')).length === 0,
      '切到「活动中」：只有活动卡、没有灰卡')
  }

  // ── 4. 星图：暗星开关 + 本地过滤 + 点击恢复 ──────────────────────────────
  group('5. 星图：显示档案馆开关 / 本地过滤 / 暗星与恢复')
  {
    const rt = makeReact()
    // 星图这一屏只放 2 活 + 1 归档：断言能落到具体某一颗星上
    const mem = makeMemoryRemote([ACTIVE[0], ACTIVE[1]], [ARCHIVED[0]])
    const smap = makeStarmapRemote(mem, STAR_META)
    const { comp: C } = await loadClient(rt, { memory: mem, starmap: smap })
    const props = {}
    let tree = await rt.settle(C, props)
    click(btn(tree, '时间线')[0])
    tree = await rt.settle(C, props)
    // 这一组断言的是**画布上的几何**，只在空间视角成立 —— 2.4.1 起默认是列表视角，
    // 所以先显式切到「星空」。不是给测试开后门：默认视角是产品决定，依赖它的前提就该写出来。
    click(btn(tree, '星空')[0])
    tree = await rt.settle(C, props)

    ok(smap.st.calls.length >= 1 && smap.st.calls.every((c) => c === true),
      `星图用 listStars(true) 取数（实际 ${JSON.stringify(smap.st.calls)}）`)

    const toggle = btnHas(tree, '显示档案馆')[0]
    ok(!!toggle, '星图头部有「显示档案馆」开关')
    ok(toggle && toggle.props['aria-pressed'] === 'true', '开关默认开')
    ok(toggle && textOf(toggle) === '显示档案馆', `R1：开关只留文字、不挂数字（实际「${toggle && textOf(toggle)}」）`)
    ok(toggle && String(toggle.props.className).indexOf('smap-ar-toggle') >= 0 && String(toggle.props.className).indexOf('on') >= 0,
      'R5：开态带 on 类（状态感）')
    ok(treeText(tree).indexOf('档案馆 1 颗暗星') >= 0, '图例说明里点出暗星数量')
    ok(treeText(tree).indexOf('3 条') >= 0, '开着时计数 = 活星 + 归档星')

    const callsBefore = smap.st.calls.length
    click(btnHas(tree, '显示档案馆')[0])
    tree = await rt.settle(C, props)
    const off = btnHas(tree, '显示档案馆')[0]
    ok(off && off.props['aria-pressed'] === 'false' && String(off.props.className).indexOf('on') < 0,
      'R5：再点一次关掉（aria-pressed=false 且不带 on 类）')
    ok(treeText(tree).indexOf('2 条') >= 0, '关掉后计数只算活星')
    ok(treeText(tree).indexOf('颗暗星') < 0, '关掉后图例不再提暗星')
    ok(smap.st.calls.length === callsBefore, `关掉开关没有重新取数（调用次数 ${callsBefore} → ${smap.st.calls.length}）`)

    click(btnHas(tree, '显示档案馆')[0])
    tree = await rt.settle(C, props)
    ok(treeText(tree).indexOf('3 条') >= 0, '再打开，暗星回来')

    // 通过 canvas2d 兜底渲染器观察几何：归档星只画一个暗点
    rt.flushRaf()
    const node = [...rt.nodeCache.values()].find((nd) => nd.ctx2d)
    const allArcs = node ? node.ctx2d.arcs : []
    ok(allArcs.length > 0, 'canvas2d 渲染器真的跑过（记录到 arc 调用）')
    // 只看最后一帧：之前的帧可能还没有可见性标记
    const lastRender = allArcs.reduce((m, a) => Math.max(m, a.render), 0)
    const arcs = allArcs.filter((a) => a.render === lastRender)
    const byCenter = new Map()
    for (const a of arcs) {
      const key = Math.round(a.x) + ',' + Math.round(a.y)
      if (!byCenter.has(key)) byCenter.set(key, [])
      byCenter.get(key).push(a)
    }
    // 暗星的判据看**用色**：核心用 dimCss 出的 rgb(...)，活星核心用类型原色（#hex）。
    // 底盘的填充是径向渐变（对象），两边都有，不作为判据。
    const dimCenters = [...byCenter.entries()].filter(([, l]) => l.some((a) => /^rgb\(/.test(a.fill)) && !l.some((a) => /^#/.test(a.fill)))
    const dimArcs = dimCenters.length ? dimCenters[0][1] : []
    const liveCenters = [...byCenter.values()].filter((l) => l.some((a) => /^#/.test(a.fill)))
    ok(dimCenters.length === 1, `恰好一颗星走「暗星」分支（实际 ${dimCenters.length} 颗）`)
    ok(liveCenters.length >= 2, `活星仍是原色核心（实际 ${liveCenters.length} 颗）`)
    const num = (v) => (isFinite(v) ? v.toFixed(1) : 'n/a')
    const dimCore = dimArcs.filter((a) => /^rgb\(/.test(a.fill)).reduce((m, a) => Math.min(m, a.r), Infinity)
    const dimPad = dimArcs.reduce((m, a) => Math.max(m, a.r), 0)
    const dimCoreAlpha = dimArcs.filter((a) => /^rgb\(/.test(a.fill)).reduce((m, a) => Math.max(m, a.alpha), 0)
    const liveCore = liveCenters.length ? liveCenters[0].filter((a) => /^#/.test(a.fill)).reduce((m, a) => Math.min(m, a.r), Infinity) : 0
    ok(dimCore <= liveCore, `暗星核心不比活星大（暗星 ${num(dimCore)} ≤ 活星 ${num(liveCore)}）`)
    ok(dimPad >= liveCore * 2.5, `暗星底下垫了一层铺得开的淡底盘（最外圈 ${num(dimPad)} ≥ 2.5×${num(liveCore)}）`)
    ok(dimCoreAlpha >= 0.4 && dimCoreAlpha < 0.9, `暗星核心亮度在「看得见但不刺眼」区间（alpha=${dimCoreAlpha.toFixed(2)}）`)

    const dimArc = dimArcs[0]
    const canvasEl = all(tree, byClass('smap-canvas'))[0]
    ok(!!canvasEl && typeof canvasEl.props.onClick === 'function', '画布挂上了 onClick（命中检测入口在）')
    const ev = (x, y) => ({
      currentTarget: { getBoundingClientRect: () => ({ left: 0, top: 0, width: 940, height: 520 }) },
      clientX: x, clientY: y,
    })

    // 悬停：暗星要「临时点亮 + 提示里带文件名」，这是它能不能被发现的关键
    if (dimArc && canvasEl && typeof canvasEl.props.onMouseMove === 'function') {
      canvasEl.props.onMouseMove(ev(dimArc.x, dimArc.y))
      tree = await rt.settle(C, props)
      const tip = all(tree, byClass('smap-tip'))[0]
      ok(!!tip && textOf(tip).indexOf('feedback_old.md') >= 0, '悬停暗星 → 提示里带文件名')
      ok(!!tip && textOf(tip).indexOf('已归档') >= 0, '悬停暗星 → 提示里标明「已归档」')
      // 渲染器有 30fps 封顶：等过一帧再让它画，否则 tick 会被帧率门挡回去
      await new Promise((r) => setTimeout(r, 60))
      rt.flushRaf()
      const cur = node.ctx2d.renders
      const atDim = node.ctx2d.arcs.filter((a) => a.render === cur &&
        Math.round(a.x) === Math.round(dimArc.x) && Math.round(a.y) === Math.round(dimArc.y))
      ok(atDim.length >= 2 && atDim.some((a) => a.alpha >= 0.9),
        `悬停把暗星点亮（该点 ${atDim.length} 道 arc，最亮 alpha=${atDim.length ? Math.max(...atDim.map((a) => a.alpha)).toFixed(2) : 'n/a'}）`)
      canvasEl.props.onMouseLeave(ev(0, 0))
      tree = await rt.settle(C, props)
    } else {
      ok(false, '画布没有 onMouseMove（无法验证悬停点亮）')
    }

    // 点中暗星：故意从圆心偏 14px —— 暗星画出来只有 ~2px 半径，靠的是放大后的热区
    if (dimArc && canvasEl) {
      canvasEl.props.onClick(ev(dimArc.x + 14, dimArc.y))
      tree = await rt.settle(C, props)
      const panel = all(tree, byClass('smap-panel'))[0]
      ok(!!panel, '点在暗星圆心外 14px 也能打开详情（热区 ≥12px，不是只认那个小点）')
      ok(panel && textOf(panel).indexOf('已归档于 2026-10-01 09:30') >= 0, '面板显示「已归档于 X」')
      ok(panel && textOf(panel).indexOf('理由：结论已被 project_beta 取代') >= 0, '面板显示「理由 Y」')
      ok(panel && btnHas(panel, '恢复').length >= 1, '面板上有「恢复」按钮')
      ok(smap.st.reads.length === 0, '归档星不去打 readFile（不假装读得到 archive/ 正文）')
    } else {
      ok(false, '没能定位暗星圆心（无法验证点击）')
    }
    const panelNow = all(tree, byClass('smap-panel'))[0]
    if (panelNow) {
      const restoreBtn = btn(panelNow, '恢复到活动记忆')[0] || btn(panelNow, '恢复')[0]
      click(restoreBtn)
      tree = await rt.settle(C, props)
      const starRestore = mem.st.calls.find((c) => c[0] === 'restore')
      ok(!!starRestore && starRestore[1] === 'feedback_old.md', `星图上的恢复调了 remote.restore（${JSON.stringify(starRestore)}）`)
      ok(smap.st.calls.length > callsBefore && smap.st.calls.every((c) => c === true),
        `恢复后重新取数（listStars 调用 ${smap.st.calls.length} 次，全部 true）`)
      ok(treeText(tree).indexOf('显示档案馆') >= 0 && treeText(tree).indexOf('颗暗星') < 0, '恢复后归档星数归零')
    } else {
      ok(false, '详情面板没打开，星图上的恢复流程没跑')
    }
  }

  // ── 5. 时间线视图也认归档 ────────────────────────────────────────────────
  group('6. 时间线（默认视角）：归档星带「已归档」标记 + 视角双向切换')
  {
    const rt = makeReact()
    const mem = makeMemoryRemote([ACTIVE[0], ACTIVE[1]], [ARCHIVED[0]])
    const smap = makeStarmapRemote(mem, STAR_META)
    const { comp: C } = await loadClient(rt, { memory: mem, starmap: smap })
    const props = {}
    let tree = await rt.settle(C, props)
    click(btn(tree, '时间线')[0])
    tree = await rt.settle(C, props)
    // 2.4.1 的产品决定：这个标签**默认**打开列表视角，不再需要点一次内部按钮。
    // 这两条就是那个决定的守卫 —— 谁把默认值改回 "sky"，这里立刻红。
    ok(all(tree, byClass('smap-canvas')).length === 0, '进入这个标签默认是列表视角（没有画布）')
    ok(all(tree, byClass('smap-tl-item--arch')).length === 1, '时间线里归档条带 --arch 类（视觉上更轻）')
    ok(findText(tree, '已归档') !== null, '时间线里归档条打「已归档」标记')
    // 内部按钮「列表 | 星空」双向可用（星图不是只剩一半功能）
    click(btn(tree, '星空')[0])
    tree = await rt.settle(C, props)
    ok(all(tree, byClass('smap-canvas')).length === 1, '点「星空」切到空间视角（画布出现）')
    click(btn(tree, '列表')[0])
    tree = await rt.settle(C, props)
    ok(all(tree, byClass('smap-canvas')).length === 0 && all(tree, byClass('smap-tl-item--arch')).length === 1,
      '点「列表」切回列表视角（归档标记也回来）')
  }

  // ── 6. WebGL 主路径（真执行）：shader 里的归档档 + 两层几何 ────────────────
  group('7. 星图 WebGL 主路径：归档档进 shader + 暗星两层几何')
  {
    const rt = makeReact(makeGlNode)
    const mem = makeMemoryRemote([ACTIVE[0], ACTIVE[1]], [ARCHIVED[0]])
    const smap = makeStarmapRemote(mem, STAR_META)
    const { comp: C } = await loadClient(rt, { memory: mem, starmap: smap })
    let tree = await rt.settle(C, {})
    click(btn(tree, '时间线')[0])
    tree = await rt.settle(C, {})
    // WebGL 主路径只在空间视角跑 —— 2.4.1 起默认是列表，先切过去。
    click(btn(tree, '星空')[0])
    tree = await rt.settle(C, {})
    await new Promise((r) => setTimeout(r, 60))
    rt.flushRaf()
    const node = [...rt.nodeCache.values()].find((nd) => nd.gl)
    const gl = node && node.gl
    ok(!!gl, '拿到了假 WebGL 上下文（说明走的是主路径，不是 canvas2d 兜底）')
    ok(gl && gl._draws > 0, `WebGL 真的画了（drawArrays ${gl ? gl._draws : 0} 次）`)
    ok(gl && gl._shaders.some((s) => /vMeta1\.y < -0\.5/.test(s.src)),
      '星点 fragment shader 里编译进了「归档档」（vMeta1.y < -0.5）')
    ok(gl && gl._shaders.some((s) => /aFresh = 1\.0/.test(s.src)),
      'shader 里编译进了「悬停把暗星点亮」（aFresh = 1.0）')
    const verts = gl ? parseVerts(gl) : []
    // 2.7.2：顶点里的 birth 现在是**相对时间**（最老那颗星 = 0），
    // 所以判据从 `> 0` 改成 `>= 0` —— 远景尘星仍是 -1（不参与回放）。
    const drawn = verts.filter((v) => v.birth >= 0)
    const core = drawn.filter((v) => v.a === 1 && v.idx >= 0)
    // Float32Array 里的 0.26 不是精确的 0.26，比较得给容差
    const pad = drawn.filter((v) => Math.abs(v.a - 0.26) < 0.001 && v.idx === -1)
    const archCore = core.filter((v) => v.fresh === -1)
    const liveCore = core.filter((v) => v.fresh !== -1)
    ok(archCore.length === 6, `归档星的核心是一整块 quad（6 顶点，实际 ${archCore.length}）`)
    ok(pad.length === 6, `归档星底下垫了一层淡底盘（6 顶点，实际 ${pad.length}）`)
    ok(liveCore.length === 12, `两颗活星各一块核心 quad（12 顶点，实际 ${liveCore.length}）`)
    const ar = archCore[0] && archCore[0].r
    const pr = pad[0] && pad[0].r
    const lr = liveCore[0] && liveCore[0].r
    ok(ar != null && pr != null && lr != null && ar < lr, `暗星核心半径小于活星（${ar} < ${lr}）`)
    ok(pr != null && ar != null && pr > ar, `底盘比核心铺得开（${pr} > ${ar}）`)
    ok(pad.length && Math.abs(pad[0].a - 0.26) < 0.001 && archCore.length && archCore[0].a === 1,
      '底盘用 0.26 的淡 alpha、核心用满 alpha 走普通分支（hover 才点亮得起来）')
  }

  // ── 7b. 主题两档：宿主切主题 → 画布重建并换一整份色板 ────────────────────
  group('7b. 星图主题两档：切宿主主题换画布色板（浅色=暖纸，深色=夜空）')
  {
    const rt = makeReact(makeGlNode)
    const mem = makeMemoryRemote([ACTIVE[0], ACTIVE[1]], [ARCHIVED[0]])
    const smap = makeStarmapRemote(mem, STAR_META)
    fakeDoc.body.removeAttribute('data-ds-dark-theme') // 从浅色档开始
    fakeObservers.length = 0
    const { comp: C } = await loadClient(rt, { memory: mem, starmap: smap })
    let tree = await rt.settle(C, {})
    click(btn(tree, '时间线')[0])
    tree = await rt.settle(C, {})
    // 色板是画布的东西 —— 默认列表视角下根本没有画布，先切到「星空」。
    click(btn(tree, '星空')[0])
    tree = await rt.settle(C, {})
    await new Promise((r) => setTimeout(r, 60))
    rt.flushRaf()

    // 渲染器会把每次编译的 shader 记在 gl._shaders 上（group 7 已经在用），
    // 所以「用哪一档色板」可以直接从编进去的底色常量读出来。
    const glNow = () => { const nd = [...rt.nodeCache.values()].find((x) => x.gl); return nd && nd.gl }
    const shaderSrc = () => { const g = glNow(); return g && g._shaders ? g._shaders.map((s) => s.src).join('\n') : '' }
    const dotBg = (t) => {
      const d = all(t, byClass('smap-dot'))[0]
      return d && d.props && d.props.style ? d.props.style.background : undefined
    }

    ok(!/0\.105, 0\.117, 0\.145/.test(shaderSrc()), '浅色档：画布底不是夜空那块深灰')
    ok(/0\.980, 0\.965, 0\.929/.test(shaderSrc()),
      '浅色档：画布底编进了暖纸 #faf6ed（0.980,0.965,0.929）')
    ok(dotBg(tree) === '#7c3aed', `浅色档：图例点用 语义类型色（用户=紫 #7c3aed；实际 ${dotBg(tree)}）`)

    // 宿主切深色 —— 真实链路就是 body 的这个属性变化，observer 负责把它变成重绘
    fakeDoc.body.setAttribute('data-ds-dark-theme', '')
    ok(fakeObservers.length >= 1, '星图挂了 body 属性监听（不是每次 render 现读属性）')
    fakeObservers.forEach((mo) => mo.cb())
    tree = await rt.settle(C, {})
    await new Promise((r) => setTimeout(r, 60))
    rt.flushRaf()
    ok(/0\.105, 0\.117, 0\.145/.test(shaderSrc()), '深色档：切主题后重新编了夜空底（渲染器真被重建）')
    ok(dotBg(tree) === '#a78bfa', `深色档：图例点用 语义类型色（用户=紫 #a78bfa；实际 ${dotBg(tree)}）`)
  }

  // ── 8. 体检：只读、硬问题与提示分开 ──────────────────────────────────────
  group('8. 体检：入口 + 硬问题 / 提示分区 + 只读')
  {
    const rt = makeReact()
    const mem = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
    mem.st.audit = AUDIT_WITH_PROBLEMS
    const { comp: C } = await loadClient(rt, { memory: mem })
    let tree = await rt.settle(C, {})
    // 头部带的体检徽标：**每个 tab 下**都看得见（这是「体检自己有一屏」能成立的前提）
    const badge = all(tree, (n) => n.type === 'button' && byClass('smem-tool-badge')(n) && textOf(n).indexOf('体检') === 0)[0]
    ok(!!badge && textOf(badge).indexOf('4 个问题') >= 0,
      `任何 tab 下头部都有「体检 4 个问题」徽标（实际：${badge ? textOf(badge) : '没有'}）`)

    // 页签顺序（2.5.0：六个收成四个；2.9.0：加「实验性」成为五个）：库里的事只有一屏 ——
    // 「库健康」= 体检（机器扫）＋冲突（要人裁决）。这里故意**不**给 conflict 面：旧宿主的
    // 能力降级路径只剩体检一张卡，页签数量与名字却不变（少一张卡 ≠ 少一个页签）。
    // 实验性排在最后：它是「选材」开关，先看库有没有事，再决定要不要动它。
    const tabLabels = all(tree, (n) => n.type === 'button' && byClass('smem-tab')(n)).map(textOf)
    ok(JSON.stringify(tabLabels) === JSON.stringify(['文件列表', '时间线', '自动整理', '库健康', '实验性', '外部访问']),
      `旧宿主（无 conflict 面）：六页签、外部访问排在最后（实际：${tabLabels.join(' / ')}）`)
    ok(!all(tree, (n) => n.type === 'button' && byClass('smem-tool-badge')(n) && textOf(n).indexOf('冲突') === 0)[0],
      '旧宿主（无 conflict 面）：凑不出一颗冲突徽标')

    // 点徽标就能切过去（徽标是「一直看得见」的那条路）
    click(badge)
    tree = await rt.settle(C, {})
    ok(mem.st.calls.some((c) => c[0] === 'audit'), '切到库健康这一屏会拉一次 audit')

    // 抽屉里不该再有体检：那边只剩两件「要动手」的事。
    // ⚠️ 「工具 ▾」只在文件列表这一屏渲染，所以要先切回去再验。
    click(all(tree, (n) => n.type === 'button' && byClass('smem-tab')(n) && textOf(n) === '文件列表')[0])
    tree = await rt.settle(C, {})
    const t2 = await openDrawer(rt, C, tree)
    const drawerLabels = all(t2, (n) => n.type === 'button' && byClass('smem-drawer-item')(n)).map(textOf)
    ok(!drawerLabels.some((x) => x.indexOf('体检') === 0), `抽屉里不再有「体检」（实际：${drawerLabels.join(' / ')}）`)
    click(btnHas(t2, '工具')[0]) // 收起抽屉
    tree = await rt.settle(C, {})
    // 再切回库健康那一屏看结果
    click(all(tree, (n) => n.type === 'button' && byClass('smem-tab')(n) && textOf(n) === '库健康')[0])
    tree = await rt.settle(C, {})

    const panel = all(tree, byClass('smem-tool-panel'))[0]
    ok(!!panel, '体检结果区出现')
    ok(panel && textOf(panel).indexOf('问题 4') >= 0, `头部给出问题总数（${panel ? textOf(panel).slice(0, 60) : ''}…）`)
    ok(panel && textOf(panel).indexOf('索引悬空') >= 0 && textOf(panel).indexOf('双链断链') >= 0, '硬问题按类分节')
    ok(panel && textOf(panel).indexOf('dangling_one.md') >= 0 && textOf(panel).indexOf('project_beta.md → [[not_there]]') >= 0,
      '每条给出文件名 + 一句话')

    const hardH = all(panel, byClass('smem-audit-h--hard')).map(textOf)
    ok(hardH.length >= 2 && !hardH.some((t) => t.indexOf('指向已归档') >= 0),
      `「指向已归档」不在硬问题（红）标题里（硬标题：${hardH.join(' | ')}）`)
    const hint = all(panel, byClass('smem-audit-hint'))[0]
    ok(!!hint && textOf(hint).indexOf('指向已归档') >= 0 && textOf(hint).indexOf('不计入问题') >= 0,
      '提示单独成块、并写明「不计入问题」')
    ok(!!hint && textOf(hint).indexOf('reference_gamma.md') >= 0 && textOf(hint).indexOf('不用改') >= 0,
      '提示里列出条目并说明「不用改」')

    const panelBtns = all(panel, (n) => n.type === 'button').map(textOf)
    ok(panelBtns.length === 1 && panelBtns[0] === '重新体检',
      `只读：面板里只有「重新体检」一个按钮（独立成屏后没有「收起」）、没有任何修补入口（实际：${panelBtns.join(' / ')}）`)
    // ⚠️ 这条是**看图**才发现的：三元链最后是 `: filesView` 兜底，audit 曾经落进 else 分支 →
    // 体检面板下面还跟着一整套文件卡片。DOM 断言当时只找「体检面板在不在」，没发现多了一屏。
    ok(all(tree, byClass('smem-card')).length === 0,
      `体检这一屏只有体检，不该再渲染文件列表卡片（实际 ${all(tree, byClass('smem-card')).length} 张）`)

    // 「点个★star」（2.16.0：从右下角常驻角标搬到头部状态行）。
    // 三条从设计来的硬约束，逐条写成断言 —— 它们都是**容易被后来的人改掉**的那种：
    //   ① 它是**链接**不是一次请求：没有关闭按钮（会说话的东西才需要关闭，一句灰字不需要）；
    //   ② **不显示数量**（32 这个数告诉人的是「不太火」，社会证明反而是负的）；
    //   ③ 角落那枚老角标**必须消失** —— 同一件事不摆第三个入口。
    const starCta = all(tree, (n) => n.type === 'a' && byClass('smem-star-cta')(n))[0]
    ok(!!starCta, '头部有「点个★star」链接')
    const ctaText = treeText(starCta || {})
    ok(ctaText.indexOf('点个★star') >= 0, `链接正文就是那几个字（实际：${ctaText}）`)
    ok(!/[0-9]/.test(ctaText), `不显示星数（出现数字就说明又开始报数了：${ctaText}）`)
    const starGlyph = all(starCta || {}, byClass('smem-star-glyph'))[0]
    ok(!!starGlyph && treeText(starGlyph) === '★',
      '★ 单独成一枚字形 —— 静止状态就靠它那点琥珀色被看见，不靠尺寸也不靠边框')
    ok(!!starCta && all(starCta, (n) => n.type === 'button').length === 0,
      '没有关闭按钮 —— 它是链接，不是一次请求')
    ok(!all(tree, (n) => n.props && n.props.className === 'smem-star-corner')[0],
      '2.16.0 起角落那枚角标不再渲染（旧形态不许回来）')
    const starTip = all(starCta || {}, byClass('smem-star-tip'))[0]
    // ⚠️ 末尾**故意没有右括号**，那是作者原话里的活人感。这条断言防的是「以后有人好心补上」。
    ok(!!starTip && treeText(starTip) === '作者真的很想要★（真的',
      `悬停浮窗与作者原话逐字一致（含故意缺的「）」，实际：${starTip ? treeText(starTip) : '没有浮窗'}）`)
    ok(!!starCta && starCta.props.target === '_blank' && String(starCta.props.rel).indexOf('noreferrer') >= 0,
      '新标签页打开、带 noreferrer')
    ok(!!starCta && String(starCta.props.href || '').indexOf('github.com/gezi-wen/sage-mem') >= 0,
      '指向仓库', starCta ? String(starCta.props.href) : '没有链接')
  }

  // ── 8i. 2.14.0 记忆治理：孤儿归档件 + 索引瘦身提案（两项都不进 problems）──────────
  // 这一组盯的坏法是「悄悄不显示」：problems 是 0，界面看起来一片健康，而治理发现的东西
  // 一条都看不见 —— 那正是这两项在 2.13 之前的处境（`indexOversize` 就是这么哑了好几版）。
  group('8i. 治理提案：没问题也要露出来（孤儿归档件 / 索引瘦身提案）')
  {
    const goTo = async (fixture, conflicts) => {
      const rt = makeReact()
      const mem = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
      mem.st.audit = fixture
      const { comp: C } = await loadClient(rt, { memory: mem, ...(conflicts ? { conflict: conflicts } : {}) })
      let tree = await rt.settle(C, {})
      click(all(tree, (n) => n.type === 'button' && byClass('smem-tab')(n) && textOf(n) === '库健康')[0])
      tree = await rt.settle(C, {})
      return { tree, panel: all(tree, byClass('smem-tool-panel'))[0] }
    }

    const { tree: gt, panel: gp } = await goTo(AUDIT_GOVERNANCE)
    ok(!!gp, '治理夹具下体检面板出现')
    ok(!!gp && textOf(gp).indexOf('没有问题') >= 0, `硬问题 0 → 徽标是「没有问题」（${gp ? textOf(gp).slice(0, 40) : ''}…）`)
    const hintBlocks = all(gp, byClass('smem-audit-hint')).map(textOf)
    ok(hintBlocks.length === 2, `两块提示（孤儿归档件 + 索引提案）都渲染了（实际 ${hintBlocks.length} 块）`)
    ok(hintBlocks.some((t) => t.indexOf('孤儿归档件（提示，不计入问题）') >= 0 && t.indexOf('2 条') >= 0),
      '孤儿归档件成块、并写明条数')
    ok(hintBlocks.some((t) => t.indexOf('原件 project_dead.md 已不在') >= 0), 'no_source 的条目写出原件名')
    ok(hintBlocks.some((t) => t.indexOf('与 reference_dup.md 内容完全相同') >= 0), 'duplicate 的条目写出对手件')
    ok(hintBlocks.some((t) => t.indexOf('索引瘦身提案（只报不改）') >= 0), '索引提案成块、标题写明只报不改')
    ok(hintBlocks.some((t) => t.indexOf('第 4 行') >= 0 && t.indexOf('gone.md') >= 0), '悬空条目指到行号与目标')
    ok(hintBlocks.some((t) => t.indexOf('第 42 行') >= 0 && t.indexOf('254 字') >= 0), '超长行给出行号与字数')
    // 「复制修复提示词」原先只在 problems>0 或冲突>0 时出现 —— 治理提案永远够不到它。
    ok(all(gt, (n) => n.type === 'button' && textOf(n) === '复制修复提示词').length === 1,
      '只有提案、没有硬问题时，「复制修复提示词」也要出现（否则治理没有出口）')
  }

  // ── 8j. 2.14.0：两个「进了 problems 却没渲染位置」的分类补上 ─────────────────
  group('8j. 索引变体 / 超线体积：进了 problems 就必须有地方显示')
  {
    const rt = makeReact()
    const mem = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
    mem.st.audit = AUDIT_UNMAPPED
    const { comp: C } = await loadClient(rt, { memory: mem })
    let tree = await rt.settle(C, {})
    click(all(tree, (n) => n.type === 'button' && byClass('smem-tab')(n) && textOf(n) === '库健康')[0])
    tree = await rt.settle(C, {})
    const panel = all(tree, byClass('smem-tool-panel'))[0]
    const hardH = all(panel, byClass('smem-audit-h--hard')).map(textOf)
    ok(hardH.some((t) => t.indexOf('索引有多份变体') >= 0), `索引变体有独立分节（硬标题：${hardH.join(' | ')}）`)
    ok(hardH.some((t) => t.indexOf('超线体积') >= 0), '超线体积有独立分节')
    ok(!!panel && textOf(panel).indexOf('memory.md') >= 0, '索引变体列出具体文件名')
    ok(!!panel && textOf(panel).indexOf('project_big.md') >= 0 && textOf(panel).indexOf('必须处置') >= 0,
      '超线体积列出文件名 + 档位')
    ok(!!panel && textOf(panel).indexOf('本屏分类表还没有对应这一类') < 0, '不再落到「分类表没有这一类」的兜底行')
  }

  // ── 8c. 库健康「复制修复提示词」（2.6.0）──────────────────────────────────
  // 三条是需求原话：按钮收在两组徽标之后（**只有一颗**）、**只在有问题时出现**、
  // 复制成功弹一条不挡操作的提示条（10 秒自收 / 换页签即收 / 能手动关）。
  // 提示词内部必须 A（体检要修）/ B（冲突只判断）两段分开 —— 一颗按钮不等于一段话。
  group('8c. 复制修复提示词：一颗按钮、只在有事时出现；回执 10s 自收 / 换页签即收 / 能手动关')
  {
    const copyBtns = (t) => all(t, (n) => n.type === 'button' && textOf(n) === '复制修复提示词')
    const toastOf = (t) => all(t, byClass('smem-toast'))[0]
    const toastText = '复制修复任务成功，请在会话中发送给智能体'

    // ① 只有体检有问题：头部一颗按钮，剪贴板里只有 A 段
    {
      const rt = makeReact()
      const mem = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
      mem.st.audit = AUDIT_WITH_PROBLEMS
      const { comp: C, clip, timers } = await loadClient(rt, { memory: mem })
      let tree = await rt.settle(C, {})

      const btns = copyBtns(tree)
      ok(btns.length === 1, `头部只有一颗「复制修复提示词」（实际 ${btns.length} 颗）`)
      ok(!!btns[0] && String(btns[0].props.title).indexOf('4 件事') >= 0,
        `title 说清这一颗管几件事（实际 ${btns[0] ? btns[0].props.title : '没有按钮'}）`)
      // 按钮在头部带、不在体检卡里 —— 卡里那句「只读」的断言（第 8 组）继续成立
      click(all(tree, (n) => n.type === 'button' && byClass('smem-tool-badge')(n) &&
        textOf(n).indexOf('体检') === 0)[0])
      tree = await rt.settle(C, {})
      const panel = all(tree, byClass('smem-tool-panel'))[0]
      ok(!!panel && all(panel, (n) => n.type === 'button').map(textOf).join('|') === '重新体检',
        `体检卡内部仍然只有「重新体检」一颗按钮（实际 ${panel ? all(panel, (n) => n.type === 'button').map(textOf).join('|') : '没有卡'}）`)

      click(copyBtns(tree)[0])
      tree = await rt.settle(C, {})
      const copied = clip.calls[0] || ''
      ok(clip.calls.length === 1, `剪贴板被写了一次（实际 ${clip.calls.length} 次）`)
      ok(copied.indexOf('这次只有 A') >= 0 && copied.indexOf('A · 体检问题') >= 0,
        '只有体检时：开场白说「只有 A」，且 A 段在')
      ok(copied.indexOf('B · 待裁决的矛盾') < 0, '没有冲突时不摆一段空的 B')
      ok(copied.indexOf('记忆目录：/tmp/memory') >= 0 && copied.indexOf('- dangling_one.md') >= 0,
        'A 段带着目录与逐条文件名')

      // 回执：下方一条、文案是约定的那句、带一颗 ×
      const toast = toastOf(tree)
      ok(!!toast, '复制成功后出现回执提示条')
      ok(!!toast && textOf(toast).indexOf(toastText) >= 0, `回执文案对得上（实际 ${toast ? textOf(toast) : '没有'}）`)
      ok(!!toast && all(toast, byClass('smem-toast-x')).length === 1, '回执上有「×」可以手动关')
      ok(!!toast && toast.props.role === 'status' && toast.props['aria-live'] === 'polite',
        '回执是 role=status / aria-live=polite（读屏能听到，不抢焦点）')

      // 10 秒自动收：计时器被拦下来了（证明「排的是 10 秒」），自己触发它
      ok(timers.length === 1, `复制后排了一个自动收条计时器（实际 ${timers.length} 个）`)
      if (timers.length) timers.shift()()
      tree = await rt.settle(C, {})
      ok(!toastOf(tree), '计时器触发后回执自己消失')

      // 换页签立刻收（必须切到**另一屏**：点当前页签不算切换，本来就不该清）
      click(copyBtns(tree)[0])
      tree = await rt.settle(C, {})
      ok(!!toastOf(tree), '再复制一次回执又出现')
      click(all(tree, (n) => n.type === 'button' && byClass('smem-tab')(n) && textOf(n) === '时间线')[0])
      tree = await rt.settle(C, {})
      ok(!toastOf(tree), '换页签后回执立刻消失（不用等 10 秒）')

      // 手动关：点 ×
      click(all(tree, (n) => n.type === 'button' && byClass('smem-tab')(n) && textOf(n) === '库健康')[0])
      tree = await rt.settle(C, {})
      click(copyBtns(tree)[0])
      tree = await rt.settle(C, {})
      const t2 = toastOf(tree)
      ok(!!t2, '回到库健康再复制，回执再次出现')
      click(all(t2, byClass('smem-toast-x'))[0])
      tree = await rt.settle(C, {})
      ok(!toastOf(tree), '点「×」可以手动关掉回执')
    }

    // ② 体检干净、也没有冲突 → 一颗都不出现
    {
      const rt = makeReact()
      const mem = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
      mem.st.audit = AUDIT_CLEAN
      const { comp: C } = await loadClient(rt, { memory: mem })
      const tree = await rt.settle(C, {})
      ok(copyBtns(tree).length === 0, '体检干净（只有归档链接提示）时头部没有复制按钮')
      ok(!!all(tree, (n) => n.type === 'button' && byClass('smem-tool-badge')(n) &&
        textOf(n).indexOf('体检') === 0)[0], '但体检徽标本身照旧在')
    }

    // ③ 体检干净、只有冲突待裁决：按钮同样出现，剪贴板里只有 B 段
    {
      const rt = makeReact()
      const mem = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
      mem.st.audit = AUDIT_CLEAN
      const cf = makeConflictRemote({ items: CONFLICT_ITEMS })
      const { comp: C, clip } = await loadClient(rt, { memory: mem, conflict: cf })
      let tree = await rt.settle(C, {})
      const btns = copyBtns(tree)
      ok(btns.length === 1, `只有冲突时也是一颗（实际 ${btns.length} 颗）`)
      ok(!!btns[0] && String(btns[0].props.title).indexOf('2 件事') >= 0,
        `title 数的是冲突条数（实际 ${btns[0] ? btns[0].props.title : '没有按钮'}）`)
      click(btns[0])
      tree = await rt.settle(C, {})
      const copied = clip.calls[0] || ''
      ok(copied.indexOf('这次只有 B') >= 0 && copied.indexOf('B · 待裁决的矛盾') >= 0,
        '只有冲突时：开场白说「只有 B」，且 B 段在')
      ok(copied.indexOf('A · 体检问题') < 0 && copied.indexOf('修复口径') < 0, '体检干净时不摆 A 段')
      ok(copied.indexOf('user_alpha.md') >= 0 && copied.indexOf('只做判断，不要改盘上的文件') >= 0,
        'B 段有记录、也写清了只判断不改盘')
      ok(copied.indexOf('已裁决') < 0, '已裁决的记录不进提示词')
    }

    // ④ 两边都有：一颗按钮、两段分开
    {
      const rt = makeReact()
      const mem = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
      mem.st.audit = AUDIT_WITH_PROBLEMS
      const cf = makeConflictRemote({ items: CONFLICT_ITEMS })
      const { comp: C, clip } = await loadClient(rt, { memory: mem, conflict: cf })
      let tree = await rt.settle(C, {})
      ok(copyBtns(tree).length === 1, '两边都有时仍然只有一颗（不是两颗）')
      click(copyBtns(tree)[0])
      tree = await rt.settle(C, {})
      const copied = clip.calls[0] || ''
      ok(copied.indexOf('这次两部分都有') >= 0, '开场白说清两部分都有')
      ok(copied.indexOf('A · 体检问题') >= 0 && copied.indexOf('B · 待裁决的矛盾') >= 0, 'A / B 两段都在')
      ok(copied.indexOf('A · 体检问题') < copied.indexOf('B · 待裁决的矛盾'), 'A 在前、B 在后')
      ok(copied.indexOf('【索引悬空】') > copied.indexOf('A · 体检问题') &&
        copied.indexOf('【索引悬空】') < copied.indexOf('B · 待裁决的矛盾'), '体检清单落在 A 段之内')
      ok(copied.indexOf('user_alpha.md') > copied.indexOf('B · 待裁决的矛盾'), '冲突条目落在 B 段之内')
    }

    // ⑤ 复制被拒 → 兜底模态把提示词摊出来（手动关）
    {
      const rt = makeReact()
      const mem = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
      mem.st.audit = AUDIT_WITH_PROBLEMS
      const { comp: C, clip } = await loadClient(rt, { memory: mem })
      clip.mode = 'reject'
      let tree = await rt.settle(C, {})
      click(copyBtns(tree)[0])
      tree = await rt.settle(C, {})
      ok(!toastOf(tree), '复制失败时不假装成功（没有回执条）')
      const modal = modalOf(tree)
      ok(!!modal, '复制失败时弹兜底模态')
      const ta = all(modal || {}, (n) => n.type === 'textarea')[0]
      ok(!!ta && String(ta.props.value).indexOf('【索引悬空】') >= 0, '模态里摊的是完整提示词')
      ok(!!ta && ta.props.readOnly === true, 'textarea 只读')
      const closeBtn = all(modal || {}, (n) => n.type === 'button' && textOf(n) === '关闭')[0]
      ok(!!closeBtn, '兜底模态有关闭按钮')
      click(closeBtn)
      tree = await rt.settle(C, {})
      ok(!modalOf(tree), '点关闭后模态消失')
    }
  }

  // ── 8b. 更新提示：只有真有新版才出现一条横幅 ─────────────────────────────
  group('8b. 更新提示：有新版本才出现，且「×」只关这一次')
  {
    const mk = (update) => {
      const rt = makeReact()
      const mem = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
      mem.st.audit = AUDIT_WITH_PROBLEMS
      mem.st.update = update
      return loadClient(rt, { memory: mem }).then(({ comp: C }) => rt.settle(C, {}).then((tree) => ({ rt, C, tree, mem })))
    }
    const isBanner = (n) => n.props && n.props.className === 'smem-update'

    const none = await mk({ current: '0.9.6', latest: '0.9.6', updateAvailable: false, rateLimited: false, error: '', releasesUrl: '' })
    // 正向判据先行：横幅挂在**头部带之后**（见 70-memory-panel.js 的 `smem-head` 与 `smem-update`）。
    // 「没找到横幅」这句话只有在「头部带与列表都在」时才有意义 —— 否则整棵树没渲染出来
    // 同样是「一条横幅都不出现」，而那种情况下这句会静静地绿（真空断言）。
    ok(!!all(none.tree, byClass('smem-head'))[0], '这一屏的头部带真的渲染出来了（否则「没有横幅」是空断言）')
    ok(all(none.tree, byClass('smem-card')).length >= ACTIVE.length,
      `文件列表照常列出全部活动记忆（${all(none.tree, byClass('smem-card')).length} 张卡 ≥ ${ACTIVE.length}）`)
    ok(!all(none.tree, isBanner)[0], '没有新版 → 一条横幅都不出现（查版本失败同理）')
    ok(none.mem.st.calls.some((c) => c[0] === 'checkUpdate'), '进面板会静默查一次版本')

    const some = await mk({
      current: '0.9.6', latest: '9.9.9', updateAvailable: true, rateLimited: false, error: '',
      releasesUrl: 'https://github.com/gezi-wen/sage-mem/releases',
    })
    const banner = all(some.tree, isBanner)[0]
    ok(!!banner, '有新版本 → 出现一条横幅')
    const bt = treeText(banner || {})
    ok(bt.indexOf('9.9.9') >= 0 && bt.indexOf('0.9.6') >= 0, `横幅写明新版本与当前版本（${bt}）`)
    const upLink = all(banner, (n) => n.type === 'a')[0]
    ok(!!upLink && String(upLink.props.href).indexOf('releases') >= 0, '带「看更新内容」的链接（地址由宿主给）')

    click(all(banner, (n) => n.type === 'button')[0])
    const after = await some.rt.settle(some.C, {})
    // 同理的正向判据：关闭动作发生在「横幅与头部带同时在」的那棵树上，所以这一轮里
    // 「头部带还在」是「横幅走了」的必要背景 —— 少了它，整屏变空也会让下面那句绿。
    ok(!!all(after, byClass('smem-head'))[0], '点「×」之后头部带还在（证明走的是横幅，不是整屏）')
    ok(all(after, byClass('smem-card')).length >= ACTIVE.length,
      `点「×」之后文件列表还在（${all(after, byClass('smem-card')).length} 张卡）`)
    ok(!all(after, isBanner)[0], '点「×」→ 横幅消失（这次不看）')
    ok(!!all(after, byClass('smem-star-cta'))[0], '头部那枚「点个★star」不受横幅关闭影响')
  }

  // ── 8c. 锁定：按钮排在「编辑」与「归档」之间，锁上就拒绝归档 ──────────────
  group('8c. 锁定：按钮位置 + 归档被拒')
  {
    const rt = makeReact()
    const mem = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
    const { comp: C } = await loadClient(rt, { memory: mem })
    let tree = await rt.settle(C, {})

    const cardBtns = (t) => all(all(t, byClass('smem-card'))[0], (n) => n.type === 'button')
    let labels = cardBtns(tree).map(textOf)
    ok(labels[0] === '编辑' && String(labels[1]).indexOf('锁定') >= 0 && labels[2] === '归档',
      `卡片按钮顺序是「编辑 / 锁定 / 归档 / 删除」（实际：${labels.join(' | ')}）`)

    click(cardBtns(tree)[1]) // 点「锁定」
    tree = await rt.settle(C, {})
    ok(mem.st.calls.some((c) => c[0] === 'setLocked' && c[2] === true), '点了会调 memory.setLocked(file, true)')

    labels = cardBtns(tree).map(textOf)
    ok(String(labels[1]).indexOf('已锁定') >= 0, `锁定后按钮变成「已锁定」（实际：${labels.join(' | ')}）`)
    const archBtn = all(all(tree, byClass('smem-card'))[0], (n) => n.type === 'button' && textOf(n) === '归档')[0]
    ok(!!archBtn && archBtn.props.disabled === true, '锁定的卡片上「归档」被禁用（点不动，不是点了才失败）')

    click(cardBtns(tree)[1]) // 再点一次 → 解锁
    tree = await rt.settle(C, {})
    ok(mem.st.calls.some((c) => c[0] === 'setLocked' && c[2] === false), '再点一次是解锁（setLocked(file, false)）')
    labels = cardBtns(tree).map(textOf)
    ok(String(labels[1]).indexOf('已锁定') < 0, '解锁后按钮回到「锁定」')
  }

  // ── 8d. 「自动整理」一屏里包含「自动归档」：写明用处 + 两档策略 + 阈值可改 ──────
  group('8d. 自动整理 → 自动归档卡：用处 + 两档策略 + 阈值可改（五页签）')
  {
    const rt = makeReact()
    const mem = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
    const ad = makeAutodreamRemote()
    // 2.0.0 的宿主有 conflict 面；2.5.0 把冲突并进「库健康」，页签只剩四个；2.9.0 又加了第五个「实验性」（有意更改的快照断言）。
    const cf = makeConflictRemote({ items: CONFLICT_ITEMS })
    const { comp: C } = await loadClient(rt, { memory: mem, autodream: ad, conflict: cf })
    let tree = await rt.settle(C, {})

    const tabBtns = (t) => all(t, (n) => n.type === 'button' && byClass('smem-tab')(n))
    const tabs = tabBtns(tree).map(textOf)
    ok(JSON.stringify(tabs) === JSON.stringify(['文件列表', '时间线', '自动整理', '库健康', '实验性', '外部访问']),
      `六页签、外部访问排在最后（实际：${tabs.join(' / ')}）`)

    // 自动归档与自动做梦现在同屏（两张模块卡堆叠），断言必须在**这张卡里**找，
    // 不能拿整棵树找 —— 否则「三个阈值输入框」会被隔壁自动做梦的数字框挤成 8 个。
    const archivePane = (t) => all(t, byClass('smem-archive-settings'))[0]
    click(tabBtns(tree).find((b) => textOf(b) === '自动整理'))
    tree = await rt.settle(C, {})
    ok(!!archivePane(tree), '自动整理这一屏里有「自动归档」卡（与自动做梦堆叠）')
    ok(!!all(tree, byClass('smem-autodream'))[0], '同一屏里也有「自动做梦」卡')
    const pane = treeText(archivePane(tree))

    // ① 写明用处（他点名要求的那条）
    ok(/archive\//.test(pane), '写清归档去哪：移进 archive/')
    ok(/不删|不是删除/.test(pane), '写清「归档不是删除」')
    ok(/恢复/.test(pane), '写清「随时可以恢复」')
    // 「锁定 / feedback_* 不入选」那句跟随阈值一起挪到了「设置」段（见 ③），这里不再重复断言。

    // ② 两档策略留在这张卡里（一处设定）；「关闭」2.5.0 起交给卡头的开关，不再占一档
    // 3.5.0：「档位」字段对齐界面定稿 —— 标签是「档位」、左标签 + 右分段、说明另起一行。
    const paneEl = archivePane(tree)
    const cardTitle = textOf(all(paneEl, byClass('smem-modcard-title'))[0])
    ok(cardTitle === '自动归档', `卡片标题仍是「自动归档」（实际：${cardTitle}）`)
    const modeRow = all(paneEl, byClass('smem-archive-mode-row'))[0]
    ok(!!modeRow, '档位是独立的一行（.smem-archive-mode-row）')
    const modeLabel = modeRow && all(modeRow, (n) => n.type === 'span' && byClass('smem-autodream-key')(n))[0]
    ok(!!modeLabel && textOf(modeLabel) === '档位', `档位行的字段标签是「档位」（实际：${modeLabel ? textOf(modeLabel) : '无'}）`)
    const rowBtns = modeRow ? all(modeRow, (n) => n.type === 'button').map(textOf) : []
    ok(JSON.stringify(rowBtns) === JSON.stringify(['只出报告', '满足条件自动跑']),
      `左标签右边紧跟着两档分段（实际：${rowBtns.join(' / ')}）`)
    ok(rowBtns.indexOf('关闭') < 0, '「关闭」不再是一档（开关是唯一的关闭入口）')
    const segLabels = all(archivePane(tree), (n) => n.type === 'button').map(textOf)
    ok(segLabels.indexOf('只出报告') >= 0 && segLabels.indexOf('满足条件自动跑') >= 0,
      `两档策略都在这张卡里（${segLabels.filter((x) => /只出报告|自动跑/.test(x)).join(' / ')}）`)
    const sw = all(archivePane(tree), (n) => n.type === 'button' && byClass('smem-switch')(n))[0]
    ok(!!sw && sw.props['aria-checked'] === 'true', '卡头开关表达当前是「开」（aria-checked=true）')
    // 说明另起一行（不在字段行里）；当前档的说明跟着档位走
    const modeNote = all(paneEl, byClass('smem-archive-mode-note'))[0]
    ok(!!modeNote && modeNote !== modeRow, '说明是字段行之外的独立一段（.smem-archive-mode-note）')
    ok(!!modeNote && textOf(modeNote) === '只出报告是最保守的一档：只把「哪些会被收走」列进报告，一个文件都不动。',
      `默认档（只出报告）的说明对齐定稿（实际：${modeNote ? textOf(modeNote) : '无'}）`)
    ok(!!modeNote && all(modeNote, (n) => n.type === 'button').length === 0, '说明段里没有混进控件')
    click(all(archivePane(tree), (n) => n.type === 'button' && textOf(n) === '满足条件自动跑')[0])
    tree = await rt.settle(C, {})
    const autoNote = all(archivePane(tree), byClass('smem-archive-mode-note'))[0]
    ok(!!autoNote && textOf(autoNote) === '满足条件自动跑会真的把记忆移进 archive/ —— 只移不删，随时可以恢复。',
      `auto 档说明对齐定稿（真的移动文件、只移不删，实际：${autoNote ? textOf(autoNote) : '无'}）`)
    ok(treeText(archivePane(tree)).indexOf('这一档会自动降级成只出报告') >= 0, 'auto 档说清只读模式下的降级')
    ok(treeText(tree).indexOf('自动归档已设为「满足条件自动跑」') >= 0, '保存成功有明确反馈')

    // ③ 三个阈值在「设置」段（2.5.0 补：归档卡也有自己的运行 / 设置两段，
    //    照 2026-11-08 的要求 —— 设置页只留阈值那一块，其余归运行页）。
    click(all(archivePane(tree), (n) => n.type === 'button' && textOf(n) === '设置')[0])
    tree = await rt.settle(C, {})
    ok(all(archivePane(tree), (n) => n.type === 'button' && textOf(n) === '保存归档条件')[0],
      '切到「设置」段才看到阈值与保存按钮')
    ok(treeText(archivePane(tree)).indexOf('锁定') >= 0, '写明锁定的记忆不会被选中（在设置段里，与阈值同屏）')
    ok(treeText(archivePane(tree)).indexOf('三个阈值') < 0 && treeText(archivePane(tree)).indexOf('只出报告是最保守的一档') < 0,
      '运行段的档位与代价说明不在设置段里（两段真的分开）')
    const nums = all(archivePane(tree), (n) => n.type === 'input' && String((n.props || {}).className || '').indexOf('smem-num') >= 0)
    ok(nums.length === 3, `三个阈值输入框（实际 ${nums.length}）`)
    const vals = nums.map((n) => String(n.props.value))
    ok(vals.join(',') === '90,180,365', `输入框显示当前阈值（实际 ${vals.join(',')}）`)

    // ④ 改一个 → 保存 → 调 setConfig（带 archiveAfterDays*）
    typeInto(nums[0], '30')
    tree = await rt.settle(C, {})
    const saveBtn = all(archivePane(tree), (n) => n.type === 'button' && /保存/.test(textOf(n)))[0]
    ok(!!saveBtn, '有保存按钮')
    click(saveBtn)
    tree = await rt.settle(C, {})
    ok(ad.st.calls.some((c) => c[0] === 'setConfig' && c[1] && c[1].archiveAfterDaysProject === 30),
      '改阈值会调 setConfig({ archiveAfterDaysProject: 30 })', JSON.stringify(ad.st.calls.filter((c) => c[0] === 'setConfig')))

    // ⑤ 「档位」字段排布与说明的 CSS 守卫（对齐定稿的 .field / .lbl / .fld-note）
    const css = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8')
    ok(/\.smem-root \.smem-archive-mode-row\{ gap:4px 8px; \}/.test(css),
      '字段行与分段间距对齐定稿（gap:4px 8px）')
    ok(/\.smem-root \.smem-archive-mode-row \.smem-autodream-key\{ min-width:0; font-size:12\.5px; \}/.test(css),
      '字段标签不设 min-width、字号 12.5px（左标签紧挨右分段）')
    ok(/\.smem-root \.smem-archive-mode-note\{ font-size:12px; line-height:1\.55; color:var\(--sm-text-2\); \}/.test(css),
      '说明段字号 12px / 行高 1.55（对齐定稿 .fld-note）')
  }

  // ── 8e. 自动做梦的设置里不再重复放「自动归档」策略（一处设定） ──────────────
  group('8e. 自动归档策略只在一处（不重复摆放）')
  {
    const rt = makeReact()
    const mem = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
    const { comp: C } = await loadClient(rt, { memory: mem, autodream: makeAutodreamRemote() })
    let tree = await rt.settle(C, {})
    click(all(tree, (n) => n.type === 'button' && byClass('smem-tab')(n) && textOf(n) === '自动整理')[0])
    tree = await rt.settle(C, {})
    const segBtn = all(tree, (n) => n.type === 'button' && byClass('smem-subtab')(n) && textOf(n) === '设置')[0]
    click(segBtn)
    tree = await rt.settle(C, {})
    // 「设置」这一段属于自动做梦那张卡：只在这张卡里找，别拿整棵树（隔壁归档卡本来就有那两档）
    const adSettings = treeText(all(tree, byClass('smem-autodream'))[0])
    ok(adSettings.indexOf('记忆注入参数') >= 0, '（前提）确实在自动做梦的设置页上')
    ok(adSettings.indexOf('只出报告') < 0, '自动做梦的设置里不再有归档策略（只在隔壁「自动归档」卡里）')
  }
  // ── 8f. 头部带（界面改版重排）：标题行 / 徽标行 / 动作归工具栏 ───────────────
  group('8f. 头部带：标题行 → 徽标行；动作组在工具栏')
  {
    const rt = makeReact()
    const mem = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
    const { comp: C } = await loadClient(rt, { memory: mem })
    const tree = await rt.settle(C, {})
    const head = all(tree, byClass('smem-head'))[0]
    ok(!!head, '有头部带')
    const kids = (head.children || []).filter((x) => x && x.props)
    const cn = (n) => String((n.props && n.props.className) || '')
    const idx = (part) => kids.findIndex((n) => cn(n).indexOf(part) >= 0)
    ok(idx('smem-title-wrap') >= 0 && idx('smem-head-spacer') > idx('smem-title-wrap') && idx('smem-star-cta') > idx('smem-head-spacer'),
      `第一行顺序：标题 → 弹簧 → 点个★star（实际：${kids.map(cn).join(' / ')}）`)
    ok(idx('smem-badges') >= 0 && idx('smem-badges') > idx('smem-star-cta'), '徽标收在标题行下面的 smem-badges 组里')
    const badges = all(head, byClass('smem-badges'))[0]
    ok(!!badges && all(badges, byClass('smem-badge')).length === 1 && all(badges, byClass('smem-tool-badge')).length >= 1,
      '徽标行有计数徽标 + 体检/冲突徽标')
    // 动作组不再在头部带里，而是在工具栏（搜索 · 工具 · 打开文件夹 · 刷新 · [复制] · 添加记忆）
    ok(all(head, byClass('smem-toolbar-actions')).length === 0 && all(tree, byClass('smem-head-actions')).length === 0,
      '头部带里不再有旧的主操作组')
    const toolbar = all(tree, byClass('smem-toolbar'))[0]
    const tacts = all(toolbar || {}, byClass('smem-toolbar-actions'))[0]
    ok(!!tacts, '工具栏里有动作组 smem-toolbar-actions')
    const actLabels = (tacts ? all(tacts, (n) => n.type === 'button' && byClass('smem-btn')(n)) : []).map(textOf)
    ok(actLabels[0] === '打开记忆文件夹' && actLabels[1] === '刷新' && actLabels[actLabels.length - 1] === '+ 添加记忆',
      `工具栏动作顺序：打开记忆文件夹 / 刷新 / [+复制修复提示词] / + 添加记忆（实际：${actLabels.join(' / ')}）`)
    // CSS：弹簧仍在，头部允许换行；动作组跟着工具栏
    const css = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8')
    ok(/\.smem-head-spacer\{[^}]*flex:1/.test(css), '弹簧是 flex:1（吃掉标题行剩余空间）')
    ok(/\.smem-head\{[^}]*flex-wrap:wrap/.test(css), '头部带允许换行（flex-wrap:wrap）')
  }

  // ── 8g. remote 引用不稳定时不许滚成无限请求（issue #3）──────────────────
  group('8g. remote 引用不稳定 → 不进入无限请求循环')
  {
    const rt = makeReact()
    const mem = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
    const ad = makeAutodreamRemote()
    // 真实宿主的 ctx.get 每次返回新对象：effect 若依赖裸 remote，这里就会滚成几百次
    const { comp: C } = await loadClient(rt, { memory: mem, autodream: ad, unstableRemoteRefs: true })
    let tree = await rt.settle(C, {})
    click(all(tree, (n) => n.type === 'button' && byClass('smem-tab')(n) && textOf(n) === '自动整理')[0])
    tree = await rt.settle(C, {})
    // 再settle 几轮：稳定实现下不该产生新的拉取
    for (let i = 0; i < 4; i++) tree = await rt.settle(C, {})

    const pulls = () => ad.st.calls.filter((c) => ['status', 'listModels', 'getConfig', 'listReports', 'listSnapshots', 'listRuns'].indexOf(c[0]) >= 0).length
    const first = pulls()
    ok(first <= 12, `引用不稳定时也只拉一轮左右（实际 ${first} 次）`, JSON.stringify(ad.st.calls.slice(0, 14)))
    for (let i = 0; i < 3; i++) tree = await rt.settle(C, {})
    ok(pulls() === first, `后续渲染不再新增拉取（${first} → ${pulls()}）`)
    ok(treeText(tree).indexOf('记忆注入参数') >= 0 || treeText(tree).indexOf('自动做梦') >= 0, '面板照常渲染（没被循环卡死）')
  }

  // ── 8h. 错误分支必须能取到「错误详情」（2.14.0 修的 detail ReferenceError）──────
  // `detail()` 原在 `StarmapRuntime` IIFE 里，60-autodream-panel 的错误分支也在调它，
  // 于是 remote 一失败就抛 `ReferenceError: detail is not defined` —— 只有失败分支
  // 才触发，所以既有的 600+ 条渲染断言全绿。这里让 getSettings 直接 reject，走真分支。
  group('8h. 宿主报错 → 错误详情照样进界面（detail 作用域探测）')
  {
    const rt = makeReact()
    const mem = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
    const ad = makeAutodreamRemote()
    mem.getSettings = () => Promise.reject(new Error('probe-detail-not-defined'))
    const { comp: C } = await loadClient(rt, { memory: mem, autodream: ad })
    let tree = await rt.settle(C, {})
    click(all(tree, (n) => n.type === 'button' && byClass('smem-tab')(n) && textOf(n) === '自动整理')[0])
    tree = await rt.settle(C, {})
    for (let i = 0; i < 3; i++) tree = await rt.settle(C, {})
    const txt = treeText(tree)
    ok(txt.indexOf('probe-detail-not-defined') >= 0,
      '失败分支把宿主给的错误详情显示出来了（ReferenceError 时这里是空的）', txt.slice(0, 400))
  }

  group('9. 归档候选：理由 + 逐条 / 批量执行')
  {
    // 9a 逐条
    const rt = makeReact()
    const mem = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
    mem.st.cand = CANDIDATES
    const { comp: C } = await loadClient(rt, { memory: mem })
    let tree = await rt.settle(C, {})
    tree = await openTool(rt, C, tree, '归档候选')
    ok(mem.st.calls.some((c) => c[0] === 'archiveCandidates'), '点了就调 memory.archiveCandidates()')

    let panel = all(tree, byClass('smem-tool-panel'))[0]
    ok(!!panel && textOf(panel).indexOf('候选 2') >= 0, '候选区给出总数')
    const reasons = all(panel, byClass('smem-cand-reason')).map(textOf)
    ok(reasons.length === 2 && reasons.every((t) => t.indexOf('为什么建议归档：') >= 0),
      `每条候选都带「为什么建议归档」(${reasons.length} 条)`)
    ok(reasons.some((t) => t.indexOf('已 212 天未被注入（project 阈值 90 天）') >= 0), '理由用的是候选算出来的 reason 原文')
    ok(textOf(panel).indexOf('闲置 212 天 / 阈值 90 天') >= 0, '每条给出闲置天数与该类型阈值')
    ok(textOf(panel).indexOf('自动归档：只出报告') >= 0, '写明当前自动归档策略（默认只出报告）')

    const row = all(panel, byClass('smem-cand')).find((c) => textOf(c).indexOf('project_beta.md') >= 0)
    click(btn(row, '归档这一条')[0])
    tree = await rt.settle(C, {})
    panel = all(tree, byClass('smem-tool-panel'))[0]
    const candModal = modalOf(tree)
    ok(!!candModal && textOf(candModal).indexOf('把「project_beta.md」移进档案馆') >= 0, '逐条执行前要确认')
    ok(!!candModal && textOf(candModal).indexOf('随时可以恢复') >= 0, '确认框说明归档可恢复（不是删除）')
    click(btn(candModal, '确认归档')[0])
    tree = await rt.settle(C, {})
    const oneCall = mem.st.calls.find((c) => c[0] === 'archive')
    ok(!!oneCall && oneCall[1] === 'project_beta.md' && oneCall[2] === '已 212 天未被注入（project 阈值 90 天）',
      `逐条归档把候选的 reason 一起交回去（${JSON.stringify(oneCall)}）`)
    ok(treeText(tree).indexOf('已归档 1 条') >= 0, '逐条执行后有明确反馈')
    click(all(tree, (n) => n.type === 'button' && byClass('smem-chip')(n) && textOf(n).indexOf('已归档') === 0)[0])
    tree = await rt.settle(C, {})
    ok(all(tree, byClass('smem-card--archived')).length === 3, '归档后那张卡确实进了归档（切到已归档看，灰卡 3 张）')

    // 9b 批量（新运行时，两条候选都在活动里）
    const rt2 = makeReact()
    const mem2 = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
    mem2.st.cand = CANDIDATES
    const r2 = await loadClient(rt2, { memory: mem2 })
    let t2 = await rt2.settle(r2.comp, {})
    t2 = await openTool(rt2, r2.comp, t2, '归档候选')
    const p2 = all(t2, byClass('smem-tool-panel'))[0]
    const boxes = all(p2, (n) => n.type === 'input' && n.props.type === 'checkbox')
    ok(boxes.length === 2, `每条候选一个勾选框（${boxes.length} 个）`)
    const goOf = (t) => all(t, (n) => n.type === 'button' && textOf(n).indexOf('执行归档') === 0)[0]
    ok(!!goOf(t2) && goOf(t2).props.disabled === true, '一条没选时「执行归档」是禁用的')
    boxes[0].props.onChange()
    t2 = await rt2.settle(r2.comp, {})
    const go2 = goOf(t2)
    ok(!!go2 && go2.props.disabled !== true && textOf(go2) === '执行归档（选中 1 条）', `选中 1 条后按钮可用（${go2 && textOf(go2)}）`)

    // 全选 → 再点执行 → 确认
    click(btn(t2, '全选')[0])
    t2 = await rt2.settle(r2.comp, {})
    ok(textOf(goOf(t2)) === '执行归档（选中 2 条）', '「全选」把两条都勾上')
    click(goOf(t2))
    t2 = await rt2.settle(r2.comp, {})
    ok(treeText(t2).indexOf('把选中的 2 条一起移进档案馆') >= 0, '批量执行前要确认')
    click(btnHas(modalOf(t2), '确认归档')[0])
    t2 = await rt2.settle(r2.comp, {})
    const batch = mem2.st.calls.filter((c) => c[0] === 'archive')
    ok(batch.length === 2 && batch.every((c) => c[2].indexOf('未被注入') >= 0),
      `批量执行是逐条调 archive、每条都带候选理由（${batch.length} 次）`)
    ok(treeText(t2).indexOf('已归档 2 条') >= 0, '批量执行后有明确反馈')
    click(all(t2, (n) => n.type === 'button' && byClass('smem-chip')(n) && textOf(n).indexOf('已归档') === 0)[0])
    t2 = await rt2.settle(r2.comp, {})
    ok(all(t2, byClass('smem-card--archived')).length === 4, '两条都进了档案馆（切到已归档看，灰卡 4 张）')

    // 9c 零候选
    const rt0 = makeReact()
    const mem0 = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
    mem0.st.cand = { count: 0, candidates: [], autoArchive: 'off', thresholds: CANDIDATES.thresholds }
    const r0 = await loadClient(rt0, { memory: mem0 })
    let t0 = await rt0.settle(r0.comp, {})
    t0 = await openTool(rt0, r0.comp, t0, '归档候选')
    ok(treeText(t0).indexOf('按当前阈值没有可归档的') >= 0, '零候选给的是「按当前阈值没有可归档的」')
    ok(all(t0, byClass('smem-cand')).length === 0, '零候选时没有候选行')
    ok(treeText(t0).indexOf('自动归档：关') >= 0, 'autoArchive=off 时写明「关」')

    // 9d 2.5.0（D39）：自动归档关掉时，手动「执行归档」一起置灰 —— 清单照常可看。
    // 开关是唯一的关闭入口，关掉还说「能手动跑」等于开关只挡住了自动那部分。
    const rtOff = makeReact()
    const memOff = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
    memOff.st.cand = Object.assign({}, CANDIDATES, { autoArchive: 'off' })
    const rOff = await loadClient(rtOff, { memory: memOff })
    let tOff = await rtOff.settle(rOff.comp, {})
    tOff = await openTool(rtOff, rOff.comp, tOff, '归档候选')
    const pOff = all(tOff, byClass('smem-tool-panel'))[0]
    ok(all(pOff, byClass('smem-cand')).length === 2, '（前提）关闭状态下候选清单照常列出 2 条')
    ok(!!all(pOff, byClass('smem-modcard-off'))[0], '关闭状态下写明「一个文件都不动，候选只列在清单里」')
    const oneOff = all(pOff, (n) => n.type === 'button' && textOf(n) === '归档这一条')[0]
    ok(!!oneOff && oneOff.props.disabled === true, '关闭状态下「归档这一条」是禁用的')
    const goOff = all(pOff, (n) => n.type === 'button' && textOf(n).indexOf('执行归档') === 0)[0]
    ok(!!goOff && goOff.props.disabled === true, '关闭状态下「执行归档（选中 N 条）」是禁用的')
    // 【反向对照】把策略换回「只出报告」再点面板里的「刷新」重取一次 —— 按钮必须恢复可用，
    // 否则上面那两条「禁用」可能只是按钮本身就是坏的。
    memOff.st.cand = Object.assign({}, CANDIDATES, { autoArchive: 'report' })
    const againBtn = btnHas(all(tOff, byClass('smem-tool-panel'))[0], '刷新')[0]
    click(againBtn)
    tOff = await rtOff.settle(rOff.comp, {})
    const pBack = all(tOff, byClass('smem-tool-panel'))[0]
    ok(all(pBack, byClass('smem-modcard-off')).length === 0, '【反向对照】重取到「只出报告」后不再显示关闭说明')
    const oneBack = all(pBack, (n) => n.type === 'button' && textOf(n) === '归档这一条')[0]
    ok(!!oneBack && oneBack.props.disabled !== true, '【反向对照】「归档这一条」恢复可用')
  }

  // ── 10. 保留名原样编辑：读到的全文 = 交回的全文 ──────────────────────────
  group('10. 保留名：原样文本编辑（绝不重建 frontmatter）')
  {
    const rt = makeReact()
    const mem = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_RESERVED)
    mem.st.settings = { limits: {}, pendingLimits: {}, restartRequired: false, reserved: ['memory.md', 'session-log.md'], reservedExtra: [] }
    const { comp: C } = await loadClient(rt, { memory: mem })
    let tree = await rt.settle(C, {})
    tree = await openTool(rt, C, tree, '保留名编辑')
    ok(mem.st.calls.some((c) => c[0] === 'getSettings'), '打开时调 memory.getSettings() 取保留名清单')
    ok(!!btn(tree, 'memory.md')[0] && !!btn(tree, 'session-log.md')[0], '保留名都以 chip 列出')

    click(btn(tree, 'memory.md')[0])
    tree = await rt.settle(C, {})
    const readCall = mem.st.calls.find((c) => c[0] === 'readRaw')
    ok(!!readCall && readCall[1] === 'memory.md', `点名字调 readRaw（${JSON.stringify(readCall)}）`)
    const ta = all(tree, byClass('smem-ar-editor'))[0]
    ok(!!ta, '出现原样文本编辑框')
    ok(ta && ta.props.value === RAW_RESERVED['memory.md'], '读到的全文（含 frontmatter 注释与 archived_at）与编辑框一字不差')
    ok(treeText(tree).indexOf('不解析、也不重建 frontmatter') >= 0, '界面上说明了这是原样文本、与记忆表单的区别')

    const EDITED = RAW_RESERVED['memory.md'].replace('- [[project_beta]]', '- [[project_beta]]\n- [[new_entry]]')
    typeInto(ta, EDITED)
    tree = await rt.settle(C, {})
    click(btn(all(tree, byClass('smem-ar-edit'))[0], '保存')[0])
    tree = await rt.settle(C, {})
    const w = mem.st.calls.find((c) => c[0] === 'writeRaw')
    ok(!!w && w[1] === 'memory.md', `保存调了 writeRaw（${w && w[1]}）`)
    ok(w && w[2] === EDITED, '交回的内容与编辑框逐字节一致（注释、baseline、custom_field、archived_at 都在）')
    ok(treeText(tree).indexOf('已保存 memory.md') >= 0, '保存后有明确反馈')
  }

  // ── 11. 自动做梦设置：三档（含回读校验）+ 五个参数 + 保留名名单 ──────────
  group('11. 自动做梦 tab：自动归档三档 / 注入参数 / 保留名名单')
  {
    const rt = makeReact()
    const mem = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
    mem.st.settings = {
      limits: { maxResults: 10, maxChars: 1500, maxBaseline: 8, maxSessionBytes: 61440, staleDays: 1 },
      pendingLimits: { maxResults: 12, maxChars: 1500, maxBaseline: 8, maxSessionBytes: 61440, staleDays: 1 },
      restartRequired: true,
      reserved: ['memory.md', 'session-log.md', 'project_notes.md'],
      reservedExtra: ['project_notes.md'],
    }
    const ad = makeAutodreamRemote()
    const { comp: C } = await loadClient(rt, { memory: mem, autodream: ad })
    let tree = await rt.settle(C, {})
    click(btn(tree, '自动整理')[0])
    tree = await rt.settle(C, {})
    const cardByKey = (t, k) => all(t, (n) => n.props && n.props.key === k)[0]
    const chipIn = (t, k, label) => {
      const card = cardByKey(t, k)
      return card && all(card, (n) => n.type === 'button' && String(n.props.className).indexOf('smem-chip') >= 0 && textOf(n) === label)[0]
    }

    // 11.0 B3：二级分组三段都在，默认停在「运行」
    ok(!!segTab(tree, '运行') && !!segTab(tree, '设置') && !!segTab(tree, '记录'),
      '自动做梦有「运行 / 设置 / 记录」三段')
    ok(segTab(tree, '运行').props.className.indexOf('smem-subtab--on') >= 0, '默认停在「运行」')
    ok(!cardByKey(tree, 'limits') && !cardByKey(tree, 'reserved'), '「运行」段里不渲染设置那几张卡（分段是真的分段）')
    tree = await gotoSeg(rt, C, tree, '设置')
    ok(segTab(tree, '设置').props.className.indexOf('smem-subtab--on') >= 0, '点「设置」就切过去')
    ok(!!cardByKey(tree, 'limits') && !!cardByKey(tree, 'reserved'), '「设置」段里有注入参数与保留名名单')

    // 11a 三档策略 + 三个阈值**已挪到「自动归档」页签**（v0.9.9）——
    //      那页的断言在 8d/8e；这里不再重复。

    // 11b 回读校验：模拟「setConfig 静默忽略」，界面必须报错而不是说已保存。
    //      归档策略与这里同屏（2.5.0：自动整理 = 自动做梦 + 自动归档两张卡），不用切页签。
    ad.st.ignoreAutoArchive = true
    // 先让它处于 auto：这样下面「没生效时仍显示真实值」才有区分度（否则和默认档撞不出差别）
    ad.st.config.autoArchive = 'auto'
    const archiveCardOf = (t) => all(t, byClass('smem-archive-settings'))[0]
    const archiveSeg = (t, label) => {
      const card = archiveCardOf(t)
      return card && all(card, (n) => n.type === 'button' && String((n.props || {}).className || '').indexOf('smem-chip') >= 0 && textOf(n) === label)[0]
    }
    // 「关闭」不再是一档（2.5.0）：关掉它的是卡头那颗开关，真身仍是 autoArchive === 'off'
    const archiveSwitch = (t) => {
      const card = archiveCardOf(t)
      return card && all(card, (n) => n.type === 'button' && byClass('smem-switch')(n))[0]
    }
    ok(!!archiveSwitch(tree), '（前提）「自动归档」卡上有启停开关')
    ok(archiveSwitch(tree).props['aria-checked'] === 'true', '（前提）自动归档当前是开着的（auto）')
    click(archiveSwitch(tree))
    tree = await rt.settle(C, {})
    ok(ad.st.calls.some((c) => c[0] === 'getConfig'), '保存后会再 getConfig() 回读一次')
    ok(treeText(tree).indexOf('保存没生效') >= 0, '回读发现值没变 → 界面报错')
    ok(treeText(tree).indexOf('自动归档已设为「关闭」') < 0, '值没变时绝不谎报「已保存」')
    ok(archiveSwitch(tree).props['aria-checked'] === 'true', '没生效时界面仍显示真实值（开关仍是开）')
    ok(archiveSeg(tree, '满足条件自动跑') && archiveSeg(tree, '满足条件自动跑').props['data-on'] === '1',
      '没生效时两档里仍高亮真实值（auto）')

    // 11c 文件列表的候选区用同一套词（候选区的 autoArchive 来自 archiveCandidates，
    //     与 autodream 配置同源；这里把它设成与上面刚保存的同一个值来对照措辞）
    mem.st.cand = Object.assign({}, CANDIDATES, { autoArchive: 'auto' })
    click(btn(tree, '文件列表')[0])
    tree = await rt.settle(C, {})
    tree = await openTool(rt, C, tree, '归档候选')
    ok(treeText(tree).indexOf('自动归档：满足条件自动跑') >= 0,
      '候选区与这里用同一套档位措辞（自动归档：满足条件自动跑）')
    click(btn(tree, '自动整理')[0])
    tree = await rt.settle(C, {})
    tree = await gotoSeg(rt, C, tree, '设置')

    // 11d 五个注入参数 + 「当前 vs 重启后」（限定在 limits 那张卡里：高级设置里也有 .smem-num）
    const limCard = cardByKey(tree, 'limits')
    const nums = all(limCard, (n) => n.type === 'input' && String(n.props.className).indexOf('smem-num') >= 0)
    ok(nums.length === 5, `五个注入参数输入都在（实际 ${nums.length}）`)
    ok(nums.every((n) => n.props.min != null && n.props.max != null), '每个参数都带 min/max 范围')
    ok(nums[0].props.min === '1' && nums[0].props.max === '30', '一次注入条数的范围是 1–30（照抄 host clamp）')
    ok(nums[4].props.min === '0' && nums[4].props.max === '365', '新鲜度门槛的范围是 0–365')
    ok(treeText(tree).indexOf('有改动待生效') >= 0, 'restartRequired 时给出「有改动待生效」')
    ok(treeText(tree).indexOf('要重启 DSH 才生效') >= 0, '写明了「需重启 DSH 才生效」')
    ok(treeText(tree).indexOf('当前 10 → 重启后 12') >= 0, '当前生效与重启后的差别直接写在那一行上')
    ok(treeText(tree).indexOf('当前生效 1500') >= 0, '没差别的参数写「当前生效 X」')

    typeInto(nums[0], '12')
    tree = await rt.settle(C, {})
    click(btnHas(tree, '保存注入参数')[0])
    tree = await rt.settle(C, {})
    const setCall = mem.st.calls.filter((c) => c[0] === 'setSettings').pop()
    ok(!!setCall && setCall[1] && setCall[1].limits && setCall[1].limits.maxResults === 12,
      `保存走的是嵌套 patch {limits:{...}}（${JSON.stringify(setCall && setCall[1])}）`)
    ok(treeText(tree).indexOf('已保存 —— 需重启 DSH 才生效') >= 0, '保存后明说「需重启 DSH 才生效」')
    ok(all(cardByKey(tree, 'limits'), (n) => n.type === 'input' && String(n.props.className).indexOf('smem-num') >= 0)[0].props.value === '12',
      '保存后草稿跟着刷新')

    // 11e 保留名名单：内置固定不可删、用户的可删可加
    const resCard = cardByKey(tree, 'reserved')
    const fixed = all(resCard, byClass('smem-chip--fixed'))
    ok(fixed.length === 2 && fixed.map(textOf).join(' ').indexOf('memory.md') >= 0 &&
      fixed.map(textOf).join(' ').indexOf('session-log.md') >= 0,
      `两个内置名单独标成「固定」（${fixed.map(textOf).join(' / ')}）`)
    ok(fixed.every((c) => all(c, (n) => n.type === 'button').length === 0), '内置名没有删除按钮（删不掉）')
    const extraChip = all(resCard, byClass('smem-chip')).find((c) => textOf(c).indexOf('project_notes.md') >= 0)
    const xBtn = extraChip && all(extraChip, (n) => n.type === 'button')[0]
    ok(!!xBtn, '用户自己加的保留名带 ✕ 删除按钮')

    const addInput = all(resCard, (n) => n.type === 'input' && String(n.props.className).indexOf('smem-input') >= 0)[0]
    ok(!!addInput, '有「加入名单」的输入框')
    typeInto(addInput, 'notes_two.md')
    tree = await rt.settle(C, {})
    click(btnHas(cardByKey(tree, 'reserved'), '加入名单')[0])
    tree = await rt.settle(C, {})
    const addCall = mem.st.calls.filter((c) => c[0] === 'setSettings').pop()
    ok(addCall && addCall[1] && JSON.stringify(addCall[1].reserved) === JSON.stringify(['project_notes.md', 'notes_two.md']),
      `加入走 setSettings({reserved:[...]})（${JSON.stringify(addCall && addCall[1].reserved)}）`)

    const chip2 = all(cardByKey(tree, 'reserved'), byClass('smem-chip')).find((c) => textOf(c).indexOf('project_notes.md') >= 0)
    click(all(chip2, (n) => n.type === 'button')[0])
    tree = await rt.settle(C, {})
    const delCall = mem.st.calls.filter((c) => c[0] === 'setSettings').pop()
    ok(delCall && delCall[1] && JSON.stringify(delCall[1].reserved) === JSON.stringify(['notes_two.md']),
      `删除只删用户自己那条（${JSON.stringify(delCall && delCall[1].reserved)}）`)
    ok(all(cardByKey(tree, 'reserved'), byClass('smem-chip--fixed')).length === 2, '删完内置两个仍在（removed 只作用于 reservedExtra）')

    // 3.5.1：保留名块由 65 分片自己出一个根节点，多行控件都直接住在里面 ——
    // 以前根节点没有任何样式，chips / 输入 / 小标题 / 列表 / 保存按钮零间距贴在一起。
    const tidyScope = all(cardByKey(tree, 'reserved'), byClass('smem-tidy-scope'))[0]
    ok(!!tidyScope, '保留名块有独立根节点 .smem-tidy-scope')
    const tidyKids = tidyScope ? (tidyScope.children || (tidyScope.props && tidyScope.props.children) || []) : []
    const tidyCls = (n) => String((n && n.props && n.props.className) || '')
    ok(tidyKids.length >= 6 && tidyCls(tidyKids[0]).indexOf('smem-raw-names') >= 0 &&
      tidyCls(tidyKids[1]).indexOf('smem-raw-names') >= 0 && tidyCls(tidyKids[2]).indexOf('smem-autodream-row') >= 0,
      '内置 chips / 自定义 chips / 输入行是根节点下的相邻兄弟（没有外层行容器替它们撑间距）')
    const cssTidy = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8')
    ok(/\.smem-tidy-scope\{display:flex;flex-direction:column;gap:8px;min-width:0;\}/.test(cssTidy),
      '根节点用列向 flex + gap 8px 形成纵向节奏（否则子项零间距相贴）')
    ok(/\.smem-root \.smem-autodream-sec\{ gap:8px; \}/.test(cssTidy),
      '保留名块的 8px 行距与生产环境相邻 .smem-autodream-sec 的 8px 节奏一致')
    ok(!/\.smem-root \.smem-tidy-scope\{/.test(cssTidy), '这条基础布局规则不限定在 .smem-root 下（独立预览也吃得到）')
  }

  // ── 12. 保留名文件不存在 → 显式「新建」 ──────────────────────────────────
  group('12. 保留名不存在：显式标注「将新建」')
  {
    const rt = makeReact()
    const mem = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_RESERVED) // session-log.md 没喂 → readRaw 报 ENOENT
    mem.st.settings = { limits: {}, pendingLimits: {}, restartRequired: false, reserved: ['memory.md', 'session-log.md'], reservedExtra: [] }
    const { comp: C } = await loadClient(rt, { memory: mem })
    let tree = await rt.settle(C, {})
    tree = await openTool(rt, C, tree, '保留名编辑')
    click(btn(tree, 'session-log.md')[0])
    tree = await rt.settle(C, {})
    ok(treeText(tree).indexOf('这个文件还不存在 —— 保存会新建它') >= 0, '不存在时明确标注「保存会新建它」')
    ok(!!btnHas(tree, '新建并保存')[0], '保存按钮改成「新建并保存」')
    const ta = all(tree, byClass('smem-ar-editor'))[0]
    ok(!!ta && ta.props.value === '', '编辑框是空的（不是把旧内容盖掉）')
    typeInto(ta, '# 新的会话流水\n')
    tree = await rt.settle(C, {})
    click(btnHas(tree, '新建并保存')[0])
    tree = await rt.settle(C, {})
    const w = mem.st.calls.find((c) => c[0] === 'writeRaw')
    ok(!!w && w[1] === 'session-log.md' && w[2] === '# 新的会话流水\n', '新建写的是编辑框里的内容')
    ok(treeText(tree).indexOf('已新建 session-log.md') >= 0, '反馈说「已新建」而不是「已保存」')
  }

  // ── 13. B3：工具抽屉（关着一律零占位）+ 共用头部带 + 两列参数 + 星图去重复标题 ──
  group('13. B3 信息架构：抽屉 / 头部带 / 二级分组 / 星图标题')
  {
    const rt = makeReact()
    const mem = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
    mem.st.audit = AUDIT_WITH_PROBLEMS
    mem.st.settings = LIMITS_FIXTURE
    const ad = makeAutodreamRemote()
    const { comp: C } = await loadClient(rt, { memory: mem, autodream: ad, starmap: makeStarmapRemote(makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED), STAR_META) })
    let tree = await rt.settle(C, {})

    // 13a 抽屉关着：三个入口一个都不在 DOM 里（真的零占位，不是「藏起来但还在」）
    ok(!drawerItem(tree, '体检') && !drawerItem(tree, '归档候选') && !drawerItem(tree, '保留名编辑'),
      '抽屉关着时三个工具入口都不在 DOM 里')
    ok(all(tree, byClass('smem-tools')).length === 0, '也不再有那一行「工具 体检 归档候选 保留名编辑」')

    // 13b 可发现性：头部带的徽标在抽屉关着时就是可见的
    const audBadge = all(tree, (n) => n.type === 'button' && byClass('smem-tool-badge')(n) && textOf(n).indexOf('体检') === 0)[0]
    ok(!!audBadge && textOf(audBadge).indexOf('4 个问题') >= 0, `头部常显「体检 4 个问题」徽标（${audBadge && textOf(audBadge)}）`)
    ok(audBadge.props.className.indexOf('smem-tool-badge--bad') >= 0, '有问题时徽标是红的（不是中性灰）')
    const rsBadge = all(tree, (n) => n.type === 'button' && textOf(n).indexOf('待重启生效') >= 0)[0]
    ok(!!rsBadge && rsBadge.props.className.indexOf('smem-ad-badge--warn') >= 0, `头部也常显「待重启生效」徽标（${rsBadge && textOf(rsBadge)}）`)
    ok(!!btnHas(tree, '工具')[0], '工具栏里只有一个「工具 ▾」按钮')

    // 13c 点开抽屉：只剩两件「要动手」的事（体检已经独立成页签，不在这里）
    tree = await openDrawer(rt, C, tree)
    const items = all(tree, byClass('smem-drawer-item'))
    ok(items.length === 2, `抽屉里有两项（${items.map(textOf).join(' / ')}）`)
    const itemText = items.map(textOf).join(' | ')
    ok(itemText.indexOf('体检') < 0, '体检不在抽屉里（它自己有一屏）')
    ok(itemText.indexOf('归档候选') >= 0, '归档候选项在（未取数时显示「未取」）')
    ok(itemText.indexOf('保留名编辑') >= 0 && itemText.indexOf('3 个') >= 0, '保留名编辑项带数量（memory.md / session-log.md / project_notes.md）')
    ok(drawerItem(tree, '归档候选') && textOf(drawerItem(tree, '归档候选')).indexOf('未取') >= 0,
      '候选还没取过数 → 项上写「未取」（不假装 0 条）')

    // 13d 抽屉里开了工具（面板出现），再点一次收起 → 面板消失（此刻抽屉还开着，直接点条目）
    click(drawerItem(tree, '归档候选'))
    tree = await rt.settle(C, {})
    ok(all(tree, byClass('smem-tool-panel')).length === 1, '抽屉里选一项就开出对应面板')
    ok(all(tree, byClass('smem-tool-panel'))[0].props.className.indexOf('smem-tool-panel--cap') >= 0,
      '抽屉里的面板带定高（列表不被顶出首屏）；体检独立成屏后不再限高')
    tree = await openTool(rt, C, tree, '归档候选')
    ok(all(tree, byClass('smem-tool-panel')).length === 0, '再选一次同一个工具 → 面板收起')

    // 13e 三个 tab 共用一条头部带：切到星图 / 自动做梦，头部带都在
    click(btn(tree, '时间线')[0])
    tree = await rt.settle(C, {})
    ok(treeText(tree).indexOf('记忆管理') >= 0 && String((all(tree, byClass('smem-dot'))[0] || { props: {} }).props.title || '').indexOf('目录可读') >= 0,
      '星图页也有同一条头部带（目录状态收进了状态点的 title）')
    ok(all(tree, (n) => n.type === 'button' && textOf(n).indexOf('体检 4 个问题') >= 0).length === 1, '星图页头部带里同样有体检徽标')
    // 13f 星图卡片里那行重复标题已经去掉
    ok(all(tree, byClass('smap-title')).length === 0 && treeText(tree).indexOf('sage-mem memory · 每颗星是一条记忆') < 0,
      '星图卡片不再重复标题（标签自己就是「时间线」）')
    ok(!!all(tree, byClass('smap-viewtoggle'))[0] && all(tree, (n) => n.type === 'button' && textOf(n) === '显示档案馆').length === 1,
      '星图的控件（列表/星空、显示档案馆）都还在')
    // 2.4.1：标签叫「时间线」，内部的视角按钮叫「列表 | 星空」—— 不能再出现
    // 「时间线 ▸ 时间线 | 星空」这种读起来像 bug 的重复。顺序也是产品要求（列表在前），
    // 所以钉成断言：顺手换回去没有任何测试会红。
    {
      const vt = all(tree, byClass('smap-vt-btn')).map(textOf)
      ok(vt.length === 2 && vt[0] === '列表' && vt[1] === '星空',
        '视角切换：列表在前、星空在后（内部不复用「时间线」这个名字）', JSON.stringify(vt))
      const tabs = all(tree, (n) => n.type === 'button' && byClass('smem-tab')(n)).map(textOf)
      ok(tabs.indexOf('时间线') >= 0 && tabs.indexOf('记忆星图') < 0,
        '页签叫「时间线」，「记忆星图」这个名字不再出现在导航里', JSON.stringify(tabs))
    }

    // 13g 自动做梦：三段 + 两列参数网格（用**新的**运行时：这个 harness 的 hooks 是按
    //     整棵树的调用序扁平记账的，跨 tab 换树会让后面组件的槽位错位 —— 那是量具的限制，
    //     不是产品问题，所以换一段就换一个 runtime）
    const rt2 = makeReact()
    const mem2 = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
    mem2.st.settings = LIMITS_FIXTURE
    const r2 = await loadClient(rt2, { memory: mem2, autodream: makeAutodreamRemote() })
    let t2 = await rt2.settle(r2.comp, {})
    click(btn(t2, '自动整理')[0])
    t2 = await rt2.settle(r2.comp, {})
    // 2.5.0：一屏两张模块卡，各自 3 + 2 段（归档没有「记录」段：归档产物就写在整理记录里）。
    ok(all(t2, byClass('smem-subtab')).length === 5, `两卡共 5 个分段按钮（实际 ${all(t2, byClass('smem-subtab')).length}）`)
    ok(treeText(t2).indexOf('立即整理') >= 0, '「运行」段里有立即整理')
    t2 = await gotoSeg(rt2, r2.comp, t2, '设置')
    const grid = all(t2, byClass('smem-ad-grid2'))[0]
    ok(!!grid, '注入参数排成两列网格（吸收方案 A）')
    ok(all(grid, (n) => n.type === 'input' && byClass('smem-num')(n)).length === 5, '两列里正好是那五个参数')
    t2 = await gotoSeg(rt2, r2.comp, t2, '记录')
    ok(treeText(t2).indexOf('回滚点') >= 0 && treeText(t2).indexOf('整理记录') >= 0 && treeText(t2).indexOf('历史报告') >= 0,
      '「记录」段里有回滚点 / 整理记录 / 历史报告')
    ok(cardByKeyOf(t2, 'limits') === undefined, '切到「记录」后设置段不再渲染')
  }

  // ── 14. 工具抽屉：点条目 / 点外部 / Esc 三条关闭路径 ─────────────────────
  group('14. 工具抽屉关闭：点条目 / 点外部 / Esc（关着不吃点击）')
  {
    const rt = makeReact()
    const mem = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
    mem.st.audit = AUDIT_WITH_PROBLEMS
    mem.st.settings = LIMITS_FIXTURE
    const { comp: C } = await loadClient(rt, { memory: mem, autodream: makeAutodreamRemote() })
    let tree = await rt.settle(C, {})

    // 14a 关着时：一个文档监听都不挂，且点击照常生效（不被吞）
    ok(fakeDoc.listenerCount('click') === 0 && fakeDoc.listenerCount('keydown') === 0,
      '抽屉关着时不挂任何 document 监听（不可能吃掉点击）')
    const chip = all(tree, (n) => n.type === 'button' && byClass('smem-chip')(n) && textOf(n).indexOf('活动中') === 0)[0]
    ok(!!chip, '关着时能找到「活动中」筛选 chip')
    click(chip)
    tree = await rt.settle(C, {})
    ok(all(tree, byClass('smem-card')).length === 3, `关着时点击照常生效：筛出 3 张活动卡（${all(tree, byClass('smem-card')).length}）`)

    // 14b 抽屉展开就挂监听；点条目关闭（原有路径），监听成对摘掉
    tree = await openDrawer(rt, C, tree)
    ok(fakeDoc.listenerCount('click') === 1 && fakeDoc.listenerCount('keydown') === 1,
      `展开后挂上一个 click + 一个 keydown 监听（click ${fakeDoc.listenerCount('click')} / keydown ${fakeDoc.listenerCount('keydown')}）`)
    click(drawerItem(tree, '归档候选'))
    tree = await rt.settle(C, {})
    ok(drawerItem(tree, '归档候选') === undefined, '点条目 → 抽屉收起')
    ok(all(tree, byClass('smem-tool-panel')).length >= 1, '点条目同时把对应面板打开')
    ok(fakeDoc.listenerCount('click') === 0 && fakeDoc.listenerCount('keydown') === 0, '点条目关掉后监听也摘掉')

    // 14c 点外部关闭
    tree = await openDrawer(rt, C, tree)
    ok(!!drawerItem(tree, '归档候选'), '重新展开：条目在')
    fakeDoc.fire('click', {})
    tree = await rt.settle(C, {})
    ok(drawerItem(tree, '归档候选') === undefined, '点外部 → 抽屉关闭')
    ok(fakeDoc.listenerCount('click') === 0 && fakeDoc.listenerCount('keydown') === 0, '关闭后监听成对摘掉，不留悬挂')
    ok(all(tree, (n) => n.type === 'button' && byClass('smem-tool-badge')(n) && textOf(n).indexOf('体检 4 个问题') >= 0).length === 1,
      '点外部关掉后头部徽标照样在（可发现性不随抽屉丢）')
    ok(all(tree, byClass('smem-tool-panel')).length === 1, '点外部只关抽屉，已经开着的面板不收')

    // 14d Esc 关闭
    tree = await openDrawer(rt, C, tree)
    ok(!!drawerItem(tree, '归档候选'), '再次展开：条目在')
    fakeDoc.fire('keydown', { key: 'Escape' })
    tree = await rt.settle(C, {})
    ok(drawerItem(tree, '归档候选') === undefined, 'Esc → 抽屉关闭')
    ok(fakeDoc.listenerCount('keydown') === 0, 'Esc 关闭后 keydown 监听也摘掉')

    // 14e 别的按键不该关；抽屉里换一个工具；面板里的「收起」能关面板
    tree = await openDrawer(rt, C, tree)
    fakeDoc.fire('keydown', { key: 'a' })
    tree = await rt.settle(C, {})
    ok(!!drawerItem(tree, '归档候选'), '按别的键（a）不关抽屉')
    // ⚠️ 要**换**一个工具（候选面板这会儿正开着，再点它等于关掉）
    click(drawerItem(tree, '保留名编辑'))
    tree = await rt.settle(C, {})
    ok(treeText(all(tree, byClass('smem-tool-panel'))[0] || {}).indexOf('保留名') >= 0, '抽屉里换成「保留名编辑」→ 面板跟着换')
    // 切回候选面板来验「收起」（保留名编辑那屏没有这个按钮）
    tree = await openDrawer(rt, C, tree)
    click(drawerItem(tree, '归档候选'))
    tree = await rt.settle(C, {})
    click(btnHas(all(tree, byClass('smem-tool-panel'))[0], '收起')[0])
    tree = await rt.settle(C, {})
    ok(all(tree, byClass('smem-tool-panel')).length === 0, '面板里的「收起」把面板关掉')

    // 14f 【真机 bug 回归】2026-10-24 实测：开抽屉的那一次点击会**继续冒泡到 document**，
    // 被「点外部关闭」当成外部点击 → 弹层 ADD 后 2 毫秒就被 REMOVE，用户看到的是
    // 「点了完全没反应」。当时测试没抓到，是因为点击只调 onClick、不走真实事件冒泡。
    // 这里按真实顺序复现：先点开（onClick + effect 挂监听），再把**同一次点击**
    // 以抽屉内部的 target 派发给 document —— 弹层必须还在。
    tree = await openDrawer(rt, C, tree)
    ok(!!drawerItem(tree, '归档候选'), '回归前置：抽屉已展开')
    ok(all(tree, (n) => n.props && n.props['data-smem-drawer'] === '1').length === 1,
      '抽屉容器带 data-smem-drawer 标记（点外部关闭的排除判据）')
    fakeDoc.fire('click', { target: { closest: (sel) => (sel === '[data-smem-drawer]' ? {} : null) } })
    tree = await rt.settle(C, {})
    ok(!!drawerItem(tree, '归档候选'), '同一次点击冒泡到 document 时不关闭（target 在抽屉内）')
    // 对照：真正的外部点击仍然要关 —— 否则修法就变成「点哪儿都不关」了
    fakeDoc.fire('click', { target: { closest: () => null } })
    tree = await rt.settle(C, {})
    ok(drawerItem(tree, '归档候选') === undefined, '对照：真正的外部点击仍然关闭抽屉')
  }

  // ── 15. 1.5.0 界面优化：层级 / 密度 / 空态 / 长文 / 动作分组 / 窄窗 ──
  group('15. 1.5.0 界面优化')
  {
    const rt = makeReact()
    const mem = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
    const { comp: C } = await loadClient(rt, { memory: mem })
    let tree = await rt.settle(C, {})

    // 15a 头部带：8 → ≤6 个直接子节点；2.16.0 加「点个★star」后放到 ≤7。
    // ⚠️ 放宽一档的代价必须被钉住：**多出来的那一个只能是那颗星**，否则这条守卫
    // 就退化成「头部可以无限长」。以后想再往里塞东西，先想清楚要不要挤掉别的。
    // 也不再出现「当前 tab 名」「目录可读」文字。
    const head = all(tree, byClass('smem-head'))[0]
    const headKids = (head.children || []).filter((x) => x !== null && x !== undefined && x !== false)
    ok(headKids.length <= 7, `头部带直接子节点 ≤7（实际 ${headKids.length}）`)
    ok(all(head, (n) => byClass('smem-star-cta')(n)).length === 1,
      '多出来的那一个就是「点个★star」—— 上限放宽只为一枚链接，不是给所有东西开门')
    ok(all(tree, byClass('smem-head-job')).length === 0, '删掉了重复的「当前 tab 名」')
    ok(treeText(head).indexOf('目录可读') < 0, '「目录可读」文字收进了状态点 title')
    ok(String((all(tree, byClass('smem-dot'))[0] || { props: {} }).props.title || '').indexOf('目录可读') >= 0,
      '状态点的 title 带目录状态')

    // 15b tab 语义与分组分隔
    ok((all(tree, byClass('smem-tabs'))[0] || { props: {} }).props.role === 'tablist', 'tab 栏有 role=tablist')
    ok(all(tree, (n) => n.type === 'button' && n.props.role === 'tab').length === 6, '六个 tab 都带 role=tab')
    ok(all(tree, byClass('smem-tabs-sep')).length === 1, 'tab 栏恰好一个分组分隔（看 ｜ 设置·自动化）')

    // 15c 动作分组：编辑 ｜ 其余；最后一个是危险动作
    const card = all(tree, byClass('smem-card')).find((c) => textOf(c).indexOf('user_alpha.md') >= 0)
    ok(all(card, byClass('smem-actions-sep')).length === 1, '卡片动作区恰好一个语义分隔')
    const cardButtons = all(card, (n) => n.type === 'button' && byClass('smem-btn')(n))
    const labels = cardButtons.map(textOf)
    ok(labels[0] === '编辑' && labels[1].indexOf('锁定') >= 0 && labels[2] === '归档' && labels[3] === '删除',
      `按钮顺序不变（实际：${labels.join(' | ')}）`)
    ok(String(cardButtons[cardButtons.length - 1].props.className).indexOf('danger') >= 0, '危险动作仍是组内最后一个且带 danger 色')

    // 15d 归档卡长文：描述可展开、理由带全文 title
    // 界面改版：默认「活动中」看不到归档卡 —— 这里切到「已归档」再验归档卡的长文规则
    click(all(tree, (n) => n.type === 'button' && byClass('smem-chip')(n) && textOf(n) === '已归档2')[0])
    tree = await rt.settle(C, {})
    const archCard = all(tree, byClass('smem-card--archived')).find((c) => textOf(c).indexOf('feedback_old.md') >= 0)
    const desc = all(archCard, byClass('smem-narrative'))[0]
    ok(!!desc && desc.props['data-clamp'] === '1', '归档卡描述默认 clamp（与活动卡同一套规则）')
    click(desc)
    tree = await rt.settle(C, {})
    const archCard2 = all(tree, byClass('smem-card--archived')).find((c) => textOf(c).indexOf('feedback_old.md') >= 0)
    ok(!!all(archCard2, byClass('smem-narrative'))[0] && all(archCard2, byClass('smem-narrative'))[0].props['data-clamp'] === '0',
      '点一下展开归档卡描述')
    const reason = all(
      all(tree, byClass('smem-card--archived')).find((c) => textOf(c).indexOf('feedback_old.md') >= 0),
      byClass('smem-clamp-2'),
    )[0]
    ok(!!reason && String(reason.props.className).indexOf('smem-clamp-2') >= 0 && textOf(reason).indexOf('归档理由：') === 0,
      '归档理由 clamp 2 行，完整理由在 title 与文本里（不截断内容，只收视觉高度）')

    // 15e 空态都带动作（空库 / 归档空 / 活动空 / 筛选无结果）
    const chipOf = (t, text) => all(t, (n) => n.type === 'button' && byClass('smem-chip')(n) && textOf(n) === text)[0]
    const rtE = makeReact()
    const memE = makeMemoryRemote([], [])
    const { comp: E } = await loadClient(rtE, { memory: memE })
    const tE = await rtE.settle(E, {})
    ok(btnHas(tE, '添加记忆').length >= 1, '空库空态带「添加记忆」动作')

    const rtA = makeReact()
    const memA = makeMemoryRemote(ACTIVE, [])
    const { comp: A } = await loadClient(rtA, { memory: memA })
    let tA = await rtA.settle(A, {})
    click(chipOf(tA, '已归档0'))
    tA = await rtA.settle(A, {})
    ok(btnHas(tA, '回文件列表').length === 1, '归档区为空时带「回文件列表」动作')

    const rtB = makeReact()
    const memB = makeMemoryRemote([], ARCHIVED)
    const { comp: B } = await loadClient(rtB, { memory: memB })
    let tB = await rtB.settle(B, {})
    click(chipOf(tB, '活动中0'))
    tB = await rtB.settle(B, {})
    ok(btnHas(tB, '切到已归档').length === 1, '活动为空但档案有内容时带「切到已归档」动作')

    const rtC = makeReact()
    const memC = makeMemoryRemote(ACTIVE, ARCHIVED)
    const { comp: Cc } = await loadClient(rtC, { memory: memC })
    let tC = await rtC.settle(Cc, {})
    const search = all(tC, byClass('smem-search'))[0]
    typeInto(search, '绝不可能命中的查询串')
    tC = await rtC.settle(Cc, {})
    const emptyNode = all(tC, byClass('smem-empty'))[0]
    ok(!!emptyNode && btnHas(emptyNode, '清除筛选').length === 1, '筛选无结果时**空态里**带「清除筛选」动作')

    // 15f 窄窗口与长文规则进了样式
    const css = capturedCss.join('\n')
    ok(css.indexOf('@media (max-width:420px)') >= 0, '有 ≤420px 的窄窗媒体查询')
    ok(css.indexOf('.smem-clamp-2') >= 0 && css.indexOf('.smem-actions-sep') >= 0, 'clamp 与动作分隔规则都在')
    ok(/\.smem-starmap\{[^}]*height:clamp\(320px,55vh,620px\)/.test(css), '星图高度用 clamp（矮窗口不再撑出弹窗）')
    ok(/\.smem-ad-grid2\{[^}]*minmax\(280px,1fr\)/.test(css), '参数网格 280px 一列：1240px 下回 3 列，560px 容器下 1 列')
    // 3.4.2：Dock 必须真正「从底部拿出来」—— 主区页里它是滚动区之外的独立底栏（.smem-page > .smem-tabs），
    // 只有内容区 .smem-scroll 滚动；不再靠 sticky / flex-shrink 技巧把页签条留在滚动内容里。
    ok(/\.smem-page\{[^}]*overflow:hidden/.test(css), '.smem-page 自身不滚动（overflow:hidden）')
    ok(/\.smem-page > \.smem-scroll\{[^}]*overflow-y:auto/.test(css), '内容滚动区是 .smem-scroll（在 Dock 上方独立滚动）')
    ok(/\.smem-page > \.smem-tabs\{[^}]*position:static[^}]*flex:0 0 auto/.test(css), '主区页 Dock 是滚动区外的正常流底栏（position:static + flex:0 0 auto，不 sticky）')
    ok(/\.smem-page > \.smem-scroll > \.smem-root\{[^}]*padding:0/.test(css), '滚动区里的 .smem-root 不承担 Dock 定位（无底部内边距）')

    // 3.4.2 结构守卫：真实渲染侧栏主区页（MemoryPanelPage → Section dockOutside），Dock 与滚动区平级。
    {
      const rtD = makeReact()
      const memD = makeMemoryRemote(ACTIVE, ARCHIVED)
      const ld = await loadClient(rtD, { memory: memD })
      const mainRec = ld.regs.find((r) => r.spec && r.spec.name === 'main')
      ok(!!mainRec, '主区槽注册了页面组件')
      const pageProps = { backToConversation: function () { ok(true, '返回会话按钮不在这里点') } }
      const pageTree = mainRec ? await rtD.settle(mainRec.comp, pageProps) : null
      const pageEl = all(pageTree, byClass('smem-page'))[0]
      const pageKids = []
      const collectKids = (arr) => {
        for (const x of arr) {
          if (Array.isArray(x)) collectKids(x)
          else if (x !== null && x !== undefined && x !== false) pageKids.push(x)
        }
      }
      collectKids(pageEl && pageEl.children ? pageEl.children : [])
      const scrollEl = pageKids.find(byClass('smem-scroll'))
      const dockEl = pageKids.find(byClass('smem-tabs'))
      ok(!!pageEl && pageKids.length === 2, `.smem-page 直属两个子项（实际 ${pageKids.length}）`)
      ok(!!scrollEl && !!dockEl, '直属子项是 .smem-scroll（滚动区）与 .smem-tabs（Dock）')
      ok(!!scrollEl && all(scrollEl, byClass('smem-root')).length === 1 && all(scrollEl, byClass('smem-tabs')).length === 0,
        'Dock 不在滚动区里（滚动区内只有 .smem-root 内容）')
      ok(!!scrollEl && all(scrollEl, byClass('smem-head')).length === 1, '页头在滚动区里（区内 sticky 吸顶）')
      ok(!!dockEl && all(dockEl, (n) => n.type === 'button' && n.props.role === 'tab').length === 6, '滚动区外的 Dock 里六个页签齐全')
      ok(all(pageTree, byClass('smem-tabs')).length === 1, '整页只有一个 Dock（没复制）')
      ok(all(dockEl || [], byClass('smem-tab--on')).length === 1, 'Dock 保留选中态')
      let after = null
      if (dockEl) {
        const autoBtn = all(dockEl, (n) => n.type === 'button' && textOf(n) === '自动整理')[0]
        if (autoBtn) { click(autoBtn); after = await rtD.settle(mainRec.comp, pageProps) }
      }
      ok(!!after && all(after, byClass('smem-tab--on')).some((n) => textOf(n) === '自动整理'), '点 Dock 里的页签仍切换页面')
    }

    // 15g 抽屉可访问性
    tree = await rt.settle(C, {})
    const drawerBtn = btnHas(tree, '工具')[0]
    ok(String(drawerBtn.props['aria-haspopup'] || '') === 'menu', '抽屉按钮带 aria-haspopup=menu')
    void tree
  }

  // ── 16. 1.5.1 筛选密度：标签封顶 + 活动筛选汇总 ─────────────────────────
  group('16. 1.5.1 筛选密度')
  {
    const tags = ['t1', 't2', 't3', 't4', 't5', 't6', 't7', 't8']
    const many = tags.map((t, i) => ({ file: `project_many${i}.md`, type: 'project', description: 'x', size: 10, tags: [t] }))
    const rt = makeReact()
    const mem = makeMemoryRemote(many, [])
    const { comp: C } = await loadClient(rt, { memory: mem })
    let tree = await rt.settle(C, {})
    const tagChips = () => all(tree, (n) => n.type === 'button' && byClass('smem-chip')(n) && textOf(n).indexOf('#') === 0)
    ok(tagChips().length === 6, `8 个标签只平铺 6 个（实际 ${tagChips().length}）`)
    const more = btnHas(tree, '更多标签')[0]
    ok(!!more && textOf(more).indexOf('2') >= 0, '多出来时给「更多标签 (2)」按钮')
    click(more)
    tree = await rt.settle(C, {})
    ok(tagChips().length === 8, '点开后 8 个标签都在')
    ok(btnHas(tree, '收起标签').length === 1, '点开后按钮变成「收起标签」')
    click(btnHas(tree, '收起标签')[0])
    tree = await rt.settle(C, {})
    ok(tagChips().length === 6, '收起后回到 6 个')

    // 活动筛选汇总：选中某一项 → 汇总行给出「类型：项目 ×」；点 × 只撤掉这一项
    click(all(tree, (n) => n.type === 'button' && byClass('smem-chip')(n) && textOf(n).indexOf('项目') === 0)[0])
    tree = await rt.settle(C, {})
    const summary = all(tree, byClass('smem-filter-summary'))[0]
    ok(!!summary && treeText(summary).indexOf('类型：项目') >= 0, '有筛选时出现汇总行，写清「类型：项目」')
    ok(treeText(summary).indexOf('清除全部') >= 0, '汇总行带「清除全部」')
    const xBtn = all(summary, byClass('smem-sum-x'))[0]
    click(xBtn)
    tree = await rt.settle(C, {})
    ok(all(tree, byClass('smem-filter-summary')).length === 0, '点 × 只撤掉这一项 → 没有筛选了，汇总行消失')
  }

  // ── 17. 打开记忆文件夹（社区 PR #4，1.6.0）──────────────────────────────
  group('17. 打开记忆文件夹')
  {
    const rt = makeReact()
    const mem = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
    const { comp: C } = await loadClient(rt, { memory: mem })
    let tree = await rt.settle(C, {})
    ok(btnHas(tree, '打开记忆文件夹').length === 1, '文件列表头部有一个「打开记忆文件夹」')
    ok(btnHas(tree, '打开记忆文件夹')[0].props.disabled !== true, '目录已知且不忙时按钮可用')
    click(btn(tree, '时间线')[0])
    tree = await rt.settle(C, {})
    ok(btnHas(tree, '打开记忆文件夹').length === 0, '切到星图页时不出现（只在文件列表）')
  }

  // ── 18. 空记忆库「建立索引骨架」（1.6.1）────────────────────────────────
  group('18. 建立索引骨架')
  {
    const rt = makeReact()
    const mem = makeMemoryRemote([], [])
    const { comp: C } = await loadClient(rt, { memory: mem })
    let tree = await rt.settle(C, {})
    ok(btnHas(tree, '建立索引骨架').length === 1, '空库空态带「建立索引骨架」按钮')
    click(btnHas(tree, '建立索引骨架')[0])
    tree = await rt.settle(C, {})
    ok(String(mem.st.raw['MEMORY.md'] || '').indexOf('# 记忆索引') === 0, '点击后写入 MEMORY.md 骨架')
    ok(treeText(tree).indexOf('已建立 MEMORY.md 索引骨架') >= 0, '写入后给出成功提示')

    // 已有索引时**绝不覆盖**：先读到文件就停下
    const rt2 = makeReact()
    const mem2 = makeMemoryRemote([], [], { 'MEMORY.md': '手工写的索引' })
    const loaded = await loadClient(rt2, { memory: mem2 })
    let t2 = await rt2.settle(loaded.comp, {})
    click(btnHas(t2, '建立索引骨架')[0])
    t2 = await rt2.settle(loaded.comp, {})
    ok(mem2.st.raw['MEMORY.md'] === '手工写的索引', '已有 MEMORY.md 一字不动')
    ok(treeText(t2).indexOf('已经存在') >= 0, '提示索引已存在、没有改动')
  }

  // ── 19. 1.7.0 注入调试视图：开关决定入口；账看得懂；旧宿主不炸 ──────────
  group('19. 1.7.0 注入调试：关着不出现 / 开着能看 / 旧宿主不炸')
  {
    // 一条「真注入」账 + 一条「同题去重」账，覆盖面板要解释的两种形态
    const REC = {
      at: FIXED_NOW, sessionId: 'abcd1234-0000-0000-0000-000000000000',
      query: '阿尔法项目为什么没被召回',
      outcome: 'injected', deduped: false, baseline: 1,
      scanned: 106, hits: 2,
      scores: [{ file: 'project_alpha.md', score: 12.3456 }, { file: 'reference_beta.md', score: 3.2 }],
      body: [{ file: 'project_alpha.md', score: 26.87 }],
      picked: ['user_base.md', 'project_alpha.md'],
      injected: ['user_base.md', 'project_alpha.md'],
      chars: 4820, sessionChars: 4820, cardChars: 0, skippedByBudget: 1, card: 'none',
      // 2.0.1：有效性抑制明细 —— 一条已失效、一条待裁决矛盾（带冲突 id）
      validitySuppressed: [
        { file: 'project_stale.md', reason: 'expired_source', label: '已失效' },
        { file: 'project_alpha.md', reason: 'conflict_pending', label: '待裁决矛盾', conflictId: '20261029-abcd1234' },
      ],
    }
    const DUP = Object.assign({}, REC, {
      at: FIXED_NOW + 1000, outcome: 'empty', deduped: true, injected: [], chars: 0, cardChars: 0,
    })

    // 19a 开关关着：抽屉仍只有两项，「注入调试」不出现
    const rtOff = makeReact()
    const memOff = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
    const off = await loadClient(rtOff, { memory: memOff })
    let tOff = await rtOff.settle(off.comp, {})
    tOff = await openDrawer(rtOff, off.comp, tOff)
    const offItems = all(tOff, (n) => n.type === 'button' && byClass('smem-drawer-item')(n)).map(textOf)
    ok(offItems.every((x) => x.indexOf('注入调试') < 0), `开关关着：抽屉里没有注入调试（${offItems.join(' | ')}）`)
    ok(memOff.st.calls.some((c) => c[0] === 'recallDebug'), '挂载时问过一次宿主开关状态（只读、不扫目录）')

    // 19b 开关开着：抽屉第三项出现；点开能看到完整账
    const rtOn = makeReact()
    const memOn = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
    memOn.st.recallDebug = { enabled: true, records: [REC, DUP] }
    const on = await loadClient(rtOn, { memory: memOn })
    let tOn = await rtOn.settle(on.comp, {})
    tOn = await openDrawer(rtOn, on.comp, tOn)
    const itemsOn = all(tOn, (n) => n.type === 'button' && byClass('smem-drawer-item')(n)).map(textOf)
    ok(itemsOn.some((x) => x.indexOf('注入调试') === 0), `开关开着：抽屉出现注入调试（${itemsOn.join(' | ')}）`)
    click(drawerItem(tOn, '注入调试'))
    tOn = await rtOn.settle(on.comp, {})
    const panel = all(tOn, byClass('smem-tool-panel'))[0]
    ok(!!panel, '点条目后面板出现')
    const txt = treeText(panel || {})
    ok(txt.indexOf('阿尔法项目为什么没被召回') >= 0, '能看到当时的问题原文')
    ok(txt.indexOf('project_alpha.md') >= 0 && txt.indexOf('12.34') >= 0, '能看到命中文件与得分')
    ok(txt.indexOf('4820') >= 0, '能看到注入正文字节')
    ok(txt.indexOf('预算挡掉 1 条') >= 0, '能看到被预算挡掉几条')
    ok(txt.indexOf('有效性抑制') >= 0, '2.0.1：能看到有效性抑制这一行')
    ok(txt.indexOf('project_stale.md') >= 0 && txt.indexOf('已失效') >= 0, '能看到被标失效的文件与理由')
    ok(txt.indexOf('待裁决矛盾') >= 0 && txt.indexOf('20261029-abcd1234') >= 0,
      '能看到待裁决矛盾与冲突 id（便于去「冲突」页签定位）')
    ok(txt.indexOf('不是检索没命中') >= 0, '有抑制时给出解释：不是检索没命中，是有效性规则生效')
    ok(txt.indexOf('同题已注入过') >= 0, '历史里的去重步骤被翻译成人话（不是一行空白）')
    const callsBefore = memOn.st.calls.filter((c) => c[0] === 'recallDebug').length
    click(btnHas(panel, '刷新')[0])
    tOn = await rtOn.settle(on.comp, {})
    ok(memOn.st.calls.filter((c) => c[0] === 'recallDebug').length === callsBefore + 1, '「刷新」会再拉一次账')

    // 19c 开着但还没有记录：空态要有话说，不是空白
    const rtEmpty = makeReact()
    const memEmpty = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
    memEmpty.st.recallDebug = { enabled: true, records: [] }
    const em = await loadClient(rtEmpty, { memory: memEmpty })
    let tEm = await rtEmpty.settle(em.comp, {})
    tEm = await openDrawer(rtEmpty, em.comp, tEm)
    click(drawerItem(tEm, '注入调试'))
    tEm = await rtEmpty.settle(em.comp, {})
    ok(treeText(all(tEm, byClass('smem-tool-panel'))[0] || {}).indexOf('还没有一次注入') >= 0, '没有记录时有空态说明')

    // 19d 旧宿主没有 recallDebug：入口不出现、不报错（版本错配的唯一正确姿势）
    const rtOld = makeReact()
    const memOld = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
    delete memOld.recallDebug
    const old = await loadClient(rtOld, { memory: memOld })
    let tOld = await rtOld.settle(old.comp, {})
    tOld = await openDrawer(rtOld, old.comp, tOld)
    const oldItems = all(tOld, (n) => n.type === 'button' && byClass('smem-drawer-item')(n)).map(textOf)
    ok(oldItems.length === 2, `旧宿主：抽屉仍是两项（${oldItems.join(' | ')}）`)
    ok(treeText(tOld).indexOf('宿主侧还没有') < 0, '旧宿主：不冒「接口不存在」的红字')

    // 19e 旧账（1.7.0–2.0.0 记录，没有 validitySuppressed 字段）：显示「无」，不崩、不多嘴
    const LEGACY = Object.assign({}, REC)
    delete LEGACY.validitySuppressed
    const rtLegacy = makeReact()
    const memLegacy = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
    memLegacy.st.recallDebug = { enabled: true, records: [LEGACY] }
    const legacy = await loadClient(rtLegacy, { memory: memLegacy })
    let tLegacy = await rtLegacy.settle(legacy.comp, {})
    tLegacy = await openDrawer(rtLegacy, legacy.comp, tLegacy)
    click(drawerItem(tLegacy, '注入调试'))
    tLegacy = await rtLegacy.settle(legacy.comp, {})
    const legacyTxt = treeText(all(tLegacy, byClass('smem-tool-panel'))[0] || {})
    ok(legacyTxt.indexOf('有效性抑制') >= 0 && legacyTxt.indexOf('无') >= 0, '旧账缺字段：该行显示「无」而不是崩掉')
    ok(legacyTxt.indexOf('不是检索没命中') < 0, '旧账没有抑制时不显示解释（不制造噪音）')
  }

  // ── 20. 2.7.0 界面入口三选一：启动行为 / 降级 / 旧接口 ───────────────────
  group('20. 界面入口三选一：默认两个 / 只留一侧 / 无侧栏降级 / 旧接口')
  {
    const sidebarRegs = (regs) => regs.filter((r) => r.spec && r.spec.name === 'sidebar.panellist')
    const mainRegs = (regs) => regs.filter((r) => r.spec && r.spec.name === 'main')
    const settingsRegs = (regs) => regs.filter((r) => r.spec && r.spec.name === 'settings.section')
    /** 打开「自动整理 → 自动做梦 → 设置」分段（界面入口与注入参数都在这里）。 */
    async function openAdSettings(rt, C) {
      let tree = await rt.settle(C, {})
      click(all(tree, (n) => n.type === 'button' && byClass('smem-tab')(n) && textOf(n) === '自动整理')[0])
      tree = await rt.settle(C, {})
      click(all(tree, (n) => n.type === 'button' && byClass('smem-subtab')(n) && textOf(n) === '设置')[0])
      return rt.settle(C, {})
    }
    const radios = (tree) => all(tree, (n) => n.type === 'input' && n.props && n.props.type === 'radio')
    const radio = (tree, value) => radios(tree).find((n) => n.props && n.props.value === value)
    const lastSet = (mem) => mem.st.calls.filter((c) => c[0] === 'setSettings').pop()

    // 20a 默认 both：两个槽位都注册，设置页 section 也在
    {
      const rt = makeReact()
      const mem = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
      const A = await loadClient(rt, { memory: mem })
      ok(settingsRegs(A.regs).length === 1, '20a 默认：设置页 section 注册')
      ok(sidebarRegs(A.regs).length === 1 && sidebarRegs(A.regs)[0].spec.id === 'sage-mem',
        '20a 默认：侧栏注册了 sidebar.panellist（id=sage-mem）')
      ok(mainRegs(A.regs).length === 1 && mainRegs(A.regs)[0].spec.key === 'sage-mem',
        '20a 默认：main 槽 key=sage-mem（与侧栏 id 相同，宿主才不会抛缺 key）')

      let backCalls = 0
      const page = await rt.settle(mainRegs(A.regs)[0].comp, { backToConversation: () => { backCalls++ } })
      ok(treeText(page).indexOf('记忆管理') >= 0, '20a main 页面渲染出记忆管理 Section')
      const back = all(page, (n) => n.type === 'button' && textOf(n) === '返回会话')[0]
      ok(!!back, '20a main 页面页顶有「返回会话」按钮')
      if (back) back.props.onClick()
      ok(backCalls === 1, '20a 点「返回会话」调用了宿主注入的 props.backToConversation')
    }

    // 20b 只显示设置页：侧栏不注册；面板里切回两个 / 只留侧栏都立即生效
    {
      const rt = makeReact()
      const mem = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
      mem.st.settings = {
        limits: { ...LIMITS_FIXTURE.limits }, pendingLimits: { ...LIMITS_FIXTURE.pendingLimits },
        restartRequired: false, reserved: ['memory.md', 'session-log.md'], reservedExtra: [],
        ui: { entry: 'settings', sidebarEntry: false },
      }
      const B = await loadClient(rt, { memory: mem, autodream: makeAutodreamRemote() })
      ok(sidebarRegs(B.regs).length === 0 && mainRegs(B.regs).length === 0,
        '20b 只显示设置页：启动时侧栏 / main 一个槽位都不注册')
      ok(settingsRegs(B.regs).length === 1, '20b 只显示设置页：设置页 section 在')

      let tree = await openAdSettings(rt, B.comp)
      ok(!!radio(tree, 'settings') && radio(tree, 'settings').props.checked === true,
        '20b 面板里「只显示设置页」选中')
      ok(!!radio(tree, 'sidebar') && radio(tree, 'sidebar').props.disabled === false,
        '20b 侧栏可用时「只显示侧栏」可选')

      radio(tree, 'both').props.onChange()
      tree = await rt.settle(B.comp, {})
      const setBoth = lastSet(mem)
      ok(!!setBoth && JSON.stringify(setBoth[1]) === JSON.stringify({ ui: { entry: 'both' } }),
        '20b 选两个都显示 → setSettings({ui:{entry:both}})', JSON.stringify(setBoth && setBoth[1]))
      ok(sidebarRegs(B.regs).length === 1 && mainRegs(B.regs).length === 1,
        '20b 切到两个都显示：侧栏 + main 立即注册')
      ok(settingsRegs(B.regs).length === 1, '20b 设置页 section 仍只有一份')
      ok(radio(tree, 'both').props.checked === true, '20b 选中态跟着设置走')

      radio(tree, 'sidebar').props.onChange()
      tree = await rt.settle(B.comp, {})
      ok(settingsRegs(B.regs).length === 0, '20b 切到只显示侧栏：设置页 section 立即注销')
      ok(sidebarRegs(B.regs).length === 1 && mainRegs(B.regs).length === 1, '20b 侧栏仍在')
    }

    // 20c 只显示侧栏：设置页 section 不注册；从侧栏页面切回设置页立即恢复
    {
      const rt = makeReact()
      const mem = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
      mem.st.settings = {
        limits: { ...LIMITS_FIXTURE.limits }, pendingLimits: { ...LIMITS_FIXTURE.pendingLimits },
        restartRequired: false, reserved: ['memory.md', 'session-log.md'], reservedExtra: [],
        ui: { entry: 'sidebar', sidebarEntry: true },
      }
      const C = await loadClient(rt, { memory: mem, autodream: makeAutodreamRemote() })
      ok(settingsRegs(C.regs).length === 0, '20c 只显示侧栏：设置页 section 不注册')
      ok(sidebarRegs(C.regs).length === 1 && mainRegs(C.regs).length === 1, '20c 侧栏 / main 在')

      const panel = mainRegs(C.regs)[0].comp
      let tree = await openAdSettings(rt, panel)
      ok(radio(tree, 'sidebar').props.checked === true, '20c 面板里「只显示侧栏」选中')

      radio(tree, 'settings').props.onChange()
      tree = await rt.settle(panel, {})
      ok(settingsRegs(C.regs).length === 1, '20c 切回只显示设置页：section 立即恢复')
      ok(sidebarRegs(C.regs).length === 0 && mainRegs(C.regs).length === 0, '20c 侧栏 / main 立即摘掉')
    }

    // 20d 宿主没有侧栏槽 + 文件里存着 sidebar：不能两个入口都没有
    {
      const rt = makeReact()
      const mem = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
      mem.st.settings = {
        limits: { ...LIMITS_FIXTURE.limits }, pendingLimits: { ...LIMITS_FIXTURE.pendingLimits },
        restartRequired: false, reserved: ['memory.md', 'session-log.md'], reservedExtra: [],
        ui: { entry: 'sidebar', sidebarEntry: true },
      }
      const D = await loadClient(rt, {
        memory: mem, autodream: makeAutodreamRemote(),
        slotSupport: { 'sidebar.panellist': false },
      })
      ok(sidebarRegs(D.regs).length === 0, '20d 侧栏槽注入抛错：侧栏不注册')
      ok(settingsRegs(D.regs).length === 1, '20d 侧栏不可用 + 存了 sidebar：设置页 section 兜底注册（不锁死）')

      const tree = await openAdSettings(rt, D.comp)
      ok(radio(tree, 'settings').props.checked === true, '20d 降级时界面按「只显示设置页」显示')
      ok(radio(tree, 'sidebar').props.disabled === true, '20d 侧栏选项置灰')
      ok(treeText(tree).indexOf('当前宿主不支持侧栏入口') >= 0, '20d 降级提示可见')
    }

    // 20e 旧接口（stale host）：没有 ui.entry，只能二选一；保存退回 sidebarEntry
    {
      const rt = makeReact()
      const mem = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
      mem.st.settings = {
        limits: { ...LIMITS_FIXTURE.limits }, pendingLimits: { ...LIMITS_FIXTURE.pendingLimits },
        restartRequired: false, reserved: ['memory.md', 'session-log.md'], reservedExtra: [],
        ui: { sidebarEntry: true },
      }
      const E = await loadClient(rt, { memory: mem, autodream: makeAutodreamRemote() })
      ok(settingsRegs(E.regs).length === 1 && sidebarRegs(E.regs).length === 1,
        '20e 旧接口：两个入口照旧注册')

      let tree = await openAdSettings(rt, E.comp)
      ok(radio(tree, 'sidebar').props.disabled === true, '20e 旧接口下「只显示侧栏」置灰')
      ok(treeText(tree).indexOf('重启 DSH 后可选') >= 0, '20e 旧接口提示写明重启后可选项')

      radio(tree, 'settings').props.onChange()
      tree = await rt.settle(E.comp, {})
      const setLegacy = lastSet(mem)
      ok(!!setLegacy && JSON.stringify(setLegacy[1]) === JSON.stringify({ ui: { sidebarEntry: false } }),
        '20e 旧接口保存退回 sidebarEntry', JSON.stringify(setLegacy && setLegacy[1]))
      ok(sidebarRegs(E.regs).length === 0, '20e 选只显示设置页后侧栏摘掉')
    }

    // 20f 旧宿主（getSettings 没有 ui 字段）：按默认「两个都显示」，不阻塞界面
    {
      const rt = makeReact()
      const mem = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
      mem.st.settings = {
        limits: { ...LIMITS_FIXTURE.limits }, pendingLimits: { ...LIMITS_FIXTURE.pendingLimits },
        restartRequired: false, reserved: ['memory.md', 'session-log.md'], reservedExtra: [],
      }
      const F = await loadClient(rt, { memory: mem, autodream: makeAutodreamRemote() })
      ok(sidebarRegs(F.regs).length === 1 && mainRegs(F.regs).length === 1,
        '20f 旧宿主没有 ui 字段：按默认「两个都显示」注册')
    }
  }

  // ── 21. 2.7.0 插件详情页的「界面入口」折叠行（plugins.bundle.config）────────
  group('21. 插件页「界面入口」折叠行：默认收起 / 三选一 / 即时增删 / 失败回原值')
  {
    const cardRegs = (regs) => regs.filter((r) => r.spec && r.spec.name === 'plugins.bundle.config')
    const sidebarRegs = (regs) => regs.filter((r) => r.spec && r.spec.name === 'sidebar.panellist')
    const mainRegs = (regs) => regs.filter((r) => r.spec && r.spec.name === 'main')
    const settingsRegs = (regs) => regs.filter((r) => r.spec && r.spec.name === 'settings.section')
    const summary = (tree) => all(tree, (n) => n.type === 'button' && n.props && n.props['aria-expanded'] !== undefined)[0]
    const radios = (tree) => all(tree, (n) => n.type === 'input' && n.props && n.props.type === 'radio')
    const radio = (tree, value) => radios(tree).find((n) => n.props && n.props.value === value)
    const lastSet = (mem) => mem.st.calls.filter((c) => c[0] === 'setSettings').pop()

    // 21a 注册 / summary 空 / 默认收起 / 展开三选一 / 真实 handler 即时增删
    {
      const rt = makeReact()
      const mem = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
      const A = await loadClient(rt, { memory: mem })
      const regs = cardRegs(A.regs)
      ok(regs.length === 1 && regs[0].spec.key === 'sage-mem',
        '21a 注册了 plugins.bundle.config（key = 包名 sage-mem）')
      const C = regs.length ? regs[0].comp : null

      ok(await rt.settle(C, { view: 'summary' }) === null,
        '21a summary 视图返回 null（摘要位不渲染卡片）')

      let tree = await rt.settle(C, { view: 'page' })
      ok(!!all(tree, byClass('smem-plugin-card'))[0], '21a page 视图渲染出 smem-plugin-card 卡片')
      ok(treeText(tree).indexOf('界面入口') >= 0, '21a 卡片标题是「界面入口」')
      ok(treeText(tree).indexOf('两个都显示') >= 0, '21a 收起时状态显示「两个都显示」')
      ok(radios(tree).length === 0, '21a 默认收起：三个选项不渲染')
      ok(!!summary(tree) && summary(tree).props['aria-expanded'] === 'false', '21a 折叠箭头 aria-expanded=false')

      summary(tree).props.onClick()
      tree = await rt.settle(C, { view: 'page' })
      ok(radios(tree).length === 3, '21a 展开后是三个单选项')
      ok(radio(tree, 'both').props.checked === true, '21a 当前模式选中')
      ok(treeText(tree).indexOf('至少保留一个') >= 0, '21a 副标题写明至少保留一个')

      radio(tree, 'sidebar').props.onChange()
      tree = await rt.settle(C, { view: 'page' })
      const setSb = lastSet(mem)
      ok(!!setSb && JSON.stringify(setSb[1]) === JSON.stringify({ ui: { entry: 'sidebar' } }),
        '21a 选只显示侧栏 → setSettings({ui:{entry:sidebar}})', JSON.stringify(setSb && setSb[1]))
      ok(settingsRegs(A.regs).length === 0, '21a 只显示侧栏：设置页 section 立即注销')
      ok(sidebarRegs(A.regs).length === 1 && mainRegs(A.regs).length === 1, '21a 侧栏 + main 仍在')
      ok(treeText(tree).indexOf('只显示侧栏') >= 0, '21a 状态文案跟随')

      radio(tree, 'settings').props.onChange()
      tree = await rt.settle(C, { view: 'page' })
      ok(sidebarRegs(A.regs).length === 0 && mainRegs(A.regs).length === 0,
        '21a 选只显示设置页：侧栏 + main 立即摘掉')
      ok(settingsRegs(A.regs).length === 1, '21a 设置页 section 立即恢复')

      radio(tree, 'both').props.onChange()
      tree = await rt.settle(C, { view: 'page' })
      ok(sidebarRegs(A.regs).length === 1 && settingsRegs(A.regs).length === 1,
        '21a 切回两个都显示：两侧各一份（不重复、不残留）')
    }

    // 21b setSettings 失败：报错、选择回原值、槽位一个都不动
    {
      const rt = makeReact()
      const mem = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
      mem.setSettings = function () {
        mem.st.calls.push(['setSettings', 'refused'])
        return Promise.resolve({ ok: false, error: '磁盘只读，拒绝写入' })
      }
      const B = await loadClient(rt, { memory: mem })
      const reg = cardRegs(B.regs)[0]
      const C = reg.comp
      let tree = await rt.settle(C, { view: 'page' })
      summary(tree).props.onClick()
      tree = await rt.settle(C, { view: 'page' })
      radio(tree, 'settings').props.onChange()
      tree = await rt.settle(C, { view: 'page' })
      ok(radio(tree, 'both').props.checked === true,
        '21b 保存失败：选择回到原值（由服务端 settings 派生，不乐观更新）')
      ok(treeText(tree).indexOf('磁盘只读，拒绝写入') >= 0, '21b 保存失败：错误文案可见')
      ok(sidebarRegs(B.regs).length === 1 && settingsRegs(B.regs).length === 1,
        '21b 保存失败：两侧槽位一个都没动')
    }
  }

  // ── 22. 1.9.2 自动做梦：单次输出上限可改 / 残篇在状态行上可见 ──────────────
  group('22. 1.9.2 单次输出上限可改 + 残篇状态可见')
  {
    const rt = makeReact()
    const mem = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
    const ad = makeAutodreamRemote()
    ad.st.config.maxOutputTokens = 32768
    const { comp: C } = await loadClient(rt, { memory: mem, autodream: ad })
    let tree = await rt.settle(C, {})
    click(btn(tree, '自动整理')[0])
    tree = await rt.settle(C, {})
    click(all(tree, (n) => n.type === 'button' && byClass('smem-subtab')(n) && textOf(n) === '设置')[0])
    tree = await rt.settle(C, {})
    const num = all(tree, (n) => n.type === 'input' && byClass('smem-num')(n) && String(n.props.value) === '32768')[0]
    ok(!!num, '「单次输出上限」输入框在（值 32768）')
    ok(num && num.props.min === '1024' && num.props.max === '131072', '带 1024–131072 范围', num ? `${num.props.min}-${num.props.max}` : '')
    typeInto(num, '8192')
    tree = await rt.settle(C, {})
    ok(ad.st.calls.some((c) => c[0] === 'setConfig' && c[1] && c[1].maxOutputTokens === 8192),
      '改它会调 setConfig({ maxOutputTokens: 8192 })', JSON.stringify(ad.st.calls.filter((c) => c[0] === 'setConfig')))
  }
  {
    // 残篇：状态行必须自己说出来 —— 只写「成功」正是 2026-10-25 那次误判的来源。
    const rt = makeReact()
    const mem = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
    const ad = makeAutodreamRemote()
    ad.status = () => Promise.resolve({
      running: false, phase: '', config: { ...ad.st.config }, route: null,
      lastResult: {
        at: 1, atHuman: '2026-10-25 23:01', ok: true, apply: false, touched: [],
        problemsBefore: 0, problemsAfter: 0, tokensIn: 10, tokensOut: 20,
        continuations: 0, retries: 0, truncated: true, report: 'r.md',
      },
    })
    const { comp: C } = await loadClient(rt, { memory: mem, autodream: ad })
    let tree = await rt.settle(C, {})
    click(btn(tree, '自动整理')[0])
    tree = await rt.settle(C, {})
    ok(treeText(tree).indexOf('报告被截断（残篇）') >= 0, '状态行把残篇标出来（不再只写「成功」）', treeText(tree).slice(0, 240))

    const rt2 = makeReact()
    const ad2 = makeAutodreamRemote()
    ad2.status = () => Promise.resolve({
      running: false, phase: '', config: { ...ad2.st.config }, route: null,
      lastResult: {
        at: 1, atHuman: 'x', ok: true, apply: false, touched: [],
        problemsBefore: 0, problemsAfter: 0, tokensIn: 1, tokensOut: 2,
        continuations: 0, retries: 1, truncated: false, report: 'r.md',
      },
    })
    const { comp: C2 } = await loadClient(rt2, { memory: makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED), autodream: ad2 })
    let t2 = await rt2.settle(C2, {})
    click(btn(t2, '自动整理')[0])
    t2 = await rt2.settle(C2, {})
    ok(treeText(t2).indexOf('零正文重试 1 次后补齐') >= 0, '重试补齐也写在状态行上', treeText(t2).slice(0, 240))
  }

  // ── 23. 2.0.0「冲突」并进「库健康」：四页签 + 徽标 + 两份正文 + 两段式裁决 + 能力降级 ──
  group('23. 冲突（库健康一屏）：四页签 / 徽标 / 两份正文 / 两段式裁决 / 降级')
  {
    // 2.5.0：冲突不再单独占一个页签，它和体检并成「库健康」（冲突在前）。
    const confTab = (t) => all(t, (n) => n.type === 'button' && byClass('smem-tab')(n) && textOf(n) === '库健康')[0]
    const confBadge = (t) => all(t, (n) => n.type === 'button' && byClass('smem-tool-badge')(n) && textOf(n).indexOf('冲突') === 0)[0]
    const itemOf = (t, idNeedle) => all(t, byClass('smem-conf-item')).find((c) => textOf(c).indexOf(idNeedle) >= 0)
    async function openConf(rt, C) {
      let t = await rt.settle(C, {})
      click(confTab(t))
      return rt.settle(C, {})
    }
    const mkRuntimes = async (cfg) => {
      const rt = makeReact()
      const mem = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
      const cf = makeConflictRemote(Object.assign({ items: CONFLICT_ITEMS, records: CONFLICT_BODIES }, cfg || {}))
      const { comp: C } = await loadClient(rt, { memory: mem, conflict: cf })
      const tree = await openConf(rt, C)
      return { rt, C, tree, mem, cf }
    }

    // 23a 五页签 + 徽标常显 + 点徽标切页（2.5.0：冲突并进「库健康」，页签不再是六个）
    {
      const { rt, C, tree: t0, cf } = await mkRuntimes()
      let tree = t0
      const tabs = all(tree, (n) => n.type === 'button' && byClass('smem-tab')(n)).map(textOf)
      ok(JSON.stringify(tabs) === JSON.stringify(['文件列表', '时间线', '自动整理', '库健康', '实验性', '外部访问']),
        `六页签、外部访问排在最后（实际：${tabs.join(' / ')}）`)
      // 先回文件列表再看徽标（徽标必须每个 tab 下都在，不能只在冲突页上有）
      click(all(tree, (n) => n.type === 'button' && byClass('smem-tab')(n) && textOf(n) === '文件列表')[0])
      tree = await rt.settle(C, {})
      const badge = confBadge(tree)
      ok(!!badge && textOf(badge).indexOf('2 待裁决') >= 0,
        `文件列表页头部常显「冲突 2 待裁决」徽标（实际：${badge ? textOf(badge) : '没有'}）`)
      ok(badge && badge.props.className.indexOf('smem-tool-badge--bad') >= 0, '有待裁决时冲突徽标是红的')
      ok(cf.st.calls.some((c) => c[0] === 'list'), '挂载时就拉一次队列（徽标要有数据才立得住）')
      // 点徽标 = 切到冲突页（与体检徽标同一条交互）
      click(confBadge(tree))
      tree = await rt.settle(C, {})
      ok(treeText(tree).indexOf('冲突队列') >= 0, '点徽标切到「冲突」页')
      ok(confTab(tree).props['aria-selected'] === 'true', '切过去后「冲突」页签是选中态')
    }

    // 23b 空态 + 加载态 + 错误态（三种状态都要有话说，不能空白）
    {
      const emptyRt = makeReact()
      const emptyMem = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
      const emptyCf = makeConflictRemote({ items: [] })
      const { comp: EC } = await loadClient(emptyRt, { memory: emptyMem, conflict: emptyCf })
      let t = await openConf(emptyRt, EC)
      ok(treeText(t).indexOf('没有待处理的冲突') >= 0, '空态：写明没有待处理的冲突，并说它会从哪来')
      ok(textOf(confBadge(t)).indexOf('冲突 · 无') >= 0, '空态：徽标收敛成「冲突 · 无」')

      const loadRt = makeReact()
      const loadMem = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
      const loadCf = makeConflictRemote({ items: [], listPending: true })
      const { comp: LC } = await loadClient(loadRt, { memory: loadMem, conflict: loadCf })
      t = await openConf(loadRt, LC)
      ok(treeText(t).indexOf('读取冲突队列…') >= 0, '加载态：给出「读取冲突队列…」')
      ok(textOf(confBadge(t)).indexOf('未载') >= 0, '加载态：徽标写「未载」，不假装 0 条')

      const errRt = makeReact()
      const errMem = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
      const errCf = makeConflictRemote({ items: [], fail: { list: 'io_error' } })
      const { comp: RC } = await loadClient(errRt, { memory: errMem, conflict: errCf })
      t = await openConf(errRt, RC)
      ok(treeText(t).indexOf('读写磁盘失败') >= 0, '错误态：失败码翻成可读文案（io_error）')
      ok(textOf(confBadge(t)).indexOf('未载') >= 0, '错误态：徽标也写「未载」')
      ok(!!btnHas(t, '刷新')[0], '错误态：仍有「刷新」可点（不是死路）')
      const before = errCf.st.calls.filter((c) => c[0] === 'list').length
      errCf.st.fail = {}
      click(btnHas(t, '刷新')[0])
      t = await errRt.settle(RC, {})
      ok(errCf.st.calls.filter((c) => c[0] === 'list').length === before + 1, '点「刷新」真的再拉一次')
      ok(textOf(confBadge(t)).indexOf('冲突 · 无') >= 0, '刷新成功后徽标恢复')

      // broken / ignored 是两件事：ignored = 目录里不是 *.json 的文件；broken = 是记录但解析失败。
      // 两者都必须看得见，否则用户会以为「我明明有记录，怎么一条都不显示」。
      const junkRt = makeReact()
      const junkMem = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
      const junkCf = makeConflictRemote({
        items: CONFLICT_ITEMS,
        broken: ['20261020-deadbeef.json'],
        ignored: ['README.txt', '.tmp-123'],
      })
      const { comp: JC } = await loadClient(junkRt, { memory: junkMem, conflict: junkCf })
      t = await openConf(junkRt, JC)
      ok(treeText(t).indexOf('2 个文件不是冲突记录，已忽略') >= 0,
        'ignored：写明「不是冲突记录，已忽略」的数（不是「记录未显示」）')
      ok(treeText(t).indexOf('1 条记录损坏') >= 0, 'broken：写明损坏记录数')
      ok(!!itemOf(t, 'aaaa1111'), 'broken / ignored 不影响其余记录照常显示')
    }

    // 23c 列表 + 两份正文：默认折叠 / 展开取 read / 前 2 KB / 截断标记 / 两种 kind 的语义标签
    {
      const { rt, C, tree: t0, cf } = await mkRuntimes({ warnings: ['记录里的 at 格式认不出'] })
      let tree = t0
      const pane = all(tree, byClass('smem-conf'))[0]
      ok(!!pane, '冲突面板出现')
      ok(treeText(pane).indexOf('矛盾') >= 0 && treeText(pane).indexOf('版本冲突') >= 0,
        'kind 徽标有中文（矛盾 / 版本冲突）')
      ok(treeText(pane).indexOf('待裁决') >= 0 && treeText(pane).indexOf('已裁决') >= 0,
        '状态徽标有中文（待裁决 / 已裁决）')
      ok(treeText(pane).indexOf('20261027-aaaa1111') >= 0 && treeText(pane).indexOf('2026-10-26 09:10') >= 0,
        '每条记录显示 id 与记录时间')
      ok(treeText(pane).indexOf('project_beta.md') >= 0 && treeText(pane).indexOf('reference_gamma.md') >= 0,
        '矛盾记录的两方文件都可见')
      // 默认折叠：正文不进 DOM，也不发 read
      ok(treeText(pane).indexOf('新说法（拟保留）') < 0, '两份正文默认折叠')
      ok(!cf.st.calls.some((c) => c[0] === 'read'), '折叠状态下不发 read（正文只在展开时取）')

      click(btn(itemOf(tree, 'aaaa1111'), '展开两份正文')[0])
      tree = await rt.settle(C, {})
      const readCall = cf.st.calls.find((c) => c[0] === 'read')
      ok(readCall && readCall[1] && readCall[1].id === '20261027-aaaa1111',
        `展开时调 conflict.read({id})（${JSON.stringify(readCall && readCall[1])}）`)
      const pane2 = all(tree, byClass('smem-conf'))[0]
      ok(treeText(pane2).indexOf('新说法（拟保留）') >= 0 && treeText(pane2).indexOf('旧说法（拟标失效）') >= 0,
        '矛盾记录的两份正文按「新说法 / 旧说法」标注（不靠字段名自解释）')
      ok(treeText(pane2).indexOf('只显示前 2 KB') >= 0, '超长正文标「只显示前 2 KB」')
      const pres = all(pane2, byClass('smem-conf-pre'))
      ok(pres.length >= 2, `展开后两份正文都在（${pres.length} 块）`)
      ok(pres.length >= 2 && textOf(pres[0]).length <= 2200 && textOf(pres[0]).indexOf('甲甲甲') >= 0,
        `第一份正文只渲染前 2 KB（实际 ${pres[0] ? textOf(pres[0]).length : 0} 字）`)
      ok(treeText(pane2).indexOf('已截断') >= 0, 'truncated 记录显示「已截断」标记')
      ok(treeText(pane2).indexOf('读取提示：记录里的 at 格式认不出') >= 0,
        'read 的 warnings 原样带给用户（不吞）')

      // 收起
      click(btn(itemOf(tree, 'aaaa1111'), '收起两份正文')[0])
      tree = await rt.settle(C, {})
      ok(treeText(tree).indexOf('新说法（拟保留）') < 0, '再点一次收起两份正文')

      // 写失败型（stale_version）：两份正文是「待写入 / 盘上现行」，不是新/旧说法
      click(btn(itemOf(tree, 'bbbb2222'), '展开两份正文')[0])
      tree = await rt.settle(C, {})
      ok(treeText(tree).indexOf('待写入的那一版') >= 0 && treeText(tree).indexOf('盘上现行内容') >= 0,
        '写失败型记录用「待写入 / 盘上现行」的标签')
      ok(treeText(tree).indexOf('新说法（拟保留）') < 0, '写失败型不会冒充「新说法 / 旧说法」')
    }

    // 23d 标失效：两段式（模态确认框）+ 可选哪一方作废 + 收据 + 徽标随队列更新
    {
      const { rt, C, tree: t0, cf } = await mkRuntimes()
      let tree = t0
      click(btn(itemOf(tree, 'aaaa1111'), '标此条失效')[0])
      tree = await rt.settle(C, {})
      ok(!!modalOf(tree), '标失效先弹出模态确认框（两段式）')
      ok(!cf.st.calls.some((c) => c[0] === 'invalidate'), '点第一下不写盘（invalidate 还没调）')
      ok(modalTitleOf(tree).indexOf('project_beta.md') >= 0,
        `确认框标题写明默认标哪一方（实际：${modalTitleOf(tree)}）`)
      const chips = all(modalOf(tree), (n) => n.type === 'button' && byClass('smem-chip')(n))
      const other = chips.find((c) => textOf(c) === 'reference_gamma.md')
      ok(chips.length === 2 && !!other, `矛盾记录两方都列成可选 chip（${chips.map(textOf).join(' / ')}）`)
      click(other)
      tree = await rt.settle(C, {})
      ok(modalTitleOf(tree).indexOf('reference_gamma.md') >= 0,
        `选了另一方，确认框的宾语跟着换（实际：${modalTitleOf(tree)}）`)
      click(btn(modalOf(tree), '确认标失效')[0])
      tree = await rt.settle(C, {})
      const call = cf.st.calls.find((c) => c[0] === 'invalidate')
      ok(call && call[1].id === '20261027-aaaa1111' && call[1].file === 'reference_gamma.md',
        `invalidate({id, file}) 带上选中的一方（${JSON.stringify(call && call[1])}）`)
      ok(treeText(tree).indexOf('已把 reference_gamma.md 标为失效') >= 0, '成功后给收据（含实际改的文件名）')
      ok(textOf(confBadge(tree)).indexOf('1 待裁决') >= 0, '裁决后徽标数字跟着队列更新（2 → 1）')
      const done = itemOf(tree, 'aaaa1111')
      ok(treeText(done).indexOf('已裁决') >= 0 && treeText(done).indexOf('已标失效：reference_gamma.md') >= 0,
        '裁决后卡片显示状态与「已标失效」的落点')
    }

    // 23e 标记已裁决（无二次确认）/ 撤销失效（两段式）/ 删除记录（两段式）
    {
      const { rt, C, tree: t0, cf } = await mkRuntimes()
      let tree = t0
      // dismiss：不写记忆文件，按设计表直接执行
      click(btn(itemOf(tree, 'bbbb2222'), '标记已裁决')[0])
      tree = await rt.settle(C, {})
      ok(cf.st.calls.some((c) => c[0] === 'dismiss' && c[1].id === '20261026-bbbb2222'),
        '「标记已裁决」直接调 dismiss（不写文件、无需二次确认）')
      ok(treeText(tree).indexOf('已标记为已裁决') >= 0, 'dismiss 成功有反馈，并说明没改记忆文件')

      // undo：只对真的写过文件的记录出现
      const resolved = itemOf(tree, 'cccc3333')
      ok(!!btn(resolved, '撤销失效')[0], '已标失效的记录才有「撤销失效」')
      ok(!btn(itemOf(tree, 'bbbb2222'), '撤销失效')[0], 'dismiss 掉的记录没有「撤销失效」（没东西可撤）')
      click(btn(resolved, '撤销失效')[0])
      tree = await rt.settle(C, {})
      ok(!!modalOf(tree) && modalTitleOf(tree).indexOf('feedback_old.md') >= 0, '撤销失效走两段式确认（模态）')
      ok(!cf.st.calls.some((c) => c[0] === 'undo'), '确认前不调 undo')
      click(btn(modalOf(tree), '确认撤销')[0])
      tree = await rt.settle(C, {})
      ok(cf.st.calls.some((c) => c[0] === 'undo' && c[1].id === '20261025-cccc3333'), '确认后调 undo({id})')
      ok(treeText(tree).indexOf('已撤销 feedback_old.md 的失效标记') >= 0, '撤销成功有反馈')

      // removeRecord：不可恢复，两段式
      // （方法名不叫 `remove`：宿主客户端命名空间保留名，见 client/30-descriptors.js 注释。）
      const anyCard = all(tree, byClass('smem-conf-item'))[0]
      click(btn(anyCard, '删除记录')[0])
      tree = await rt.settle(C, {})
      ok(modalTitleOf(tree).indexOf('删除这条冲突记录') >= 0, '删除记录走两段式确认（模态）')
      ok(!cf.st.calls.some((c) => c[0] === 'removeRecord'), '确认前不调 removeRecord')
      click(btn(modalOf(tree), '确认删除记录')[0])
      tree = await rt.settle(C, {})
      ok(cf.st.calls.some((c) => c[0] === 'removeRecord'), '确认后调 removeRecord({id})')
      ok(treeText(tree).indexOf('已删除冲突记录') >= 0, '删除成功有反馈（并说明记忆文件没动）')
    }

    // 23f 失败码：stale_version / write_denied / unsupported 三条必须给出路（不是只说失败）
    {
      const CASES = [
        ['stale_version', '记忆文件在你打开之后被改过', '刷新列表'],
        ['write_denied', '宿主拒绝了写入', '手工在记忆 frontmatter 里加 invalid_at'],
        ['unsupported', '没有可用的写入接口', '手工在记忆 frontmatter 里加 invalid_at'],
      ]
      for (const [code, needle, wayOut] of CASES) {
        const { rt, C, tree: t0 } = await mkRuntimes({ fail: { invalidate: code } })
        let tree = t0
        click(btn(itemOf(tree, 'aaaa1111'), '标此条失效')[0])
        tree = await rt.settle(C, {})
        click(btn(modalOf(tree), '确认标失效')[0])
        tree = await rt.settle(C, {})
        const txt = treeText(tree)
        ok(txt.indexOf(needle) >= 0, `失败码 ${code}：有可读文案（${needle}）`)
        ok(txt.indexOf(wayOut) >= 0, `失败码 ${code}：写明出路（${wayOut}）`)
        ok(txt.indexOf('宿主说明') >= 0, `失败码 ${code}：还带上宿主给的一句细节（便于排错）`)
      }
    }

    // 23g 能力降级：有 list 没动作 → 按钮禁用 + 屏上写明缺哪个接口；没 read → 正文对照禁用
    {
      const rt = makeReact()
      const mem = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
      const cf = makeConflictRemote({ items: CONFLICT_ITEMS, records: CONFLICT_BODIES })
      delete cf.invalidate
      delete cf.undo
      const { comp: C } = await loadClient(rt, { memory: mem, conflict: cf })
      const tree = await openConf(rt, C)
      // 页签仍在（有 list 就能看），但动作按能力禁用
      ok(!!confTab(tree), '有 list 没动作：页签仍出现（只读可见）')
      const invBtn = btn(itemOf(tree, 'aaaa1111'), '标此条失效')[0]
      ok(!!invBtn && invBtn.props.disabled === true, '缺 conflict.invalidate：按钮禁用（不是点了没反应）')
      ok(String(invBtn.props.title || '').indexOf('conflict.invalidate') >= 0,
        `禁用按钮的 title 写明缺哪个接口（${invBtn && invBtn.props.title}）`)
      ok(treeText(tree).indexOf('缺少 conflict.invalidate') >= 0, '屏上另有一行「缺少哪些接口」的说明')
      ok(treeText(tree).indexOf('手工编辑记忆 frontmatter') >= 0, '说明里给了手工出路')
      // 有 list 没 read：正文对照禁用，但裁决按钮不受影响
      const rt2 = makeReact()
      const mem2 = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
      const cf2 = makeConflictRemote({ items: CONFLICT_ITEMS, records: CONFLICT_BODIES })
      delete cf2.read
      const { comp: C2 } = await loadClient(rt2, { memory: mem2, conflict: cf2 })
      const t2 = await openConf(rt2, C2)
      const bodyBtn = btn(itemOf(t2, 'aaaa1111'), '展开两份正文')[0]
      ok(!!bodyBtn && bodyBtn.props.disabled === true, '缺 conflict.read：正文对照按钮禁用')
      ok(treeText(t2).indexOf('正文对照已禁用') >= 0, '并说明「正文对照已禁用、仍可裁决」')
      ok(btn(itemOf(t2, 'aaaa1111'), '标此条失效')[0].props.disabled !== true,
        'read 缺失不影响裁决按钮（能力逐动作检测，不搞连坐）')
    }

    // 23h 涉及文件可点击 → 回到文件列表并定位到该记忆
    {
      const { rt, C, tree: t0 } = await mkRuntimes()
      let tree = t0
      const card = itemOf(tree, 'aaaa1111')
      const fileBtn = all(card, byClass('smem-conf-file')).find((n) => textOf(n) === 'project_beta.md')
      ok(!!fileBtn, '涉及文件是按钮（可点击查看）')
      click(fileBtn)
      tree = await rt.settle(C, {})
      const search = all(tree, byClass('smem-search'))[0]
      ok(!!search && search.props.value === 'project_beta.md',
        `跳到文件列表并把搜索框设成文件名（实际：${search && search.props.value}）`)
      ok(all(tree, byClass('smem-card')).length === 1, '文件列表筛出那一条记忆')
    }

    // 23i 反向对照：不是矛盾型的记录也有，但它们不参与抑制 —— 面板必须照列
    // （抑制只对矛盾型，这是设计稿 §6.3 的核心；面板若把 stale_version 藏掉，
    //  用户就永远看不到「这次没写进去」的失败。）
    {
      const { tree } = await mkRuntimes()
      ok(!!itemOf(tree, 'bbbb2222'), '写失败型（stale_version）记录照常列出（它不是矛盾，但不该被藏）')
      ok(treeText(tree).indexOf('版本冲突') >= 0, '写失败型有自己的 kind 文案')
    }
  }

  // ── 25. 2.1.0 i18n 第三批：切到 en 后自动做梦 / 自动归档两屏不再出现中文 ──
  group('25. 2.1.0 i18n：自动做梦 / 自动归档两屏在 en 下是真的英文（不只是字典键集对）')
  {
    const rt = makeReact()
    const mem = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
    mem.st.settings = {
      limits: { maxResults: 10, maxChars: 1500, maxBaseline: 8, maxSessionBytes: 61440, staleDays: 1 },
      pendingLimits: { maxResults: 12, maxChars: 1500, maxBaseline: 8, maxSessionBytes: 61440, staleDays: 1 },
      restartRequired: true,
      reserved: ['memory.md', 'session-log.md', 'project_notes.md'],
      reservedExtra: ['project_notes.md'],
    }
    const ad = makeAutodreamRemote()
    const cf = makeConflictRemote({ items: CONFLICT_ITEMS })
    const { comp: C } = await loadClient(rt, { memory: mem, autodream: ad, conflict: cf, locale: makeEnLocale() })
    let tree = await rt.settle(C, {})
    const tabs = all(tree, (n) => n.type === 'button' && byClass('smem-tab')(n)).map(textOf)
    ok(JSON.stringify(tabs) === JSON.stringify(['Files', 'Timeline', 'Automation', 'Health', 'Lab', 'External']),
      `六个页签全部是英文（实际：${tabs.join(' / ')}）`)
    const hasCjk = (s) => /[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/.test(s)

    // 25a 自动整理 → 自动做梦 · 运行段
    click(btn(tree, 'Automation')[0])
    tree = await rt.settle(C, {})
    let t1 = treeText(tree)
    ok(t1.indexOf('Autodream') >= 0 && t1.indexOf('Organize now') >= 0 && t1.indexOf('Trigger') >= 0,
      '运行段是英文（标题 / 立即整理 / 触发）')
    ok(t1.indexOf('自动做梦') < 0 && t1.indexOf('立即整理') < 0 && t1.indexOf('只手动') < 0,
      '运行段没有残留中文文案')

    // 25b 设置段（注入参数 / 保留名 / 高级）
    tree = await gotoSeg(rt, C, tree, 'Settings')
    let t2 = treeText(tree)
    ok(t2.indexOf('Interface entries') >= 0 && t2.indexOf('Show both') >= 0 &&
      t2.indexOf('Injection limits') >= 0 && t2.indexOf('Reserved-name protection') >= 0 &&
      t2.indexOf('Advanced') >= 0,
      '设置段是英文（界面入口三选一 / 注入参数 / 保留名 / 高级）')
    ok(t2.indexOf('界面入口') < 0 && t2.indexOf('两个都显示') < 0 && t2.indexOf('记忆注入参数') < 0 &&
      t2.indexOf('保留名保护名单') < 0 && t2.indexOf('高级设置') < 0, '设置段没有残留中文文案')
    ok(t2.indexOf('Save injection limits') >= 0, '保存按钮也走了字典')

    // 25c 记录段（回滚点 / 整理记录 / 历史报告）
    tree = await gotoSeg(rt, C, tree, 'Records')
    let t3 = treeText(tree)
    ok(t3.indexOf('Rollback points') >= 0 && t3.indexOf('Organization records') >= 0 && t3.indexOf('Past reports') >= 0,
      '记录段是英文（回滚点 / 整理记录 / 历史报告）')
    ok(t3.indexOf('回滚点') < 0 && t3.indexOf('整理记录') < 0 && t3.indexOf('历史报告') < 0, '记录段没有残留中文文案')

    // 25d 自动归档卡：2.5.0 起它与自动做梦同屏（同一页签），且自带「运行 / 设置」两段 ——
    // 两段都要在英文环境下验：语言回归最常漏的就是「只切换了默认那一段」。
    const cardOf = () => all(tree, byClass('smem-archive-settings'))[0]
    const t4 = treeText(cardOf())
    ok(t4.indexOf('What auto-archive does') >= 0, '自动归档卡 · 运行段是英文（标题）')
    ok(t4.indexOf('Mode') >= 0 && t4.indexOf('Report only is the most conservative option') >= 0,
      '自动归档卡 · 运行段的字段标签与档位说明是英文（Mode / 说明）')
    ok(!hasCjk(t4), '自动归档卡 · 运行段整段无中文')
    click(all(cardOf(), (n) => n.type === 'button' && textOf(n) === 'Settings')[0])
    tree = await rt.settle(C, {})
    const t5 = treeText(all(tree, byClass('smem-archive-settings'))[0])
    ok(t5.indexOf('Save archive conditions') >= 0, '自动归档卡 · 设置段是英文（保存按钮）')
    ok(t5.indexOf('Project') >= 0 && t5.indexOf('Reference') >= 0 && t5.indexOf('User') >= 0,
      '三个阈值标题是英文（Project / Reference / User）')
    ok(t5.indexOf('保存归档条件') < 0 && t5.indexOf('闲置多少天算可以归档') < 0,
      '自动归档卡 · 设置段没有残留中文文案')
    ok(!hasCjk(t5), '自动归档卡 · 设置段整段无中文')
  }

  // ── 26. 2.7.1：Q04 / Q05 的诊断字段真的上了面板 ────────────────────────────
  // 这两个字段宿主早就在回（Q04 的 `limitDiagnostics`、Q05 的 `lockedUnknown` / `lockedError`），
  // 但界面一直只让它们进日志 —— 用户那边看到的是「改了的设置没生效」「清单里全是未锁定」。
  group('26. 2.7.1 诊断上屏：上限设置的每条问题 + 锁表未知不许装作「都没锁」')
  {
    const rt = makeReact()
    const mem = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
    const DIAG = [
      '读 settings.json 失败（ENOENT），本次按环境变量/默认值生效',
      'maxResults 必须是 1..30 的整数，收到 99',
    ]
    mem.st.settings = {
      limits: { maxResults: 10, maxChars: 1500, maxBaseline: 8, maxSessionBytes: 61440, staleDays: 1 },
      pendingLimits: { maxResults: 10, maxChars: 1500, maxBaseline: 8, maxSessionBytes: 61440, staleDays: 1 },
      restartRequired: false,
      limitDiagnostics: DIAG,
      reserved: ['memory.md', 'session-log.md'],
      reservedExtra: [],
    }
    const ad = makeAutodreamRemote()
    const { comp: C } = await loadClient(rt, { memory: mem, autodream: ad })
    let tree = await rt.settle(C, {})
    click(btn(tree, '自动整理')[0])
    tree = await rt.settle(C, {})
    tree = await gotoSeg(rt, C, tree, '设置')
    const limCard = all(tree, (n) => n.props && n.props.key === 'limits')[0]
    ok(!!limCard, '（前提）注入参数那张卡渲染出来了')
    const cardText = limCard ? treeText(limCard) : ''
    ok(cardText.indexOf('上限设置里有 2 条问题') >= 0, '标题带条数（宿主给几条就写几条）')
    ok(DIAG.every((d) => cardText.indexOf(d) >= 0), '宿主给的诊断原话逐条出现（不改写、不吞）')
    ok(limCard && all(limCard, (n) => n.type === 'li').length === 2, '是列表（逐条 li），不是糊成一坨的一段话')
    ok(cardText.indexOf('环境变量与 settings.json') >= 0, '写清了「只改面板里的值不够」')

    // 反向对照：诊断消失后这一块**一个节点都不留**（干净库上不多长一截）
    delete mem.st.settings.limitDiagnostics
    click(btnHas(tree, '保存注入参数')[0])
    tree = await rt.settle(C, {})
    ok(treeText(tree).indexOf('上限设置里有') < 0, '【反向对照】没有诊断 → 整块不渲染')

    // Q05：锁表读不出来 → 候选面板必须如实标「未知」
    mem.st.cand = Object.assign({}, CANDIDATES, { lockedUnknown: true, lockedError: 'lock table: EACCES' })
    click(btn(tree, '文件列表')[0])
    tree = await rt.settle(C, {})
    tree = await openTool(rt, C, tree, '归档候选')
    const candText = treeText(tree)
    ok(candText.indexOf('锁表读不出来') >= 0, '候选面板如实说「锁表读不出来」')
    ok(candText.indexOf('lock table: EACCES') >= 0, '把宿主的原话带出来（不是一句笼统的「出错了」）')
    ok(candText.indexOf('未知') >= 0 && candText.indexOf('自动归档会直接拒绝执行') >= 0,
      '写清了「状态未知」+「自动归档会拒绝」，没退化成「都没锁」')

    // 反向对照：锁表正常时不出现这句（在候选面板里点「刷新」重取一次）
    mem.st.cand = Object.assign({}, CANDIDATES, { lockedUnknown: false, lockedError: null })
    const capPanel = all(tree, byClass('smem-tool-panel--cap'))[0]
    const beforeRefresh = mem.st.calls.filter((c) => c[0] === 'archiveCandidates').length
    click(all(capPanel, (n) => n.type === 'button' && textOf(n) === '刷新')[0])
    tree = await rt.settle(C, {})
    ok(mem.st.calls.filter((c) => c[0] === 'archiveCandidates').length === beforeRefresh + 1,
      '（前提）「刷新」真的重拉了一次候选')
    ok(treeText(tree).indexOf('锁表读不出来') < 0, '【反向对照】锁表正常 → 不出现警告')
  }

  // ── 27. 2.8.0：`settings.memory.starmap` 子槽真的渲染 ──────────────────────
  // 1.8.0 起这个子槽只声明、不渲染：第三方按契约注入的视图一个像素都不出现。
  group('27. 2.8.0 子槽渲染：settings.memory.starmap 注入的视图出现在设置页里')
  {
    const mk = async (props) => {
      const rt = makeReact()
      const { comp: C } = await loadClient(rt, {
        memory: makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED),
        autodream: makeAutodreamRemote(),
      })
      const tree = await rt.settle(C, props || {})
      return tree
    }

    const calls = []
    const owners = []
    const tree = await mk({ renderSlot: (key, owner) => { calls.push(key); owners.push(owner); return '第三方视图：星图覆盖层' } })
    ok(calls.length >= 1 && calls.every((k) => k === 'settings.memory.starmap'),
      `renderSlot 被调用且键名正确（${calls.join(',')}）`)
    // owner 必须是对象：官方对 root scope 子槽的调用形状就是 `renderSlot(key, {})`。
    // 少传一个参数在真宿主上可能被 scope 检查直接拒掉 —— 这类「参数少一个」正是 2.1.21 的教训。
    ok(owners.every((o) => o !== null && typeof o === 'object' && !Array.isArray(o)),
      `owner 传的是对象（${JSON.stringify(owners[0])}）`)
    ok(treeText(tree).indexOf('第三方视图：星图覆盖层') >= 0, '注入的内容真的进了界面树')
    ok(all(tree, byClass('smem-extra-slot')).length === 1, '挂在 .smem-extra-slot 容器里（有分隔，不跟底部仓库链接挤在一起）')

    const empty = await mk({ renderSlot: () => null })
    ok(all(empty, byClass('smem-extra-slot')).length === 0, '【反向对照】没有占用者 → 不渲染空容器')

    const legacy = await mk({})
    ok(all(legacy, byClass('smem-extra-slot')).length === 0, '【反向对照】旧外壳没有 renderSlot → 不出现空容器')
    ok(treeText(legacy).indexOf('记忆') >= 0, '【反向对照】旧外壳上设置页主体照常渲染')

    const boom = await mk({ renderSlot: () => { throw new Error('third-party boom') } })
    ok(all(boom, byClass('smem-extra-slot')).length === 0, '【反向对照】第三方 renderSlot 抛错 → 静默跳过，不拖垮设置页')
    ok(treeText(boom).indexOf('记忆') >= 0, '第三方抛错后设置页仍然完整')
  }

  // ════════════════════════════════════════════════════════════════════════════
  group('28. 2.12.0/2.12.1 初始记忆（在「实验性」屏）：空库展开 / 老库收起 / 复制的是全文 / 失败不谎报 / 不写盘')
  {
    const wrote = (mem) => mem.st.calls.filter((c) => /^(write|delete|archive|restore|save|remove|edit|create)/i.test(String(c[0])))
    // 2.12.1：卡片在「实验性」那一屏 —— 进那一屏要先点页签（页签是 role=tab，不是 button）。
    const tabTo = async (r, Comp, tree0, label) => {
      click(all(tree0, (n) => n.type === 'button' && textOf(n) === label)[0])
      return r.settle(Comp, {})
    }

    // ① 空库：卡片默认展开（这就是他们要做的事），正文是真文本而不是占位
    const mem1 = makeMemoryRemote([], [], [])
    const rt = makeReact()
    const C = (await loadClient(rt, { memory: mem1 })).comp
    const tree = await rt.settle(C, {})
    ok(all(tree, byClass('smem-guide')).length === 0, '【反向对照】文件列表那一屏没有这张卡')
    const treeLab = await tabTo(rt, C, tree, '实验性')
    const card = all(treeLab, byClass('smem-guide'))[0]
    ok(!!card, '实验性那一屏出现「初始记忆」卡片')
    const pre = all(treeLab, byClass('smem-guide-preview'))[0]
    ok(!!pre, '空库时正文默认展开')
    ok(textOf(pre).indexOf('MEMORY.md') >= 0, '正文里真的写着 MEMORY.md（不是占位文案）')
    ok(textOf(pre).indexOf('已有文件一律只做增量') >= 0, '正文里带着防覆盖条款')
    ok(textOf(card).indexOf('初始记忆') >= 0, '卡片标题可见')

    // ② 复制：写进剪贴板的是提示词**全文**，随后弹出提醒（提醒挂在根层）
    fakeClip.calls.length = 0
    click(btn(treeLab, '复制提示词')[0])
    let t2 = await rt.settle(C, {})
    ok(fakeClip.calls.length === 1, '复制按钮只写一次剪贴板')
    ok(String(fakeClip.calls[0]).indexOf('第 4 步') >= 0, '写进剪贴板的是全文（含收尾自检那一步）')
    ok(String(fakeClip.calls[0]) === textOf(pre), '剪贴板内容与界面上摊开的那份逐字节相同')
    ok(all(t2, byClass('smem-modal-host')).length === 1, '复制成功后弹提醒')
    ok(modalTitleOf(t2).indexOf('下一步在你手里') >= 0, '提醒说清「下一步在你手里」')
    click(btn(modalOf(t2), '知道了')[0])
    t2 = await rt.settle(C, {})
    ok(all(t2, byClass('smem-modal-host')).length === 0, '点「知道了」关掉提醒')

    // ③ 老库：卡片在，但默认收起 —— 已经有内容的人不该每次进来都看见一大段说明
    const mem3 = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
    const rt3 = makeReact()
    const C3 = (await loadClient(rt3, { memory: mem3 })).comp
    let t3 = await rt3.settle(C3, {})
    ok(all(t3, byClass('smem-guide')).length === 0, '【反向对照】老库的文件列表同样没有卡片')
    t3 = await tabTo(rt3, C3, t3, '实验性')
    ok(all(t3, byClass('smem-guide')).length === 1, '老库在实验性屏也看得到卡片（留一个入口）')
    ok(all(t3, byClass('smem-guide-preview')).length === 0, '老库默认收起：正文不渲染')
    click(btn(t3, '展开')[0])
    t3 = await rt3.settle(C3, {})
    ok(all(t3, byClass('smem-guide-preview')).length === 1, '点「展开」后正文出现')

    // ④ 剪贴板被拒：把正文摊出来手抄，**不许**弹「已复制」的谎报
    const mem4 = makeMemoryRemote([], [], [])
    const rt4 = makeReact()
    const C4 = (await loadClient(rt4, { memory: mem4 })).comp
    let t4 = await rt4.settle(C4, {})
    t4 = await tabTo(rt4, C4, t4, '实验性')
    fakeClip.mode = 'reject'
    click(btn(t4, '复制提示词')[0])
    t4 = await rt4.settle(C4, {})
    ok(modalTitleOf(t4).indexOf('复制没成功') >= 0, '剪贴板被拒 → 走「手动复制」兜底')
    ok(modalTitleOf(t4).indexOf('下一步在你手里') < 0, '兜底时没有谎报「已复制」')
    // 兜底模态里是只读 textarea：正文在 `value` 上（不是 children），所以按属性取。
    const ta4 = all(modalOf(t4), (n) => n.type === 'textarea')[0]
    ok(!!ta4 && String(ta4.props.value || '').indexOf('MEMORY.md') >= 0, '兜底模态里摊的是完整正文')

    // ⑤ 「下载 .md」在沙箱里没有 Blob/URL → 同样退回摊开，不静默
    const mem5 = makeMemoryRemote([], [], [])
    const rt5 = makeReact()
    const C5 = (await loadClient(rt5, { memory: mem5 })).comp
    let t5 = await rt5.settle(C5, {})
    t5 = await tabTo(rt5, C5, t5, '实验性')
    fakeClip.mode = 'ok'
    click(btn(t5, '下载 .md')[0])
    t5 = await rt5.settle(C5, {})
    ok(all(t5, byClass('smem-modal-host')).length === 1, '下载不可用（沙箱没有 Blob）→ 摊出正文，不静默')

    // ⑥ 五条路径走完，一个写入口都没碰过 —— 「不会覆盖已有记忆」的机器证明
    const allWrites = [mem1, mem3, mem4, mem5].map(wrote).reduce((a, b) => a.concat(b), [])
    ok(allWrites.length === 0, '整个过程没有任何写 / 删 / 归档调用（插件从不碰记忆文件）', JSON.stringify(allWrites.slice(0, 3)))
    fakeClip.mode = 'ok'
  }

  // ── 29. 2.25.0 外部访问（读侧）─────────────────────────────────────────────
  group('29. 2.25.0 外部访问：开关 / 前缀整类 / 逐条勾选 / 端点状态（只读）')
  {
    const tabTo = async (r, Comp, tree0, label) => {
      click(all(tree0, (n) => n.type === 'button' && textOf(n) === label)[0])
      return r.settle(Comp, {})
    }
    const wrote = (mem) => mem.st.calls.filter((c) => /^(write|delete|archive|restore|save|remove|edit|create)/i.test(String(c[0])))

    // ① 关着时：卡片在、状态说「关闭」、端点说「未启动」，逐条清单按**实际暴露**显示（默认 0 条）
    const mem = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
    mem.st.externalStatus = {
      enabled: 0, mirrorDir: '/tmp/.sage-mem/mirror', exposed: 0, exposedNames: [],
      lastExportAt: 0, lastOk: true, written: 0, unchanged: 0, deleted: 0, indexed: false,
      errors: [], pollSeconds: 45, watcher: { ok: false, reason: '未启动' },
      endpoint: { listening: false, port: 0, url: '', since: 0, error: '' },
    }
    const rt = makeReact()
    const C = (await loadClient(rt, { memory: mem })).comp
    let tree = await rt.settle(C, {})
    ok(all(tree, byClass('smem-external')).length === 0, '【反向对照】文件列表那一屏没有这张卡')
    tree = await tabTo(rt, C, tree, '外部访问')
    const card = all(tree, byClass('smem-external'))[0]
    ok(!!card, '「外部访问」那一屏出现卡片')
    ok(textOf(card).indexOf('关闭（默认）') >= 0, '状态行说「关闭（默认）」')
    ok(textOf(card).indexOf('未启动') >= 0, '端点行说「未启动」')
    ok(textOf(card).indexOf('还没有导出过') >= 0, '没导出过时明说「还没有导出过」（不是 0 秒前）')
    const rows = all(tree, byClass('smem-ext-row'))
    ok(rows.length === ACTIVE.length, `逐条清单列出全部记忆（${rows.length} / ${ACTIVE.length}）`)
    // 2.29.0 语义升级：勾选态 = **意图**（include / exclude / prefixes 现算），不再是「上一轮导出的结果」。
    // 默认前缀是 project_ + reference_，所以 reference_ 那条应当勾着、user_ / feedback_ 不勾。
    const checkedNames = all(tree, (n) => n.type === 'input' && n.props.type === 'checkbox' && n.props.checked === true)
      .map((n) => String((n.props && n.props.name) || ''))
    const checkedCount = checkedNames.length
    ok(checkedCount >= 1, '默认勾选反映白名单前缀（reference_ 那条在默认白名单里）', String(checkedCount))
    const rowOfName = (frag) => rows.filter((r) => textOf(r).indexOf(frag) >= 0)[0]
    /**
     * ⚠️ 这里是**真空断言**的老窝：原来只有一句
     *     `ok(rowChecked(rowOfName('user_alpha.md')) === false, 'user_ 不在白名单 → 不勾')`
     * 而 `rowChecked` 在「取不到那一行」时返回 false —— 于是「渲染树里根本没有 user_alpha
     * 这一行」与「这一行没被勾」被压成同一个结果，`false === false` 恒过。
     * 同一个形状在 2.11 已经犯过一次。所以现在拆成三步：先证**行在**、再证**框在**、
     * 最后才断言框的属性 —— 前两步是后一步的落点，缺了它们那句「不勾」什么也没说。
     */
    const rowBoxOf = (row) => (row ? all(row, (n) => n.type === 'input' && n.props.type === 'checkbox')[0] : undefined)
    const userRow0 = rowOfName('user_alpha.md')
    ok(!!userRow0, 'user_alpha.md 那一行确实渲染出来了（取不到行时下面两条都无从谈起）')
    const userBox0 = rowBoxOf(userRow0)
    ok(!!userBox0, 'user_alpha.md 那一行带勾选框（没有框的话「不勾」恒真）')
    ok(!!userBox0 && userBox0.props.checked === false, 'user_ 不在白名单 → 不勾')

    // ② 打开总开关 → setSettings({ external: { enabled: 1 } })，且不强制重启
    const sw = all(card, (n) => n.type === 'button' && n.props && n.props.role === 'switch')[0]
    ok(!!sw, '卡片里有开关（role=switch）')
    click(sw)
    tree = await rt.settle(C, {})
    const onCall = mem.st.calls.filter((c) => c[0] === 'setSettings').pop()
    ok(!!onCall && onCall[1] && onCall[1].external && onCall[1].external.enabled === 1,
      '点开关写的是 setSettings({ external: { enabled: 1 } })', JSON.stringify(onCall && onCall[1]))
    ok(!(onCall[1].limits || onCall[1].reserved || onCall[1].ui), '没有顺手带上别的设置段（补丁式）')

    // ③ 前缀整类：project_ 默认就开着，点一下 → 从前缀表里摘掉
    const projChip = all(tree, (n) => n.type === 'button' && textOf(n) === 'project_*')[0]
    ok(!!projChip, '有 project_* 这颗前缀 chip')
    click(projChip)
    tree = await rt.settle(C, {})
    const prefCall = mem.st.calls.filter((c) => c[0] === 'setSettings').pop()
    ok(!!prefCall && JSON.stringify(prefCall[1].external.prefixes) === JSON.stringify(['reference_']),
      '取消 project_ 后前缀表只剩 reference_', JSON.stringify(prefCall && prefCall[1].external.prefixes))

    // ④ 逐条勾选：宿主说 exposedNames 里有 project_beta.md 时那一行才勾着；
    //    取消它 → 记成 exclude（前缀整类开着时，只有 exclude 能压过它）
    const mem2 = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
    mem2.st.settings = DEFAULT_SETTINGS()
    mem2.st.settings.external = { enabled: 1, prefixes: ['project_', 'reference_'], tags: [], include: [], exclude: [], port: 7461, pollSeconds: 45 }
    mem2.st.externalStatus = {
      enabled: 1, mirrorDir: '/tmp/.sage-mem/mirror', exposed: 2, exposedNames: ['project_beta.md', 'reference_gamma.md'],
      lastExportAt: Date.now() - 60000, lastOk: true, written: 2, unchanged: 0, deleted: 0, indexed: true,
      errors: [], pollSeconds: 45, watcher: { ok: true, reason: '' },
      endpoint: { listening: true, port: 7461, url: 'http://127.0.0.1:7461/mcp', since: Date.now() - 50000, error: '' },
    }
    const rt2 = makeReact()
    const C2 = (await loadClient(rt2, { memory: mem2 })).comp
    let t2 = await rt2.settle(C2, {})
    t2 = await tabTo(rt2, C2, t2, '外部访问')
    const card2 = all(t2, byClass('smem-external'))[0]
    ok(textOf(card2).indexOf('已开启 · 暴露 2 条') >= 0, '状态行说出暴露条数', textOf(card2).slice(0, 120))
    ok(textOf(card2).indexOf('http://127.0.0.1:7461/mcp') >= 0, '端点行显示地址')
    ok(textOf(card2).indexOf('/tmp/.sage-mem/mirror') >= 0, '显示副本目录')
    const checked = all(t2, (n) => n.type === 'input' && n.props.type === 'checkbox' && n.props.checked === true)
    ok(checked.length === 2, `两条被勾上（实际 ${checked.length}）`)
    const userRow = all(t2, byClass('smem-ext-row')).find((n) => textOf(n).indexOf('user_alpha.md') >= 0)
    ok(!!userRow && all(userRow, (n) => n.type === 'input' && n.props.type === 'checkbox')[0].props.checked === false,
      'user_alpha.md 没被勾（前缀里没有 user_）')
    const betaRow = all(t2, byClass('smem-ext-row')).find((n) => textOf(n).indexOf('project_beta.md') >= 0)
    // 勾选框走 onChange（真编辑器语义），不是 onClick。
    all(betaRow, (n) => n.type === 'input' && n.props.type === 'checkbox')[0].props.onChange({ target: { checked: false } })
    t2 = await rt2.settle(C2, {})
    const fileCall = mem2.st.calls.filter((c) => c[0] === 'setSettings').pop()
    ok(!!fileCall && JSON.stringify(fileCall[1].external.exclude) === JSON.stringify(['project_beta.md']),
      '取消勾选 → 写进 exclude（压过前缀）', JSON.stringify(fileCall && fileCall[1].external))
    ok(!!fileCall && Array.isArray(fileCall[1].external.include) && fileCall[1].external.include.length === 0,
      '同时把 include 里的同名项摘掉（两份名单不同时记着同一个名字）')

    // ⑤ 端口越界 → 本地就拦下，不白跑一趟宿主
    const rowOf = (tree0, label) => all(tree0, byClass('smem-autodream-row')).find((n) => textOf(n).indexOf(label) === 0)
    const nums = all(card2, (n) => n.type === 'input' && n.props.type === 'number')
    ok(nums.length === 2, `两个数字框：端口 + 轮询间隔（实际 ${nums.length}）`)
    const portInput = nums[0]
    ok(!!portInput, '有端口输入框')
    const before = mem2.st.calls.filter((c) => c[0] === 'setSettings').length
    portInput.props.onChange({ target: { value: '80' } })
    t2 = await rt2.settle(C2, {})
    const portRow = rowOf(t2, '端点端口')
    ok(!!portRow, '找得到「端点端口」那一行')
    const portSave = all(portRow, (n) => n.type === 'button')[0]
    const portInput2 = all(portRow, (n) => n.type === 'input')[0]
				if (portInput2 && typeof portInput2.props.onBlur === 'function') portInput2.props.onBlur()
    t2 = await rt2.settle(C2, {})
    ok(mem2.st.calls.filter((c) => c[0] === 'setSettings').length === before, '端口 80 在本地被拦下（没有打到宿主）', `setSettings 次数 ${before} → ${mem2.st.calls.filter((c) => c[0] === 'setSettings').length}`)
    ok(textOf(t2).indexOf('1024') >= 0, '给出「端口要填 1024–65535」的说明', textOf(t2).slice(0, 120))

    // ⑤b 轮询间隔：越界本地拦下；合法值写进 external.pollSeconds（2.26.1 新增的输入框）
    const pollInput = nums[1]
    ok(!!pollInput, '有轮询间隔输入框')
    // 上一轮的错误提示要先被消化：这里只数 setSettings 次数，不看提示文案
    const before2 = mem2.st.calls.filter((c) => c[0] === 'setSettings').length
    pollInput.props.onChange({ target: { value: '5' } })
    t2 = await rt2.settle(C2, {})
    const pollRow = rowOf(t2, '轮询间隔')
    ok(!!pollRow, '找得到「轮询间隔」那一行')
    const pollSave = all(pollRow, (n) => n.type === 'button')[0]
    const pollInput2 = all(pollRow, (n) => n.type === 'input')[0]
				if (pollInput2 && typeof pollInput2.props.onBlur === 'function') pollInput2.props.onBlur()
    t2 = await rt2.settle(C2, {})
    ok(mem2.st.calls.filter((c) => c[0] === 'setSettings').length === before2, '轮询 5 秒在本地被拦下')
    ok(textOf(t2).indexOf('15') >= 0, '给出「轮询间隔要填 15–600」的说明', textOf(t2).slice(0, 120))
    pollInput.props.onChange({ target: { value: '120' } })
    t2 = await rt2.settle(C2, {})
    const pollSave2 = all(rowOf(t2, '轮询间隔'), (n) => n.type === 'button')[0]
    const pollInput3 = all(rowOf(t2, '轮询间隔'), (n) => n.type === 'input')[0]
				if (pollInput3 && typeof pollInput3.props.onBlur === 'function') pollInput3.props.onBlur()
    t2 = await rt2.settle(C2, {})
    const pollCall = mem2.st.calls.filter((c) => c[0] === 'setSettings').pop()
    ok(!!pollCall && pollCall[1].external && pollCall[1].external.pollSeconds === 120, '合法间隔写进 external.pollSeconds', JSON.stringify(pollCall && pollCall[1]))

    // ⑤c 按名字搜索并加入（2.29.0）：输入框在；空查询不铺开列表
		const findInput = all(t2, (n) => n.type === 'input' && String((n.props && n.props.type) || '') === 'search')[0]
		ok(!!findInput, '有「按名字搜索并加入」的输入框')

  // 2.31.0：接入片段 —— MCP 推不进对方上下文，能做的「被动」只有 instructions 与贴规则文件。
  const guideBtn = all(tree, (n) => n.type === 'button' && textOf(n).indexOf('复制接入片段') >= 0)[0]
  ok(!!guideBtn, '有「复制接入片段」按钮（贴进别的 agent 的规则文件）')
		ok(findInput && String(findInput.props.value || '') === '', '空查询时不铺开列表')

		// ⑥ 整屏只读：勾选与开关不该碰任何记忆文件
    ok(wrote(mem).length === 0 && wrote(mem2).length === 0, '整个过程没有任何写 / 删 / 归档调用', JSON.stringify(wrote(mem).concat(wrote(mem2)).slice(0, 3)))
  }

  // ── 30. 2.26.0 外部来件（写侧）─────────────────────────────────────────────
  group('30. 2.26.0 外部来件：空态 / 三种提案 / 批准 / 复制建议 / 拒绝')
  {
    const tabTo = async (r, Comp, tree0, label) => {
      click(all(tree0, (n) => n.type === 'button' && textOf(n) === label)[0])
      return r.settle(Comp, {})
    }
    const intakeCard = (tree) => all(tree, byClass('smem-intake'))[0]

    // ① 空态：卡在、说「没有待处理的来件」
    const mem = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
    const rt = makeReact()
    const C = (await loadClient(rt, { memory: mem })).comp
    let tree = await rt.settle(C, {})
    tree = await tabTo(rt, C, tree, '外部访问')
    const card = intakeCard(tree)
    ok(!!card, '「外部访问」页里有「外部来件」卡')
    ok(textOf(card).indexOf('没有待处理的来件') >= 0, '空态说「现在没有待处理的来件」')

    // ② 两条来件：一条可批准（new）、一条需人工（patch）
    const mem2 = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
    mem2.st.submissions = {
      pending: 2, scanError: '', reports: [],
      items: [
        {
          id: 'id-new', source: 'claude-code', kind: 'new', name: 'project_new', description: '新条目', type: 'project',
          submittedAt: '2026-12-01T10:00:00.000Z', action: 'create', targetFile: 'project_new.md',
          reason: '新条目；批准后会排他创建', excerpt: '来自别的 agent 的经验', suggestion: '',
        },
        {
          id: 'id-patch', source: 'cursor', kind: 'patch', name: 'project_beta', description: '', type: '',
          submittedAt: '2026-12-01T11:00:00.000Z', action: 'manual', targetFile: 'project_beta.md',
          reason: '目标是已有记忆；建议需人工并入', excerpt: '要改的地方…', suggestion: '这一句应该改成那样',
        },
      ],
    }
    const rt2 = makeReact()
    const C2 = (await loadClient(rt2, { memory: mem2 })).comp
    let t2 = await rt2.settle(C2, {})
    t2 = await tabTo(rt2, C2, t2, '外部访问')
    const card2 = intakeCard(t2)
    ok(all(t2, byClass('smem-intake-row')).length === 2, '两条来件都列出来')
    ok(textOf(card2).indexOf('可批准') >= 0 && textOf(card2).indexOf('需人工') >= 0, '两条各带提案徽标')
    ok(textOf(card2).indexOf('project_new.md') >= 0, '显示目标文件名')

    // ③ 批准：只调 intakeApprove，参数是 id
    click(btn(t2, '批准并写入')[0])
    t2 = await rt2.settle(C2, {})
    const approve = mem2.st.calls.filter((c) => c[0] === 'intakeApprove').pop()
    ok(!!approve && approve[1] === 'id-new', '批准调的是 intakeApprove(id)', JSON.stringify(approve))
    ok(textOf(t2).indexOf('已写入 project_new.md') >= 0, '批准后给出回执')

    // ④ 复制建议：复制的是 patch 的「建议改成」那一段，不是整份
    fakeClip.calls.length = 0
    click(btn(t2, '复制建议')[0])
    t2 = await rt2.settle(C2, {})
    ok(fakeClip.calls.length === 1, '复制建议只写一次剪贴板')
    ok(String(fakeClip.calls[0]) === '这一句应该改成那样', '剪贴板里只有建议那一段', String(fakeClip.calls[0]).slice(0, 60))

    // ⑤ 拒绝：调 intakeReject，带 id
    click(btn(t2, '拒绝')[0])
    t2 = await rt2.settle(C2, {})
    const reject = mem2.st.calls.filter((c) => c[0] === 'intakeReject').pop()
    ok(!!reject && reject[1], '拒绝调的是 intakeReject(id)', JSON.stringify(reject))

    // ⑥ 主库读不出来时：批准按钮禁用（不让人在「不知道有没有同名」时点下去）
    const mem3 = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
    mem3.st.submissions = {
      pending: 1, scanError: '主库目录读不出来，本轮不判冲突', reports: [],
      items: [{
        id: 'id-x', source: 'cline', kind: 'new', name: 'project_x', description: '', type: 'project',
        submittedAt: '', action: 'create', targetFile: 'project_x.md', reason: '新条目', excerpt: '', suggestion: '',
      }],
    }
    const rt3 = makeReact()
    const C3 = (await loadClient(rt3, { memory: mem3 })).comp
    let t3 = await rt3.settle(C3, {})
    t3 = await tabTo(rt3, C3, t3, '外部访问')
    ok(textOf(t3).indexOf('主库目录读不出来') >= 0, '把主库读不出来的问题摊在卡里')
    const okBtn = btn(t3, '批准并写入')[0]
    ok(!!okBtn && okBtn.props.disabled === true, '这种情况批准按钮是禁用的')
  }

  // ── 31. 3.0.0 跨设备差异（「外部访问」页的第二张卡）────────────────────────
  //
  // 这一组盯的是三件事，都不是「有没有渲染」而是**判据**：
  //   U1：`origin === 'sync'` 的进来，`autodream` 的不进来；
  //   U2：没有 `origin` 的老记录也不进来（按 `'manual'` 处理，绝不猜成 sync）；
  //   U3/U4 的界面侧：逐行对比真的调 `read`、真的画出行号与 −/+；超 2000 行只说行数。
  // 三个动作的语义（`local` / `remote` / `manual`）在宿主 resolve.js 里，这里只证
  // 「点得动、参数对、列表刷新、失败不吞」。
  group('31. 3.0.0 跨设备差异：只列 sync / 逐行对比 / 三个裁决动作（留本地 · 留远端要二次确认）')
  {
    const tabTo = async (r, Comp, tree0, label) => {
      click(all(tree0, (n) => n.type === 'button' && textOf(n) === label)[0])
      return r.settle(Comp, {})
    }
    const syncCard = (tree) => all(tree, byClass('smem-sync'))[0]
    const syncItems = (tree) => all(tree, byClass('smem-sync-item'))
    const syncItemOf = (tree, needle) => syncItems(tree).find((c) => textOf(c).indexOf(needle) >= 0)
    const mk = async (cfg) => {
      const rt = makeReact()
      const mem = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
      const cf = makeConflictRemote(Object.assign({ items: CONFLICT_ITEMS, records: CONFLICT_BODIES }, cfg || {}))
      const { comp: C } = await loadClient(rt, { memory: mem, conflict: cf })
      let tree = await rt.settle(C, {})
      tree = await tabTo(rt, C, tree, '外部访问')
      return { rt, C, tree, mem, cf }
    }

    // 31a 卡在、只列 sync；autodream 与老记录都不许出现（U1 / U2）
    {
      const { tree, cf } = await mk()
      const card = syncCard(tree)
      ok(!!card, '「外部访问」页出现「跨设备差异」卡')
      ok(!!card && textOf(card).indexOf('跨设备差异') >= 0, '标题是「跨设备差异」')
      ok(!!card && textOf(card).indexOf('1 条待裁决') >= 0,
        `右侧显示「N 条待裁决」（实际「${card ? textOf(card).slice(0, 40) : ''}」）`)
      ok(cf.st.calls.filter((c) => c[0] === 'list').length >= 1, '挂载时拉一次冲突队列（条数要有数据才立得住）')
      ok(syncItems(tree).length === 1, `只列 1 条（实际 ${syncItems(tree).length}）`)
      const one = syncItems(tree)[0]
      ok(!!one && textOf(one).indexOf('workstation') >= 0, '折叠态显示 host')
      ok(!!one && textOf(one).indexOf('project_beta.md') >= 0, '折叠态显示文件名')
      ok(!!one && textOf(one).indexOf('乙说项目还在跑') >= 0,
        'note 原样显示（真正的类别词在 note 里，不按 kind 猜）')
      // U1 反向对照：origin='autodream' 那一条（user_alpha.md）一条字都不许出现
      ok(!syncItemOf(tree, 'user_alpha.md'), 'U1：origin=autodream 的记录不进来')
      ok(treeText(syncCard(tree)).indexOf('user_alpha.md') < 0, 'U1：卡里连文件名都没有（不是藏着，是根本没渲染）')
      // U2：没有 origin 的老记录（feedback_old.md）同样不许出现
      ok(!syncItemOf(tree, 'feedback_old.md'), 'U2：没有 origin 的老记录不进来（不猜成 sync）')
      // 顺序：它在「外部来件」之后（同一页，写侧 → 同步）
      const order = []
      walk(tree, (n) => {
        if (!n.props || typeof n.props.className !== 'string') return
        if (byClass('smem-intake')(n)) order.push('intake')
        if (byClass('smem-sync')(n)) order.push('sync')
      })
      ok(order.join(',') === 'intake,sync', `排在「外部来件」卡之后（实际 ${order.join(',')}）`)
    }

    // 31b U2 的正面证据：老记录即便还开着，也进不来；这时给的是空态一句话
    {
      const OLD = [{
        id: '20261201-old00001', at: '2026-12-01 08:00', kind: 'external_change', status: 'open',
        file: 'project_old.md', otherFile: '', note: '跨设备同步：两侧都改过',
        decision: '', decidedAt: '', appliedVersion: '', invalidatedFile: '', truncated: false,
      }]
      const { tree } = await mk({ items: OLD })
      ok(!!syncCard(tree), '冲突面还在 → 卡仍渲染（空态不是「不渲染」）')
      ok(syncItems(tree).length === 0, 'U2：老记录（无 origin）就算 status=open，也一条都不进来')
      ok(treeText(syncCard(tree)).indexOf('没有待裁决的跨设备差异') >= 0, '空态一句话「没有待裁决的跨设备差异」')
      ok(treeText(syncCard(tree)).indexOf('无待裁决') >= 0, '条数栏写「无待裁决」，不写「0 条」')
    }

    // 31c 宿主没有 conflict 面：整张卡不渲染（不画一个永远空的壳）
    {
      const rt = makeReact()
      const mem = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
      const { comp: C } = await loadClient(rt, { memory: mem })
      let tree = await rt.settle(C, {})
      tree = await tabTo(rt, C, tree, '外部访问')
      ok(!!all(tree, byClass('smem-external'))[0], '（前提）外部访问卡在')
      ok(!syncCard(tree), '没有 conflict 面 → 这张卡整块不渲染')
    }

    // 31d 逐行对比：调 read({id})、单栏 diff 流、行号与 −/+ 都在
    {
      const { rt, C, tree: t0, cf } = await mk()
      let tree = t0
      click(btn(syncItemOf(tree, 'project_beta.md'), '逐行对比')[0])
      tree = await rt.settle(C, {})
      const readCall = cf.st.calls.find((c) => c[0] === 'read')
      ok(!!readCall && readCall[1] && readCall[1].id === '20261027-aaaa1111',
        `展开时调 conflict.read({id})（${JSON.stringify(readCall && readCall[1])}）`)
      ok(all(tree, byClass('smem-sync-diffbody')).length === 1, 'diff 正文块出现一次（单栏，不是两块）')
      // 夹具里两份正文各只有一行（甲×2500 / 乙×2500）→ 正好一删一增
      ok(all(tree, byClass('smem-diff-del')).length === 1 && all(tree, byClass('smem-diff-ins')).length === 1,
        '一删一增（− 在 + 之前）')
      const rows = all(tree, byClass('smem-diff-row'))
      ok(rows.length === 2 && textOf(rows[0]).indexOf('-') >= 0 && textOf(rows[1]).indexOf('+') >= 0,
        `两行：删的那行带 −、增的那行带 +（实际 ${rows.map(textOf).length} 行）`)
      ok(textOf(all(tree, byClass('smem-diff-n'))[0] || {}).trim() === '1', '行号从 1 起算（不是 0）')
      ok(treeText(tree).indexOf('两份各') < 0, '这一条没有走「太大」分支')
      // 收起再展开：不该重复打 RPC
      const readsBefore = cf.st.calls.filter((c) => c[0] === 'read').length
      click(btn(syncItemOf(tree, 'project_beta.md'), '收起对比')[0])
      tree = await rt.settle(C, {})
      ok(all(tree, byClass('smem-sync-diffbody')).length === 0, '再点一次收起对比')
      click(btn(syncItemOf(tree, 'project_beta.md'), '逐行对比')[0])
      tree = await rt.settle(C, {})
      ok(cf.st.calls.filter((c) => c[0] === 'read').length === readsBefore, '已取过的正文不再打一次 RPC')
    }

    // 31e 「留远端」：先模态、后调用，且文案写清盖掉的是本地那份
    {
      const { rt, C, tree: t0, cf } = await mk()
      let tree = t0
      click(btn(syncItemOf(tree, 'project_beta.md'), '留远端')[0])
      tree = await rt.settle(C, {})
      ok(!!modalOf(tree), '留远端先弹模态（二次确认）')
      ok(!cf.st.calls.some((c) => c[0] === 'applyResolution'), '按第一下不写任何文件（还没调 applyResolution）')
      ok(modalTitleOf(tree).indexOf('用远端这一版覆盖本地？') >= 0,
        `模态标题说清盖哪一份（实际「${modalTitleOf(tree)}」）`)
      ok(textOf(modalOf(tree)).indexOf('本地那份会被覆盖') >= 0, '模态正文写明「本地那份会被覆盖」')
      ok(textOf(modalOf(tree)).indexOf('标成已裁决') >= 0, '模态正文写明记录会标成已裁决')
      const listBefore = cf.st.calls.filter((c) => c[0] === 'list').length
      click(btn(modalOf(tree), '覆盖并裁决')[0])
      tree = await rt.settle(C, {})
      const call = cf.st.calls.find((c) => c[0] === 'applyResolution')
      ok(!!call && call[1] && call[1].id === '20261027-aaaa1111' && call[1].choice === 'remote',
        `调 applyResolution({id, choice:'remote'})（${JSON.stringify(call && call[1])}）`)
      ok(cf.st.calls.filter((c) => c[0] === 'list').length === listBefore + 1, '动作完成后刷新列表（list 再拉一次）')
      ok(!modalOf(tree), '确认后模态关掉')
      ok(treeText(tree).indexOf('已把远端这一版写回本地') >= 0, '给回执，并说明记录已裁决')
      ok(syncItems(tree).length === 0, '那条记录已 resolved → 从卡里消失')
    }

    // 31f 「留本地」的模态文案是另一个方向：远端那份会被覆盖
    {
      const { rt, C, tree: t0, cf } = await mk()
      let tree = t0
      click(btn(syncItemOf(tree, 'project_beta.md'), '留本地')[0])
      tree = await rt.settle(C, {})
      ok(modalTitleOf(tree).indexOf('用本地这一版覆盖远端？') >= 0,
        `留本地问的是「覆盖远端」（实际「${modalTitleOf(tree)}」）`)
      ok(textOf(modalOf(tree)).indexOf('远端那份会被覆盖') >= 0, '正文写明「远端那份会被覆盖」')
      ok(!cf.st.calls.some((c) => c[0] === 'applyResolution'), '确认前不调 applyResolution')
      click(btn(modalOf(tree), '覆盖并裁决')[0])
      tree = await rt.settle(C, {})
      const call = cf.st.calls.find((c) => c[0] === 'applyResolution')
      ok(!!call && call[1].choice === 'local', "确认后 choice 是 'local'")
      ok(treeText(tree).indexOf('已把本地这一版推到远端') >= 0, '回执说的是「推到远端」')
    }

    // 31g 「手工合并」：不弹模态（它不写文件），只把记录标成已裁决
    {
      const { rt, C, tree: t0, cf } = await mk()
      let tree = t0
      click(btn(syncItemOf(tree, 'project_beta.md'), '手工合并')[0])
      tree = await rt.settle(C, {})
      ok(!modalOf(tree), '手工合并不弹确认模态（它一个字节都不写）')
      const call = cf.st.calls.find((c) => c[0] === 'applyResolution')
      ok(!!call && call[1].choice === 'manual', "直接调 applyResolution({choice:'manual'})")
      ok(treeText(tree).indexOf('已标记，去改文件；改完跑一次检查') >= 0,
        '成功后给一句「已标记，去改文件；改完跑一次检查」')
    }

    // 31h 失败：code + error 落在那条卡片里，记录保持 open
    {
      const { rt, C, tree: t0 } = await mk({ fail: { applyResolution: 'stale_remote' } })
      let tree = t0
      click(btn(syncItemOf(tree, 'project_beta.md'), '手工合并')[0])
      tree = await rt.settle(C, {})
      const one = syncItemOf(tree, 'project_beta.md')
      ok(!!one, '失败后那条记录仍在卡里（记录保持 open，没被当成已裁决）')
      ok(!!one && textOf(one).indexOf('stale_remote') >= 0,
        `那条卡片里显示失败码（实际「${one ? textOf(one).slice(-80) : ''}」）`)
      ok(!!one && textOf(one).indexOf('裁决没有完成') >= 0, '卡片里还有一句可读的说明')
      ok(!!one && textOf(one).indexOf('fake host') >= 0, '宿主给的细节也带出来了（不吞）')
    }

    // 31i U4 的界面侧：太大不做逐行对比，且**不显示 sha**（记录里没有这个字段）
    {
      const big = Array.from({ length: 2001 }, (_, i) => 'L' + i).join('\n')
      const small = Array.from({ length: 10 }, (_, i) => 'L' + i).join('\n')
      const { rt, C, tree: t0 } = await mk({
        records: { '20261027-aaaa1111': { incoming: big, onDisk: small } },
      })
      let tree = t0
      click(btn(syncItemOf(tree, 'project_beta.md'), '逐行对比')[0])
      tree = await rt.settle(C, {})
      const txt = treeText(tree)
      ok(txt.indexOf('两份各 10 / 2001 行') >= 0, '说清两份各多少行（本地 10 / 远端 2001）')
      ok(txt.indexOf('太大不做逐行对比') >= 0, '明说「太大不做逐行对比」')
      ok(txt.indexOf('read_memory') >= 0, '给出路：用 read_memory 分别看')
      ok(txt.indexOf('sha') < 0, '不显示 sha（记录里没有这个字段，不编一个出来）')
      ok(all(tree, byClass('smem-sync-diffbody')).length === 0, '这种情况整块不渲染 diff 正文')
    }

    // 31j 旧宿主：有 list 没 applyResolution → 三个动作禁用，并在 title 里写明缺哪个接口
    {
      const rt = makeReact()
      const mem = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
      const cf = makeConflictRemote({ items: CONFLICT_ITEMS, records: CONFLICT_BODIES })
      delete cf.applyResolution
      const { comp: C } = await loadClient(rt, { memory: mem, conflict: cf })
      let tree = await rt.settle(C, {})
      tree = await tabTo(rt, C, tree, '外部访问')
      const one = syncItemOf(tree, 'project_beta.md')
      ok(!!one, '（前提）卡照常列出记录（列得出来就该看得见）')
      for (const label of ['留本地', '留远端', '手工合并']) {
        const b = btn(one, label)[0]
        ok(!!b && b.props.disabled === true, `缺 applyResolution：${label} 是禁用的（不是点了没反应）`)
        ok(!!b && String(b.props.title || '').indexOf('applyResolution') >= 0,
          `${label} 的 title 写明缺哪个接口（${b && b.props.title}）`)
      }
      ok(!btn(one, '逐行对比')[0].props.disabled, '对比不受影响（能力逐动作检测，不搞连坐）')
    }

    // 31k 没有 read：点对比把「读不到」摊在那条卡片里，不静默
    {
      const rt = makeReact()
      const mem = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
      const cf = makeConflictRemote({ items: CONFLICT_ITEMS, records: CONFLICT_BODIES })
      delete cf.read
      const { comp: C } = await loadClient(rt, { memory: mem, conflict: cf })
      let tree = await rt.settle(C, {})
      tree = await tabTo(rt, C, tree, '外部访问')
      click(btn(syncItemOf(tree, 'project_beta.md'), '逐行对比')[0])
      tree = await rt.settle(C, {})
      const one = syncItemOf(tree, 'project_beta.md')
      ok(!!one && textOf(one).indexOf('读不到这条记录') >= 0, '缺 read：卡片里明说「读不到这条记录」')
      ok(!!one && textOf(one).indexOf('conflict.read') >= 0, '并点名缺的是哪个接口')
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  // 32. 3.1.0 跨设备同步卡 —— 这一版唯一新增的一屏内容。
  //
  // 它守的是**四件事**，每件都在下面有一组：
  //   ① 进页面不发请求（设备候选要起 `tailscale`）；
  //   ② 失焦即存、且**一次只带一个键**（宿主按整段合并，多带一个键就是替用户改值）；
  //   ③ 拉取 / 推送先预演、再模态、最后才 apply（唯一会覆写真实文件的路）；
  //   ④ `need_confirm` 不是错误 —— 它是一句话 + 一颗「确认并推送」。
  // ══════════════════════════════════════════════════════════════════════════
  group('32. 3.1.0 跨设备同步：配置 / 设备候选（含降级）/ 检查 / 预演→模态 / 首次推送的门')
  {
    const tabTo = async (r, Comp, tree0, label) => {
      click(all(tree0, (n) => n.type === 'button' && textOf(n) === label)[0])
      return r.settle(Comp, {})
    }
    const panel = (tree) => all(tree, byClass('smem-syncp'))[0]
    const inputWith = (tree, needle) => all(panel(tree) || {},
      (n) => n.type === 'input' && String(n.props.placeholder || '').indexOf(needle) >= 0)[0]
    const hostInput = (tree) => inputWith(tree, 'SSH')
    const pathInput = (tree) => inputWith(tree, '~/sage-mem/memory')
    const runCalls = (sy) => sy.st.calls.filter((c) => c[0] === 'run')
    const mk = async (cfg) => {
      const c = cfg || {}
      const rt = makeReact()
      const mem = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
      if (c.host) {
        mem.st.settings = DEFAULT_SETTINGS()
        mem.st.settings.sync = { host: c.host, remotePath: c.path || '' }
      }
      // 宿主拒收（`applySettingsPatch` 的 `{ok:false, error}` 形态）。**仍然记账** ——
      // 断言「确实发过请求」靠的就是 st.calls，覆盖实现时漏push会让相反的事看起来成立。
      if (c.saveFail) {
        mem.setSettings = (patch) => {
          mem.st.calls.push(['setSettings', patch])
          return Promise.resolve({ ok: false, code: 'invalid_sync', error: 'sage-mem: host 里不能有控制字符' })
        }
      }
      const cf = makeConflictRemote({ items: CONFLICT_ITEMS, records: CONFLICT_BODIES })
      const sy = makeSyncRemote(c)
      const { comp: C } = await loadClient(rt, { memory: mem, conflict: cf, sync: sy })
      let tree = await rt.settle(C, {})
      tree = await tabTo(rt, C, tree, '外部访问')
      return { rt, C, tree, mem, sy, cf }
    }

    // 32a 卡在、标题在、三个按钮在、**排在差异卡之前**、进页面不发请求
    {
      const { tree, sy, mem } = await mk()
      const card = panel(tree)
      ok(!!card, '「外部访问」页出现「跨设备同步」卡')
      ok(!!card && textOf(card).indexOf('跨设备同步') >= 0, '标题是「跨设备同步」')
      for (const label of ['检查', '拉取', '推送']) {
        ok(!!btn(card, label)[0], `三个动作按钮里有「${label}」`)
      }
      ok(!!btn(card, '看看有哪些设备')[0], '主机那一行有「看看有哪些设备」')
      ok(!!hostInput(tree) && !!pathInput(tree), '两个输入框都在（主机 / 远端记忆目录）')
      ok(String(pathInput(tree).props.placeholder).indexOf('~/sage-mem/memory') >= 0,
        '远端目录的占位符给了一个例子')
      const order = []
      walk(tree, (n) => {
        if (!n.props || typeof n.props.className !== 'string') return
        if (byClass('smem-syncp')(n)) order.push('panel')
        if (byClass('smem-sync')(n)) order.push('diff')
      })
      ok(order.join(',') === 'panel,diff', `排在「跨设备差异」卡之前（实际 ${order.join(',')}）`)
      ok(sy.st.calls.filter((c) => c[0] === 'devices').length === 0,
        '进页面不调 sync.devices（它要起一个 tailscale 子进程）')
      ok(runCalls(sy).length === 0, '进页面不调 sync.run（一个字节都不动）')
      ok(mem.st.calls.filter((c) => c[0] === 'getSettings').length >= 1,
        '挂载时读一次设置（主机 / 远端目录的现值）')
      ok(textOf(card).indexOf('还没跑过') >= 0, '状态栏写「还没跑过」（不编一个数字）')
    }

    // 32b 设备候选：点按钮才调、两条排成一列、点一个填进 input（并落盘）
    {
      const { rt, C, tree: t0, sy, mem } = await mk()
      let tree = t0
      click(btn(panel(tree), '看看有哪些设备')[0])
      tree = await rt.settle(C, {})
      ok(sy.st.calls.filter((c) => c[0] === 'devices').length === 1, '点按钮才调一次 sync.devices()')
      const chips = all(tree, byClass('smem-syncp-dev'))
      ok(chips.length === 2, `两条候选排成一列（实际 ${chips.length}）`)
      ok(!!chips[0] && textOf(chips[0]).indexOf('my-server') >= 0 && textOf(chips[0]).indexOf('linux') >= 0,
        'chip 上有 host 与 os')
      ok(!!chips[0] && textOf(chips[0]).indexOf('在线') >= 0, '在线那台写成「在线」')
      ok(!!chips[1] && textOf(chips[1]).indexOf('离线') >= 0, '离线那台写成「离线」（在线 / 离线是一对，不是错误）')
      ok(all(tree, byClass('smem-syncp-dot')).map((n) => n.props['data-on']).join(',') === '1,0',
        '在线点按真实 online 标 data-on（1,0）')
      const before = mem.st.calls.filter((c) => c[0] === 'setSettings').length
      click(chips[0])
      tree = await rt.settle(C, {})
      ok(hostInput(tree).props.value === 'my-server',
        `点一个候选就填进输入框（实际「${hostInput(tree).props.value}」）`)
      const sets = mem.st.calls.filter((c) => c[0] === 'setSettings')
      ok(sets.length === before + 1, '点候选也存一次（不然「检查」会拿旧别名去跑）')
      const patch = sets[sets.length - 1][1]
      ok(!!patch && JSON.stringify(patch) === '{"sync":{"host":"my-server"}}',
        `补丁里只有 sync.host（实际 ${JSON.stringify(patch)}）`)
    }

    // 32c 降级：没装 Tailscale → 不报错、显示 reason、input 照常手打
    {
      const { rt, C, tree: t0, sy, mem } = await mk({
        devices: { ok: true, available: false, devices: [], reason: '没检测到 Tailscale，手打 SSH 别名即可' },
      })
      let tree = t0
      click(btn(panel(tree), '看看有哪些设备')[0])
      tree = await rt.settle(C, {})
      ok(all(tree, byClass('smem-syncp-dev')).length === 0, 'available:false 时一个候选 chip 都不画')
      ok(textOf(panel(tree)).indexOf('没检测到 Tailscale，手打 SSH 别名即可') >= 0,
        '把 reason 那句话原样显示出来（不是红框、不是报错）')
      ok(!all(panel(tree), byClass('smem-err')).length, '降级不是错误态（卡片里没有错误样式）')
      const input = hostInput(tree)
      ok(!!input && input.props.disabled !== true, 'input 照常可用（手打别名这条路不许被堵）')
      typeInto(input, 'mybox')
      tree = await rt.settle(C, {})
      hostInput(tree).props.onBlur()
      tree = await rt.settle(C, {})
      const sets = mem.st.calls.filter((c) => c[0] === 'setSettings')
      ok(sets.length === 1 && JSON.stringify(sets[0][1]) === '{"sync":{"host":"mybox"}}',
        `手打的别名照样能存（实际 ${JSON.stringify(sets[0] && sets[0][1])}）`)
      ok(sy.st.calls.filter((c) => c[0] === 'devices').length === 1, '降级路径上也没多打一次 devices')
    }

    // 32d 失焦即存，**一次只带一个键**
    {
      const { rt, C, tree: t0, mem } = await mk()
      let tree = t0
      ok(hostInput(tree).props.value === '', '初始主机为空（没配过）')
      typeInto(hostInput(tree), '  my-server  ')
      tree = await rt.settle(C, {})
      hostInput(tree).props.onBlur()
      tree = await rt.settle(C, {})
      let sets = mem.st.calls.filter((c) => c[0] === 'setSettings')
      ok(sets.length === 1, '主机失焦 → 存一次')
      ok(!!sets[0] && JSON.stringify(sets[0][1]) === '{"sync":{"host":"my-server"}}',
        `补丁里只有 sync.host（去空白），实际 ${JSON.stringify(sets[0] && sets[0][1])}`)
      hostInput(tree).props.onBlur()
      tree = await rt.settle(C, {})
      ok(mem.st.calls.filter((c) => c[0] === 'setSettings').length === 1,
        '值没变就不再发请求（点进点出不白刷一次提示）')
      typeInto(pathInput(tree), '~/sage-mem/memory')
      tree = await rt.settle(C, {})
      pathInput(tree).props.onBlur()
      tree = await rt.settle(C, {})
      sets = mem.st.calls.filter((c) => c[0] === 'setSettings')
      ok(sets.length === 2, '远端目录失焦 → 再存一次')
      ok(!!sets[1] && JSON.stringify(sets[1][1]) === '{"sync":{"remotePath":"~/sage-mem/memory"}}',
        `补丁里只有 sync.remotePath，实际 ${JSON.stringify(sets[1] && sets[1][1])}`)
      ok(textOf(panel(tree)).indexOf('已保存') >= 0, '给一句「已保存」')
    }

    // 32e 保存被拒：code + error 必须上屏（不许静默）
    {
      const { rt, C, tree: t0, mem } = await mk({ saveFail: true })
      let tree = t0
      typeInto(hostInput(tree), 'bad\x01host')
      tree = await rt.settle(C, {})
      hostInput(tree).props.onBlur()
      tree = await rt.settle(C, {})
      const text = textOf(panel(tree))
      ok(mem.st.calls.filter((c) => c[0] === 'setSettings').length === 1, '（前提）确实发了保存请求')
      ok(text.indexOf('invalid_sync') >= 0, '保存失败时把 code 显示出来')
      ok(text.indexOf('不能有控制字符') >= 0, '宿主给的 error 也显示出来')
      ok(!!all(panel(tree), byClass('smem-err')).length, '用错误样式画（不是一句灰字）')
    }

    // 32f 「检查」：只读动作，一次 sync.run({action:'check'})，report 进渲染树
    {
      const { rt, C, tree: t0, sy } = await mk()
      let tree = t0
      click(btn(panel(tree), '检查')[0])
      tree = await rt.settle(C, {})
      const calls = runCalls(sy)
      ok(calls.length === 1, '点「检查」只调一次 sync.run')
      ok(calls[0][1] && calls[0][1].action === 'check', `入参是 {action:'check'}（实际 ${JSON.stringify(calls[0] && calls[0][1])}）`)
      ok(calls[0][1].apply === undefined && calls[0][1].confirm === undefined,
        '检查不带 apply / confirm（它没有写盘的路）')
      const pre = all(tree, byClass('smem-syncp-report'))[0]
      ok(!!pre, 'report 渲染成一块正文')
      ok(!!pre && textOf(pre).indexOf('# 跨设备同步 · check（预演）') >= 0,
        'report 原文出现在渲染树里（markdown 原样，不吞）')
      ok(textOf(panel(tree)).indexOf('检查完了') >= 0, '给一句回执')
      ok(textOf(panel(tree)).indexOf('上次：检查') >= 0,
        '状态栏不再写「还没跑过」（报告在下面，两句话会互相打脸）')
    }

    // 32g 「推送」：第一次预演（apply:false）→ need_confirm 不是错误 → 「确认并推送」带 confirm+apply
    {
      const { rt, C, tree: t0, sy } = await mk({
        queue: [
          {
            ok: false, action: 'push', applied: false, code: 'need_confirm',
            report: '# 跨设备同步 · 推送报告 · 预演（dry-run）\n\n共 **2** 个文件可以处理。',
            gate: { allow: false, reason: 'first_push', needConfirm: true, deviceId: '8f3a2c1e', deviceLabel: 'my-server' },
          },
          { ok: true, action: 'push', applied: true, report: '# 跨设备同步 · 推送报告 · 已执行' },
        ],
      })
      let tree = t0
      click(btn(panel(tree), '推送')[0])
      tree = await rt.settle(C, {})
      let calls = runCalls(sy)
      ok(calls.length === 1 && calls[0][1].action === 'push' && calls[0][1].apply === false,
        `第一次推送是预演（apply:false）：${JSON.stringify(calls[0] && calls[0][1])}`)
      ok(calls[0][1].confirm === undefined, '预演不带 confirm')
      ok(!all(panel(tree), byClass('smem-err')).length, 'need_confirm 不画成错误（不做一条大红）')
      ok(textOf(panel(tree)).indexOf('首次向这台设备推送') >= 0, '改成一句「首次向这台设备推送」')
      ok(textOf(panel(tree)).indexOf('my-server') >= 0, '并说清是哪台设备（deviceLabel 上屏）')
      ok(!btn(panel(tree), '执行推送')[0], '走门这条路时不给「执行推送」（两条路不许并存）')
      ok(!!all(tree, byClass('smem-syncp-report'))[0], '预演报告照旧摊开')
      const yes = btn(panel(tree), '确认并推送')[0]
      ok(!!yes, '出现「确认并推送」按钮')
      click(yes)
      tree = await rt.settle(C, {})
      calls = runCalls(sy)
      ok(calls.length === 2, '点「确认并推送」→ 第二次调用')
      ok(calls[1][1] && calls[1][1].action === 'push' && calls[1][1].apply === true && calls[1][1].confirm === true,
        `第二次带 confirm:true, apply:true（实际 ${JSON.stringify(calls[1] && calls[1][1])}）`)
      ok(!all(tree, byClass('smem-syncp-gate')).length, '成功之后那道门收起来')
      ok(textOf(panel(tree)).indexOf('推送执行完了') >= 0, '给一句执行回执')
      ok(textOf(all(tree, byClass('smem-syncp-report'))[0] || {}).indexOf('已执行') >= 0,
        '报告换成执行后的那一份')
    }

    // 32h 门的第二种形状：只有 `ok:false, code:'need_confirm'`（没有 gate 字段）
    {
      const { rt, C, tree: t0, sy } = await mk({
        queue: [{ ok: false, action: 'push', applied: false, code: 'need_confirm', report: '' }],
      })
      let tree = t0
      click(btn(panel(tree), '推送')[0])
      tree = await rt.settle(C, {})
      ok(!!btn(panel(tree), '确认并推送')[0], 'ok:false + code=need_confirm（没有 gate 字段）也认')
      ok(textOf(panel(tree)).indexOf('一台还没登记过的设备') >= 0,
        '没有 deviceLabel 时给一句「一台还没登记过的设备」（不编一个 id）')
      ok(!all(panel(tree), byClass('smem-err')).length, '仍然不是错误态')
      ok(runCalls(sy).length === 1, '没有替人自动重试（门必须由人点开）')
    }

    // 32i 「拉取」：预演 → 执行拉取 → 模态 → apply:true
    {
      const { rt, C, tree: t0, sy } = await mk()
      let tree = t0
      click(btn(panel(tree), '拉取')[0])
      tree = await rt.settle(C, {})
      let calls = runCalls(sy)
      ok(calls.length === 1 && calls[0][1].action === 'pull' && calls[0][1].apply === false,
        '「拉取」第一次是预演')
      ok(!!btn(panel(tree), '执行拉取')[0], '预演之后按钮变成「执行拉取」')
      ok(textOf(panel(tree)).indexOf('预演完成') >= 0, '状态栏写「预演完成」')
      click(btn(panel(tree), '执行拉取')[0])
      tree = await rt.settle(C, {})
      ok(!!modalOf(tree), '执行前先弹二次确认模态')
      ok(!runCalls(sy).some((c) => c[1] && c[1].apply === true), '点「执行拉取」那一刻还没写盘')
      ok(modalTitleOf(tree).indexOf('用远端那一版覆盖本地？') >= 0,
        `模态问的是「覆盖本地」（实际「${modalTitleOf(tree)}」）`)
      ok(textOf(modalOf(tree)).indexOf('改不回来') >= 0, '正文说清盖掉之后改不回来')
      click(btn(modalOf(tree), '确认并执行')[0])
      tree = await rt.settle(C, {})
      calls = runCalls(sy)
      ok(calls.length === 2 && calls[1][1].apply === true && calls[1][1].action === 'pull',
        '确认之后第二次才是 apply:true')
      ok(calls[1][1].confirm === undefined, '拉取不需要 confirm（那道门只属于首次推送）')
      ok(!modalOf(tree), '确认后模态关掉')
      ok(textOf(panel(tree)).indexOf('拉取执行完了') >= 0, '给一句执行回执')
    }

    // 32j 「推送」的常规路径：门放行过 → 预演 → 模态 → apply:true（不带 confirm）
    {
      const { rt, C, tree: t0, sy } = await mk()
      let tree = t0
      click(btn(panel(tree), '推送')[0])
      tree = await rt.settle(C, {})
      click(btn(panel(tree), '执行推送')[0])
      tree = await rt.settle(C, {})
      ok(!!modalOf(tree), '推送的第二次点击也要过模态')
      ok(modalTitleOf(tree).indexOf('把本地这一版推到远端？') >= 0, '模态问的是「推到远端」')
      click(btn(modalOf(tree), '确认并执行')[0])
      tree = await rt.settle(C, {})
      const calls = runCalls(sy)
      ok(calls.length === 2 && calls[1][1].apply === true && calls[1][1].confirm === undefined,
        `门放行过的推送不带 confirm（那是门自己的判据），实际 ${JSON.stringify(calls[1] && calls[1][1])}`)
    }

    // 32k 失败回执：code + error 落在卡里；没有 report 就不画空 <pre>
    {
      const { rt, C, tree: t0 } = await mk({
        queue: [{
          ok: false, action: 'check', applied: false, report: '',
          code: 'no_host', error: '还没配置远端主机 —— 填一个 SSH 别名，或调用时直接传 host 参数。',
        }],
      })
      let tree = t0
      click(btn(panel(tree), '检查')[0])
      tree = await rt.settle(C, {})
      const text = textOf(panel(tree))
      ok(text.indexOf('no_host') >= 0, '失败回执的 code 出现在卡里（不被吞）')
      ok(text.indexOf('还没配置远端主机') >= 0, '宿主给的 error 也带出来了')
      ok(!!all(panel(tree), byClass('smem-err')).length, '失败用错误样式画（不是灰字）')
      ok(!all(tree, byClass('smem-syncp-report')).length, '没有 report 时不画一个空的 <pre>')
    }

    // 32l 进行中：三个按钮禁用 + 一句进度文案（check 要跑几条 ssh）
    {
      const { rt, C, tree: t0 } = await mk({ pending: true })
      let tree = t0
      click(btn(panel(tree), '检查')[0])
      tree = await rt.settle(C, {})
      ok(textOf(panel(tree)).indexOf('检查中') >= 0, '进行中给一句进度文案')
      for (const label of ['检查', '拉取', '推送']) {
        ok(btn(panel(tree), label)[0].props.disabled === true, `进行中「${label}」禁用`)
      }
      ok(btn(panel(tree), '看看有哪些设备')[0].props.disabled === true,
        '进行中设备候选按钮也禁用（单飞，不叠两条 ssh）')
    }

    // 32m 旧宿主没有 sync 面：卡还画、动作全禁用并在 title 里点名缺哪个接口
    {
      const rt = makeReact()
      const mem = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
      const cf = makeConflictRemote({ items: CONFLICT_ITEMS, records: CONFLICT_BODIES })
      const { comp: C } = await loadClient(rt, { memory: mem, conflict: cf })
      let tree = await rt.settle(C, {})
      tree = await tabTo(rt, C, tree, '外部访问')
      const card = panel(tree)
      ok(!!card, '没有 sync 面时卡还画（配置那半边跟同步面无关）')
      ok(!!card && !!hostInput(tree), '输入框照旧可用（配置可以先前置）')
      for (const label of ['检查', '拉取', '推送']) {
        const b = btn(card, label)[0]
        ok(!!b && b.props.disabled === true, `缺 sync 面：${label} 禁用（不是点了没反应）`)
        ok(!!b && String(b.props.title || '').indexOf('跨设备同步接口') >= 0,
          `${label} 的 title 点名缺哪个接口`)
      }
      ok(!!btn(card, '看看有哪些设备')[0].props.disabled, '设备候选同样禁用')
    }
  }

  // ── 33. 活动与归档同名时，切换筛选不残留卡片（2026-12-06 key 修复的行为侧）────
  group('33. 3.1.2 活动与归档同名：筛选后卡片数量与来源必须准确')
  {
    /**
     * 背景：卡片 `key` 曾经直接用 `it.file`（basename），而**活动项与归档项会撞名**
     * —— 用户的库里实际就有这种数据（同一个文件名在 memory/ 与 memory/archive/ 各一份，
     * 活动那份 type=project、归档那份 type=reference）。同 key 之后 React 的 diff 错位，
     * 切换筛选时该移除的卡片残留在屏幕上，每切一次多一张。
     *
     * ⚠️ **这一组抓不到 key 冲突** —— 实测过，别指望它：
     *   把 `client/72-files-view.js` 的 key 改回裸 `it.file`、**重建产物**、再跑本组，
     *   7 条断言**仍然全绿**。原因是这套假 React 的 `settle()` 每次都完整重渲染，
     *   不模拟真实 React 的「key 冲突 → 复用错位 → 节点残留」。
     *   同理，渲染后的树里也拿不到列表层的 key：`smem-card` 是 Card 组件内部的 div，
     *   它自己的 key 是 Card 给的，不是 `filtered.map` 那一层。
     *
     * **key 唯一性由 `file-list-key-test` 守**（它在 `h()` 创建时拦截 props.key，
     * 直接对两张同名卡比较）。
     *
     * 那这一组守什么：**filtered 算出来的结果**。数量对不对、归档那份会不会被错误地
     * 带进活动视图、来回切之后会不会累积。将来 `statusItems` / `filtered` 的判据
     * 改坏（比如组间 AND 写成 OR），这一组会红。
     *
     * 第 1 组测过「类型 × 状态」的 AND 组合，但它的夹具里没有同名项，覆盖不到这条。
     */
    const SHARED_ACT = [
      { file: 'project_shared.md', type: 'project', description: '活动的同名项', size: 100, tags: ['项目'], revision: 'a'.repeat(64) },
      { file: 'feedback_z.md', type: 'feedback', description: '另一条活动', size: 100, tags: [], revision: 'b'.repeat(64) },
    ]
    const SHARED_ARC = [
      { file: 'project_shared.md', type: 'reference', description: '归档的同名项', size: 100, tags: [], archivedAt: '2026-11-15 10:00', archivedReason: '整理', revision: 'c'.repeat(64) },
    ]

    const rt = makeReact()
    const mem = makeMemoryRemote(SHARED_ACT, SHARED_ARC, {})
    const { comp: C } = await loadClient(rt, { memory: mem })
    const props = {}
    let tree = await rt.settle(C, props)

    const chipIn = (t, text) => all(all(t, byClass('smem-filters'))[0], (n) => n.type === 'button' && String(n.props.className).indexOf('smem-chip') >= 0 && textOf(n) === text)[0]
    const cards = () => all(tree, byClass('smem-card'))
    const archCards = () => all(tree, byClass('smem-card--archived'))

    // 界面改版：默认是「活动中」——同名的那对里只该出现活动那份；切到「全部」才三张同屏
    ok(cards().length === 2 && archCards().length === 0, `默认「活动中」：2 张活动卡、无归档（实际 ${cards().length} / ${archCards().length}）`)
    click(chipIn(tree, '全部3'))
    tree = await rt.settle(C, props)
    ok(cards().length === 3, `全部状态：3 张卡（同名的两张都在；实际 ${cards().length}）`)
    ok(archCards().length === 1, '其中 1 张是归档卡')

    click(chipIn(tree, '活动中2'))
    tree = await rt.settle(C, props)
    ok(cards().length === 2 && archCards().length === 0,
      `切到活动中：2 张、无归档卡（实际 ${cards().length} / ${archCards().length}）`)

    click(chipIn(tree, '已归档1'))
    tree = await rt.settle(C, props)
    ok(cards().length === 1 && archCards().length === 1,
      `切到已归档：1 张归档卡（实际 ${cards().length} / ${archCards().length}）`)

    // 来回切三轮：key 不唯一时这里会越切越多（每切一次残留一张）
    for (let i = 0; i < 3; i++) {
      click(chipIn(tree, '全部3'))
      tree = await rt.settle(C, props)
      click(chipIn(tree, '活动中2'))
      tree = await rt.settle(C, props)
    }
    ok(cards().length === 2 && archCards().length === 0,
      `来回切三轮之后仍是 2 张（不累积；实际 ${cards().length}）`)

    click(chipIn(tree, '全部3'))
    tree = await rt.settle(C, props)
    ok(cards().length === 3 && archCards().length === 1,
      `回到全部：3 张 / 1 张归档（实际 ${cards().length} / ${archCards().length}）`)

    // 换个筛选维度（类型）确认同名那对的归档份不会被带回来
    click(chipIn(tree, '反馈1'))
    tree = await rt.settle(C, props)
    ok(cards().length === 1 && archCards().length === 0,
      `按类型筛「反馈」：只剩 1 张活动卡（实际 ${cards().length}）`)
  }

  // ── 34. 3.6.0 三张提醒卡迁入「自动整理」页、离开「实验性」页 ────────────
  group('34. 3.6.0 三条提醒卡在「自动整理」页、不在「实验性」页')
  {
    const mem = makeMemoryRemote(ACTIVE, ARCHIVED, RAW_ARCHIVED)
    mem.st.settings = Object.assign(DEFAULT_SETTINGS(), {
      experimental: { mmr: 0, todoBoard: 0, preCompact: 0, preCompactLead: 8, writeHygiene: 0, timelineNudge: 0 },
      pendingExperimental: { mmr: 0, todoBoard: 0, preCompact: 0, preCompactLead: 8, writeHygiene: 0, timelineNudge: 0 },
    })
    const rt = makeReact()
    const { comp: C } = await loadClient(rt, { memory: mem, autodream: makeAutodreamRemote() })
    let tree = await rt.settle(C, {})
    click(btn(tree, '自动整理')[0])
    tree = await rt.settle(C, {})
    const titles = all(tree, byClass('smem-modcard-title')).map(textOf)
    const iHygiene = titles.indexOf('写后体检')
    const iTimeline = titles.indexOf('时间线阶段提醒')
    const iPre = titles.indexOf('压缩前记忆提醒')
    ok(iHygiene >= 0, '自动整理屏出现「写后体检」卡（新标题）')
    ok(iTimeline >= 0, '自动整理屏出现「时间线阶段提醒」卡（新标题）')
    ok(iPre >= 0, '自动整理屏出现「压缩前记忆提醒」卡（新标题）')
    ok(iHygiene >= 0 && iTimeline > iHygiene && iPre > iTimeline,
      `三张卡按发生时机排列：写后体检 → 时间线阶段提醒 → 压缩前记忆提醒（实际 ${titles.join(' | ')}）`)
    ok(titles.indexOf('自动做梦') < iHygiene && titles.indexOf('自动归档') < iHygiene,
      '三张提醒卡排在自动做梦与自动归档之后')
    ok(!titles.some((t) => /（实验性）/.test(t)), '三张卡的新标题不带「实验性」')

    click(btn(tree, '实验性')[0])
    tree = await rt.settle(C, {})
    const labText = treeText(tree)
    ok(labText.indexOf('写后体检') < 0, '实验性屏不再有「写后体检」卡')
    ok(labText.indexOf('时间线阶段提醒') < 0, '实验性屏不再有「时间线阶段提醒」卡')
    ok(labText.indexOf('压缩前记忆提醒') < 0, '实验性屏不再有「压缩前记忆提醒」卡')
    ok(labText.indexOf('MMR 去重') >= 0, 'MMR 去重仍留在实验性屏')
    ok(labText.indexOf('待办清单看板') >= 0, '待办清单看板仍留在实验性屏')
    ok(labText.indexOf('初始记忆') >= 0, '初始记忆卡仍留在实验性屏')
    ok(labText.indexOf('实验性功能 —— 请按需开关') >= 0, '实验性页头声明保留（仍管 MMR / 待办 / 初始记忆）')
  }

  console.log(`\n结果：${pass} passed, ${fail} failed`)
  process.exit(fail ? 1 : 0)
}

main().catch((e) => {
  console.error('harness error:', (e && e.stack) || e)
  process.exit(2)
})
