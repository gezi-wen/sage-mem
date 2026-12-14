/**
 * sage-mem 记忆层 —— frontmatter 解析全家（tags / aliases / baseline / 摘要字段）。
 */

/**
 * 解析 frontmatter 的 `tags`（自定义标签，用于列表页筛选）。
 *
 * 三种写法都收 —— 手写记忆时这三种都会自然出现，只认一种就等于「标签时灵时不灵」：
 *   tags: [a, b]           （YAML flow）
 *   tags:\n  - a\n  - b    （YAML block）
 *   tags: a, b             （松散的逗号串）
 *
 * 上限 20 个、每个 40 字符：标签是给人点着筛的，超过这个量级已经不是标签，
 * 而是一句话被塞进了 tags 字段。
 */
export function parseTags(body) {
  const clean = (arr) =>
    arr
      .map((s) => String(s).trim().replace(/^["']|["']$/g, '').trim())
      .filter(Boolean)
      .slice(0, 20)
      .map((s) => s.slice(0, 40))
  const flow = body.match(/^tags:[ \t]*\[([^\]]*)\]/m)
  if (flow) return clean(flow[1].split(','))
  const block = body.match(/^tags:[ \t]*\r?\n((?:[ \t]+-[^\r\n]*\r?\n?)+)/m)
  if (block) return clean(block[1].split(/\r?\n/).map((l) => l.replace(/^[ \t]*-[ \t]*/, '')))
  const inline = body.match(/^tags:[ \t]*(.+?)[ \t\r]*$/m)
  if (inline && inline[1].trim()) return clean(inline[1].split(','))
  return []
}

/** 这份文件有没有 frontmatter 块（审计用；与 parseFrontmatter 的匹配规则同一份）。 */
export function hasFrontmatter(content) {
  return typeof content === 'string' && /^---\r?\n[\s\S]*?\r?\n---/.test(content)
}

/**
 * frontmatter 块的匹配规则（**唯一一份**）：`parseFrontmatter` 与 `frontmatterField` 共用。
 *
 * 换行必须容忍 CRLF：任何用 Windows 编辑器碰过一次的文件都会被换成 `\r\n`，而旧版写的是
 * `/^---\n/` —— 匹配失败 → description/type 全空 → 「baseline 那条带 `\r?\n` 的正则照旧命中，
 * 但这条记忆永远检索不到」，症状极具欺骗性。
 */
const FRONTMATTER_BLOCK_RE = /^---\r?\n([\s\S]*?)\r?\n---/

/**
 * 从 frontmatter 正文里读一个顶层标量（`key: value`）。
 *
 * `[ \t]` / `[ \t\r]` 而不是 `\s`：`\s` 会连 CRLF 的 `\r` 一起吃进捕获组，值尾留一个 `\r`
 * 会让下面的引号剥离（`["']$`）失配，值尾巴上挂一个残引号。
 */
function grabFromBody(body, key) {
  const hit = body.match(new RegExp(`^${key}:[ \\t]*(.+?)[ \\t\\r]*$`, 'm'))
  if (!hit) return ''
  return hit[1].replace(/^["']|["']$/g, '').trim()
}

/**
 * 读 frontmatter 里**任意一个顶层标量**（2.14.0 为归档元数据开放：孤儿归档件检测要读
 * `archived_from`）。
 *
 * 为什么不干脆给 `parseFrontmatter` 再加两个返回字段：那个返回形状被
 * `test/shared-parity-test.mjs` 与客户端 codec 对拍着，加字段等于动一条跨层契约；
 * 而审计只想要其中一个值。这里共用同一段匹配与剥离规则，**判据仍然只有一份**。
 *
 * @param {string} content 文件全文
 * @param {string} key 顶层键名（只接受 `[A-Za-z0-9_.-]`，挡掉正则注入）
 * @returns {string} 找不到 / 参数不合法一律空串
 */
export function frontmatterField(content, key) {
  if (typeof content !== 'string' || typeof key !== 'string') return ''
  if (!/^[A-Za-z0-9_.-]+$/.test(key)) return ''
  const m = content.match(FRONTMATTER_BLOCK_RE)
  return m ? grabFromBody(m[1], key) : ''
}

/**
 * 去掉开头的 frontmatter 块，只留正文（2.14.0：归档件「内容完全相同」按**正文**判）。
 *
 * 为什么必须剥：同一段内容被归档两次，两次的 `archived_at` / `name` / 归档名都不同，
 * 全文比对永远不相等 —— 那样这条判据只会是一条永远不触发的死代码。
 *
 * 与 `parseFrontmatter` 用同一条块规则：两边对「frontmatter 到哪里结束」不许有第二种说法。
 * **不 trim**：正文末尾少一个空格是内容差异，不是同一份文件。
 *
 * @param {string} content 文件全文
 * @returns {string} 正文（没有 frontmatter 时原样返回）
 */
export function stripFrontmatterBlock(content) {
  if (typeof content !== 'string') return ''
  return content.replace(FRONTMATTER_BLOCK_RE, '').replace(/^\r?\n/, '')
}

/**
 * 文件用了 CRLF 吗 —— **唯一**判据（审计的 `crlf` 一类与写后体检共用）。
 *
 * 为什么值得单列一个函数：它只有一行，但「哪几处算换行异常」是个**口径**问题
 * （`includes('\r')` 判的是「出现过 CR」，包括正文中间那个孤立的 `\r`），
 * 而这个口径要被审计（全库体检）与写后体检（刚写完的那一份）给出同一个答案。
 * 两处各写一行 `includes('\r')` 就是两份会各自漂移的口径。
 *
 * @param {string} content
 * @returns {boolean} 非字符串一律 false（判据不做输入校验）
 */
export function usesCrlf(content) {
  return typeof content === 'string' && content.includes('\r')
}

/** YAML 顶层叶行：`key: value`（不含缩进的嵌套行）。判据与 `findYamlHazards` 同一份。 */
const YAML_LEAF_RE = /^[A-Za-z0-9_.-]+:\s*(.*)$/

/**
 * frontmatter 里**未加引号**的值中的 YAML 静默陷阱（**唯一**判据）。
 *
 * 两个陷阱的共同点是「解析不报错，值悄悄缺一截」：
 *   - ` #`：空格 + 井号 → 后半句被 YAML 当注释吞掉（`description` 只剩前半句）；
 *   - `: `：冒号 + 空格 → 整值被当成嵌套映射，标量读出来是空。
 *
 * 返回的是**可疑行**（`kind` + 行文本），不是「值得怎么改」—— 改不改、怎么改由
 * 人或整理 agent 决定（审计与写后体检都只提示，绝不自动改正文）。
 *
 * 三条边界，缺一条就会变成噪音：
 *   1. 只看**顶层叶行**（`YAML_LEAF_RE`：无缩进的 `key: value`）—— 缩进的嵌套行与
 *      块标量的正文行不在判定范围内；
 *   2. 值**以引号开头**就跳过（`"…: …"` / `'… # …'` 都是合法的，报它就是误报）；
 *   3. 只看「冒号 + 空格」而不是「冒号」：`https://…`、`C:\…`、`10:30` 都不该被报。
 *
 * @param {string} content — 文件全文（没有 frontmatter 时返回空数组）
 * @returns {{kind:'hash'|'colon', line:string}[]} `line` 已 trim 并截到 100 字符
 */
export function findYamlHazards(content) {
  if (typeof content !== 'string') return []
  const m = content.match(FRONTMATTER_BLOCK_RE)
  if (!m) return []
  const out = []
  for (const line of m[1].split(/\r?\n/)) {
    const leaf = line.match(YAML_LEAF_RE)
    // `leaf[1]` 是「key: 」之后的值；值以引号开头 → 已被引号保护，一个都不报。
    if (!leaf || /^["']/.test(leaf[1])) continue
    const value = leaf[1]
    const line100 = line.trim().slice(0, 100)
    if (/ #/.test(value)) out.push({ kind: 'hash', line: line100 })
    if (/: /.test(value)) out.push({ kind: 'colon', line: line100 })
  }
  return out
}

/**
 * `type` 与文件名前缀不一致吗（**唯一**判据，审计的 3 类与写后体检共用）。
 *
 * 「前缀」= 文件名第一段下划线之前的部分（`project_foo.md` → `project`）；`type` 缺失时
 * 生效值按 `reference` 算 —— 这是 0.9.x 以来的老口径，改它等于把一批老记忆一次性判成坏格式。
 *
 * ⚠️ **索引不在这条判据里**：`MEMORY.md` 没有下划线，前缀就是整个文件名，而历史版本的
 * `write_memory` 逼模型给它写 `type: reference`。要不要豁免是「这个名字算不算一条记忆」
 * 的问题，由调用方用 `isIndexName()` 判，本函数只回答「两者一致吗」。
 *
 * @param {string} name — 记忆文件名
 * @param {string} type — 已解析出的 type（`parseFrontmatter().type`）
 * @returns {{prefix:string, effective:string}|null} null = 一致
 */
export function typePrefixIssue(name, type) {
  const prefix = String(name ?? '').split('_')[0]
  const effective = String(type ?? '').trim() || 'reference'
  return effective === prefix ? null : { prefix, effective }
}

/** 解析 frontmatter 的 name/description/type（兼容顶层与 metadata 嵌套两种 type）。 */
export function parseFrontmatter(content) {
  const m = content.match(FRONTMATTER_BLOCK_RE)
  if (!m) {
    return {
      name: '', description: '', type: '', tags: [], aliases: [], updated: '', baselinePriority: 0,
      // 无 frontmatter = 三字段缺失。R1 要求「缺失即老行为」，所以这里必须是空串而不是 undefined：
      // 下游 `f.invalidAt === ''` 与 `!f.invalidAt` 两种写法都得安全。
      validAt: '', invalidAt: '', supersededBy: '',
    }
  }
  const body = m[1]
  const grab = (key) => grabFromBody(body, key)
  let type = grab('type')
  if (!type) {
    const nested = body.match(/^metadata:\s*\r?\n(?:\s+[^\r\n]+\r?\n)*?\s+type:\s*(\S+)/m)
    if (nested) type = nested[1]
  }
  // `updated` 踩的是与 `type` 同一个坑：它通常写在 `metadata:` 嵌套块里（缩进两格），
  // 顶层 `^updated:` 抓不到 —— 于是「明明写了日期却永远显示不出来」。
  // 抓不到就回落文件 mtime（见 ageDays）：手写时间戳是权威的，文件系统时间只是退路。
  let updated = grab('updated')
  if (!updated) {
    const nestedUpdated = body.match(/^metadata:\s*\r?\n(?:\s+[^\r\n]+\r?\n)*?\s+updated:\s*(\S+)/m)
    if (nestedUpdated) updated = nestedUpdated[1]
  }
  return {
    name: grab('name'),
    description: grab('description'),
    type,
    tags: parseTags(body),
    aliases: parseAliases(body),
    updated,
    baselinePriority: parseBaselinePriority(body),
    /**
     * 有效性三字段（2.0.0）：顶层、可选、缺失一律空串。
     *
     * 刻意**不**回落 metadata 嵌套（不同于上面的 updated）：规范只认顶层
     * （`docs/2.0.0-plan.md` §4.1），「换个位置也认」等于让同一份文件的语义由写它的人
     * 用了哪种格式决定 —— 而这三个字段直接决定一条记忆会不会被注入。
     *
     * 值能不能解析**不在这里判**：坏格式也原样返回（R2：认不出就不猜），判定
     * 统一在 `validity.js` —— 解析判据只有一份（D22），这里再加一层「看起来像时间」
     * 的判断，就会变成两份会各自漂移的规则。
     */
    validAt: grab('valid_at'),
    invalidAt: grab('invalid_at'),
    supersededBy: grab('superseded_by'),
  }
}

/**
 * 解析 frontmatter 的 `aliases`（别称 / 同义词 / 我可能用的另一种叫法）。
 *
 * 为什么要有它：检索是**词面重合**的，不是语义的——问「我有什么待办」而文件里
 * 写的是「代办清单」，差一个字就完全不命中。`description` 回答「我会怎么问它」，
 * `aliases` 补上「我还可能怎么问」。写法与 tags 完全一致（flow / block / 逗号串三种都收），
 * 免得手写时「时灵时不灵」。
 */
export function parseAliases(body) {
  const clean = (arr) =>
    arr
      .map((s) => String(s).trim().replace(/^["']|["']$/g, '').trim())
      .filter(Boolean)
      .slice(0, 24)
      .map((s) => s.slice(0, 60))
  const flow = body.match(/^aliases:[ \t]*\[([^\]]*)\]/m)
  if (flow) return clean(flow[1].split(','))
  const block = body.match(/^aliases:[ \t]*\r?\n((?:[ \t]+-[^\r\n]*\r?\n?)+)/m)
  if (block) return clean(block[1].split(/\r?\n/).map((l) => l.replace(/^[ \t]*-[ \t]*/, '')))
  const inline = body.match(/^aliases:[ \t]*(.+?)[ \t\r]*$/m)
  if (inline && inline[1].trim()) return clean(inline[1].split(','))
  return []
}

/**
 * 解析 frontmatter 的 `baselinePriority`（数字，越大越先注入）。
 *
 * 旧版 baseline 是 `MAX_BASELINE = 5` + **按文件名排序**——`feedback_*` 永远排在
 * `user_*` 前面，与「哪条真的更该在每场会话开头出现」毫无关系。缺失当 0，
 * 于是没写这个字段的老条目行为不变。
 */
export function parseBaselinePriority(body) {
  const hit = body.match(/^baselinePriority:[ \t]*(.+?)[ \t\r]*$/m)
  if (!hit) return 0
  const n = Number(hit[1].replace(/^["']|["']$/g, '').trim())
  return Number.isFinite(n) ? n : 0
}

/** 解析 frontmatter 的 `baseline` 标记：会话第一回合无条件注入。 */
export function parseBaseline(content) {
  const m = content.match(/^---\r?\n([\s\S]*?)\r?\n---/)
  if (!m) return false
  const hit = m[1].match(/^baseline:\s*(.+)$/m)
  if (!hit) return false
  return /^(true|yes|1)$/i.test(hit[1].replace(/^["']|["']$/g, '').trim())
}
