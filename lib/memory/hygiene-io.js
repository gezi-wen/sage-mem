/**
 * 写后体检的 **IO 层**：读盘复核、幂等补索引、扫近似重复候选。
 *
 * 判据全在 `hygiene.js`（纯函数），落盘全在 `hygiene-state.js`。本文件只做一件
 * 「写后体检」独有的事：**把「模型调了一次 write」变成「磁盘上真的有一份内容」**。
 *
 * ## 为什么必须读盘，而不是把 `tools/result` 当成写成功回执
 *
 * 宿主的 `tools/result` 载荷是 `exec`（`token / callId / name / arguments / agent / …`），
 * 它描述的是**哪次调用、什么参数**，**没有任何 success / result / error 字段**
 * （实测键表见 `docs/host-facts.md` §3.3 事实 3，探针 `scripts/host-facts-probe.mjs` 的
 * `EXEC_KEY_BASELINE` 逐键核对）。所以「事件到了」只等于「模型试过写」：
 * 写失败、被拒、被外部编辑器抢先改回，事件一样会到。
 *
 * 于是本层的纪律是：**读得到才算，读不到就安静跳过**。文件不存在 / 读不到 /
 * 内容没变 / 名字不是一条记忆 —— 一律不报、不建索引、不说「写成功了」。
 *
 * ## 边界
 *
 * 绝不改用户正文，绝不新建索引文件（索引是可选件），读索引失败时一个字节都不写
 * （那是 `index-file.js` 已有的 R11 保证，这里只调用、不重实现）。
 */

import { createHash } from 'node:crypto'
import { readdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'

import { parseFrontmatter } from './frontmatter.js'
import { findHighConfidenceDuplicates } from './hygiene.js'
import { ensureIndexEntry, isIndexName } from './index-file.js'
import { isMemoryEntry, nameKey } from './naming.js'

/**
 * 近似重复扫描最多读几份文件。
 *
 * 为什么要有上限：这一趟是「写完之后顺手做的」，它没有资格让一次 write 变成一次
 * 全库通读。真实记忆库通常几十到几百份，扫到上限就停 —— 宁可在超大库里漏报几条
 * 重复，也不让体检变成写路径上的性能抖动。
 */
export const MAX_DUPLICATE_SCAN_FILES = 300

/**
 * 单份候选参与近似重复扫描的体积上限（字节，N8）。
 *
 * 超过就**跳过不读**（「宁可漏报」：体检只是顺手提醒，不该为了找重复把一份
 * 超出治理线的巨文件整个读进内存）。frontmatter 在文件头，本可以只读头部，
 * 但跳过更简单、也不会把残缺的 frontmatter 误当完整 —— 大文件本来就该先治体积。
 */
export const MAX_DUPLICATE_FILE_BYTES = 64 * 1024

/** 扫候选时的并发读盘上限（worker 池大小，N8）：不许一次 Promise.all 打开几百个句柄。 */
export const MAX_DUPLICATE_SCAN_CONCURRENCY = 8

/** 一次最多报几条近似重复（再多就成清单了，而这里只想让人「优先考虑并入某一份」）。 */
export const MAX_DUPLICATE_HINTS = 3

/**
 * 把调用方传来的文件名映射成**目录里实际存在的条目名**（去重键的规范形，N6）。
 *
 * 顺序就是判据：
 *   1. 精确匹配（`entries.includes`）—— 大小写敏感卷上 `Project_A.md` 与
 *      `project_a.md` 都是目录项时，各自命中各自；
 *   2. 精确没有，再按 `nameKey` 找**唯一**的大小写不敏感匹配 —— NTFS / APFS 上
 *      `readdir` 只返回实际 casing，两种写法都会映射到那一个实际名；
 *   3. 都没有（或都不唯一）→ 原样返回，不猜。
 *
 * 纯函数（entries 由 IO 层 readdir 而来），供读盘复核与近似重复扫描共用。
 *
 * @param {string[]} entries
 * @param {string} name
 * @returns {string}
 */
export function resolveDiskName(entries, name) {
  if (!Array.isArray(entries) || typeof name !== 'string' || name === '') return typeof name === 'string' ? name : ''
  if (entries.includes(name)) return name
  const key = nameKey(name)
  const matches = entries.filter((n) => typeof n === 'string' && nameKey(n) === key)
  return matches.length === 1 ? matches[0] : name
}

/**
 * 读一份记忆条目做体检。**读不到不是错误**，是「这一趟没什么可说的」。
 *
 * @param {string} memoryDir
 * @param {string} name — 记忆文件名
 * @returns {Promise<{ok:true, content:string, bytes:number, contentHash:string, diskName:string}
 *   | {ok:false, reason:'not-entry'|'unreadable'}>}
 *   `contentHash` **不是**写协议的 revision 域（`revisionOfBytes` 是 sha256 64 hex，
 *   用于版本守卫）；它只是本模块进程内「这份内容我看过没有」的标记，绝不跨模块当 revision 用。
 *   `diskName` 是目录里实际存在的条目名（`readdir` 解析，N6）：去重键与台账都用它，
 *   不用调用方传进来的 casing。先按传入名字读盘 —— 大小写敏感卷上错 casing 读不到就是
 *   「这一趟没什么可说」，绝不改读另一个仅大小写不同的文件。
 */
export async function readEntryForHygiene(memoryDir, name) {
  // 名字闸门先过：索引 / 流水 / 同步冲突副本 / 非 .md 一律不是「一条记忆」。
  if (!isMemoryEntry(name) || isIndexName(name)) return { ok: false, reason: 'not-entry' }
  let content
  try {
    content = await readFile(join(memoryDir, name), 'utf8')
  } catch {
    // ENOENT（写没落地 / 已被改名）、EACCES、EIO 全走这里：都不值得打扰用户。
    return { ok: false, reason: 'unreadable' }
  }
  let diskName = name
  try {
    diskName = resolveDiskName(await readdir(memoryDir), name)
  } catch {
    // readdir 失败（权限 / 目录刚被移走）→ 退回调用方给的名字：宁可去重键退化，也不吞掉体检。
  }
  return {
    ok: true,
    content,
    bytes: Buffer.byteLength(content, 'utf8'),
    contentHash: createHash('sha1').update(content, 'utf8').digest('hex'),
    diskName,
  }
}

/**
 * 幂等补索引：缺就**追加一行**，不缺什么都不做。
 *
 * 三种「不该动」的情况都如实回给调用方，由它决定要不要说：
 *   - 没有索引文件 → `error:'no-index'`，**不新建**（索引是可选件，用户没建就是没建）；
 *   -  чита不到/写不进 → `ok:false` 带原因，一个字节都不写（`index-file.js` 的 R11）；
 *   - 已经在里面 → `ok:true, added:false`。
 *
 * @param {string} memoryDir
 * @param {string} name
 * @returns {Promise<{ok:boolean, added:boolean, error?:string}>}
 */
export async function indexIfMissing(memoryDir, name) {
  if (!isMemoryEntry(name) || isIndexName(name)) return { ok: false, added: false, error: 'not-entry' }
  try {
    return await ensureIndexEntry(memoryDir, name)
  } catch (err) {
    // 索引写失败是**降级**，不是写失败：用户的记忆已经在盘上了，这里只是清单没跟上。
    return { ok: false, added: false, error: `补索引失败（${err?.code ?? err}）：${err?.message ?? err}` }
  }
}

/**
 * 扫出「同一句话写了两遍」级别的近似重复候选。
 *
 * 只比**摘要面**（`name` / `description` / `aliases`）：全文比对会让「长记忆里恰好
 * 出现同一句」的条目互相告发，而判据里那三种证据都是字面相同的摘要级信号。
 * 判据本身在 `hygiene.js` 的 `findHighConfidenceDuplicates()`，这里只负责读盘喂料。
 *
 * 有界性（N8）：候选按 readdir 顺序最多取 `MAX_DUPLICATE_SCAN_FILES` 份，单份超过
 * `MAX_DUPLICATE_FILE_BYTES` **跳过不读**，读盘并发不超过 `MAX_DUPLICATE_SCAN_CONCURRENCY`。
 * 任何一份读不到 / 超限都只是「少一个候选」—— 宁可漏报，不崩、不拖慢写路径。
 *
 * @param {string} memoryDir
 * @param {{file:string, name?:string, description?:string, aliases?:string[]}} subject
 * @param {{readdir?:Function, stat?:Function, readFile?:Function}} [io] — 测试接缝（默认 node:fs/promises）
 * @returns {Promise<{file:string, reason:string}[]>}
 */
export async function scanDuplicateHints(memoryDir, subject, io = {}) {
  const readDirFn = typeof io?.readdir === 'function' ? io.readdir : readdir
  const statFn = typeof io?.stat === 'function' ? io.stat : stat
  const readTextFn = typeof io?.readFile === 'function' ? io.readFile : readFile
  let names
  try {
    names = await readDirFn(memoryDir)
  } catch {
    // 目录读不到 → 没有候选。近似重复是**提示**，读不到就是「不知道」，不是「没有」——
    // 但这两种在这一层给出的输出一样（一条都不说），差别由日志归 IO 层自己记。
    return []
  }
  // 自身按规范文件名逐字排除：大小写敏感卷上只差 casing 的另一个文件不是「自己」（N6）。
  const self = resolveDiskName(names, typeof subject?.file === 'string' ? subject.file : '')
  const candidates = names.filter((n) => isMemoryEntry(n) && !isIndexName(n) && n !== self).slice(0, MAX_DUPLICATE_SCAN_FILES)
  const subjectIn = subject && typeof subject === 'object' ? { ...subject, file: self } : subject
  const others = []
  const contents = new Array(candidates.length).fill(null)
  const readOne = async (n) => {
    try {
      const info = await statFn(join(memoryDir, n))
      if (!info || (typeof info.isFile === 'function' && !info.isFile())) return null
      if (!(Number(info.size) <= MAX_DUPLICATE_FILE_BYTES)) return null
      const raw = await readTextFn(join(memoryDir, n), 'utf8')
      if (typeof raw !== 'string') return null
      // stat 与 read 之间文件可能变大：按实际读到的字节再判一次，大了就丢（宁可漏报）。
      if (Buffer.byteLength(raw, 'utf8') > MAX_DUPLICATE_FILE_BYTES) return null
      return raw
    } catch {
      return null
    }
  }
  // worker 池：最多 MAX_DUPLICATE_SCAN_CONCURRENCY 个并发读，结果按候选顺序放回。
  let cursor = 0
  const worker = async () => {
    while (true) {
      const i = cursor
      cursor += 1
      if (i >= candidates.length) return
      contents[i] = await readOne(candidates[i])
    }
  }
  const workerCount = Math.min(MAX_DUPLICATE_SCAN_CONCURRENCY, candidates.length)
  await Promise.all(Array.from({ length: workerCount }, () => worker()))
  for (let i = 0; i < candidates.length; i++) {
    const raw = contents[i]
    if (raw === null) continue
    const fm = parseFrontmatter(raw)
    others.push({ file: candidates[i], name: fm.name, description: fm.description, aliases: fm.aliases })
  }
  return findHighConfidenceDuplicates(subjectIn, others).slice(0, MAX_DUPLICATE_HINTS)
}
