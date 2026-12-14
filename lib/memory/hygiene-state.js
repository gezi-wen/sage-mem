/**
 * 体检台账 `hygiene.json` 的落盘（**唯一**写它的地方），有界、可去重、只记元信息。
 *
 * 位置：`<状态根>/hygiene.json` —— 与访问台账 `access.json`、锁表 `locked.json` 同一层。
 * 它**不是**记忆，不进记忆目录：体检记录属于「这台机器的运行状态」，
 * 写进记忆目录会被同步、被检索、被当成一条记忆（那是更坏的一种噪音）。
 *
 * ## 只记什么（这条是硬的）
 *
 * `{ file, code, firstAt, lastAt, count, action }` —— 文件名、问题码、时间、处置。
 * **绝不记正文、绝不记敏感片段**。体检是自动副作用，而记忆正文是用户的隐私内容；
 * 一个自动生成的状态文件没有资格把它抄一份。这条由 `hygiene-mount-test` 逐字节断言。
 *
 * ## 为什么不用裸 `writeFile`
 *
 * 整份 RMW 的老坑在这里全都会重演（`util.js:301` 那段注释列了两次事故）：两个并发写
 * 各读旧盘、各覆盖，后写的把先写的记录冲掉，而两边都报成功。所以走**同一条**既有路径：
 *
 *   `createWriteQueue()`（进程内串行） + `createFileLease()`（跨进程短租约） + `writeFileAtomic()`
 *
 * 三者都是既有实现，本模块只调用 —— 不新造一套锁，也不做「无锁整份覆盖」。
 * 抢不到租约就**放弃这一次记录**（体检台账丢一条不等于记忆丢一条，等下一次写再记）。
 */

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

import { createFileLease } from '../shared/file-lease.js'
import { createWriteQueue, writeFileAtomic } from './util.js'

/** 落盘格式版本。以后加字段按「旧数据仍可读」的方向加，不搬已提交的形状。 */
export const HYGIENE_SCHEMA_VERSION = 1

/** 文件名（状态根下）。 */
export const HYGIENE_FILE_NAME = 'hygiene.json'

/**
 * 台账最多留多少条（文件名 × 问题码）。
 *
 * 为什么必须有界：这是**自动**写出来的文件，没人会定期清。一条长会话里模型可能写几十次
 * 记忆、每次几个问题码；不设上限的话它会无声长成几十万行。超出时按「最近出现」截断 ——
 * 老记录的价值随时间下降，而最新的那批才是「现在该处理什么」。
 */
export const HYGIENE_MAX_ENTRIES = 200

/** 租约参数：临界区只是一份小 JSON 的读改写，不需要长等待。 */
const LEASE_STALE_MS = 5000
const LEASE_WAIT_MS = 2000

/** 同一份台账的进程内串行（与 `access.json` / `MEMORY.md` 共用 `util.js` 那一份实现）。 */
const withHygieneWrite = createWriteQueue()

/**
 * 状态根下的台账路径。
 *
 * @param {string} stateRoot
 * @returns {string}
 */
export function hygieneFileFor(stateRoot) {
  return join(String(stateRoot ?? ''), HYGIENE_FILE_NAME)
}

/** 空台账（文件不存在时的新账）。版本号只代表「我们准备写出的形状」。 */
function emptyLedger() {
  return { v: HYGIENE_SCHEMA_VERSION, updatedAt: 0, issues: [], ok: true }
}

/**
 * 读到了但**不接受**的台账（损坏 / 未知版本）：`ok:false` + 实际读到的 v（不知道就 0）。
 * 绝不返回 `v: HYGIENE_SCHEMA_VERSION` —— 那会把旧/未来形状误标成当前版本（N12）。
 */
function rejectedLedger(v, error) {
  return { v: Number.isFinite(v) ? v : 0, updatedAt: 0, issues: [], ok: false, error }
}

/** 把任意值读成字符串（坏数据一律回空串）—— 判据不做输入校验。 */
const strOf = (v) => (typeof v === 'string' ? v : '')

/** 一条记录的归一：缺字段回默认、类型不对回默认，**不抛**。 */
function entryOf(raw) {
  if (!raw || typeof raw !== 'object') return null
  const file = strOf(raw.file)
  const code = strOf(raw.code)
  if (file === '' || code === '') return null
  const at = (v) => (Number.isFinite(v) && v > 0 ? Math.floor(v) : 0)
  return {
    file,
    code,
    firstAt: at(raw.firstAt),
    lastAt: at(raw.lastAt),
    count: Number.isFinite(raw.count) && raw.count > 0 ? Math.floor(raw.count) : 1,
    action: typeof raw.action === 'string' ? raw.action : '',
  }
}

/**
 * 读台账。**只有 `v === 1` 且形状正确才接受**（N12）：
 *   - 文件不存在 → 空 v1 台账（`ok:true`，下次写入从空账开始）；
 *   - 损坏 JSON / 形状不对 → `ok:false, error:'corrupt'`，issues 为空、`v:0`（不冒充当前版本）；
 *   - 版本不是 1（v:0、v:2、缺失）→ `ok:false, error:'unsupported-version'`，`v` 原样带回。
 * `recordHygiene` 见到 `ok:false` 会**放弃本次写入、不覆盖原文件**（未知版本的数据不能被旧代码
 * 静默改写成 v1 形状）。`ok` 是这次加的字段；老调用方只读 issues 时仍安全。
 *
 * @param {string} stateRoot
 * @returns {Promise<{v:number, updatedAt:number, issues:object[], ok:boolean, error?:string}>}
 */
export async function readHygiene(stateRoot) {
  let raw
  try {
    raw = await readFile(hygieneFileFor(stateRoot), 'utf8')
  } catch (err) {
    // ENOENT = 还没有台账，从空账开始；其它读失败（权限 / ENOTDIR…）保留原状，不写。
    if (err?.code === 'ENOENT') return emptyLedger()
    return rejectedLedger(0, 'unreadable')
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    return rejectedLedger(0, 'corrupt')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Array.isArray(parsed.issues)) {
    return rejectedLedger(0, 'corrupt')
  }
  // 只接受当前已知的 v1；未知/未来版本不按 v1 形状解读，也不允许写回时覆盖（N12）。
  if (parsed.v !== HYGIENE_SCHEMA_VERSION) {
    return rejectedLedger(Number.isFinite(parsed.v) ? parsed.v : 0, 'unsupported-version')
  }
  return {
    v: HYGIENE_SCHEMA_VERSION,
    updatedAt: Number.isFinite(parsed.updatedAt) ? parsed.updatedAt : 0,
    issues: parsed.issues.map(entryOf).filter(Boolean),
    ok: true,
  }
}

/** 按「最近出现」截断到上限（保最新的那一批）。 */
function boundEntries(entries) {
  if (entries.length <= HYGIENE_MAX_ENTRIES) return entries
  return [...entries].sort((a, b) => b.lastAt - a.lastAt).slice(0, HYGIENE_MAX_ENTRIES)
}

/**
 * 记一批体检结论。同一（文件 × 码）只留一条，累加 `count`、推进 `lastAt`。
 *
 * @param {string} stateRoot
 * @param {{file:string, code:string, action?:string, at?:number}[]} records
 * @returns {Promise<{ok:boolean, total:number, error?:string}>}
 */
export async function recordHygiene(stateRoot, records) {
  const list = (Array.isArray(records) ? records : []).map(entryOf).filter(Boolean)
  if (list.length === 0) return { ok: true, total: 0 }
  const now = Date.now()
  return withHygieneWrite(async () => {
    const lease = createFileLease({
      lockPath: join(String(stateRoot ?? ''), 'hygiene.lock'),
      staleMs: LEASE_STALE_MS,
      waitMs: LEASE_WAIT_MS,
      meta: () => ({ purpose: 'hygiene-ledger' }),
    })
    let held = null
    try {
      held = await lease.acquire()
      // 抢不到就是别人正在写：**放弃这一笔**，等下一次写再记（丢一条记录不等于丢记忆）。
      if (!held.ok) return { ok: false, total: 0, error: held.reason ?? held.code ?? 'lock_busy' }
      const ledger = await readHygiene(stateRoot)
      // 损坏 / 未知版本：**一个字节都不写**，不把 v2 或旧形状覆盖成 v1（N12）。
      if (ledger.ok === false) {
        return { ok: false, total: 0, error: `台账不可读，保留原文件不覆盖（${ledger.error ?? 'unknown'}）` }
      }
      // 合并键用台账里的原样文件名（新记录来自 onWrite 的规范磁盘名；老台账里其它 casing
      // 的历史记录原样保留，不静默改写 —— 「兼容旧台账」）。
      const index = new Map(ledger.issues.map((e) => [`${e.file}\u0000${e.code}`, e]))
      let touched = 0
      for (const rec of list) {
        const at = rec.lastAt > 0 ? rec.lastAt : now
        const key = `${rec.file}\u0000${rec.code}`
        const prev = index.get(key)
        if (prev) {
          prev.lastAt = Math.max(prev.lastAt, at)
          prev.count += 1
          if (rec.action !== '') prev.action = rec.action
        } else {
          index.set(key, { file: rec.file, code: rec.code, firstAt: at, lastAt: at, count: 1, action: rec.action })
        }
        touched += 1
      }
      const issues = boundEntries([...index.values()])
      await writeFileAtomic(hygieneFileFor(stateRoot), JSON.stringify({ v: HYGIENE_SCHEMA_VERSION, updatedAt: now, issues }, null, 2) + '\n')
      return { ok: true, total: touched }
    } catch (err) {
      return { ok: false, total: 0, error: `写台账失败（${err?.code ?? err}）：${err?.message ?? err}` }
    } finally {
      if (held?.ok) await lease.release(held.token).catch(() => {})
    }
  })
}
