#!/usr/bin/env node
/**
 * 「写后体检」面板开关卡的**渲染层**验证（3.2.x，补 3.2.0 的面板缺口）。
 *
 * 与 `precompact-render-test.mjs` 同一套做法：把真实 client 分片拼进 vm，
 * 按「人点得下去」的标准读渲染树。覆盖：
 *   - 出厂态默认关（读回宿主 pendingExperimental）；
 *   - 点开关写入 `{experimental:{writeHygiene:1}}`（只写这一项）；
 *   - 已写入后状态/aria 同步；
 *   - 重新挂载读回宿主里已开的 writeHygiene；
 *   - setSettings 返回 `{ok:false}` 时显示错误、开关不假装成功。
 *
 * 用法: node test/write-hygiene-render-test.mjs
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { makeMiniReact, byClass, textOf, runFragments } from './_client-vm-harness.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const PARTS = [
  'client/05-shared.js',
  'client/20-codecs.js',
  'client/40-styles.js',
  'client/50-shared-ui.js',
  'client/55-i18n-memory-zh.js',
  'client/55-i18n-memory-en.js',
  'client/55-i18n-memory.js',
  'client/64-lab-settings.js',
]

let pass = 0
let fail = 0
const ok = (cond, name, extra = '') => {
  if (cond) { pass++; console.log('  PASS ' + name) }
  else { fail++; console.log('  FAIL ' + name + (extra ? '\n       ' + extra : '')) }
}

const saves = []
let settings = { mmr: 0, todoBoard: 0, preCompact: 0, preCompactLead: 8, writeHygiene: 0 }
let rejectNext = false

const limits = {}
const snapshot = () => ({
  limits, pendingLimits: limits, restartRequired: false, ui: {}, reserved: [], reservedExtra: [],
  experimental: { ...settings },
  pendingExperimental: { ...settings },
  limitDiagnostics: [],
})

const remote = {
  getSettings: () => Promise.resolve({ ok: true, value: snapshot() }),
  setSettings: (patch) => {
    saves.push(patch)
    if (rejectNext) {
      rejectNext = false
      return Promise.resolve({ ok: false, error: '宿主拒绝了这次设置' })
    }
    if (patch && patch.experimental) Object.assign(settings, patch.experimental)
    return Promise.resolve({ ok: true, restartRequired: false, settings: snapshot() })
  },
}
const ctx = { get: (name) => (name === 'remote.memory' ? remote : null) }

function boot() {
  const mini = makeMiniReact()
  const sandbox = {
    window: { __ModuleLoader__: { load: () => {} } },
    document: { createElement: () => ({ dataset: {}, style: {} }), addEventListener() {}, removeEventListener() {} },
    localStorage: { getItem: () => null, setItem() {} },
    console,
    setTimeout, clearTimeout, setInterval, clearInterval,
    exports: {},
    Symbol, Object, Array, JSON, Math, Date, Map, Set, Promise, Error, Number, String, Boolean, RegExp,
    isNaN, parseInt, parseFloat, Intl,
    __testReact: mini.api,
  }
  const sources = PARTS.map((rel) => readFileSync(join(ROOT, rel), 'utf8'))
  runFragments(PARTS, sources, sandbox, [
    'const require = function () { return new Proxy({}, { get: () => () => ({}) }); };',
    'const react = __testReact;',
    'const h = react.createElement;',
    'globalThis.__wh = { Card: WriteHygieneLabCard };',
  ].join('\n'))
  return { mini, Card: sandbox.__wh.Card }
}

const props = { ctx }

async function main() {
  const first = boot()
  ok(typeof first.Card === 'function', '取到了真实分片里的卡片组件（不是复制品）')

  const tree = await first.mini.settle(first.Card, props)
  console.log('\n── 1. 出厂态 ──')
  const title = byClass(tree, 'smem-modcard-title')[0]
  ok(!!title && textOf(title) === '写后体检', '标题是转正后的「写后体检」（不带「实验性」）')
  ok(textOf(tree).indexOf('实验性') < 0, '整张卡不再出现「实验性」字样')
  ok(byClass(tree, 'smem-modcard-head').length === 1, '卡头在')
  const status = byClass(tree, 'smem-modcard-status')[0]
  ok(!!status && /关闭/.test(textOf(status)), `默认显示「关闭」（实际「${textOf(status || {})}」）`)
  const notes = byClass(tree, 'smem-autodream-note').map(textOf).join('\n')
  ok(/不改你的记忆正文/.test(notes) && /不合并、不删除/.test(notes), '说明里写清「不改正文、不合并、不删除」')
  ok(/零写盘、零提示、零自动索引/.test(notes), '说明里写清关闭时零副作用')
  ok(/立刻生效/.test(notes), '说明里写清 live 生效')
  const sw = byClass(tree, 'smem-switch')[0]
  ok(!!sw && sw.props['aria-label'] === '启用写后体检', '开关带可访问性标签')
  ok(sw && sw.props['aria-checked'] === 'false', '出厂态开关是关的（aria-checked=false）')

  console.log('\n── 2. 点开关：只写 writeHygiene=1 ──')
  sw.props.onClick()
  await first.mini.settle(first.Card, props)
  ok(saves.length === 1 && saves[0].experimental && saves[0].experimental.writeHygiene === 1,
    '点开关写入 {experimental:{writeHygiene:1}}', JSON.stringify(saves[0]))
  ok(Object.keys(saves[0].experimental).length === 1, '只写 writeHygiene 这一项，不顺手覆盖别的实验性设置',
    JSON.stringify(saves[0]))
  const treeOn = await first.mini.settle(first.Card, props)
  ok(/已开启/.test(textOf(byClass(treeOn, 'smem-modcard-status')[0] || {})), '保存成功后状态变「已开启」')
  ok(byClass(treeOn, 'smem-switch')[0].props['aria-checked'] === 'true', '开关变为开态')
  ok(/✓/.test(textOf(treeOn)), '有成功回执')

  console.log('\n── 3. 关回去：写 writeHygiene=0 ──')
  byClass(treeOn, 'smem-switch')[0].props.onClick()
  await first.mini.settle(first.Card, props)
  ok(saves.length === 2 && saves[1].experimental && saves[1].experimental.writeHygiene === 0,
    '再点一次写入 {experimental:{writeHygiene:0}}', JSON.stringify(saves[1]))
  const treeOff = await first.mini.settle(first.Card, props)
  ok(byClass(treeOff, 'smem-switch')[0].props['aria-checked'] === 'false', '开关关回去')

  console.log('\n── 4. 重挂载读回宿主值 ──')
  settings = { ...settings, writeHygiene: 1 }
  const second = boot()
  const treeLoaded = await second.mini.settle(second.Card, props)
  ok(/已开启/.test(textOf(byClass(treeLoaded, 'smem-modcard-status')[0] || {})), '重新挂载后显示「已开启」')
  ok(byClass(treeLoaded, 'smem-switch')[0].props['aria-checked'] === 'true', '开关跟宿主值走')

  console.log('\n── 5. 宿主拒绝：不假装成功，给错误 ──')
  rejectNext = true
  const before = saves.length
  byClass(treeLoaded, 'smem-switch')[0].props.onClick()
  const treeRejected = await second.mini.settle(second.Card, props)
  ok(saves.length === before + 1 && saves[before].experimental.writeHygiene === 0,
    '点了关：确实发起了 writeHygiene=0 的写入', JSON.stringify(saves[before]))
  ok(/⚠/.test(textOf(treeRejected)) && /宿主拒绝了这次设置/.test(textOf(treeRejected)),
    '宿主返回 ok:false 时显示错误原因')
  ok(byClass(treeRejected, 'smem-switch')[0].props['aria-checked'] === 'true',
    '拒绝后开关仍是开态（没有假装已经关掉）')

  console.log(`\n结果：${pass} passed, ${fail} failed`)
  process.exit(fail ? 1 : 0)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
