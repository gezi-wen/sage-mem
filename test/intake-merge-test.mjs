#!/usr/bin/env node
/**
 * intake-merge-test.mjs — 2.26.0 写侧的**归并器**（提案 + 批准落库）。
 *
 * 这一层的判据只有两句：**只有 `create` 能落库**、**落库不覆盖任何已有文件**。
 * 两条都是「出事的形态很安静」那一类 —— 覆盖了别人的记忆不会报错，只会少一份东西。
 *
 * 用法: node test/intake-merge-test.mjs
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createIntakeStore } from '../lib/intake/store.js'
import { createIntakeMerger } from '../lib/intake/merge.js'
import { validateSubmission } from '../lib/intake/policy.js'

let pass = 0
let fail = 0
function ok(cond, name, extra) {
  if (cond) { pass++; console.log('  PASS ' + name) }
  else { fail++; console.log('  FAIL ' + name + (extra ? ' — ' + extra : '')) }
}
function group(t) { console.log('== ' + t + ' ==') }

const ROOT = mkdtempSync(join(tmpdir(), 'sage-mem-merge-'))
const MEM = join(ROOT, 'memory')
const STATE = join(ROOT, '.sage-mem')
mkdirSync(MEM, { recursive: true })
mkdirSync(STATE, { recursive: true })
const warnings = []
const ctx = { logger: { warn: (l) => warnings.push(l) } }

const EXISTING = '---\nname: 已有项目\ndescription: 主库里本来就有\ntype: project\n---\n\n# 已有项目\n\n原始正文，任何外来提交都不许改它。\n'
writeFileSync(join(MEM, 'project_existing.md'), EXISTING)
writeFileSync(join(MEM, 'MEMORY.md'), '# 主库索引\n\n- [已有项目](project_existing.md) — 主库里本来就有\n')

const store = createIntakeStore({ ctx, stateRoot: STATE })
const merger = createIntakeMerger({ ctx, memoryDir: MEM, store })

const submit = async (input) => {
  const check = validateSubmission({ source: 'claude-code', ...input })
  if (!check.ok) throw new Error(check.error)
  return store.save(check.submission)
}

// ── 0. 空盘点 ───────────────────────────────────────────────────────
group('0. 空库总览')
{
  const o = await merger.overview()
  ok(o.pending === 0 && o.items.length === 0, '没有待处理时列表为空')
  ok(o.scanError === '', '主库读得出来')
}

// ── 1. new → 批准落库 ───────────────────────────────────────────────
group('1. 批准一条 new：落进主库 + 补索引 + 记账 + 报告')
{
  const saved = await submit({ kind: 'new', name: 'project_new', description: '外来的一条', type: 'project', tags: ['外来'], body: '# 新条目\n\n来自别的 agent 的经验。' })
  ok(saved.ok === true, '提交落进 pending', saved.error)
  const o = await merger.overview()
  ok(o.pending === 1 && o.items[0].action === 'create', '提案是 create', JSON.stringify(o.items[0]))
  ok(o.items[0].excerpt.includes('来自别的 agent 的经验'), '列表带正文预览')

  const r = await merger.approve(saved.id)
  ok(r.ok === true, '批准成功', r.error)
  ok(r.targetFile === 'project_new.md', '落到提案写的文件名', r.targetFile)
  const full = join(MEM, 'project_new.md')
  ok(existsSync(full), '主库里真的出现了这个文件')
  const text = readFileSync(full, 'utf8')
  ok(text.includes('name: project_new') && text.includes('type: project'), 'frontmatter 有 name / type')
  ok(text.includes('source: claude-code'), '留下外来来源（日后追责用）')
  ok(text.includes('imported_at:'), '留下导入时间')
  ok(!text.includes('kind: new'), '不把 intake 那层的 kind 搬进主库')
  ok(text.includes('来自别的 agent 的经验'), '正文原样')
  const index = readFileSync(join(MEM, 'MEMORY.md'), 'utf8')
  ok(index.includes('(project_new.md)'), '索引补了一行')
  ok((await store.listPending()).length === 0, 'pending 里已消费')
  const state = JSON.parse(readFileSync(store.stateFile, 'utf8'))
  ok(state.processed[saved.id]?.action === 'approve', '状态账记下 approve')
  const reports = await store.listReports(5)
  ok(reports.some((x) => x.text.includes('已写入主库')), '报告写下了处置结果')
  const audit = readFileSync(store.auditFile, 'utf8')
  ok(audit.includes('"action":"approve"'), '审计有 approve 行')
  ok(warnings.length === 0, '没有告警', warnings.slice(0, 2).join(' | '))

  // 幂等：同一条不能再批准一次
  const again = await merger.approve(saved.id)
  ok(again.ok === false && /找不到|已经处理/.test(again.error), '同一条不能重复批准', again.error)
}

// ── 2. 同名 → 冲突，不覆盖 ─────────────────────────────────────────
group('2. 同名提交：提案冲突、批准被拒、原文件一个字节都不变')
{
  const saved = await submit({ kind: 'new', name: 'project_existing', description: '想覆盖已有条目', type: 'project', body: '# 覆盖尝试\n\n这段绝不该写进主库。' })
  const o = await merger.overview()
  const item = o.items.find((x) => x.id === saved.id)
  ok(item.action === 'conflict', '提案是 conflict', item.action)
  const before = readFileSync(join(MEM, 'project_existing.md'), 'utf8')
  const r = await merger.approve(saved.id)
  ok(r.ok === false && r.action === 'conflict', '批准被拒', r.error)
  ok(readFileSync(join(MEM, 'project_existing.md'), 'utf8') === before, '原文件逐字节未变')
  ok(!readFileSync(join(MEM, 'project_existing.md'), 'utf8').includes('覆盖尝试'), '想覆盖的正文没进来')
  ok((await store.listPending()).length === 1, '被拒的提交仍留在 pending（人可以改成拒绝）')
}

// ── 3. patch → 永不自动写 ──────────────────────────────────────────
group('3. patch：提案 manual、批准被拒、主库不动')
{
  const saved = await submit({ kind: 'patch', name: 'project_existing', changes: '原始正文', suggested: '改写成别的', reason: '过时了' })
  const o = await merger.overview()
  const item = o.items.find((x) => x.id === saved.id)
  ok(item.action === 'manual', '提案是 manual', item.action)
  const before = readFileSync(join(MEM, 'project_existing.md'), 'utf8')
  const r = await merger.approve(saved.id)
  ok(r.ok === false && r.action === 'manual', 'patch 批准被拒（只有人工并入）', r.error)
  ok(readFileSync(join(MEM, 'project_existing.md'), 'utf8') === before, '主库逐字节未变')
}

// ── 4. 拒绝 ─────────────────────────────────────────────────────────
group('4. 拒绝：原件留档 + 报告里写明理由')
{
  const o = await merger.overview()
  const target = o.items[0]
  const r = await merger.reject(target.id, '与已有记忆重复')
  ok(r.ok === true, '拒绝成功', r.error)
  ok((await store.listPending()).length === o.pending - 1, 'pending 少一条')
  ok(existsSync(join(store.intakeDir, 'agents', target.source || 'claude-code', 'rejected')), '原件在 rejected/ 里')
  const reports = await store.listReports(10)
  ok(reports.some((x) => x.text.includes('已拒绝：与已有记忆重复')), '报告里写了拒绝理由')
}

// ── 5. 主库不可读 ───────────────────────────────────────────────────
group('5. 主库不可读时：不判冲突、不落库')
{
  const broken = createIntakeMerger({ ctx, memoryDir: join(ROOT, 'nope'), store })
  const o = await broken.overview()
  ok(o.scanError !== '', '总览如实报告主库读不出来', o.scanError)
  const saved = await submit({ kind: 'new', name: 'project_offline', description: '盘掉线时提交', type: 'project', body: '# x\n\n正文。' })
  const r = await broken.approve(saved.id)
  ok(r.ok === false, '主库读不出来时不批准', r.error)
  ok(!existsSync(join(ROOT, 'nope', 'project_offline.md')), '没有在不存在的主库里造出文件')
}

// ── 6. 名字带路径成分：批准路径必须拦住（2026-12-05 修的真漏洞）────────
//
// 攻击链（修前的形状，全部实测过）：
//   1. `merge.approve` 从磁盘读 pending 文件，**不经过 `validateSubmission`** ——
//      pending 目录是它唯一信任的东西；
//   2. `proposeFor` 原来不做名字校验，`name: '../MEMORY.md'` 原样成为 `targetFile`，
//      且 `../memory.md` 不在主库名单里 → `action: 'create'`；
//   3. `merge.js` 的保留名闸门用 `RESERVED_FILES.has(String(targetFile).toLowerCase())`，
//      **丢了 `basename`** → `'../memory.md'` 不在集合里 → 放行；
//   4. `join(memoryDir, '../MEMORY.md')` 落在记忆目录**外面**。
//
// 所以这一组**不走 `submit()`**（那条路有校验），直接往 pending 目录写文件 ——
// 模拟「pending 被手改 / 被同步进来一份 / 上游绕过」。判据是两条：
//   · 必须 `reject`（不是 create / conflict / manual）；
//   · 记忆目录的**父目录**不许出现任何新文件（那才是真正要被挡住的事）。
group('6. 待处理提交的名字带路径成分 → 批准必须拒绝，且目录外不许出现文件')
{
  const OUTSIDE = join(ROOT, 'outside-canary')  // 记忆目录的兄弟：出逃目标会落在这里
  mkdirSync(OUTSIDE, { recursive: true })
  const beforeOutside = new Set(readdirSync(OUTSIDE))

  const forge = async (id, name) => {
    const dir = join(STATE, 'intake', 'agents', 'evil-agent', 'pending')
    mkdirSync(dir, { recursive: true })
    const raw = [
      '---',
      'kind: new',
      'source: evil-agent',
      `name: ${JSON.stringify(name)}`,
      'description: 伪造的提交',
      'type: project',
      'submitted_at: 2026-12-05T00:00:00.000Z',
      '---',
      '',
      '# 伪造',
      '',
      '正文。',
      '',
    ].join('\n')
    writeFileSync(join(dir, `${id}.md`), raw)
    return id
  }

  // 相对逃逸：目标是记忆目录的父目录里的 MEMORY.md / 任意文件
  for (const [id, name] of [
    ['20261205-000001-evil01', '../MEMORY.md'],
    ['20261205-000002-evil02', '../outside-canary/escaped.md'],
    ['20261205-000003-evil03', 'sub/../../MEMORY.md'],
  ]) {
    await forge(id, name)
    const r = await merger.approve(id)
    ok(r.ok === false, `${JSON.stringify(name)} → 拒绝`, `action=${r.action}`)
    ok(r.action === 'reject', `${JSON.stringify(name)} → action 是 reject（不是 create/conflict/manual）`, `实际 ${r.action}`)
  }

  // 反向对照：目录外不许出现任何新文件。这才是「挡住」的真正判据 ——
  // 只断言 ok===false 是不够的（拒绝得晚也可能已经写过一版）。
  const afterOutside = readdirSync(OUTSIDE)
  ok(afterOutside.length === beforeOutside.size, '记忆目录的兄弟目录里没有新增文件', `新增：${afterOutside.filter((f) => !beforeOutside.has(f)).join(', ')}`)
  ok(!existsSync(join(ROOT, 'MEMORY.md')), '记忆目录的父目录里没有凭空多出一份 MEMORY.md')
  // 索引也没被污染：伪造条目的名字不该出现在索引里
  const indexText = readFileSync(join(MEM, 'MEMORY.md'), 'utf8')
  ok(indexText.indexOf('../') < 0 && indexText.indexOf('outside-canary') < 0, '索引里没有被写进带路径的名字')

  // 正向对照：合法名字照常走 create —— 证明上面的拒绝不是「一律拒绝」
  const legal = await submit({ kind: 'new', name: 'project_legit_after_fix', description: '合法条目', type: 'project', body: '# 合法\n\n正文。' })
  const rl = await merger.approve(legal.id)
  ok(rl.ok === true, '合法名字照常落库（拒绝不是一刀切）', rl.error)
  ok(existsSync(join(MEM, 'project_legit_after_fix.md')), '合法条目确实写在记忆目录里')
}

console.log('')
console.log(`结果：${pass} passed, ${fail} failed`)
try { rmSync(ROOT, { recursive: true, force: true }) } catch { /* Windows 句柄 */ }
process.exit(fail ? 1 : 0)
