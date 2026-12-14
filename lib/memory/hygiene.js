/**
 * 写后体检的**纯判据**（零 IO）：一条记忆写得对不对、两份记忆像不像、提示该说什么。
 *
 * ## 为什么单独一个模块
 *
 * 「写完记忆之后系统提一句」这件事最容易做坏的两种方式都不是崩溃：
 *   1. **变成噪音** —— 每写一次就报一堆「建议」，第三次之后模型与人都学会无视它；
 *   2. **造第二套判据** —— 体检说「type 与前缀不一致」，审计说不出声，同一份文件两处
 *      给相反答案（`frontmatter.js:38`、`audit.js:90` 都记过这类事故）。
 *
 * 所以这里**只放判定**：判据一律 import 现成的那一份（frontmatter / size-policy /
 * naming），本模块不新增任何阈值、正则或文件名常量；落盘、读盘、索引全在
 * `hygiene-io.js` 与 `hygiene-state.js`，接线在 `assembly/hygiene-mount.js`。
 * 这样「喂一个字符串就能测」的部分占绝大多数。
 *
 * ## 依赖方向（`test/structure-test.mjs` 盯着）
 *
 * `memory/**` 不许认识 autodream / recall / assembly / 组合根。本模块只认
 * `./frontmatter.js`、`./naming.js`、`./size-policy.js` 与 `../shared/*`。
 *
 * ## 不做什么（都是刻意的）
 *
 * 不拒写、不改 frontmatter、不自动合并、不自动归档、不改 aliases、不把候选当事实。
 * 提示里出现的一切都是「你自己看着办」，不是「我已经替你办了」。
 */

import { hasFrontmatter, parseFrontmatter, findYamlHazards, typePrefixIssue, usesCrlf } from './frontmatter.js'
import { classifySize } from './size-policy.js'

/**
 * 体检问题的**码表**（唯一一份）。
 *
 * 码值会落进 `hygiene.json` 与上下文文本，所以 `issues.test` 逐条钉住字面量 ——
 * 改名等于让老 `hygiene.json` 里的记录全部变成认不出的噪音。
 */
export const HYGIENE_ISSUE = Object.freeze({
  NO_FRONTMATTER: 'no-frontmatter',
  NO_TYPE: 'no-type',
  TYPE_PREFIX: 'type-prefix',
  EMPTY_DESCRIPTION: 'empty-description',
  YAML_HASH: 'yaml-hash',
  YAML_COLON: 'yaml-colon',
  SIZE_WARN: 'size-warn',
  SIZE_FORCE: 'size-force',
  CRLF: 'crlf',
  MISSING_INDEX: 'missing-index',
  NEAR_DUPLICATE: 'near-duplicate',
})

/** 独立上下文的标识（`system-prompt/assemble` 里那一段的名字）。 */
export const HYGIENE_CONTEXT_NAME = 'sage-mem:hygiene'

/**
 * 上下文的排序位。排在召回（1000）之后：体检是「顺带的一句提醒」，
 * 不该插到记忆正文前面去挤掉读者注意力。
 */
export const HYGIENE_CONTEXT_ORDER = 1001

/**
 * 提示正文的上限（字节）。**故意很小**：这是三五行提醒，不是报告。
 *
 * 面板与 `hygiene.json` 承担「完整清单」，这里只负责「让模型知道有这回事」。
 * 一份挤满上下文的体检清单本身就是它要治的那种病。
 */
export const HYGIENE_MAX_BYTES = 720

/** 一次最多点名几份文件（再多就改成「另有 N 份」）。 */
const MAX_LISTED_FILES = 4

/** 每份文件最多列几个问题（再多就收敛成一类）。 */
const MAX_ISSUES_PER_FILE = 3

/**
 * 「description 相同」算重复的最短长度。
 *
 * 为什么要有下限：`description: 待办`、`description: 部署` 这种两三个字的摘要会**合法地**
 * 撞在一起，报出来就是纯噪音。10 个字以上的完全相同，才当得起「这两份大概是同一件事」。
 */
export const MIN_DUP_DESCRIPTION_CHARS = 10

/** 共享别名的**最弱**证据门槛：单字符别名（`a`、`x`）撞上太容易，不据此报重复。 */
const MIN_SHARED_ALIAS_CHARS = 2

/**
 * 文本归一（近似重复比较的**唯一**口径）。
 *
 * 去掉大小写、空白（含全角空格）与常见标点：中文里「甲项目的部署流程」与
 * 「甲项目的部署流程。」是同一条摘要，不该因为一个句号就判不出重复。
 *
 * ⚠️ 只做**字面**归一，不做分词、不算相似度：模糊分数未经真实库评测，
 * 本版明确不启用（计划 §5.3 第 5 条）。
 *
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeText(value) {
  if (typeof value !== 'string') return ''
  return value
    .toLowerCase()
    .replace(/[\s\u3000]+/g, '')
    .replace(/[。．.,，、；;：:!！?？"'“”‘’()（）[\]【】《》〈〉<>·—–\-_/\\|*`~^]+/g, '')
}

/**
 * 一条记忆的体检。**纯函数**：喂文件名 + 全文 + 字节数，返回问题清单。
 *
 * `bytes` 由调用方给（IO 层读盘时顺手拿），因为本模块不读盘；不给就按 UTF-8 现算 ——
 * 与 `size-policy.js` 同一把尺子（中文一个字 3 字节）。
 *
 * 判定顺序是**从根到叶**的：没有 frontmatter 就不再报「缺 type / description 空」，
 * 那是同一个洞的三条回声；体积只报最重的一档。**同一个洞只响一声**。
 *
 * @param {{name:string, content:string, bytes?:number}} input
 * @returns {{file:string, bytes:number, issues:object[]}}
 */
export function lintMemory(input = {}) {
  const name = typeof input?.name === 'string' ? input.name : ''
  const content = typeof input?.content === 'string' ? input.content : ''
  const bytes = Number.isFinite(input?.bytes) && input.bytes >= 0 ? input.bytes : Buffer.byteLength(content, 'utf8')
  const issues = []
  // 读不到内容不是「写得不好」：这是 IO 层的问题，交给它自己记日志。
  if (content === '') return { file: name, bytes, issues }

  const fm = parseFrontmatter(content)
  // 「有没有 frontmatter 块」走 `frontmatter.js` 的 `hasFrontmatter`（与解析同一条块规则），
  // 不在这里另写一份正则 —— 两份块规则迟早对同一份坏文件给出相反答案。
  if (!hasFrontmatter(content)) {
    issues.push({ code: HYGIENE_ISSUE.NO_FRONTMATTER })
  } else {
    if (fm.type === '') issues.push({ code: HYGIENE_ISSUE.NO_TYPE })
    else {
      const tp = typePrefixIssue(name, fm.type)
      // 缺 type 时不叠这条：两句话说的是同一个洞，模型只需要听一句。
      if (tp) issues.push({ code: HYGIENE_ISSUE.TYPE_PREFIX, prefix: tp.prefix, effective: tp.effective })
    }
    if (fm.description === '') issues.push({ code: HYGIENE_ISSUE.EMPTY_DESCRIPTION })
  }

  for (const hz of findYamlHazards(content)) {
    // 同一行两个陷阱都中时只报一次（先井号后冒号），免得同一行点名两回。
    // ⚠️ 纪律（N10）：这里的 `line` 是用户 frontmatter 的原始行片段（可能含敏感内容）。
    // 它只用于本模块内部去重；**绝不能**渲染进上下文或抄进 hygiene.json。
    // 渲染侧只读 code / other / prefix / effective；台账侧 recordHygiene 只取 {file, code, action}。
    const code = hz.kind === 'hash' ? HYGIENE_ISSUE.YAML_HASH : HYGIENE_ISSUE.YAML_COLON
    if (!issues.some((i) => i.code === code && i.line === hz.line)) issues.push({ code, line: hz.line })
  }

  const size = classifySize({ bytes, kind: 'entry' })
  if (size.level === 'force') issues.push({ code: HYGIENE_ISSUE.SIZE_FORCE, limit: size.limit, bytes: size.bytes })
  else if (size.level === 'warn') issues.push({ code: HYGIENE_ISSUE.SIZE_WARN, limit: size.limit, bytes: size.bytes })

  if (usesCrlf(content)) issues.push({ code: HYGIENE_ISSUE.CRLF })

  return { file: name, bytes, issues }
}

/**
 * 问题清单的去重键：`规范文件名 \0 code`。
 *
 * 规范文件名 = 目录里**实际存在**的条目名（IO 层用 readdir 精确匹配解析：
 * NTFS 上不同 casing 映射到同一个实际名，大小写敏感卷上 `Project_A.md` 与
 * `project_a.md` 各是各的实际名）。本函数只做拼接，**不再做大小写归一** ——
 * 那会把大小写敏感卷上的两个不同文件并成一个键（N6）。
 *
 * @param {string} file
 * @param {string} code
 * @returns {string}
 */
export function issueKey(file, code) {
  return `${String(file ?? '')}\u0000${String(code ?? '')}`
}

/**
 * 一批问题的**签名**：用来判断「这一步的体检结论跟上一步是不是同一批」。
 *
 * 签名只由「哪些文件的哪些问题」决定，与顺序无关（排序后拼接）—— 否则
 * `Map` 的插入顺序一变就会重发一遍同样的卡，那是低噪设计最容易漏的一种噪音。
 * 没有问题 → 空串（= 一个字都不发）。
 *
 * @param {{file:string, issues:{code:string}[]}[]} entries
 * @returns {string}
 */
export function signatureOf(entries) {
  const keys = []
  for (const e of Array.isArray(entries) ? entries : []) {
    for (const i of Array.isArray(e?.issues) ? e.issues : []) keys.push(issueKey(e.file, i.code))
  }
  if (keys.length === 0) return ''
  return [...new Set(keys)].sort().join('\n')
}

/**
 * 高确定性的近似重复候选：**只认三种字面证据**。
 *
 *   - `same-name`：规范化 `name` 相同；
 *   - `same-description`：规范化 `description` 相同（且够长，见 `MIN_DUP_DESCRIPTION_CHARS`）；
 *   - `shared-alias`：明确共享一个别名（且不是单字符）。
 *
 * 三项都是「同一句话写了两遍」级别的证据。相似度分数**不在这里**：未经真实库评测的
 * 阈值一定会在长尾上误报，而误报的代价是「模型开始怀疑每份记忆都是重复的」。
 *
 * @param {{file?:string, name?:string, description?:string, aliases?:string[]}} subject
 * @param {{file?:string, name?:string, description?:string, aliases?:string[]}[]} others
 * @returns {{file:string, reason:'same-name'|'same-description'|'shared-alias'}[]}
 */
export function findHighConfidenceDuplicates(subject, others) {
  const me = subjectOf(subject)
  if (!me.file) return []
  const out = []
  for (const raw of Array.isArray(others) ? others : []) {
    const other = subjectOf(raw)
    // 排除自身：按规范文件名逐字比较（不再用 nameKey 折叠大小写 —— 大小写敏感卷上
    // Project_A.md 与 project_a.md 是两份不同文件，折叠会把后者误当成自己而漏报，N6）。
    if (!other.file || other.file === me.file) continue
    const reason = duplicateReason(me, other)
    if (reason) out.push({ file: other.file, reason })
  }
  return out
}

/** 归一一个比较对象（三个字段都归一，缺的回空）。 */
function subjectOf(raw) {
  const s = raw && typeof raw === 'object' ? raw : {}
  const aliases = (Array.isArray(s.aliases) ? s.aliases : [])
    .map((a) => normalizeText(a))
    .filter((a) => a.length >= MIN_SHARED_ALIAS_CHARS)
  return {
    file: typeof s.file === 'string' ? s.file : '',
    name: normalizeText(s.name),
    description: normalizeText(s.description),
    aliases,
  }
}

/** 两份归一后的条目之间有没有「同一句话写了两遍」级别的证据。 */
function duplicateReason(a, b) {
  if (a.name !== '' && a.name === b.name) return 'same-name'
  if (a.description.length >= MIN_DUP_DESCRIPTION_CHARS && a.description === b.description) return 'same-description'
  if (a.aliases.length && b.aliases.length) {
    const set = new Set(b.aliases)
    if (a.aliases.some((al) => set.has(al))) return 'shared-alias'
  }
  return ''
}

/**
 * 每个 code 的一句话解释（**唯一**一份文案）。
 *
 * 分开写而不是内联进渲染：`hygiene.json` 只存 code，文案要在渲染时补回来 ——
 * 两处各写一套就会变成「落盘里是 crlf、面板上说的是换行符」这种对不上的状态。
 *
 * @param {string} code
 * @param {object} [issue]
 * @returns {string}
 */
export function labelOf(code, issue = {}) {
  switch (code) {
    case HYGIENE_ISSUE.NO_FRONTMATTER: return '没有 frontmatter 块（检索读不到 description）'
    case HYGIENE_ISSUE.NO_TYPE: return 'type 缺失'
    case HYGIENE_ISSUE.TYPE_PREFIX:
      return `type=${issue.effective ?? '?'} 与文件名前缀 ${issue.prefix ?? '?'} 不一致`
    case HYGIENE_ISSUE.EMPTY_DESCRIPTION: return 'description 为空（检索面就少了一半）'
    case HYGIENE_ISSUE.YAML_HASH: return '未加引号的值里有「 #」（YAML 会吞掉后半句）'
    case HYGIENE_ISSUE.YAML_COLON: return '未加引号的值里有「: 」（YAML 会当成嵌套映射）'
    case HYGIENE_ISSUE.SIZE_WARN: return '超过体积提醒线（可裁段归档或压缩）'
    case HYGIENE_ISSUE.SIZE_FORCE: return '超过体积强制线（autodream 必须处置）'
    case HYGIENE_ISSUE.CRLF: return '用了 CRLF 换行（只提示，不会自动改）'
    case HYGIENE_ISSUE.MISSING_INDEX: return '索引里还没有它（已补一行）'
    case HYGIENE_ISSUE.NEAR_DUPLICATE:
      return issue.other ? `与 ${issue.other} 高度相似，考虑并入而不是各写一份` : '与已有记忆高度相似，考虑并入'
    default: return String(code ?? '问题')
  }
}

/**
 * 体检提示的正文（**纯函数**，喂数据出文本）。
 *
 * 三条纪律：
 *   1. 没有问题 → 空串（`recall/text.js` 同一条纪律：没有东西就一个字都不说）；
 *   2. 有上限（`HYGIENE_MAX_BYTES` / `MAX_LISTED_FILES`）—— 超出就「另有 N 份」，
 *      不把清单写成报告；
 *   3. **只搬问题，不搬正文**：点名文件名 + 一句解释，绝不把记忆内容贴进上下文；
 *      issue 上的 `line` 是 frontmatter 行片段，这里**只认 code / other / prefix / effective**，
 *      不渲染 `line`（N10）。
 *
 * @param {{file:string, issues:{code:string, other?:string, effective?:string, prefix?:string}[]}[]} entries
 * @returns {string} 空串 = 这一步什么都不发
 */
export function renderHygieneText(entries) {
  const rows = (Array.isArray(entries) ? entries : [])
    .filter((e) => e && typeof e.file === 'string' && e.file !== '' && Array.isArray(e.issues) && e.issues.length > 0)
  if (rows.length === 0) return ''

  const lines = ['sage-mem 写后体检：刚写入的记忆有需要注意的地方（只提示，不会自动改正文）']
  let listed = 0
  for (const row of rows) {
    if (listed >= MAX_LISTED_FILES) break
    // 同一个 code 只留一条（`yaml-hash` 可能一次命中多行，逐行摊开就成刷屏）。
    const seen = new Set()
    const labels = []
    for (const issue of row.issues) {
      const code = issue?.code
      if (seen.has(code)) continue
      seen.add(code)
      labels.push(labelOf(code, issue))
      if (labels.length >= MAX_ISSUES_PER_FILE) break
    }
    lines.push(`- ${row.file}：${labels.join('；')}`)
    listed += 1
  }
  const rest = rows.length - listed
  if (rest > 0) lines.push(`- 另有 ${rest} 份有类似问题（见 <状态根>/hygiene.json）`)
  lines.push('处置：补 frontmatter / 给未加引号的值加引号 / 按 sage-mem 技能治理体积；近似重复只提示，合不合并由你定。')

  let text = lines.join('\n')
  if (Buffer.byteLength(text, 'utf8') > HYGIENE_MAX_BYTES) {
    // 兜底：超上限就只留首行 + 一句提示（宁可少说，也不挤占正文预算）。
    text = `${lines[0]}\n- ${rows.length} 份文件有体检问题（清单见 <状态根>/hygiene.json）`
  }
  return text
}
