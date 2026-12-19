/**
 * sage-mem 的 zod schema 全集（2.17.1 从 `typert.host.js` 搬出）。
 *
 * 为什么搬：`lib/typert.host.js` 撞到 1160 行上限（当时只剩 6 行余量），而它的结构
 * 本来就是两截 —— **schema 定义**（前 665 行）与 **TYPERT manifest**（之后）。两截之间
 * 只有「manifest 引用 schema」一条依赖、反向没有，所以这是一刀见底的缝，不是为凑行数硬切。
 *
 * 规矩没变：每个 schema 都必须是**真的 zod v4 实例**（typert-loader 校验 `"_zod" in schema`）；
 * 给某个 remote 加字段要**两侧同时改**（result 面与 patch 面）—— 把它们放在同一个文件里，
 * 就是为了让「两侧」在同一屏可见。
 */

import { z } from 'zod'
import { checkpointsResultSchema } from '../shared/checkpoints-schema.js'
import { recallDebugResultSchema } from '../shared/recall-debug-schema.js'
import { MD_NAME_PATTERN } from '../shared/md-name.js'
import { MAX_FILE_BYTES, MAX_RAW_BYTES } from '../shared/limits.js'
// 3.0.0：裁决方式的三个取值**只有一个来源**（`lib/sync/resolve.js` 的 RESOLVE_CHOICES）。
// 在 schema 里重抄一份 `['local','remote','manual']` 的代价是：那边加一种裁法，这里静默把它判成坏入参
// —— 面板传得出去、宿主一律 `invalid`，症状是「按钮点了没反应」而不是报错。
import { RESOLVE_CHOICES } from '../sync/resolve.js'
// 3.1.0：面板能发起的同步动作也只有一份取值来源（`sync/panel.js` 的 PANEL_ACTIONS）。
// 与上面 RESOLVE_CHOICES 同一条理由：重抄一遍 = 那边加动作、这里静默判成坏入参。
import { PANEL_ACTIONS } from '../sync/panel.js'

// 文件名：与 host 侧 safeName 同一套底线 —— 非空、无路径分隔符与 Windows 非法字符、
// 以 .md 结尾、长度有界。（真正的目录逃逸防护仍在 host 侧 safeName。）
//
// ⚠️ 结尾的 `i` **不能去掉**：`safeName`（`memory/naming.js`）判扩展名用的是 `/\.md$/i`，
// 而文件名闸门原先**没有** `i`，两层判据宽度不一致 —— 宿主侧认可的 `a.MD`
// 会被传输入参 schema 挡在门外（读不了自己列表里列出来的文件）。大小写不敏感是
// NTFS / APFS 的事实，判据必须与文件系统同宽（与 `nameKey` 归一同一原则）。
export const fileNameSchema = z.string().min(1).max(255).regex(new RegExp(MD_NAME_PATTERN, 'i'))
// 正文：512 KB 上限。理由是「记忆要塞进 system prompt」——单条正常量级在几十 KB，
// 到半兆量级基本是写错了目标（贴了日志/代码进来）。与 lib/index.js 的 MAX_FILE_BYTES 一致。
export const fileContentSchema = z.string().max(MAX_FILE_BYTES)

// 2.1.2（Q02）：写协议第三参（expectedRevision / create），都 optional；不声明的话 strictObject 会把新面板传的 revision 整个拒掉。
export const writeOptsSchema = z.object({ 'expectedRevision': z.string().max(128).readonly().optional(), 'create': z.boolean().readonly().optional() }).readonly()
// 2.21.0：删除也认内容版本。只接受 expectedRevision（没有 create 语义）。
export const deleteOptsSchema = z.object({ 'expectedRevision': z.string().max(128).readonly().optional() }).readonly()

// autodream 报告引用：比 fileNameSchema 宽——旧版报告列表里的条目带 `dream/` 前缀
// （新版 `autodream/` 不加前缀只给裸文件名）。这里放行斜杠，真正的目录逃逸防护
// 在 host 侧 AutodreamEngine.readReport 里（先剥已知前缀、再对 basename 走 safeName）。
export const reportRefSchema = z.string().min(1).max(320)

export const starmapStarSchema = z.object({
	'file': z.string().readonly(),
	'kind': z.string().readonly(),
	'title': z.string().readonly(),
	'desc': z.string().readonly(),
	'bytes': z.number().readonly(),
	'mtimeMs': z.number().readonly(),
	// 归档星：`archived` 每颗星都有（活动星是 false）；两个留痕字段只对归档星出现，
	// 且旧版 autodream 工具归档的文件没有它们 —— 所以 optional，不是 nullable。
	'archived': z.boolean().readonly(),
	'archivedAt': z.string().readonly().optional(),
	'archivedReason': z.string().readonly().optional(),
}).readonly()
export const starmapListSchema = z.object({
	'count': z.number().readonly(),
	'stars': z.array(starmapStarSchema).readonly(),
}).readonly()
export const starmapReadSchema = z.object({
	'name': z.string().readonly(),
	'content': z.string().readonly(),
}).readonly()

export const fileSchema = z.object({
	'file': z.string().readonly(),
	'type': z.string().readonly(),
	'description': z.string().readonly(),
	'size': z.number().readonly(),
	// 自定义标签：来自 frontmatter 的 tags（flow / block / 逗号三种写法都收）。
	// strict 模式下 host 多返回的字段会被剥掉，所以「列表页要能按标签筛」这件事
	// 必须在这里显式声明，否则前端永远拿到 undefined。
	'tags': z.array(z.string()).readonly(),
	// 2.21.0：内容身份。删除确认必须回传它，否则只能按名字删、删到的可能不是用户看见的那一版。
	'revision': z.string().readonly(),
	// 锁定状态（拒绝归档）跟着每条一起给 —— strict 会把没声明的字段剥掉，
	// 不在这里声明，卡片上的「锁定 / 已锁定」按钮就永远拿到 undefined。
	'locked': z.boolean().readonly(),
	// 2.30.0：这条在外部访问白名单里的去向 —— 'exclude' | 'include' | 'prefix' | 'tag' | 'none'。
	// 字段**可选**（additive 契约：只加不改）。面板据此画勾选，不再自己算判据 ——
	// 前端那份复制品曾经漏掉 tags 维度，大小写口径也与后端不同。
	'exposedBy': z.string().readonly().optional(),
}).readonly()

export const listResultSchema = z.array(fileSchema)
export const readResultSchema = z.object({
	'name': z.string().readonly(),
	'content': z.string().readonly(),
	// 2.1.2（Q02）：读快照的版本令牌（optional —— additive 契约只许加，不许把已有字段改成必填）。
	'revision': z.string().readonly().optional(),
}).readonly()
// 写/删失败不再抛异常，走 { ok: false, error } 分支：error 必须声明，否则 strict
// 校验会把它当未知字段剥掉，设置页只能看到一个没有原因的 ok:false。
export const writeResultSchema = z.object({
	'ok': z.boolean().readonly(),
	'file': z.string().readonly(),
	'error': z.string().readonly().optional(),
	// 2.1.2（Q02）：成功回新 revision；冲突回固定错误码（stale_revision / already_exists）。都是 optional。
	'revision': z.string().readonly().optional(), 'code': z.string().readonly().optional(),
}).readonly()
export const deleteResultSchema = z.object({
	'ok': z.boolean().readonly(),
	'file': z.string().readonly().optional(),
	'error': z.string().readonly().optional(),
	'code': z.string().readonly().optional(),
	// 内容对不上、且原名已被新写入占住时，被接管的那份旧内容留在私有名上；绝不在未知处丢掉。
	'keptAt': z.string().readonly().optional(),
}).readonly()

// ── 归档区（v0.9.0 档案馆）─────────────────────────────────────────────────
// 归档条目的形状 = fileSchema + 两个留痕字段。留痕可能为空串（旧版 autodream 工具
// 直接移文件、不写留痕），所以是 string 而不是 optional —— 面板永远能拿到一个值。
export const archivedFileSchema = z.object({
	'file': z.string().readonly(),
	'type': z.string().readonly(),
	'description': z.string().readonly(),
	'size': z.number().readonly(),
	'tags': z.array(z.string()).readonly(),
	'archivedAt': z.string().readonly(),
	'archivedReason': z.string().readonly(),
	// 2.1.6（外部审查 Q07）：**内容身份**（归档代次 + 正文 revision）；strict 会把没声明的字段剥掉。
	'revision': z.string().readonly(),
}).readonly()
export const archivedListSchema = z.object({
	'count': z.number().readonly(),
	'files': z.array(archivedFileSchema).readonly(),
}).readonly()

// 归档缘由：用户输入的一句话。真正的 YAML 转义在 host 侧 yamlScalar（值里的「: 」「 #」），
// 这里只兜长度 —— 缘由不该长到把 frontmatter 变成正文。
export const archiveReasonSchema = z.string().max(1000).optional()
// 归档代次（`archived_at`，`YYYY-MM-DD HH:mm`）：展示时间，老归档件没有留痕时传空串。
export const archiveStampSchema = z.string().max(64)
// 归档内容身份（`归档代次@内容 revision`，见 archive.js 的 archivedRevisionOf）：2.1.6（Q07）起
// 「彻底删除」必须带它 —— 没有它就只能按名字删，而名字不是身份；格式是不透明字符串。
export const archiveRevisionSchema = z.string().min(1).max(128)
// starmap.listStars 的可选开关：不看归档星时行为与从前完全一致。
export const includeArchivedSchema = z.boolean().optional()

// 归档 / 恢复的结果：成功 `{ ok, file, unindexed|indexed, indexError? }`，失败 `{ ok:false, error }`
// —— 失败分支**没有 file**，不能复用 writeResultSchema（那边 file 必填，strict 会把失败判成坏结果）。
//
// ⚠️ `unindexed` / `indexed` / `indexError` / `archivedReason` 必须在这里声明（2026-10-12 复审 R11）：
// strict codec 会把没声明的字段整个剥掉，「索引没摘掉 / 没补上」在界面路径上就永远不可见。
export const archiveResultSchema = z.object({
	'ok': z.boolean().readonly(),
	'file': z.string().readonly().optional(),
	'error': z.string().readonly().optional(),
	'archivedReason': z.string().readonly().optional(),
	'unindexed': z.boolean().readonly().optional(),
	'indexed': z.boolean().readonly().optional(),
	'indexError': z.string().readonly().optional(),
}).readonly()

// 归档文件的读 / 写（v0.9.0 B1b）：归档不是删除，正文要能看能改。三个类型名与活跃记忆
// 那套（FileName / FileContent / WriteResult）对称，只是作用目录换成 `memory/archive/`。
// 名字仍受 safeName 约束 —— 调用方不许自己拼路径。
export const archivedReadResultSchema = z.object({
	'name': z.string().readonly(),
	'content': z.string().readonly(),
	// 2.1.2（Q02）：与活跃记忆同一套读快照协议（optional，同 readResultSchema 的理由）。
	'revision': z.string().readonly().optional(),
}).readonly()
// 写归档的结果与 writeResultSchema 同形，但**另立一个类型名**：strict 层要能区分
// 「写活跃记忆」与「写归档记忆」两条路径，将来两者形状分叉时也不必回头改协议。
export const archivedWriteResultSchema = z.object({
	'ok': z.boolean().readonly(),
	'file': z.string().readonly(),
	'error': z.string().readonly().optional(),
	'revision': z.string().readonly().optional(), 'code': z.string().readonly().optional(),
}).readonly()

// ── 面板 API（v0.9.0 D1）：体检 / 归档候选 / 设置 / 保留名原样读写 ──────────────
// 更新检查：只回答「有没有更新的正式版」。失败一律降级为「不提示」（error / rateLimited
// 只是给日志与调试看的，界面不该因为查版本失败而冒红条）。
export const updateCheckSchema = z.object({
	'current': z.string().readonly(),
	'latest': z.string().readonly().nullable(),
	'updateAvailable': z.boolean().readonly(),
	'rateLimited': z.boolean().readonly(),
	'error': z.string().readonly(),
	'releasesUrl': z.string().readonly(),
}).readonly()
// 审计报告：字段面就是 `auditMemoryDir()` 的返回，逐项在这里钉住 —— strict 会把没声明的
// 字段剥掉，面板看到的清单必须与模型看到的一致。
export const auditItemSchema = z.object({ 'file': z.string().readonly() }).readonly()
export const auditLinkSchema = z.object({ 'file': z.string().readonly(), 'target': z.string().readonly() }).readonly()
export const auditTypeMismatchSchema = z.object({
	'file': z.string().readonly(),
	'type': z.string().readonly(),
	'prefix': z.string().readonly(),
	'effective': z.string().readonly(),
}).readonly()
export const auditHazardSchema = z.object({ 'file': z.string().readonly(), 'line': z.string().readonly() }).readonly()
// 2.14.0 记忆治理：孤儿归档件（不进 problems）与索引瘦身提案（只报不改）。
// 同一条纪律：strict 会把没声明的字段剥掉 —— 不声明，面板就永远看不见这两类。
export const auditOrphanSchema = z.object({
	'file': z.string().readonly(),
	'kind': z.string().readonly(),
	'with': z.string().readonly().optional(),
	'from': z.string().readonly().optional(),
}).readonly()
export const auditIndexProposalSchema = z.object({
	'kind': z.string().readonly(),
	'line': z.number().readonly(),
	'target': z.string().readonly().optional(),
	'chars': z.number().readonly().optional(),
	'head': z.string().readonly().optional(),
}).readonly()
export const auditReportSchema = z.object({
	'dir': z.string().readonly(),
	'fileCount': z.number().readonly(),
	'skipped': z.number().readonly(),
	'archivedCount': z.number().readonly(),
	'indexEntries': z.number().readonly(),
	'dangling': z.array(auditItemSchema).readonly(),
	'unlisted': z.array(auditItemSchema).readonly(),
	'typeMismatch': z.array(auditTypeMismatchSchema).readonly(),
	'crlf': z.array(auditItemSchema).readonly(),
	'brokenLinks': z.array(auditLinkSchema).readonly(),
	'archivedLinks': z.array(auditLinkSchema).readonly(),
	'hashHazards': z.array(auditHazardSchema).readonly(),
	'noFrontmatter': z.array(auditItemSchema).readonly(),
	'unreadable': z.array(auditItemSchema).readonly(),
	// 归档/恢复中途崩溃留下的私有名残留（`*.md.archiving-<hex>`）。它可能装着用户唯一
	// 一份内容，所以体检必须报出来 —— strict 不声明它就等于界面上永远看不见。
	'strays': z.array(auditItemSchema).readonly(),
	// 2.15.12（M6）：索引有多份大小写变体（这一类**算进 problems**，不声明就没有渲染位置），
	// 以及本库用的是哪一份索引文件。两者都在真实返回值里 —— 不声明就是「徽标亮着、清单里一行都没有」。
	// ⚠️ 两者都写成可选：有的审计分支（无索引 / 只跑体积那一档）不带它们，
	// 写成必填会让整条 udit 调用被判坏 —— 那正是这一族缺陷的形态。
	'indexConflicts': z.array(auditItemSchema).readonly().optional(),
	'indexFile': z.string().readonly().nullable().optional(),
	// 2.0.0：有效性标注的**提示**（不进 problems —— problems 是唯一健康数字）。
	// 不声明的话 strict 会把它剥掉，面板与设置页就永远看不到「某个字段格式坏了」。
	'validityHints': z.array(z.object({
		'file': z.string().readonly(),
		'field': z.string().readonly(),
		'reason': z.string().readonly(),
	}).readonly()).readonly(),
	// 2.10.1 体积治理：超线条目（warn / force）与超长索引各一个数组。
	// ⚠️ strict 模式会把**没声明的字段剥掉** —— 不在这里声明，面板与设置页就永远看不到
	// 「哪几条超过 40 KB」，而模型面（audit_memory 工具）却看得到：两处口径会当场分叉。
	// 这两项是**传输契约**，所以宁可放宽单文件行数上限（test/structure-test.mjs）也不搬走。
	'oversize': z.array(z.object({
		'file': z.string().readonly(),
		'bytes': z.number().readonly(),
		'level': z.string().readonly(),
	}).readonly()).readonly().optional(),
	'indexOversize': z.array(z.object({
		'file': z.string().readonly(),
		'bytes': z.number().readonly(),
		'longLines': z.number().readonly(),
	}).readonly()).readonly().optional(),
	// 2.14.0 记忆治理（三项都**不进 problems**）：孤儿归档件、被引用的归档件计数、
	// 索引瘦身提案。前两项给「档案馆里哪些是死件」，第三项把「该动哪一行」指到行号。
	'orphans': z.array(auditOrphanSchema).readonly().optional(),
	'archiveReferenced': z.number().readonly().optional(),
	'indexProposals': z.array(auditIndexProposalSchema).readonly().optional(),
	'problems': z.number().readonly(),
}).readonly()

/** 「打开记忆目录」的结果：成功只有 ok，失败带原因。 */
export const openFolderResultSchema = z.object({
	'ok': z.boolean().readonly(),
	'error': z.string().readonly().optional(),
}).readonly()

export const archiveCandidateSchema = z.object({
	'file': z.string().readonly(),
	'type': z.string().readonly(),
	'days': z.number().readonly(),
	'limit': z.number().readonly(),
	'reason': z.string().readonly(),
}).readonly()
export const archiveCandidatesResultSchema = z.object({
	'count': z.number().readonly(),
	'candidates': z.array(archiveCandidateSchema).readonly(),
	'autoArchive': z.string().readonly(),
	'thresholds': z.object({
		'project': z.number().readonly(),
		'reference': z.number().readonly(),
		'user': z.number().readonly(),
	}).readonly(),
	// 锁定的记忆（已按 nameKey 归一）：面板要显示「哪些锁着」
	'locked': z.array(z.string().readonly()).readonly(),
	// 2.15.7（M2）：Q05 的「保护状态未知」标记 —— 不声明就等于把「不知道」渲染成「都没锁」。
	'lockedUnknown': z.boolean().readonly(),
	'lockedError': z.string().readonly().optional(),

}).readonly()
// 上锁 / 解锁的结果
export const lockResultSchema = z.object({
	'ok': z.boolean().readonly(),
	// 2.15.9（M4）：失败分支（锁表不可读）只回 {ok:false, code, error} —— 这两个字段必须是可选的，
	// 否则「锁表坏了」时整条调用被判坏，界面连那句原因都拿不到。
	'file': z.string().readonly().optional(),
	'locked': z.boolean().readonly().optional(),
	'code': z.string().readonly().optional(),
	'error': z.string().readonly().optional(),
}).readonly()

// 设置：limits = 已生效值，pendingLimits = 待生效值（settings.json > 环境变量 > 默认）；两个都给，界面才说得清「改了要重启」。
export const settingsLimitsSchema = z.object({
	'maxResults': z.number().readonly(),
	'maxChars': z.number().readonly(),
	'maxBaseline': z.number().readonly(),
	'maxSessionBytes': z.number().readonly(),
	'staleDays': z.number().readonly(),
}).readonly()
// 1.8.0 / 2.7.0：面板 UI 设置。`entry` 是客户端行为（改完立刻生效，不进 restartRequired）；`sidebarEntry` 是给 2.6.0 客户端的派生值。
export const settingsUiSchema = z.object({ 'entry': z.enum(['both', 'sidebar', 'settings']).readonly(), 'sidebarEntry': z.boolean().readonly() }).readonly()
// 2.25.0：外部访问（读侧）的**设置段**。判据在 `lib/mirror/policy.js`（`MIRROR_SPECS` /
// `resolveExternal`），这里只声明传输形状；`settingsPatchSchema` 里还有一份可选字段版。
export const settingsExternalSchema = z.object({
	'enabled': z.number().readonly(),
	// 2.26.0：收不收外来提交（与 enabled 是两件事）。
	'acceptSubmissions': z.number().readonly(),
	'prefixes': z.array(z.string()).readonly(),
	'tags': z.array(z.string()).readonly(),
	'include': z.array(z.string()).readonly(),
	'exclude': z.array(z.string()).readonly(),
	'port': z.number().readonly(),
	'pollSeconds': z.number().readonly(),
}).readonly()
// 2.27.0：跨设备同步（`sync`）的**设置段**。判据在 `lib/sync/policy.js`（`resolveSync` /
// `parseSyncPatch`），这里只声明传输形状，逐字段对齐 `resolveSync()` 的实际返回：
// `{ host: string, remotePath: string }` —— 两个都是**去空白后的字符串**，坏值被清成空串
// （不是 null / undefined），所以这里不能用 nullable / optional 的内部字段。
export const settingsSyncSchema = z.object({
	'host': z.string().readonly(),
	'remotePath': z.string().readonly(),
}).readonly()
export const settingsSchema = z.object({
	'limits': settingsLimitsSchema,
	'pendingLimits': settingsLimitsSchema,
	'restartRequired': z.boolean().readonly(),
	'ui': settingsUiSchema,
	'reserved': z.array(z.string()).readonly(),
	'reservedExtra': z.array(z.string()).readonly(),
	// 2.17.0：加 `preCompact` / `preCompactLead`；3.2.x 补 `writeHygiene`（原实现漏声明，
	// 导致面板保存被 zod 剥掉）。这几处必须同步 —— zod 的 object 默认
	// **剥掉未声明的键**，漏一处就是「面板保存成功、读回却少了这一项」的静默丢字段。
  'experimental': z.object({ 'mmr': z.number().readonly(), 'todoBoard': z.number().readonly(), 'preCompact': z.number().readonly(), 'preCompactLead': z.number().readonly(), 'writeHygiene': z.number().readonly(), 'timelineNudge': z.number().readonly() }).readonly(),
  'pendingExperimental': z.object({ 'mmr': z.number().readonly(), 'todoBoard': z.number().readonly(), 'preCompact': z.number().readonly(), 'preCompactLead': z.number().readonly(), 'writeHygiene': z.number().readonly(), 'timelineNudge': z.number().readonly() }).readonly(),
	// 2.15.6（M1）：Q04 的诊断出口 —— 坏设置 / 逐项越界 / 启动期告警。不声明就等于把
	// 「保存了但没生效」这句话在传输层抹掉，面板只能显示「保存成功」。
	'limitDiagnostics': z.array(z.string()).readonly(),
	// 2.25.0：外部访问（读侧）的生效值与诊断。**不进** restartRequired（挂载层现读现用）。
	'external': settingsExternalSchema,
	'externalDiagnostics': z.array(z.string()).readonly(),
	// 从 2.27.0 起就漏声明：跨设备同步的生效值与诊断。`readSettingsSnapshot`（lib/settings.js 末尾）
	// **无条件**返回这两项，而这里原先一条都没声明 —— zod 的 object 剥掉未声明的键，于是
	// 「远端填好了、面板读回来是空的」：工具 `memory_sync_check` 拿 sync 当默认远端，也跟着拿不到。
	//
	// ⚠️ 为什么写成 optional 而不是必填：这是 additive 契约（只加不改）—— 宿主侧总是给，
	// 但旧版本宿主 / 手写夹具没有这两项，写成必填会把「旧快照」整条判成坏结果（
	// `{ok:true, settings}` 变成 transport error），那比缺一个字段更糟。
	// **声明**才是这一条的关键：声明了 strict 就不会剥，读回的值才到得了界面。
	'sync': settingsSyncSchema.optional(),
	'syncDiagnostics': z.array(z.string()).readonly().optional(),
}).readonly()
export const settingsPatchSchema = z.object({
	'limits': z.object({
		'maxResults': z.number().optional(),
		'maxChars': z.number().optional(),
		'maxBaseline': z.number().optional(),
		'maxSessionBytes': z.number().optional(),
		'staleDays': z.number().optional(),
	}).readonly().optional(),
	'ui': z.object({
		'entry': z.enum(['both', 'sidebar', 'settings']).optional(),
		'sidebarEntry': z.boolean().optional(),
	}).readonly().optional(),
	'reserved': z.array(z.string()).optional(),
  'experimental': z.object({ 'mmr': z.number().optional(), 'todoBoard': z.number().optional(), 'preCompact': z.number().optional(), 'preCompactLead': z.number().optional(), 'writeHygiene': z.number().optional(), 'timelineNudge': z.number().optional() }).readonly().optional(),
	// 2.25.0：外部访问补丁。**补丁里的每个字段都可选** —— 面板一次只改一项时，
	// 没碰过的字段不该被旧值覆盖（与 limits / ui / experimental 同一套语义）。
	'external': z.object({
		'enabled': z.number().optional(),
		'acceptSubmissions': z.number().optional(),
		'prefixes': z.array(z.string()).optional(),
		'tags': z.array(z.string()).optional(),
		'include': z.array(z.string()).optional(),
		'exclude': z.array(z.string()).optional(),
		'port': z.number().optional(),
		'pollSeconds': z.number().optional(),
	}).readonly().optional(),
	// 2026-12-04 修：跨设备同步补丁 —— 从 2.27.0 起就漏了。`lib/settings.js` 的
	// `applySettingsPatch` 从 2.27.0 起就在处理 `p.sync`（`parseSyncPatch` → 合并落盘），
	// 但补丁这一侧没声明 `sync`，于是 zod 在**到宿主之前**就把它整段剥掉：
	// `p.sync` 永远是 undefined → 校验全过 → 落到最后判成 `empty patch` 并回 `{ok:false}`。
	// 症状是「设置面板保存失败，报错说没改任何东西」，而不是「同步设置存不进去」。
	//
	// 两个字段都可选：`parseSyncPatch` 允许只给 host 或只给 remotePath，
	// 没给的那一项不该被旧值覆盖（与 limits / ui / external 同一套语义）。
	'sync': z.object({
		'host': z.string().optional(),
		'remotePath': z.string().optional(),
	}).readonly().optional(),
}).readonly()
export const settingsResultSchema = z.object({
	'ok': z.boolean().readonly(),
	'error': z.string().readonly().optional(),
	'settings': settingsSchema.optional(),
	'restartRequired': z.boolean().readonly().optional(),
}).readonly()

// ── 2.25.0 外部访问（读侧）──────────────────────────────────────────────────
// 每一段都要在**两个** schema 里出现（`settingsSchema` 与 `settingsPatchSchema`）：
// zod 的 object 默认剥掉未声明的键，漏一处就是「面板保存成功、读回却少了这一项」。
// 另一处容易漏的：`lib/mirror/policy.js` 的判据表也要同步 —— 那边是**唯一**判据，
// 这里只是它的传输声明。两者由 `mirror-policy-test` 对拍。
//
// 运行状态（`externalStatus`）。设置是「你想怎样」，这里是「现在跑成什么样」——
// 分成两个方法而不是塞进 settings：一个每次打开面板读一次，另一个每次导出都变。
export const externalStatusSchema = z.object({
	'enabled': z.number().readonly(),
	'mirrorDir': z.string().readonly(),
	'exposed': z.number().readonly(),
	// 当前暴露的条目名（面板逐条勾选据此判断「这条现在给不给看」）。它来自上一轮真实的导出，
	// 不是面板自己按白名单算的 —— 判据仍然只有 `lib/mirror/policy.js` 一处。
	'exposedNames': z.array(z.string()).readonly(),
	'lastExportAt': z.number().readonly(),
	'lastOk': z.boolean().readonly(),
	'written': z.number().readonly(),
	'unchanged': z.number().readonly(),
	'deleted': z.number().readonly(),
	'indexed': z.boolean().readonly(),
	'errors': z.array(z.string()).readonly(),
	'pollSeconds': z.number().readonly(),
	'watcher': z.object({ 'ok': z.boolean().readonly(), 'reason': z.string().readonly() }).readonly(),
	'endpoint': z.object({
		'listening': z.boolean().readonly(),
		'port': z.number().readonly(),
		'url': z.string().readonly(),
		'since': z.number().readonly(),
		'error': z.string().readonly(),
	}).readonly(),
}).readonly()

// ── 2.26.0 外部来件（写侧）────────────────────────────────────────────────
/** 提交 id（形如 20261201-183000-1abc）。不是文件名，所以不走 fileNameSchema 的正则。 */
export const subIdSchema = z.string().max(80)
/** 拒绝理由（人读的一行）。 */
export const subReasonSchema = z.string().max(1000)
// 一条待处理提交 + 它的提案。`action` 是**现算**的（主库随时会变），所以每次读都是一份新判断。
export const intakeProposalItemSchema = z.object({
	'id': z.string().readonly(),
	'source': z.string().readonly(),
	'kind': z.string().readonly(),
	'name': z.string().readonly(),
	'description': z.string().readonly(),
	'type': z.string().readonly(),
	'submittedAt': z.string().readonly(),
	'action': z.enum(['create', 'conflict', 'manual', 'reject']).readonly(),
	'targetFile': z.string().readonly(),
	'reason': z.string().readonly(),
	'excerpt': z.string().readonly(),
	// patch 才有内容：面板「复制建议」复制的就是这一段（空串 = 没有）。
	'suggestion': z.string().readonly(),
}).readonly()

export const intakeOverviewSchema = z.object({
	'pending': z.number().readonly(),
	'items': z.array(intakeProposalItemSchema).readonly(),
	// 主库读不出来时这里非空 —— 面板据此禁用「批准」，而不是假装没有冲突。
	'scanError': z.string().readonly(),
	'reports': z.array(z.object({ 'name': z.string().readonly(), 'text': z.string().readonly() })).readonly(),
}).readonly()

export const intakeApproveResultSchema = z.object({
	'ok': z.boolean().readonly(),
	'action': z.string().readonly().optional(),
	'targetFile': z.string().readonly().optional(),
	'error': z.string().readonly().optional(),
	'report': z.string().readonly().optional(),
}).readonly()

export const intakeRejectResultSchema = z.object({
	'ok': z.boolean().readonly(),
	'id': z.string().readonly().optional(),
	'error': z.string().readonly().optional(),
}).readonly()

// 保留名原样读写。读的两条分支（成功 {name,content} / 拒绝 {ok:false,error}）用可选字段
// 的并集接住；写的失败分支可能没有 file，所以 file 也是 optional。
export const rawReadResultSchema = z.object({
	'name': z.string().readonly().optional(),
	'content': z.string().readonly().optional(),
	'ok': z.boolean().readonly().optional(),
	'error': z.string().readonly().optional(),
	// 2.1.2（Q02）：保留名读快照的版本令牌（optional，同 readResultSchema 的理由）。
	'revision': z.string().readonly().optional(),
}).readonly()
export const rawWriteResultSchema = z.object({
	'ok': z.boolean().readonly(),
	'file': z.string().readonly().optional(),
	'error': z.string().readonly().optional(),
	'revision': z.string().readonly().optional(), 'code': z.string().readonly().optional(),
}).readonly()
// 保留名的体积上限比单条记忆大得多（session-log.md 天然 > 512 KB）—— 4 MB，独立于
// fileContentSchema，别把两者混用。
export const rawFileContentSchema = z.string().max(MAX_RAW_BYTES)

// ── 注入调试账（1.7.0）─────────────────────────────────────────────────────
// 这份形状就是 `lib/recall/debug.js` 里 payload 的**逐字段**镜像。strict 会剥掉
// 未声明的字段，所以面板要看的每一样都必须写在这里 —— 少写一个，界面上就是
// 一个永远 undefined 的格子（与 R01 漏四个配置字段同一类错误）。
// 写法比相邻 schema 紧凑（一行多字段）：本文件已有 ≤900 行的结构守卫
// （test/structure-test.mjs），加一条 remote 不能把文件顶爆。


// ── autodream（夜间记忆整理）───────────────────────────────────────────────
// 配置的每一项都可写；lastResult 是一个「成功/失败两条分支共用」的结构，
// 所以除了三个必有字段外全是 optional —— 用 strict 校验两种形态的并集，
// 比给成功与失败各来一套 schema 少一半维护面。
export const autodreamConfigSchema = z.object({
	'enabled': z.boolean().readonly(),
	'trigger': z.string().readonly(),
	'apply': z.boolean().readonly(),
	'source': z.string().readonly(),
	'minHours': z.number().readonly(),
	'minSessions': z.number().readonly(),
	'provider': z.string().readonly(),
	'model': z.string().readonly(),
	'maxSteps': z.number().readonly(),
	// 1.9.2：单次输出上限（token）。响应与 patch 两侧都必须声明 —— strict codec 会剥掉未声明字段。
	'maxOutputTokens': z.number().readonly(),
	'maxSnapshotKeep': z.number().readonly(),
	'rollbackScope': z.string().readonly(),
	/**
	 * ⚠️ 这一组必须留在这里（2026-10-12 补）。
	 *
	 * 入参 schema（`autodreamPatchSchema`）补了这四个字段只解决了「写得进去」；
	 * **响应**走的还是本 schema，strict 会把未声明的字段剥掉 —— 于是界面
	 * 「保存 → 回读 → 比对」这套自检永远拿到 `undefined`：`autoArchive` 被当成默认的
	 * `report`，三个阈值被当成「仍是旧值」，改对了也报「保存没生效」。
	 *
	 * 契约是**双向**的：能写进去的字段，返回里也必须看得见。
	 * `test/race-guards-test.mjs` 第 1 组拿 `engine.getConfig().config` 的**全部键**
	 * 对这份 schema 做覆盖断言 —— 以后再加配置项、漏了这里，会立刻红。
	 */
	'autoArchive': z.string().readonly(),
	'archiveAfterDaysProject': z.number().readonly(),
	'archiveAfterDaysReference': z.number().readonly(),
	'archiveAfterDaysUser': z.number().readonly(),
}).readonly()

export const autodreamPathsSchema = z.object({
	'memoryDir': z.string().readonly(),
	'configPath': z.string().readonly(),
	'stateRoot': z.string().readonly(),
	'home': z.string().readonly(),
}).readonly()

export const autodreamRouteSchema = z.object({
	'provider': z.string().readonly(),
	'model': z.string().readonly(),
	'fromDefault': z.boolean().readonly(),
	'source': z.string().readonly(),
	'error': z.string().readonly().nullable(),
}).readonly()

export const autodreamLastResultSchema = z.object({
	'at': z.number().readonly(),
	'atHuman': z.string().readonly(),
	'ok': z.boolean().readonly(),
	'apply': z.boolean().readonly().optional(),
	'error': z.string().readonly().optional(),
	'touched': z.array(z.string()).readonly().optional(),
	'problemsBefore': z.number().readonly().optional(),
	'problemsAfter': z.number().readonly().optional(),
	'tokensIn': z.number().readonly().optional(),
	'tokensOut': z.number().readonly().optional(),
	'runId': z.string().readonly().optional(),
	'changeCount': z.number().readonly().optional(),
	'preflight': z.boolean().readonly().optional(),
	// 2.15.8（M3）：残篇要能在界面上被认出来 —— 只报「成功」是不够的。
	'continuations': z.number().readonly().optional(),
	'retries': z.number().readonly().optional(),
	'truncated': z.boolean().readonly().optional(),
	'snapshotId': z.string().readonly().nullable().optional(),
	'report': z.string().readonly().optional(),
}).readonly()

export const autodreamConfigResultSchema = z.object({
	'config': autodreamConfigSchema,
	'route': autodreamRouteSchema.nullable(),
	'lastRunAt': z.number().readonly(),
	'lastResult': autodreamLastResultSchema.nullable(),
	'paths': autodreamPathsSchema,
	'defaults': autodreamConfigSchema,
}).readonly()

export const autodreamStepSchema = z.object({
	'step': z.number().readonly(),
	'tools': z.array(z.string()).readonly(),
	'chars': z.number().readonly(),
	'at': z.number().readonly(),
}).readonly()

export const autodreamStatusSchema = z.object({
	'running': z.boolean().readonly(),
	'phase': z.string().readonly(),
	'startedAt': z.number().readonly(),
	'runId': z.string().readonly(),
	'steps': z.array(autodreamStepSchema).readonly(),
	'config': autodreamConfigSchema,
	'route': autodreamRouteSchema.nullable(),
	'lastRunAt': z.number().readonly(),
	'hoursSince': z.number().readonly().nullable(),
	'lastResult': autodreamLastResultSchema.nullable(),
	'retryAfter': z.number().readonly(),
	'gate': z.object({ 'minHours': z.number().readonly(), 'minSessions': z.number().readonly() }).readonly().nullable(),
	'paths': autodreamPathsSchema,
}).readonly()

export const autodreamRunResultSchema = z.object({
	'ok': z.boolean().readonly(),
	'error': z.string().readonly().optional(),
	'report': z.string().readonly().optional(),
	'touched': z.array(z.string()).readonly().optional(),
	'runId': z.string().readonly().optional(),
	'changeCount': z.number().readonly().optional(),
	'snapshotId': z.string().readonly().nullable().optional(),
}).readonly()

// setConfig 的补丁：全部 optional —— 设置面板每次只改动一项，传整个对象反而
// 容易把没碰过的字段用旧值覆盖回去。
export const autodreamPatchSchema = z.object({
	'enabled': z.boolean().optional(),
	'trigger': z.string().optional(),
	'apply': z.boolean().optional(),
	'source': z.string().optional(),
	'minHours': z.number().optional(),
	'minSessions': z.number().optional(),
	'provider': z.string().optional(),
	'model': z.string().optional(),
	'maxSteps': z.number().optional(),
	'maxOutputTokens': z.number().optional(),
	'maxSnapshotKeep': z.number().optional(),
	'rollbackScope': z.string().optional(),
	/**
	 * ⚠️ 这一组是 2026-10-11 补的 —— 之前**漏了**，而 strict codec 会把**未声明的字段整个剥掉**，
	 * 所以 patch 还没到宿主侧就已经少了一半：
	 *   · `autoArchive` 缺席 = **三档策略从 v0.9.0 起一直是摆设**（界面点了、值没落盘）
	 *   · 三个 `archiveAfterDays*` 缺席 = v0.9.9 新加的阈值界面必然报「保存没生效」
	 * 断言在 `test/autodream-config-test.mjs`，它**先过 schema 再调 setConfig**，
	 * 走的才是界面的真实路径（直接调 setConfig 会绕过这一层，测不出剥字段）。
	 */
	'autoArchive': z.string().optional(),
	'archiveAfterDaysProject': z.number().optional(),
	'archiveAfterDaysReference': z.number().optional(),
	'archiveAfterDaysUser': z.number().optional(),
}).readonly()

export const reportListSchema = z.array(z.object({
	'name': z.string().readonly(),
	'bytes': z.number().readonly(),
	'at': z.number().readonly(),
	'atHuman': z.string().readonly(),
	'legacy': z.boolean().readonly(),
}).readonly()).readonly()

export const snapshotListSchema = z.array(z.object({
	'name': z.string().readonly(),
	'at': z.number().readonly(),
	'atHuman': z.string().readonly(),
	'files': z.number().readonly(),
	'path': z.string().readonly(),
	'runId': z.string().readonly().nullable(),
	'kind': z.string().readonly(),
	'legacy': z.boolean().readonly(),
}).readonly()).readonly()

// ── autodream 回滚点 / 整理声明 / 模型目录（新增）──
// 「运行」是这四样东西的共同线索：runId 同时是快照目录名、运行记录目录名与报告文件名，
// 所以 listRuns 的一条记录能把「改了哪些文件、为什么、能不能退」一次串起来。
export const runListSchema = z.array(z.object({
	'runId': z.string().readonly(),
	'at': z.number().readonly(),
	'atHuman': z.string().readonly(),
	'mode': z.string().readonly(),
	'reason': z.string().readonly(),
	'changeCount': z.number().readonly(),
	'report': z.string().readonly().nullable(),
	'snapshotId': z.string().readonly().nullable(),
	'snapshotAvailable': z.boolean().readonly(),
	'rolledBackAt': z.number().readonly(),
	'rolledBackAtHuman': z.string().readonly(),
}).readonly()).readonly()

// manifest 是机读记录，字段面宽且在演进；这里用宽松对象接住，
// 前端的「整理声明」区只读 markdown，manifest 留给后续工具消费。
export const declarationSchema = z.object({
	'runId': z.string().readonly(),
	'markdown': z.string().readonly(),
	'manifest': z.unknown(),
}).readonly()

export const rollbackResultSchema = z.object({
	'ok': z.boolean().readonly(),
	'error': z.string().readonly().optional(),
	'restored': z.number().readonly().optional(),
	'parked': z.number().readonly().optional(),
	'skipped': z.number().readonly().optional(),
	'protection': z.string().readonly().optional(),
	'report': z.string().readonly().optional(),
}).readonly()

export const modelListSchema = z.object({
	'routes': z.array(z.object({
		'provider': z.string().readonly(),
		'model': z.string().readonly(),
		'label': z.string().readonly(),
		'isDefault': z.boolean().readonly(),
	}).readonly()).readonly(),
	'defaultRoute': z.object({
		'provider': z.string().readonly(),
		'model': z.string().readonly(),
	}).readonly().nullable(),
	'catalogAvailable': z.boolean().readonly(),
	'note': z.string().readonly(),
}).readonly()

// 四个新方法的入参形状不同，但都是「一个对象参数」；合并成一个全 optional 的 schema，
// 免得为每个方法各写一份。注意 zod 默认会**丢掉未声明的键**，所以用到的字段必须在这里列全。
export const autodreamOptsSchema = z.object({
	'reason': z.string().optional(),
	'limit': z.number().optional(),
	'runId': z.string().optional(),
	'snapshotId': z.string().optional(),
	'scope': z.string().optional(),
}).readonly()

// ── 2.0.0：冲突裁决面（conflict.*）────────────────────────────────
// 结果 schema 必须**同时容纳成功与失败两种形状**：这一面的约定是失败返回
// `{ok:false, code, error}` 而不是抛异常。strict 校验会按声明裁剪 —— 只声明成功字段，
// 失败时的 code / error 就会在传到界面前消失，面板只剩一个没有原因的 ok:false。
//
// 另一条边界：列表只回摘要（`invalidate` / `undo` 等动作的结果回完整记录）。
// 一份记录里两份正文各上限 48 KB，整批列表搬过去会把 remote 面撑爆。
export const conflictIdSchema = z.string().min(1).max(64)
export const conflictOptsSchema = z.object({
	'id': conflictIdSchema,
	'file': fileNameSchema.optional(),
	'note': z.string().max(4096).optional(),
}).readonly()
export const conflictItemBase = z.object({
	'id': z.string().readonly(),
	'at': z.string().readonly(),
	'kind': z.string().readonly(),
	'status': z.string().readonly(),
	'file': z.string().readonly(),
	'otherFile': z.string().readonly(),
	'note': z.string().readonly(),
	'decision': z.string().readonly(),
	'decidedAt': z.string().readonly(),
	'appliedVersion': z.string().readonly(),
	// 这次被标失效的是哪一方（`file` 或 `otherFile`）——`undo` 唯一可信的落点。
	'invalidatedFile': z.string().readonly(),
	'truncated': z.boolean().readonly(),
	// 3.0.0：来源标记与它属于哪台远端（additive 契约；老记录读到 `''`）。
	// 不加这三行，strict 校验会把它们裁掉 —— 面板就永远分不出「跨设备冲突」。
	// 读取侧（`memory/conflicts.js` 的 `withOriginFields` / `summarizeConflict`）已经保证
	// 这两个出口都带这三个键，空串表示「老记录」，判据由消费方按 `'manual'` 处理。
	'origin': z.string().readonly(),
	'host': z.string().readonly(),
	'remotePath': z.string().readonly(),
})
export const conflictItemSchema = conflictItemBase.readonly()
export const conflictRecordSchema = conflictItemBase.extend({
	'incoming': z.string().readonly(),
	'onDisk': z.string().readonly(),
}).readonly()
export const conflictCountsSchema = z.object({
	'open': z.number().readonly(),
	'total': z.number().readonly(),
}).readonly()
export const conflictWroteSchema = z.object({
	'file': z.string().readonly(),
	'invalidAt': z.string().readonly(),
	'version': z.string().readonly(),
}).readonly()
export const conflictListSchema = z.object({
	'ok': z.boolean().readonly(),
	'items': z.array(conflictItemSchema).readonly().optional(),
	'broken': z.array(z.string()).readonly().optional(),
	'ignored': z.array(z.string()).readonly().optional(),
	'counts': conflictCountsSchema.optional(),
	'code': z.string().readonly().optional(),
	'error': z.string().readonly().optional(),
}).readonly()
export const conflictReadResultSchema = z.object({
	'ok': z.boolean().readonly(),
	'record': conflictRecordSchema.optional(),
	'warnings': z.array(z.string()).readonly().optional(),
	'code': z.string().readonly().optional(),
	'error': z.string().readonly().optional(),
}).readonly()
export const conflictInvalidateResultSchema = z.object({
	'ok': z.boolean().readonly(),
	'record': conflictRecordSchema.optional(),
	'wrote': conflictWroteSchema.optional(),
	'code': z.string().readonly().optional(),
	'error': z.string().readonly().optional(),
}).readonly()
export const conflictDismissResultSchema = z.object({
	'ok': z.boolean().readonly(),
	'record': conflictRecordSchema.optional(),
	'code': z.string().readonly().optional(),
	'error': z.string().readonly().optional(),
}).readonly()
export const conflictUndoResultSchema = z.object({
	'ok': z.boolean().readonly(),
	'record': conflictRecordSchema.optional(),
	'cleared': z.object({ 'file': z.string().readonly() }).readonly().optional(),
	'code': z.string().readonly().optional(),
	'error': z.string().readonly().optional(),
}).readonly()
export const conflictRemoveResultSchema = z.object({
	'ok': z.boolean().readonly(),
	'code': z.string().readonly().optional(),
	'error': z.string().readonly().optional(),
}).readonly()

// ── 3.0.0：裁决一条**跨设备**冲突（conflict/applyResolution）────────────────
// 与上面六条的区别：那六条裁的是本机两条记忆的先后关系（写 frontmatter 的失效标记），
// 这一条裁的是「同一个文件在两台设备上各有一份」—— 它会真的往远端 / 本地写正文，
// 所以入参多一个 `choice`，结果里多出「写到了哪边 / 基线动没动」。
//
// `id` 的判据**照抄** conflictOptsSchema 那一份（同一组记录、同一个 id 空间），
// 不在这里另立宽度：两份判据漂移的后果是「列表里看得见、裁决时说不认识这个 id」。
export const conflictApplyArgsSchema = z.object({
	'id': conflictIdSchema,
	'choice': z.enum(RESOLVE_CHOICES),
}).readonly()
// 结果的六个「回声」字段（choice / wrote / baseUpdated / status / recordId 与 ok 本身）
// **全部必填**：失败收据也带着它们（`resolveSyncConflict` 的 echo 就是这么造的），
// 界面据 `wrote` 决定文案是「已写到远端」还是「一个字节都没动」——缺了就没法说清。
// 只有 code / error / baseError 可选：成功时不该有它们。
export const conflictApplyResultSchema = z.object({
	'ok': z.boolean().readonly(),
	'code': z.string().readonly().optional(),
	'error': z.string().readonly().optional(),
	'choice': z.string().readonly(),
	'wrote': z.enum(['remote', 'local', 'none']).readonly(),
	'baseUpdated': z.boolean().readonly(),
	'baseError': z.string().readonly().optional(),
	'status': z.string().readonly(),
	'recordId': z.string().readonly(),
}).readonly()

// ── 3.1.0：面板的同步面（sync/devices · sync/run）────────────────────────────
// 这两个方法是「面板能自己做的事」与「面板只能转达的事」的分界：
//   · devices —— 一次 `tailscale status --json` 的候选列表，**纯展示**，失败也是值；
//   · run —— 一次同步动作，判据 / 门禁 / 报告全在 `lib/sync/` 里，这里只给形状。
//
// `available` 与 `ok` 是两件事：`ok` 说的是「这次调用有没有走通」（异常 → false），
// `available` 说的是「设备发现能不能用」（没装 tailscale / 没登录 → false 但 `ok` 仍是 true）。
// 合成一个布尔会让面板分不清「工具坏了」与「这台机器没装 tailscale」——
// 后者要提示「手打 SSH 别名」，前者要提示「看日志」。
export const syncDevicesResultSchema = z.object({
	'ok': z.boolean().readonly(),
	'available': z.boolean().readonly(),
	'devices': z.array(z.object({
		'host': z.string().readonly(),
		'dnsName': z.string().readonly(),
		'ips': z.array(z.string()).readonly(),
		'os': z.string().readonly(),
		'online': z.boolean().readonly(),
	}).readonly()).readonly(),
	// 成功拿到候选时**没有** reason（`listDevices` 用 null 表示「没事可报」，这里就不出现这个键）。
	'reason': z.string().readonly().optional(),
	'code': z.string().readonly().optional(),
	'error': z.string().readonly().optional(),
}).readonly()

// 入参：动作名 + 三个可选覆盖。
// `action` 的三个取值**只有一个来源**（`lib/sync/panel.js` 的 PANEL_ACTIONS，`runSyncAction`
// 自己也拿它当判据）—— 在 schema 里重抄一份，那边加一种动作时这里会静默判成坏入参。
// `host` / `remotePath` 可选：面板平时不传，走设置里的「跨设备」配置；只有用户临时改了
// 又没保存时才传（兜底在 `lib/index.js` 的 SyncGateway，不在 schema 这一层）。
export const syncRunArgsSchema = z.object({
	'action': z.enum(PANEL_ACTIONS),
	'host': z.string().readonly().optional(),
	'remotePath': z.string().readonly().optional(),
	'apply': z.boolean().readonly().optional(),
	'confirm': z.boolean().readonly().optional(),
}).readonly()

// 结果：**只声明三种动作都成立的那几个字段**。
//
// ⚠️ 这里刻意**没有** `summary` / `plan` / `results`：三个动作的 summary 形状各不相同
// （pull 是 import/overwrite/…，push 是 upload/overwrite/…，check 连 summary 都没有），
// 声明一份「对所有动作都成立」的合并形状只有两条路 —— 要么放宽成 z.any()（等于没校验，
// 还会把下游形状当契约冻住），要么逼下游每个动作都造齐所有键（假字段）。两条都不划算：
// 面板只渲染 `report`（markdown），要细看就读那份 report。
//
// `action` / `applied` / `report` **必填**：它们是三种动作共同的回声，失败收据也带着
// （见 `runSyncAction` 的 catch 分支）。`gate` 只有 push 会给（写入门），其余动作没有。
export const syncRunResultSchema = z.object({
	'ok': z.boolean().readonly(),
	'action': z.string().readonly(),
	'applied': z.boolean().readonly(),
	'report': z.string().readonly(),
	'gate': z.object({
		'allow': z.boolean().readonly(),
		'reason': z.string().readonly(),
		'needConfirm': z.boolean().readonly(),
		// `gateVerdict` 在「远端状态目录读不到 / 没有 instance.json」时会回 null。
		// 这里声明成 string，归一化放在网关那一层（null → 空串）—— schema 不替下游造值。
		'deviceId': z.string().readonly(),
		'deviceLabel': z.string().readonly(),
	}).readonly().optional(),
	'code': z.string().readonly().optional(),
	'error': z.string().readonly().optional(),
}).readonly()
