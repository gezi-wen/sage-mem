#!/usr/bin/env node
/**
 * 结构守卫（1.2.0 新增）：把「组合根应该长什么样」变成会红的断言。
 *
 * 为什么需要它：1.2.0 的目标不是「这次搬干净了」，而是「下次它不会长回去」。
 * 光靠 golden 只能证明行为没变，证明不了结构 —— 有人把注入链再写回构造函数，
 * golden 照样全绿。这 14 条盯的就是结构本身（体积 / 依赖方向 / 契约位置）。
 *
 * 阈值不是审美：`lib/index.js` ≤ 800 行是 1.2.0 的验收线（搬之前 1431）；
 * 构造函数 ≤ 60 行对应「只剩四块挂载 + 两行接线」。
 */
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join, posix, relative } from 'node:path'

let pass = 0
let fail = 0
const ok = (cond, name, extra) => {
  if (cond) { pass++; console.log(`  PASS ${name}`) }
  else { fail++; console.log(`  FAIL ${name}${extra ? ' — ' + extra : ''}`) }
}
const group = (t) => console.log(`== ${t} ==`)

const LIB = fileURLToPath(new URL('../lib/', import.meta.url))
const read = (rel) => readFileSync(join(LIB, rel), 'utf8')
const linesOf = (rel) => read(rel).split('\n').length

function walk(dir) {
  const out = []
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    if (e.isDirectory()) out.push(...walk(p))
    else if (e.name.endsWith('.js')) out.push(p)
  }
  return out
}

const all = walk(LIB).map((p) => ({ rel: relative(LIB, p).replace(/\\/g, '/'), src: readFileSync(p, 'utf8'), lines: readFileSync(p, 'utf8').split('\n').length }))
/** 去掉注释再判「源码里有没有那种调用」——注释里提到 `fs` 不该算违规。 */
const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
/**
 * 静态依赖说明符：`import ... from 'x'`、`export ... from 'x'`（含多行写法）
 * 与副作用 `import 'x'`。只认行首声明，注释先剥掉。
 * `includeExports: false` 只取 import 声明 —— 组合根「本地 import 条数 ≤ 21」沿用旧口径
 * （旧解析器只认 ^import，不在底部计 re-export；阈值不变）。
 */
const importsOf = (src, { includeExports = true } = {}) => {
  const lines = stripComments(src).split('\n')
  const out = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (/^\s*import\b/.test(line)) {
      const side = line.match(/^\s*import\s*['"]([^'"]+)['"]/)
      if (side) { out.push(side[1]); continue }
      let stmt = line
      let j = i
      while (!/\bfrom\s*['"]/.test(stmt) && j + 1 < lines.length && j - i < 40) { j += 1; stmt += '\n' + lines[j] }
      const m = stmt.match(/\bfrom\s*['"]([^'"]+)['"]/)
      if (m) { out.push(m[1]); i = j }
      continue
    }
    if (includeExports && /^\s*export\s*(\*|\{)/.test(line)) {
      let stmt = line
      let j = i
      while (!/\bfrom\s*['"]/.test(stmt) && j + 1 < lines.length && j - i < 40) { j += 1; stmt += '\n' + lines[j] }
      const m = stmt.match(/\bfrom\s*['"]([^'"]+)['"]/)
      if (m) { out.push(m[1]); i = j }
    }
  }
  return out
}
/** 相对说明符归一成 lib/ 内路径（与 all[].rel 同形）；`node:*` 与裸包名原样保留。 */
const normalizeSpec = (fromRel, spec) => {
  if (spec.startsWith('node:')) return spec
  if (spec.startsWith('./') || spec.startsWith('../')) return posix.normalize(posix.join(posix.dirname(fromRel), spec))
  return spec
}
/** 静态依赖图：节点 = lib 内相对路径（或 `node:*` / 裸包名），边 = import / export-from。 */
const dependencyGraphOf = (sources) => new Map(sources.map((f) => [f.rel, [...new Set(importsOf(f.src).map((s) => normalizeSpec(f.rel, s)))]]))
/** 传递依赖 BFS（纯函数，合成图可直接在测试里喂）：返回可达集合与首次到达的父边。 */
const reachableFrom = (graph, starts) => {
  const seen = new Set()
  const parent = new Map()
  const queue = []
  for (const s of starts) if (!seen.has(s)) { seen.add(s); queue.push(s) }
  for (let qi = 0; qi < queue.length; qi++) {
    for (const next of graph.get(queue[qi]) ?? []) {
      if (seen.has(next)) continue
      seen.add(next)
      parent.set(next, queue[qi])
      queue.push(next)
    }
  }
  return { seen, parent }
}
/** 传递闭包里不在 `allow` 里的节点 → `[{root,node,chain}]`（带违规链，便于定位）。 */
const closureViolations = (graph, starts, allow) => {
  const { seen, parent } = reachableFrom(graph, starts)
  const out = []
  for (const node of seen) {
    if (allow(node)) continue
    const chain = [node]
    let cur = node
    const guard = new Set([cur])
    while (parent.has(cur) && !guard.has(parent.get(cur))) {
      cur = parent.get(cur)
      guard.add(cur)
      chain.unshift(cur)
    }
    out.push({ root: cur, node, chain: chain.join(' → ') })
  }
  return out
}
const libGraph = dependencyGraphOf(all)

// ── 1. 组合根体积 ───────────────────────────────────────────────
group('1. 组合根体积（1.2.0 验收线；阶段 3 薄装配根）')
{
  const n = linesOf('index.js')
  // 1060 → 120（阶段 3「组合根过胖」）：五个 Gateway 类整段迁入 lib/gateways/*.js，
  // lib/index.js 只留薄装配根（静态 import 五个 Gateway + 导出契约 + __testables 转发）。
  // 阈值只给薄根留少量余量：真正的装配逻辑在 gateways/memory.js，下面的构造函数与
  // 「注入状态不在组合根」两条按新位置继续守着它。再撞线先问「这块是不是该拆回 lib/」。
  ok(n <= 120, `lib/index.js ≤ 120 行（实际 ${n}；阶段 3 前是 1057）`)
  const src = read('index.js')
  const memSrc = read('gateways/memory.js')
  const start = memSrc.indexOf('  constructor(ctx) {')
  const end = memSrc.indexOf('\n  }\n', start)
  const ctorLines = start >= 0 && end > start ? memSrc.slice(start, end).split('\n').length : Infinity
  ok(ctorLines <= 60, `MemoryGateway 构造函数 ≤ 60 行（gateways/memory.js，实际 ${ctorLines}；1.1.0 是 540）`, `start=${start} end=${end}`)
  const maxFile = all.filter((f) => f.rel !== 'client.js').reduce((a, b) => (a.lines >= b.lines ? a : b))
  // 900 → 950（1.7.0）→ 1100（2.0.0）→ 1120（2.10.1 体积治理）→ 1160（2.14.0 记忆治理）：
  // `memory/recallDebug` 与 6 条 `conflict.*` 的 strict schema，以及审计新增的
  // `oversize` / `indexOversize` / `orphans` / `indexProposals` 等字段，都是**传输契约**，
  // 必须与它镜像的 payload 放在同一个 manifest 文件里（typert 的 strict 会把没声明的字段
  // 剥掉，搬走就是面板与模型面口径分叉）。这条护栏防的是「往 lib 里塞逻辑」，不是防
  // schema 行数（40 条 invocation 的字段声明本来就会长）。
  // 2.14.0 抬 40 行：两个新数组各自带 3–5 个字段（孤儿件 file/kind/with/from、
  // 提案 kind/line/target/chars/head），加上「为什么不能搬走」的注释共 20 行。
  // ⚠️ 下一次再撞线，先想「这个字段是不是可以客户端派生」，别再习惯性抬。
  ok(maxFile.lines <= 1160, `lib/ 下单文件 ≤ 1160 行（最大 ${maxFile.rel} ${maxFile.lines} 行；client.js 是构建产物不计）`)
  ok(!/function createSessionInjectState\s*\(/.test(src + '\n' + memSrc), '注入状态不再定义在组合根 / Gateway 里（已搬到 recall/state.js）')
}

// ── 2. 依赖方向 ─────────────────────────────────────────────────
group('2. 依赖方向：memory 不认识 autodream，recall 不认识组合根')
{
  const bad = []
  for (const f of all.filter((x) => x.rel.startsWith('memory/'))) {
    for (const i of importsOf(f.src)) {
      if (i.includes('autodream') || i.includes('recall/') || i.includes('assembly/') || i.startsWith('./index.js')) bad.push(`${f.rel} → ${i}`)
    }
  }
  ok(bad.length === 0, 'lib/memory/** 不 import autodream / recall / assembly / 组合根', bad.slice(0, 3).join('；'))

  const recallBad = []
  for (const f of all.filter((x) => x.rel.startsWith('recall/'))) {
    for (const i of importsOf(f.src)) {
      const okTarget = i.startsWith('./') || i.startsWith('../memory/')
      if (!okTarget) recallBad.push(`${f.rel} → ${i}`)
    }
  }
  ok(recallBad.length === 0, 'lib/recall/** 只依赖 recall 内部与 ../memory/**（不碰组合根 / autodream）', recallBad.slice(0, 3).join('；'))

  const asmBad = []
  for (const f of all.filter((x) => x.rel.startsWith('assembly/'))) {
    for (const i of importsOf(f.src)) {
      if (i.startsWith('../index.js') || i.includes('/index.js')) asmBad.push(`${f.rel} → ${i}`)
    }
  }
  ok(asmBad.length === 0, 'lib/assembly/** 不反向 import 组合根（无循环依赖）', asmBad.slice(0, 3).join('；'))

  const settingsImports = importsOf(read('settings.js'))
  ok(!settingsImports.some((i) => i.includes('index.js')), 'lib/settings.js 不依赖组合根')

  // 2.25.0：mirror 层同样不许反向认识上层 —— 判据（policy）、写盘（export）、端点（mcp）
  // 都只该被 assembly 与组合根调用；反过来 import 就是「把接线写进业务」。
  const mirrorBad = []
  for (const f of all.filter((x) => x.rel.startsWith('mirror/'))) {
    for (const i of importsOf(f.src)) {
      if (i.includes('assembly/') || i === './index.js' || i.includes('/index.js')) mirrorBad.push(`${f.rel} → ${i}`)
    }
  }
  ok(mirrorBad.length === 0, 'lib/mirror/** 不 import assembly / 组合根（依赖方向单向）', mirrorBad.slice(0, 3).join('；'))
  // 【反向对照】mirror 只认识 memory 层与 shared — 确认它确实 import 了低层而不是自成孤岛。
  const mirrorImports = all.filter((x) => x.rel.startsWith('mirror/')).flatMap((f) => importsOf(f.src))
  ok(mirrorImports.some((i) => i.includes('memory/') || i.includes('shared/')), '【反向对照】mirror/** 确实依赖低层模块（不是孤岛）', mirrorImports.filter((i) => i.startsWith('../')).slice(0, 3).join(','))

  // ── 传递依赖 BFS（阶段 3）：直接依赖干净不代表间接依赖干净 ──
  const reachOf = (rel) => reachableFrom(libGraph, [rel]).seen
  const wpReach = reachOf('memory/write-protocol.js')
  const scanReach = reachOf('memory/scan.js')
  const revReach = reachOf('memory/revision.js')
  ok(wpReach.has('memory/scan.js') && wpReach.has('memory/revision.js'),
    'write-protocol → scan 与 write-protocol → revision 仍是单向依赖（BFS）')
  ok(scanReach.has('memory/revision.js') && !scanReach.has('memory/write-protocol.js'),
    'scan 只依赖 revision，不（直接或间接）回指 write-protocol（断环，BFS）',
    scanReach.has('memory/write-protocol.js') ? 'scan 可达 memory/write-protocol.js' : '')
  ok(!revReach.has('memory/scan.js') && !revReach.has('memory/write-protocol.js'),
    'revision.js 是底层：不依赖 scan / write-protocol（BFS）')

  const memoryAllowed = (node) => node.startsWith('memory/') || node.startsWith('shared/') || node.startsWith('node:')
  const memoryStarts = all.filter((x) => x.rel.startsWith('memory/')).map((x) => x.rel)
  const memoryTransitiveBad = closureViolations(libGraph, memoryStarts, memoryAllowed)
  ok(memoryTransitiveBad.length === 0,
    'lib/memory/** 的传递闭包只含 memory/**、shared/**、node:*（BFS，不得到 settings/autodream/mirror/sync/recall/assembly/组合根）',
    memoryTransitiveBad.slice(0, 3).map((v) => v.chain).join('；'))

  // 【反向对照】合成依赖图（只在测试内构造，不写仓库文件）：memory 文件**间接** import
  // settings / autodream 时，上面的 BFS 判据必须报违规 —— 证明它真的在走传递闭包。
  const syntheticIndirect = new Map([
    ['memory/synthetic-a.js', ['memory/synthetic-b.js']],
    ['memory/synthetic-b.js', ['settings.js']],
    ['settings.js', ['autodream/config.js']],
    ['autodream/config.js', []],
  ])
  const syntheticIndirectBad = closureViolations(syntheticIndirect, ['memory/synthetic-a.js'], memoryAllowed)
  ok(syntheticIndirectBad.some((v) => v.node === 'settings.js') && syntheticIndirectBad.some((v) => v.node === 'autodream/config.js'),
    '【反向对照】memory 经间接依赖到 settings/autodream 的合成图 → BFS 判据报违规',
    syntheticIndirectBad.map((v) => v.chain).join('；'))
  const syntheticDirect = new Map([['memory/synthetic-a.js', ['settings.js']], ['settings.js', []]])
  ok(closureViolations(syntheticDirect, ['memory/synthetic-a.js'], memoryAllowed).some((v) => v.node === 'settings.js'),
    '【反向对照】memory 直接依赖 settings 的合成图 → BFS 判据也报违规')
  const syntheticClean = new Map([
    ['memory/synthetic-a.js', ['memory/synthetic-b.js', 'shared/exposure.js', 'node:fs/promises']],
    ['memory/synthetic-b.js', ['memory/revision.js']],
    ['memory/revision.js', ['node:crypto']],
    ['shared/exposure.js', ['shared/md-name.js']],
    ['shared/md-name.js', []],
  ])
  ok(closureViolations(syntheticClean, ['memory/synthetic-a.js'], memoryAllowed).length === 0,
    '【反向对照】只连 memory / shared / node:* 的合成图 → BFS 判据不误报')

  // 可选：recall 的传递方向 —— 只向下依赖 memory / shared / node:*，不摸上层的 settings / autodream / assembly。
  const recallAllowed = (node) => node.startsWith('recall/') || node.startsWith('memory/') || node.startsWith('shared/') || node.startsWith('node:')
  const recallStarts = all.filter((x) => x.rel.startsWith('recall/')).map((x) => x.rel)
  const recallTransitiveBad = closureViolations(libGraph, recallStarts, recallAllowed)
  ok(recallTransitiveBad.length === 0,
    'lib/recall/** 的传递闭包只含 recall/**、memory/**、shared/**、node:*（BFS，不碰 settings / autodream / assembly / 组合根）',
    recallTransitiveBad.slice(0, 3).map((v) => v.chain).join('；'))

  // 可选：assembly 的传递方向 —— 装配层可以认识各域，但传递闭包不得回到组合根。
  const assemblyStarts = all.filter((x) => x.rel.startsWith('assembly/')).map((x) => x.rel)
  const assemblyReach = reachableFrom(libGraph, assemblyStarts).seen
  ok(!assemblyReach.has('index.js'),
    'lib/assembly/** 的传递闭包不包含组合根 index.js（BFS，无反向依赖）',
    assemblyReach.has('index.js') ? 'assembly 可达 index.js' : '')
}

// ── 3. 组合根只通过 barrel 认识新模块 ────────────────────────────
group('3. 组合根接线：barrel + 直调 mountWriteGate')
{
  const src = read('index.js')
  const memSrc = read('gateways/memory.js')
  const imps = importsOf(src)
  const memImps = importsOf(memSrc)
  ok(memImps.includes('../recall/index.js'), '组合根（gateways/memory.js）经 lib/recall/index.js 认识注入链')
  ok(memImps.includes('../assembly/index.js'), '组合根（gateways/memory.js）经 lib/assembly/index.js 认识四块挂载')
  // 旧口径：只数 import 声明（底部 `export { ... } from './memory/testables.js'` 是 re-export，不计入）。
  // 阶段 3 薄根：只该静态 import 五个 Gateway（副作用：markRemote 登记）；上限 7 留 2 条余量。
  const localImps = importsOf(src, { includeExports: false }).filter((i) => i.startsWith('./') || i.startsWith('../'))
  ok(localImps.length <= 7, `组合根的本地 import 条数 ≤ 7（薄根只应 import 五个 Gateway；实际 ${localImps.length}）`, localImps.join(','))
  const gatewayImps = ['./gateways/memory.js', './gateways/starmap.js', './gateways/conflict.js', './gateways/sync.js', './gateways/autodream.js']
  ok(gatewayImps.every((g) => imps.includes(g)), '组合根静态 import 全部五个 Gateway 模块（markRemote 副作用必达）', imps.join(','))
  ok(/ctx\.on\('system-prompt\/assemble', createRecallInjector\(/.test(memSrc), '注入监听器由 createRecallInjector 在 gateways/memory.js 注册')
  ok(!/ctx\.inject\(/.test(stripComments(src + '\n' + memSrc)),
    '组合根 / Gateway 里没有 ctx.inject（写门的注册窗口约束）')
}

// ── 4. typert 契约位置没动 ──────────────────────────────────────
group('4. typert 契约：47 条 invocation 按 service 指向 Gateway 文件')
{
  const { TYPERT } = await import(new URL('../lib/typert.host.js', import.meta.url).href)
  // 45 = 1.9.2 的 33 + 2.0.0 的 6 条 conflict.* + 2.15.0 的 checkpoints（待办看板只读聚合）
  // + 2.25.0 的 externalStatus（读侧运行状态）+ 2.26.0 的 externalSubmissions / intakeApprove / intakeReject
  // + 3.0.0 的 conflict/applyResolution（跨设备冲突的三种裁决）
  // + 3.1.0 的 sync/devices 与 sync/run（面板的同步入口）= 47。
  // 数字变了要**同时**改 client-exec-test 里的对表计数 —— 两处一起红才是「漏了一边」的正确定位信号。
  ok(TYPERT.invocations.length === 47, `47 条 invocation（实际 ${TYPERT.invocations.length}）`)
  const SERVICE_FILE = {
    memory: 'lib/gateways/memory.js',
    starmap: 'lib/gateways/starmap.js',
    conflict: 'lib/gateways/conflict.js',
    sync: 'lib/gateways/sync.js',
    autodream: 'lib/gateways/autodream.js',
  }
  const bad = TYPERT.invocations.filter((i) => !(SERVICE_FILE[i.service] && i.sourceLocation?.file === SERVICE_FILE[i.service] && i.sourceLocation?.line === 1 && i.sourceLocation?.column === 1))
  ok(bad.length === 0, '每条 sourceLocation 指向所属 Gateway 文件:1:1（按 service 映射）', bad.slice(0, 3).map((i) => i.id + '→' + i.sourceLocation?.file).join(','))
  const src = read('index.js')
  const CLASS_FILE = [
    ['MemoryGateway', 'gateways/memory.js'],
    ['StarmapGateway', 'gateways/starmap.js'],
    ['AutodreamGateway', 'gateways/autodream.js'],
    ['ConflictGateway', 'gateways/conflict.js'],
    ['SyncGateway', 'gateways/sync.js'],
  ]
  for (const [cls, file] of CLASS_FILE) {
    ok(new RegExp(`export class ${cls} extends TypertRemoteService`).test(read(file)), `${cls} 定义在 lib/${file}（契约位置）`)
  }
  ok(!/export class \w+ extends TypertRemoteService/.test(src), 'lib/index.js 不再定义 Gateway 类（薄装配根）')
  ok(/export \{ MemoryGateway, StarmapGateway, ConflictGateway, SyncGateway, AutodreamGateway \}/.test(src) && /export default MemoryGateway/.test(src),
    'lib/index.js 保留五个具名导出与默认导出 MemoryGateway')
  const REMOTE_COUNTS = { memory: 25, starmap: 2, conflict: 7, sync: 2, autodream: 11 }
  let remoteTotal = 0
  for (const [file, expected] of Object.entries(REMOTE_COUNTS)) {
    const found = (read(`gateways/${file}.js`).match(/^markRemote\(/gm) || []).length
    remoteTotal += found
    ok(found === expected, `gateways/${file}.js 有 ${expected} 条 markRemote（实际 ${found}）`)
  }
  ok(remoteTotal === 47, `47 条 markRemote 分布在 lib/gateways/*.js（实际 ${remoteTotal}）`)
  // 1.7.0：调试账必须是**只读**（无入参）—— 面板只许看，不许改账。
  const dbg = TYPERT.invocations.find((i) => i.id === 'sage-mem#memory/recallDebug')
  ok(!!dbg && dbg.parameters.length === 0, 'memory/recallDebug 存在且无入参（只读）')
  // 2.0.0：冲突面 6 条，全部挂在 conflict namespace 下，且都指向 gateways/conflict.js。
  // 3.0.0 再加一条 conflict/applyResolution（跨设备冲突裁决）= 7 条。
  const conflictInvs = TYPERT.invocations.filter((i) => i.service === 'conflict')
  ok(conflictInvs.length === 7, `conflict.* 7 条（实际 ${conflictInvs.length}）`)
  ok(conflictInvs.every((i) => i.namespace === 'conflict'), 'conflict.* 的 namespace 都是 conflict')
  // 3.1.0：同步面 2 条（devices / run）。与 conflict 一样单独钉住 —— 总数对了不代表
  // 「两条都在 sync 面上」，而 namespace 写错的表现是「整个同步页签消失」。
  const syncInvs = TYPERT.invocations.filter((i) => i.service === 'sync')
  ok(syncInvs.length === 2, `sync.* 2 条（实际 ${syncInvs.length}）`)
  ok(syncInvs.every((i) => i.namespace === 'sync'), 'sync.* 的 namespace 都是 sync')

  // ⚠️ 0.2.x 宿主的客户端 RemoteNamespaceService（继承 Cordis Service）原型上已占用的方法名。
  // 客户端声明同名方法 → `ctx.remote.$mount` 的 `assertMethodAvailable` 抛错 →
  // **整个 client 插件 activate 失败**（不是单个按钮失效）。2026-10-27 真机踩过
  // `conflict/remove`（`client api: method "conflict/remove" conflicts with its namespace service`）。
  // 这份名单只列**已确认**的（来源是宿主异常原文）；以后新加 remote 再撞同类错时补进来。
  const CLIENT_RESERVED_METHODS = new Set(['remove'])
  const clash = TYPERT.invocations.filter((i) => CLIENT_RESERVED_METHODS.has(i.method)).map((i) => i.id)
  ok(clash.length === 0, '没有任何 remote 方法名撞上宿主客户端命名空间的保留名', clash.join(','))
}

// ── 5. 纯逻辑层不许碰 IO（2.10.2 模块化的第二件） ──────────────────
// 为什么单列一组：`size-policy.js`（判据）与 `trim-plan.js`（切分）是「同一句话只许说一次」
// 的落点 —— 写入回执、库健康审计、工具面三处消费者共用它们。一旦有人在里面
// `import fs`（哪怕只想瞄一眼磁盘），它就再也不能对着字符串做单测，还会在 import 时
// 带上环境依赖；而**写盘的安全性只该由 `memory/trim-archive.js` 一处承担**
// （写序见 docs/size-governance-contract.md §3）。
//
// 与第 2 组的分工：那组管「谁能认识谁」（依赖方向），本组管「能不能碰环境」（纯度）。
group('5. 纯逻辑层：判据与切分不许 import fs')
{
  // 2.19.0 加入 `autodream/session-search-policy.js`：搜索的覆盖率口径、上限选择、
  // 命中窗口与文案全在它里面，而它必须能对着字符串与假对象断言 —— 会话搜索那套账
  // 之所以曾经算不清，就是因为「选谁 / 切多宽 / 怎么说」和 readdir / zstd 混在一个函数里。
  // 2.25.0 加入 `mirror/policy.js`：白名单判据（「哪条记忆可以被外面看见」）必须能对着
  // 字符串断言 —— 它的故障形态是「安静地导出一条本不该导的」，没有任何异常会把它喊出来。
  const PURE = ['memory/size-policy.js', 'memory/trim-plan.js', 'autodream/session-search-policy.js', 'mirror/policy.js']
  for (const rel of PURE) {
    const f = all.find((x) => x.rel === rel)
    ok(!!f, `${rel} 存在（守卫的靶子）`)
    if (!f) continue
    const imps = importsOf(f.src)
    const nodeImports = imps.filter((i) => i.startsWith('node:') || i === 'fs' || i === 'fs/promises')
    ok(nodeImports.length === 0,
      `${rel} 零 node 内建 import（纯函数：可对字符串断言、import 时不读环境）`,
      nodeImports.join(','))
    // 静态 import 拦住了，还要拦绕法：`await import('node:fs')` 与 `require('fs')`。
    ok(!/(?:await\s+import|\brequire)\s*\(\s*['"](?:node:)?fs(?:\/promises)?['"]/.test(stripComments(f.src)),
      `${rel} 没有 require / 动态 import fs 的绕法`)
  }
  // 【反向对照】真正写盘的那个模块**必须**能用 node 内建 —— 否则上面两条可能只是「谁都不许」。
  const io = all.find((x) => x.rel === 'memory/trim-archive.js')
  ok(!!io && importsOf(io.src).some((i) => i.startsWith('node:')),
    '【反向对照】写盘的 trim-archive.js 允许 import node 内建（判据是「纯逻辑层」而不是「所有文件」）',
    io ? importsOf(io.src).join(',') : '文件不存在')
  // 【反向对照】2.19.0：与纯策略同域的 **IO 适配层**必须真的带 node 内建，
  // 否则「policy 是纯的」可能只是因为整条搜索都不碰盘（那就自相矛盾了）。
  const searchIo = all.find((x) => x.rel === 'autodream/session-search.js')
  ok(!!searchIo && importsOf(searchIo.src).some((i) => i.startsWith('node:')),
    '【反向对照】session-search.js 是 IO 层，必须 import node 内建（纯的是 policy，不是整条搜索）',
    searchIo ? importsOf(searchIo.src).join(',') : '文件不存在')
}

console.log(`\n结果：${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
