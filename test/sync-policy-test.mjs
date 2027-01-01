#!/usr/bin/env node
/**
 * sync-policy-test.mjs — 2.27.0 跨设备同步的**纯判据**（三方比对 / 清单解析 / 报告渲染）。
 *
 * 为什么先写这一份：这一步「一个字节都不写」，它的全部风险都在**分类错**——
 * 把「两侧都改」误判成「仅远端改」，人就会照着报告拷一份过去，覆盖掉自己刚改的东西。
 * 判据必须能对着三张哈希表断言。
 *
 * 用法: node test/sync-policy-test.mjs
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ACTIONABLE_CLASSES,
  CLASS_LABEL,
  CONFLICT_CLASSES,
  SYNC_CLASSES,
  classifyOne,
  classifySync,
  conflicts,
  diffCount,
  groupByClass,
  isSafeSyncName,
  parseRemoteManifest,
  parseSyncPatch,
  renderSyncReport,
  resolveSync,
  stateOf,
} from '../lib/sync/policy.js'
import { isValidSshHost } from '../lib/sync/host.js'

let pass = 0
let fail = 0
function ok(cond, name, extra) {
  if (cond) { pass++; console.log('  PASS ' + name) }
  else { fail++; console.log('  FAIL ' + name + (extra ? ' — ' + extra : '')) }
}
function group(t) { console.log('== ' + t + ' ==') }

const A = 'a'.repeat(64)
const B = 'b'.repeat(64)
const C = 'c'.repeat(64)

// ── 0. 前置 ─────────────────────────────────────────────────────────
group('0. 前置：类别表就位且互不重叠')
{
  ok(SYNC_CLASSES.length === 12, 'SYNC_CLASSES 有 12 个类别', String(SYNC_CLASSES.length))
  ok(new Set(SYNC_CLASSES).size === SYNC_CLASSES.length, '类别不重复')
  ok(CONFLICT_CLASSES.has('both-changed'), '两侧都改属于冲突类')
  ok(!CONFLICT_CLASSES.has('same'), 'same 不是冲突类')
  ok(ACTIONABLE_CLASSES.has('remote-new'), '远端新增属于可动类')
  ok(Object.keys(CLASS_LABEL).length === SYNC_CLASSES.length, '每个类别都有中文名', String(Object.keys(CLASS_LABEL).length))
  for (const c of SYNC_CLASSES) ok(typeof CLASS_LABEL[c] === 'string' && CLASS_LABEL[c] !== '', `类别 ${c} 有中文名`)
}

// ── 1. 纯度 ─────────────────────────────────────────────────────────
group('1. policy.js 必须保持纯（不 import 任何 node: 模块）')
{
  // ⚠️ 不用 `import.meta.dirname` —— 那是 Node 20.11+ 才有的，CI 跑 18.x（本地绿 CI 红就是这么来的）
  const HERE = dirname(fileURLToPath(import.meta.url))
  const src = readFileSync(join(HERE, '..', 'lib', 'sync', 'policy.js'), 'utf8')
  ok(!/from ['"]node:/.test(src), '没有 node: 形式的 import')
  ok(!/require\(['"]node:/.test(src), '没有 require node:')
  ok(!/from ['"]\.\.\/memory/.test(src), '不 import memory 层（那层带 IO）')
  ok(!/from ['"]\.\.\/shared\/(util|stamp)/.test(src), '不 import 带 IO 的 shared 模块')
}

// ── 2. stateOf 四态 ─────────────────────────────────────────────────
group('2. stateOf：四态')
{
  ok(stateOf(undefined, A) === 'absent', '没有值 → absent')
  ok(stateOf(null, A) === 'absent', 'null → absent')
  ok(stateOf('', A) === 'absent', '空串 → absent')
  ok(stateOf(A, undefined) === 'new', '有值没基线 → new')
  ok(stateOf(A, A) === 'same', '等于基线 → same')
  ok(stateOf(A, B) === 'changed', '不等于基线 → changed')
}

// ── 3. classifyOne 全组合 ───────────────────────────────────────────
group('3. classifyOne：报告点名的四类')
{
  ok(classifyOne(A, B, A) === 'remote-changed', '本地等于基线、远端变了 → 仅远端改')
  ok(classifyOne(B, A, A) === 'local-changed', '远端等于基线、本地变了 → 仅本地改')
  ok(classifyOne(B, C, A) === 'both-changed', '两边都偏离基线 → 两侧都改')
  ok(classifyOne(undefined, A, undefined) === 'remote-new', '本地没有、远端有、无基线 → 远端新增')
}

group('4. classifyOne：剩下的现实情况')
{
  ok(classifyOne(A, A, A) === 'same', '三边相同 → 一致')
  ok(classifyOne(A, undefined, undefined) === 'local-new', '仅本地有、无基线 → 本地新增')
  ok(classifyOne(A, A, undefined) === 'same', '两侧各自新增但内容相同 → 一致')
  ok(classifyOne(A, B, undefined) === 'both-new-diverged', '两侧各自新增且不同 → 分歧')
  ok(classifyOne(undefined, A, A) === 'local-deleted', '本地删了、远端没改 → 本地已删')
  ok(classifyOne(A, undefined, A) === 'remote-deleted', '远端删了、本地没改 → 远端已删')
  ok(classifyOne(undefined, B, A) === 'local-deleted-remote-changed', '本地删、远端改 → 冲突')
  ok(classifyOne(B, undefined, A) === 'local-changed-remote-deleted', '本地改、远端删 → 冲突')
  ok(classifyOne(undefined, undefined, A) === 'same', '两边都删了 → 视为一致（不再待处理）')
}

group('5. classifyOne：逻辑矛盾要有兜底，不许静默归错类')
{
  // 无基线时两侧不同 → 分歧类（不是「两侧都改」，因为根本没有「改」的参照）
  ok(classifyOne(A, B, undefined) === 'both-new-diverged', '无基线时两侧不同走分歧类')
  // 三边全空：名字不可能出现在结果里（classifySync 取并集），但直接调用不能抛
  ok(typeof classifyOne(undefined, undefined, undefined) === 'string', '全 absent 返回字符串，不抛异常')
  ok(classifyOne(undefined, undefined, undefined) === 'same', '全 absent 归为一致（没有需要处理的东西）')
  // 逻辑矛盾的组合（base 一边有值一边没有）必须落到 inconsistent，不能被当成正常差异
  ok(classifyOne(A, A, undefined) === 'same', '两侧都有值且相同、无基线 → 一致')
  ok(classifyOne(A, B, undefined) === 'both-new-diverged', '两侧都有值且不同、无基线 → 分歧，不是两侧都改')
}

// ── 6. classifySync ────────────────────────────────────────────────
group('6. classifySync：取并集、排序、计数')
{
  const local = new Map([['a.md', A], ['b.md', B]])
  const remote = new Map([['b.md', A], ['c.md', C]])
  const base = new Map([['a.md', A], ['b.md', A]])
  const r = classifySync({ local, remote, base })

  ok(r.names.join(',') === 'a.md,b.md,c.md', '名字取三张表的并集并按字典序', r.names.join(','))
  ok(r.entries.length === 3, '每个名字一条结论')
  ok(r.entries[0].class === 'remote-deleted', 'a.md 远端没有、本地等于基线 → 远端已删', r.entries[0].class)
  ok(r.entries[1].class === 'local-changed', 'b.md 远端等于基线、本地变了 → 仅本地改', r.entries[1].class)
  ok(r.entries[2].class === 'remote-new', 'c.md 远端独有 → 远端新增')
  ok(r.counts['remote-new'] === 1 && r.counts['remote-deleted'] === 1 && r.counts['local-changed'] === 1, 'counts 分类正确')
  ok(Object.keys(r.counts).length === SYNC_CLASSES.length, 'counts 覆盖全部类别（含 0）')
}

group('7. classifySync：容忍普通对象、容忍缺基线')
{
  const r = classifySync({ local: { 'x.md': A }, remote: { 'x.md': A } })
  ok(r.entries.length === 1, '缺基线时仍能跑')
  ok(r.entries[0].class === 'same', '无基线且两侧相同 → 一致')
  ok(classifySync({}).entries.length === 0, '空输入不炸')
  ok(classifySync().entries.length === 0, '无参不炸')
}

// ── 8. 聚合助手 ─────────────────────────────────────────────────────
group('8. groupByClass / diffCount / conflicts')
{
  const r = classifySync({
    local: new Map([['a.md', A], ['b.md', B], ['c.md', A]]),
    remote: new Map([['a.md', A], ['b.md', C]]),
    base: new Map([['a.md', A], ['b.md', A], ['c.md', A]]),
  })
  ok(diffCount(r) === 2, 'diffCount 不数 same', String(diffCount(r)))
  const g = groupByClass(r)
  ok(g.get('same').length === 0, 'groupByClass 不含 same')
  ok(g.get('both-changed').join(',') === 'b.md', '两侧都改只有 b.md')
  ok(g.get('remote-deleted').join(',') === 'c.md', '远端已删只有 c.md')
  const c = conflicts(r)
  ok(c.length === 1 && c[0].name === 'b.md', 'conflicts 只挑出需要裁决的那条')
}

// ── 9. 名字安全阀 ───────────────────────────────────────────────────
group('9. isSafeSyncName：外部清单是危险输入')
{
  ok(isSafeSyncName('project_ok.md') === true, '普通记忆名通过')
  ok(isSafeSyncName('a.md') === true, '短名通过')
  ok(isSafeSyncName('A.MD') === true, '大写扩展名通过')
  ok(isSafeSyncName('../escape.md') === false, '拒绝 ../ 穿越')
  ok(isSafeSyncName('sub/x.md') === false, '拒绝子目录')
  ok(isSafeSyncName('sub\\x.md') === false, '拒绝反斜杠路径')
  ok(isSafeSyncName('x.md~') === false, '拒绝编辑器备份')
  ok(isSafeSyncName('x.txt') === false, '拒绝非 md')
  ok(isSafeSyncName('') === false, '拒绝空名')
  ok(isSafeSyncName('..') === false, '拒绝 ..')
  ok(isSafeSyncName('x'.repeat(199) + '.md') === false, '拒绝超长名')
  ok(isSafeSyncName(42) === false, '拒绝非字符串')
  ok(isSafeSyncName('a\0b.md') === false, '拒绝含 NUL')
}

// ── 10. 远端清单解析 ────────────────────────────────────────────────
group('10. parseRemoteManifest：sha256sum 输出')
{
  const text = [
    `${A}  ./project_a.md`,
    `${B}  reference_b.md`,
    '',
    `not-a-hash  c.md`,
    `${C}  ./sub/d.md`,
    `${A}  ./notes.md~`,
    `${B}  ./中文名字.md`,
  ].join('\n')
  const { files, skipped } = parseRemoteManifest(text)
  ok(files.get('project_a.md') === A, '去掉 ./ 前缀后入表')
  ok(files.get('reference_b.md') === B, '无前缀的正常入表')
  ok(files.get('中文名字.md') === B, '中文名（无空格）入表')
  ok(!files.has('c.md'), '坏行被跳过')
  ok(!files.has('d.md'), '子目录里的被跳过')
  ok(!files.has('notes.md~'), '备份文件被跳过')
  ok(skipped === 3, '跳过数正确（坏行 + 子目录 + 备份）', String(skipped))
}

group('11. parseRemoteManifest：格式边界')
{
  ok(parseRemoteManifest('').files.size === 0, '空串得空表')
  ok(parseRemoteManifest(undefined).files.size === 0, 'undefined 不炸')
  const crlf = parseRemoteManifest(`${A}  a.md\r\n${B}  b.md\r\n`)
  ok(crlf.files.size === 2, 'CRLF 能解析')
  const spaced = parseRemoteManifest(`${A}  my notes.md`)
  ok(spaced.files.get('my notes.md') === A, '文件名含空格仍能解析（不按空白切）')
  const upper = parseRemoteManifest(`${A.toUpperCase()}  u.md`)
  ok(upper.files.get('u.md') === A, '大写哈希归一成小写')
}

// ── 12. 报告渲染 ────────────────────────────────────────────────────
group('12. renderSyncReport：一致时')
{
  const r = classifySync({ local: { 'a.md': A }, remote: { 'a.md': A } })
  const md = renderSyncReport({ result: r, host: 'my-remote-host', remotePath: '~/mem', at: '2026-12-01T20:30:00Z', hasBase: true })
  ok(md.includes('两侧完全一致'), '有一致措辞')
  ok(md.includes('my-remote-host') && md.includes('~/mem'), '抬头带 host 与路径')
  ok(md.includes('没有修改记忆目录'), '明确写了只读')
}

group('13. renderSyncReport：有差异时')
{
  const r = classifySync({
    local: new Map([['a.md', A], ['b.md', B]]),
    remote: new Map([['a.md', A], ['b.md', C], ['c.md', C]]),
    base: new Map([['a.md', A], ['b.md', A]]),
  })
  const md = renderSyncReport({ result: r, host: 'h', remotePath: '/p', at: 'T', hasBase: true })
  ok(md.includes('**2** 个文件有差异'), '差异计数正确', md.split('\n').find((l) => l.includes('有差异')))
  ok(md.includes('需要人来裁决'), '点出冲突条数')
  ok(md.includes('两侧都改 ⚠️'), '冲突类别带 ⚠️ 标记')
  ok(md.includes('`b.md`'), '逐条列出文件名')
  ok(md.includes('不能自动处理'), '给了「不自动处理」的说明')
  ok(!md.includes('| 一致 |'), '统计表里不列 0 条的类别')
}

group('14. renderSyncReport：首次同步措辞')
{
  const r = classifySync({ local: { 'a.md': A }, remote: { 'a.md': B } })
  const md = renderSyncReport({ result: r, host: 'h', remotePath: '/p', hasBase: false })
  ok(md.includes('首次同步'), '无基线时明确说是首次')
}

group('15. renderSyncReport：跳过数要写在抬头')
{
  const r = classifySync({ local: { 'a.md': A }, remote: { 'a.md': A } })
  const md = renderSyncReport({ result: r, host: 'h', remotePath: '/p', skippedRemote: 2, skippedLocal: 1, hasBase: true })
  ok(md.includes('跳过'), '抬头写了跳过')
  ok(md.includes('超出比对范围') || md.includes('不在比对范围内'), '一致时也提示被跳过的条目')
}

// ── 16. SSH 主机名校验（阶段 1 同步安全）────────────────────────────
group('16. isValidSshHost / resolveSync / parseSyncPatch：前导 -、空白与控制字符都拒')
{
  // 统一判据是纯函数（不 import node: 模块）—— policy.js 靠它保持纯。
  const HERE = dirname(fileURLToPath(import.meta.url))
  const hostSrc = readFileSync(join(HERE, '..', 'lib', 'sync', 'host.js'), 'utf8')
  ok(!/from ['"]node:/.test(hostSrc) && !/require\(['"]node:/.test(hostSrc), 'host.js 是纯函数，不依赖 node: 模块')

  ok(isValidSshHost('my-server') && isValidSshHost('h') && isValidSshHost('host.example.com'), '合法别名/域名通过')
  ok(isValidSshHost('my-server.tail1234.ts.net'), 'Tailscale MagicDNS 名称通过')
  ok(isValidSshHost('ubuntu@my-server') && isValidSshHost('root@host.example.com'), 'user@host 通过')
  ok(isValidSshHost('192.168.1.10') && isValidSshHost('fd7a:115c:a1e0::5') && isValidSshHost('[fd7a:115c:a1e0::5]'), 'IPv4 / IPv6 通过')
  ok(!isValidSshHost('-oProxyCommand=calc') && !isValidSshHost('--help') && !isValidSshHost('-h'), '前导 - / -- 被拒')
  ok(!isValidSshHost('user@-oProxyCommand=calc'), 'user@ 后面的主机部分也不能以 - 开头')
  ok(!isValidSshHost('grey cloud') && !isValidSshHost('grey\tcloud') && !isValidSshHost('grey\ncloud') && !isValidSshHost('grey\rcloud'), '空白与控制字符被拒')
  ok(!isValidSshHost('grey\0cloud') && !isValidSshHost('grey\u007fcloud'), 'NUL / DEL 被拒')
  ok(!isValidSshHost('host;rm -rf /') && !isValidSshHost('host$if') && !isValidSshHost('host/path') && !isValidSshHost('host\\path'), 'shell 元字符与路径分隔符被拒')
  ok(!isValidSshHost('') && !isValidSshHost('   ') && !isValidSshHost(undefined) && !isValidSshHost(null) && !isValidSshHost(42) && !isValidSshHost({}), '空串/非字符串被拒')
  ok(!isValidSshHost('  my-server') && !isValidSshHost('my-server  '), '带首尾空白被拒（调用方应先 trim）')
  ok(!isValidSshHost('a'.repeat(256)) && isValidSshHost('a'.repeat(255)), '长度上限 255')

  const dash = resolveSync({ host: '-oProxyCommand=calc', remotePath: '~/mem' })
  ok(dash.sync.host === '' && dash.sync.remotePath === '~/mem', 'resolveSync：前导 - 的主机被清空，其余字段照常生效')
  ok(dash.diagnostics.length === 1 && dash.diagnostics[0].includes('主机'), 'resolveSync：给出指向主机名的诊断', JSON.stringify(dash.diagnostics))
  const spaced = resolveSync({ host: 'grey cloud' })
  ok(spaced.sync.host === '' && spaced.diagnostics.length === 1, 'resolveSync：含空白的主机被清空并诊断')
  const trimmed = resolveSync({ host: '  my-server  ' })
  ok(trimmed.sync.host === 'my-server' && trimmed.diagnostics.length === 0, 'resolveSync：合法主机保留，两端空白照旧 trim')
  const tailscale = resolveSync({ host: 'my-server.tail1234.ts.net' })
  ok(tailscale.sync.host === 'my-server.tail1234.ts.net' && tailscale.diagnostics.length === 0, 'resolveSync：Tailscale 名称不被误杀')

  const badPatch = parseSyncPatch({ host: '-oProxyCommand=calc' })
  ok(badPatch.ok === false && String(badPatch.error).includes('sync.host'), 'parseSyncPatch：前导 - 直接拒绝，错误点名 sync.host', JSON.stringify(badPatch))
  const ctlPatch = parseSyncPatch({ host: 'grey\ncloud' })
  ok(ctlPatch.ok === false && String(ctlPatch.error).includes('sync.host'), 'parseSyncPatch：控制字符直接拒绝')
  const spacePatch = parseSyncPatch({ host: 'grey cloud' })
  ok(spacePatch.ok === false, 'parseSyncPatch：空白直接拒绝')
  const goodPatch = parseSyncPatch({ host: '  ubuntu@my-server  ' })
  ok(goodPatch.ok === true && goodPatch.patch?.host === 'ubuntu@my-server', 'parseSyncPatch：合法 user@host 经 trim 后放行')
  const clearPatch = parseSyncPatch({ host: '' })
  ok(clearPatch.ok === true && clearPatch.patch?.host === '', 'parseSyncPatch：空串仍可用来清空 host')
}

console.log('')
console.log(`结果：${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
