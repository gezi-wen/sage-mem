#!/usr/bin/env node
/**
 * intake-policy-test.mjs — 2.26.0 写侧的**纯判据**（提交校验 / 提案 / 渲染）。
 *
 * 为什么先写这一份：校验是安全边界（外来 agent 不许写 user_* / feedback_*，不许覆盖同名），
 * 而它的故障形态是「安静地放进来一条本不该收的」。判据必须能对着字符串断言。
 *
 * 用法: node test/intake-policy-test.mjs
 */
import {
  SUBMIT_LIMITS,
  SUBMIT_TYPES,
  normalizeSource,
  proposeFor,
  renderReport,
  renderSubmission,
  validateSubmission,
} from '../lib/intake/policy.js'

let pass = 0
let fail = 0
function ok(cond, name, extra) {
  if (cond) { pass++; console.log('  PASS ' + name) }
  else { fail++; console.log('  FAIL ' + name + (extra ? ' — ' + extra : '')) }
}
function group(t) { console.log('== ' + t + ' ==') }

const good = () => ({ kind: 'new', source: 'claude-code', name: 'project_geo-sft', description: '地学 SFT 进展', type: 'project', tags: ['地学'], body: '# 进展\n\n跑完 1 epoch。' })

// ── 0. 前置 ─────────────────────────────────────────────────────────
group('0. 前置：上限与类型表就位')
{
  ok(Object.keys(SUBMIT_LIMITS).length >= 6, 'SUBMIT_LIMITS 有足够多的界限')
  ok(SUBMIT_TYPES.join(',') === 'project,reference', 'type 只允许 project / reference', SUBMIT_TYPES.join(','))
}

// ── 1. 来源 ─────────────────────────────────────────────────────────
group('1. source：小写字母 / 数字 / 连字符')
{
  ok(normalizeSource('Claude-Code') === 'claude-code', '归一成小写')
  ok(normalizeSource('  cursor  ') === 'cursor', '去首尾空白')
  ok(normalizeSource('a b') === null, '带空格被拒')
  ok(normalizeSource('中文来源') === null, '非 ASCII 被拒（它要变成目录名）')
  ok(normalizeSource('x'.repeat(SUBMIT_LIMITS.sourceLength + 1)) === null, '超长被拒')
  ok(normalizeSource('') === null && normalizeSource(undefined) === null, '空 / 缺省被拒')
  const r = validateSubmission({ ...good(), source: '' })
  ok(r.ok === false && /source/.test(r.error), '缺 source 整条被拒', r.error)
}

// ── 2. kind = new ───────────────────────────────────────────────────
group('2. new：名字 / 类型 / 前缀 / 正文')
{
  const r = validateSubmission(good())
  ok(r.ok === true, '合法提交通过', r.error)
  ok(r.ok && r.submission.name === 'project_geo-sft', '名字原样留下（不带 .md）')
  ok(r.ok && r.submission.tags.join(',') === '地学', 'tags 保留')
  ok(validateSubmission({ ...good(), name: 'project_geo-sft.md' }).ok === true, '名字带 .md 也收（外来常见写法）')

  const user = validateSubmission({ ...good(), name: 'user_secret', type: 'user' })
  ok(user.ok === false, 'type=user 被拒（外来不许写关于用户本人的记忆）', user.error)
  const feedback = validateSubmission({ ...good(), name: 'feedback_x', type: 'feedback' })
  ok(feedback.ok === false, 'type=feedback 被拒', feedback.error)
  const prefix = validateSubmission({ ...good(), name: 'notes', type: 'project' })
  ok(prefix.ok === false && /project_/.test(prefix.error), '名字与 type 的前缀必须对上', prefix.error)
  const dot = validateSubmission({ ...good(), name: '.hidden', type: 'project' })
  ok(dot.ok === false, '点文件被拒')
  const reserved = validateSubmission({ ...good(), name: 'MEMORY', type: 'project' })
  ok(reserved.ok === false, '内置保留名（MEMORY / session-log）被拒')
  const reserved2 = validateSubmission({ ...good(), name: 'session-log', type: 'project' })
  ok(reserved2.ok === false, 'session-log 被拒')
  const slash = validateSubmission({ ...good(), name: 'project_../../etc/passwd', type: 'project' })
  ok(slash.ok === false, '带路径成分被拒')
  const emptyBody = validateSubmission({ ...good(), body: '   ' })
  ok(emptyBody.ok === false && /正文/.test(emptyBody.error), '空正文被拒')
  const ownFm = validateSubmission({ ...good(), body: '---\nname: x\n---\n正文' })
  ok(ownFm.ok === false && /frontmatter/.test(ownFm.error), '正文自带 frontmatter 被拒（否则会写出两份）', ownFm.error)
  const bigBody = validateSubmission({ ...good(), body: 'x'.repeat(SUBMIT_LIMITS.bodyBytes + 10) })
  ok(bigBody.ok === false && /KB/.test(bigBody.error), '正文超限被拒')
  const noDesc = validateSubmission({ ...good(), description: '  ' })
  ok(noDesc.ok === false && /description/.test(noDesc.error), '缺 description 被拒')
  const longDesc = validateSubmission({ ...good(), description: 'd'.repeat(SUBMIT_LIMITS.description + 1) })
  ok(longDesc.ok === false, 'description 超长被拒')
  const tags = validateSubmission({ ...good(), tags: ['a', 'a', 'b', '', 3, 'x'.repeat(SUBMIT_LIMITS.tagLength + 1)] })
  ok(tags.ok && tags.submission.tags.join(',') === 'a,b', 'tags 去重 / 丢非法 / 截断', tags.ok ? tags.submission.tags.join(',') : tags.error)
}

// ── 3. kind = patch ─────────────────────────────────────────────────
group('3. patch：目标 + 两段，缺一段都不行')
{
  const base = { kind: 'patch', source: 'cursor', name: 'project_geo-sft', changes: '原文第 3 行', suggested: '新写法' }
  const r = validateSubmission(base)
  ok(r.ok === true, '合法 patch 通过', r.error)
  ok(r.ok && r.submission.changes === '原文第 3 行', 'changes 原样留下')
  ok(validateSubmission({ ...base, changes: '' }).ok === false, '缺 changes 被拒')
  ok(validateSubmission({ ...base, suggested: '  ' }).ok === false, '缺 suggested 被拒')
  ok(validateSubmission({ ...base, name: 'a/b' }).ok === false, '目标名字带路径被拒')
  ok(validateSubmission({ ...base, name: 'project_x.md' }).ok === true, '目标名字带 .md 也收')
  ok(validateSubmission({ ...base, reason: 'x'.repeat(2000) }).ok === true, 'reason 长一点可以（会截断）')
}

// ── 4. 提案 ─────────────────────────────────────────────────────────
group('4. 提案：create / conflict / manual / reject')
{
  const fresh = { kind: 'new', name: 'project_new' }
  ok(proposeFor(fresh, []).action === 'create', '没有同名 → create')
  ok(proposeFor(fresh, []).targetFile === 'project_new.md', '目标文件名带 .md')
  const conflict = proposeFor(fresh, ['project_new.md'])
  ok(conflict.action === 'conflict', '同名已存在 → conflict（不覆盖）')
  ok(proposeFor(fresh, ['PROJECT_NEW.MD']).action === 'conflict', '同名判定大小写不敏感')
  const manual = proposeFor({ kind: 'patch', name: 'project_old' }, ['project_old.md'])
  ok(manual.action === 'manual', 'patch 目标存在 → manual（只给建议）')
  ok(proposeFor({ kind: 'patch', name: 'project_gone' }, ['project_old.md']).action === 'reject', 'patch 目标不存在 → reject')
}

// ── 5. 渲染 ─────────────────────────────────────────────────────────
group('5. 渲染：落盘的样子与报告')
{
  const r = validateSubmission(good())
  const text = renderSubmission(r.submission, '2026-12-01T10:00:00.000Z')
  ok(text.startsWith('---\nkind: new'), '首行是 frontmatter 的 kind')
  ok(text.includes('source: claude-code'), '带 source')
  ok(text.includes('submitted_at: 2026-12-01T10:00:00.000Z'), '带提交时间（由调用方给，纯函数不读时钟）')
  ok(text.includes('name: project_geo-sft') && text.includes('type: project'), '带 name / type')
  ok(text.includes('跑完 1 epoch'), '正文原样在')
  const p = validateSubmission({ kind: 'patch', source: 'cursor', name: 'project_x', changes: 'A', suggested: 'B', reason: 'C' })
  const pt = renderSubmission(p.submission, '2026-12-01T10:00:00.000Z')
  ok(pt.includes('## 要改的地方') && pt.includes('## 建议改成') && pt.includes('## 理由'), 'patch 渲染成三段')
  const report = renderReport({ submission: r.submission, proposal: proposeFor(r.submission, []), result: '已写入', atISO: '2026-12-01T10:00:00.000Z' })
  ok(report.includes('# 外来提交处置：project_geo-sft'), '报告标题带名字')
  ok(report.includes('来源：claude-code（声明值，不是凭证）'), '报告写明来源只是声明', '')
  ok(report.includes('```markdown'), '报告里贴了提交原文（代码块）')
}

console.log('')
console.log(`结果：${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
