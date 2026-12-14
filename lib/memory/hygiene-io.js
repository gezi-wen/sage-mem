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
import { readdir, readFile } from 'node:fs/promises'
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

/** 一次最多报几条近似重复（再多就成清单了，而这里只想让人「优先考虑并入某一份」）。 */
export const MAX_DUPLICATE_HINTS = 3

/**
 * 读一份记忆条目做体检。**读不到不是错误**，是「这一趟没什么可说的」。
 *
 * @param {string} memoryDir
 * @param {string} name — 记忆文件名
 * @returns {Promise<{ok:true, content:string, bytes:number, contentHash:string}
 *   | {ok:false, reason:'not-entry'|'unreadable'}>}
 *   `contentHash` **不是**写协议的 revision 域（`revisionOfBytes` 是 sha256 64 hex，
 *   用于版本守卫）；它只是本模块进程内「这份内容我看过没有」的标记，绝不跨模块当 revision 用。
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
  return {
    ok: true,
    content,
    bytes: Buffer.byteLength(content, 'utf8'),
    contentHash: createHash('sha1').update(content, 'utf8').digest('hex'),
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
 * @param {string} memoryDir
 * @param {{file:string, name?:string, description?:string, aliases?:string[]}} subject
 * @returns {Promise<{file:string, reason:string}[]>}
 */
export async function scanDuplicateHints(memoryDir, subject) {
  const self = typeof subject?.file === 'string' ? nameKey(subject.file) : ''
  let names
  try {
    names = await readdir(memoryDir)
  } catch {
    // 目录读不到 → 没有候选。近似重复是**提示**，读不到就是「不知道」，不是「没有」——
    // 但这两种在这一层给出的输出一样（一条都不说），差别由日志归 IO 层自己记。
    return []
  }
  const candidates = names.filter((n) => isMemoryEntry(n) && !isIndexName(n) && nameKey(n) !== self).slice(0, MAX_DUPLICATE_SCAN_FILES)
  const others = []
  const contents = await Promise.all(candidates.map((n) => readFile(join(memoryDir, n), 'utf8').catch(() => null)))
  for (let i = 0; i < candidates.length; i++) {
    const raw = contents[i]
    if (raw === null) continue
    const fm = parseFrontmatter(raw)
    others.push({ file: candidates[i], name: fm.name, description: fm.description, aliases: fm.aliases })
  }
  return findHighConfidenceDuplicates(subject, others).slice(0, MAX_DUPLICATE_HINTS)
}
