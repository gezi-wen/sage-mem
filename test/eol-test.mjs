#!/usr/bin/env node
/**
 * eol-test.mjs — 行尾漂移守卫（2026-12-05 建）
 *
 * ## 这一条盯的是什么
 *
 * `.gitattributes` 写着 `* text=auto eol=lf`，于是**索引里永远是 LF**；而工作树里的字节
 * 由谁来写是不确定的 —— 编辑工具 / 格式化器 / 某个脚本都可能按自己的设置写成 CRLF。
 * 一旦如此，「磁盘字节 ≠ blob 字节」这件事会被 git 以两种方式盖住（2026-12-05 实测）：
 *
 *   - 文件被 `git add` 过：索引的 stat 缓存记下的是**磁盘那份**的 size（41303），
 *     于是 `git status` 之后一直答「没变」，连一条提示都没有；
 *   - 文件没被 add、但 size 变了：`git status` 报 `M`，可 `git diff --numstat` 是**空**的 ——
 *     报「改了」却说不出改了什么。
 *
 * 它真正露头只有两个时刻：`git diff` 偶尔喷一句 `warning: in the working copy of 'x',
 * CRLF will be replaced by LF the next time Git touches it`；以及 **`npm pack`** ——
 * 打包读的是**磁盘字节**，于是本机打出来的 tgz 与 npm 上那份不同
 * （2.33.0 实测 785,660 B vs 785,415 B，唯一差异就是 lib/memory/scan.js 的 CR）。
 *
 * 后一条是要命的那条：任何人从这台机器 `npm publish`，发出的包都和 CI 发布的不一样。
 *
 * ## 判据
 *
 * 对 `git ls-files` 里的每个**文本**文件，要求：
 *
 *     磁盘字节  ===  `git cat-file` 出来的 blob 字节（逐字节）
 *
 * 这正是「`npm pack` 打出来的东西 == tag 里那份」的充要条件，也顺带排除了
 * 「blob 里混进 CR」这类反向漂移（只查磁盘会比 blob 多 CR，就漏了半边）。
 *
 * 刻意**不**做成「扫全仓所有文件逐字节比」：
 *   - 二进制（png/jpg/ico）没有「行尾」这回事：它们的 blob 与磁盘字节本来就可能不同
 *     （`binary` 宏也会关掉转换），按 `text: unset` 排除；本套件第 2 组专门验这条排除
 *     规则真的生效、且没把文本文件误伤进去；
 *   - `git ls-files` 之外的（未跟踪的 tgz、node_modules）不参与，慢且没意义。
 *
 * ## 为什么要「脏了就 SKIP」，以及「脏」到底怎么算
 *
 * 判据的前提是**工作区干净**。有未提交改动时磁盘本就该不等于 blob（那是别人正在写的
 * 内容），这时报红是误报。按仓库既有惯例打 SKIP 并说明原因，不红。
 * 注意只数**已跟踪文件**（`--untracked-files=no`）：本套件自己刚建出来时也是未跟踪的，
 * 若把未跟踪也算脏，守卫会在自己第一次落地时永远跳过。
 *
 * ⚠️ 但「脏」不能只看 `git status` 的字面。2026-12-05 实测的三种状态：
 *
 *   | 磁盘 | status | `diff --numstat` | 这是什么 |
 *   |---|---|---|---|
 *   | CRLF，刚被工具写坏（size 变了） | `M` | **空** | 漂移本身，不是别人的在途编辑 |
 *   | CRLF，`git add` 过 | 空 | 空 | stat 缓存把自己的 size 记成 CRLF 那份 → 彻底隐身 |
 *   | 真在编辑 | `M` | 有行数 | 别人的在途工作 |
 *
 * 所以 SKIP 的判据是**有没有真实内容差异**（`diff` 与 `diff --cached` 的 numstat 都为空），
 * 不是 status 是否非空。否则第二行那种「隐身」与第一行那种「刚写坏」都会被一句话跳过，
 * 守卫恰好在最该响的地方哑掉。纯行尾的 `M` 我们照比，并且把它记在输出里。
 *
 * ## 反向对照
 *
 * 光「绿」不能证明守卫有用 —— 它可能在什么都没看。所以第 3 组在 $TEMP 里真起一个
 * git 仓库：先 LF（绿）→ 把磁盘写成 CRLF（必须红，且指名道姓）→ 写回 LF（必须又绿）。
 * 这一段不依赖本仓库有没有 .git，所以在 `npm pack` 出来的副本里也照跑。
 *
 * 用法: node test/eol-test.mjs
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..')

let pass = 0
let fail = 0
function ok(cond, name, extra) {
  if (cond) { pass++; console.log('  PASS ' + name) }
  else { fail++; console.log('  FAIL ' + name + (extra ? ' — ' + extra : '')) }
}
function skip(name, why) { console.log(`  SKIP ${name}（${why}）`) }
function group(t) { console.log('== ' + t + ' ==') }

/** 跑 git；返回 { status, stdout: Buffer, stderr: string }。不抛异常，交给调用方判。 */
function git(args, cwd, input) {
  const r = spawnSync('git', args, { cwd, input, maxBuffer: 1 << 29 })
  return {
    status: r.status === null ? -1 : r.status,
    stdout: Buffer.isBuffer(r.stdout) ? r.stdout : Buffer.alloc(0),
    stderr: String(r.stderr ?? ''),
  }
}

function countCR(buf) {
  let n = 0
  for (let i = 0; i < buf.length; i++) if (buf[i] === 13) n++
  return n
}

/**
 * 判断一个路径按 `.gitattributes` 是否「本该是 LF」。
 * 三条件缺一不可：
 *   - `text` 不是 unset（`binary` 宏展开成 `-text`，png 走这条）；
 *   - `eol` 是 lf；
 *   - blob 前 8 KB 不含 NUL（`text=auto` 会让 git 自己嗅探，二进制内容不进转换）。
 */
function shouldBeLF(attrs, blob) {
  if (attrs.text === 'unset') return false
  if (attrs.eol !== 'lf') return false
  return !blob.slice(0, 8000).includes(0)
}

/**
 * 扫描一个仓库：列出所有「本该 LF」的文本文件，逐个比对磁盘字节与 blob 字节。
 *
 * @returns {{ok:boolean,reason?:string,checked:number,binary:number,mismatches:Array,missing:Array}}
 */
function scanDrift(repo) {
  const ls = git(['ls-files', '-z', '--stage'], repo)
  if (ls.status !== 0) return { ok: false, reason: 'git ls-files 失败：' + ls.stderr.trim(), checked: 0, binary: 0, mismatches: [], missing: [] }

  const entries = ls.stdout.toString('utf8').split('\0').filter(Boolean).map((line) => {
    const tab = line.indexOf('\t')
    const [mode, oid] = line.slice(0, tab).split(' ')
    return { mode, oid, path: line.slice(tab + 1) }
  }).filter((e) => e.mode === '100644' || e.mode === '100755')

  if (!entries.length) return { ok: true, checked: 0, binary: 0, mismatches: [], missing: [] }

  const attrOut = git(['check-attr', '-z', '--stdin', 'text', 'eol'], repo,
    entries.map((e) => e.path).join('\0') + '\0')
  const fields = attrOut.stdout.toString('utf8').split('\0')
  const attrs = new Map()
  for (let i = 0; i + 2 < fields.length; i += 3) {
    const p = fields[i]
    if (!attrs.has(p)) attrs.set(p, {})
    attrs.get(p)[fields[i + 1]] = fields[i + 2]
  }

  // 一次 --batch 取全部 blob（按 oid 去重：硬链接/同内容文件只取一次）
  const oids = [...new Set(entries.map((e) => e.oid))]
  const batch = git(['cat-file', '--batch'], repo, oids.join('\n') + '\n')
  const blobs = new Map()
  {
    let off = 0
    while (off < batch.stdout.length) {
      const nl = batch.stdout.indexOf(0x0a, off)
      if (nl < 0) break
      const m = batch.stdout.slice(off, nl).toString('utf8').match(/^([0-9a-f]{40,64}) (\w+) (\d+)$/)
      if (!m) break
      const size = Number(m[3])
      blobs.set(m[1], batch.stdout.slice(nl + 1, nl + 1 + size))
      off = nl + 1 + size + 1
    }
  }

  let checked = 0
  let binary = 0
  const mismatches = []
  const missing = []
  for (const e of entries) {
    const blob = blobs.get(e.oid)
    if (!blob) continue
    const a = attrs.get(e.path) ?? {}
    if (!shouldBeLF(a, blob)) { binary++; continue }
    checked++
    const file = join(repo, e.path)
    if (!existsSync(file)) { missing.push(e.path); continue }
    const disk = readFileSync(file)
    if (!disk.equals(blob)) {
      mismatches.push({
        path: e.path,
        blobBytes: blob.length,
        blobCR: countCR(blob),
        diskBytes: disk.length,
        diskCR: countCR(disk),
      })
    }
  }
  return { ok: true, checked, binary, mismatches, missing }
}

const fmt = (m) => `${m.path}（blob ${m.blobBytes}B/${m.blobCR}CR ↔ 磁盘 ${m.diskBytes}B/${m.diskCR}CR）`

/**
 * 本仓库只扫一次：第 1 组要比对、第 2 组要拿二进制计数，两处共用。
 * Windows 上每次 git 调用约 100–150 ms，扫两遍等于白付两遍代价。
 * ⚠️ 只缓存**本仓库**；反向对照里的临时仓库每次写完都会变，必须现扫。
 */
let repoScan = null
const scanRepo = () => (repoScan ??= scanDrift(REPO))

/**
 * 工作区里**真实内容差异**的处数（`diff` + `diff --cached` 的 numstat 行数）。
 * 0 表示「要嘛干净，要嘛只有纯行尾/纯 mode 的 stat 脏」—— 两种都该继续比对。
 */
function contentDirtyCount(repo) {
  const numstat = (args) => git(args, repo).stdout.toString('utf8').split('\n').filter(Boolean)
  return numstat(['diff', '--numstat']).length + numstat(['diff', '--cached', '--numstat']).length
}

// ── 0. 前置：git 在不在 ─────────────────────────────────────────
group('0. 前置')
const version = git(['--version'], REPO)
const haveGit = version.status === 0
ok(haveGit, '能调用 git（' + version.stdout.toString('utf8').trim() + '）')

// ── 1. 本仓库：磁盘字节必须等于 blob 字节 ───────────────────────
group('1. 本仓库：文本文件的磁盘字节 == blob 字节')
const isRepo = haveGit && existsSync(join(REPO, '.git'))
if (!haveGit) {
  skip('行尾漂移扫描', '本机没有 git，无法取 blob 对照')
} else if (!isRepo) {
  skip('行尾漂移扫描', '这里不是 git 工作树（多半是从 npm 装出来的副本），没有 blob 可对')
} else {
  // 只在**没有真实内容差异**时才比对：有内容改动时磁盘≠blob 是正常的。
  // 判据见文件头那张表 —— 纯行尾的 `M`（numstat 为空）不是别人的在途编辑，要继续比。
  const statusLines = git(['status', '--porcelain', '--untracked-files=no'], REPO)
    .stdout.toString('utf8').split('\n').filter(Boolean)
  const contentDirty = contentDirtyCount(REPO)
  if (contentDirty) {
    skip('行尾漂移扫描', `工作区有 ${contentDirty} 处真实内容改动（未提交），磁盘≠blob 属正常，先提交或 stash 再验`)
  } else {
    if (statusLines.length) {
      console.log(`  · 工作区有 ${statusLines.length} 个「stat 脏但内容无差异」的条目（纯行尾），继续比对 —— 这正是要抓的那种漂移`)
    }
    const r = scanRepo()
    ok(r.ok, '扫描跑完（' + (r.ok ? `查了 ${r.checked} 个文本文件` : r.reason) + '）')
    if (r.ok) {
      // 前置：绿要说得出「比过多少」—— 0 个文件的绿是假绿
      ok(r.checked > 200, `确实比对了足够多的文本文件（实际 ${r.checked} 个）`)
      ok(r.missing.length === 0, '索引里的文件在磁盘上都在', r.missing.slice(0, 5).join(', '))
      ok(r.mismatches.length === 0,
        '没有「磁盘字节 ≠ blob 字节」的文本文件（这正是 npm pack 与 tag 一致的条件）',
        r.mismatches.slice(0, 8).map(fmt).join('; '))
      if (r.mismatches.length) {
        console.log(`       共 ${r.mismatches.length} 个文件漂移，合计多出 ${r.mismatches.reduce((s, m) => s + (m.diskCR - m.blobCR), 0)} 个 CR。`)
        console.log('       修法（只重写工作树字节，不动内容）：删掉文件再 `git checkout -- <path>`。')
        console.log('       别指望 `git checkout` / `git checkout-index -f` 直接刷 —— git 认 stat，认结果是「没变」，实测一个字节都不写（2026-12-05）。')
        console.log('       成因是编辑工具按自己那套行尾写盘，不是 git 写坏的 —— 全新 clone 在 core.autocrlf=true 下检出仍是 LF。')
      }
    }
  }
}

// ── 2. 二进制的排除规则真的生效（防「靠全排除混绿」）────────────
group('2. 二进制的排除规则')
if (haveGit && isRepo) {
  const r = scanRepo()
  if (!r.ok) {
    skip('二进制排除', '扫描没跑通')
  } else {
    ok(r.binary > 0, `按 text=unset 排除掉的二进制文件不是空集（实际 ${r.binary} 个）`)
    // 反向：把关掉 `text` 判据之后的对照写出来 —— 证明 png 确实被那条判据挡在门外，
    // 而不是因为「它们恰好也逐字节相等」而显得没问题（git 存 png 是不做转换的，
    // 但真换成会转换的文件就未必了，所以判据必须显式）。
    ok(typeof shouldBeLF === 'function', '判据是显式函数，不是内联写法')
    const pngLike = { text: 'unset', eol: 'lf' }
    ok(shouldBeLF(pngLike, Buffer.from([0x89, 0x50, 0x4e, 0x47])) === false,
      '【反向对照】text=unset 的路径被判为「不参与行尾比较」')
    const textLike = { text: 'auto', eol: 'lf' }
    ok(shouldBeLF(textLike, Buffer.from('a\nb\n')) === true,
      '【反向对照】text=auto + eol=lf 的文本路径被判为「必须 LF」')
    ok(shouldBeLF({ text: 'auto', eol: 'lf' }, Buffer.from([0x00, 0x01])) === false,
      '【反向对照】blob 带 NUL 的路径被排除（text=auto 下 git 自己也当二进制）')
    ok(shouldBeLF({ text: 'auto', eol: 'unspecified' }, Buffer.from('a\n')) === false,
      '【反向对照】没写 eol 的路径不被强行要求 LF')
  }
} else {
  skip('二进制排除', '不是 git 工作树')
}

// ── 3. 反向对照：造一个「磁盘 CRLF、blob LF」的仓库，守卫必须红 ──
group('3. 反向对照：造坏 → 红 → 清理 → 绿')
if (!haveGit) {
  skip('反向对照', '本机没有 git')
} else {
  const world = mkdtempSync(join(tmpdir(), 'sage-mem-eol-'))
  const runGit = (args) => git(['-c', 'user.email=eol@test', '-c', 'user.name=eol-test', ...args], world)
  try {
    git(['init', '-q'], world)
    writeFileSync(join(world, '.gitattributes'), '* text=auto eol=lf\n')
    writeFileSync(join(world, 'sample.js'), 'const a = 1\nconst b = 2\n')
    writeFileSync(join(world, 'icon.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]))
    runGit(['add', '-A'])
    const commit = runGit(['commit', '-qm', 'base'])
    ok(commit.status === 0, '临时仓库建好（LF blob 已提交）', commit.stderr.trim())

    // 3.1 干净基线：必须绿
    const clean = scanDrift(world)
    // 被比的是两个文本文件：sample.js 与 .gitattributes（它自己也受 `* text=auto eol=lf` 管）
    ok(clean.ok && clean.checked === 2, `干净时比对到 2 个文本文件（实际 ${clean.checked}）`)
    ok(clean.mismatches.length === 0, '【基线】干净仓库不报漂移')
    ok(clean.binary === 1, '【基线】png 按二进制排除，不参与比较')

    // 3.2 把磁盘写成 CRLF，blob 仍是 LF —— 这就是现实中发生的那件事
    writeFileSync(join(world, 'sample.js'), 'const a = 1\r\nconst b = 2\r\n')
    // 先验 SKIP 判据不会把这一支吞掉：此时 status 是 `M`，但 numstat 为空（纯行尾）
    ok(contentDirtyCount(world) === 0,
      '【造坏】SKIP 判据看到的是「0 处内容改动」→ 守卫不会跳过，会真的去比')
    const broken = scanDrift(world)
    ok(broken.mismatches.length === 1,
      '【造坏】磁盘 CRLF / blob LF 时判据确实报红',
      `报出 ${broken.mismatches.length} 个`)
    const hit = broken.mismatches[0] ?? {}
    ok(hit.path === 'sample.js', '【造坏】红的是那个文件本身', String(hit.path))
    ok(hit.blobCR === 0 && hit.diskCR === 2, '【造坏】报出的 CR 数对得上（blob 0 / 磁盘 2）',
      `blob ${hit.blobCR} / 磁盘 ${hit.diskCR}`)
    ok(hit.diskBytes - hit.blobBytes === 2, '【造坏】多出的字节数 == CR 数（纯行尾，没别的东西）',
      `${hit.blobBytes} → ${hit.diskBytes}`)
    ok(broken.binary === 1 && !broken.mismatches.some((m) => m.path.endsWith('.png')),
      '【造坏】png 没有被牵连进误报')

    // 3.3 写回 LF —— 必须又变绿（证明判据不是「一直红」）
    writeFileSync(join(world, 'sample.js'), 'const a = 1\nconst b = 2\n')
    const healed = scanDrift(world)
    ok(healed.mismatches.length === 0, '【清理】写回 LF 后重新变绿')

    // 3.4 内容真变了也要能被区分：CR 都是 0、字节数不同 —— 本守卫报红，
    // 但报告里 diskCR==blobCR==0，一眼能看出「这不是行尾问题」。
    writeFileSync(join(world, 'sample.js'), 'const a = 1\nconst b = 30\n')
    const content = scanDrift(world)
    const c = content.mismatches[0] ?? {}
    ok(content.mismatches.length === 1 && c.diskCR === 0 && c.blobCR === 0 && c.diskBytes > c.blobBytes,
      '【区分】纯内容差异也报红，但报告里 CR 数相等 —— 不会被误读成行尾问题',
      JSON.stringify(c))
  } finally {
    rmSync(world, { recursive: true, force: true })
  }
}

console.log('')
console.log(`结果：${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
