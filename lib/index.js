/**
 * sage-mem — 文件式记忆插件。记忆存在本地 markdown 目录（frontmatter + 正文，4 类），不是数据库。
 * host 侧三件事：① 注入（assemble 时扫目录、按双字匹配选文件，读全文注入 system prompt）；
 * ② TypertRemoteService（设置页 / 面板的文件读写删）；③ autodream（可选的记忆整理，见 lib/autodream.js）。
 * 写入靠 AGENTS.md 的「记忆使用」规则引导 agent 自己判断 + 用文件工具写；透明、可检查、防膨胀。
 * 无 worker / 无 SQLite / 无端口；旧 worker 版见 git 分支 `sqlite-worker`。
 */

import { AutodreamEngine, DEFAULT_CONFIG, auditMemoryDir } from './autodream.js'
// 2.33.x 删掉的三条 import。**都是「符号零引用」，不是搬家** —— 留痕是为了让下一个人
// （和下一个 agent）知道这里曾经有什么，不用去 git 里挖：
//   · `./memory/experimental.js` —— EXPERIMENTAL_SPECS / applyRuntimeExperimental /
//     liveExperimental / STARTUP_EXPERIMENTAL_DIAGNOSTICS，**4/4 全未用**：实验性开关的
//     读写在 `settings.js` 与 `assembly/precompact-mount.js`，组合根只负责转发。
//   · `./shared/md-name.js` —— INDEX_FILE_KEY / SESSION_LOG_KEY / isPlainMdName，**3/3 全未用**：
//     名字判据收在 `memory/naming.js` 的 `safeName` 里，规范名常量只在下层模块用。
//   · `./memory/retrieval.js` —— 整条只服务文件末尾的 `__testables`，那团东西已搬去
//     `memory/testables.js`。删掉它同时把本地 import 从 20 条压到 17 条。
// config 这条同时瘦了身：`testables` 搬走之后，6 个上限常量与 5 个解析器在组合根里零引用。
import { MAX_FILE_BYTES, MEMORY_DIR, RESERVED_FILES, SESSIONS_ROOT, STATE_ROOT } from './memory/config.js'
import { parseFrontmatter } from './memory/frontmatter.js'
import { isReserved, nameKey, safeName } from './memory/naming.js'
import { MEMORY_ARCHIVE_DIR, addArchiveMeta, extractTitle, inspectDir, inspectMemoryEntry, readArchivedMeta, readVerified, listMemoryFiles, scanCheckpointOpen, scanStars, shadowsReserved } from './memory/scan.js'
import { listConflicts, patchConflict, readConflict, removeConflict, summarizeConflict } from './memory/conflicts.js'
import { invalidateMemory, undoMemoryInvalidation } from './memory/arbitrate.js'
import { deleteMemoryFile, prepareWrite, readSnapshot, writeSnapshot } from './memory/write-protocol.js'
import { archiveMemory, deleteArchivedMemory, listArchivedMemory, restoreMemory } from './memory/archive.js'
import { listArchiveCandidates } from './memory/access.js'
// 2.33.x 起 `takeOverSource` / `returnSource` / `retireTaken` 跟着 `deleteFile` 一起去
// `memory/write-protocol.js` 了 —— 组合根不再直接调用接管/归还/回收那三步。
import { serializeByKey, writeFileAtomic } from './memory/util.js'
import { setLockedInMemoryDir } from './memory/lock.js'
import { openMemoryFolder } from './memory/open-folder.js'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { checkUpdate as checkUpdateImpl } from './update.js'
import { applySettingsPatch, MAX_RAW_BYTES, parseExperimentalPatch, parseUiPatch, pendingExperimental, pendingUi, rawName, readExternalSettings, readReservedFile, readSettingsFileDetailed, readSettingsSnapshot, readSyncSettings, RESERVED_FILE, SETTINGS_FILE } from './settings.js'
import { createRecallInjector, createSessionInjectState, readRecallDebug } from './recall/index.js'
import { mountAutodream, mountHygiene, mountMemoryTools, mountMirror, mountObserve, mountPreCompact, mountTimelineNudge, mountWriteGate } from './assembly/index.js'
import { ensureLocalInstance } from './sync/instance.js'
import { listDevices } from './sync/devices.js'
import { runSyncAction } from './sync/panel.js'
// 3.0.0：跨设备冲突的裁决实现（`conflict/applyResolution` 背后的那一步）。
import { resolveSyncConflict } from './sync/resolve.js'

/**
 * 读方法的拒绝：**抛**一个带 `.code` 的 Error（写方法返回 `{ok:false, code}` 回执，见 prepareWrite）。
 *
 * 为什么读要抛：调用方拿不到内容就没法继续，异常语义比「回一个空结果」更难被静默忽略。
 * 为什么必须带 code：客户端要靠结构化码判断「是不是真的不存在」——它以前只能正则匹配
 * ENOENT 文案，宿主改一个措辞就会让陈旧宿主降级链走错边。
 */
function readReject(code, message) {
  return Object.assign(new Error(message), { code })
}
/**
 * 非空字符串才认（`code` / `error` 这类「有才带」的字段用它）。
 * 单独起名字的另一个理由见 SyncGateway.run：直接写 `typeof x.code === 'string'`
 * 会被错误码登记守卫当成「用了 `string` 这个业务码」。
 */
function textOf(value) {
  return typeof value === 'string' && value !== '' ? value : ''
}
/**
 * 手动 @Remote marker 注册（Node 24 不解析装饰器语法，手写 decorator context）。
 */
function markRemote(cls, method, exportName) {
  const instance = Object.create(cls.prototype)
  Remote(exportName)(undefined, {
    kind: 'method',
    name: method,
    private: false,
    static: false,
    addInitializer(fn) {
      fn.call(instance)
    },
  })
}

export class MemoryGateway extends TypertRemoteService {
  constructor(ctx) {
    super(ctx, 'memory')
    // 一并挂载星图 remote（同一记忆目录，纯只读）—— starmap.* 服务
    new StarmapGateway(ctx)
    // 2.0.0：冲突裁决入口（列表 / 读 / 标失效 / 驳回 / 撤销 / 删除记录）—— conflict.* 服务。
    // 与 memory / starmap 分开成独立 namespace：混成一个面会让「读记忆」与「改记忆的有效性」
    // 共用一张契约表，而后者是**写用户文件**的动作。
    //
    // 3.0.0：把**本类的写盘能力**以函数形式交给它（`applyResolution` 的「留远端」要把正文写回本地）。
    // 为什么走参数而不是在 ConflictGateway 里 `ctx.get('memory')`：此刻正在注册这个服务本身
    // （与 tools-mount.js 头注同一条时序事实 —— 构造期读自己会拿到 undefined 或半成品）。
    // 也不许在 lib/sync/ 里另写一份带 `expectedRevision` 的写盘：一条记忆的落盘口径只该有一处。
    new ConflictGateway(ctx, (name, content, opts) => this.writeFile(name, content, opts))

    // 3.1.0：跨设备同步的面板入口（设备候选 + 一次动作）—— `sync.*` 服务。
    // 与 conflict 分开成独立 namespace：那边裁的是「本机两条记忆谁算数」，这边动的是网线与远端库。
    new SyncGateway(ctx)

    // 四块挂载（1.2.0 从构造函数里搬出的四段）。顺序保持原样：
    // autodream → 检索工具 → 观测 → 写入门。
    mountAutodream(ctx, {
      AutodreamEngine,
      AutodreamGateway,
      memoryDir: MEMORY_DIR,
      sessionsRoot: SESSIONS_ROOT,
      reservedFiles: [...RESERVED_FILES],
    })
    const tools = mountMemoryTools(ctx, { memory: this })
    // P0-B：写后体检（实验性，默认关）。先挂它的上下文监听，再把 onWrite 交给观测的写分支。
    // 两步缺一：只挂前一步就整个功能静默不触发。
    const hygiene = mountHygiene(ctx, { memoryDir: MEMORY_DIR, stateRoot: STATE_ROOT })
    mountObserve(ctx, MEMORY_DIR, { onWrite: hygiene.onWrite })
    // ⚠️ 写入门必须在 apply 里**同步**注册（见 lib/assembly/write-gate-mount.js 头注的「注册窗口」）。
    mountWriteGate(ctx, MEMORY_DIR)

    // 2.17.0：压缩前提醒（实验性，默认关；关着时每步只是一次开关读取）。
    mountPreCompact(ctx, { memoryDir: MEMORY_DIR })

    // 3.5.2：时间线阶段完成后的记忆自检提醒（实验性，默认关，live）。
    mountTimelineNudge(ctx)

    // 3.0.0：本机设备身份（`<状态根>/instance.json`，只记 id / 机器名 / 创建时间）。
    // **必须在装配期建好**：别的机器要推给我时，写入门第二道要能在我的状态根里读到它；
    // 只在「我自己推送」时才创建，会让一台只收不推的机器永远收不到东西。
    // 失败不阻断（只读盘 / 权限）：后果只是别人推给我时要多确认一次，那是可接受的降级。
    ensureLocalInstance(STATE_ROOT).catch(() => {})

    // 2.25.0：外部访问读侧（白名单导出 + 只读 MCP）。默认关，关着时一行都不跑。
    // `readExternal` 给的是**现读**设置（不进 restartRequired）：开关改完立刻起停。
    this.mirror = mountMirror(ctx, { memoryDir: MEMORY_DIR, stateRoot: STATE_ROOT, readExternal: readExternalSettings })
    this.mirror.refresh().catch(() => {})
    if (typeof ctx.effect === 'function') ctx.effect(() => () => this.mirror.dispose())

    // 会话级注入状态：一处持有、一处提交（见 lib/recall/state.js 的头注）。
    const injectState = createSessionInjectState()

    // 按问题检索注入：system-prompt/assemble 是异步 waterfall，监听器可 await。
    // 编排骨架在 lib/recall/injector.js，选材 / 渲染 / 预算三段是纯函数；行为由
    // test/recall-golden-test.mjs 的 11 个场景逐字节守着。
    ctx.on('system-prompt/assemble', createRecallInjector({ ctx, state: injectState, tools }))
  }

  /**
   * 查有没有新版本（面板进入时静默调一次）。实现全在 `lib/update.js`：版本运行时读自己的
   * `package.json`（不内联常量 —— 内联会在「构建早于 bump」时停在旧版本、永远报有新版本）；
   * 查不到一律降级为「不提示」，绝不在界面上冒红条。
   */
  async checkUpdate() {
    return await checkUpdateImpl()
  }

  /**
   * 最近几次注入尝试的账（1.7.0 面板「工具 → 注入调试」的唯一数据源）。**只读、不落盘**：
   * 数据是注入链在 `SAGE_MEM_DEBUG=1` 时记进进程内存的环形缓冲（见 `lib/recall/debug.js`）；
   * 开关关着时返回 `{ enabled: false, records: [] }`，面板据此不显示入口。不提供清空 / 修改
   * 能力 —— 一份账记下来就是那一刻的事实。
   */
  async recallDebug() {
    return readRecallDebug()
  }

  /** 列出 memory 目录全部记忆文件（文件名 + 类型 + 描述 + 大小 + 自定义标签 + 是否锁定）。 */
  /**
   * 列出记忆目录里的全部条目（2.30.0 搬到 `memory/list-files.js`：本文件卡 1000 行）。
   * 字段与语义不变，多了 `exposedBy` —— 外部访问面板据此画勾选，不再自己算判据。
   */
  async listFiles() {
    return listMemoryFiles(this.ctx, MEMORY_DIR)
  }

  /**
   * 读单个记忆文件全文。过闸门再读：名字在记忆目录里**不等于**内容住在记忆目录里 ——
   * 符号链接 / 目录联接 / 硬链接都能让一次「读自己的记忆」变成读别人的文件，而内容会进模型上下文。
   * 2.1.2（Q02）：返回值多一个 `revision`（正文字节 sha256）；保存时带回来，盘上版本变了就拒绝覆盖。
   */
  async readFile(name) {
    const safe = safeName(name)
    if (!safe) throw readReject('invalid_name', 'sage-mem: invalid file name')
    const full = join(MEMORY_DIR, safe)
    // 名字不是保留名 ≠ 文件不是保留名：8.3 短名（`MEMORY~1.MD`）文本上与索引毫无关系，
    // 却是同一个文件。别把索引当普通记忆交出去。
    if (await shadowsReserved(full)) {
      throw readReject('reserved', `sage-mem: refusing to read ${safe}: 这是某个保留名（索引 / 流水）的另一个名字`)
    }
    const gate = await inspectMemoryEntry(full)
    if (!gate.ok) throw readReject(gate.code || 'io_error', `sage-mem: refusing to read ${safe}: ${gate.error}`)
    return await readSnapshot(full, gate, safe)
  }

  /**
   * 写（新增或覆盖）单个记忆文件。三道闸：保留名不可写、内容必须是字符串、体积有上限；落盘走原子写。
   * **错误形态**：拒绝一律返回 `{ ok: false, code, error }`，**不抛异常**——设置页的调用方按 ok 判定。
   * （2.2.1 起「名字不合法」也走回执：原来它是同方法里唯一的 throw，让这句话变成假话。）
   * 2.1.2（Q02）新增可选第三参 `opts`：`{ expectedRevision }` 对不上 → `stale_revision`（当前内容逐字节
   * 不变，面板保留草稿）；`{ create: true }` 撞名 → `already_exists`（绝不覆盖）；不传 opts 走旧行为但落
   * 一条 warn（additive 契约只保留兼容，不保留静默）。成功时回 `revision`（落盘后的新版本）。
   */
  async writeFile(name, content, opts) {
    // 三道闸（保留名 / 名字合法 / 影子文件）在 prepareWrite 里，顺序与另外两个写入口一致。
    const pre = await prepareWrite({
      name, content, limitBytes: MAX_FILE_BYTES,
      isReserved, nameKey, safeName,
      shadowCheck: (full) => shadowsReserved(full),
      dir: MEMORY_DIR,
      inspectEntry: inspectMemoryEntry,
    })
    if (!pre.ok) return pre
    return await writeSnapshot(pre.target, content, pre.gate, opts, { ctx: this.ctx, name: pre.safe, kind: "writeFile" })
  }

  /**
   * 删除单个记忆文件（remote `memory/deleteFile`）。
   *
   * 2.33.x：实现搬到 `memory/write-protocol.js` 的 `deleteMemoryFile()` —— 「先接管、
   * 再核内容身份、最后才删」是写协议的一部分（与 `prepareWrite` / `writeSnapshot` 同族），
   * 不该长在组合根里。**签名与回执形状一字未变**，这里只剩转发。
   */
  async deleteFile(name, opts) {
    return await deleteMemoryFile(this.ctx, name, opts)
  }

  /**
   * 归档一条记忆：把文件移进 `memory/archive/`（**不删**），并在 frontmatter 里留下
   * `archived_at` / `archived_reason`。
   *
   * 语义是「静默失效且可回退」：归档区不参与检索（见 memory/scan.js 的 scanMemoryFiles），
   * 但列表与星图都看得见它，也能一键恢复 —— 所以这里只是移动 + 打标，绝不 unlink。
   *
   * 真正的实现在 `memory/archive.js`：autodream 的 `archive_memory` 工具与自动归档策略
   * 走的是同一份 —— 三条入口只许有一种行为。
   *
   * 拒绝一律返回 `{ ok: false, error }`（不是抛）：面板按 ok 判定，抛出去只会变成
   * 一句没有上下文的报错。
   */
  async archive(name, reason) {
    const res = await archiveMemory(MEMORY_DIR, name, reason)
    if (!res.ok) return { ok: false, error: res.error }
    /**
     * ⚠️ `unindexed` / `indexError` 必须**原样透出去**（2026-10-12 复审 R11 的配套）：归档成功、
     * 索引却没摘掉时，这正是用户该被告知的那件事 —— 面板上要看得见，不能只活在 host 返回值里被 strict 剥掉。
     */
    return {
      ok: true,
      file: res.file,
      archivedReason: res.archivedReason,
      unindexed: res.unindexed,
      ...(res.indexError ? { indexError: res.indexError } : {}),
    }
  }

  /**
   * 从归档区恢复一条记忆：移回根目录，并去掉 `archived_at` / `archived_reason` 两行。
   * 同样委托给 `memory/archive.js`（判断与拒绝矩阵只有一份）。
   */
  async restore(name) {
    const res = await restoreMemory(MEMORY_DIR, name)
    if (!res.ok) return { ok: false, error: res.error }
    // 与 `archive` 对称：文件回来了但索引没补上时，如实告诉界面（见那边的说明）。
    return {
      ok: true,
      file: res.file,
      indexed: res.indexed,
      ...(res.indexError ? { indexError: res.indexError } : {}),
    }
  }

  /**
   * 列出归档区的全部记忆（面板的「已归档」区）。
   *
   * 2.33.x：实现搬到 `memory/archive.js` 的 `listArchivedMemory()` —— 归档身份
   * （`archivedRevisionOf`）与「只移不删」的承诺都在那个文件里。形状一字未改。
   */
  async listArchived() {
    return await listArchivedMemory(this.ctx)
  }

  /**
   * 读一份**已归档**记忆的全文。
   *
   * 归档不是删除，正文就该和活跃记忆一样能看能改（使用者的要求）。名字仍然只走
   * `safeName`：调用方永远不许自己拼路径，归档区也只认 `memory/archive/` 这一层。
   */
  async readArchived(name) {
    const safe = safeName(name)
    if (!safe) throw readReject('invalid_name', 'sage-mem: invalid file name')
    // 归档区本身先过目录闸门：它若是指向别处的联接，读归档就等于读外部的文件。
    const dirGate = await inspectDir(MEMORY_ARCHIVE_DIR)
    if (!dirGate.ok) throw readReject('io_error', `sage-mem: archive dir unavailable: ${dirGate.error}`)
    const full = join(MEMORY_ARCHIVE_DIR, safe)
    const gate = await inspectMemoryEntry(full)
    // 找不到就抛：与 readFile 一致。静默返回空串会让面板显示一个「空的记忆」，
    // 而用户改完一存 —— 就把一条真实内容顶掉了。
    if (!gate.ok) {
      // ⚠️「形状不对」与「不存在」是两回事：把联接 / 超限都报成「文件不存在」，
      // 会让用户去找一个明明躺在盘上的文件。
      if (gate.code === 'missing') throw readReject('not_found', `sage-mem: archived file not found: ${safe}`)
      throw readReject(gate.code || 'io_error', `sage-mem: refusing to read archived ${safe}: ${gate.error}`)
    }
    // 2.1.2（Q02）：归档件与活动记忆同一套读快照协议，回 {name, content, revision}。
    return await readSnapshot(full, gate, safe)
  }

  /**
   * 写一份**已归档**记忆的正文（覆盖整份文件，形状与 `writeFile` 一致）。
   *
   * 闸门与 `writeFile` 共用 `prepareWrite`（同一顺序）：名字先过 safeName、内容必须是字符串、
   * 体积上限、磁盘探针。**错误形态**：返回 `{ ok: false, code, error }`，**不抛异常**。
   * 额外一条：**盘上那份的归档留痕（`archived_at` / `archived_reason`）不许因为改正文而丢**。
   * 调用方若交回一份连留痕都没有的内容（「重建 frontmatter」式编辑器就是这样），
   * 这里按盘上原来的值补回去 —— 归档凭据不该依赖调用方是否体贴。
   *
   * 2.1.2（Q02）：与 `writeFile` 同一套写协议 —— 可选 `opts.expectedRevision`，
   * 归档件在别处被改过就回 `{ok:false, code:'stale_revision'}`，正文逐字节不变。
   */
  async writeArchived(name, content, opts) {
    const pre = await prepareWrite({
      name, content, limitBytes: MAX_FILE_BYTES,
      isReserved, nameKey, safeName,
      dirCheck: () => inspectDir(MEMORY_ARCHIVE_DIR),
      dir: MEMORY_ARCHIVE_DIR,
      inspectEntry: inspectMemoryEntry,
      allowMissing: false,
    })
    if (!pre.ok) return pre
    const given = readArchivedMeta(content)
    let toWrite = content
    /**
     * 留痕按**盘上那份**补齐：正文被面板改过之后，`archived_at` / `archived_reason` /
     * `archived_rev` 一个都不许丢（2026-10-31 外部审查 Q07 起 `archived_rev` 也是留痕，
     * 丢了它删除确认的内容身份就少了一半）。任何一个缺了才重写整块 frontmatter。
     */
    if (!given.archivedAt || !given.archivedReason || !given.archivedRev) {
      const onDisk = readArchivedMeta(await readVerified(pre.target, pre.gate, "utf8"))
      const at = given.archivedAt || onDisk.archivedAt
      const reason = given.archivedReason || onDisk.archivedReason
      const rev = given.archivedRev || onDisk.archivedRev
      if (at || reason || rev) toWrite = addArchiveMeta(content, reason, at, rev)
    }
    // 2.1.2（Q02）：落盘也走写协议 —— 带 opts 时先比盘上版本，对不上就拒绝（正文逐字节不变）。
    return await writeSnapshot(pre.target, toWrite, pre.gate, opts, { ctx: this.ctx, name: pre.safe, kind: "writeArchived" })
  }

  /**
   * **彻底删除**一条已归档记忆（不可恢复）。与 `deleteFile` 的区别在代码里就分开：那个删活动记忆，
   * 这个删档案馆里的退役件；归档「只移不删」的承诺不变。
   *
   * 两个身份判据（见 `memory/archive.js` 头注）：`archivedAt` 是展示时间（老归档件可空）；
   * `revision` 是**内容身份**（归档代次 + 正文 revision，`listArchived` 给的那份）。2026-10-31
   * 外部审查 Q07：没有它就必须拒绝 —— `archived_at` 是分钟精度的时间，拿它当版本会让旧确认删新内容。
   */
  async deleteArchived(name, archivedAt, revision) {
    const res = await deleteArchivedMemory(MEMORY_DIR, name, archivedAt, revision)
    if (!res.ok) return { ok: false, error: res.error }
    return { ok: true, file: res.file }
  }

  /**
   * 记忆目录体检：结构化审计结果。
   *
   * **直接透出 `auditMemoryDir` 的返回**，不另写一套检查 —— 面板上的「问题」与 autodream
   * 报告里的必须是同一份判断，否则用户与模型看到的健康状况会互相打架。只读。
   */
  async audit() {
    return auditMemoryDir(MEMORY_DIR)
  }

  /**
   * 任务检查点里「未完成」的条目（2.15.0 · 待办看板用，只读）。
   *
   * 只扫 `<状态根>/tasks/<id>/WORKING.md`，按 `TODO_SECTION` 取条目；
   * 不写、不合并 —— 那些文件有自己的 revision 与写协议（`writeCheckpoint`）。
   * 状态根不接受界面传入（跟 `openMemoryDir` 同一条纪律：别把「读任意路径」变成能力）。
   */
  async checkpoints() {
    // 2.33.2：带上 ctx —— `scanCheckpointOpen` 内部要用它打 warnLog（跳过某个坏检查点时出声）。
    return scanCheckpointOpen(STATE_ROOT, this.ctx)
  }

  /**
   * 用系统文件管理器打开记忆目录（设置页「打开记忆文件夹」）。
   *
   * host 侧起一个 detached 进程就返回，不等待窗口出现；路径是插件自己的记忆目录，
   * 不接受界面传入，避免把「打开任意路径」变成一个能力。
   */
  async openMemoryDir() {
    return openMemoryFolder(MEMORY_DIR)
  }

  /**
   * 上锁 / 解锁一条记忆（remote `memory/setLocked`）。锁上的记忆**拒绝归档**（自动与手动都不行）。
   *
   * 落点是**状态目录**（`.sage-mem/locked.json`），不写进记忆自己的 frontmatter ——
   * 理由见 `lib/memory/lock.js` 的头注：frontmatter 会被「自动做梦」重写，锁写在里面
   * 可能被整理过程擦掉，而锁一丢那条记忆就重新进了自动归档候选（正是这功能要防的事）。
   *
   * 2.33.x：`locked === true` 的归一与默认记忆目录都搬进 `memory/lock.js` 的
   * `setLockedInMemoryDir()`，这里只剩转发。语义没变：**只有严格的 `true` 才算上锁**。
   */
  async setLocked(name, locked) {
    return await setLockedInMemoryDir(name, locked)
  }

  /**
   * 自动归档候选 + 当前策略与阈值（面板「执行归档」前先看清单）。
   *
   * 2.33.x：整段搬到 `memory/access.js` 的 `listArchiveCandidates()` —— 台账、候选计算、
   * 锁表、阈值本来就在那一层，组合根只留转发。回执形状一字未改。
   */
  async archiveCandidates() {
    return await listArchiveCandidates(this.ctx)
  }

  /**
   * 面板上的注入设置（5 项上限 + 保护名 + 实验性开关）。
   *
   * ⚠️ 那 5 个上限常量是模块加载时读的：改完要重启 DSH 才生效。快照里同时给出
   * 「已生效 / 待生效 / 要不要重启」，界面才能诚实地说这件事。
   *
   * 2.17.1：实现搬到 `lib/settings.js`（组合根撞 1000 行上限）。搬的理由不只是行数 ——
   * 设置的读与写、合并与校验本来就该住在同一个文件里。
   */
  async getSettings() {
    return readSettingsSnapshot(this.ctx)
  }

  /**
   * 改设置：先全验、后一起写，任何一个非法就整份不落盘。实现在 `lib/settings.js`。
   *
   * 2.25.0：补丁里有 `external`（或任何补丁）成功落盘后，让外部访问挂载层重读一次 ——
   * 开关 / 白名单 / 端口都是**现读现用**的，点完保存就该生效，不该等人重启。
   */
  async setSettings(patch) {
    const result = await applySettingsPatch(this.ctx, patch)
    if (result?.ok && this.mirror) {
      // 失败不影响保存结果（设置已经落盘了）：状态在 externalStatus 里如实显示。
      await this.mirror.refresh().catch(() => {})
    }
    return result
  }

  /**
   * 外部访问（2.25.0 读侧）的**运行状态**：开关、当前暴露条目数、最近一轮导出的时间与错误、
   * 端点是否在听。设置本身在 `getSettings().external`，这里只答「现在跑成什么样」。
   *
   * 不需要入参 —— 面板拿到就显示，改设置走 `setSettings({ external })`。
   */
  async externalStatus() {
    return this.mirror.status()
  }

  /** 外部来件（2.26.0）：待处理提交 + 每条现算的提案 + 最近报告。只读。 */
  async externalSubmissions() {
    return this.mirror.intake.merger.overview()
  }

  /** 批准一条 `new`：排他写主库 + 补索引。`conflict` / `manual` / `patch` 一律不写，回原因。 */
  async intakeApprove(id) {
    return this.mirror.intake.merger.approve(id)
  }

  /** 拒绝一条：原件留档 `rejected/`（不删），理由进报告与审计。 */
  async intakeReject(id, reason) {
    return this.mirror.intake.merger.reject(id, reason)
  }

  /**
   * 原样读保留名文件（`MEMORY.md` / `session-log.md` / 用户声明的保护名）。
   *
   * **不解析、不重建**：索引与流水是纯文本，面板拿到什么就显示什么。
   */
  async readRaw(name) {
    if (!isReserved(name)) {
      return { ok: false, error: `sage-mem: ${String(name)} is not a reserved file; normal memories use the memory form or readFile` }
    }
    const safe = rawName(name)
    if (!safe) return { ok: false, error: `sage-mem: invalid file name: ${String(name)}` }
    // 保留名同样过闸门：链接 / 硬链接一样能把「读索引 / 读流水」变成读外部文件。
    // ⚠️ 体积**不**在这里判（`limitBytes = 0`）：流水天然比单条记忆大得多，
    // 它有自己的上限（`MAX_RAW_BYTES`，见上面的注释）。
    const full = join(MEMORY_DIR, safe)
    const gate = await inspectMemoryEntry(full, { limitBytes: null })
    if (!gate.ok) throw readReject(gate.code || 'io_error', `sage-mem: refusing to read ${safe}: ${gate.error}`)
    // 读不到就抛（与 readFile 一致）：静默返回空串会让面板显示一份「空的索引」，
    // 用户一存就把真索引顶掉。
    // 2.1.2（Q02）：保留名与普通记忆同一套读快照协议 —— 回 {name, content, revision}。
    return await readSnapshot(full, gate, safe)
  }

  /**
   * 原样写保留名文件：**逐字节照写，绝不重建 frontmatter**。
   *
   * 这就是 2026-09-25 那次 P0 数据丢失事故（表单重建 frontmatter 把 baseline /
   * node_type / originSessionId 全抹掉）的解药：索引与流水只许原样进出。
   *
   * **错误形态**：返回 `{ ok: false, code, error }`，**不抛异常**（名字判据用 `rawName`，因为服务对象就是保留名）。
   *
   * 2.1.2（Q02）：与 `writeFile` 同一套写协议 —— `opts.expectedRevision` 对不上则
   * `{ok:false, code:'stale_revision'}`（索引逐字节不变）；`opts.create` 用于「建立索引骨架」
   * 这类 createIfAbsent 语义（撞名明确报 `already_exists`，绝不覆盖）。
   */
  async writeRaw(name, content, opts) {
    const pre = await prepareWrite({
      name, content, limitBytes: MAX_RAW_BYTES, limitLabel: `${MAX_RAW_BYTES / (1024 * 1024)} MB raw limit`,
      // ⚠️ writeRaw 服务的就是**保留名**，所以名字判据是 `rawName`（它接受索引 / 流水），
      // 不是 `safeName`（那个会把保留名判成非法）。
      isReserved, nameKey, safeName: rawName,
      requireReserved: true,
      dir: MEMORY_DIR,
      inspectEntry: inspectMemoryEntry,
    })
    if (!pre.ok) return pre
    return await writeSnapshot(pre.target, content, pre.gate, opts, { ctx: this.ctx, name: pre.safe, kind: "writeRaw" })
  }
}

markRemote(MemoryGateway, 'listFiles', 'listFiles')
markRemote(MemoryGateway, 'readFile', 'readFile')
markRemote(MemoryGateway, 'writeFile', 'writeFile')
markRemote(MemoryGateway, 'deleteFile', 'deleteFile')
markRemote(MemoryGateway, 'archive', 'archive')
markRemote(MemoryGateway, 'restore', 'restore')
markRemote(MemoryGateway, 'listArchived', 'listArchived')
markRemote(MemoryGateway, 'readArchived', 'readArchived')
markRemote(MemoryGateway, 'writeArchived', 'writeArchived')
markRemote(MemoryGateway, 'deleteArchived', 'deleteArchived')
markRemote(MemoryGateway, 'audit', 'audit')
markRemote(MemoryGateway, 'checkpoints', 'checkpoints')
markRemote(MemoryGateway, 'openMemoryDir', 'openMemoryDir')
markRemote(MemoryGateway, 'checkUpdate', 'checkUpdate')
markRemote(MemoryGateway, 'setLocked', 'setLocked')
markRemote(MemoryGateway, 'archiveCandidates', 'archiveCandidates')
markRemote(MemoryGateway, 'getSettings', 'getSettings')
markRemote(MemoryGateway, 'setSettings', 'setSettings')
// 2.25.0：外部访问读侧的运行状态（第 41 条）。只读、无入参 —— 面板不看账，只看出没出问题。
markRemote(MemoryGateway, 'externalStatus', 'externalStatus')
// 2.26.0：写侧三条 —— 来件总览 / 批准 / 拒绝。批准是唯一能把外来内容写进主库的入口。
markRemote(MemoryGateway, 'externalSubmissions', 'externalSubmissions')
markRemote(MemoryGateway, 'intakeApprove', 'intakeApprove')
markRemote(MemoryGateway, 'intakeReject', 'intakeReject')
markRemote(MemoryGateway, 'readRaw', 'readRaw')
markRemote(MemoryGateway, 'writeRaw', 'writeRaw')
// 1.7.0：注入调试账（只读；开关关着时返回 { enabled: false, records: [] }）
markRemote(MemoryGateway, 'recallDebug', 'recallDebug')

/**
 * 记忆星图（宿主侧）—— 只读扫描记忆目录，把每条记忆解析成一颗「星」。
 * 通过 TypertRemoteService 暴露两个 remote 方法给界面侧：
 *   - starmap.listStars(includeArchived)  全部星（元数据，不含正文）
 *   - starmap.readFile(n)                 单条记忆全文（文件名白名单校验）
 */
export class StarmapGateway extends TypertRemoteService {
  constructor(ctx) { super(ctx, 'starmap') }

  /**
   * @param {boolean} [includeArchived] — 连归档区一起给（默认 false：与从前一样只看活着的星）
   */
  async listStars(includeArchived) {
    const files = await scanStars(this.ctx, includeArchived === true)
    const stars = files.map(f => {
      const meta = parseFrontmatter(f.content)
      const title = extractTitle(f.content)
      const star = {
        file: f.name,
        kind: meta.type || 'special',
        title: title || meta.name || (meta.description ? meta.description.slice(0, 24) : f.name.replace(/\.md$/, '')),
        desc: meta.description || '',
        bytes: f.bytes,
        mtimeMs: f.mtimeMs,
        archived: f.archived === true,
      }
      // 归档留痕只对归档星有意义；活动星连键都不出现（保持与旧形状逐字段相同）。
      if (star.archived) {
        const a = readArchivedMeta(f.content)
        star.archivedAt = a.archivedAt
        star.archivedReason = a.archivedReason
      }
      return star
    })
    return { count: stars.length, stars }
  }

  async readFile(name) {
    // 与 MemoryGateway.readFile 收敛到同一个 safeName：它现在同时排除
    // MEMORY.md 与 session-log.md，且大小写不敏感。
    const safe = safeName(name)
    if (!safe) throw readReject('invalid_name', 'sage-starmap: invalid file name')
    const full = join(MEMORY_DIR, safe)
    // 2026-10-23 审查 R19：面板读原先只过 safeName，与注入链 / 工具读不是同一套闸门。
    // 面板读不进模型上下文，但「同一个名字在不同入口有不同含义」本身就是缺陷面 —— 收口。
    if (await shadowsReserved(full)) {
      throw readReject('reserved', `sage-starmap: refusing to read ${safe}: 这是某个保留名（索引 / 流水）的另一个名字`)
    }
    const gate = await inspectMemoryEntry(full)
    if (!gate.ok) throw readReject(gate.code || 'io_error', `sage-starmap: refusing to read ${safe}: ${gate.error}`)
    const content = await readVerified(full, gate, 'utf8')
    return { name: safe, content }
  }
}

markRemote(StarmapGateway, 'listStars', 'listStars')
markRemote(StarmapGateway, 'readFile', 'readFile')

/**
 * 2.0.0 的裁决入口：冲突队列的「可列、可读、可裁、可撤销」。单独一个 namespace（`conflict`）
 * 不并进 `memory`：这一层会**写用户的记忆文件**，与 memory 的读写正文不是一个权限面。
 *
 * 四条硬约束（`docs/2.0.0-plan.md` §5.5 / §7.3 / §7.6）：① 先写文件、后改记录（反过来会出现
 * 「记录说已裁决、文件没改」的半态，用户再也看不到它）；② `invalidate` 只能写这条记录自己提到的
 * 那一方（`file` / `otherFile`，文件名再过 `safeName` 闸门），防「借裁决入口写任意记忆文件」；
 * ③ 失败一律返回对象、绝不抛，`ok` 只在真的做了报告里那件事时为 true；④ 写路径走宿主
 * `fs.writeText`：版本守卫 + 逐次沙箱策略（收窄到记忆目录），与 autodream 同一口径。
 */
export class ConflictGateway extends TypertRemoteService {
  /**
   * @param {object} ctx
   * @param {(name: string, content: string, opts?: object) => Promise<object>} [writeMemory]
   *   记忆正文的写通道（本类 `MemoryGateway.writeFile`，三条闸门 + 版本守卫都在那边）。
   *   只在 `applyResolution` 的「留远端」分支用到；缺了就回 `unsupported`，绝不自己另写一份。
   */
  constructor(ctx, writeMemory) {
    super(ctx, 'conflict')
    this.writeMemory = typeof writeMemory === 'function' ? writeMemory : null
  }

  /** 解析「这次要标的是哪一方」：只能是记录里的 file 或 otherFile，否则 null。 */
  targetOf(record, requested) {
    const file = typeof requested === 'string' && requested !== '' ? requested : record.file
    if (file !== record.file && file !== record.otherFile) return null
    return file
  }

  /** 列全部记录的**摘要**（不含两份正文：一份记录正文上限 96 KB，列表不该整批搬运）。 */
  async list() {
    const listed = await listConflicts({ stateRoot: STATE_ROOT })
    if (!listed.ok) return { ok: false, code: listed.code, error: listed.error }
    const items = listed.items.map(summarizeConflict)
    return {
      ok: true,
      items,
      broken: [...listed.broken],
      ignored: [...listed.ignored],
      counts: { open: items.filter((i) => i.status === 'open').length, total: items.length },
    }
  }

  /** 读一条完整记录（含两份正文）。 */
  async read(opts) {
    const read = await readConflict(opts?.id, { stateRoot: STATE_ROOT })
    if (!read.ok) return { ok: false, code: read.code, error: read.error }
    return { ok: true, record: read.record, warnings: [...read.warnings] }
  }

  /**
   * 把记录里的一方标为失效：写记忆 frontmatter 的 `invalid_at`（+ 指向另一方的
   * `superseded_by`），**再**把记录改成已裁决。
   *
   * 幂等：同一方重复点，文件不重写（`invalidateMemory` 里判），记录也已 resolved，
   * 直接回原收据。
   */
  async invalidate(opts) {
    const read = await readConflict(opts?.id, { stateRoot: STATE_ROOT })
    if (!read.ok) return { ok: false, code: read.code, error: read.error }
    const record = read.record
    if (record.kind !== 'contradiction') {
      return {
        ok: false,
        code: 'invalid',
        error: '只有矛盾型（contradiction）记录能标失效：写失败型的那份盘上内容仍是现行版本，标失效会把有效记忆藏起来',
      }
    }
    const target = this.targetOf(record, opts?.file)
    if (!target) {
      return { ok: false, code: 'invalid', error: 'file 必须是这条记录里的 file 或 otherFile（不能借裁决入口写别的记忆）' }
    }
    if (record.status !== 'open') {
      if (record.status === 'resolved' && record.decision === 'invalidate' && record.invalidatedFile === target) {
        return {
          ok: true,
          record,
          wrote: { file: target, invalidAt: record.decidedAt || '', version: record.appliedVersion || '' },
        }
      }
      return { ok: false, code: 'invalid_transition', error: '这条记录已经裁决过了；要改判断先撤销，再重新裁决' }
    }

    // 事件时间由这一层给（纯函数不读时钟）：裁决时间就是失效时间 —— 用户此刻决定「从现在起不作数」。
    const invalidAt = new Date().toISOString()
    const otherFile = target === record.file ? record.otherFile : record.file
    const written = await invalidateMemory(
      { ctx: this.ctx, memoryDir: MEMORY_DIR },
      { file: target, invalidAt, supersededBy: otherFile },
    )
    if (!written.ok) return { ok: false, code: written.code, error: written.error }

    const patched = await patchConflict(
      record.id,
      {
        status: 'resolved',
        decision: 'invalidate',
        decidedAt: invalidAt,
        appliedVersion: written.version,
        invalidatedFile: target,
      },
      { stateRoot: STATE_ROOT },
    )
    if (!patched.ok) {
      // 文件已经改了、记录没改成 —— 这个方向是**可重试**的（再点一次幂等，只补记录），
      // 与「记录已裁决、文件没改」相反。如实报失败，别把半态说成成功。
      return {
        ok: false,
        code: patched.code,
        error: `记忆已标失效，但冲突记录状态没更新成功（再点一次即可，写入是幂等的）：${patched.error ?? ''}`,
      }
    }
    return { ok: true, record: patched.record, wrote: { file: written.file, invalidAt, version: written.version } }
  }

  /** 标记「看过、决定不管」：只改记录，不碰记忆文件。 */
  async dismiss(opts) {
    const read = await readConflict(opts?.id, { stateRoot: STATE_ROOT })
    if (!read.ok) return { ok: false, code: read.code, error: read.error }
    // 2.1.8（N02）：已裁决为「标失效」的记录不能直接驳回 —— 记忆上的失效标记还在，
    // 驳回只会让它变成一条没有撤销入口的孤儿标记。要收掉判断请先撤销。
    if (read.record.status === 'resolved' && read.record.decision === 'invalidate') return { ok: false, code: 'invalid_transition', error: '这条记录已裁决为失效且记忆仍带失效标记：先撤销，再决定要不要驳回' }
    // 记录里的 `note` 是冲突的由来（写进记录那一刻的事实），裁决理由**不覆盖**它 ——
    // 覆盖等于把证据改写成结论。
    const patched = await patchConflict(
      read.record.id,
      { status: 'dismissed', decision: 'dismiss', decidedAt: new Date().toISOString() },
      { stateRoot: STATE_ROOT },
    )
    if (!patched.ok) return { ok: false, code: patched.code, error: patched.error }
    return { ok: true, record: patched.record }
  }

  /**
   * 撤销失效：删掉 frontmatter 里那两行，再把记录退回「已驳回」。
   *
   * 状态机不允许回到 `open`（判断理由会丢），所以撤销后的落地状态是 `dismissed` ——
   * 界面文案要说明「已撤销、记忆重新参与注入」，而不是「又变回待裁决」。
   */
  async undo(opts) {
    const read = await readConflict(opts?.id, { stateRoot: STATE_ROOT })
    if (!read.ok) return { ok: false, code: read.code, error: read.error }
    const record = read.record
    if (record.decision !== 'invalidate') {
      return { ok: false, code: 'invalid_transition', error: '这条记录没有标过失效，没有可撤销的标记' }
    }
    const target = record.invalidatedFile || record.file
    const cleared = await undoMemoryInvalidation({ ctx: this.ctx, memoryDir: MEMORY_DIR }, target, record.decidedAt ? { expectedInvalidAt: record.decidedAt, expectedSupersededBy: target === record.file ? record.otherFile : record.file } : undefined)
    if (!cleared.ok) return { ok: false, code: cleared.code, error: cleared.error }

    const patched = await patchConflict(
      record.id,
      { status: 'dismissed', decision: '', decidedAt: '', appliedVersion: '', invalidatedFile: '' },
      { stateRoot: STATE_ROOT },
    )
    if (!patched.ok) {
      return {
        ok: false,
        code: patched.code,
        error: `失效标记已撤销，但冲突记录状态没更新成功（再点一次即可，写入是幂等的）：${patched.error ?? ''}`,
      }
    }
    return { ok: true, record: patched.record, cleared: { file: cleared.file } }
  }

  /**
   * 删掉一条记录（清理；不动记忆文件本身）。危险动作，两段式确认在界面侧。
   *
   * ⚠️ 方法名**不能叫 `remove`**：DSH 的客户端 RemoteNamespaceService 是 Cordis Service 的
   * 子类，`remove` 在它的原型上已被占用 —— 客户端声明同名方法会在 mountContribution 的
   * `assertMethodAvailable` 直接抛错，**整个 client 插件 activate 失败**（不是单个按钮失效）。
   * 2026-10-27 真机复现（`client api: method "conflict/remove" conflicts with its namespace service`）。
   * 所以两端统一用 `removeRecord`，id 也一起改；契约不承诺 remote 方法名（契约 §7），
   * 这条改名不影响对外承诺。
   */
  async removeRecord(opts) {
    // 2.1.8（N02）：删掉一条「记忆仍标着失效」的记录等于删掉撤销入口 —— 标记就永久留在了
    // 用户文件里。先撤销、再删记录。读不出来（坏记录）时照旧允许删：那是清理坏数据的出路。
    const cur = await readConflict(opts?.id, { stateRoot: STATE_ROOT })
    if (cur.ok && cur.record.status === 'resolved' && cur.record.decision === 'invalidate') return { ok: false, code: 'invalid_transition', error: '这条记录的记忆仍标着失效：先撤销（撤销会清掉标记）再删记录' }
    const removed = await removeConflict(opts?.id, { stateRoot: STATE_ROOT })
    if (!removed.ok) return { ok: false, code: removed.code, error: removed.error }
    return { ok: true }
  }

  /**
   * 3.0.0：裁决一条**跨设备**冲突（`docs/3.0.0-arbitration-ui.md` §3.4）。
   *
   * 三条出路，判据是「保留哪一份」（不是「操作谁」）：
   *   - `local`  —— 保本地那份，把本地正文推到远端（远端在这期间又变过就 STALE，一个字不写）
   *   - `remote` —— 保远端那份，把远端正文写回本地（带 `expectedRevision`，本地被改过就拒）
   *   - `manual` —— 人自己改，插件一个字节都不写
   *
   * 这一层只做三件事：把 id / choice 收成字符串、把**写盘通道**注进去、把回来的收据补齐成
   * 结果 schema 的形状。判断全在 `lib/sync/resolve.js`（状态机、基线、上行协议都在那里，
   * 单测 `test/sync-arbitration-test.mjs` 逐条守着）—— 这里再判一遍就是第二个真相源。
   *
   * 失败**不抛**：`{ ok:false, code, error }` 与其余六条同一种回执风格。同时六个「回声」字段
   * （choice / wrote / baseUpdated / status / recordId）一个都不省 —— 结果 schema 里它们必填，
   * 而界面要靠 `wrote` 说清「已经写到远端了，只是记录没改成」这种半态，不能在传输层被 strip。
   */
  async applyResolution(opts) {
    const id = typeof opts?.id === 'string' ? opts.id : ''
    const choice = String(opts?.choice ?? '')
    let res
    try {
      res = await resolveSyncConflict({
        id,
        choice,
        memoryDir: MEMORY_DIR,
        stateRoot: STATE_ROOT,
        // 拿不到写通道时**照样调**：resolve 会把 `remote` 这一支判成 `unsupported`，
        // 而 `local` / `manual` 不需要它（少一条通道不该让另外两条路也走不通）。
        deps: { writeMemory: this.writeMemory ?? undefined },
      })
    } catch (err) {
      return {
        ok: false,
        code: 'sync_failed',
        error: `错误：sync_failed — ${err?.message ?? err}`,
        choice,
        wrote: 'none',
        baseUpdated: false,
        status: '',
        recordId: id,
      }
    }
    const receipt = {
      ok: res?.ok === true,
      choice: String(res?.choice ?? choice),
      // 只有 resolve 明确说过的那两个值才算「写成了」；其余一律 `none`（不猜）。
      wrote: res?.wrote === 'remote' || res?.wrote === 'local' ? res.wrote : 'none',
      baseUpdated: res?.baseUpdated === true,
      status: String(res?.status ?? ''),
      recordId: String(res?.recordId ?? id),
    }
    // 基线写不进去是**部分成功**：文件已经写成，所以 baseError 与 code / error 分开报。
    if (res?.baseError) receipt.baseError = String(res.baseError)
    if (!receipt.ok) {
      receipt.code = String(res?.code ?? 'sync_failed')
      receipt.error = String(res?.error ?? `错误：${receipt.code} — 裁决没有完成`)
    }
    return receipt
  }
}

markRemote(ConflictGateway, 'list', 'list')
markRemote(ConflictGateway, 'read', 'read')
markRemote(ConflictGateway, 'invalidate', 'invalidate')
markRemote(ConflictGateway, 'dismiss', 'dismiss')
markRemote(ConflictGateway, 'undo', 'undo')
markRemote(ConflictGateway, 'removeRecord', 'removeRecord')
markRemote(ConflictGateway, 'applyResolution', 'applyResolution')

// 2.1.8（N02）：裁决入口整段按冲突 id 串行（第二方进队后重新读状态；理由见 util.js 的 serializeByKey）。
// 3.0.0 的 `applyResolution` 一并纳入：它同样「先读记录、再写文件、再改记录」，
// 两次并发点击若各自读到 open，就会各写一次正文（远端那一条甚至会被推两次）。
serializeByKey(ConflictGateway, ['invalidate', 'dismiss', 'undo', 'removeRecord', 'applyResolution'])

/**
 * 3.1.0：跨设备同步的面板面（`sync.*`）。业务全在 `lib/sync/`，这一层只做三件事：
 * 把参数收成字符串、把**设置的兜底**接上、把回来的收据补齐成结果 schema 的形状
 * （`runSyncAction` 的 `invalid` 分支不带 action/applied/report，`gateVerdict` 的
 * deviceId 可能是 null —— schema 不该替下游造值，归一化就落在这里）。
 */
export class SyncGateway extends TypertRemoteService {
  constructor(ctx) {
    super(ctx, 'sync')
  }

  /**
   * 设备候选（`tailscale status --json`）。`listDevices` 自己**不抛** ——
   * 没装 / 没登录 / JSON 坏都是值（`available:false` + 一句人话）。这里的 catch
   * 兜的是它之外的意外：面板拿到 `ok:false` 就知道该看日志，而不是去手打 host。
   */
  async devices() {
    try {
      const { available, devices, reason } = await listDevices()
      return { ok: true, available, devices, ...(typeof reason === 'string' && reason !== '' ? { reason } : {}) }
    } catch (err) {
      return { ok: false, available: false, devices: [], code: 'sync_failed', error: `错误：sync_failed — ${err?.message ?? err}` }
    }
  }

  /**
   * 一次同步动作。`host` / `remotePath` 的兜底顺序与工具面（`lib/tools/sync-tool.js`）一致：
   * **传了就用传的**（去空白后非空），否则读设置里「外部访问 → 跨设备」那两项。
   * 面板平时不传，只有用户临时改了没保存时才传 —— 所以这里不能反过来（设置优先）。
   */
  async run(opts) {
    const action = String(opts?.action ?? '')
    const configured = await readSyncSettings().catch(() => ({ sync: { host: '', remotePath: '' } }))
    const host = String(opts?.host ?? '').trim() || configured.sync.host
    const remotePath = String(opts?.remotePath ?? '').trim() || configured.sync.remotePath

    let out
    try {
      out = await runSyncAction({
        action,
        host,
        remotePath,
        apply: opts?.apply === true,
        confirm: opts?.confirm === true,
        memoryDir: MEMORY_DIR,
        stateRoot: STATE_ROOT,
      })
    } catch (err) {
      out = { ok: false, code: 'sync_failed', error: `错误：sync_failed — ${err?.message ?? err}` }
    }

    const gate = out?.gate
    return {
      ok: out?.ok === true,
      action: typeof out?.action === 'string' && out.action !== '' ? out.action : action,
      applied: out?.applied === true,
      report: typeof out?.report === 'string' ? out.report : '',
      ...(gate !== null && typeof gate === 'object'
        ? {
            gate: {
              allow: gate.allow === true,
              reason: String(gate.reason ?? ''),
              needConfirm: gate.needConfirm === true,
              deviceId: String(gate.deviceId ?? ''),
              deviceLabel: String(gate.deviceLabel ?? ''),
            },
          }
        : {}),
      // `code` / `error` 只在是字符串时才带上。**不用 `typeof x === 'string'` 的字面写法**：
      // `test/code-registry-test.mjs` 的第二个模式会把 `.code === '<任意文本>'` 当成
      // 「用了这个业务码」，于是 `'string'` 会被报成未登记的码（3.1.0 真踩过一次）。
      ...(textOf(out?.code) ? { code: out.code } : {}),
      ...(textOf(out?.error) ? { error: out.error } : {}),
    }
  }
}

markRemote(SyncGateway, 'devices', 'devices')
markRemote(SyncGateway, 'run', 'run')

/**
 * autodream 的 remote 面：设置页「自动做梦」标签页唯一的数据通道。
 *
 * 这一层刻意很薄——全部判断（门控、模式、白名单）都在 AutodreamEngine 里，
 * 这里只负责把 ctx 里的引擎接到 typert 的调用表上。想看行为就读 autodream.js。
 */
export class AutodreamGateway extends TypertRemoteService {
  constructor(ctx, engine) {
    super(ctx, 'autodream')
    this.engine = engine
  }

  /** 配置 + 状态 + 路径 + 默认值（设置面板一次拿全）。 */
  async getConfig() {
    return this.engine.getConfig()
  }

  /** 改配置（补丁式）。 */
  async setConfig(patch) {
    return this.engine.setConfig(patch)
  }

  /** 轮询用：是否在跑、跑到哪一步、上次结果。 */
  async status() {
    return this.engine.status()
  }

  /**
   * 手动跑一趟。设置页的「立即整理」走这里。
   *
   * force 默认为 true —— 人点了按钮，就不该再被「还没到 24 小时」挡回来。
   *
   * **故意不 await**：一趟 autodream 可能跑几分钟（多轮模型调用 + 工具），
   * remote 调用挂在那儿等会直接撞上前端超时，界面上表现为「点了没反应」。
   * 所以这里只负责点火，进度与结果都从 status() 轮询 —— run() 自己会把
   * lastResult 落盘，界面刷新几次就能看到。
   */
  async runNow(opts) {
    if (this.engine.running) return { ok: false, error: '已有一趟 autodream 在跑' }
    const reason = typeof opts?.reason === 'string' && opts.reason.trim() ? opts.reason.trim().slice(0, 120) : '设置页手动触发'
    this.engine.run({ reason, force: true }).catch(() => {})
    return { ok: true }
  }

  /** 历史报告列表。 */
  async listReports() {
    return this.engine.listReports()
  }

  /** 读一份报告全文。 */
  async readReport(name) {
    return this.engine.readReport(name)
  }

  /** 已有快照（面板显示「可回退到哪一份」）。 */
  async listSnapshots() {
    return this.engine.listSnapshots()
  }

  /** 运行记录列表（面板的「整理声明」区）。 */
  async listRuns(opts) {
    return this.engine.listRuns(opts?.limit)
  }

  /** 读某次运行的完整整理声明（人读 markdown + 机读 manifest）。 */
  async readDeclaration(opts) {
    return this.engine.readDeclaration(opts?.runId)
  }

  /**
   * 回滚到某个回滚点。
   *
   * 与 runNow 相反，这里**必须 await**：回滚是几十毫秒级的文件操作，
   * 而「点完按钮不知道到底滚没滚」正是回滚这种动作最不能接受的体验。
   */
  async rollback(opts) {
    return this.engine.rollback({ snapshotId: opts?.snapshotId, scope: opts?.scope })
  }

  /** 可选的整理模型路线（设置面板的模型下拉）。 */
  async listModels() {
    return this.engine.listModels()
  }
}

markRemote(AutodreamGateway, 'getConfig', 'getConfig')
markRemote(AutodreamGateway, 'setConfig', 'setConfig')
markRemote(AutodreamGateway, 'status', 'status')
markRemote(AutodreamGateway, 'runNow', 'runNow')
markRemote(AutodreamGateway, 'listReports', 'listReports')
markRemote(AutodreamGateway, 'readReport', 'readReport')
markRemote(AutodreamGateway, 'listSnapshots', 'listSnapshots')
markRemote(AutodreamGateway, 'listRuns', 'listRuns')
markRemote(AutodreamGateway, 'readDeclaration', 'readDeclaration')
markRemote(AutodreamGateway, 'rollback', 'rollback')
markRemote(AutodreamGateway, 'listModels', 'listModels')

export default MemoryGateway

/**
 * **仅供测试**的只读出口（内容物在 `memory/testables.js`，2.33.x 搬走）。
 *
 * 组合根保留这一次转发的原因只有一个：**导出名不能变** —— `test/inject-test.mjs` /
 * `test/retrieval-test.mjs` / `test/memory-tools-test.mjs` / `test/archive-test.mjs` 四个套件
 * 从这里取 `__testables`。搬内容（顺带还回 `./memory/retrieval.js` 那条 import）与改名是两件事。
 *
 * 它露出来的是 frontmatter 解析 / 双字打分 / 名额裁剪这些**纯函数**，为的是能写断言，
 * 不是给外部用的 API，别依赖。
 */
export { testables as __testables } from './memory/testables.js'
