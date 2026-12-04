/**
 * intake 层 —— 外来提交的**纯判据**（零 `node:` 内建 import）。
 *
 * 这一层回答三个问题，一句 IO 都不做：
 *   1. **这份提交合不合法**（不合法就在 MCP 入口拒掉，连 `pending/` 都不让进）；
 *   2. **它该走哪条处置**（新建 / 撞名 / 需人工并入 / 打回）；
 *   3. **落盘时长什么样**（把结构化参数渲染成一份人可读的 markdown）。
 *
 * 为什么必须纯：校验规则是**安全边界**（外来 agent 不许写关于用户本人的记忆、不许覆盖同名文件），
 * 而它的故障形态是「安静地放进来一条本不该收的」。这种判据要能对着字符串写断言。
 *
 * 边界与取舍见 `docs/2.26.0-plan.md`；决定见 `docs/decisions.md` D59。
 */
import { INDEX_FILE_KEY, SESSION_LOG_KEY, isPlainMdName } from '../shared/md-name.js'

/** 提交的体积与形状上限（**唯一定义**）。 */
export const SUBMIT_LIMITS = Object.freeze({
  /** 正文 + frontmatter 合计上限。 */
  totalBytes: 64 * 1024,
  /** 单条正文上限。 */
  bodyBytes: 32 * 1024,
  description: 200,
  nameLength: 80,
  sourceLength: 40,
  tags: 8,
  tagLength: 40,
  /** `patch` 两段各自的上限。 */
  patchSection: 16 * 1024,
})

/** 外来提交只许建这两类 —— `user_*` / `feedback_*` 是关于用户本人的，外来 agent 不许写。 */
export const SUBMIT_TYPES = Object.freeze(['project', 'reference'])

/** `kind` 只有两种。 */
export const SUBMIT_KINDS = Object.freeze(['new', 'patch'])

/**
 * 内置保留名（索引 / 流水）。**用户自己声明的**保留名不在这里判 —— 那要读 reserved.json，
 * 属于 IO 层，由 merge.js 在真正落盘前再兜一道。这里只保证「外来提交永远占不到这两个名字」。
 */
const RESERVED_BUILTIN = new Set([INDEX_FILE_KEY, SESSION_LOG_KEY])

/** 每种 type 对应的文件名前缀 —— 名字与类型对不上会让注入链与白名单都失配。 */
const TYPE_PREFIX = Object.freeze({ project: 'project_', reference: 'reference_' })

const SOURCE_RE = /^[a-z0-9][a-z0-9-]*$/
const SLUG_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/

const byteLength = (text) => Buffer.byteLength(String(text ?? ''), 'utf8')

/**
 * 规范化来源标识：小写、只留字母数字与 `-`。
 *
 * ⚠️ 它是**声明**，不是凭证 —— MCP 端点无鉴权，谁都能说自己叫 `claude-code`。
 * 契约里写明了这一点（6.17），不要把它当安全边界用。
 */
export function normalizeSource(raw) {
  if (typeof raw !== 'string') return null
  const s = raw.trim().toLowerCase()
  if (s === '' || s.length > SUBMIT_LIMITS.sourceLength) return null
  if (!SOURCE_RE.test(s)) return null
  return s
}

/** 名字（slug，不带 `.md`）能不能当一条记忆的文件名。 */
function normalizeEntryName(raw) {
  if (typeof raw !== 'string') return null
  const s = raw.trim()
  if (s === '') return null
  // 允许调用方顺手带上 `.md`：外来 agent 常见的写法，收下来比拒了更友好。
  const slug = s.toLowerCase().endsWith('.md') ? s.slice(0, -3) : s
  if (slug.length > SUBMIT_LIMITS.nameLength) return null
  if (!SLUG_RE.test(slug)) return null
  if (slug.startsWith('.')) return null
  if (!isPlainMdName(`${slug}.md`)) return null
  if (RESERVED_BUILTIN.has(`${slug}.md`.toLowerCase())) return null
  return slug
}

/** 标签：短、无控制字符、去重、截到上限。 */
function normalizeTags(raw) {
  const out = []
  const seen = new Set()
  for (const item of Array.isArray(raw) ? raw : []) {
    // 只要字符串：数字 / 对象当标签是笔误，收下来会在 frontmatter 里变成奇怪的东西。
    if (typeof item !== 'string') continue
    const s = item.trim().replace(/^["']|["']$/g, '').trim()
    if (s === '' || s.length > SUBMIT_LIMITS.tagLength) continue
    if (/[\u0000-\u001f]/.test(s)) continue
    const key = s.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(s)
    if (out.length >= SUBMIT_LIMITS.tags) break
  }
  return out
}

/** 正文不许自带 frontmatter —— 我们会自己生成一份，两份叠在一起就是坏文件。 */
function bodyProblem(text) {
  const s = String(text ?? '')
  if (s.trim() === '') return '正文是空的'
  if (/^---\r?\n/.test(s.trimStart())) return '正文不能自带 frontmatter（第一行是 ---）；frontmatter 由 sage-mem 生成'
  return ''
}

/**
 * 校验一份提交。**入口唯一的判据** —— MCP 的 `memory_submit`、面板的「手动导入」、测试都走它。
 *
 * @param {object} input — 工具入参（结构化，不是 markdown）
 * @returns {{ok:true, submission:object} | {ok:false, error:string}}
 */
export function validateSubmission(input) {
  const raw = input && typeof input === 'object' && !Array.isArray(input) ? input : {}
  const source = normalizeSource(raw.source)
  if (!source) return { ok: false, error: `source 必填，且只能是小写字母 / 数字 / 连字符（≤ ${SUBMIT_LIMITS.sourceLength} 字符）` }
  const kind = String(raw.kind ?? '').trim().toLowerCase()
  if (!SUBMIT_KINDS.includes(kind)) return { ok: false, error: `kind 只能是 ${SUBMIT_KINDS.join(' 或 ')}` }

  if (kind === 'new') {
    const name = normalizeEntryName(raw.name)
    if (!name) return { ok: false, error: 'name 必须是合法的单段文件名（不含路径分隔符、不是保留名、不是点文件）' }
    const type = String(raw.type ?? '').trim().toLowerCase()
    if (!SUBMIT_TYPES.includes(type)) {
      return { ok: false, error: `type 只能是 ${SUBMIT_TYPES.join(' 或 ')} —— 外来提交不许写 user_* / feedback_*（那是关于用户本人的）` }
    }
    const wantPrefix = TYPE_PREFIX[type]
    if (!name.toLowerCase().startsWith(wantPrefix)) {
      return { ok: false, error: `type=${type} 的名字必须以 ${wantPrefix} 开头（否则注入链与白名单都认不出它）` }
    }
    const description = String(raw.description ?? '').trim()
    if (description === '') return { ok: false, error: 'description 必填（一句话说明这条记忆是什么）' }
    if (description.length > SUBMIT_LIMITS.description) return { ok: false, error: `description 超过 ${SUBMIT_LIMITS.description} 字符` }
    const body = String(raw.body ?? '')
    const problem = bodyProblem(body)
    if (problem) return { ok: false, error: problem }
    if (byteLength(body) > SUBMIT_LIMITS.bodyBytes) return { ok: false, error: `正文超过 ${Math.round(SUBMIT_LIMITS.bodyBytes / 1024)} KB` }
    const submission = { kind, source, name, type, description, tags: normalizeTags(raw.tags), body }
    if (byteLength(renderSubmission(submission, '1970-01-01T00:00:00+00:00')) > SUBMIT_LIMITS.totalBytes) {
      return { ok: false, error: `提交合计超过 ${Math.round(SUBMIT_LIMITS.totalBytes / 1024)} KB` }
    }
    return { ok: true, submission }
  }

  // kind === 'patch'
  const name = normalizeEntryName(raw.name)
  if (!name) return { ok: false, error: 'patch 的 name 必须是主库里某条记忆的文件名（或它的 slug）' }
  const changes = String(raw.changes ?? '')
  const suggested = String(raw.suggested ?? '')
  const problem = bodyProblem(changes) || bodyProblem(suggested)
  if (problem) return { ok: false, error: problem.includes('空') ? 'patch 的 changes 与 suggested 都不能为空' : problem }
  if (byteLength(changes) > SUBMIT_LIMITS.patchSection || byteLength(suggested) > SUBMIT_LIMITS.patchSection) {
    return { ok: false, error: `patch 的 changes / suggested 各不得超过 ${Math.round(SUBMIT_LIMITS.patchSection / 1024)} KB` }
  }
  const submission = {
    kind, source, name,
    changes: changes.trim(),
    suggested: suggested.trim(),
    reason: String(raw.reason ?? '').trim().slice(0, 1000),
  }
  if (byteLength(renderSubmission(submission, '1970-01-01T00:00:00+00:00')) > SUBMIT_LIMITS.totalBytes) {
    return { ok: false, error: `提交合计超过 ${Math.round(SUBMIT_LIMITS.totalBytes / 1024)} KB` }
  }
  return { ok: true, submission }
}

/**
 * 渲染成落盘的 markdown（人可读、可 diff、可手工检查）。
 *
 * @param {object} submission — `validateSubmission` 的产物
 * @param {string} atISO — 提交时间（**由调用方给**：纯函数不读时钟）
 */
export function renderSubmission(submission, atISO) {
  const s = submission ?? {}
  const lines = ['---', `kind: ${s.kind}`, `source: ${s.source}`, `submitted_at: ${atISO}`, `name: ${s.name}`]
  if (s.kind === 'new') {
    lines.push(`description: ${JSON.stringify(String(s.description ?? ''))}`)
    lines.push(`type: ${s.type}`)
    if (Array.isArray(s.tags) && s.tags.length) lines.push(`tags: [${s.tags.join(', ')}]`)
    lines.push('---', '', String(s.body ?? '').replace(/\s+$/, ''), '')
    return lines.join('\n')
  }
  lines.push('---', '', '## 要改的地方', '', String(s.changes ?? '').trim(), '', '## 建议改成', '', String(s.suggested ?? '').trim())
  if (s.reason) lines.push('', '## 理由', '', String(s.reason).trim())
  lines.push('')
  return lines.join('\n')
}

/**
 * 归并器：这条提交该怎么处置。**只出提案，不动任何文件。**
 *
 * @param {object} submission
 * @param {Iterable<string>} existingNames — 主库现有文件名（大小写不敏感比对）
 * @returns {{action:'create'|'conflict'|'manual'|'reject', targetFile:string, reason:string}}
 */
export function proposeFor(submission, existingNames) {
  const set = new Set()
  for (const n of existingNames ?? []) set.add(String(n).toLowerCase())
  const name = String(submission?.name ?? '')
  const targetFile = name.toLowerCase().endsWith('.md') ? name : `${name}.md`
  // ⚠️ **名字合法性必须在这里再判一次**（2026-12-05 修）。
  //
  // `validateSubmission` 判过一次（`:131`），但那是**提交流程**。归并器的 approve 路径
  // 是**从磁盘读 pending 文件**再走到这里（`merge.js:127`），中间不经过 validateSubmission ——
  // 也就是说 pending 目录是它唯一信任的东西。实测（修前）：
  //
  //     name = '../MEMORY.md'  →  targetFile = '../MEMORY.md'  →  action = 'create'
  //
  // 于是 `join(memoryDir, '../MEMORY.md')` 落在记忆目录**外面**，先在父目录建临时文件、
  // 再 link 成目标（`writeFileExclusive` 的写法），最后把这一条补进索引。
  // 覆盖不了已有文件（`link` 撞名是 EEXIST），但「在目录外凭空创建一份文件」这件事
  // 本身就不该发生 —— 而且它绕过的正是本文件 `:38` 那句「外来提交永远占不到这两个名字」的承诺。
  //
  // 判据用 `isPlainMdName`（与全库同一份，定义在 `shared/md-name.js`）：它挡路径分隔符、
  // `..`、点文件、NTFS 非法字符与保留设备名。**不要**在这里自己拼正则 —— 那是第 N 份手抄。
  if (!isPlainMdName(targetFile)) {
    return { action: 'reject', targetFile: '', reason: '名字不是合法的单段 .md 文件名（含路径成分 / 点文件 / 非法字符）—— 外来提交不接受' }
  }
  // 内置保留名：库里同一份判据是 `memory/naming.js` 的 `isReserved`，但它经 `nameKey`
  // 依赖 `node:path`，而本文件是**纯策略层**（零 node 内建，`structure-test` 第 5 组盯着）。
  // 走到这里 `targetFile` 已经是单段名了，直接小写比对与 `nameKey` 等价。
  if (RESERVED_BUILTIN.has(targetFile.toLowerCase())) {
    return { action: 'reject', targetFile, reason: '目标是内置保留名（索引 / 流水），不接受外来写入' }
  }
  const exists = set.has(targetFile.toLowerCase())
  if (submission?.kind === 'new') {
    return exists
      ? { action: 'conflict', targetFile, reason: '主库里已经有同名条目 —— 只能拒绝，或让提交方改用 patch / 换个名字重提' }
      : { action: 'create', targetFile, reason: '新条目；批准后会排他创建（不覆盖任何已有文件）并补齐索引' }
  }
  return exists
    ? { action: 'manual', targetFile, reason: '目标是已有记忆；建议需人工并入，插件不会自动写它' }
    : { action: 'reject', targetFile, reason: '目标条目不存在 —— 这条修改提案无的放矢' }
}

/**
 * 人读的报告（一条提交一份，落 `intake/reports/`）。
 */
export function renderReport({ submission, proposal, result, atISO } = {}) {
  const s = submission ?? {}
  const p = proposal ?? {}
  const lines = [
    `# 外来提交处置：${s.name ?? '(无名字)'}`,
    '',
    `- 时间：${atISO ?? ''}`,
    `- 来源：${s.source ?? ''}（声明值，不是凭证）`,
    `- 类型：${s.kind ?? ''}`,
    `- 提案：${p.action ?? ''} —— ${p.reason ?? ''}`,
    `- 结果：${result ?? ''}`,
    '',
    '## 提交原文',
    '',
    '```markdown',
    String(s.kind === 'patch'
      ? `## 要改的地方\n${s.changes ?? ''}\n\n## 建议改成\n${s.suggested ?? ''}${s.reason ? `\n\n## 理由\n${s.reason}` : ''}`
      : String(s.body ?? '')),
    '```',
    '',
  ]
  return lines.join('\n')
}
