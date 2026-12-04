#!/usr/bin/env node
/**
 * revision-domain-test.mjs — 两个 revision 值域的**接缝守卫**（2.33.4 建）
 *
 * 为什么需要它：仓库里有两个同源、同名过、且互不校验入参类型的 revision —
 *   · `memory/chunks.js` 的 `revisionOfText(string)` → `sha256:<前 12 位>`（展示 / 缓存域，记作 C 域）
 *   · `memory/write-protocol.js` 的 `revisionOfBytes(Buffer)` → **64 位裸 hex**（写守卫域，记作 W 域）
 * 它们算的是同一份字节的 sha256，C 域的值就是 W 域值的前 12 位加 `sha256:` 前缀。
 * 正因为同源，**搬错调用点不会抛异常** —— 只会得到一个「看起来正常、值不一样」的字符串。
 * 这类错误在任何功能测试里都长得像「版本对不上」，而它实际是「两个值域被混用了」。
 * 改名（`revisionOf` → `revisionOfText` / `revisionOfBytes`）让搬错在调用点可见；
 * **本文件把三条关系钉死**，让「两个值域各自为真」这件事不能悄悄退化：
 *   1. 同源：W 域的前 12 位 == C 域去掉 `sha256:` 之后的值；
 *   2. 同宽：`listFiles()[i].revision` 与 `readFile(name).revision` 是**同一个值**，都是 64 位 hex；
 *   3. 反向对照：把 C 域形状（`sha256:<12>`）喂给 `writeSnapshot` 的 `expectedRevision`，
 *      **必须**得到 `stale_revision` —— 失配的方向是「关闭」（拒写），不是「放过」。
 *
 * 汇总行必须写成 `结果：N passed, M failed`（run.mjs 按这个正则收数）。
 */
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

let pass = 0
let fail = 0
function ok(cond, label, extra = '') {
  if (cond) {
    pass += 1
    console.log(`  PASS ${label}${extra ? `（${extra}）` : ''}`)
  } else {
    fail += 1
    console.log(`  FAIL ${label}${extra ? `\n       ${extra}` : ''}`)
  }
}

const HEX64 = /^[0-9a-f]{64}$/
const SHORT = /^sha256:[0-9a-f]{12}$/
const CODE_FILE = 'project_rev-domain.md'
const codeText = '---\nname: rev-domain\ntype: project\ndescription: 值域守卫夹具\n---\n\n# 值域\n\n正文一行。\n'

const root = await mkdtemp(join(tmpdir(), 'sage-mem-revdomain-'))
const memoryDir = join(root, 'memory')
await mkdir(memoryDir, { recursive: true })
// 环境必须在**动态 import 之前**就位：`memory/config.js` 在模块顶层读它。
// ⚠️ 这里全用动态 import 是有原因的：静态 `import` 会被提升到文件最前面，
// 于是 `config.js` 会在上面这几行之前就加载完、绑定到真实记忆目录 —— 那正是
// run.mjs 沙箱段里记录过的那起事故（2026-10-15，把用户真实 access.json 冲掉）。
process.env.SAGE_MEM_DIR = memoryDir
process.env.SAGE_MEM_STATE_DIR = join(root, '.sage-mem')
process.env.DSH_HOME = join(root, 'dsh-home')
await mkdir(process.env.SAGE_MEM_STATE_DIR, { recursive: true })
await mkdir(process.env.DSH_HOME, { recursive: true })

const { revisionOfText } = await import(new URL('../lib/memory/chunks.js', import.meta.url).href)
const { revisionOfBytes, writeSnapshot } = await import(new URL('../lib/memory/write-protocol.js', import.meta.url).href)
const { inspectMemoryEntry } = await import(new URL('../lib/memory/scan.js', import.meta.url).href)

console.log('\n── 1. 同源：C 域就是 W 域的前 12 位 ──')
{
  // 覆盖三种「字节与字符不一一对应」的情形：纯 ASCII、中文（多字节 UTF-8）、换行混排。
  const samples = [
    'plain ascii text',
    '中文正文：一条记忆的正文里通常有中文。',
    '---\nname: x\n---\n\n# 标题\n\n混合 ASCII 与中文，还有 \r\n 与 \n 两种换行。\n',
  ]
  let allPrefix = true
  let allShort = true
  for (const text of samples) {
    const bytes = Buffer.from(text, 'utf8')
    const wide = revisionOfBytes(bytes)                 // W 域：64 位裸 hex
    const short = revisionOfText(bytes.toString('utf8')) // C 域：sha256:<12 位>
    if (!(HEX64.test(wide) && wide.slice(0, 12) === short.replace('sha256:', ''))) allPrefix = false
    if (!SHORT.test(short)) allShort = false
  }
  ok(allPrefix, '同一段 bytes：revisionOfBytes(buf) 的前 12 位 === revisionOfText(buf.toString("utf8")) 去掉 sha256: 前缀', `${samples.length} 组样本`)
  ok(allShort, 'revisionOfText 的形状固定是 sha256:12 位十六进制')
  // 反向对照：一旦「截断方式」或「编码」被改动，上面那条就必须红 —— 用一条故意错位的比较把它证明出来。
  const mixed = revisionOfBytes(Buffer.from('abc', 'utf8'))
  ok(mixed.slice(0, 12) !== revisionOfBytes(Buffer.from('abd', 'utf8')).slice(0, 12),
    '【反向对照】字节不同 → 前 12 位也不同（判据不是恒真）')
}

console.log('\n── 2. 同宽：列表与读取给的是同一个 revision ──')
{
  await writeFile(join(memoryDir, CODE_FILE), codeText, 'utf8')
  // 组合根靠 ctx 的 Proxy 走「有就用、没有就 stub」的写法，与 delete-guard-test 同一套。
  const logger = { warn: () => {}, error: () => {}, info: () => {}, debug: () => {} }
  const baseCtx = { on: () => {}, get: () => undefined, logger, effect: () => {} }
  let stubCtx
  stubCtx = new Proxy(function () {}, {
    get: (t, p) => (typeof p === 'string' && p !== 'then' ? stubCtx : undefined),
    apply: () => undefined,
  })
  const ctx = new Proxy(baseCtx, { get: (t, p) => (p in t ? t[p] : stubCtx) })
  const { default: MemoryGateway } = await import(new URL('../lib/index.js', import.meta.url).href)
  const gw = new MemoryGateway(ctx)

  const rows = await gw.listFiles()
  const row = rows.find((r) => r.file === CODE_FILE)
  const snap = await gw.readFile(CODE_FILE)
  ok(!!row, `listFiles 列出了 ${CODE_FILE}`)
  ok(!!row && HEX64.test(String(row.revision)), 'listFiles 的 revision 是 64 位裸 hex（W 域）', String(row?.revision))
  ok(!!row && row.revision === snap.revision, 'listFiles()[i].revision === readFile(name).revision（列表与读取同宽）',
    `${String(row?.revision).slice(0, 12)}… vs ${String(snap.revision).slice(0, 12)}…`)
  ok(HEX64.test(String(snap.revision)), 'readFile 的 revision 也是 64 位裸 hex', String(snap.revision))
  // 列表那条必须能直接当守卫用：它跟盘上字节算出来的 W 域值一模一样。
  ok(row.revision === revisionOfBytes(Buffer.from(await readFile(join(memoryDir, CODE_FILE), 'utf8'), 'utf8')),
    '列表给的 revision 与「盘上字节的 revisionOfBytes」逐字符相等（可以直接回传给写守卫）')
  // 全部条目都同宽，不是只对齐了夹具那一行。
  const mismatched = []
  for (const r of rows) {
    const s = await gw.readFile(r.file)
    if (s.revision !== r.revision) mismatched.push(r.file)
  }
  ok(mismatched.length === 0, '目录里每一条都同宽（不是只对齐了一条）', mismatched.join(', '))
}

console.log('\n── 3. 反向对照：C 域形状喂给写守卫，必须「关闭」而不是「放过」 ──')
{
  const full = join(memoryDir, CODE_FILE)
  const wide = revisionOfBytes(Buffer.from(codeText, 'utf8'))
  const shortForm = revisionOfText(codeText) // `sha256:<12>` —— C 域的样子
  const gate = await inspectMemoryEntry(full)
  ok(gate.ok === true, '磁盘探针认出这是一个可写的普通文件')

  // 3a) 真的 C 域值（同一个字的短形）→ 必须被拒
  const r1 = await writeSnapshot(full, `${codeText}改一版。\n`, gate, { expectedRevision: shortForm }, { name: CODE_FILE })
  ok(r1.ok === false && r1.code === 'stale_revision',
    '真 C 域值（sha256:12）喂给 expectedRevision → stale_revision（失配方向是「关闭」）', JSON.stringify(r1))
  ok((await readFile(full, 'utf8')) === codeText, '被拒之后盘上一字未动')
  ok(r1.error && r1.error.includes(wide.slice(0, 12)), '拒绝正文里带的是**当前 W 域**版本（不是那个被拒的短形）')

  // 3b) 任意 sha256:12 形状（不是这份内容的值）→ 同样被拒，不因为「形状像」就放过
  const r2 = await writeSnapshot(full, `${codeText}再改一版。\n`, gate, { expectedRevision: 'sha256:000000000000' }, { name: CODE_FILE })
  ok(r2.ok === false && r2.code === 'stale_revision', '任意 sha256:12 形状也一律 stale_revision', JSON.stringify(r2))
  ok((await readFile(full, 'utf8')) === codeText, '第二次被拒之后盘上仍然一字未动')

  // 3c) 正向对照：W 域全长值同一条路 → 必须写得进去（否则上面两条可能只是「永远拒绝」）
  const r3 = await writeSnapshot(full, `${codeText}（守卫放行）\n`, gate, { expectedRevision: wide }, { name: CODE_FILE })
  ok(r3.ok === true, '【正向对照】同一条路、同一个 gate，交回 W 域全长值 → 写入成功', JSON.stringify(r3))
  ok(r3.ok === true && HEX64.test(String(r3.revision)), '写成功回执给的是 64 位 hex（与读同域）', String(r3.revision))
  ok(r3.ok === true && r3.revision === revisionOfBytes(Buffer.from(`${codeText}（守卫放行）\n`, 'utf8')),
    '写入回执的 revision 与「新正文的 revisionOfBytes」相等')
}

console.log(`\n结果：${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
