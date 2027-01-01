/**
 * sage-mem 记忆层 —— 归档留痕（archived_at / archived_reason / archived_rev）的读写。
 *
 * 从 scan.js 拆出：归档留痕写在文件自己的 frontmatter 里（文件可能被手工搬来搬去，
 * 随文件走的元数据才不会与文件脱节）。YAML 标量转义（yamlScalar）、frontmatter 块匹配、
 * 原文换行风格保留（CRLF 不悄悄变 LF）、剥离 / upsert 与归档代次读回都在本模块。
 * scan.js 保留原公开导出（re-export），archive.js / trim-archive.js 等旧调用方零改动。
 */

/**
 * 把一个值写成 YAML 标量。
 *
 * 三层处理，少一层就是一个「不报错、值悄悄变形」的陷阱：
 *   1. **换行折成一个空格**（有意的规范化，不是截断）：裸写出去的话，后半行会变成
 *      **另一个 YAML 键**（`理由\narchived_reason: 假的` 会写出两个 `archived_reason`），
 *      或者让 `---` 提前闭合 frontmatter；而 YAML 的多行引号标量读回来又会把换行折成
 *      空格 —— 两种含糊都不如显式折叠。带过换行的值额外加引号，让读者看得出这行被
 *      规范化过。
 *   2. `: `（冒号+空格 → 被当成嵌套映射）与 ` #`（空格+井号 → 后半句被当注释吞掉）
 *      必须给整值加单引号。
 *   3. 空值写 `''`（裸写会变 YAML null）。
 * 单引号按 YAML 规矩翻倍转义。`reason` 来自用户输入，指望人「别写冒号、别写换行」不现实。
 */
export function yamlScalar(value) {
  const raw = String(value ?? '')
  const hadNewline = /[\r\n]/.test(raw)
  const s = raw.replace(/[\r\n]+/g, ' ').trim()
  if (s === '') return "''"
  if (hadNewline || /:(?:\s|$)| #/.test(s) || /^[-?#&*!|>%@`{}[\],'"]/.test(s)) {
    return `'${s.replace(/'/g, "''")}'`
  }
  return s
}

/** frontmatter 块（含两侧 `---`）的匹配；没有 frontmatter 返回 null。 */
const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---/

/** 文件用的是哪种换行：回写沿用原风格，别把用户文件的 CRLF 悄悄换成 LF。 */
const eolOf = (content) => (content.includes('\r\n') ? '\r\n' : '\n')

/** 剥掉 YAML 标量两侧的引号（单引号的 `''` 还原成一个 `'`）。 */
function unquoteYaml(raw) {
  const s = String(raw ?? '').trim()
  if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) return s.slice(1, -1).replace(/''/g, "'")
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) return s.slice(1, -1).replace(/\\"/g, '"')
  return s
}

/**
 * 读 frontmatter 里的归档留痕。没有 frontmatter / 没有这些字段都回空串。
 *
 * `archivedRev` 是 2026-10-31 外部审查 Q07 补的**归档代次**：一次性随机标记，
 * 每次归档新生成。`archived_at` 只是展示时间（`YYYY-MM-DD HH:mm`，同一分钟内不可区分），
 * 既不是内容身份也不可复用 —— 删除确认必须带代次 + 内容 revision，见
 * `memory/archive.js` 的 `archivedRevisionOf`。老数据没有这一行时回空串。
 */
export function readArchivedMeta(content) {
  const m = String(content ?? '').match(FRONTMATTER_RE)
  if (!m) return { archivedAt: '', archivedReason: '', archivedRev: '' }
  const grab = (key) => {
    const hit = m[1].match(new RegExp(`^${key}:[ \\t]*(.*?)[ \\t\\r]*$`, 'm'))
    return hit ? unquoteYaml(hit[1]) : ''
  }
  return { archivedAt: grab('archived_at'), archivedReason: grab('archived_reason'), archivedRev: grab('archived_rev') }
}

/** 去掉归档留痕（恢复时用）。没有 frontmatter 就原样返回。 */
export function stripArchiveMeta(content) {
  const src = String(content ?? '')
  const m = src.match(FRONTMATTER_RE)
  if (!m) return src
  const eol = eolOf(src)
  const body = m[1]
    .split(/\r?\n/)
    .filter((line) => !/^[ \t]*archived_(at|reason|rev)[ \t]*:/.test(line))
  const block = ['---', ...body, '---'].join(eol)
  return block + src.slice(m.index + m[0].length)
}

/**
 * 写入归档留痕：`archived_at` + `archived_reason`（+ 可选 `archived_rev`）插在
 * frontmatter 末尾。
 *
 * 已经是归档态的文件再归档没有意义（上层会先拒绝），所以这里只做 upsert：
 * 先剥掉旧的行再插，免得同一份文件里出现两个 `archived_at`。
 * 没有 frontmatter 的文件补一个最小块 —— 归档信息必须有地方放。
 *
 * @param {string} content — 正文
 * @param {string} reason — 归档缘由
 * @param {string} at — 展示时间 `YYYY-MM-DD HH:mm`
 * @param {string} [rev] — 归档代次（一次性；省略时不写这一行，老调用与老数据保持原样）
 */
export function addArchiveMeta(content, reason, at, rev = '') {
  const src = String(content ?? '')
  const eol = eolOf(src)
  const lines = [`archived_at: ${yamlScalar(at)}`, `archived_reason: ${yamlScalar(reason)}`]
  const gen = String(rev ?? '')
  if (gen) lines.push(`archived_rev: ${yamlScalar(gen)}`)
  const stripped = stripArchiveMeta(src)
  const m = stripped.match(FRONTMATTER_RE)
  if (!m) return ['---', ...lines, '---', '', stripped].join(eol)
  const block = m[0].split(/\r?\n/)
  block.splice(block.length - 1, 0, ...lines)
  return stripped.slice(0, m.index) + block.join(eol) + stripped.slice(m.index + m[0].length)
}
