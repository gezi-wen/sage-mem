/**
 * sage-mem 记忆层 —— 访问台账 + 自动归档候选。
 *
 * 台账 = `<状态根>/access.json`：`{ "<文件名>": <最近一次被注入的毫秒时间戳> }`。
 *
 * ⚠️ **只写状态目录，绝不往记忆文件里写 `last_accessed`。** 往记忆文件写等于在读路径上
 * 写盘：只读模式、并发、mtime 抖动全会出问题 —— 而读路径必须无副作用。
 *
 * 它同时是「自动归档」那个 N 天阈值**唯一**的数据来源：没有台账，「多久没被用过」只能
 * 看 frontmatter 的 updated 或文件 mtime，而这两个都不等于「没被用过」（手改一个字就刷新）。
 *
 * 候选计算是**纯确定性**的：不调模型、不看语义，只看「距上次被注入多少天」。
 */

import { MEMORY_DIR, STATE_ROOT } from './config.js'
import { ARCHIVE_DIR_NAME, scanMemoryFiles } from './scan.js'
import { readLockState } from './lock.js'
import { isMemoryEntry } from './naming.js'
import { parseFrontmatter } from './frontmatter.js'
import { createWriteQueue, warnLog, writeFileAtomic } from './util.js'
import { mkdir, readFile, readdir, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { nameKey } from './naming.js'
import { createFileLease } from '../shared/file-lease.js'

/** 台账文件：状态根下，与记忆文件分开。**用默认记忆目录时**就是它。 */
export const ACCESS_LEDGER_FILE = join(STATE_ROOT, 'access.json')

/**
 * 某个记忆目录**对应**的台账文件路径。
 *
 * ⚠️ 为什么不能写死成模块常量：`flushAccess(memoryDir)` 是「一边按那个目录回收死键、
 * 一边把结果写回台账」。若台账路径固定，就会出现**扫描 A 目录、把结果写进 B 台账** ——
 * A 里不存在的名字在 B 台账里全被判成死键删掉。
 *
 * 这不是假想：2026-10-15 实测到一个用**临时**记忆目录跑的测试，因此把用户的**真实**台账
 * 冲成了它的夹具文件名（`access.json` 从百来条真实记忆变成两条 `a.md` / `b.md`），
 * 而自动归档阈值唯一的数据来源就是这份台账。
 *
 * 用默认目录时仍走 `STATE_ROOT`（尊重 `SAGE_MEM_STATE_DIR` 覆写）；传了别的目录，
 * 台账就跟着那个目录走（`<它的上一层>/.sage-mem/access.json`）。
 */
export function ledgerFileFor(memoryDir = MEMORY_DIR) {
  if (!memoryDir || memoryDir === MEMORY_DIR) return ACCESS_LEDGER_FILE
  return join(dirname(memoryDir), '.sage-mem', 'access.json')
}

/** 落盘格式版本。v1 是 `{ "文件.md": 时间戳 }`；v2 是 `{ v:2, files: { "文件.md": {...} } }`。 */
export const ACCESS_SCHEMA_VERSION = 2

/**
 * 台账条目归一：**v1 的裸数字与 v2 的对象都要吃**。
 *
 * 为什么读端必须兼容两代：台账是磁盘上的既有数据，用户升级插件时它就在那儿。
 * 「只认新格式」等于把老用户的台账当成损坏数据丢掉 —— 而它是自动归档阈值唯一的数据源。
 * 旧格式的裸数字语义是「最近一次被注入」，正好对应 v2 的 `injected`。
 */
export function ledgerEntry(value) {
  if (Number.isFinite(value)) return { injected: value, read: 0, readRev: '' }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return {
      injected: Number.isFinite(value.injected) ? value.injected : 0,
      // `read` / `readRev` 是 0.9.18 才有的字段：**只记不参与排序**（决定 D3）。
      read: Number.isFinite(value.read) ? value.read : 0,
      readRev: typeof value.readRev === 'string' ? value.readRev : '',
    }
  }
  return { injected: 0, read: 0, readRev: '' }
}

/** 条目里「最近一次被注入」的时间戳（0 = 没有）。`idleDays` 与归档候选都走它。 */
export function injectedAt(value) {
  const e = ledgerEntry(value)
  return e.injected > 0 ? e.injected : null
}

/** 落盘节流：内存先累计，最多每 30 秒写一次盘。 */
export const ACCESS_FLUSH_INTERVAL_MS = 30 * 1000

/** 状态短租约：临界区只含一份小 JSON 的读改写。 */
const STATE_LEASE_STALE_MS = 5000
const STATE_LEASE_WAIT_MS = 2000

function stateLeaseFor(ledgerFile) {
  return createFileLease({
    lockPath: join(dirname(ledgerFile), 'write.lock'),
    staleMs: STATE_LEASE_STALE_MS,
    waitMs: STATE_LEASE_WAIT_MS,
    meta: () => ({ purpose: 'access-ledger' }),
  })
}

/**
 * 开了才出声：台账写不进去是**静默降级**，没有这个开关就查不出「为什么阈值算不准」。
 *
 * 2.2.1：**每次现读**，不做模块级常量 —— 常量在「运行中打开开关」和「测试用 query 重载模块」
 * 两种场景都会停在旧值（`recall/debug.js` 的头注记过同一个坑，那里也是现读）。
 */
const debugEnabled = () => process.env.SAGE_MEM_DEBUG === '1'

/** 「永不自动归档」的类型：feedback 是用户给的做事方式，退役它等于把人的交代扔掉。 */
export const NEVER_ARCHIVE_TYPES = new Set(['feedback'])

/**
 * 台账写的**进程内串行队列**（与索引 `MEMORY.md`、锁表共用 `util.js` 里那一份实现）。
 *
 * 为什么必须有（2026-10-12 复审复核点出，与 R07 同源）：`flushAccess` 是
 * 「读整份台账 → 合并增量 → 整体覆盖」。两个 flush 撞上时两边都读到旧盘、各自覆盖，
 * 后写的那个把先写的**时间戳**冲掉 —— 而 `pending` 在写盘前就清空了，那批时间戳
 * 无处可回。后果不是丢一条计时，而是 `idleDays` 变小甚至回落到 `updated/mtime`，
 * 让**自动归档阈值算错**（本来不该进候选的记忆提前进候选）。
 *
 * 撞车是真实存在的：30 秒 debounce 定时器到点、与「autodream 运行前强制 flush」同时发生。
 */
const enqueueFlush = createWriteQueue()

/** 内存累计（尚未落盘）：文件名 → 各字段的增量（见 `record` 的合并语义）。 */
let pending = new Map()
let flushTimer = null
let leaseRetryTimer = null
let lastFlushAt = 0

/** 抢不到租约是正常竞争，不走 scheduleFlush（那会因 lastFlushAt 未前进而立即重入）。 */
function scheduleLeaseRetry() {
  if (leaseRetryTimer) return
  leaseRetryTimer = setTimeout(() => {
    leaseRetryTimer = null
    flushAccess().catch(() => {})
  }, 1000 + Math.floor(Math.random() * 2000))
  if (typeof leaseRetryTimer.unref === 'function') leaseRetryTimer.unref()
}

/**
 * 把一条增量并进已有条目 —— **合并语义只有这一份**。
 *
 * `injected` / `read` 取**较晚**的（它们是「最近一次」）；`readRev` 跟着 `read` 走
 * （谁把 `read` 推新，就用谁那份 revision）。
 *
 * 为什么单独一个函数：这套语义原先在四处各写一遍（内存累计、落盘合并、写失败重排队、
 * 读盘归一）。四处少一处就会让同一个键在不同环节得到不同答案，而台账是自动归档阈值
 * **唯一**的数据源 —— 那类偏差不会抛错，只会让某条记忆的闲置天数悄悄算错。
 */
function mergePatch(cur, patch) {
  const read = Math.max(cur.read ?? 0, patch.read ?? 0)
  return {
    injected: Math.max(cur.injected ?? 0, patch.injected ?? 0),
    read,
    readRev: read > 0 && read === (patch.read ?? 0) && patch.readRev ? patch.readRev : (cur.readRev ?? ''),
  }
}

/**
 * 把一次观测并进内存增量表。
 *
 * 为什么是「增量」而不是「整条时间戳」：v2 有四个字段，同一批里可能先记注入、再记读取。
 * 直接 `set(name, at)` 会让后写的把先写的**冲掉** —— 那正是旧版台账丢计时的那类问题。
 *
 * ⚠️ **键一律走 `nameKey`**（`memory/naming.js` 的唯一名字基准），不存调用方给的原文。
 * 存原文会有两个后果，都不是崩溃而是**静默失配**：
 *   - `MEMORY.MD` 与 `memory.md` 会各占一个键，而读侧（`reconcile` / `idleDays`）只会去查
 *     其中一个 —— 名字带大写的那条记忆就永远「没被用过」；
 *   - 键可能带目录成分（`../MEMORY.md`），而回收死键那一步是
 *     `stat(join(memoryDir, key))` —— 那等于让一个外部字符串决定 stat 的目标。
 * 两者都由 `nameKey` 的 `basename(...).toLowerCase()` 一并挡住。
 */
function record(name, patch) {
  if (typeof name !== 'string' || !name) return
  const key = nameKey(name)
  if (!key) return
  pending.set(key, mergePatch(pending.get(key) ?? {}, patch))
  scheduleFlush()
}

/**
 * 记一次「这些文件真的被注入了」。
 *
 * 只进内存，落盘交给节流器 —— 注入链每步都跑，每步落盘就是拿读路径的稳定性换数据。
 * **同步、绝不抛**：台账是观测数据，它的问题不许升级成「记忆不再注入」。
 */
export function recordAccess(names, at = Date.now()) {
  for (const n of names ?? []) record(n, { injected: at })
}

/**
 * 记一次「模型**主动**读了这份记忆」。
 *
 * 与 `recordAccess`（被动注入）**分开记**，是这个版本的重点：主动读取只说明模型**选了**它，
 * 不等于内容有用、更不等于内容正确。两者混成一个「热度」就再也分不开了（决定 D3 的另一半）。
 */
export function recordRead(name, revision, at = Date.now()) {
  record(name, { read: at, readRev: typeof revision === 'string' ? revision : '' })
}

function scheduleFlush() {
  if (flushTimer) return
  const wait = Math.max(0, ACCESS_FLUSH_INTERVAL_MS - (Date.now() - lastFlushAt))
  flushTimer = setTimeout(() => {
    flushTimer = null
    flushAccess().catch(() => {})
  }, wait)
  // 不阻止进程退出：这只是「顺带记一笔」的台账。
  if (typeof flushTimer.unref === 'function') flushTimer.unref()
}

/**
 * 读盘上的台账，**归一成一种形状**：`{ 文件名 → {injected, read, readRev} }`。
 *
 * 读不到 / JSON 坏 / 不是对象 / 两代格式都不是 → 一律当空台账（降级成「不知道」，
 * 而不是把已有数据判成损坏丢掉 —— 它是自动归档阈值唯一的数据源）。
 * v1 的裸数字（= 被注入时间）由 `ledgerEntry` 升成 v2 条目，调用方不必分代。
 */
export async function readAccessLedger(file = ACCESS_LEDGER_FILE) {
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    // v2 = `{ v:2, files:{…} }`；v1 = 裸映射 `{ "文件.md": 时间戳 }`。
    const src = parsed.v === ACCESS_SCHEMA_VERSION && parsed.files && typeof parsed.files === 'object' && !Array.isArray(parsed.files)
      ? parsed.files
      : parsed
    const out = {}
    for (const [k, v] of Object.entries(src)) {
      if (typeof k !== 'string' || !k) continue
      if (!Number.isFinite(v) && !(v && typeof v === 'object' && !Array.isArray(v))) continue
      /**
       * 键也归一（`nameKey`）—— 台账在磁盘上是**既有数据**，里面可能存着 `Project_X.md`
       * 这种写法，也可能被人手改出带路径的键。返回原文会让它在内存里与写侧的新键并成两份，
       * 而查侧只认其中一份（症状：那条记忆的闲置天数回落成 mtime）。
       * 两条键撞到同一个 nameKey 时按同一套合并语义并成一条，不丢更晚的时间戳。
       */
      const key = nameKey(k)
      if (!key) continue
      const entry = ledgerEntry(v)
      out[key] = out[key] ? mergePatch(out[key], entry) : entry
    }
    return out
  } catch {
    return {}
  }
}

/**
 * 当前**真实存在**的记忆文件名（根目录 + `archive/`）。
 *
 * 归档区的名字要算：归档的记忆将来可能被恢复，它「上次被注入」的时间仍然有意义。
 * 返回 `null` = 「这次扫不动」→ 调用方**保留全部键**，绝不把一次读盘失败当成
 * 「文件都没了」而清空台账。
 *
 * 两类 ENOENT 必须分开看：**`archive/` 的 ENOENT 是正常状态**（没人归档前它一直不存在），
 * 而**记忆根目录的 ENOENT 不是** —— 那说明这个路径根本不是记忆目录，按「空」回收就是
 * 一次静默的数据清空。详见下面的注释。
 */
async function currentMemoryNames(memoryDir) {
  const out = new Set()
  let unknown = false
  const collect = async (dir) => {
    const entries = await readdir(dir, { withFileTypes: true })
    // 键按 `nameKey` 归一（与 `record` 写进去的键同一基准）：台账的键是小写规范形，
    // 而磁盘上的名字可能带大写（`Project_X.md`）。拿原文去比对会让这类键在大小写敏感的卷上
    // 每一轮 flush 都被判成死键删掉 —— 计时就这么没了，且没有任何信号。
    for (const e of entries) if (e.isFile() && isMemoryEntry(e.name)) out.add(nameKey(e.name))
  }
  // 记忆根目录：**任何**读失败（含 ENOENT）都算「不知道」。
  // 根目录不存在不等于「记忆都没了」，而是「这个路径根本不是记忆目录」——参数传错、
  // 盘没挂上、目录被挪走。这时按「空」回收就是一次**静默的数据清空**：idleDays 会全体
  // 回落到 updated/mtime，自动归档阈值从此算错，而且没有任何信号。
  // 宁可留死键（下轮真扫到时自然会清），不可误清。
  try {
    await collect(memoryDir)
  } catch {
    unknown = true
  }
  // 归档区：ENOENT 是**正常状态**（没人归档前这个目录一直不存在）→ 算空；
  // 其余读失败（权限、盘掉线、父路径不是目录）保留全部键。
  try {
    await collect(join(memoryDir, ARCHIVE_DIR_NAME))
  } catch (err) {
    if (err?.code !== 'ENOENT') unknown = true
  }
  return unknown ? null : out
}

/**
 * 把内存里的增量并到盘上（合并写：同一文件只留最新时间戳），**落盘前顺手回收死键**。
 *
 * 台账没有别的回收物：记忆被归档 / 改名 / 删除之后，它再也不会被注入，那条时间戳
 * 就永远烂在盘上 —— autodream 的状态有 pruneSnapshots，台账也得有对应物。
 * 回收**只跟着真正的写盘一起做**（batch 非空）：一次纯粹的强刷不该去动一个没必要
 * 动的文件，也避免「拿着别的记忆目录来刷」时误清。
 *
 * **强制 flush 的时机**：每次 autodream 运行前 —— 否则「这趟整理看到的台账」可能落后
 * 若干步注入，阈值就会算偏。失败时把这一批放回内存，下次还有机会。
 *
 * @param {string} [memoryDir] — 记忆根目录（引擎必须传自己的，不许拿模块常量：它可能是别的目录）
 */
export async function flushAccess(memoryDir = MEMORY_DIR) {
  if (pending.size === 0) return { ok: true, written: 0 }
  // 真正的读-改-写排进串行队列：两个 flush 不许同时拿着旧盘各自覆盖。
  return enqueueFlush(() => flushAccessLocked(memoryDir))
}

/** 队列内的实现（**不许**再调用 `flushAccess`，那会自己等自己）。 */
async function flushAccessLocked(memoryDir) {
  // 排队期间可能已经被前一个任务刷掉了。
  if (pending.size === 0) return { ok: true, written: 0 }
  const file = ledgerFileFor(memoryDir)
  // 目录扫描放在锁外：它可能耗时，而租约只该覆盖「一份小 JSON 的读改写」。
  const alive = await currentMemoryNames(memoryDir)
  const lease = stateLeaseFor(file)
  const got = await lease.acquire()
  if (!got.ok) {
    scheduleLeaseRetry()
    return { ok: false, code: 'lock_busy', error: got.reason ?? 'state lease busy' }
  }

  let batch = null
  try {
    // 等到锁之后才摘 batch：抢锁失败时 pending 根本没被碰过。
    if (pending.size === 0) return { ok: true, written: 0 }
    batch = pending
    pending = new Map()
    const onDisk = await readAccessLedger(file)
    // 逐字段合并（`readAccessLedger` 已经归一成 v2 条目、键也已按 nameKey 归一，不用再分代）。
    // 语义与内存里的 `record` 一致：时间戳取较晚、`readRev` 跟 `read` 走 —— 同一套 `mergePatch`。
    for (const [name, patch] of batch) {
      const cur = onDisk[name] ?? { injected: 0, read: 0, readRev: '' }
      onDisk[name] = mergePatch(cur, patch)
    }
    if (alive) {
      for (const key of Object.keys(onDisk)) {
        if (alive.has(key)) continue
        // alive 是抢锁前的快照：这期间别的实例可能刚建了同名文件。持锁后再按单文件
        // 确认一次（根目录 + archive/），存在就保留，不存在才回收。
        const exists = await stat(join(memoryDir, key)).then(
          () => true,
          (err) => err?.code !== 'ENOENT',
        ) || await stat(join(memoryDir, ARCHIVE_DIR_NAME, key)).then(
          () => true,
          (err) => err?.code !== 'ENOENT',
        )
        if (!exists) delete onDisk[key]
      }
    }
    // 状态目录是插件自己的地盘，缺了可以建（autodream 的配置也存在这儿）。
    await mkdir(dirname(file), { recursive: true })
    await writeFileAtomic(file, JSON.stringify({ v: ACCESS_SCHEMA_VERSION, files: onDisk }, null, 2))
    lastFlushAt = Date.now()
    return { ok: true, written: batch.size, reclaimed: alive ? true : false }
  } catch (err) {
    // 放回内存时**逐字段并回去**，不能整条覆盖 —— 否则失败重试会把期间新攒的字段冲掉。
    for (const [name, patch] of batch ?? []) {
      pending.set(name, mergePatch(pending.get(name) ?? {}, patch))
    }
    if (debugEnabled()) console.warn(`sage-mem: access ledger flush failed: ${err?.message ?? err}`)
    return { ok: false, error: err?.message ?? String(err) }
  } finally {
    const released = await lease.release(got.token)
    if (!released.ok && debugEnabled()) {
      console.warn(`sage-mem: release access state lease failed: ${released.reason ?? released.code}`)
    }
  }
}

/** 清掉内存里没落盘的增量（只给测试用：一次进程里想从头验节流）。 */
export function __resetAccessPendingForTest() {
  pending = new Map()
  flushTimer = null
  if (leaseRetryTimer) clearTimeout(leaseRetryTimer)
  leaseRetryTimer = null
  lastFlushAt = 0
}

/** 一条记忆的类型：frontmatter 的 `type` 优先，回落文件名前缀（`project_x.md` → `project`）。 */
export function fileType(f) {
  const fromMeta = f?.content ? parseFrontmatter(f.content).type : ''
  return String(fromMeta || f?.type || f?.file || '').split('_')[0].toLowerCase()
}

/**
 * 一条记忆「多久没被注入」（整数天；null = 无从判断）。
 *
 * 顺序不能反：**台账 → frontmatter 的 updated → 文件 mtime**。台账是「真的被用过」的
 * 唯一证据；updated 是「人写过」；mtime 只是「文件被动过」——复制、checkout、备份还原
 * 都会把它整批改掉。
 */
export function idleDays(f, ledger = {}, now = Date.now()) {
  // 走 `injectedAt` 而不是直接读值：手写的 v1 台账（裸数字）与 v2 条目都能收，
  // 调用方不必分代 —— 归档候选的计算不该因为台账升了一代就整体失效。
  // 查表按 `nameKey`：台账的键是那个基准（见 `record`），这里拿原文查会漏掉名字带大写的条目，
  // 于是它的闲置天数悄悄回落到 updated / mtime —— 自动归档阈值就此算错。
  const seen = injectedAt(ledger?.[nameKey(f?.file ?? '')])
  const fromMeta = Date.parse(f?.updated || '')
  const base = Number.isFinite(seen)
    ? seen
    : (Number.isFinite(fromMeta) ? fromMeta : (Number.isFinite(f?.mtimeMs) ? f.mtimeMs : NaN))
  if (!Number.isFinite(base)) return null
  const days = Math.floor((now - base) / 86400000)
  return days > 0 ? days : 0
}

/**
 * 算自动归档候选（确定性，不调模型）。
 *
 * @param {Array} files — `scanMemoryFiles` 的结果（**只有根目录**，所以归档区天然不在内）
 * @param {Object} ledger — 访问台账
 * @param {{thresholds?: Object, locked?: Set<string>}} opts — 按类型的阈值（天；缺阈值＝该类型永不候选）
 *        与**锁表**（`lib/memory/lock.js` 的 `readLockSet`，键已按 `nameKey` 归一）
 * @returns {Array<{file:string,type:string,days:number,limit:number,reason:string}>} 按闲置天数降序
 */
export function pickArchiveCandidates(files, ledger = {}, opts = {}, now = Date.now()) {
  const thresholds = opts.thresholds ?? {}
  const locked = opts.locked ?? null
  const out = []
  for (const f of files ?? []) {
    if (!f?.file || f.archived === true) continue
    // 锁定的记忆一个都不选：这是用户对**单条**记忆说的「别动它」，优先于阈值。
    if (locked && locked.has(nameKey(f.file))) continue
    const type = fileType(f)
    if (NEVER_ARCHIVE_TYPES.has(type)) continue
    // baseline 是「每场会话必读」的那几条：它们本来就不靠检索命中，闲置天数没有意义。
    if (f.baseline === true) continue
    const limit = Number(thresholds[type])
    if (!Number.isFinite(limit) || limit <= 0) continue
    const days = idleDays(f, ledger, now)
    if (days === null || days < limit) continue
    out.push({
      file: f.file,
      type,
      days,
      limit,
      reason: `已 ${days} 天未被注入（${type} 阈值 ${limit} 天）`,
    })
  }
  return out.sort((a, b) => b.days - a.days || a.file.localeCompare(b.file))
}

/**
 * 自动归档候选 + 当前策略与阈值（面板「执行归档」前先看清单）。
 *
 * ── 为什么在这里（2.33.x 从 `lib/index.js` 的 `MemoryGateway.archiveCandidates()` 搬来）──
 * 它就是本文件那几件东西的组合：`flushAccess` / `readAccessLedger` / `pickArchiveCandidates`
 * 全住在这里，锁表在 `lock.js`。组合根卡在 1000 行 / 20 条本地 import 的硬线上，
 * 而这段是**编排**不是接线 —— 搬过来之后组合根那一条 remote 只剩一行转发，回执形状**一字未改**。
 *
 * 复用 `memory/access.js` 的台账与候选计算，与 autodream 引擎跑的是同一份逻辑。
 * 先强制 flush 台账：面板看到的候选不能比引擎少（内存里还压着的那批注入必须算进去）。
 *
 * ⚠️ 阈值来自 `settings.js` 的 `autodreamConfigSnapshot()`，但 memory 层不 import settings：
 * 由调用方（组合根）把 `readAutodreamConfig` 注入进来，阈值仍只有一个来源。
 * 注入缺失时**显式抛错**，绝不悄悄回退默认阈值（那会让面板与引擎对同一件事有两个答案）。
 *
 * @param {object} ctx — 宿主上下文（`scanMemoryFiles` 与日志用）
 * @param {{readAutodreamConfig: Function}} deps — 必填：`settings.js` 的 `autodreamConfigSnapshot`
 * @returns {Promise<{count:number, candidates:Array<object>, autoArchive:boolean, thresholds:object,
 *   locked:string[], lockedUnknown:boolean, lockedError:string}>}
 */
export async function listArchiveCandidates(ctx, { readAutodreamConfig } = {}) {
  if (typeof readAutodreamConfig !== 'function') {
    throw new TypeError('sage-mem: listArchiveCandidates requires injected { readAutodreamConfig } from lib/settings.js')
  }
  await flushAccess(MEMORY_DIR)
  const [ledger, files, lockState] = await Promise.all([
    readAccessLedger(),
    scanMemoryFiles(ctx, ''),
    readLockState(MEMORY_DIR),
  ])
  // Q05：锁表不可读时如实标记（候选清单仍可看，自动归档由 archiveMemory 直接拒绝）。
  if (lockState.status === 'unknown') warnLog(ctx, `锁表不可读，候选清单的锁定状态未知（自动归档会拒绝执行）：${lockState.reason}`)
  const cfg = await readAutodreamConfig()
  const thresholds = {
    project: cfg.archiveAfterDaysProject,
    reference: cfg.archiveAfterDaysReference,
    user: cfg.archiveAfterDaysUser,
  }
  // 锁表交给候选计算：锁上的记忆一个都不选（用户对**单条**记忆说的话优先于阈值）。
  const candidates = pickArchiveCandidates(files, ledger, { thresholds, locked: lockState.locked })
  return {
    count: candidates.length,
    candidates,
    autoArchive: cfg.autoArchive,
    thresholds,
    // 面板要显示「哪些锁着」，所以把锁表也带回去（已按 nameKey 归一）
    locked: [...lockState.locked],
    // Q05：保护状态未知时明确标出来，不把「不知道」渲染成「都没锁」。
    lockedUnknown: lockState.status === 'unknown',
    lockedError: lockState.reason,
  }
}
