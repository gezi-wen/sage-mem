/**
 * sage-mem autodream — 记忆目录审计（七查）。
 *
 * 审计清单内置在 host 侧，让 autodream 每次跑完都能自证
 * 没把记忆改坏（七项，外加「读不动」「归档残留」「索引大小写冲突」各单列一类）：
 *   1. 索引悬空 —— 索引指向不存在的文件
 *   2. 漏索引   —— 存在但没进索引的记忆文件
 *   3. type 与前缀不一致（分类看 type，前缀骗不了它）
 *   4. CRLF     —— 「某个 Windows 编辑器碰过」的可疑信号
 *   5. 双链断链 —— [[目标]] 找不到对应文件或 frontmatter name
 *   6. 未加引号值里的「空格+#」—— 会被 YAML 当注释吞掉，解析不报错但描述残缺
 *   7. 索引大小写冲突 —— 同一目录同时存在 MEMORY.md / memory.md 等多个变体
 *      （只在大小写敏感的卷上可能出现）：读哪一个都不算错，**歧义本身**要报。
 *      索引的识别一律走 `memory/index-file.js`，不在本模块写死文件名。
 *
 * **归档区（`archive/`）不是审计对象**，只贡献「名字池」：正文里指向已归档记忆的
 * `[[链接]]` 单列成 `archivedLinks`（提示），**不计入 problems** —— 归档是「静默失效
 * 且可回退」，不是删除。不这么分，归档越多假红灯越多。
 *
 * **纯只读**：不修任何东西。修哪条、怎么修，由 autodream agent 或人决定。
 *
 * 这一份解析是 sage-mem 宿主侧 parseFrontmatter 的同源精简版，故意不共用：
 * 那边带着一长串历史坑的注释与行为（baseline、type 回落），审计只读不写，
 * 重复二十行换零回归风险是划算的。
 */

import { readdir, readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { hasFrontmatter, frontmatterField, parseFrontmatter, stripFrontmatterBlock, findYamlHazards, typePrefixIssue, usesCrlf } from '../memory/frontmatter.js'
import { isIndexName, resolveIndexNames } from '../memory/index-file.js'
import { isNonEntry, isReserved, nameKey } from '../memory/naming.js'
import { classifySize, indexFindings, sizeText } from '../memory/size-policy.js'
import { parseValidityTime } from '../memory/validity.js'
import { SESSION_LOG_KEY, isPlainMdName } from '../shared/md-name.js'
import { ARCHIVE_DIR_NAME, inspectMemoryEntry } from '../memory/scan.js'
import { warnLog } from '../memory/util.js'

/**
 * 归档 / 恢复中途崩溃留下的**私有名残留**：`a.md.archiving-<hex>` / `a.md.restoring-<hex>`。
 *
 * 为什么单列一类（2026-10-12 复审复核点出）：`memory/archive.js` 把源 `rename` 到这个
 * 私有名之后、复核完成之前若进程死掉，这份内容就留在了记忆目录里。它**不是** `.md`，
 * 所以扫描 / 注入 / 星图 / 快照 / 列表都不认它（这本来是对的，免得半成品被当成一条记忆）——
 * 但连体检也不认，就等于「可能装着用户唯一一份内容的东西」在界面上完全隐形，
 * 而它躺在用户会同步、会备份的记忆根目录里。审计负责把它报出来（纯只读，只报不删）。
 *
 * 2026-10-31 外部审查 Q06：恢复也改用同一套「接管到私有名」的事务原语，所以残留后缀
 * 多了一个 `.restoring-` —— 两种都必须报，只加新不留旧（归档残留照样报）。
 */
const STRAY_RE = /\.(?:archiving|restoring|deleting)-[0-9a-f]+$/i

/**
 * 审计**整个跳过**的文件（不读、不当被审对象）。
 *
 * session-log.md 是追加型流水，逐会话的账本而不是一条记忆；它没有
 * `user_/feedback_/project_/reference_` 前缀，扫进来只会白白读一大坨再报假问题。
 *
 * ⚠️ 别和 `lib/memory/config.js` 的 `NON_ENTRY_FILES` 混为一谈 —— **同名不同义**：
 * 那个管「列不列进设置页 / 星图 / 检索」，这个管「审计读不读」。它们的差集就是
 * **索引 `MEMORY.md`**：它**要**被读（要当链接来源、要查行尾与链接），只是
 * **不是一条记忆** —— 见下面 `isIndexName` 那几处。
 */
const AUDIT_SKIP_FILES = new Set([SESSION_LOG_KEY])

/** 归档区目录名（与 autodream-tools.js 的 ARCHIVE_DIR、宿主侧 memory/scan.js 同名）。 */
const ARCHIVE_DIR = 'archive'

/**
 * 有效性标注的「提示」文案（2.0.0）。三种原因：值认不出 / 时间在未来 / 指针疑似落空。
 *
 * 为什么要提示却不计入 problems：这三个字段是**可选**的（R1：缺失即老行为），写坏了
 * 的真实后果也只是「按未标注处理」——记忆本身没坏、行为与 1.9.2 一致。而 `problems`
 * 是面板与模型看到的唯一健康数字，把「可选字段写得不够漂亮」算进去，它立刻变成
 * 恒大于 0 的噪音（issue #8 的教训，`CHANGELOG.md` 里记过）。
 *
 * 文案里写清「后果 + 现在怎么处理」：只说「格式不对」，模型会去猜该怎么改，
 * 而这几个字段的填法是用户语义（哪个时间点算失效），审计不该替它决定。
 */
const VALIDITY_HINT_TEXT = Object.freeze({
  bad_format: '值不是带时区偏移的 ISO 8601 → 按未标注处理（行为同老版本，不失效）',
  future: '时间在未来 → 暂不失效（到点后才生效）',
  missing: '指向的文件名在本目录与归档区都找不到（可能已改名 / 归档）',
})

/**
 * 审计用的 frontmatter 视图：**不再自己写一份正则**，改成正典解析的薄包装。
 *
 * 原先这里是一份独立的 `grab` 实现，漏了 `updated` / `tags` —— 两份解析器对同一份
 * 损坏文件的"type 是空还是不是空"可能给出不同答案，而审计报告与注入排序都依赖它。
 * 保留本函数只为**导出面**不变（审计与工具都在用）；行为差异由 shared-parity 对拍守着。
 */
export function parseFrontmatterLite(content) {
  const fm = parseFrontmatter(content)
  return {
    name: fm.name,
    description: fm.description,
    type: String(fm.type).trim(),
    hasFrontmatter: hasFrontmatter(content),
    // 有效性三字段（2.0.0）直接透传：判据仍只有 `parseFrontmatter` 一份，这里只是
    // 审计顺手拿到的视图 —— 若在这里再写一份解析，坏格式的判定就会与注入侧漂移（D22）。
    validAt: fm.validAt,
    invalidAt: fm.invalidAt,
    supersededBy: fm.supersededBy,
  }
}

/**
 * 索引里一条相对链接的形态：`](file.md)` / `](file.md#L12)`。**唯一一份**。
 *
 * ⚠️ 必须带 `i`（2026-12-05 修）：`\.md` 区分大小写时，索引里写 `[x](Project_A.MD)`
 * 会**完全不算一条链接** —— 它不进 `indexEntries`、不进悬空判定，那个文件随后以
 * 「漏索引」的形式出现在体检里（真链接被报成没链接）。
 *
 * 这条与仓库自己的判据不一致：`shared/md-name.js` 的 `MD_NAME_RE` 带 `/i`，注释写着
 * 「扩展名大小写不敏感：文件系统（NTFS / APFS）就是如此，`a.MD` 必须与 `a.md` 同宽」。
 * 索引链接是**同一个东西的另一种写法**，没有理由用另一把尺子。
 *
 * 大小写不敏感只影响扩展名那一段：`[^)]+` 是「除右括号外的任意字符」，`i` 不会让它多匹配。
 */
const INDEX_LINK_RE = /\]\(([^)]+\.md)(?:#[^)]*)?\)/gi

/**
 * 抽出 MEMORY.md 里的相对链接目标**与所在行号**（2.14.0：索引瘦身提案要指到具体行）。
 *
 * 悬空判定用 `indexTargets`（去重目标），提案要行号 —— 两者共用这一份扫描，
 * 免得「报表说悬空 3 条、提案里却定不出是哪一行」。
 *
 * @param {string} indexText
 * @returns {{target: string, line: number}[]} 按出现顺序，未去重
 */
export function indexLinks(indexText) {
  const out = []
  if (typeof indexText !== 'string' || indexText === '') return out
  const lines = indexText.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    for (const m of lines[i].matchAll(INDEX_LINK_RE)) {
      const raw = m[1].trim()
      // 跳过外链与子目录路径：索引只指根目录下的记忆文件。
      if (/^[a-z]+:\/\//i.test(raw) || raw.includes('/') || raw.includes('\\')) continue
      out.push({ target: raw, line: i + 1 })
    }
  }
  return out
}

/**
 * 抽 MEMORY.md 里的相对链接目标（`](file.md)` / `](file.md#L12)`）。
 * @param {string} indexText
 * @returns {string[]} 去重后的文件名列表
 */
export function indexTargets(indexText) {
  return [...new Set(indexLinks(indexText).map((l) => l.target))]
}

/**
 * 扫一个目录下的记忆文件（不含子目录 —— 归档区就该扫不到），
 * 外加归档区的**名字池**（只有名字，不做检查）。
 *
 * 索引的识别与读取**不在这里写死文件名**：走 `memory/index-file.js` 的
 * `resolveIndexNames`（大小写不敏感、多个变体时给出冲突列表），与「恢复归档时补索引」
 * 等入口同一套规则。外部审查 Q17 的根因就是这里原先硬编码 `MEMORY.md`。
 *
 * @param {string} dir
 * @returns {Promise<{files: string[], all: string[], skipped: number, indexText: string,
 *   indexFile: string|null, indexVariants: string[], archiveKeys: Set<string>,
 *   archiveKeyToFile: Map<string, string>,
 *   archiveEntries: {file: string, from: string, bytes: number, hash: string}[],
 *   archiveCount: number}>}
 */
async function readDirSnapshot(dir) {
  let entries
  entries = await readdir(dir, { withFileTypes: true })
  const all = entries
    .filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.md'))
    .map((e) => e.name)
  /**
   * 索引的**实际磁盘名**：大小写不敏感地定位（与 `index-file.js` 同一套规则）。
   * 同时拿到全部大小写变体 —— 多个变体只在大小写敏感的卷上可能同时存在，
   * 那时目录本身有歧义，报出来而不是静默挑一个。
   */
  const index = resolveIndexNames(entries.filter((e) => e.isFile()).map((e) => e.name))
  const files = []
  for (const f of all) {
    // 按 nameKey 比：AUDIT_SKIP_FILES 收的是**规范名**（小写），而 f 来自 readdir。
    // 判据是「名字相等」而不是「这个文件算不算记忆」—— 所以**不许**换成 isNonEntry：
    // 那张表只有 session-log.md，故意比 NON_ENTRY_FILES 窄（见上面的注释）。
    if (AUDIT_SKIP_FILES.has(nameKey(f))) continue
    /**
     * 与「列表 / 注入 / 模型工具」同一条闸门。
     *
     * 审计原先自己扫目录、不过闸门，于是同一个目录会给出互相矛盾的两个数：
     * 列表说 1 条（链接 / 超大的被跳过），体检说 3 条 —— 用户根本不知道该信哪个。
     * 被跳过的条目在这里同样不计入 fileCount，原因落到日志。
     */
    const gate = await inspectMemoryEntry(join(dir, f))
    if (!gate.ok) {
      warnLog(null, `audit: skip ${f}: ${gate.error}`)
      continue
    }
    files.push(f)
  }
  let indexText = ''
  if (index.name !== null) {
    try {
      indexText = await readFile(join(dir, index.name), 'utf8')
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err
    }
  }
  // 归档区：文件名、去掉 .md 的名字、以及 frontmatter 里的 `name`。
  // 内容读不动只少一个名字，绝不让整场审计失败 —— 归档区本来就不是被审对象。
  const archiveKeys = new Set()
  /** 名字键（小写）→ 归档文件名：孤儿检测要按「谁被引用」反查回具体那份。 */
  const archiveKeyToFile = new Map()
  /**
   * 归档件元数据（2.14.0 孤儿检测）。
   *
   * 每份 `.md` 全文在这一轮**本来就要读一遍**（为了拿 frontmatter 里的 `name`），
   * 所以顺手带上 bytes / sha1 / `archived_from` 不产生第二次 IO —— 这是为什么孤儿
   * 检测挂在这里、而不是另起一次归档区遍历。
   */
  const archiveEntries = []
  let archiveCount = 0
  const addArchiveKey = (key, file) => {
    const k = String(key ?? '').trim()
    if (!k) return
    archiveKeys.add(k)
    if (!archiveKeyToFile.has(k.toLowerCase())) archiveKeyToFile.set(k.toLowerCase(), file)
  }
  try {
    const archived = await readdir(join(dir, ARCHIVE_DIR), { withFileTypes: true })
    for (const e of archived) {
      if (!e.isFile() || !e.name.toLowerCase().endsWith('.md')) continue
      archiveCount++
      addArchiveKey(e.name, e.name)
      addArchiveKey(e.name.replace(/\.md$/i, ''), e.name)
      try {
        const text = await readFile(join(dir, ARCHIVE_DIR, e.name), 'utf8')
        const meta = parseFrontmatterLite(text)
        if (meta.name) addArchiveKey(meta.name.trim(), e.name)
        /**
         * ⚠️ 指纹取**正文**，不取全文：同一段内容归档两次时 `archived_at` / `name` /
         * 归档名都不一样，全文比对永远不相等 —— 那条判据会变成永不触发的死代码。
         */
        const body = stripFrontmatterBlock(text)
        archiveEntries.push({
          file: e.name,
          from: frontmatterField(text, 'archived_from'),
          bytes: Buffer.byteLength(body, 'utf8'),
          hash: createHash('sha1').update(body, 'utf8').digest('hex'),
        })
      } catch {
        /* 读不动：名字池与孤儿检测都少一条而已 */
      }
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err
  }
  return {
    files,
    all,
    skipped: all.length - files.length,
    indexText,
    // 实际读取的索引名（null = 没有索引），以及全部大小写变体（>1 = 冲突）。
    indexFile: index.name,
    indexVariants: index.variants,
    archiveKeys,
    archiveKeyToFile,
    archiveEntries,
    archiveCount,
  }
}

/**
 * 把**代码**从正文里拿掉，只留散文 —— 用来避免把代码里的 `[[…]]` 当成链接。
 *
 * 两类都要剥：**围栏代码块**（跨行，```` ``` ```` 起止）与**行内代码**
 * （`` `x` ``、`` `` x `` `` —— 后者的内容里可以再出现反引号，所以闭合必须找
 * **等长**的那一串，不能用「遇到下一枚反引号就算完」）。
 *
 * ⚠️ **按行剥行内代码**：行内代码本来就极少跨行，按行做能把「反引号不配对」时的
 * 损失限制在一行内，不至于把后面真正的链接整段吞掉。2026-10-09 实测踩过一次：
 * 只认单反引号时，`` `` `[[双链]]` `` `` 这种写法会被漏掉、照样报假断链。
 * @param {string} raw — 文件全文
 */
function stripCode(raw) {
  const out = []
  let fence = null
  for (const line of raw.split(/\r?\n/)) {
    const m = line.match(/^\s*(`{3,})/)
    if (fence !== null) {
      if (m && m[1].length >= fence.length) fence = null // 围栏闭合
      continue // 围栏内的行整行丢弃（含起止那两行）
    }
    if (m) { fence = m[1]; continue }
    out.push(line.replace(/(`+)[^\n]*?\1/g, ''))
  }
  return out.join('\n')
}

/**
 * 七查主入口。
 *
 * @param {string} dir — 记忆根目录
 * @param {{nowMs?: number}} [opts] — `nowMs` 只用于「未来 `invalid_at`」那条提示：
 *   审计本身要读盘（不纯），但同一条规律仍然成立 —— 判定依赖的时钟必须能由调用方钉住，
 *   否则夹具没法写出「未来」这种确定性场景（R3）。不传才用当下。
 * @returns {Promise<object>} 结构化审计结果（problems 是所有计分项之和）
 */
export async function auditMemoryDir(dir, opts = {}) {
  const { files, all, skipped, indexText, indexFile, indexVariants, archiveKeys, archiveKeyToFile, archiveEntries, archiveCount } =
    await readDirSnapshot(dir)
  const nowMs = Number.isFinite(opts?.nowMs) ? opts.nowMs : Date.now()
  // 索引本身不是一条记忆：大小写归一后排除（`memory.md` / `MEMORY.MD` 一样排除）。
  const entries = files.filter((f) => !isIndexName(f))
  /**
   * 索引的大小写变体同时存在 = 目录本身有歧义（只在大小写敏感卷上可能）。
   *
   * 定位规则会优先读规范名，但**另一份文件仍在磁盘上**：用户改了它不会生效。
   * 这必须单独报出来让人删掉多余的，而不是静默挑一个（Q17）。
   */
  const indexConflicts = indexVariants.length > 1 ? indexVariants.map((file) => ({ file })) : []

  const targets = indexTargets(indexText)
  const targetSet = new Set(targets.map((t) => nameKey(t)))
  // 悬空判定用 `all`（含 session-log.md）：索引万一真引用了它，那是索引的问题，
  // 不该因为「审计不检查 session-log」而被顺手放过。
  const allSet = new Set(all.map((f) => nameKey(f)))

  const dangling = targets.filter((t) => !allSet.has(nameKey(t)))
  const unlisted = entries.filter((f) => !targetSet.has(nameKey(f)))

  const typeMismatch = []
  const crlf = []
  const hashHazards = []
  const brokenLinks = []
  const archivedLinks = []
  const noFrontmatter = []
  const linkKeys = new Set()
  /**
   * 有效性标注的提示（2.0.0）：`{file, field, reason}`，**不进 problems**。
   * 三种原因见 VALIDITY_HINT_TEXT —— 共同点是「可选字段写得不对」，不是记忆坏了。
   */
  const validityHints = []

  const contents = new Map()
  /**
   * 读不动的文件（权限、被占用、编码坏）。
   *
   * **绝不抛**：`run()` 把「运行前审计」当作开工前置，裸抛一个 EPERM 会让
   * 「有个文件读不了」升级成「自动整理整个停摆」，而且报出来的是宿主内部的原文。
   * 它们单列一类，**不参与**后面每一项检查 —— 免得被戴上「没 frontmatter」「CRLF」的帽子
   */
  const unreadable = []
  for (const f of files) {
    try {
      contents.set(f, await readFile(join(dir, f), 'utf8'))
    } catch {
      unreadable.push(f)
    }
  }
  const readable = files.filter((f) => contents.has(f))
  for (const f of readable) {
    const meta = parseFrontmatterLite(contents.get(f))
    if (meta.name) linkKeys.add(meta.name.trim())
  }
  for (const f of readable) linkKeys.add(f)
  for (const f of readable) linkKeys.add(f.replace(/\.md$/, ''))
  /**
   * ⚠️ 链接目标池还必须含**非条目文件**（`session-log.md` / `MEMORY.md`）。
   *
   * 它们不在 `readable` 里（不参与检索），但 `[[session-log]]` 指向的是**真实存在的文件** ——
   * 只因它不参与检索就报成断链，是假阳性。这与上面 `dangling` 用 `allSet` 而非 `files`
   * 判定悬空是同一个理由，别只在一处想到。（2026-10-09 实测：健康记忆库被报 1 条假断链）
   */
  for (const f of all) {
    linkKeys.add(f)
    linkKeys.add(f.replace(/\.md$/i, ''))
  }
  /**
   * `superseded_by` 的「目标存在」名字池：顶层全部 `.md` + 归档区名字。
   *
   * 池子取宽不取严（两边都不区分大小写）：这条判据只产出**提示**，而 R6 明确
   * 「目标可能被归档 / 改名、检索不依赖它」—— 把一条指对归档文件的指针报成落空，
   * 会催用户去改一个本来正确的值。反过来漏报的代价只是少一句提醒。
   */
  const supersededPool = new Set()
  for (const n of all) supersededPool.add(nameKey(n))
  for (const n of archiveKeys) supersededPool.add(n.toLowerCase())

  for (const f of readable) {
    const raw = contents.get(f)
    if (usesCrlf(raw)) crlf.push(f)
    const fmMatch = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/)
    if (!fmMatch) {
      /**
       * 索引（`MEMORY.md`，**大小写不敏感**：memory.md / MEMORY.MD 等同）是
       * **纯清单、不是一条记忆**（见 `lib/memory/config.js` 的 `NON_ENTRY_FILES` 说明），
       * 不要求 frontmatter。报它等于给每一个健康的记忆库挂一盏常驻红灯。
       */
      if (!isIndexName(f)) noFrontmatter.push(f)
    } else {
      const meta = parseFrontmatterLite(raw)
      /**
       * 「type 与前缀」的判据**抽到 `memory/frontmatter.js` 的 `typePrefixIssue()`**（P0-B）：
       * 写后体检要问同一个问题，两份实现迟早对同一份文件给出相反答案。本模块只决定
       * 「要不要问」（索引不问），问法只有那一处。
       *
       * ⚠️ **索引同样豁免**，与上面 `!isIndexName(f)` 是同一个理由：索引名没有下划线，
       * `f.split('_')[0]` 得到的就是整个文件名；而历史版本的 `write_memory` 硬要求内容以
       * frontmatter 开头，模型只好给索引补一个 `type: reference` —— 于是**每一个健康的
       * 记忆库都常驻一条**「type=reference 前缀=MEMORY.md」，把 `problems` 这个唯一健康
       * 数字变成恒大于 0 的噪音（外部报告 2026-10-25 抓到）。索引不是一条记忆，它没有
       * 「前缀」可言，这条检查对它不成立。
       */
      const typeIssue = isIndexName(f) ? null : typePrefixIssue(f, meta.type)
      if (typeIssue) {
        typeMismatch.push({ file: f, type: meta.type || '(缺失)', prefix: typeIssue.prefix, effective: typeIssue.effective })
      }
      /**
       * YAML 静默陷阱：判据抽到 `frontmatter.js` 的 `findYamlHazards()`（P0-B）。
       *
       * ⚠️ **这里只要 `hash` 那一类**：`colon`（`: `）是写后体检新启用的判据，
       * 本版**不**并入审计 —— 审计的 `problems` 是面板与模型看到的唯一健康数字，
       * 给它加一类问题等于让所有老记忆库的红灯数字一起跳变。要加是另一个刻意的决定，
       * 得先拿真实库估过误报率（计划 §5.3 第 5 条同一口径）。
       */
      for (const hz of findYamlHazards(raw)) {
        if (hz.kind !== 'hash') continue
        hashHazards.push({ file: f, line: hz.line })
      }
      /**
       * 有效性三字段的提示（2.0.0 R2 / R3 / R6）—— 三项都只提示、不进 problems：
       *   · 时间认不出（R2）→ 按未标注处理，注入行为与 1.9.2 逐字相同；
       *   · `invalid_at` 在未来（R3）→ 暂不失效，到点才生效；
       *   · `superseded_by` 落空（R6）→ 它只是线索不是外键，检索不依赖它。
       * 「文件名合法」复用 `shared/md-name.js` 的判据（D22：不另写一份正则），
       * 与设置页 / 归档 / 写门对「合法 .md 名」的口径保持同一份。
       */
      for (const [field, value] of [['valid_at', meta.validAt], ['invalid_at', meta.invalidAt]]) {
        if (String(value ?? '').trim() === '') continue
        const parsed = parseValidityTime(value)
        if (!parsed.ok) {
          validityHints.push({ file: f, field, reason: 'bad_format' })
          continue
        }
        // 只有 invalid_at 的「未来」会改变行为（暂不失效）；valid_at 在未来本身合法
        // （说法尚未开始成立），本版不据此抑制注入，所以不提示。
        if (field === 'invalid_at' && parsed.ms > nowMs) {
          validityHints.push({ file: f, field, reason: 'future' })
        }
      }
      const supersededBy = String(meta.supersededBy ?? '').trim()
      if (supersededBy !== '') {
        if (!isPlainMdName(supersededBy)) {
          validityHints.push({ file: f, field: 'superseded_by', reason: 'bad_format' })
        } else if (!supersededPool.has(supersededBy.toLowerCase())) {
          validityHints.push({ file: f, field: 'superseded_by', reason: 'missing' })
        }
      }
    }
    /**
     * ⚠️ 只在**非代码**文本里找双链。
     *
     * `` `[[双链]]` `` 写在行内代码或围栏代码块里，是在**讲链接语法本身**，不是一条链接。
     * 直接在原文上 `matchAll` 会把它报成断链（2026-10-09 实测的假阳性）。
     */
    const prose = stripCode(raw)
    for (const m of prose.matchAll(/\[\[([^\]]+)\]\]/g)) {
      const target = m[1].trim()
      if (linkKeys.has(target)) continue
      // 指向归档区的链接：单列提示、不计问题 —— 归档不是删除，目标还在库里躺着。
      if (archiveKeys.has(target)) {
        archivedLinks.push({ file: f, target })
        continue
      }
      brokenLinks.push({ file: f, target })
    }
  }

  /**
   * 孤儿归档件（2.14.0 记忆治理）。
   *
   * **只列两类** —— 判据是「假阳性会让这盏灯永远亮着」（`archivedLinks` 当年踩过同一个坑）：
   *   · `no_source`：归档件头里写了 `archived_from`，而那个原件已经不在活动区，
   *     且没有任何活动文件链接它 —— 切片失去了上下文（它属于的那条记忆没了）。
   *   · `duplicate`：两份归档件内容完全相同（sha1 + 字节数双判）。整理时留了两份的典型形态。
   *
   * **刻意不列**「归档件没有任何引用」：实测 127 份里 102 份无人引用（81%）—— 那正是归档的
   * 正常状态（归档＝静默失效可回退），逐条列出来等于挂一盏永远关不掉的红灯。
   * 它只作为 `archiveReferenced` 这个数字存在（「126 份里有 24 份被引用」）。
   */
  const referencedArchive = new Set()
  for (const l of archivedLinks) {
    const file = archiveKeyToFile.get(String(l.target ?? '').trim().toLowerCase())
    if (file) referencedArchive.add(file)
  }
  /**
   * 第二条引用通道：**指针行**。
   *
   * trim 切走一段之后，原文里留的是 `> 这段旧内容已归档到 archive/<归档件名>（…）` ——
   * 它**不是** `[[wikilink]]`，所以只按 `archivedLinks` 统计会把绝大多数切片算成
   * 「没人引用」（实测：真实库 126 份归档里 wikilink 只命中 1 份，而指针行命中 26 份）。
   * 「切片还有没有上下文」问的就是这两条通道合起来还有没有人指着它。
   */
  for (const text of contents.values()) {
    for (const m of stripCode(text).matchAll(/archive\/([^\s)）"'`]+?\.md)/g)) {
      const file = archiveKeyToFile.get(m[1].toLowerCase())
      if (file) referencedArchive.add(file)
    }
  }
  const activeNames = new Set(entries.map((f) => nameKey(f)))
  const orphans = []
  for (const a of archiveEntries) {
    const from = String(a.from ?? '').trim()
    if (!from) continue
    const fromKey = from.toLowerCase()
    if (activeNames.has(fromKey) || activeNames.has(fromKey.replace(/\.md$/i, ''))) continue
    // 被某条活动记忆链接着的切片不算孤儿：它还有上下文，只是内容变旧了。
    if (referencedArchive.has(a.file)) continue
    orphans.push({ file: a.file, kind: 'no_source', from })
  }
  /**
   * 内容完全重复：同 sha1 且同字节数才算一对。同一份内容被归档了三次时，只把后来的
   * 对着**最早**那份报，不做两两组合（否则一对重复报成三条，人反而看不清该留哪份）。
   */
  const byHash = new Map()
  for (const a of archiveEntries) {
    const k = `${a.hash}:${a.bytes}`
    if (!byHash.has(k)) byHash.set(k, [])
    byHash.get(k).push(a)
  }
  for (const group of byHash.values()) {
    if (group.length < 2) continue
    for (const other of group.slice(1)) orphans.push({ file: other.file, kind: 'duplicate', with: group[0].file })
  }
  orphans.sort((a, b) => (a.kind === b.kind ? a.file.localeCompare(b.file) : a.kind < b.kind ? -1 : 1))

  /**
   * 归档 / 恢复崩溃留下的私有名残留（只报不删）。顶层与归档区都扫：
   * 归档动作的源在顶层，而人工移动 / 历史版本可能让残留在归档区里也出现。
   */
  const strays = []
  for (const sub of ['', ARCHIVE_DIR_NAME]) {
    const list = await readdir(sub ? join(dir, sub) : dir, { withFileTypes: true }).catch(() => [])
    for (const e of list) {
      if (e.isFile() && STRAY_RE.test(e.name)) strays.push(sub ? `${sub}/${e.name}` : e.name)
    }
  }

  /**
   * 体积治理（2.10.1）—— 超线条目与超长索引。
   *
   * 两条判据上的硬约束，都是「不加就会催人去干坏事」的那种：
   *   · **保护名单与非条目一律跳过**（`isReserved` / `isNonEntry`）：它们本来就不许改，
   *     把它们算成「超线待处置」等于让人去动 `MEMORY.md` / `session-log.md` / 自己声明的单副本；
   *   · **只有强制线（≥40 KB）进 problems**（见下面 `problems` 汇总）：16 KB 只是提醒线，
   *     掺进去会让 `problems` 这个唯一健康数字变成「永远大于 0」的噪音 —— 与 validityHints
   *     同一条理由（issue #8 的教训）。
   * 索引单列：它压根不许改（本版只报不改），进 problems 只会挂一盏关不掉的红灯。
   */
  const oversize = []
  for (const f of entries) {
    // 读不动的已经单列 `unreadable`：这里再报一次等于同一件事记两笔。
    if (!contents.has(f)) continue
    if (isReserved(f) || isNonEntry(f)) continue
    const verdict = classifySize({ bytes: Buffer.byteLength(contents.get(f), 'utf8'), kind: 'entry' })
    if (verdict.level === 'warn' || verdict.level === 'force') {
      oversize.push({ file: f, bytes: verdict.bytes, level: verdict.level })
    }
  }
  const indexOversize = []
  /**
   * 索引瘦身**提案**（2.14.0 ③）—— 只出清单，**不写盘**。
   *
   * 为什么不给「一键删」：MEMORY.md 是注入入口，删错一行 = 之后想不起来；而插件里
   * 没有任何自动备份机制（备份全靠人手落 `.bak`）。这版把「哪一行该动」指到行号，
   * 交给「复制修复提示词」那条通路 —— 与 2.6.0 的纪律一致：面板只报告，动手的是人或 agent。
   */
  const indexProposals = []
  const headOf = (line) => {
    const arr = [...String(line ?? '').trim()]
    return arr.length > 48 ? `${arr.slice(0, 48).join('')}…` : arr.join('')
  }
  if (indexText) {
    const findings = indexFindings(indexText)
    // ok 不进清单：健康的索引不该在报告里占一行。
    if (findings.level !== 'ok') {
      indexOversize.push({ file: indexFile, bytes: findings.bytes, longLines: findings.longLines.length })
    }
    const danglingLower = new Set(dangling.map((d) => nameKey(d)))
    for (const link of indexLinks(indexText)) {
      if (!danglingLower.has(nameKey(link.target))) continue
      indexProposals.push({ kind: 'dangling', line: link.line, target: link.target })
    }
    const lines = indexText.split(/\r?\n/)
    for (const l of findings.longLines) {
      indexProposals.push({ kind: 'long_line', line: l.line, chars: l.chars, head: headOf(lines[l.line - 1]) })
    }
  }
  /** 强制线以上的条数 —— 这是体积这一项对 `problems` 的唯一贡献。 */
  const oversizeForced = oversize.filter((o) => o.level === 'force').length

  const problems =
    dangling.length +
    unlisted.length +
    indexConflicts.length +
    typeMismatch.length +
    crlf.length +
    brokenLinks.length +
    hashHazards.length +
    noFrontmatter.length +
    unreadable.length +
    strays.length +
    oversizeForced

  return {
    dir,
    fileCount: entries.length,
    skipped,
    archivedCount: archiveCount,
    indexEntries: targets.length,
    // 实际读取的索引名（null = 没有索引）：大小写不敏感地定位，不用猜盘上是哪一种写法。
    indexFile,
    dangling: dangling.map((file) => ({ file })),
    unlisted: unlisted.map((file) => ({ file })),
    // 同一目录存在多个大小写变体（只在大小写敏感卷上可能）—— 单列一类、计入 problems。
    indexConflicts,
    typeMismatch,
    crlf: crlf.map((file) => ({ file })),
    brokenLinks,
    // 指向归档的链接是提示，**不进 problems**（见文件头那段）。
    archivedLinks,
    // 有效性标注的提示（2.0.0），同样**不进 problems** —— 见 VALIDITY_HINT_TEXT 上方那段。
    validityHints,
    hashHazards,
    noFrontmatter: noFrontmatter.map((file) => ({ file })),
    unreadable: unreadable.map((file) => ({ file })),
    strays: strays.map((file) => ({ file })),
    // 2.10.1 体积治理：warn / force 都列（面板与模型都要看见「该处置了」），
    // 但只有 force 计入 problems —— 见上面那段。
    oversize,
    // 索引超长：**只报不改**（MEMORY.md 在保护名单里），因此永不进 problems。
    indexOversize,
    // 2.14.0 记忆治理：孤儿归档件（提示）与索引瘦身提案（只报不改）—— 两项都**不进 problems**，
    // 理由同上：它们要处置的对象要么本来就不许改，要么是「归档的正常状态」。
    orphans,
    // 「档案馆 126 份，其中 24 份被活动记忆引用」—— 只做统计，不逐条列（见 orphans 上方那段）。
    archiveReferenced: referencedArchive.size,
    indexProposals,
    problems,
  }
}

/**
 * 把审计结果压成给模型看的短文本（autodream 工具返回值 / 报告附录都用它）。
 * @param {object} report — auditMemoryDir 的返回值
 * @param {number} [limit] — 每个分项最多列几条
 * @returns {string}
 */
export function formatAudit(report, limit = 12) {
  const lines = [
    `扫描 ${report.fileCount} 个记忆文件 · 索引 ${report.indexEntries} 条 · 问题合计 ${report.problems}`,
  ]
  const section = (title, rows, render) => {
    if (!rows.length) return
    lines.push(`${title} (${rows.length})`)
    for (const r of rows.slice(0, limit)) lines.push(`  - ${render(r)}`)
    if (rows.length > limit) lines.push(`  … 另有 ${rows.length - limit} 条`)
  }
  section('索引悬空', report.dangling, (r) => r.file)
  section('漏索引', report.unlisted, (r) => r.file)
  /**
   * 体积两节（2.10.1）。标题里直接写「怎么办」，因为这两类是**模型能立刻动手**的：
   * 说「体积过大」它只会如实转述，说「能拆就 archive_segment、拆不开就压缩」它才会去做。
   *
   * ⚠️ 两节而不是三节：这一段每次审计都会进模型上下文，拆得越细 token 越贵。
   * 强制线与提醒线合在一节里用**行内标签**区分，但**排序时 force 在前** ——
   * `limit` 截断时被砍掉的必须是「还能再等一等」的那些，不是「本趟必须处置」的那些。
   * 索引单列一节：它压根不许改（本版只报不改），混进超线清单会让人去动 `MEMORY.md`。
   */
  const overs = report.oversize ?? []
  const oversizeRows = [...overs.filter((r) => r.level === 'force'), ...overs.filter((r) => r.level !== 'force')]
  section('超线体积（≥40 KB 必须处置：能拆一节就 archive_segment，拆不开就 write_memory 压缩；16 KB 起只提醒）', oversizeRows, (r) =>
    `${r.file} ${sizeText(r.bytes)} · ${r.level === 'force' ? '必须处置' : '提醒'}`,
  )
  section('索引过长（只报不改：MEMORY.md 在保护名单里）', report.indexOversize ?? [], (r) =>
    `${r.file} ${sizeText(r.bytes)} · ${r.longLines} 行超过单行上限`,
  )
  /**
   * 2.14.0 两节治理提示（都不计入 problems）。
   *
   * 标题里写清「怎么办」，理由同体积那节：只说「有孤儿」，模型只会如实转述。
   * 「内容重复」的那一份**该删哪份要人来定**（可能是新版 vs 旧版），所以措辞里给的是
   * 「确认后删一份」，不是「删掉旧的」。
   */
  section('孤儿归档件（提示，不计入问题）', report.orphans ?? [], (r) =>
    r.kind === 'duplicate'
      ? `${r.file} 与 ${r.with} 内容完全相同（确认后删一份）`
      : `${r.file} ← archive 切片，原件 ${r.from} 已不在（恢复或删除，都行）`,
  )
  section('索引瘦身提案（只报不改，交给「复制修复提示词」）', report.indexProposals ?? [], (r) =>
    r.kind === 'dangling' ? `第 ${r.line} 行指向不存在的 ${r.target}` : `第 ${r.line} 行 ${r.chars} 字：${r.head}`,
  )
  // 多个大小写变体各自都可能是「用户以为的那份索引」：两边都列出来，让他删掉多余的。
  section('索引大小写冲突（同一目录存在多个变体，请只保留一个）', report.indexConflicts ?? [], (r) => r.file)
  section('type 与前缀不一致', report.typeMismatch, (r) => `${r.file} type=${r.type} 前缀=${r.prefix}`)
  section('CRLF', report.crlf, (r) => r.file)
  section('双链断链', report.brokenLinks, (r) => `${r.file} -> [[${r.target}]]`)
  // 指向归档单列且写明「不计问题」：否则模型会去「修」一条本来正确的链接。
  section('指向已归档（提示，不计入问题）', report.archivedLinks ?? [], (r) => `${r.file} -> [[${r.target}]]`)
  // 有效性标注同理：字段是可选的，写坏了只是「按未标注处理」，不是记忆坏了。
  section(
    '有效性标注提示（提示，不计入问题）',
    report.validityHints ?? [],
    (r) => `${r.file} ${r.field}: ${VALIDITY_HINT_TEXT[r.reason] ?? r.reason}`,
  )
  section('未加引号的「空格+#」', report.hashHazards, (r) => `${r.file} :: ${r.line}`)
  section('无 frontmatter', report.noFrontmatter, (r) => r.file)
  // 读不动的单列，且排最后：它不是「这条记忆写错了」，是「我没读到它」——
  // 别让模型以为去改改 frontmatter 就能好。
  section('读不动（权限/占用/编码，不参与上面各项检查）', report.unreadable ?? [], (r) => r.file)
  // 归档残留：内容是**用户的**，只是文件名的形状不对。要提醒人去看，而不是让模型当成一条
  // 记忆去整理 —— 所以写明处置方式（改名回 `.md` 或删掉），并且它不计入「记忆写错了」那类。
  section(
    '归档中途留下的残留（内容可能还在，请人工确认后改回 .md 或删除）',
    report.strays ?? [],
    (r) => r.file,
  )
  return lines.join('\n')
}
