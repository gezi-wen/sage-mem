/**
 * StarmapGateway（记忆星图，宿主侧只读扫描）—— starmap.* 2 个 remote。
 * 阶段 3 从 lib/index.js 整段迁入。
 */
import { TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { join } from 'node:path'
import { MEMORY_DIR } from '../memory/config.js'
import { parseFrontmatter } from '../memory/frontmatter.js'
import { safeName } from '../memory/naming.js'
import { extractTitle, inspectMemoryEntry, readArchivedMeta, readVerified, scanStars, shadowsReserved } from '../memory/scan.js'
import { markRemote, readReject } from './mark-remote.js'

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
