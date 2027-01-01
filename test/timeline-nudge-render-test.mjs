#!/usr/bin/env node
/**
 * 「时间线阶段提醒」卡片的渲染层验证（3.5.2；3.6.0 起卡片住在自动整理页、文案转正）。
 *
 * 盯的是人点得下去：卡片在、文案说清「依赖官方时间线」与「只提醒不代写」、点开关只写
 * `{experimental:{timelineNudge:1}}`、成功/拒绝/读回都如实显示。
 *
 * 用法: node test/timeline-nudge-render-test.mjs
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
let settings = { mmr: 0, todoBoard: 0, preCompact: 0, preCompactLead: 8, writeHygiene: 0, timelineNudge: 0 }
let rejectNext = false
const limits = {}
const envelope = (extra) => ({
  ok: true,
  value: {
    limits, pendingLimits: limits, restartRequired: false, ui: {}, reserved: [], reservedExtra: [],
    experimental: { ...settings },
    pendingExperimental: { ...settings },
    limitDiagnostics: [],
    ...extra,
  },
})
const remote = {
  getSettings: () => Promise.resolve(envelope()),
  setSettings: (patch) => {
    saves.push(patch)
    if (rejectNext) {
      rejectNext = false
      return Promise.resolve({ ok: false, error: 'rejected by test host' })
    }
    if (patch && patch.experimental) Object.assign(settings, patch.experimental)
    return Promise.resolve({
      ok: true,
      restartRequired: false,
      settings: {
        limits, pendingLimits: limits, restartRequired: false, ui: {}, reserved: [], reservedExtra: [],
        experimental: { ...settings },
        pendingExperimental: { ...settings },
        limitDiagnostics: [],
      },
    })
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
    'globalThis.__tn = { Card: TimelineNudgeLabCard };',
  ].join('\n'))
  return { mini, Card: sandbox.__tn.Card }
}

const props = { ctx }

async function main() {
  const first = boot()
  ok(typeof first.Card === 'function', '取到了真实分片里的卡片组件（不是复制品）')
  const tree = await first.mini.settle(first.Card, props)

  console.log('\n── 1. 出厂态 ──')
  const title = byClass(tree, 'smem-modcard-title')[0]
  ok(!!title && textOf(title) === '时间线阶段提醒', '标题是转正后的「时间线阶段提醒」（不带「实验性」）')
  ok(textOf(tree).indexOf('实验性') < 0, '整张卡不再出现「实验性」字样')
  ok(byClass(tree, 'smem-modcard-head').length === 1, '卡头在')
  const status = byClass(tree, 'smem-modcard-status')[0]
  ok(!!status && /关闭/.test(textOf(status)), `默认显示「关闭」（实际「${textOf(status || {})}」）`)
  const notes = byClass(tree, 'smem-autodream-note').map(textOf).join('\n')
  ok(/依赖官方「时间线」插件/.test(notes), '说明里写清依赖官方时间线插件')
  ok(/只提醒、不代写/.test(notes), '说明里写清「只提醒、不代写」')
  ok(/立刻生效/.test(notes), '说明里写清改完立刻生效')
  const swBtn = byClass(tree, 'smem-switch')[0]
  ok(!!swBtn, '有开关按钮')
  ok(swBtn && swBtn.props['aria-label'] === '启用时间线阶段提醒', '开关有可访问性标签')
  ok(swBtn && swBtn.props['aria-checked'] === 'false', '默认关')

  console.log('\n── 2. 点开关 ──')
  swBtn.props.onClick()
  await first.mini.settle(first.Card, props)
  ok(saves.length === 1 && JSON.stringify(saves[0]) === JSON.stringify({ experimental: { timelineNudge: 1 } }),
    '只写 {experimental:{timelineNudge:1}}', JSON.stringify(saves[0]))
  const treeOn = await first.mini.settle(first.Card, props)
  ok(/已开启/.test(textOf(byClass(treeOn, 'smem-modcard-status')[0])), '成功后状态变「已开启」')
  ok(/已开启/.test(textOf(treeOn)), '给出成功回执')
  ok(byClass(treeOn, 'smem-switch')[0].props['aria-checked'] === 'true', '开关变为开态')

  console.log('\n── 3. 关掉 ──')
  byClass(treeOn, 'smem-switch')[0].props.onClick()
  await first.mini.settle(first.Card, props)
  ok(saves.length === 2 && saves[1].experimental.timelineNudge === 0, '再点一次写 timelineNudge=0')
  const treeOff = await first.mini.settle(first.Card, props)
  ok(/关闭/.test(textOf(byClass(treeOff, 'smem-modcard-status')[0])), '状态回到「关闭」')

  console.log('\n── 4. 宿主拒绝不假装成功 ──')
  rejectNext = true
  byClass(treeOff, 'smem-switch')[0].props.onClick()
  await first.mini.settle(first.Card, props)
  const treeRejected = await first.mini.settle(first.Card, props)
  ok(/rejected by test host/.test(textOf(treeRejected)), '错误原文看得见')
  ok(byClass(treeRejected, 'smem-switch')[0].props['aria-checked'] === 'false', '被拒后开关保持关态')

  console.log('\n── 5. 重挂载读回宿主值 ──')
  settings = { mmr: 0, todoBoard: 0, preCompact: 0, preCompactLead: 8, writeHygiene: 0, timelineNudge: 1 }
  const second = boot()
  const treeLoaded = await second.mini.settle(second.Card, props)
  ok(/已开启/.test(textOf(byClass(treeLoaded, 'smem-modcard-status')[0])), '重新挂载后显示已开启')
  ok(byClass(treeLoaded, 'smem-switch')[0].props['aria-checked'] === 'true', '开关处于开态')

  console.log(`\n结果：${pass} passed, ${fail} failed`)
  process.exit(fail ? 1 : 0)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
