/**
 * 客户端侧的「真执行」验证。
 *
 * 为什么必须做：client.js 是手写的 ModuleLoader bundle（非 ESM），`node --check` 只能证明
 * 它语法合法，证明不了「apply 跑得起来」和「它挂上去的 remote 描述符与宿主 manifest 对得上」。
 * 历史上踩过两次：`ctx.get("remote.<ns>")` 不会自动出现；一个坏的 typert manifest 拖垮整层。
 *
 * 做法：给它一个假的 window.__ModuleLoader__ 与假 react，把文件跑一遍，
 * 抓 factory → apply(fakeCtx) → 比较 $mount 收到的描述符与 typert.host.js 的 invocations。
 */
import { readdirSync, readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { checkClientSchema, runSelfChecks } from '../scripts/check-client-schema.mjs'

const LIB = new URL('../lib/', import.meta.url)
const CLIENT = fileURLToPath(new URL('client.js', LIB))
const HOST = new URL('typert.host.js', LIB).href

let pass = 0
let fail = 0
const ok = (cond, name, extra = '') => {
  if (cond) {
    pass++
    console.log(`  PASS ${name}`)
  } else {
    fail++
    console.log(`  FAIL ${name}${extra ? '\n       ' + extra : ''}`)
  }
}

// ── 1. 把 client.js 跑进一个受控环境 ──────────────────────────────────────────
const code = await readFile(CLIENT, 'utf8')
let loaded = null
const sandbox = {
  window: { __ModuleLoader__: { load: (def) => { loaded = def } } },
  document: undefined,
  console,
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
  Symbol,
  Object,
  Array,
  JSON,
  Math,
  Date,
  Map,
  Set,
  Promise,
  Error,
  String,
  Number,
  Boolean,
  RegExp,
  isNaN,
  parseInt,
  parseFloat,
}
sandbox.globalThis = sandbox
vm.createContext(sandbox)

console.log('== 1. ModuleLoader 入口 ==')
let execErr = null
try {
  vm.runInContext(code, sandbox, { filename: 'client.js' })
} catch (e) {
  execErr = e
}
ok(!execErr, 'client.js 能在 ModuleLoader 环境下执行到 load()', execErr ? execErr.message : '')
ok(loaded !== null, 'window.__ModuleLoader__.load 被调用')
ok(loaded && loaded.id === 'sage-mem', `模块 id 是 sage-mem（实际 ${loaded && loaded.id}）`)

// ── 2. 跑 factory：假 react ──────────────────────────────────────────────────
const fakeReact = {
  // 子节点同时进 `props.children`（React / 宿主 `h()` 的语义）：组件里只有这个入口能拿到
  // 调用方塞的内容，只挂 `element.children` 会让 `props.children` 永远是 undefined。
  createElement: (type, props, ...children) => {
    const p = props || {}
    if (children.length === 1) p.children = children[0]
    else if (children.length > 1) p.children = children
    return { type, props: p, children }
  },
  useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
  useEffect: () => {},
  useMemo: (fn) => fn(),
  useCallback: (fn) => fn,
  useRef: (v) => ({ current: v }),
  Fragment: 'Fragment',
}
const requireFn = (name) => {
  if (name === 'react') return fakeReact
  // 其它依赖给一个「什么都答得上来」的代理，别让 factory 因为某个边缘 require 直接炸
  return new Proxy({}, { get: () => () => ({}) })
}

console.log('== 2. factory 与 apply ==')
let mod = null
let factoryErr = null
try {
  mod = loaded.factory(requireFn)
} catch (e) {
  factoryErr = e
}
ok(!factoryErr, 'factory(require) 跑通', factoryErr ? (factoryErr.stack || '').split('\n').slice(0, 3).join(' | ') : '')
ok(mod && typeof mod.apply === 'function', '导出标准 Cordis 插件（apply）')
ok(mod && Array.isArray(mod.inject), `inject 是数组（${mod && JSON.stringify(mod.inject)}）`)

const mounts = []
const slots = []
/** 当前真正挂着的槽位条目（register 的返回值会把它摘掉）—— 用来验「注销后不残留」。 */
const live = []
let panelCleared = false
/**
 * 假 locale 服务：只做一件真宿主会做的事 —— 把插件 register(ns, {zh, en}) 的字典收下来。
 * bind(ns) 返回的 t 在调用时才读 registered，所以注册与 bind 的先后顺序不影响结果。
 */
let registered = null
const locale = {
  register: (ns, dicts) => { registered = { ns, ...dicts }; return () => {} },
  bind: (ns) => (key, params) => {
    const dicts = registered && registered.ns === ns ? registered : null
    const tpl = dicts && (dicts.zh[key] ?? dicts.en[key])
    const text = tpl === undefined ? key : String(tpl)
    return params
      ? text.replace(/\{(\w+)\}/g, (m, name) => (name in params ? String(params[name]) : m))
      : text
  },
}
const ctx = {
  remote: { $mount: (m) => mounts.push(m) },
  slots: {
    inject: (name, cb) => {
      slots.push(['inject', name])
      let disposeEntry = null
      if (typeof cb === 'function') disposeEntry = cb()
      return () => { if (typeof disposeEntry === 'function') disposeEntry() }
    },
    register: (spec, comp) => {
      const rec = { spec, comp }
      slots.push(['register', spec && spec.name, spec && (spec.id || spec.key)])
      live.push(rec)
      return () => {
        const i = live.indexOf(rec)
        if (i >= 0) live.splice(i, 1)
      }
    },
  },
  // 返回会话走 layout.selectPanel(null)：给一个能记账的假服务。
  effect: (fn) => { fn() },
  get: (name) => (name === 'layout'
    ? { selectPanel: (panel) => { if (panel === null) panelCleared = true } }
    : name === 'locale' ? locale : undefined),
}
let applyErr = null
try {
  await mod.apply(ctx)
} catch (e) {
  applyErr = e
}
ok(!applyErr, 'apply(ctx) 跑通', applyErr ? (applyErr.stack || '').split('\n').slice(0, 4).join(' | ') : '')

// ── 2a. i18n 字典：注册到 settings.memory，zh/en 键集一致、en 无中日韩字符、没有死键 ──────
ok(!!registered && registered.ns === 'settings.memory', '注册了 locale 命名空间 settings.memory')
ok(!!registered && !!registered.zh && !!registered.en, 'zh / en 两本字典都注册了')
const zhKeys = registered ? Object.keys(registered.zh).sort() : []
const enKeys = registered ? Object.keys(registered.en).sort() : []
ok(zhKeys.length === enKeys.length && zhKeys.every((k, i) => k === enKeys[i]),
  'zh / en 字典键集完全一致', `zh=${zhKeys.length} en=${enKeys.length}`)
ok(enKeys.every((k) => !/[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/.test(registered.en[k])),
  'en 字典没有中日韩字符（含全角标点）',
  enKeys.filter((k) => /[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/.test(registered.en[k])).join(', '))
// 「死键」不能拿构建产物判：字典本身就在 `lib/client.js` 里，键总能自证存在（上一代断言
// 就是这么写的，永远不会红）。判据改成回**字面量的出借方**找：55 之外每个分片里出现过的
// 键串（含三元里当值传的、`t(...)` 参数），或 `type.` / `tab.` 这类由 typeLabel()/tabLabel()
// 动态拼出来的前缀，才算「有人用」。
const CLIENT_DIR = fileURLToPath(new URL('../client/', import.meta.url))
// 按语言拆片后，字典正文在 -zh / -en 两份分片里，胶水仍在 55-i18n-memory.js；
// 三份都是「字典出借方」，从「谁在用键」的分片扫描里一并排除。
const DICT_PARTS = new Set(['55-i18n-memory.js', '55-i18n-memory-zh.js', '55-i18n-memory-en.js'])
const shardText = readdirSync(CLIENT_DIR)
  .filter((f) => f.endsWith('.js') && !DICT_PARTS.has(f))
  .map((f) => readFileSync(join(CLIENT_DIR, f), 'utf8'))
  .join('\n')
const sourceStrings = new Set([...shardText.matchAll(/"([A-Za-z0-9_.]+)"|'([A-Za-z0-9_.]+)'/g)].map((m) => m[1] ?? m[2]))
const DYN_PREFIX = ['type.', 'tab.']
const deadKeys = (keys) => keys.filter((k) => !sourceStrings.has(k) && !DYN_PREFIX.some((p) => k.startsWith(p)))
const unused = deadKeys(zhKeys)
ok(unused.length === 0, '没有死键（55 之外的分片里真的有人用每个键；type./tab. 走动态拼）', unused.join(', '))
ok(deadKeys(['dead.synthetic_key']).length === 1, '【反向对照】没人用的键会被判成死键')
const usedKeys = [...new Set([...shardText.matchAll(/\bt\(\s*"([^"]+)"/g)].map((m) => m[1]))]
const missingKeys = usedKeys.filter((k) => !registered || !Object.prototype.hasOwnProperty.call(registered.zh, k))
ok(missingKeys.length === 0, '没有 t() 用了但字典里没有的键', missingKeys.join(', '))
ok(mounts.length >= 1, `调了 remote.$mount（${mounts.length} 次）`)
ok(slots.some((s) => s[0] === 'register' && s[1] === 'settings.section' && s[2] === 'sage-mem'), '注册了设置页 section「sage-mem」')

// ── 2b. 1.8.0 侧栏入口：两个槽位 + 图标 + 主区页面 + 返回会话 ──────────────────
const panRec = live.find((r) => r.spec && r.spec.name === 'sidebar.panellist' && r.spec.id === 'sage-mem')
const mainRec = live.find((r) => r.spec && r.spec.name === 'main' && r.spec.key === 'sage-mem')
ok(!!panRec, '注册了侧栏 list 槽 sidebar.panellist（id=sage-mem）')
ok(!!mainRec, '注册了中央主区 keyed 槽 main（key=sage-mem，与侧栏 id 相同）')
ok(!!panRec && panRec.spec.order === 20 && typeof panRec.spec.label === 'function'
  && panRec.spec.label() === '记忆管理',
  '侧栏条目的 order / label 正确（label 是每次投影都重读的 thunk）',
  JSON.stringify(panRec && { ...panRec.spec, label: typeof panRec.spec.label }))
ok(mod.inject.includes('slots') && mod.inject.includes('remote'), `inject 声明了 slots / remote：${JSON.stringify(mod.inject)}`)
// layout 是**可选**依赖：返回会话优先用宿主注入的 props.backToConversation，layout 只是兜底。
// 一旦写进 inject，旧外壳缺该服务时整个 client 插件都不会 apply（连设置页一起丢）。
ok(!mod.inject.includes('layout'), `inject 不把可选服务 layout 写成硬依赖：${JSON.stringify(mod.inject)}`)

/** 假 react 元素树的遍历 / 取文本（组件不执行，只看它返回了什么）。 */
const walkFake = (el, fn) => {
  if (!el || typeof el !== 'object') return
  if (Array.isArray(el)) { el.forEach((x) => walkFake(x, fn)); return }
  fn(el)
  ;(el.children || []).forEach((x) => walkFake(x, fn))
}
const textOf = (el) => {
  if (typeof el === 'string') return el
  if (!el || typeof el !== 'object') return ''
  if (Array.isArray(el)) return el.map(textOf).join('')
  return (el.children || []).map(textOf).join('')
}

// 图标：内联 SVG、currentColor（不引外部图片/字体）、尺寸跟 props.size 走
const icon = panRec ? panRec.comp({ size: 16 }) : null
ok(!!icon && icon.type === 'svg' && icon.props.viewBox === '0 0 16 16', '侧栏图标是一个内联 svg（viewBox 16）')
const iconStroked = []
walkFake(icon, (n) => { if (n.props && typeof n.props.stroke === 'string') iconStroked.push(n.props.stroke) })
ok(iconStroked.length >= 3 && iconStroked.every((s) => s === 'currentColor'),
  '图标全部用 currentColor 描边（跟随宿主主题）', JSON.stringify(iconStroked))
ok(panRec && panRec.comp({ size: 24 }).props.width === 24, '图标尺寸跟随宿主传入的 props.size')
// 1.8.2：字形与仓库根 icon.png 同源 —— 两张错开的记忆卡片（后一张低透明只描边）。
const iconRects = []
walkFake(icon, (n) => { if (n.type === 'rect') iconRects.push(n) })
ok(iconRects.length === 2 && iconRects.some((r) => r.props && r.props.opacity !== undefined),
  '图标字形是「叠层记忆卡片」：两张圆角卡，后一张只描边 / 低透明', JSON.stringify(iconRects.map((r) => r.props)))

// 主区页面：用 inject 面拿到的 backToConversation，点「返回会话」真的调 layout.selectPanel(null)
const face = mainRec && typeof mainRec.spec.inject === 'function' ? mainRec.spec.inject() : null
ok(!!face && typeof face.backToConversation === 'function', 'main 槽的 inject 面提供 backToConversation')
const page = mainRec ? mainRec.comp({ backToConversation: face.backToConversation }) : null
let backBtn = null
walkFake(page, (n) => { if (!backBtn && n.type === 'button' && textOf(n) === '返回会话') backBtn = n })
// 界面改版：返回会话与标题同一行 —— 按钮作为 backButton 传给 Section（函数组件，假 react 不执行它，所以从 props 里取。
// 注意 h() 的 children 是嵌套数组，walkFake 会逐层展开）
if (!backBtn) walkFake(page, (n) => { if (!backBtn && n && typeof n.type === 'function' && n.props && n.props.backButton && textOf(n.props.backButton) === '返回会话') backBtn = n.props.backButton })
ok(!!page && page.props.className === 'smem-page', '主区页面是一个 smem-page 容器')
ok(!!backBtn, '页顶有「返回会话」按钮')
panelCleared = false
if (backBtn) backBtn.props.onClick()
ok(panelCleared === true, '点「返回会话」调了 layout.selectPanel(null)（主区还给会话）')

// ── 2c. 1.8.2 插件详情页的「侧栏入口」卡片（plugins.bundle.config）──────────
// 假 react 不执行组件，所以注册进来的 `(props) => h(Card, …)` 要自己再走一层。
const renderFake = (el) => (el && typeof el === 'object' && typeof el.type === 'function'
  ? renderFake(el.type(el.props || {}))
  : el)
const bundleCard = live.find((r) => r.spec && r.spec.name === 'plugins.bundle.config' && r.spec.key === 'sage-mem')
ok(!!bundleCard, '注册了插件页 bundle 配置槽 plugins.bundle.config（key=sage-mem，= 包名）')
ok(renderFake(bundleCard ? bundleCard.comp({ view: 'summary' }) : null) === null,
  '插件页的 summary 视图返回 null（不在摘要位重复渲染卡片）')
const pageCard = renderFake(bundleCard ? bundleCard.comp({ view: 'page' }) : null)
ok(!!pageCard && pageCard.props && pageCard.props.className === 'smem-plugin-card',
  '插件页的 page 视图渲染出 smem-plugin-card 卡片')
ok(textOf(pageCard).indexOf('界面入口') >= 0 && textOf(pageCard).indexOf('两个都显示') >= 0,
  '卡片是「界面入口」折叠行，收起时显示当前状态「两个都显示」')
let summaryEl = null
walkFake(pageCard, (n) => {
  if (!summaryEl && n.type === 'button' && n.props && n.props['aria-expanded'] !== undefined) summaryEl = n
})
ok(!!summaryEl && summaryEl.props['aria-expanded'] === 'false', '卡片默认收起（aria-expanded=false）')

// 旧宿主：该槽 0.1.7+ 才有，inject 直接抛错 —— apply 必须照常完成，设置页 / 侧栏入口一个都不能丢。
{
  const oldLive = []
  const oldCtx = {
    remote: { $mount() {} },
    slots: {
      inject(name, cb) {
        if (name === 'plugins.bundle.config') throw new Error('unknown slot: plugins.bundle.config')
        const disposeEntry = typeof cb === 'function' ? cb() : null
        return () => { if (typeof disposeEntry === 'function') disposeEntry() }
      },
      register(spec, comp) {
        const rec = { spec, comp }
        oldLive.push(rec)
        return () => {
          const i = oldLive.indexOf(rec)
          if (i >= 0) oldLive.splice(i, 1)
        }
      },
    },
    get: () => undefined,
  }
  const oldMod = loaded.factory(requireFn)
  let oldApplyErr = null
  try {
    await oldMod.apply(oldCtx)
  } catch (e) {
    oldApplyErr = e
  }
  ok(!oldApplyErr, '旧宿主没有 plugins.bundle.config 槽（inject 抛错）时 apply 不抛错',
    oldApplyErr ? (oldApplyErr.stack || '').split('\n').slice(0, 3).join(' | ') : '')
  ok(!!oldLive.find((r) => r.spec && r.spec.name === 'settings.section' && r.spec.id === 'sage-mem'),
    '旧宿主：设置页 section 照常注册（不被插件页卡片拖垮）')
  ok(!!oldLive.find((r) => r.spec && r.spec.name === 'sidebar.panellist' && r.spec.id === 'sage-mem'),
    '旧宿主：侧栏入口照常注册')
  ok(!oldLive.some((r) => r.spec && r.spec.name === 'plugins.bundle.config'),
    '旧宿主：没有 plugins.bundle.config 条目（静默跳过）')
}

// 2.7.0：旧宿主没有 sidebar.panellist —— 能力探测必须接住抛错，设置页入口照常，apply 不炸。
{
  const noSidebarLive = []
  const ctxNoSidebar = {
    remote: { $mount() {} },
    slots: {
      inject(name, cb) {
        if (name === 'sidebar.panellist') throw new Error('unknown slot: sidebar.panellist')
        const disposeEntry = typeof cb === 'function' ? cb() : null
        return () => { if (typeof disposeEntry === 'function') disposeEntry() }
      },
      register(spec, comp) {
        const rec = { spec, comp }
        noSidebarLive.push(rec)
        return () => {
          const i = noSidebarLive.indexOf(rec)
          if (i >= 0) noSidebarLive.splice(i, 1)
        }
      },
    },
    get: () => undefined,
  }
  const noSidebarMod = loaded.factory(requireFn)
  let noSidebarErr = null
  try {
    await noSidebarMod.apply(ctxNoSidebar)
  } catch (e) { noSidebarErr = e }
  ok(!noSidebarErr, '没有 sidebar.panellist 的宿主：apply 不抛错',
    noSidebarErr ? (noSidebarErr.stack || '').split('\n').slice(0, 3).join(' | ') : '')
  ok(!!noSidebarLive.find((r) => r.spec && r.spec.name === 'settings.section' && r.spec.id === 'sage-mem'),
    '没有 sidebar.panellist 的宿主：设置页 section 照常注册（不锁死入口）')
  ok(!noSidebarLive.some((r) => r.spec && r.spec.name === 'sidebar.panellist'),
    '没有 sidebar.panellist 的宿主：侧栏条目不存在')
  ok(!noSidebarLive.some((r) => r.spec && r.spec.name === 'main'),
    '没有 sidebar.panellist 的宿主：main 槽也不注册（不留下半状态）')
}

// ── 3. 描述符对表：客户端挂的 vs 宿主 manifest ────────────────────────────────
console.log('== 3. 描述符对表 ==')
const { TYPERT } = await import(HOST)

/**
 * 从挂载物里找出描述符数组。
 * 客户端侧用的键名是 `descriptors`，宿主 manifest 用 `invocations` —— 形状一样、键名不同。
 */
function findInvocations(m) {
  if (!m || typeof m !== 'object') return null
  if (Array.isArray(m.invocations)) return m.invocations
  if (Array.isArray(m.descriptors)) return m.descriptors
  for (const v of Object.values(m)) {
    const hit = findInvocations(v)
    if (hit) return hit
  }
  return null
}

const clientInv = mounts.map(findInvocations).find((x) => Array.isArray(x) && x.length)
if (!clientInv) {
  const shape = (o, d = 0) => {
    if (d > 2 || !o || typeof o !== 'object') return typeof o
    if (Array.isArray(o)) return `[${o.length} × ${o.length ? shape(o[0], d + 1) : '?'}]`
    return `{${Object.keys(o).slice(0, 12).join(', ')}}`
  }
  console.log('       DEBUG $mount 参数形状:', shape(mounts[0]))
  if (mounts[0] && typeof mounts[0] === 'object') {
    for (const k of Object.keys(mounts[0]).slice(0, 12)) {
      console.log(`         .${k} = ${shape(mounts[0][k], 1)}`)
    }
  }
}
ok(!!clientInv, '在 $mount 的参数里找到 invocations 数组')
if (clientInv) {
  const hostInv = TYPERT.invocations
  const key = (i) => `${i.service || ''}|${i.method}`
  const clientMap = new Map(clientInv.map((i) => [key(i), i]))
  const hostMap = new Map(hostInv.map((i) => [key(i), i]))

  const clientAuto = clientInv.filter((i) => (i.service || i.namespace) === 'autodream')
  ok(clientAuto.length === 11, `客户端声明了 11 条 autodream 描述符（实际 ${clientAuto.length}）`)

  // 2.0.0：第 4 个 namespace（conflict）—— 列表 / 读正文 / 标失效 / 标记已裁决 / 撤销 / 删记录。
  // namespace 不声明就永远 undefined（宿主 remote 清单是构建期产物），所以这 6 条是
  // 「冲突页签到底出不出现」的唯一开关。
  // 3.0.0 再加一条 applyResolution（跨设备冲突的三种裁决）= 7 条。
  const clientConflict = clientInv.filter((i) => (i.service || i.namespace) === 'conflict')
  ok(clientConflict.length === 7, `客户端声明了 7 条 conflict 描述符（实际 ${clientConflict.length}）`)
  ok(
    JSON.stringify(clientConflict.map((i) => i.method).sort()) ===
      JSON.stringify(['applyResolution', 'dismiss', 'invalidate', 'list', 'read', 'removeRecord', 'undo']),
    `conflict 的 7 个方法齐全：${clientConflict.map((i) => i.method).sort().join(', ')}`,
  )
  // 形状：list 无入参；其余 5 个都是单对象参数 `opts`（与 autodream 的 opts 同形）。
  const listDesc = clientConflict.find((i) => i.method === 'list')
  ok(listDesc && listDesc.parameters.length === 0, 'conflict/list 无入参')
  // 3.0.0：applyResolution 的 opts **不是** ConflictOpts —— 它多一个 `choice`（裁决方式），
  // 入参 schema 是自己的 ConflictApplyArgs。单独钉住它，免得「其余 N 个同形」这句话把它一起吞掉。
  const applyDesc = clientConflict.find((i) => i.method === 'applyResolution')
  const applyParams = (applyDesc && applyDesc.parameters) || []
  ok(applyDesc && applyParams.length === 1
    && applyParams[0].name === 'opts' && applyParams[0].wire === 'opts'
    && applyParams[0].codec.typeSymbol === 'sage-mem/types#ConflictApplyArgs'
    && applyParams[0].codec.mode === 'strict',
    'applyResolution 是单个 opts 参数，typeSymbol 是 ConflictApplyArgs（不与 ConflictOpts 混用）',
    applyParams.map((p) => `${p.name}:${p.wire}:${p.codec && p.codec.typeSymbol}`).join(', '))
  const optsBads = clientConflict
    .filter((i) => i.method !== 'list' && i.method !== 'applyResolution')
    .filter((i) => {
      const p = i.parameters
      return !(p.length === 1 && p[0].name === 'opts' && p[0].wire === 'opts' && p[0].codec.typeSymbol === 'sage-mem/types#ConflictOpts')
    })
    .map((i) => i.method)
  ok(optsBads.length === 0, '其余 5 个方法都是单个 opts 参数（typeSymbol 一致）', optsBads.join(', '))
  // 失败形态 `{ok:false, code}` 也是结果契约的一部分：每个 codec 都必须先认这一支，
  // 否则「stale_version 要给出路」会在 strict 校验这一层被拦成一句泛化错误。
  const conflictSchemas = clientConflict.filter((i) => i.result && i.result.schema)
  ok(conflictSchemas.length === 7, `7 条 conflict 描述符都带 result schema（${conflictSchemas.length}）`)
  const failProbe = conflictSchemas.filter((i) => {
    try { i.result.schema.parse({ ok: false, code: 'stale_version', error: 'x' }); return false } catch (e) { return true }
  }).map((i) => i.method)
  ok(failProbe.length === 0, '每条 conflict 结果 codec 接受 {ok:false, code} 失败形态', failProbe.join(', '))

  // 契约总数：memory 21（原 9 + audit / archiveCandidates / checkUpdate / getSettings /
  // setLocked / setSettings / readRaw / writeRaw + deleteArchived + openMemoryDir
  // + 1.7.0 的 recallDebug）+ starmap 2 + autodream 11 = 33；2.0.0 再加 conflict 6 = 39；
  // 2.15.0 加 checkpoints = 40；2.25.0 加 externalStatus = 41；2.26.0 加来件三条 = 44；
  // 3.0.0 加 conflict/applyResolution = 45；3.1.0 加 sync/devices 与 sync/run = 47。
  // 数字变了要**同时**改 test/structure-test.mjs（那份由 Lead 维护）——
  ok(clientInv.length === 47, `客户端声明了 47 条描述符（实际 ${clientInv.length}）`)
  ok(hostInv.length === 47, `宿主 manifest 也是 47 条 invocation（实际 ${hostInv.length}）`)

  const missing = [...hostMap.keys()].filter((k) => !clientMap.has(k))
  const extra = [...clientMap.keys()].filter((k) => !hostMap.has(k))
  ok(missing.length === 0, '宿主有的方法客户端都声明了', `缺：${missing.join(', ')}`)
  ok(extra.length === 0, '客户端没有多声明宿主不存在的方法', `多：${extra.join(', ')}`)

  // 参数：名字 / wire / 参数个数
  let paramMismatch = []
  for (const [k, h] of hostMap) {
    const c = clientMap.get(k)
    if (!c) continue
    const hp = (h.parameters || []).map((p) => `${p.name}:${p.wire}`)
    const cp = (c.parameters || []).map((p) => `${p.name}:${p.wire}`)
    if (JSON.stringify(hp) !== JSON.stringify(cp)) paramMismatch.push(`${k} 宿主[${hp}] vs 客户端[${cp}]`)
  }
  ok(paramMismatch.length === 0, '每条方法的参数名与 wire 一致', paramMismatch.join('\n       '))

  // typeSymbol 一致性（宿主与客户端必须同名，否则 strict 类型解析会错位）
  let typeMismatch = []
  for (const [k, h] of hostMap) {
    const c = clientMap.get(k)
    if (!c) continue
    const hs = h.result && h.result.typeSymbol
    const cs = c.result && c.result.typeSymbol
    if (hs !== cs) typeMismatch.push(`${k}：宿主 ${hs} vs 客户端 ${cs}`)
    const hp = (h.parameters || []).map((p) => p.codec && p.codec.typeSymbol)
    const cp = (c.parameters || []).map((p) => p.codec && p.codec.typeSymbol)
    if (JSON.stringify(hp) !== JSON.stringify(cp)) typeMismatch.push(`${k} 入参 typeSymbol：宿主 ${hp} vs 客户端 ${cp}`)
  }
  ok(typeMismatch.length === 0, 'result/parameter 的 typeSymbol 逐条一致', typeMismatch.join('\n       '))

  // mode 也必须逐条对齐：任何一侧悄悄把 strict 退化成宽松模式，都要在这里现形。
  let modeMismatch = []
  for (const [k, h] of hostMap) {
    const c = clientMap.get(k)
    if (!c) continue
    const hm = h.result && h.result.mode
    const cm = c.result && c.result.mode
    if (hm !== 'strict' || cm !== 'strict') modeMismatch.push(`${k}：宿主 ${hm} vs 客户端 ${cm}`)
    const hp = (h.parameters || []).map((p) => p.codec && p.codec.mode)
    const cp = (c.parameters || []).map((p) => p.codec && p.codec.mode)
    if (JSON.stringify(hp) !== JSON.stringify(cp)) modeMismatch.push(`${k} 入参 mode：宿主 ${hp} vs 客户端 ${cp}`)
  }
  ok(modeMismatch.length === 0, 'result/parameter 的 mode 逐条 strict 且两侧一致', modeMismatch.join('\n       '))

  // ── 字段面对表（2.1.25）：上面这组 mode 检查有个盲区 ──
  // 「strict」只说明两侧都声明了 strict，**不比字段面**。于是宿主给 fileSchema 加了
  // tags / locked、给 starmapStar 加了 archived，客户端没跟上，而两侧 mode 仍然都是
  // 'strict' —— 那句「任何一侧悄悄退化成宽松模式都要现形」因此是假的（2026-11-03 实测已漂三处）。
  // 宿主用的是 **zod v4**：形状在 `_def.type`（'object' / 'array' / 'readonly' / 'optional'）
  // 与 `_def.shape` / `_def.element` / `_def.innerType` 上，不是 v3 的 `_def.typeName`。
  const defShapeOf = (def) => (typeof def.shape === 'function' ? def.shape() : def.shape)
  const hostFieldsOf = (schema) => {
    if (!schema || typeof schema !== 'object') return null
    const def = schema._def
    if (!def) return null
    if (def.type === 'object' && defShapeOf(def)) return Object.keys(defShapeOf(def))
    if (def.type === 'readonly' && def.innerType) return hostFieldsOf(def.innerType)
    if (def.type === 'array' && def.element) return hostFieldsOf(def.element)
    if (def.type === 'optional' && def.innerType) return hostFieldsOf(def.innerType)
    if (schema.shape) return Object.keys(defShapeOf({ shape: schema.shape })) // 兼容 zod v3
    return null
  }
  const drift = []
  let shapeChecked = 0
  for (const [k, h] of hostMap) {
    const c = clientMap.get(k)
    if (!c) continue
    const hc = h.result && h.result.schema
    const cc = c.result && c.result.schema
    // 宽松 codec（objCodec / arrCodec）是**有意为之**（host 加字段不该让旧界面整体报错），不参与
    if (!hc || !cc || !Array.isArray(cc.fields)) continue
    const hf = hostFieldsOf(hc)
    if (!hf) continue
    shapeChecked++
    const a = [...hf].sort().join(',')
    const b = [...cc.fields].sort().join(',')
    if (a !== b) drift.push(`${k} 宿主[${a}] vs 客户端[${b}]`)
    // 列表包装（{count, files} / {count, stars}）：元素形状也要对上
    if (Array.isArray(cc.elementFields)) {
      const unwrap = (s) => {
        while (s && s._def && (s._def.type === 'readonly' || s._def.type === 'optional')) s = s._def.innerType
        return s
      }
      const outer = unwrap(hc)
      const shape = outer && outer._def && outer._def.type === 'object' ? defShapeOf(outer._def) : null
      const elKey = shape ? Object.keys(shape).find((n) => (unwrap(shape[n]) || {})._def?.type === 'array') : null
      if (elKey) {
        const hef = hostFieldsOf(shape[elKey])
        const a2 = hef ? [...hef].sort().join(',') : ''
        const b2 = [...cc.elementFields].sort().join(',')
        if (a2 !== b2) drift.push(`${k} 元素 宿主[${a2}] vs 客户端[${b2}]`)
      }
    }
  }
  ok(shapeChecked >= 8, `字段面对表覆盖足够多的 strict result（实际 ${shapeChecked}）`)
  ok(drift.length === 0, 'strict result codec 的字段集与宿主 schema 逐条一致', drift.join('\n       '))
  // 反向对照：判据本身会红
  const fakeHost = { _def: { type: 'object', shape: { a: 1, b: 2 } } }
  const fakeClient = { fields: ['a'] }
  ok([...hostFieldsOf(fakeHost)].sort().join(',') !== [...fakeClient.fields].sort().join(','),
    '【反向对照】客户端少声明一个字段会被抓到')
  // 宽松 codec 是被**识别**出来的，不是靠「恰好没有 fields」蒙对
  const loose = [...clientInv].filter((i) => i.result && i.result.schema && !Array.isArray(i.result.schema.fields))
  ok(loose.length > 0, `场上有 ${loose.length} 条宽松 codec（有意为之，不参与字段对表）`)
}

// ── 3.1 独立校验脚本：scripts/check-client-schema.mjs（阶段 3 的单一对表入口）────
console.log('== 3.1 独立校验脚本 check-client-schema ==')
{
  const descriptors = clientInv || []
  const report = checkClientSchema({ TYPERT, descriptors })
  ok(report.errors.length === 0, 'check-client-schema：与宿主 manifest 零漂移', report.errors.slice(0, 5).join('\n       '))
  const s = report.stats
  ok(s.hostInvocations === 47 && s.clientInvocations === 47 && s.matchedInvocations === 47,
    `check-client-schema 覆盖 47 条 invocation（宿主 ${s.hostInvocations} / 客户端 ${s.clientInvocations} / 对齐 ${s.matchedInvocations}）`)
  // 88 = 47 条 result + 41 个参数槽；15 个严格 codec 带 fields，其余 73 个宽松槽必须逐条在 allowlist 里。
  ok(s.totalSlots === 88 && s.strictSlots === 15 && s.looseSlots === 73 && s.looseAllowlisted === 73,
    `每个 result / 参数槽都落入「字段对表」或「宽松 allowlist」，无静默跳过（总 ${s.totalSlots} = 严格 ${s.strictSlots} + 宽松 ${s.looseSlots}，allowlist ${s.looseAllowlisted}）`)
  ok(s.resultStrictChecked === 14 && s.paramStrictChecked === 1 && s.elementFieldsChecked === 3 && s.fieldsCompared === 92,
    `字段面对表覆盖 result / 参数 / elementFields（result ${s.resultStrictChecked}、参数 ${s.paramStrictChecked}、elementFields ${s.elementFieldsChecked}、累计字段 ${s.fieldsCompared}）`)
  ok(s.allowlistUnused.length === 0 && s.allowlistMissing.length === 0, 'allowlist 无过期条目、无遗漏宽松槽',
    `unused=${s.allowlistUnused.join(',')} missing=${s.allowlistMissing.join(',')}`)
  const sc = runSelfChecks({ TYPERT, descriptors })
  ok(sc.failed === 0 && sc.passed >= 4,
    `【反向对照】check-client-schema 自检：${sc.passed} 项全过（少字段 / 多参数 / 改 typeSymbol 等）`,
    sc.checks.filter((c) => !c.ok).map((c) => c.name + ': ' + c.detail).join(' | '))
  // 真正以命令行跑一次：证明脚本入口能独立执行且退出码为 0（CI 按退出码拦漂移）。
  const cli = spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/check-client-schema.mjs', import.meta.url))], { encoding: 'utf8' })
  ok(cli.status === 0 && /结果：OK/.test(cli.stdout || ''), 'node scripts/check-client-schema.mjs 独立运行退出码 0',
    `status=${cli.status} stderr=${(cli.stderr || '').trim().slice(0, 240)}`)
}

console.log(`\n结果：${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
