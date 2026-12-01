#!/usr/bin/env node
/**
 * intake-store-test.mjs — 2.26.0 写侧的**落盘层**（唯一写 `intake/` 的地方）。
 *
 * 为什么用真实目录：这一层的风险全在磁盘上 —— 同一个 id 会不会被写两遍、拒绝之后原件还在不在、
 * 审计有没有真的追加一行。mock 不出来。
 *
 * 用法: node test/intake-store-test.mjs
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createIntakeStore } from '../lib/intake/store.js'
import { validateSubmission } from '../lib/intake/policy.js'

let pass = 0
let fail = 0
function ok(cond, name, extra) {
  if (cond) { pass++; console.log('  PASS ' + name) }
  else { fail++; console.log('  FAIL ' + name + (extra ? ' — ' + extra : '')) }
}
function group(t) { console.log('== ' + t + ' ==') }

const ROOT = mkdtempSync(join(tmpdir(), 'sage-mem-intake-'))
const STATE = join(ROOT, '.sage-mem')
const warnings = []
const ctx = { logger: { warn: (l) => warnings.push(l) } }
const store = createIntakeStore({ ctx, stateRoot: STATE })

const submission = () => validateSubmission({
  kind: 'new', source: 'claude-code', name: 'project_new', description: '一条外来记忆', type: 'project', tags: ['外来'], body: '# 正文\n\n这是外来 agent 提交的内容。',
}).submission

// ── 0. 前置 ─────────────────────────────────────────────────────────
group('0. 前置：目录约定')
{
  ok(store.intakeDir === join(STATE, 'intake'), 'intake 落在状态根下', store.intakeDir)
  ok(store.stateFile === join(STATE, 'intake', 'state.json'), '状态账路径')
  ok(store.auditFile === join(STATE, 'intake', 'audit.jsonl'), '审计路径')
}

// ── 1. 落盘 ─────────────────────────────────────────────────────────
group('1. save：进 pending/，带 frontmatter，立刻记一笔审计')
{
  const saved = await store.save(submission())
  ok(saved.ok === true, '保存成功', saved.error)
  ok(/^agents\/claude-code\/pending\//.test(`agents/${saved.agentId}/pending/${saved.id}.md`), '按来源分目录')
  ok(existsSync(saved.file), '文件真的在盘上', saved.file)
  const text = readFileSync(saved.file, 'utf8')
  ok(text.startsWith('---\nkind: new'), '落盘的是带 frontmatter 的 markdown')
  ok(text.includes('source: claude-code') && text.includes('type: project'), 'frontmatter 有 source / type')
  ok(text.includes('这是外来 agent 提交的内容'), '正文在')
  const audit = readFileSync(store.auditFile, 'utf8').trim().split('\n')
  ok(audit.length === 1, '审计追加了一行', String(audit.length))
  const line = JSON.parse(audit[0])
  ok(line.action === 'submit' && line.source === 'claude-code', '审计行写明动作与来源', audit[0])
}

// ── 2. 列表 ─────────────────────────────────────────────────────────
group('2. listPending：读回来的是盘上那份，不是另存的索引')
{
  await store.save(submission())
  const list = await store.listPending()
  ok(list.length === 2, '两条都在（实际 ' + list.length + '）')
  ok(list.every((x) => x.kind === 'new' && x.source === 'claude-code'), '字段解析正确')
  ok(list[0].id > list[1].id, '新的排前面', `${list[0].id} / ${list[1].id}`)
  const one = await store.findPending(list[0].id)
  ok(!!one && one.name === 'project_new', 'findPending 找得到')
  ok((await store.findPending('nope')) === null, '找不到时返回 null')
}

// ── 3. 拒绝 ─────────────────────────────────────────────────────────
group('3. reject：原件挪进 rejected/，不删；状态账与报告都留痕')
{
  const target = (await store.listPending())[0]
  const r = await store.reject(target.id, '与已有记忆重复')
  ok(r.ok === true, '拒绝成功', r.error)
  ok(existsSync(r.file), '原件在 rejected/ 里', r.file)
  ok(!(await store.listPending()).some((x) => x.id === target.id), 'pending 里不再有它')
  const state = JSON.parse(readFileSync(store.stateFile, 'utf8'))
  ok(state.processed[target.id] && state.processed[target.id].action === 'reject', '状态账记下 reject')
  ok(await store.isProcessed(target.id), 'isProcessed 认这条')
  // 报告由**归并器**写（它才知道提案与处置结果），store 只负责挪文件与记账 —— 这一条是职责边界，
  // 故意在这里断言「store 不写报告」，免得哪天有人把报告逻辑塞进来。
  ok((await store.listReports(5)).length === 0, 'store 自己不写报告（那是归并器的事）')
  const audit = readFileSync(store.auditFile, 'utf8')
  ok(audit.includes('"action":"reject"'), '审计里有 reject 行')
}

// ── 4. 消费（批准后的收尾）────────────────────────────────────────
group('4. consume：删 pending、留报告')
{
  const left = await store.listPending()
  ok(left.length === 1, '还剩一条待处理', String(left.length))
  const r = await store.consume(left[0].id)
  ok(r.ok === true, 'consume 成功', r.error)
  ok((await store.listPending()).length === 0, 'pending 清空')
  // 同上：报告不归 store 管。批准路径里原文进报告是**归并器**的职责（见 intake-merge-test）。
}

// ── 5. 坏账与并发 ───────────────────────────────────────────────────
group('5. 坏状态账当空账；id 不撞')
{
  writeFileSync(store.stateFile, '{ 不是 json', 'utf8')
  ok((await store.isProcessed('whatever')) === false, '坏账不炸，按「没处理过」算')
  const a = await store.save(submission())
  const b = await store.save(submission())
  ok(a.ok && b.ok && a.id !== b.id, '同一毫秒连提两条，id 不同', `${a.id} / ${b.id}`)
  ok(warnings.length === 0, '整个过程没有告警', warnings.slice(0, 2).join(' | '))
}

console.log('')
console.log(`结果：${pass} passed, ${fail} failed`)
try { rmSync(ROOT, { recursive: true, force: true }) } catch { /* Windows 句柄 */ }
process.exit(fail ? 1 : 0)
