#!/usr/bin/env node
/**
 * sync-upload-test.mjs — 3.0.0 上行的**线格式**（纯编码 / 解码 / 远端脚本原文）。
 *
 * 这一份盯的是「逐字节」：协议对不上时，症状不是报错而是**远端把一个文件的字节
 * 当成下一个文件的头**，然后 sha 全错、或者更糟 —— 内容错位着落盘。所以断言方式
 * 是「整条线流 equals 手算的期望」，不是「大概包含某些片段」。
 *
 * 用法: node test/sync-upload-test.mjs
 */
import { createHash } from 'node:crypto'
import {
  UPLOAD_ACTIONS,
  UPLOAD_LINES,
  assertUploadName,
  buildUploadCommand,
  buildUploadScript,
  encodeUploadBatch,
  parseUploadOutput,
} from '../lib/sync/upload.js'

let pass = 0
let fail = 0
function ok(cond, name, extra) {
  if (cond) { pass++; console.log('  PASS ' + name) }
  else { fail++; console.log('  FAIL ' + name + (extra ? ' — ' + extra : '')) }
}
function group(t) { console.log('== ' + t + ' ==') }
function throws(fn) {
  try { fn(); return null } catch (err) { return err }
}
const sha = (buf) => createHash('sha256').update(buf).digest('hex')
const EXPECT = 'f'.repeat(64)

// ── 1. 整条线流逐字节 ──────────────────────────────────────────────
group('1. encodeUploadBatch：三个文件的线流逐字节相等（中文 / 空文件 / 普通）')
{
  const A = Buffer.from('甲\r\n乙', 'utf8') // 3 + 1 + 1 + 3 = 8 字节
  const B = Buffer.alloc(0)
  const C = Buffer.from('plain\n', 'utf8')
  const { buffer, entries, bytes } = encodeUploadBatch({
    items: [
      { name: 'a.md', action: 'upload', content: A },
      { name: 'b.md', action: 'upload', content: B },
      { name: 'c.md', action: 'overwrite', content: C, expect: EXPECT.toUpperCase() },
    ],
  })

  const expected = Buffer.concat([
    Buffer.from('STAGE 3\n', 'utf8'),
    Buffer.from(`8\tupload\ta.md\t${sha(A)}\t-\n`, 'utf8'),
    A,
    Buffer.from(`0\tupload\tb.md\t${sha(B)}\t-\n`, 'utf8'),
    B,
    Buffer.from(`6\toverwrite\tc.md\t${sha(C)}\t${EXPECT}\n`, 'utf8'),
    C,
    Buffer.from('COMMIT\n', 'utf8'),
  ])

  ok(buffer.equals(expected), '线流与手算期望逐字节相等',
    `期望 ${expected.length} 字节，实得 ${buffer.length}`)
  ok(bytes === A.length + B.length + C.length, 'bytes 只算正文，不含头（14）', String(bytes))
  ok(entries.length === 3, 'entries 三条')
  ok(entries[0].sha === sha(A) && entries[1].sha === sha(B) && entries[2].sha === sha(C),
    '每条回带自己的 sha（调用方不用再算一遍）')
  ok(entries[1].sha === 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    '空文件的 sha 是标准空串哈希（证明用的是真 sha256，不是占位）')
  ok(entries[2].sha === sha(C), 'sha 由编码器算，不信调用方的说法')
  ok((buffer.toString('latin1').match(/\r/g) ?? []).length === 1,
    'CR 只来自正文本身，协议头不额外加 CR')
}

group('2. 头字段：五个、tab 分隔、顺序固定')
{
  const { buffer } = encodeUploadBatch({
    items: [{ name: 'x.md', action: 'upload', content: Buffer.from('hello') }],
  })
  const text = buffer.toString('utf8')
  const lines = text.split('\n')
  ok(lines[0] === 'STAGE 1', '第一行是 STAGE <n>')
  const fields = lines[1].split('\t')
  ok(fields.length === 5, '头有五个字段', JSON.stringify(fields))
  ok(fields[0] === '5', '字段 1 = 字节长度')
  ok(fields[1] === 'upload', '字段 2 = 动作')
  ok(fields[2] === 'x.md', '字段 3 = 名字')
  ok(fields[3] === sha(Buffer.from('hello')), '字段 4 = 正文 sha256')
  ok(fields[4] === '-', '字段 5 = upload 时是 -')
  ok(text.endsWith('helloCOMMIT\n'), '正文之后立刻是 COMMIT（中间不加任何分隔符）')
  ok(text.includes('STAGE 1\n'), 'STAGE 后紧跟换行')
}

group('3. 拒绝：不安全的名字与不合法的动作')
{
  ok(throws(() => assertUploadName('../x.md')) !== null, '拒绝 ../')
  ok(throws(() => assertUploadName('sub/x.md')) !== null, '拒绝子目录')
  ok(throws(() => assertUploadName('x.txt')) !== null, '拒绝非 md')
  ok(throws(() => assertUploadName('a\tb.md')) !== null, '拒绝 tab（协议分隔符）')
  ok(throws(() => assertUploadName('a\nb.md')) !== null, '拒绝换行')
  ok(throws(() => assertUploadName('')) !== null, '拒绝空名')
  ok(assertUploadName('正常名.md') === '正常名.md', '中文名通过')
  ok(assertUploadName('a b.md') === 'a b.md', '含空格通过（协议靠 tab 分隔，不靠空格）')

  const one = (over) => throws(() => encodeUploadBatch({
    items: [{ name: 'a.md', action: 'upload', content: Buffer.from('x'), ...over }],
  }))
  ok(one({ action: 'conflict' }) !== null, '拒绝 action=conflict（冲突不该走到编码器）')
  ok(one({ action: 'skip' }) !== null, '拒绝 action=skip')
  ok(one({ content: 'x' }) !== null, '拒绝字符串正文（会被再编一次码，sha 对不上）')
  ok(one({ action: 'overwrite', expect: '' }) !== null, '覆盖动作没给 expect → 拒绝')
  ok(one({ action: 'overwrite', expect: 'zz' }) !== null, 'expect 不是 64 hex → 拒绝')
  ok(one({ action: 'overwrite' }) !== null, '覆盖动作完全没给 expect → 拒绝')
  ok(throws(() => encodeUploadBatch({ items: 'nope' })) !== null, 'items 不是数组 → 拒绝')
  ok(throws(() => encodeUploadBatch({ items: [null] })) !== null, 'items 里有 null → 拒绝')

  const empty = encodeUploadBatch({ items: [] })
  ok(empty.buffer.toString('utf8') === 'STAGE 0\nCOMMIT\n', '空批次也是一条合法线流')
  ok(empty.bytes === 0 && empty.entries.length === 0, '空批次计数为 0')
  ok(UPLOAD_ACTIONS.length === 2 && UPLOAD_ACTIONS[0] === 'upload', '线格式只认两个动作')
}

group('4. 名字是数据，不是代码')
{
  const evil = '$(touch pwned).md'
  const { buffer } = encodeUploadBatch({
    items: [{ name: evil, action: 'upload', content: Buffer.from('x') }],
  })
  ok(buffer.toString('utf8').includes(evil), '危险名字被逐字写进头（它就是数据）')

  const script = buildUploadScript({ remotePath: '/srv/mem', stateDir: '/srv/.sage-mem' })
  ok(!script.includes(evil), '它没有出现在脚本原文里（脚本不拼文件名）')
  ok(script.includes('"$MEM/$name"'), '目标路径由 "$MEM/$name" 在双引号内展开')
  ok(!script.includes('eval'), '脚本里没有 eval')
}

// ── 5. 远端脚本原文 ────────────────────────────────────────────────
group('5. buildUploadScript：结构断言')
{
  const s = buildUploadScript({ remotePath: '~/sage-mem/memory', stateDir: '~/sage-mem/.sage-mem', runId: 'run-struct' })
  ok(s.includes(`MEM="$HOME"'/sage-mem/memory'`), '~ 在引号外求值（单引号里的 ~ 不展开）')
  ok(s.includes(`SD="$HOME"'/sage-mem/.sage-mem'`), '状态根同样处理')
  ok(s.includes('INC="$SD/incoming/$RUN"'), '暂存区在状态根下（不碰记忆目录），且是 per-run 子目录')
  ok(s.includes("RUN='run-struct'"),
    'RUN 是带引号的字面量赋值（$() / 反引号即使进了文本也不会在赋值行展开）')
  ok(!s.includes('INC="$SD/incoming"\n'), '【回归 3.1.9】不再有共享暂存目录 `INC="$SD/incoming"`')
  ok(!/"\$SD\/incoming"\/\*/m.test(s) && !s.includes('incoming/*'),
    '【回归 3.1.9】脚本里没有任何 `$SD/incoming/*` 全局清扫（跨 run 互删的根因）')
  ok(s.includes('trap '), '有 EXIT trap：断线也要清暂存区')
  ok(s.includes('sha256sum'), '用 sha256sum 校验（与拉取同一个依赖，不新增）')
  ok(s.includes('[ "$got" != "$sha" ]'), '正文落地后逐条核 sha')
  ok(s.includes('[ -e "$target" ]') && s.includes('CONFLICT'), 'upload 走排他创建：撞名即冲突')
  ok(s.includes('STALE'), 'overwrite 之前核远端 revision，不一致就 STALE')
  ok(s.includes('cp -p "$target" "$BK/$name"'), '覆盖前先备份（先备份再覆盖）')
  ok(s.includes('exit 0\n') || s.endsWith('exit 0\n'), '脚本永远 exit 0：结论走 stdout，不靠退出码')
  ok(s.includes('read_bytes'), '读定长字节抽成一个函数（head -c 优先、dd 兜底）')
  ok(s.includes('head -c 0') && s.includes('dd bs=1'),
    '两条读字节的路子都在（head 不支持 -c 时退回 dd）')

  // 可移植性：不许有 bash 专属语法
  ok(!s.includes('[['), '没有 [[（不是 POSIX）')
  ok(!/\blocal\s/.test(s), '没有 local')
  ok(!/^\s*\w+=\(/m.test(s), '没有数组赋值')
  ok(!s.includes('let '), '没有 let')
  ok(!/[\r]/.test(s), '脚本里没有 CR')

  ok(throws(() => buildUploadScript({ remotePath: 'r', stateDir: '/srv/.sage-mem' })) !== null,
    '相对路径被拒')
  ok(throws(() => buildUploadScript({ remotePath: '/srv/mem', stateDir: '' })) !== null, '空状态根被拒')
  ok(throws(() => buildUploadScript({ remotePath: '/a\nb', stateDir: '/srv/.s' })) !== null,
    '含换行的路径被拒')
  // NB-5：官方 API 是白名单，连 `$(` 都进不了脚本（run_id_invalid 守卫因此不可达）
  for (const bad of ['$(touch pwned)', '`id`', "a'b", 'abc\n']) {
    ok(throws(() => buildUploadScript({ remotePath: '/srv/mem', stateDir: '/srv/.s', runId: bad })) !== null,
      `runId ${JSON.stringify(bad)} 在 JS 层就被拒`)
  }
  ok(buildUploadScript({ remotePath: "/srv/it's/mem", stateDir: '/srv/.s' }).includes(`'/srv/it'\\''s/mem'`),
    '含单引号的路径按 POSIX 规则转义')
  ok(s.includes('[ -d "$MEM" ]') && s.includes('no_mem_dir'),
    '记忆目录不存在时明确报错（而不是让 mv 失败冒充「某条没搬成」）')
  ok(s.indexOf('rmdir "$INC"') > 0 && s.indexOf('rmdir "$INC"') < s.lastIndexOf("printf 'DONE"),
    '清暂存区在打印结论之前（先清再报，说「清干净了」才是事实）')
  ok(s.includes('[ "$got" != "$sha" ]'), '正文落地后逐条核 sha（不是等全部落地）')
}

group('5b. buildUploadCommand：脚本走 argv、正文走 stdin')
{
  // ⚠️ 3.1.9 起 `buildUploadCommand` / `buildUploadScript` 不传 runId 时**每次生成一个新的**
  // （默认值必须唯一，否则忘传的调用方就退回共享暂存目录）。所以这里要钉死一个 runId
  // 才能比「命令里那一段是不是脚本原文」—— 比的是形状，不是随机值。
  const cmd = buildUploadCommand({ remotePath: '~/sage-mem/memory', stateDir: '~/sage-mem/.sage-mem', runId: 'run-cmd' })
  const script = buildUploadScript({ remotePath: '~/sage-mem/memory', stateDir: '~/sage-mem/.sage-mem', runId: 'run-cmd' })

  ok(cmd.startsWith("sh -c '"), '命令形状是 `sh -c <单引号脚本>`', cmd.slice(0, 12))
  ok(cmd.endsWith("'"), '以一个未转义的收尾单引号结束')
  ok(!cmd.includes('sh -s'), '【回归】别再退回 `sh -s` —— 它的 stdin 归脚本解析器，正文抢不过它')
  ok(cmd.includes('\n'), '脚本里的换行原样保留（单引号内换行是合法的多行命令）')
  ok(cmd.length > 2000 && cmd.length < 64 * 1024, '整条命令远小于 ARG_MAX（实测约 3 KB）', String(cmd.length))

  const body = cmd.slice("sh -c '".length, -1)
  ok(body.replace(/'\\''/g, "'") === script, '把所有转义还原之后，逐字等于脚本原文')
  ok(cmd.split(`'\\''`).length > 2, '脚本内部的单引号确实被转义过')

  ok(throws(() => buildUploadCommand({ remotePath: 'r', stateDir: '/srv/.sage-mem' })) !== null,
    '相对路径照样拒（与 buildUploadScript 同一套判据）')
  ok(throws(() => buildUploadCommand({ remotePath: '/srv/mem', stateDir: '/s\rv' })) !== null,
    '含控制字符的路径拒')
}

// ── 6. parseUploadOutput ──────────────────────────────────────────
group('6. parseUploadOutput：一行一条结论')
{
  const text = [
    'OK upload a.md',
    'OK overwrite b.md',
    'CONFLICT c.md',
    'STALE d.md',
    'FAIL mv e.md',
    'DONE 20261205-160000',
  ].join('\n')
  const out = parseUploadOutput(text)
  ok(out.files.get('a.md').status === 'uploaded', 'OK upload → uploaded')
  ok(out.files.get('b.md').status === 'overwritten', 'OK overwrite → overwritten')
  ok(out.files.get('c.md').status === 'conflict', 'CONFLICT → conflict')
  ok(out.files.get('d.md').status === 'stale_remote', 'STALE → stale_remote')
  ok(out.files.get('e.md').status === 'failed' && out.files.get('e.md').code === 'mv',
    'FAIL 带得出原因码')
  ok(out.done === true && out.partial === false, 'DONE')
  ok(out.stamp === '20261205-160000', '备份时间戳带回来（排错要能定位到远端那份备份）')
  ok(out.fatal === null, '顺利结束没有 fatal')

  const crlf = parseUploadOutput('OK upload a.md\r\nDONE\r\n')
  ok(crlf.files.get('a.md')?.status === 'uploaded', 'CRLF 也认')
  ok(crlf.done === true && crlf.stamp === null, 'DONE 后面没有时间戳时是 null')

  const partial = parseUploadOutput('CONFLICT x.md\nDONE_PARTIAL 123\n')
  ok(partial.partial === true && partial.done === true && partial.stamp === '123', 'DONE_PARTIAL')

  const fatal = parseUploadOutput('FATAL sha_mismatch:a.md\n')
  ok(fatal.fatal?.code === 'sha_mismatch' && fatal.fatal?.detail === 'a.md', 'FATAL 带冒号细节')
  ok(fatal.done === false, '没有 DONE 就不算完成（断线时正是这样）')

  const plainFatal = parseUploadOutput('FATAL mkdir_incoming\n')
  ok(plainFatal.fatal?.code === 'mkdir_incoming' && plainFatal.fatal?.detail === '', 'FATAL 无细节')

  const spaced = parseUploadOutput('OK upload a b c.md\nDONE\n')
  ok(spaced.files.get('a b c.md')?.status === 'uploaded', '含空格的名字整段读回')

  const junk = parseUploadOutput('OK upload a.md\nnoise\nmore noise\nDONE\n')
  ok(junk.unparsed === 2, '认不出的行被计数（版本不一致时要看得出来）')

  ok(parseUploadOutput('').files.size === 0, '空输出不炸')
  ok(parseUploadOutput('').done === false, '空输出 = 没完成')

  for (const p of ['OK upload ', 'OK overwrite ', 'CONFLICT ', 'STALE ', 'FAIL ', 'FATAL ', 'DONE']) {
    ok(UPLOAD_LINES.some((l) => p.startsWith(l)), `前缀 ${p} 在 UPLOAD_LINES 里`)
  }
}

// ── 7. 尺寸与边界 ─────────────────────────────────────────────────
group('7. 边界：大文件与多文件不改变格式')
{
  const big = Buffer.alloc(512 * 1024, 0x61) // 512 KB，记忆条目上限
  const { buffer, entries } = encodeUploadBatch({
    items: [{ name: 'big.md', action: 'upload', content: big }],
  })
  ok(entries[0].bytes === 512 * 1024, '大文件长度正确')
  ok(buffer.length === `STAGE 1\n`.length + `524288\tupload\tbig.md\t${entries[0].sha}\t-\n`.length + 512 * 1024 + 'COMMIT\n'.length,
    '总长 = 头 + 正文 + 尾，逐项相加')

  const many = Array.from({ length: 12 }, (_, i) => ({
    name: `m${i}.md`, action: 'upload', content: Buffer.from(`body ${i}`),
  }))
  const batch = encodeUploadBatch({ items: many })
  ok(parseUploadOutput('').unparsed === 0, '（解析器对空输入不计噪声）')
  ok(batch.entries.length === 12, '十二条都在')
  ok(batch.buffer.toString('utf8').startsWith('STAGE 12\n'), 'STAGE 里的计数与实际条数一致')
}

console.log('')
console.log(`结果：${pass} passed, ${fail} failed`)
if (fail > 0) process.exit(1)
