#!/usr/bin/env node
/**
 * 3.0.0 第 4 步 · 「跨设备差异」的**纯函数侧**：`smemLineDiff`（设计稿 §5 的 U3 / U4）。
 *
 * 为什么单独一份、而不是塞进 `client-render-test.mjs`：diff 是纯函数 —— 输入两段正文、
 * 输出一串带行号的操作。渲染层能验的是「这行字在不在」，验不了「第 4 行被折叠成 skip:4」
 * 这种**结构**；而 diff 错了的样子恰恰不是白屏，是「看起来对、行号全错位」。
 *
 * 做法照 `todo-board-render-test.mjs`：从 `client/*.js` 读**真分片**、在 vm 里求值，
 * 取回函数本体 —— 不复制一份实现（复制品会慢慢跑偏，duplication-test 也盯着这件事）。
 *
 * 用法: node test/sync-diff-test.mjs
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { runFragments } from './_client-vm-harness.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))

/**
 * 只拼这一个分片。
 *
 * 它顶层的两处依赖都不需要真宿主：样式注入走 `typeof document === "undefined"` 直接返回；
 * 其余名字（`react` / `h` / `t` / `Confirm` / `stableRemote` / `detail`）**只出现在组件体内**，
 * 求值期不执行 —— 所以不必把 05 / 50 / 55 一起拖进来。
 */
const PARTS = ['client/70-ext-sync.js']

let pass = 0
let fail = 0
const ok = (cond, name, extra = '') => {
  if (cond) { pass++; console.log('  PASS ' + name) }
  else { fail++; console.log('  FAIL ' + name + (extra ? '\n       ' + extra : '')) }
}
const group = (t) => console.log(`\n── ${t} ──`)

const sandbox = { console, exports: {} }
const sources = PARTS.map((rel) => readFileSync(join(ROOT, rel), 'utf8'))
runFragments(PARTS, sources, sandbox, [
  'globalThis.__syncDiff = { smemLineDiff };',
].join('\n'))

const smemLineDiff = sandbox.__syncDiff && sandbox.__syncDiff.smemLineDiff
/** 简短别名，本文件里用得多。 */
const diff = (a, b, opts) => smemLineDiff(a, b, opts)

/** 造 n 行：`f(i)` 拿到 0 起的下标。 */
const lines = (n, f) => Array.from({ length: n }, (_, i) => f(i))

/** 把操作串压成便于逐条比较的形状。 */
const shapeOf = (ops) => ops.map((o) => (o.tag === 'skip' ? 'skip:' + o.count : o.tag + ':' + o.text))

function main() {
  ok(typeof smemLineDiff === 'function', '取到了分片里的 smemLineDiff（真源码，不是复制品）')
  if (typeof smemLineDiff !== 'function') return

  // ── U3：只差一行 → del 一条、ins 一条，其余 ctx ──────────────────────────
  group('U3 · 两份只差一行')
  {
    const a = ['# 标题', '', '第一段', '第二段', '第三段', '尾巴'].join('\n')
    const b = ['# 标题', '', '第一段', '第二段（远端改过）', '第三段', '尾巴'].join('\n')
    const r = diff(a, b)
    ok(r.tooBig === false && r.same === false, '不是 tooBig、也不是 same')
    ok(r.aLines === 6 && r.bLines === 6, `行数各 6（实际 ${r.aLines} / ${r.bLines}）`)
    const dels = r.ops.filter((o) => o.tag === 'del')
    const ins = r.ops.filter((o) => o.tag === 'ins')
    ok(dels.length === 1 && ins.length === 1, `del / ins 各一条（实际 ${dels.length} / ${ins.length}）`)
    ok(dels[0] && dels[0].text === '第二段' && dels[0].aLine === 4,
      `删的是本地第 4 行（实际 ${dels[0] && dels[0].text} @ ${dels[0] && dels[0].aLine}）`)
    ok(ins[0] && ins[0].text === '第二段（远端改过）' && ins[0].bLine === 4,
      `增的是远端第 4 行（实际 ${ins[0] && ins[0].text} @ ${ins[0] && ins[0].bLine}）`)
    ok(r.ops.filter((o) => o.tag === 'ctx').length === 5,
      `其余 5 行是上下文（实际 ${r.ops.filter((o) => o.tag === 'ctx').length}）`)
    ok(r.ops.every((o) => o.tag === 'ctx' || o.aLine || o.bLine), '每个非 ctx 行都带行号（否则界面画不出行号列）')
    ok(r.folded === 0, '6 行的小文件没有可折叠的部分')
  }

  // ── 上下文 ±3：差异前后各 3 行在内，第 4 行被折起来 ────────────────────
  group('上下文 ±3')
  {
    const A = lines(16, (i) => 'L' + (i + 1))
    const B = A.slice()
    B[7] = 'L8-远端'
    const r = diff(A.join('\n'), B.join('\n'))
    ok(JSON.stringify(shapeOf(r.ops)) === JSON.stringify([
      'skip:4', 'ctx:L5', 'ctx:L6', 'ctx:L7', 'del:L8', 'ins:L8-远端',
      'ctx:L9', 'ctx:L10', 'ctx:L11', 'skip:5',
    ]), '形状 = 4 行折叠 / 3 行上文 / 一删一增 / 3 行下文 / 5 行折叠',
      JSON.stringify(shapeOf(r.ops)))
    ok(!r.ops.some((o) => o.text === 'L4'), '差异前第 4 行（L4）不在 ops 里 —— 它被折进 skip:4')
    ok(!r.ops.some((o) => o.text === 'L12'), '差异后第 4 行（L12）不在 ops 里 —— 它被折进 skip:5')
    ok(r.folded === 9, `折叠总数 = 9（实际 ${r.folded}）`)
    ok(r.full.length === 17, `完整结构 17 行（16 行 + 一删一增，实际 ${r.full.length}）`)
    ok(r.full[0].aLine === 1 && r.full[0].bLine === 1, '完整结构从第 1 行开始（展开全部靠它）')
    const fullSkips = r.full.filter((o) => o.tag === 'skip')
    ok(fullSkips.length === 0, '完整结构里没有折叠标记（那是 ops 的事）')
    // ctx 的 aLine / bLine 在折叠之后仍然对得上：L5 就是第 5 行
    const l5 = r.ops.find((o) => o.text === 'L5')
    ok(l5 && l5.aLine === 5 && l5.bLine === 5, `L5 的行号是 5/5（实际 ${l5 && (l5.aLine + '/' + l5.bLine)}）`)
    const del = r.ops.find((o) => o.tag === 'del')
    ok(del && del.aLine === 8 && del.bLine === undefined, '删掉的那行只带本地行号（远端没有它）')
    const ins = r.ops.find((o) => o.tag === 'ins')
    ok(ins && ins.bLine === 8 && ins.aLine === undefined, '新增的那行只带远端行号（本地没有它）')
  }

  // ── 相同文本：一个 del / ins 都不许有 ──────────────────────────────────
  group('相同文本')
  {
    const A = lines(12, (i) => 'L' + (i + 1)).join('\n')
    const r = diff(A, A)
    ok(r.same === true, 'same = true')
    ok(r.ops.length === 0, `ops 为空（实际 ${r.ops.length}）—— 界面给一句话，不铺一屏一样的正文`)
    ok(!r.ops.concat(r.full).some((o) => o.tag === 'del' || o.tag === 'ins'), 'ops / full 里都没有 del / ins')
    ok(r.full.length === 12, `完整结构仍是 12 行（实际 ${r.full.length}）`)
    ok(r.folded === 0, '没有折叠')
  }

  // ── 空文件 vs 非空：两侧各测一次 ────────────────────────────────────────
  group('空文件')
  {
    const r1 = diff('', 'a\nb')
    ok(r1.aLines === 0 && r1.bLines === 2, `行数 0 / 2（实际 ${r1.aLines} / ${r1.bLines}）`)
    ok(r1.same === false && r1.tooBig === false, '不是 same、也不是 tooBig')
    ok(r1.ops.filter((o) => o.tag === 'ins').length === 2 && r1.ops.filter((o) => o.tag === 'del').length === 0,
      '一侧全空 → 全是 ins')
    ok(r1.ops[0].bLine === 1 && r1.ops[1].bLine === 2, '远端行号 1、2（从 1 起算）')
    ok(r1.ops[0].aLine === undefined, 'ins 不带本地行号')

    const r2 = diff('a\nb', '')
    ok(r2.aLines === 2 && r2.bLines === 0, `反过来行数 2 / 0（实际 ${r2.aLines} / ${r2.bLines}）`)
    ok(r2.ops.filter((o) => o.tag === 'del').length === 2 && r2.ops.filter((o) => o.tag === 'ins').length === 0,
      '反过来 → 全是 del')
    ok(r2.ops[0].aLine === 1 && r2.ops[1].aLine === 2, '本地行号 1、2')

    const r3 = diff('', '')
    ok(r3.aLines === 0 && r3.bLines === 0 && r3.same === true, '两边都空 → same，0 行 0 行')
  }

  // ── U4：2000 行做、2001 行不做 ─────────────────────────────────────────
  group('U4 · 2000 行边界')
  {
    const big = lines(2000, (i) => 'L' + i)
    const big2 = big.slice()
    big2[999] = 'X999'
    const r = diff(big.join('\n'), big2.join('\n'))
    ok(r.tooBig === false, '正好 2000 行 → 仍然做 diff')
    ok(r.aLines === 2000 && r.bLines === 2000, `行数报的是 2000 / 2000（实际 ${r.aLines} / ${r.bLines}）`)
    ok(r.ops.some((o) => o.tag === 'del') && r.ops.some((o) => o.tag === 'ins'), '第 1000 行那一处差异找出来了')
    const del = r.ops.find((o) => o.tag === 'del')
    ok(del && del.aLine === 1000, `删的那行本地行号 1000（实际 ${del && del.aLine}）`)
    // 一步算式：2001 行（999 上文 + 一删一增 + 1000 下文）里只留「块前 3 + 块后 3 + 块本身 2」= 8 行。
    ok(r.folded === 1993, `只留差异块 ±3：折叠 2001 - 8 = 1993 行（实际 ${r.folded}）`)

    const over = lines(2001, (i) => 'L' + i)
    const r2 = diff(over.join('\n'), over.join('\n'))
    ok(r2.tooBig === true, '2001 行 → tooBig（即便两侧完全一样，也先按行数拦下）')
    ok(r2.aLines === 2001 && r2.bLines === 2001, `tooBig 也报行数（实际 ${r2.aLines} / ${r2.bLines}）`)
    ok(r2.ops.length === 0 && r2.full.length === 0, 'tooBig 时 ops / full 都为空（不假装做了 diff）')
    ok(r2.same === false, 'tooBig 时 same 恒 false（没比过就别说相同）')
    ok(!Object.prototype.hasOwnProperty.call(r2, 'sha'),
      'tooBig 的返回值里没有 sha —— 记录里本来就没有这个字段，界面不该编一个出来')

    const r3 = diff(big.join('\n'), over.join('\n'))
    ok(r3.tooBig === true && r3.aLines === 2000 && r3.bLines === 2001, '任一侧超线就整条不做（不只看长的那个）')
  }

  // ── 全异：一份 del 块 + 一份 ins 块，不炸 ───────────────────────────────
  group('全异（没有任何公共行）')
  {
    const r = diff('A1\nA2\nA3\nA4\nA5', 'B1\nB2\nB3\nB4\nB5')
    ok(r.same === false && r.tooBig === false, '既不是 same 也不是 tooBig')
    ok(r.ops.length === 10, `一条 del 块 + 一条 ins 块 = 10 行（实际 ${r.ops.length}）`)
    ok(r.ops.slice(0, 5).every((o) => o.tag === 'del') && r.ops.slice(5).every((o) => o.tag === 'ins'),
      '先整块删、再整块增（− 在上、+ 在下）')
    ok(r.ops.filter((o) => o.tag === 'skip').length === 0, '没有可折叠的上下文行')
    ok(r.ops[0].aLine === 1 && r.ops[4].aLine === 5, '删的那块本地行号 1..5')
    ok(r.ops[5].bLine === 1 && r.ops[9].bLine === 5, '增的那块远端行号 1..5')
  }

  // ── 行尾：CRLF / LF 混用不产生假差异 ───────────────────────────────────
  group('行尾 CRLF / LF')
  {
    const r = diff('a\r\nb\r\nc', 'a\nb\nc')
    ok(r.same === true, 'CRLF 与 LF 的同一份内容 → same（先归一化再切行）')
    ok(!r.full.some((o) => o.tag === 'del' || o.tag === 'ins'), '没有假差异')
    ok(r.aLines === 3 && r.bLines === 3, '行数仍是 3 / 3（\\r 不算一行）')

    const r2 = diff('a\r\nb\nc\rd', 'a\nb\nc\nd')
    ok(r2.same === true, '同一份正文里混用 CRLF / LF / 单独 CR → 也不算差异')

    const r3 = diff('a\r\nb', 'a\r\nb\r\nc')
    ok(r3.ops.filter((o) => o.tag === 'ins').length === 1 && r3.ops.filter((o) => o.tag === 'del').length === 0,
      '真的多了一行时仍然照常报 ins（归一化没把差异也吃掉）')
  }

  // ── 行号：挑一个「两头有公共段 + 两处差异」的例子逐条断言 ────────────────
  group('行号在折叠之后仍然对得上')
  {
    const A = lines(20, (i) => 'L' + (i + 1))
    const B = A.slice()
    B[4] = 'X5'
    B[15] = 'X16'
    const r = diff(A.join('\n'), B.join('\n'))
    // 「±3」算的是**差异块**，不是单个差异行：块 = 一删 + 一增两行，于是块前 3 行、块后 3 行。
    const expect = [
      ['skip', 1],
      ['ctx', 2, 2, 'L2'], ['ctx', 3, 3, 'L3'], ['ctx', 4, 4, 'L4'],
      ['del', 5, null, 'L5'], ['ins', null, 5, 'X5'],
      ['ctx', 6, 6, 'L6'], ['ctx', 7, 7, 'L7'], ['ctx', 8, 8, 'L8'],
      ['skip', 4],
      ['ctx', 13, 13, 'L13'], ['ctx', 14, 14, 'L14'], ['ctx', 15, 15, 'L15'],
      ['del', 16, null, 'L16'], ['ins', null, 16, 'X16'],
      ['ctx', 17, 17, 'L17'], ['ctx', 18, 18, 'L18'], ['ctx', 19, 19, 'L19'],
      ['skip', 1],
    ]
    const got = r.ops.map((o) => (o.tag === 'skip'
      ? ['skip', o.count]
      : [o.tag, o.aLine === undefined ? null : o.aLine, o.bLine === undefined ? null : o.bLine, o.text]))
    ok(JSON.stringify(got) === JSON.stringify(expect),
      '17 段逐条对得上：三处折叠 + 两处一删一增 + 各 3 行上下文，行号 1 起算且不因折叠错位',
      JSON.stringify(got))
    ok(r.folded === 6, `折叠 1 + 4 + 1 = 6 行（实际 ${r.folded}）`)

    const full = diff(A.join('\n'), B.join('\n'), { context: 'all' })
    ok(full.ops.length === 22, `context:'all' → 22 行全给（实际 ${full.ops.length}）`)
    ok(full.folded === 0 && full.ops.filter((o) => o.tag === 'skip').length === 0, "context:'all' 里没有 skip")
    ok(full.ops[0].aLine === 1 && full.ops[full.ops.length - 1].aLine === 20, '展开全部时首尾行号是 1 与 20')
    ok(full.ops[4].tag === 'del' && full.ops[4].aLine === 5, '展开后第 5 段仍是「删本地第 5 行」')
  }

  console.log(`\n结果：${pass} passed, ${fail} failed`)
  process.exit(fail ? 1 : 0)
}

main()
