#!/usr/bin/env node
/**
 * release-test.mjs — 发布物一致性守卫（1.6.2 新增，对应外部审查 DOC-01 / REL-01 / COMP-01）
 *
 * 为什么要有它：一次发布有五个数字/三份声明要互相对得上，而它们以前全是**手抄**的：
 *
 *   - `package.json.version` ↔ `CHANGELOG` 最新一节 ↔ 双语 README 的「当前发布版本」；
 *   - `package.json.dsh.compatibility.dshReleases` ↔ 双语 README 兼容表；
 *   - `npm pack` 实际打出的文件 ↔ `files` 白名单 ↔ `lib/` 下真实存在的运行时文件。
 *
 * 2026-10-23 外部审查抓到的 DOC-01（README 停在 1.0.0、包已是 1.6.1）就是第一组漂移。
 * 本套件让这些漂移全部在 `npm test` 里变红，并且**不联网**（`npm pack --dry-run` 是本地操作）。
 *
 * 放在 `contract-binding-test` / `doc-consistency-test` 之前：前两组发现账要引用本套件的断言，
 * 而台账只能证明「在它之前跑过的套件」打出的 PASS。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join, relative } from 'node:path'

let pass = 0
let fail = 0
function ok(cond, name, extra) {
  if (cond) { pass++; console.log('  PASS ' + name) }
  else { fail++; console.log('  FAIL ' + name + (extra ? ' — ' + extra : '')) }
}
function group(t) { console.log('== ' + t + ' ==') }

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
const readRoot = (f) => readFileSync(join(ROOT, f), 'utf8')

function walkJs(dir) {
  const out = []
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    if (e.isDirectory()) out.push(...walkJs(p))
    else if (e.name.endsWith('.js')) out.push(p)
  }
  return out
}

/** `npm pack --dry-run --json`：npm 自己的权威清单。 */
function dryRun() {
  const args = ['pack', '--dry-run', '--json']
  const npmExec = String(process.env.npm_execpath ?? '')
  /**
   * ⚠️ 不能只看 `npm_execpath` 非空就 `node <它>`：`pnpm test` 下它是 `pnpm.mjs`，
   * 而 pnpm 的 `pack --json` 输出是**对象** `{name, version, files}`、不是 npm 的数组。
   * 所以只在确认是 npm 的 CLI 时直接执行；否则回退到 `npm`（PATH 上一定有）。
   * 解析端也兼容对象形态，双保险。
   */
  const isNpmCli = /npm-cli\.js$/i.test(npmExec)
  const r = isNpmCli
    ? spawnSync(process.execPath, [npmExec, ...args], { cwd: ROOT, encoding: 'utf8' })
    : spawnSync('npm', args, { cwd: ROOT, encoding: 'utf8', shell: process.platform === 'win32' })
  const stdout = String(r.stdout ?? '')
  const objAt = stdout.indexOf('{')
  const arrAt = stdout.indexOf('[')
  const start = objAt >= 0 && (arrAt < 0 || objAt < arrAt) ? objAt : arrAt
  let parsed = null
  if (start >= 0) {
    try {
      const raw = JSON.parse(stdout.slice(start))
      parsed = Array.isArray(raw) ? raw[0] : raw
    } catch { parsed = null }
  }
  return { status: r.status, signal: r.signal, stderr: String(r.stderr ?? ''), parsed }
}

// ── 1. 打包白名单（REL-01） ─────────────────────────────────────
const ROOT_FILES = new Set([
  // 2.5.0：默认 README 是中文（README.md），英文版是 README.en.md —— 两份都进包。
  'package.json', 'README.md', 'README.en.md', 'LICENSE', 'NOTICE', 'cordis.patch.yml',
  // 1.8.2：品牌图标（package.json 的 `icon` 与 files 白名单一起声明）
  'icon.png',
])
// 包内允许的路径。`skills/**` 是 2.3.0 新增的：插件携带自己的使用指南（见 cordis.patch.yml
// 里的 dsh-skill-filesystem 行）。它必须是**扩展自有文件** —— 别人的技能、profile 配置、
// memory 一律不进包，所以这里只放行 `skills/` 这棵子树，不是「任何带 skills 的路径」。
const allowedPath = (p) => p.startsWith('lib/') || p.startsWith('skills/') || ROOT_FILES.has(p)

group('0. npm pack --dry-run 跑得通')
{
  const { status, signal, stderr, parsed } = dryRun()
  ok(status === 0 && !!parsed,
    'npm pack --dry-run --json 退出 0 且能解析（npm 自身可用）',
    `status=${status} signal=${signal} ${stderr.split('\n').filter(Boolean).slice(0, 2).join(' / ')}`)
  if (!parsed) {
    console.log('')
    console.log(`结果：${pass} passed, ${fail} failed`)
    process.exit(1)
  }

  const entries = (parsed.files ?? []).map((f) => (typeof f === 'string' ? { path: f } : f))
  const paths = entries.map((f) => String(f.path).replace(/\\/g, '/'))
  const set = new Set(paths)

  group('1. 包的身份与内容')
  ok(parsed.name === pkg.name, `包名 = ${pkg.name}（实际 ${parsed.name}）`)
  ok(parsed.version === pkg.version,
    `包内版本 = 仓库版本（包「${parsed.version}」，package.json「${pkg.version}」）`)
  ok(set.size === paths.length, `文件清单无重复（${paths.length} 个条目）`)
  ok(paths.length >= 60, `文件数不少于 60（实际 ${paths.length}）`)

  group('2. 运行时必需文件一个不少')
  const required = [
    // 2.5.0：默认 README 是中文（README.md），英文版是 README.en.md —— 两份都进包。
  'package.json', 'README.md', 'README.en.md', 'LICENSE', 'NOTICE', 'cordis.patch.yml',
    'icon.png',
    'lib/index.js', 'lib/client.js', 'lib/typert.host.js',
  ]
  const missingRoot = required.filter((p) => !set.has(p))
  ok(missingRoot.length === 0, '根文件与三个入口模块都在包里', missingRoot.join(', '))

  const libJs = walkJs(join(ROOT, 'lib'))
  const missingLib = libJs
    .map((p) => relative(ROOT, p).replace(/\\/g, '/'))
    .filter((p) => !set.has(p))
  ok(missingLib.length === 0,
    `lib/ 下每个 .js 都打进了包（${libJs.length} 个，漏 ${missingLib.length} 个）`,
    missingLib.slice(0, 5).join(', '))

  group('3. 白名单：不该进的什么都没进')
  const outside = paths.filter((p) => !allowedPath(p))
  ok(outside.length === 0, '包内路径全部在白名单内（lib/** 或根文件）', outside.slice(0, 5).join(', '))

  const forbidden = paths.filter((p) =>
    p.startsWith('test/') || p.startsWith('docs/') || p.startsWith('scripts/') ||
    p.startsWith('.github/') || p.endsWith('.tgz') ||
    ['pnpm-lock.yaml', 'pnpm-workspace.yaml', '.gitignore'].includes(p))
  ok(forbidden.length === 0, '测试 / 文档 / 脚本 / CI / 锁文件 / tgz 都不在包里', forbidden.slice(0, 5).join(', '))

  group('4. 反向对照：白名单不是恒真的')
  ok(allowedPath('lib/index.js') && allowedPath('package.json'), '白名单放行真正的包内文件')
  ok(allowedPath('skills/sage-mem/SKILL.md'), '白名单放行自带的 skills/ 子树')
  ok(!allowedPath('test/release-test.mjs') && !allowedPath('docs/1.0.0-contract.md'),
    '【反向对照】白名单确实会拒绝 test/ 与 docs/')
  // skills/ 的放行是**子树**，不是「任何看起来像技能的路径」—— 否则有人把
  // 别的项目的技能塞进 `skills-vendor/` 也会被放行。
  ok(!allowedPath('skills-vendor/x/SKILL.md') && !allowedPath('my-skills/x.md'),
    '【反向对照】skills 前缀的近邻路径不被放行')
}

// ── 2. 版本一致性（DOC-01） ─────────────────────────────────────
group('5. 版本一致性：package.json ↔ CHANGELOG ↔ 双语 README')
{
  const versionOf = (md, re) => (md.match(re) || [])[1] ?? null
  const en = readRoot('README.en.md')
  const zh = readRoot('README.md')
  const changelog = readRoot('CHANGELOG.md')
  const CUR_EN = /\*\*Current release: `([^`]+)`\*\*/
  const CUR_ZH = /\*\*当前发布版本：`([^`]+)`\*\*/
  const CHG = /^##\s+v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\s*$/m

  ok(versionOf(en, CUR_EN) === pkg.version,
    `README.en.md 的当前发布版本 = package.json.version（读「${versionOf(en, CUR_EN)}」，包「${pkg.version}」）`)
  ok(versionOf(zh, CUR_ZH) === pkg.version,
    `README.md 的当前发布版本 = package.json.version（读「${versionOf(zh, CUR_ZH)}」，包「${pkg.version}」）`)
  ok(versionOf(changelog, CHG) === pkg.version,
    `CHANGELOG 最新一节的版本 = package.json.version（读「${versionOf(changelog, CHG)}」，包「${pkg.version}」）`)

  // 1.0.0 是**冻结契约**的版本线，不是当前发布版本；两者必须同时在场、语义分开。
  ok(/\*\*Contract baseline: `1\.0\.0`\*\*/.test(en), 'README.en.md 明确区分「当前发布版本」与「契约基线 1.0.0」')
  ok(/\*\*契约基线：`1\.0\.0`\*\*/.test(zh), 'README.md 明确区分「当前发布版本」与「契约基线 1.0.0」')
  ok(!/Current version 1\.0\.0/.test(en) && !/当前版本 1\.0\.0/.test(zh),
    '两份 README 不再把 1.0.0 标成「当前版本」（DOC-01 的形态不许回来）')

  // 【反向对照】改掉那个数字，比较判据必须报出来 —— 否则上面三条可能只是恒真。
  const mutated = versionOf(en.replace(pkg.version, '9.9.9'), CUR_EN)
  ok(mutated === '9.9.9' && mutated !== pkg.version,
    '【反向对照】改掉当前版本，比较判据确实会报不一致')

  // ── `.release-notes.md`：GitHub Release 正文的唯一来源，此前**零守卫** ──────
  //
  // 2026-12-04 实测的欠账：`v2.33.0` 这个 tag 里，`.release-notes.md` 的第一行还是
  // `## 2.32.0`，而工作区那份已经是 2.33.0 —— 也就是说发布说明的来源文件与 tag 脱钩了：
  // 下次从 tag 取模板会取到上一版文案。原因是 2.33.0 的发布提交 `27226cb` 根本没碰这个文件，
  // 而 2.32.0 的 `98fcc31` 是随版本一起改的。**同一件事两次做法不同，说明流程里没有这一步。**
  //
  // 这条守卫只做一件事：它的第一节版本号必须等于 `package.json.version`。
  // 不校验正文质量（那归人），只校验「它说的是这一版」。
  if (existsSync(join(ROOT, '.release-notes.md'))) {
    const notes = readRoot('.release-notes.md')
    const notesVer = versionOf(notes, CHG)
    ok(notesVer === pkg.version,
      `.release-notes.md 的第一节版本 = package.json.version（读「${notesVer}」，包「${pkg.version}」）`,
      '发版前把 .release-notes.md 换成这一版的说明；它和 CHANGELOG 不一样，是一版一份、会被 Release 直接当正文')
    // 【反向对照】同样用「改一个数字」证明这条判据不是恒真。
    ok(versionOf(notes.replace(pkg.version, '0.0.1'), CHG) === '0.0.1',
      '【反向对照】改动 .release-notes.md 的版本号，比较判据会报出来')
  } else {
    ok(false, '.release-notes.md 存在（它是 GitHub Release 正文的唯一来源）')
  }
}

// ── 3. 兼容表对拍（COMP-01） ────────────────────────────────────
group('6. 兼容表：双语 README 逐行相同 + package.json 不许再补死字段')
{
  // 同一份声明曾被手抄了三遍（package.json + 中英 README）。1.6.1 之前它已经漂移过一次：
  // 本机实跑用的 DSH 0.2.1-rc.1 根本不在表里。
  //
  // **2.17.1 起 `package.json.dsh.compatibility.dshReleases` 被删掉了** —— 它是死字段：
  // 0.2.1-alpha.4 起宿主的兼容闸门只看 `engines.dsh`（`dsh-app-boot` 里 grep 不到任何读取点），
  // 写进这个字段**不会**让插件变成 compatible，只会让人以为「补一行 = 验过一次」。
  // README 的兼容表保留（对读者仍有参考价值），但它的身份从「声明」降级为「历史记录」——
  // 所以这里改成：双语互相对拍（防两份 README 自己漂），外加一条负向守卫（防有人把死字段补回来）。
  const readmeRows = (md) => {
    const out = new Map()
    for (const m of md.matchAll(/^\|\s*([0-9][0-9A-Za-z.\-]*)\s*\|\s*(compatible)\s*\|\s*$/gm)) out.set(m[1], m[2])
    return out
  }
  const en = readmeRows(readRoot('README.en.md'))
  const zh = readmeRows(readRoot('README.md'))
  const diff = (a, b) => [...new Set([...a.keys(), ...b.keys()])]
    .filter((k) => a.get(k) !== b.get(k))
    .map((k) => `${k}: ${a.get(k) ?? '—'} / ${b.get(k) ?? '—'}`)

  ok(en.size >= 5 && diff(en, zh).length === 0,
    `双语兼容表逐行相同（差 ${diff(en, zh).length} 行）`, diff(en, zh).slice(0, 4).join('；'))
  // 负向守卫：死字段不许回来。要回来必须先证明宿主的闸门真的读它（那时连这条一起改）。
  ok(pkg.dsh?.compatibility === undefined,
    'package.json 里没有 dsh.compatibility（0.2.1-alpha.4 起宿主只认 engines.dsh，写了是假承诺）')
  ok(typeof pkg.engines?.dsh === 'string' && pkg.engines.dsh.length > 0,
    'engines.dsh 存在（这才是宿主真正读的那一条）')
}

// ── 4. 安装入口只有一条（2.19.1 / D51） ─────────────────────────
/**
 * 为什么这条是**静态**的：安装的可复现性没法在单元测试里证明（那要装两遍），
 * 但「有没有人把绕法写回去」可以。这一组盯的是**形状**：
 *   - 两个 workflow 都必须调用同一个入口脚本；
 *   - 都不许再出现「临时改 package.json 绕过 peer 解析」那一套；
 *   - 锁存在、且不进 npm 包；
 *   - 两份 README 的安装命令是同一条。
 * 真正「装得起来、树对不对」由 CI 与干净副本验（见 `docs/release-checklist.md` 第 2 步）。
 */
group('7. 安装入口只有一条：两个 workflow 都走 scripts/install-dev.mjs')
{
  const ENTRY = 'scripts/install-dev.mjs'
  const WORKFLOWS = ['.github/workflows/test.yml', '.github/workflows/publish.yml']
  /** 每一条都是「绕开声明」的具体形态，不是风格偏好。 */
  const BANNED = [
    ['package.json.ci-backup', '临时备份 / 还原 package.json'],
    ['--no-save', '--no-save（不改 package.json 就装依赖）'],
    ['--no-package-lock', '--no-package-lock（绕过锁）'],
    ['--legacy-peer-deps', '--legacy-peer-deps（实测让 35 个套件成片红）'],
    [/delete\s+[\w$.]*peerDependencies/, '临时删 peerDependencies 再装'],
  ]
  const hits = (src) => BANNED
    .filter(([needle]) => (needle instanceof RegExp ? needle.test(src) : src.includes(needle)))
    .map(([, why]) => why)

  ok(existsSync(join(ROOT, ENTRY)), `${ENTRY} 存在（唯一安装入口）`)

  const missingEntry = []
  const leftovers = []
  for (const rel of WORKFLOWS) {
    let src
    try { src = readRoot(rel) } catch { ok(false, `${rel} 存在`); continue }
    if (!src.includes(ENTRY)) missingEntry.push(rel)
    for (const why of hits(src)) leftovers.push(`${rel}: ${why}`)
  }
  ok(missingEntry.length === 0, `两个 workflow 都调用 ${ENTRY}`, missingEntry.join('、'))
  ok(leftovers.length === 0, 'workflow 里没有「临时改 package.json / 绕过锁」的旧绕法', leftovers.slice(0, 4).join('；'))

  // 【反向对照】判据不是恒真：旧的安装行必须被抓到。
  const ghostBad = 'cp package.json package.json.ci-backup && npm install --no-save --no-package-lock zod@4.4.3'
  ok(hits(ghostBad).length >= 3, '【反向对照】旧安装行（备份 + --no-save + --no-package-lock）确实会被抓到', hits(ghostBad).join('；'))
  ok(hits(`node ${ENTRY}`).length === 0, '【反向对照】新入口本身不会被误判', hits(`node ${ENTRY}`).join('；'))

  // 锁：必须存在，而且不能被打进 npm 包（它是开发物，不是运行时产物）。
  const lockPath = join(ROOT, 'package-lock.json')
  ok(existsSync(lockPath), 'package-lock.json 存在（依赖树的权威，随仓库走）')
  if (existsSync(lockPath)) {
    let lock = null
    try { lock = JSON.parse(readFileSync(lockPath, 'utf8')) } catch { /* 下面那条会红 */ }
    ok(!!lock && typeof lock.packages === 'object', 'package-lock.json 可解析且含 packages 表')
    // 与 package.json 的声明必须对得上（`npm ci` 就是这么判断的，这里提前一步）。
    const rootEntry = lock?.packages?.[''] ?? {}
    const canon = (o) => Object.keys(o ?? {}).sort().map((k) => [k, o[k]])
    const same = (a, b) => JSON.stringify(canon(a)) === JSON.stringify(canon(b))
    const drift = ['dependencies', 'devDependencies', 'peerDependencies']
      .filter((k) => !same(pkg[k] ?? {}, rootEntry[k] ?? {}))
    ok(drift.length === 0, '锁里的根声明与 package.json 一致（否则 npm ci 会直接失败）', drift.join(' / '))
  }

  const { parsed } = dryRun()
  const packed = (parsed?.files ?? [])
    .map((f) => String(typeof f === 'string' ? f : f.path).replace(/\\/g, '/'))
  ok(!!parsed && packed.length > 0 && !packed.includes('package-lock.json'),
    'package-lock.json 不在 npm pack 清单里', parsed ? `条目 ${packed.length}` : 'npm pack --dry-run 没跑通')

  // 两份 README 的安装命令必须是同一条（注释可以各用各的语言）。
  const installLine = (md) => {
    const m = md.match(/^\s*node scripts\/install-dev\.mjs.*$/m)
    return m ? m[0].replace(/#.*$/, '').trim() : null
  }
  let zh = null
  let en = null
  try {
    zh = installLine(readRoot('README.md'))
    en = installLine(readRoot('README.en.md'))
  } catch { /* 上面各组已判过存在性 */ }
  ok(!!zh && !!en && zh === en,
    '两份 README 的安装命令是同一条', `README.md=${zh} / README.en.md=${en}`)
}

console.log('')
console.log(`结果：${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
