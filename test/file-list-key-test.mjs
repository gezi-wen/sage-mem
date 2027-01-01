#!/usr/bin/env node
/**
 * 文件列表的卡片 `key` 必须唯一（2026-12-06）。
 *
 * 用户报的现象：某条记忆在「类型筛选」下明明被筛掉，却一直挂在列表最上面，
 * 而且点「清除全部」/ 切标签几次之后**会变成好几张同样的卡**。
 *
 * 真因不在筛选，在 `key`：
 *   `FilesView` 原来写的是 `key: it.file`，而 `it.file` 只是 **basename** ——
 *   活动项与归档项的 file 会撞（实测库里 `project_sage-mem-history.md` 在 `memory/`
 *   与 `memory/archive/` 各有一份，前者 type=project、后者 type=reference）。
 *   同一个列表里出现两个相同 key 之后，React 的 diff 从此错位：切换筛选时该移除的
 *   节点残留，每切一次多留一张。
 *
 * 为什么这个 bug 特别难查（记在这里，省下次的时间）：
 *   数据是干净的（`listMemoryFiles` 实读 114 条、无重复）、筛选判据是对的
 *   （用真实数据重演「用户+反馈」筛选，结果里 0 条 sage-mem-history）、
 *   `FilesView` 也确实只渲染 `filtered` —— 三处都正确，**只有 key 不唯一**。
 *   所以「按 code review 不可能发生」的判断在渲染层失效了一次。
 *
 * 本套件验四件事：
 *   1. 活动 + 归档同名时，两张卡片的 key **不相同**；
 *   2. 来源可辨：活动 `act:` 前缀、归档 `arch:` 前缀；
 *   3. **反向对照**：同一组夹具若退回裸 `it.file`，key 一定会撞 ——
 *      证明这组数据真的能命中那个 bug，不是摆着好看；
 *   4. 一整个混合列表里 key 全局唯一。
 *
 * 做法：把真实分片（05 / 55 / 50 / 72）拼进 vm，用迷你 react 创建元素；
 * 包一层 `h` 抓 `props.key`（迷你 react 自己不保留 key，所以必须从创建处取）。
 *
 * 用法: node test/file-list-key-test.mjs
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import vm from 'node:vm'
import { makeMiniReact, makeFakeDocument } from './_client-vm-harness.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const PARTS = [
  'client/05-shared.js', // TYPE_META / fmtSize 等共享基元
  'client/55-i18n-memory-zh.js', // ZH 字典（纯数据）
  'client/55-i18n-memory-en.js', // EN 字典（纯数据）
  'client/55-i18n-memory.js', // t / typeLabel（胶水，依赖上面两份字典）
  'client/50-shared-ui.js', // Card / ArchivedCard
  'client/72-files-view.js', // 被测组件 FilesView
]
const SOURCE = new Map(PARTS.map((rel) => [rel, readFileSync(join(ROOT, rel), 'utf8')]))

let pass = 0
let fail = 0
const ok = (cond, name, extra = '') => {
  if (cond) { pass++; console.log('  PASS ' + name) }
  else { fail++; console.log('  FAIL ' + name + (extra ? '\n       ' + extra : '')) }
}
const group = (t) => console.log('\n── ' + t + ' ──')

/** 拼真实分片 → vm 里跑；顺带把 `h(...)` 里带 key 的调用记下来。 */
function loadFilesView() {
  const rt = makeMiniReact()
  const captured = []
  const sandbox = {
    __testReact: rt.api,
    __captured: captured,
    document: makeFakeDocument(),
    console: { log() {}, warn() {}, error() {} },
  }
  vm.createContext(sandbox)
  const prelude = [
    'const react = __testReact;',
    'const __h = react.createElement;',
    'const h = function (type, props) {',
    '  if (props && Object.prototype.hasOwnProperty.call(props, "key")) {',
    '    __captured.push({ kind: typeof type === "function" ? (type.name || "?") : String(type), key: props.key });',
    '  }',
    '  return __h.apply(null, arguments);',
    '};',
  ].join('\n')
  const code = PARTS.map((rel) => SOURCE.get(rel)).join('\n') +
    '\n;globalThis.__flk = { FilesView: FilesView };\n'
  vm.runInContext(prelude + '\n' + code, sandbox, { filename: 'client/05+55+50+72 (file-list-key)' })
  return { api: sandbox.__flk, captured }
}

/** Section 真传的那一整套 props（只列 FilesView 会读到的）。 */
function makeProps(filtered, overrides = {}) {
  return Object.assign({
    loading: false, totalCount: filtered.length,
    openAdd() {}, createIndexSkeleton() {},
    statusFilter: 'all', setStatusFilter() {},
    items: filtered.filter((x) => x.archived !== true),
    archiveItems: filtered.filter((x) => x.archived === true),
    filtered,
    setTypeFilter() {}, setTagFilter() {}, setQuery() {},
    busy: false, restoring: null,
    archDelete: null, archEdit: null, archLoad: false, archSaving: false,
    archText: '', setArchText() {}, openArchEdit() {}, saveArchEdit() {}, cancelArchEdit() {},
    restoreFile() {}, setArchDelete() {}, setArchEdit() {}, deleteArchivedFile() {},
    expanded: {},
    onToggleExpanded() {},
    deleting: null, archiving: null, archiveReason: '',
    setArchiveReason() {}, setArchiving() {}, setDeleting() {},
    confirmArchive() {}, toggleLock() {}, openEdit() {}, confirmDelete() {},
  }, overrides)
}

const ACTIVE = [
  { file: 'x.md', type: 'project', description: '活动的那一份', size: 100, tags: [] },
  { file: 'y.md', type: 'feedback', description: '另一条活动记忆', size: 100, tags: [] },
]
const ARCHIVED = [
  // 与活动项**同名**：这正是用户库里的形状（memory/ 与 memory/archive/ 各一份）
  { file: 'x.md', type: 'reference', description: '归档的那一份（与活动同名）', size: 100, tags: [], archivedAt: '2026-11-15', archivedReason: '整理', revision: 'r-x' },
  { file: 'z.md', type: 'project', description: '另一条归档', size: 100, tags: [], archivedAt: '2026-11-16', archivedReason: '整理', revision: 'r-z' },
]
const MIXED = ACTIVE.concat(ARCHIVED.map((x) => Object.assign({}, x, { archived: true })))

const { api, captured } = loadFilesView()

group('1. 取到真实组件')
ok(typeof api.FilesView === 'function', '从真实分片里取到 FilesView（不是复制品）')

group('2. 活动 + 归档同名 → key 必须不同（这条是本次的修复本体）')
{
  captured.length = 0
  const tree = api.FilesView(makeProps(MIXED))
  ok(!!tree, '渲染出列表根节点（不是空态）')
  const listCards = captured.filter((c) => c.kind === 'Card' || c.kind === 'ArchivedCard')
  ok(listCards.length === MIXED.length, `每一条都创建了卡片（${listCards.length} / ${MIXED.length}，容器 div 不计）`, JSON.stringify(captured))

  const xKeys = listCards.filter((c) => String(c.key).endsWith('x.md')).map((c) => c.key)
  ok(xKeys.length === 2, `同名的 x.md 有两张卡（实际 ${xKeys.length}）`, JSON.stringify(xKeys))
  ok(xKeys[0] !== xKeys[1], '**两张同名卡片的 key 不相同**（修前这里是同一个字符串）', JSON.stringify(xKeys))
  ok(xKeys.includes('act:x.md') && xKeys.includes('arch:x.md'),
    '来源可辨：活动 `act:x.md`、归档 `arch:x.md`', JSON.stringify(xKeys))

  const keys = listCards.map((c) => c.key)
  ok(new Set(keys).size === keys.length, '整个混合列表里 key 全局唯一', JSON.stringify(keys))
}

group('3. 反向对照：裸 it.file 在这组夹具上一定会撞')
{
  // 如果修复退回 `key: it.file`，两张 x.md 的 key 就是同一个值 —— 这条证明夹具能命中 bug。
  const naive = MIXED.map((it) => it.file)
  ok(new Set(naive).size < naive.length,
    `裸 it.file 会重复（${naive.length} 条 → ${new Set(naive).size} 个唯一值）`, JSON.stringify(naive))
  const dup = [...new Set(naive.filter((x, i) => naive.indexOf(x) !== i))]
  ok(dup.length === 1 && dup[0] === 'x.md', '撞的正是那一对同名的 x.md', JSON.stringify(dup))
}

group('4. 只有活动项时 key 仍然带前缀（前缀不是「归档专属」）')
{
  captured.length = 0
  api.FilesView(makeProps(ACTIVE))
  const keys = captured.filter((c) => c.kind === 'Card').map((c) => c.key)
  ok(keys.length === ACTIVE.length, `两张活动卡都捕获到（${keys.length}）`)
  ok(keys.every((k) => String(k).startsWith('act:')), '活动项一律 `act:` 前缀', JSON.stringify(keys))
}

console.log(`\n结果：${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
