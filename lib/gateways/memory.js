/**
 * MemoryGateway：sage-mem 的组合根主体（constructor 内装配注入链、挂载各面），
 * 并承担 memory.* 25 个 remote 方法。
 *
 * 阶段 3 从 lib/index.js 整段迁入 lib/gateways/memory.js —— 方法体、文案、顺序原样保留；
 * lib/index.js 只留薄装配根（静态 import 五个 Gateway 以执行 markRemote 副作用）。
 */
import { AutodreamEngine, auditMemoryDir } from '../autodream.js'
import { MAX_FILE_BYTES, MEMORY_DIR, RESERVED_FILES, SESSIONS_ROOT, STATE_ROOT } from '../memory/config.js'
import { isReserved, nameKey, safeName } from '../memory/naming.js'
import { MEMORY_ARCHIVE_DIR, addArchiveMeta, inspectDir, inspectMemoryEntry, readArchivedMeta, readVerified, listMemoryFiles, scanCheckpointOpen, shadowsReserved } from '../memory/scan.js'
import { deleteMemoryFile, prepareWrite, readSnapshot, writeSnapshot } from '../memory/write-protocol.js'
import { archiveMemory, deleteArchivedMemory, listArchivedMemory, restoreMemory } from '../memory/archive.js'
import { listArchiveCandidates } from '../memory/access.js'
import { setLockedInMemoryDir } from '../memory/lock.js'
import { openMemoryFolder } from '../memory/open-folder.js'
import { TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { join } from 'node:path'
import { checkUpdate as checkUpdateImpl } from '../update.js'
import { autodreamConfigSnapshot, applySettingsPatch, MAX_RAW_BYTES, rawName, readExternalSettings, readSettingsSnapshot } from '../settings.js'
import { createRecallInjector, createSessionInjectState, readRecallDebug } from '../recall/index.js'
import { mountAutodream, mountHygiene, mountMemoryTools, mountMirror, mountObserve, mountPreCompact, mountTimelineNudge, mountWriteGate } from '../assembly/index.js'
import { ensureLocalInstance } from '../sync/instance.js'
import { StarmapGateway } from './starmap.js'
import { ConflictGateway } from './conflict.js'
import { SyncGateway } from './sync.js'
import { AutodreamGateway } from './autodream.js'
import { markRemote, readReject } from './mark-remote.js'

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
    // 设置读不出来不该让列表整个失败：退化成「一条都不在白名单里」，面板仍能显示文件。
    // memory 层不 import settings —— external 由组合根读好、注入给 listMemoryFiles。
    const externalRead = await readExternalSettings().catch(() => ({ external: null, diagnostics: [] }))
    const external = externalRead && externalRead.external ? externalRead.external : null
    return listMemoryFiles(this.ctx, MEMORY_DIR, { external })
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
    // memory 层不 import settings：阈值读取器由组合根注入（缺了会显式抛错）。
    return await listArchiveCandidates(this.ctx, { readAutodreamConfig: autodreamConfigSnapshot })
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
