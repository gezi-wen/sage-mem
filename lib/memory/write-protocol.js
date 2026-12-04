/**
 * sage-mem 记忆层 —— 写协议：**读快照带 revision、整份覆盖带守卫**（2.1.2 / 外部审查 Q02）。
 *
 * 问题：原来的 `readFile` 只交正文、不交「这份正文是哪一版」；`writeFile` / `writeArchived` /
 * `writeRaw` 只管原子替换（不暴露半截内容），**不保证没有别的更新** —— 面板读 A、别处存 B、
 * 面板再把基于 A 的 C 存回去，B 就没了，而两边都报成功。
 *
 * 契约（additive，旧调用方不受影响）：
 *   · 读：结果多一个 `revision`（正文**字节**的 sha256）；
 *   · 写：可选 `opts.expectedRevision`；对不上 → `{ok:false, code:'stale_revision'}`，
 *     当前内容一个字节不动；调用方拿新 revision 重读、比较、重新应用。
 *   · 写：可选 `opts.create`（createIfAbsent）—— 新建撞名一律 `{ok:false, code:'already_exists'}`，
 *     **绝不**走覆盖入口；
 *   · 不传 `opts` 的旧调用方照旧覆盖，但会落一条 warn（静默无守卫覆盖不再允许）。
 *   · 2.10.1：**成功**回执可能多一个 `softLimit: {bytes, level}`（越过软线时；线在 2.10.2 起是 16 KB / 40 KB）。
 *     只提醒、绝不拒写；判据在 `memory/size-policy.js`，这里不写阈值。
 *
 * 为什么单列一个模块而不是长在 `lib/index.js`：组合根有 ≤1000 行的结构守卫
 * （`test/structure-test.mjs`），而「读版本 → 比版本 → 写」这段顺序是**协议**不是组合根的接线。
 *
 * ⚠️ 边界：这是**内容 hash 守卫**，不是跨进程锁。校验与落盘之间仍有一个极窄窗口
 * （外部编辑器恰在此刻改文件仍会被覆盖）；进程内并发由 `createWriteQueue` 那一层负责，
 * 面板这条路上「读快照 → 用户思考 → 保存」的窗口正是 revision 覆盖的那一段。
 */

import { createHash } from 'node:crypto'
import { mkdir, readFile, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { MEMORY_DIR } from './config.js'
import { isReserved, nameKey, safeName } from './naming.js'
import { inspectMemoryEntry, readVerified, shadowsReserved } from './scan.js'
// 2.10.1：软线体积提醒。判据只有一份（`size-policy.js`），这里只负责「写成功之后
// 把等级放进回执、并落一行日志」，不自己写阈值 —— 阈值写两处，迟早两处对不上。
import { adviceText, classifySize, kindOfName } from './size-policy.js'
import { retireTaken, returnSource, takeOverSource, warnLog, writeFileAtomic, writeFileExclusive } from './util.js'

/** 冲突码：内容在「读快照」之后被改过。固定字符串，界面与测试都只认它。 */
export const ERR_STALE_REVISION = 'stale_revision'
/** 冲突码：`create`（createIfAbsent）撞上已有文件 —— 新建绝不覆盖已有内容。 */
export const ERR_ALREADY_EXISTS = 'already_exists'

/**
 * 内容 revision（**全长守卫形**）：字节的 sha256，**64 位裸 hex**，入参是 `Buffer`。
 * 读与写必须用同一个算法，调用方原样回传。
 *
 * ── 为什么这个名字（2.33.4 改名，别改回去）──
 * `memory/chunks.js` 里还有一个同源函数 `revisionOfText(string)` → `sha256:<前 12 位>`，
 * 用于**展示 / 缓存**（工具文本、检索缓存）；本函数用于**写守卫域**
 * （`opts.expectedRevision` 与删除确认）。两者的前 12 位十六进制是同一串，
 * 也就是 `revisionOfText` 的值去掉 `sha256:` 前缀 —— 同源，但**入参类型不同、截断方式不同**，
 * 两个值域**不可互换**。改名前两个都叫 `revisionOf` 且都不校验入参类型：把短形交给
 * `expectedRevision` 不抛异常，只会得到一个值域不对的字符串（守卫要么永远拒绝、要么永不生效），
 * 是典型的静默失配。名字里带 `Text` / `Bytes` 就是让这种搬错在调用点一眼可见。
 */
export function revisionOfBytes(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

/**
 * 读一份**可信快照**：content 与 revision 在同一次读取里拿到。
 *
 * 调用方不能只拿一半 —— 「正文来自这次读、版本来自另一次读」正是 Q02 的成因。
 *
 * @returns {Promise<{name:string, content:string, revision:string}>}
 */
export async function readSnapshot(full, gate, name) {
  const bytes = await readVerified(full, gate, false)
  return { name, content: bytes.toString('utf8'), revision: revisionOfBytes(bytes) }
}

/** 旧调用方的兼容提示（一次写入一行，不做去重 —— 谁漏传一眼就能在日志里翻到）。 */
const LEGACY_WARN = '没有带 expectedRevision，按旧协议直接覆盖（面板必须带；旧调用方仅兼容，建议尽快带上）'

/**
 * 写入前置闸门：**一套顺序**，三处写路径（`writeFile` / `writeArchived` / `writeRaw`）共用。
 *
 * 为什么要有它：这三处曾经各写一遍，闸门顺序还不一样 —— 内容类型检查分别排在
 * 第 3 / 第 6 / 第 3 位，`writeRaw` 用的上限常量也不同。于同一个坏输入从三个入口进去
 * 会报三个不同的「第一个错」，而这里正是历史事故最集中的地方（D4、2026-09-25 P0、R01）。
 *
 * 现在的顺序**固定为**：
 *   ① 保留名（`requireReserved` 时反向：只许保留名）
 *   ② 名字合法（唯一判据 `shared/md-name.js` 的 `safeName`）
 *   ③ 目录闸（归档区专属，可选）
 *   ④ 影子文件 / 8.3 短名（内存区专属，可选）
 *   ⑤ 内容必须是字符串
 *   ⑥ 体积上限
 *   ⑥.5 软线体积提醒（2.10.1，只提醒不拒写）
 *   ⑦ 磁盘探针（链接 / 硬链接拒绝；`allowMissing` 决定「不存在」算不算合法）
 *
 * 失败一律返回 `{ok:false, code, file, error}` —— **不抛异常**（调用方按 ok 判定）。
 *
 * @param {object} spec
 * @param {string} spec.name       调用方给的名字（未归一）
 * @param {unknown} spec.content   待写正文
 * @param {number} spec.limitBytes 体积上限
 * @param {string} [spec.limitLabel] 错误文案里的上限描述（默认字节数）
 * @param {(n:string)=>boolean} spec.isReserved
 * @param {(n:string)=>string} spec.nameKey
 * @param {(n:string)=>string|null} spec.safeName
 * @param {boolean} [spec.requireReserved=false]
 * @param {((full:string)=>Promise<boolean>)} [spec.shadowCheck]
 * @param {(()=>Promise<{ok:boolean,error?:string}>)} [spec.dirCheck]
 * @param {string} spec.dir         目标目录
 * @param {(full:string, opts:object)=>Promise<object>} spec.inspectEntry
 * @param {boolean} [spec.allowMissing=true] 磁盘探针是否允许「不存在」
 * @param {object} [spec.ctx] 插件上下文（只用于软线提醒的 `warnLog`；不传则落 console.warn）
 * @returns {Promise<{ok:true, safe:string, target:string, gate:object,
 *     softLimit?:{bytes:number, level:'warn'|'force'}}
 *   | {ok:false, code:string, file?:string, error:string}>}
 *   `softLimit` 只在**成功**回执里出现，且只在越过提醒线时出现（拒绝路径一个字段都不加）。
 */
export async function prepareWrite(spec) {
  const {
    name, content, limitBytes, limitLabel,
    isReserved, nameKey, safeName,
    requireReserved = false,
    shadowCheck = null,
    dirCheck = null,
    dir,
    inspectEntry,
    allowMissing = true,
  } = spec

  // ① 保留名。writeRaw 是反向的：它**只**服务索引 / 流水。
  const reserved = typeof isReserved === 'function' ? isReserved(name) : false
  if (requireReserved ? !reserved : reserved) {
    return requireReserved
      ? { ok: false, code: 'reserved', error: `sage-mem: ${String(name)} is not a reserved file; normal memories use the memory form or writeFile` }
      : { ok: false, code: 'reserved', file: nameKey(name), error: `sage-mem: reserved file, edit it with the file tools: ${nameKey(name)}` }
  }

  // ② 名字合法。这里**返回回执而不是抛** —— 同一方法里「保留名回执、非法名抛异常」曾经
  // 让 writeFile 的 JSDoc（「拒绝一律返回 { ok: false }」）变成假话。
  const safe = safeName(name)
  if (!safe) return { ok: false, code: 'invalid_name', file: '', error: `sage-mem: invalid file name: ${String(name)}` }

  // ③ 目录闸（归档区：目录读不了就别谈写）
  if (dirCheck) {
    const d = await dirCheck()
    if (!d.ok) return { ok: false, code: 'io_error', file: safe, error: `sage-mem: archive dir unavailable: ${d.error}` }
  }

  const target = join(dir, safe)

  // ④ 影子文件：名字文本不是保留名 ≠ 文件不是保留名（NTFS 8.3 短名能改写索引）
  if (shadowCheck && (await shadowCheck(target))) {
    return { ok: false, code: 'reserved', file: safe, error: `sage-mem: reserved file (它的另一个名字是 ${safe})，请用文件工具改` }
  }

  // ⑤ 内容类型。不加这一层，传个对象进来会被 String() 写成 "[object Object]" 还回 ok:true。
  if (typeof content !== 'string') {
    return { ok: false, code: 'invalid', file: safe, error: `sage-mem: content must be a string, got ${typeof content}` }
  }

  // ⑥ 体积
  const bytes = Buffer.byteLength(content, 'utf8')
  if (bytes > limitBytes) {
    return { ok: false, code: 'too_big', file: safe, error: `sage-mem: content too large (${bytes} bytes > ${limitLabel || limitBytes})` }
  }

  /**
   * ⑥.5 软线（2.10.1 引入；2.10.2 起是 16 KB / 40 KB）：过了硬闸门**不等于没话说**。这两条提醒线只提醒、
   * 绝不拒写 —— 「你这条有点大」与「不许写」是两件事，混在一起就等于让治理变成丢数据。
   *
   * ⚠️ 字段为什么同时要塞进回执**又**落一行日志：`writeFile` / `writeRaw` 拿到的是
   * `pre.target` / `pre.gate` / `pre.safe`，`pre.softLimit` **目前会被组合根丢掉**
   * （组合根不归本模块改）。所以日志是这条提醒今天唯一一定看得见的出口；
   * 回执字段留给后续把它透到工具面 / 面板的那一片。
   *
   * ⚠️ 日志放在 ⑦ 之后：⑦ 先把「链接 / 硬链接」这类拒绝挡掉。**没写成的文件不该收到
   * 「体积提醒」**—— 那会让人以为已经写进去了、只是有点大。
   * ⚠️ 拒绝路径一律不带这个字段：`{ok:false}` 的形状是契约，多一个未声明的 key 会被
   * 更严的消费者（strict schema）挑出来。
   */
  const verdict = classifySize({ bytes, kind: kindOfName(safe) })
  const softLimit = verdict.level === 'warn' || verdict.level === 'force'
    ? { bytes, level: verdict.level }
    : null

  // ⑦ 磁盘探针：目标已存在时若是链接 / 硬链接，一律拒绝 ——
  // 「改这条记忆」不该变成「把这个名字指向别处」。体积上面刚查过，这里不判。
  const gate = await inspectEntry(target, { limitBytes: null })
  if (!gate.ok && !(allowMissing && gate.code === 'missing')) {
    return {
      ok: false,
      code: gate.code || 'io_error',
      file: safe,
      error: allowMissing
        ? `sage-mem: refusing to write ${safe}: ${gate.error}`
        : gate.code === 'missing'
          ? `sage-mem: archived file not found: ${safe}`
          : `sage-mem: refusing to write archived ${safe}: ${gate.error}`,
    }
  }

  if (softLimit) warnLog(spec?.ctx, `${safe} 体积提醒：${adviceText({ bytes, kind: verdict.kind })}`)
  return { ok: true, safe, target, gate, ...(softLimit ? { softLimit } : {}) }
}

/**
 * 整份覆盖写：`create` / `expectedRevision` / 旧调用方三种语义，一个出口。
 *
 * @param {string} target — 完整路径（名字闸门由调用方先过）
 * @param {string} content — 要写的正文
 * @param {object} gate — 调用方刚取到的 `inspectMemoryEntry` 结果（ok 或 code:'missing'）
 * @param {object} [opts] — `{ expectedRevision?, create? }`
 * @param {{ctx:object, name:string, kind:string}} meta — 日志与回执用
 * @returns {Promise<{ok:true, file:string, revision:string, created?:boolean}
 *   | {ok:false, code:string, file?:string, error:string}>}
 */
export async function writeSnapshot(target, content, gate, opts, meta) {
  const o = opts && typeof opts === 'object' ? opts : {}
  const name = meta?.name ?? ''
  const rejected = (code, error) => ({ ok: false, code, file: name, error })

  // ① createIfAbsent：新建只能「建出来」或「明确报已存在」，没有第三条路。
  if (o.create === true) {
    if (gate?.ok) return rejected(ERR_ALREADY_EXISTS, `sage-mem: ${name} 已经存在，新建不会覆盖它（要改正文请打开它）`)
    try {
      // 2.1.10（Q10）：createIfAbsent 也负责「全新安装、父目录还不存在」这一种：
      // writeFileExclusive 的临时文件落在同一目录，目录不在就会 ENOENT（审查实测）。
      // 只建父目录、绝不动目标文件 —— 「建立索引骨架」这个意图由调用方一次说清。
      await mkdir(dirname(target), { recursive: true })
      await writeFileExclusive(target, content)
    } catch (err) {
      if (err?.code === 'EEXIST') return rejected(ERR_ALREADY_EXISTS, `sage-mem: ${name} 刚刚被别的写入建出来了，新建没有覆盖它`)
      return rejected('io_error', `sage-mem: 写入 ${name} 失败：${String(err?.message ?? err)}`)
    }
    return { ok: true, file: name, revision: revisionOfBytes(Buffer.from(content, 'utf8')), created: true }
  }

  // ② 带 expectedRevision：盘上版本与调用方读到的不一致 → 拒绝，内容一个字节不动。
  if (o.expectedRevision !== undefined && o.expectedRevision !== null) {
    if (!gate?.ok) {
      // 读快照时还在、现在没了：这同样是「版本已变」，不能悄悄当成新建写回去。
      return rejected(ERR_STALE_REVISION, `sage-mem: ${name} 已经不在盘上了（读取之后被删除或改名），没有写入`)
    }
    let current
    try {
      current = revisionOfBytes(await readVerified(target, gate, false))
    } catch (err) {
      return rejected(ERR_STALE_REVISION, `sage-mem: 读不到 ${name} 的当前版本（${err?.code ?? err}），没有写入`)
    }
    if (current !== o.expectedRevision) {
      // 错误正文是给用户看的：草稿还在、下一步该做什么，都要说清楚（界面直接显示它）。
      return rejected(
        ERR_STALE_REVISION,
        `sage-mem: ${name} 在你保存之前已经被别的写入改过（当前版本 ${current.slice(0, 12)}…）。你的草稿还在，请先查看最新内容再决定如何重新应用 —— 没有自动覆盖`,
      )
    }
  } else {
    // ③ 旧调用方：additive 契约允许继续工作，但必须留痕（否则「静默覆盖」永远查不出来）。
    warnLog(meta?.ctx, `${meta?.kind ?? 'write'}(${name}) ${LEGACY_WARN}`)
  }

  try {
    await writeFileAtomic(target, content)
  } catch (err) {
    return rejected('io_error', `sage-mem: 写入 ${name} 失败：${String(err?.message ?? err)}`)
  }
  return { ok: true, file: name, revision: revisionOfBytes(Buffer.from(content, 'utf8')) }
}

/**
 * 删除单个记忆文件：保留名一律拒绝（unlink 不可逆）。判定同 `writeFile`。
 *
 * ── 为什么在这里（2.33.x 从 `lib/index.js` 的 `MemoryGateway.deleteFile()` 整段搬来）──
 * 它不属于「远程方法接线」，它属于**写协议**：先接管、再核对内容身份、最后才删 ——
 * 与上面的 `prepareWrite`（三道闸）和 `writeSnapshot`（revision 守卫）是同一族动作，
 * 差别只在结尾那一步是 `retireTaken` 而不是 `writeFileAtomic`。留在组合根上只会让
 * 那条 1000 行的结构守卫更紧；搬过来之后组合根那一条 remote 只剩一行转发。
 * 签名与回执形状**一字未改**（`{ok:true,file}` / `{ok:false,code,error[,keptAt]}`）。
 *
 * 2.21.0：新增可选 `opts.expectedRevision`。面板必须回传确认时看到的版本；
 * 宿主先原子接管该名字，再对**接管到手的实物**核内容身份。内容对不上或接管时
 * 已被换成别的版本，就用 link 还回，绝不删除没被用户确认过的那一版。
 *
 * @param {object} ctx — 插件上下文（只用于 `warnLog` 的日志出口，不读服务）
 * @param {string} name — 记忆文件名（走 `safeName`，不接受路径）
 * @param {{expectedRevision?:string}} [opts]
 */
export async function deleteMemoryFile(ctx, name, opts) {
  if (isReserved(name)) {
    return { ok: false, error: `sage-mem: reserved file, refusing to delete: ${nameKey(name)}` }
  }
  const safe = safeName(name)
  if (!safe) return { ok: false, code: 'invalid_name', error: 'sage-mem: invalid file name' }
  const full = join(MEMORY_DIR, safe)
  // 同 writeFile：8.3 短名能绕过名字文本判据，删除保护也必须看文件身份。
  if (await shadowsReserved(full)) {
    return { ok: false, error: `sage-mem: reserved file (它的另一个名字是 ${safe})，拒绝删除` }
  }
  const expected = typeof opts?.expectedRevision === 'string' && opts.expectedRevision
    ? opts.expectedRevision
    : ''
  // 旧调用方兼容：仍按名字删，但必须留痕。新面板不会走这里。
  if (!expected) {
    warnLog(ctx, `deleteFile(${safe}) 未提供 expectedRevision，按旧协议删除（无法保证是你看见的那一版）`)
    await unlink(full)
    return { ok: true, file: safe }
  }

  const gate = await inspectMemoryEntry(full, { limitBytes: null })
  if (!gate.ok) {
    return {
      ok: false,
      code: gate.code === 'missing' ? 'missing' : 'read_failed',
      error: `sage-mem: 读不到 ${safe} 的当前版本（${gate.error}），没有删除`,
    }
  }
  let bytes
  try {
    bytes = await readVerified(full, gate, false)
  } catch (err) {
    return {
      ok: false,
      code: 'read_failed',
      error: `sage-mem: 读不到 ${safe} 的当前内容（${err?.code ?? err}），没有删除`,
    }
  }

  // 先接管、再核对：不留给「比对 → unlink」之间换版本的窗口。
  const taken = await takeOverSource(full, bytes, 'deleting')
  if (!taken.ok) {
    const code = taken.code === 'not_found'
      ? 'missing'
      : taken.code === 'changed' ? 'stale_revision' : 'delete_failed'
    const extra = taken.keptAt ? `；被移走的那份已保留在 ${taken.keptAt}` : ''
    return {
      ok: false,
      code,
      error: code === 'stale_revision'
        ? `sage-mem: ${safe} 在你确认之后已经被改写，没有删除${extra}`
        : `sage-mem: 删除 ${safe} 失败（${taken.cause?.code ?? taken.code}），没有删除${extra}`,
      ...(taken.keptAt ? { keptAt: taken.keptAt } : {}),
    }
  }

  let actual
  try {
    actual = revisionOfBytes(await readFile(taken.taken))
  } catch (err) {
    const back = await returnSource(taken.taken, full)
    return {
      ok: false,
      code: 'read_failed',
      error: `sage-mem: 无法核对 ${safe} 的内容版本（${err?.code ?? err}），没有删除`,
      ...(back.ok ? {} : { keptAt: back.keptAt }),
    }
  }
  if (actual !== expected) {
    const back = await returnSource(taken.taken, full)
    return {
      ok: false,
      code: 'stale_revision',
      error: `sage-mem: ${safe} 在你确认之后已经被改写（当前版本 ${actual.slice(0, 12)}…），没有删除`,
      ...(back.ok ? {} : { keptAt: back.keptAt }),
    }
  }

  await retireTaken(taken.taken)
  return { ok: true, file: safe }
}
