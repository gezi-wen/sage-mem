#!/usr/bin/env node
/**
 * 「同一个字面量只许有一种定义」的启发式守卫（1.3.0 新增）。
 *
 * 1.3.0 收敛了文件名规则 / 时间戳 / 体积上限。合并完成不等于以后不会长回去 ——
 * 下一个人复制粘贴一个 `'session-log.md'` 不会有任何东西变红。这里按**字面量**扫
 * `lib/**`：每个"应该只有一处"的串，只允许出现在白名单文件里。
 *
 * ⚠️ 扫描前先剥注释：这些词在解释性注释里被提到是**正确**的（注释就是写给下一个人看的），
 * 只有代码里再写一份才是重复。剥法朴素，但这里只用于"出现次数"判断，误伤方向是漏报。
 *
 * 反向对照写在本套件里（不碰仓库文件）：构造一份带重复的源码，判据必须报出来。
 */
import { readFileSync, readdirSync } from 'node:fs'
import { relative } from 'node:path'

let pass = 0
let fail = 0
const ok = (cond, name, extra) => {
  if (cond) { pass++; console.log(`  PASS ${name}`) }
  else { fail++; console.log(`  FAIL ${name}${extra ? ' — ' + extra : ''}`) }
}
const group = (t) => console.log(`== ${t} ==`)

const LIB = new URL('../lib/', import.meta.url)
function walk(dir) {
  const out = []
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = new URL(e.name + (e.isDirectory() ? '/' : ''), dir)
    if (e.isDirectory()) out.push(...walk(p))
    else if (e.name.endsWith('.js') && e.name !== 'client.js') out.push({ rel: relative(decodeURIComponent(LIB.pathname).replace(/^\//, ''), decodeURIComponent(p.pathname).replace(/^\//, '')).replace(/\\/g, '/'), src: readFileSync(p, 'utf8') })
  }
  return out
}
const SOURCES = walk(LIB)
const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')

/** 判据：literal 出现在 allow 之外的文件里 → 违规。 */
function violations(sources, literal, allow) {
  const out = []
  for (const f of sources) {
    if (allow.includes(f.rel)) continue
    const n = strip(f.src).split(literal).length - 1
    if (n > 0) out.push(`${f.rel}(${n})`)
  }
  return out
}

const RULES = [
  { literal: "'session-log.md'", allow: ['shared/md-name.js'], why: '流水规范名只在 shared/md-name.js（其余用 SESSION_LOG_KEY）' },
  { literal: "'memory.md'", allow: ['shared/md-name.js'], why: '索引规范名只在 shared/md-name.js（其余用 INDEX_FILE_KEY）' },
  { literal: 'MAX_FILE_BYTES =', allow: ['shared/limits.js'], why: '512 KB 上限只在 shared/limits.js 定义' },
  { literal: 'MAX_RAW_BYTES =', allow: ['shared/limits.js'], why: '4 MB 上限只在 shared/limits.js 定义' },
  // 2.10.1 体积治理：四条软线同样只许一处。判据是「字面量 + =」，所以别处写
  // `const X = 16 * 1024` 这种照抄数字的写法它拦不住（现有两条规则同病，已知洞）。
  { literal: 'TRIM_WARN_BYTES =', allow: ['shared/limits.js'], why: '16 KB 提醒线只在 shared/limits.js 定义' },
  { literal: 'TRIM_FORCE_BYTES =', allow: ['shared/limits.js'], why: '40 KB 强制线只在 shared/limits.js 定义' },
  { literal: 'INDEX_LINE_CHARS =', allow: ['shared/limits.js'], why: '索引单行宽度只在 shared/limits.js 定义' },
  { literal: 'INDEX_DOC_BYTES =', allow: ['shared/limits.js'], why: '索引整份上限只在 shared/limits.js 定义' },
  { literal: '${p(d.getMonth() + 1)}-${p(d.getDate())}', allow: ['shared/stamp.js'], why: '本地日期/时间戳只在 shared/stamp.js 格式化' },
  { literal: 'LIMIT_SPECS = {', allow: ['memory/config.js'], why: '注入上限的取值与边界只在 memory/config.js' },
  { literal: 'NON_ENTRY_FILES = new Set', allow: ['memory/config.js'], why: '非记忆条目集合只在 memory/config.js' },
]

group('1. 每个「只许一处」的字面量都只剩一处')
for (const r of RULES) {
  const bad = violations(SOURCES, r.literal, r.allow)
  ok(bad.length === 0, r.why, bad.join(', '))
  ok(SOURCES.some((f) => r.allow.includes(f.rel) && f.src.includes(r.literal)),
    `白名单文件里确实还留着它：${r.literal}`, r.allow.join(','))
}

group('2. 共享模块必须是零依赖')
{
  for (const name of ['md-name.js', 'stamp.js', 'limits.js']) {
    const f = SOURCES.find((x) => x.rel === `shared/${name}`)
    ok(!!f && !/^import\s/m.test(f.src), `${name} 零 import（谁都能引，不制造循环）`, f ? f.src.match(/^import[^\n]*/m)?.[0] : '文件不存在')
  }
}

group('3. lib/ 根目录只剩组合根与再导出层')
{
  const root = SOURCES.filter((f) => !f.rel.includes('/')).map((f) => f.rel).sort()
  ok(JSON.stringify(root) === JSON.stringify(['autodream.js', 'index.js', 'settings.js', 'typert.host.js', 'update.js']),
    'lib/ 根只有 index / autodream / settings / update / typert.host（client.js 是构建产物已排除）', root.join(','))
}

/**
 * 从一份**已剥注释**的源码里抠出所有具名函数体（按大括号配对）。
 *
 * 只用于「两个函数是不是逐字相同」这一件事，所以不追求完整解析：
 * 字符串里出现大括号会让配对偏，偏了的结果是**漏报**（拿不到干净的函数体就被长度阈值挡掉），
 * 不会误报 —— 这个方向是刻意的。
 */
function extractFns(src) {
  const out = []
  const re = /function\s+([A-Za-z0-9_$]+)\s*\(/g
  let m
  while ((m = re.exec(src)) !== null) {
    const open = src.indexOf('{', m.index)
    if (open < 0) continue
    let depth = 0
    let i = open
    for (; i < src.length; i++) {
      if (src[i] === '{') depth++
      else if (src[i] === '}') { depth--; if (depth === 0) break }
    }
    if (depth !== 0) continue
    out.push({ name: m[1], body: src.slice(open, i + 1) })
  }
  return out
}

/** 两个**不同文件**里出现逐字相同的函数体 → 返回人类可读的对照串。 */
function findCrossFileDups(shards) {
  const seen = new Map()
  const dups = []
  for (const s of shards) {
    for (const fn of extractFns(s.src)) {
      const key = fn.body.replace(/\s+/g, '')
      // 太短的函数天然长得一样（`return false`、`return null`），不参与比较。
      if (key.length < 160) continue
      const prev = seen.get(key)
      if (!prev) seen.set(key, { file: s.rel, name: fn.name })
      else if (prev.file !== s.rel) dups.push(`${prev.file}:${prev.name} ≡ ${s.rel}:${fn.name}`)
    }
  }
  return dups
}
group('3.5 client 分片之间没有逐字相同的函数（2026-12-04 新增）')
{
  // 为什么这条要单独存在：client 分片拼成**同一个作用域**，复制粘贴一份函数就能跑，
  // 什么都不会红。2026-12-04 的 `parseTagsOf`（`parseTagInput` 的复制品）就是这么活下来的，
  // 直到它漏掉 `tags` 维度造成「界面显示未勾、后端照导」才被发现。
  //
  // 判据是**逐字相同**（去掉空白后比较），不是相似 —— 相似的那类（星图的 `parseInline` 与
  // 待办看板的 `todoInline`）是 StarmapRuntime 的 IIFE 墙逼出来的，报出来也没法改，会变成噪音。
  const CLIENT = new URL('../client/', import.meta.url)
  const shards = readdirSync(CLIENT, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith('.js'))
    .map((e) => ({ rel: e.name, src: strip(readFileSync(new URL(e.name, CLIENT), 'utf8')) }))
  const dups = findCrossFileDups(shards)

  ok(dups.length === 0, 'client 分片之间没有逐字相同的函数（复制粘贴会在这里红）', dups.join('; '))
  ok(shards.length >= 20, `扫到的分片数合理（${shards.length}）`)
  // 反向对照：判据自己得能抓到一份复制品。
  const fake = extractFns('function alpha(a, b) { const x = a + b; const y = x * 2; const z = y - 1; return z + a + b + x + y }')
  ok(fake.length === 1 && fake[0].name === 'alpha', '【反向对照】函数提取器能抠出函数体', String(fake.length))
  // 判据本身也得能抓到一份复制品：同一份函数体出现在两个"文件"里 → 必须命中。
  const twin = `function alpha(a, b) { const x = a + b * 2; const y = x * 3 - a; const z = y / (b || 1) + 7; const w = [x, y, z].reduce(function (p, q) { return p + q }, 0); const v = Object.keys({ a: 1, b: 2 }).map(function (k) { return k + x + y }); return w + v.join('') + a + b + x + y + z }`
  const hit = findCrossFileDups([{ rel: 'a.js', src: twin }, { rel: 'b.js', src: twin }])
  ok(hit.length === 1 && hit[0].startsWith('a.js:alpha'), '【反向对照】两个文件里同一份函数 → 判据命中', hit.join(','))
  const self = findCrossFileDups([{ rel: 'a.js', src: twin + twin }])
  ok(self.length === 0, '【反向对照】同一个文件里调用两次不算（只比跨文件）', self.join(','))
}

group('4. 【反向对照】判据本身会红')
{
  const fake = [
    { rel: 'shared/limits.js', src: 'export const MAX = 512 * 1024' },
    { rel: 'memory/elsewhere.js', src: 'const x = 512 * 1024' },
  ]
  const v = violations(fake, '512 * 1024', ['shared/limits.js'])
  ok(v.length === 1 && v[0].startsWith('memory/elsewhere.js'), '【反向对照】多写一份副本 → 判据命中', v.join(','))
  const clean = [fake[0]]
  ok(violations(clean, '512 * 1024', ['shared/limits.js']).length === 0, '【反向对照】只有白名单那一份 → 不报')
  const commented = [{ rel: 'memory/x.js', src: '// 512 * 1024 是上限\n/* 512 * 1024 */' }]
  ok(violations(commented, '512 * 1024', []).length === 0, '【反向对照】注释里提到不算重复（先剥注释）')
}

console.log(`\n结果：${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
