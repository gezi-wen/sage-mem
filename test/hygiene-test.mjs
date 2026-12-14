/**
 * 「写后体检」的**纯判据**断言（lib/memory/hygiene.js + frontmatter.js 抽出的共享判据）。
 *
 * 这一层要钉住的不是 happy path，而是**噪音方向**：体检唯一的失败方式是每写一次就
 * 说一堆不该说的话 —— 一旦它变成常驻噪音，真有坏格式时模型也不会再看。所以每条判据
 * 都成对写：该报的必须报，**不该报的一个字都不许报**（合法引号、URL 的冒号、
 * 时间里的冒号、主题相近但不重复）。
 *
 * 纯函数、零 IO：夹具全是合成字符串，不碰真实记忆库，也不落任何盘。
 */
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const LIB = new URL('../lib/', import.meta.url)
const {
  HYGIENE_ISSUE,
  HYGIENE_CONTEXT_NAME,
  HYGIENE_MAX_BYTES,
  MIN_DUP_DESCRIPTION_CHARS,
  lintMemory,
  normalizeText,
  signatureOf,
  findHighConfidenceDuplicates,
  renderHygieneText,
  issueKey,
} = await import(new URL('memory/hygiene.js', LIB).href)
const { findYamlHazards, typePrefixIssue, usesCrlf } = await import(new URL('memory/frontmatter.js', LIB).href)

let pass = 0
let fail = 0
const ok = (cond, name, extra = '') => {
  if (cond) { pass++; console.log(`  PASS ${name}`) }
  else { fail++; console.log(`  FAIL ${name}${extra ? '\n       ' + extra : ''}`) }
}
const group = (t) => console.log(`== ${t} ==`)
const codes = (r) => r.issues.map((i) => i.code)
const has = (r, code) => codes(r).includes(code)
const j = (v) => JSON.stringify(v)

/** 一份**完全正常**的记忆：下面所有「不许多说」的断言都以它为基线。 */
const GOOD = `---
name: 正常条目
description: 一条完全合规的记忆条目，用来对照噪音
type: project
metadata:
  node_type: memory
---

正文一段。
`
const BODY_BYTE = Buffer.byteLength(GOOD, 'utf8')
const lint = (content, name = 'project_good.md') => lintMemory({ name, content, bytes: Buffer.byteLength(content, 'utf8') })

group('1. 常量：码表唯一、上下文名固定')
{
  const vals = Object.values(HYGIENE_ISSUE)
  ok(new Set(vals).size === vals.length, 'issue code 互不重复', j(vals))
  ok(Object.isFrozen(HYGIENE_ISSUE), '码表冻结（调用方改不动判据）')
  for (const need of ['no-frontmatter', 'no-type', 'type-prefix', 'empty-description', 'yaml-hash', 'yaml-colon', 'size-warn', 'size-force', 'crlf', 'missing-index', 'near-duplicate']) {
    ok(vals.includes(need), `码表含 ${need}`)
  }
  ok(HYGIENE_CONTEXT_NAME === 'sage-mem:hygiene', '上下文名是 sage-mem:hygiene', HYGIENE_CONTEXT_NAME)
  ok(Number.isFinite(HYGIENE_MAX_BYTES) && HYGIENE_MAX_BYTES > 0 && HYGIENE_MAX_BYTES <= 2048,
    `提示上限有界且很小（${HYGIENE_MAX_BYTES}）`)
}

group('2. 正常记忆：零提示（最重要的一条）')
{
  const r = lint(GOOD)
  ok(r.issues.length === 0, '合规记忆一条问题都不报', j(codes(r)))
  ok(r.file === 'project_good.md' && r.bytes === BODY_BYTE, 'file / bytes 原样带回')
  ok(lint(GOOD.replace('type: project', 'type: user'), 'user_me.md').issues.length === 0, '换一个合法前缀照样零提示')
  ok(lint(GOOD.replace('type: project', 'type: user'), 'user_me.md') !== null && has(lint(GOOD, 'user_me.md'), HYGIENE_ISSUE.TYPE_PREFIX),
    '【反向对照】同一份内容换个不匹配的前缀 → 立刻报（判据不是恒真）')
  ok(renderHygieneText([]) === '', '没有问题 → 上下文一个字都不发')
}

group('3. frontmatter / type / description 三件套')
{
  const noFm = lint('只有正文，没有 frontmatter\n', 'project_x.md')
  ok(has(noFm, HYGIENE_ISSUE.NO_FRONTMATTER), '缺 frontmatter → 报', j(codes(noFm)))
  ok(!has(noFm, HYGIENE_ISSUE.NO_TYPE), '缺 frontmatter 时不再叠一条「缺 type」（那是同一个洞）', j(codes(noFm)))

  const noType = lint('---\nname: 甲\ndescription: 有描述但没写 type\n---\n\n正文\n', 'project_x.md')
  ok(has(noType, HYGIENE_ISSUE.NO_TYPE), '缺 type → 报', j(codes(noType)))
  ok(!has(noType, HYGIENE_ISSUE.TYPE_PREFIX), '缺 type 时不叠「前缀不一致」', j(codes(noType)))

  const wrong = lint('---\nname: 甲\ntype: user\ndescription: type 写成 user 但名字是 project\n---\n\n正文\n', 'project_x.md')
  ok(has(wrong, HYGIENE_ISSUE.TYPE_PREFIX), 'type 与文件名前缀不一致 → 报', j(codes(wrong)))
  const tp = wrong.issues.find((i) => i.code === HYGIENE_ISSUE.TYPE_PREFIX)
  ok(tp.prefix === 'project' && tp.effective === 'user', '带回前缀与生效 type 供解释', j(tp))

  const okType = lint('---\nname: 甲\ndescription: 前缀对得上\n---\n\n正文\n'.replace('description', 'type: project\ndescription'), 'project_x.md')
  ok(!has(okType, HYGIENE_ISSUE.TYPE_PREFIX), '前缀对得上 → 不报', j(codes(okType)))

  const noDesc = lint('---\nname: 甲\ntype: project\ndescription:\n---\n\n正文\n', 'project_x.md')
  ok(has(noDesc, HYGIENE_ISSUE.EMPTY_DESCRIPTION), 'description 为空 → 报', j(codes(noDesc)))
  const emptyDesc2 = lint('---\nname: 甲\ntype: project\ndescription: ""\n---\n\n正文\n', 'project_x.md')
  ok(has(emptyDesc2, HYGIENE_ISSUE.EMPTY_DESCRIPTION), 'description 写成空引号也算空', j(codes(emptyDesc2)))
}

group('4. YAML 两个静默陷阱：该报的报，合法的别误报')
{
  const hash = findYamlHazards('---\nname: 甲\ndescription: 见 # 这里会被当注释\ntype: project\n---\n')
  ok(hash.some((h) => h.kind === 'hash'), '未加引号的「 #」→ 判为可疑', j(hash))
  const quotedHash = findYamlHazards('---\nname: 甲\ndescription: "见 # 这里在引号里"\ntype: project\n---\n')
  ok(!quotedHash.some((h) => h.kind === 'hash'), '**引号包裹的不误报**', j(quotedHash))
  const singleQuoted = findYamlHazards("---\ndescription: '见 # 单引号里'\n---\n")
  ok(!singleQuoted.some((h) => h.kind === 'hash'), '单引号包裹的不误报', j(singleQuoted))

  const colon = findYamlHazards('---\nname: 甲\ndescription: 结论: 这样写会被当嵌套映射\n---\n')
  ok(colon.some((h) => h.kind === 'colon'), '未加引号的「: 」→ 判为可疑', j(colon))
  const quotedColon = findYamlHazards('---\ndescription: "结论: 引号里就没事"\n---\n')
  ok(!quotedColon.some((h) => h.kind === 'colon'), '引号里的「: 」不误报', j(quotedColon))
  const url = findYamlHazards('---\ndescription: 见 https://example.invalid/a\ntype: project\n---\n')
  ok(!url.some((h) => h.kind === 'colon'), 'URL 里的冒号（后面不是空格）不误报', j(url))
  const time = findYamlHazards('---\nupdated: 2026-12-14 10:30\ntype: project\n---\n')
  ok(!time.some((h) => h.kind === 'colon'), '时间里的冒号不误报', j(time))
  ok(findYamlHazards('没有 frontmatter\n').length === 0, '没有 frontmatter → 空数组（不猜）')
  ok(findYamlHazards(undefined).length === 0, '非法入参 → 空数组（不抛）')

  const hazardNote = lint('---\nname: 甲\ntype: project\ndescription: 结论: 写法可疑\n---\n\n正文\n', 'project_x.md')
  ok(has(hazardNote, HYGIENE_ISSUE.YAML_COLON), '体检把冒号陷阱报成 yaml-colon', j(codes(hazardNote)))
  ok(lint('---\nname: 甲\ntype: project\ndescription: 见 # 注释陷阱\n---\n\n正文\n', 'project_x.md')
    .issues.some((i) => i.code === HYGIENE_ISSUE.YAML_HASH), '体检把井号陷阱报成 yaml-hash')
}

group('5. 体积软线与 CRLF')
{
  const big = (kb) => `---\nname: 甲\ntype: project\ndescription: 大文件\n---\n\n${'字'.repeat(0)}` + 'x'.repeat(Math.round(kb * 1024))
  const warn = lint(big(17), 'project_big.md')
  ok(has(warn, HYGIENE_ISSUE.SIZE_WARN), '17 KB → size-warn', j(codes(warn)))
  ok(!has(warn, HYGIENE_ISSUE.SIZE_FORCE), '17 KB 不报 force')
  const force = lint(big(41), 'project_big.md')
  ok(has(force, HYGIENE_ISSUE.SIZE_FORCE), '41 KB → size-force', j(codes(force)))
  ok(!has(force, HYGIENE_ISSUE.SIZE_WARN), 'force 不叠 warn（同一个洞只报最重的那档）', j(codes(force)))
  const sizeIssue = force.issues.find((i) => i.code === HYGIENE_ISSUE.SIZE_FORCE)
  ok(Number.isFinite(sizeIssue.limit) && sizeIssue.limit > 0, '带回该档的线（供解释用）', j(sizeIssue))
  ok(lint(big(1), 'project_small.md').issues.length === 0, '1 KB → 报体积问题？不报')

  ok(usesCrlf('a\r\nb\r\n') === true, 'CRLF 判据：真', '')
  ok(usesCrlf('a\nb\n') === false, 'CRLF 判据：假')
  ok(has(lint('---\r\nname: 甲\r\ntype: project\r\ndescription: 有描述\r\n---\r\n\r\n正文\r\n', 'project_x.md'), HYGIENE_ISSUE.CRLF),
    'CRLF 文件 → 报 crlf（只提示，不自动改）')
  ok(!has(lint(GOOD), HYGIENE_ISSUE.CRLF), 'LF 文件不报 CRLF')
}

group('6. 近似重复：只用高确定性信号')
{
  ok(MIN_DUP_DESCRIPTION_CHARS >= 8, `描述判重的最短长度不能太松（${MIN_DUP_DESCRIPTION_CHARS}）`)
  const subject = { file: 'project_alpha.md', name: '甲项目', description: '甲项目的部署流程与端口', aliases: ['alpha-deploy'] }

  const sameName = findHighConfidenceDuplicates(subject, [{ file: 'project_alpha2.md', name: '甲项目', description: '讲的是别的事情', aliases: [] }])
  ok(sameName.length === 1 && sameName[0].reason === 'same-name', '规范化 name 相同 → same-name', j(sameName))

  const sameDesc = findHighConfidenceDuplicates(subject, [{ file: 'project_beta.md', name: '乙项目', description: '甲项目的部署流程与端口。', aliases: [] }])
  ok(sameDesc.length === 1 && sameDesc[0].reason === 'same-description', '规范化 description 相同（只差句号）→ same-description', j(sameDesc))

  const sharedAlias = findHighConfidenceDuplicates(subject, [{ file: 'reference_x.md', name: '丙', description: '完全不同的描述文字', aliases: ['alpha-deploy'] }])
  ok(sharedAlias.length === 1 && sharedAlias[0].reason === 'shared-alias', '明确共享别名 → shared-alias', j(sharedAlias))

  const near = findHighConfidenceDuplicates(subject, [{ file: 'project_gamma.md', name: '乙项目', description: '乙项目的部署流程与端口', aliases: ['beta-deploy'] }])
  ok(near.length === 0, '**普通相似（同一模板、不同主语）不误报** —— 模糊分数未经评测不启用', j(near))

  const self = findHighConfidenceDuplicates(subject, [{ file: 'project_alpha.md', name: '甲项目', description: '甲项目的部署流程与端口', aliases: ['alpha-deploy'] }])
  ok(self.length === 0, '排除自身（同一份文件不与自己重复）', j(self))

  const emptyName = findHighConfidenceDuplicates({ file: 'a.md', name: '', description: '', aliases: [] }, [{ file: 'b.md', name: '', description: '', aliases: [] }])
  ok(emptyName.length === 0, 'name / description / aliases 全空 → 不猜（空不能等于空）', j(emptyName))

  const shortAlias = findHighConfidenceDuplicates({ file: 'a.md', name: '甲', description: '', aliases: ['ab'] }, [{ file: 'b.md', name: '乙', description: '', aliases: ['ab'] }])
  ok(shortAlias.length === 1, '两个字符以上的别名共享就算（alpha 级别的证据）', j(shortAlias))
  const oneCharAlias = findHighConfidenceDuplicates({ file: 'a.md', name: '甲', description: '', aliases: ['x'] }, [{ file: 'b.md', name: '乙', description: '', aliases: ['x'] }])
  ok(oneCharAlias.length === 0, '单字符别名太弱，不据此报重复', j(oneCharAlias))

  ok(normalizeText('  A  b。 ') === normalizeText('ab'), '归一：大小写 / 空白 / 句末标点都不算差异', normalizeText('  A  b。 '))
  ok(normalizeText('甲项目') !== normalizeText('乙项目'), '归一不会把不同内容抹成一样')
}

group('7. 去重键与签名：顺序无关、变了才变')
{
  // N6：键用「规范文件名」（IO 层 readdir 解析出的实际条目名）逐字拼接，不再折叠大小写 ——
  // 大小写敏感卷上 Project_A.md 与 project_a.md 是两个文件，折叠会误合并。
  ok(issueKey('Project_A.md', 'no-type') !== issueKey('project_a.md', 'no-type'),
    'issueKey 不折叠大小写（大小写敏感卷上的两个不同文件是两个键）', issueKey('Project_A.md', 'no-type'))
  ok(issueKey('Project_A.md', 'no-type') === issueKey('Project_A.md', 'no-type'), '同一个规范名的同一 code 同键')
  ok(issueKey('a.md', 'no-type') !== issueKey('a.md', 'crlf'), '不同 code 是不同键')

  const one = [{ file: 'a.md', issues: [{ code: 'no-type' }] }, { file: 'b.md', issues: [{ code: 'crlf' }] }]
  const reordered = [{ file: 'b.md', issues: [{ code: 'crlf' }] }, { file: 'a.md', issues: [{ code: 'no-type' }] }]
  ok(signatureOf(one) === signatureOf(reordered), '签名与顺序无关（同一批问题不因顺序变化重发）')
  ok(signatureOf([]) === '', '没有问题 → 空签名')
  ok(signatureOf([{ file: 'a.md', issues: [] }]) === '', '条目在但没有问题 → 仍是空签名')
  ok(signatureOf(one) !== signatureOf([{ file: 'a.md', issues: [{ code: 'no-type' }] }]), '问题消失 → 签名变化')
  ok(signatureOf(one) !== signatureOf([...one, { file: 'c.md', issues: [{ code: 'crlf' }] }]), '新问题出现 → 签名变化')
}

group('8. 提示文本：小、只说问题、不搬正文')
{
  const entries = [
    { file: 'project_a.md', issues: [{ code: HYGIENE_ISSUE.NO_TYPE }, { code: HYGIENE_ISSUE.MISSING_INDEX }] },
    { file: 'project_b.md', issues: [{ code: HYGIENE_ISSUE.NEAR_DUPLICATE, other: 'project_c.md' }] },
  ]
  const text = renderHygieneText(entries)
  ok(typeof text === 'string' && text !== '', '有问题 → 有文本')
  ok(text.includes('project_a.md') && text.includes('project_b.md'), '逐条点名文件')
  ok(text.includes(HYGIENE_CONTEXT_NAME.replace('sage-mem:', '')) || text.includes('写后体检'), '标题可辨认（写后体检）', text.split('\n')[0])
  ok(!text.includes('undefined'), '不出现 undefined', text)
  ok(Buffer.byteLength(text, 'utf8') <= HYGIENE_MAX_BYTES, `文本不超过上限（${Buffer.byteLength(text, 'utf8')} ≤ ${HYGIENE_MAX_BYTES}）`)
  ok(text.split('\n').length <= 10, '行数受控（清单不是报告）')

  const many = Array.from({ length: 40 }, (_, i) => ({ file: `p_${i}.md`, issues: [{ code: HYGIENE_ISSUE.CRLF }] }))
  const manyText = renderHygieneText(many)
  ok(Buffer.byteLength(manyText, 'utf8') <= HYGIENE_MAX_BYTES, `40 条也不超上限（${Buffer.byteLength(manyText, 'utf8')}）`)
  ok((manyText.match(/p_\d+\.md/g) || []).length < 40, '超出上限时截断（不长成报告）')

  const SECRET = '这条是正文，绝不该出现在提示里'
  const withBody = [{ file: 'project_d.md', issues: [{ code: HYGIENE_ISSUE.NO_FRONTMATTER }], body: SECRET }]
  ok(!renderHygieneText(withBody).includes(SECRET), '**正文一个字都不进提示**')
  ok(renderHygieneText([{ file: 'project_e.md', issues: [] }]) === '', '没有问题条目 → 空串')

  // N10：issue.line 是用户 frontmatter 的行片段（findYamlHazards 给的后 100 字），
  // 只许留在内存判据里；渲染进上下文就等于把用户正文抄进自动提示。
  const LINE_SECRET = 'frontmatter-行片段-绝不该进提示'
  const hazContent = `---\nname: 甲\ntype: project\ndescription: 正常描述\nnote: 结论: ${LINE_SECRET}\n---\n\n正文\n`
  const haz = lint(hazContent, 'project_haz.md')
  const hazIssue = haz.issues.find((i) => i.code === HYGIENE_ISSUE.YAML_COLON)
  ok(!!hazIssue && typeof hazIssue.line === 'string' && hazIssue.line.includes(LINE_SECRET),
    'issue.line 确实带着 frontmatter 行片段（判据内部去重用）')
  const hazText = renderHygieneText([{ file: 'project_haz.md', issues: haz.issues }])
  ok(hazText.includes('project_haz.md'), '有 YAML 陷阱 → 照常点名文件')
  ok(!hazText.includes(LINE_SECRET), '渲染的提示文本不含 frontmatter 行片段（N10）', hazText)
}

group('9. 与审计同源：抽出的判据与 audit 的结论逐条一致')
{
  const root = await mkdtemp(join(tmpdir(), 'sage-mem-hyg-'))
  try {
    const dir = join(root, 'memory')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'MEMORY.md'), '# 索引\n\n- [甲](project_alpha.md) — 甲\n', 'utf8')
    await writeFile(join(dir, 'project_alpha.md'),
      '---\nname: 甲\ntype: user\ndescription: 见 # 陷阱\naliases:\n  - 甲甲\n---\n\n正文\n', 'utf8')
    await writeFile(join(dir, 'feedback_beta.md'),
      '---\nname: 乙\ntype: feedback\ndescription: 正常\n---\n\n正文\n', 'utf8')

    const { auditMemoryDir } = await import(new URL('audit.js', new URL('autodream/', LIB)).href)
    const report = await auditMemoryDir(dir)
    ok(report.hashHazards.some((h) => h.file === 'project_alpha.md'), '审计仍报「 #」陷阱（抽取判据没改行为）', j(report.hashHazards))
    ok(report.hashHazards.every((h) => typeof h.line === 'string' && h.line.length > 0), '审计行的形状没变（file + line）')
    ok(report.typeMismatch.some((m) => m.file === 'project_alpha.md' && m.prefix === 'project' && m.effective === 'user'),
      '审计仍报 type 与前缀不一致，且仍带 type / prefix / effective', j(report.typeMismatch))
    ok(!report.typeMismatch.some((m) => m.file === 'feedback_beta.md'), '前缀对得上的不报（反向对照）')
    ok(!report.noFrontmatter.some((m) => m.file === 'feedback_beta.md'), '有 frontmatter 的不报缺 frontmatter（反向对照）')

    const hz = findYamlHazards(await (await import('node:fs/promises')).readFile(join(dir, 'project_alpha.md'), 'utf8'))
    ok(hz.filter((h) => h.kind === 'hash').length === report.hashHazards.filter((h) => h.file === 'project_alpha.md').length,
      '同一份文件：抽出的判据与审计报的条数一致', `${hz.length} vs ${report.hashHazards.length}`)
    const sameEntry = lint(await (await import('node:fs/promises')).readFile(join(dir, 'project_alpha.md'), 'utf8'), 'project_alpha.md')
    ok(has(sameEntry, HYGIENE_ISSUE.TYPE_PREFIX) && has(sameEntry, HYGIENE_ISSUE.YAML_HASH),
      '同一份坏文件：体检与审计结论一致（一套判据两处复用）', j(codes(sameEntry)))
  } finally {
    await rm(root, { recursive: true, force: true }).catch(() => {})
  }
}

console.log(`\n结果：${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
