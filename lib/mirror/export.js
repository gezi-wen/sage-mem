/**
 * mirror 层 —— **唯一**写 `mirror/` 目录的地方（IO 与副作用层）。
 *
 * 三条纪律，改这个文件之前先读：
 *   1. **只写副本，不碰主库**。这里没有任何指向 `memory/` 的写操作，连 rename 都不做。
 *   2. **判据不在本文件**。要不要暴露、索引写成什么样，全在 `policy.js`；本文件只负责
 *      「读主库 → 问 policy → 落盘 / 删盘」，一句自己的判据都不许有。
 *   3. **拿不准就不动手**。主库列不出来（盘掉线 / 无权限 / 目录还没建）时，副本与账
 *      **一个字节都不动**并如实上报 —— 把「扫描失败」当成「主库空了」会清空副本，
 *      而那份副本正是别的 agent 此刻在读的东西。
 *
 * 增量判据是**副本自己的内容 sha**，不是账里的记录：账只用来回答「上次导了什么」，
 * 不用来回答「还要不要导」。差别在于副本被外部改坏 / 删掉之后，账看起来一切正常，
 * 而按内容比对会立刻发现并重写。
 */
import { mkdir, readdir, readFile, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { parseFrontmatter } from '../memory/frontmatter.js'
import { revisionOfBytes } from '../memory/write-protocol.js'
import { scanMemoryDirDetailed } from '../memory/scan.js'
import { warnLog, writeFileAtomic } from '../memory/util.js'
import { stampHuman } from '../shared/stamp.js'
import {
  MIRROR_DIR_NAME,
  MIRROR_INDEX_NAME,
  MIRROR_MCP_NAME,
  MIRROR_STATE_NAME,
  buildMirrorIndex,
  isExposed,
  isMirrorReadableName,
} from './policy.js'

/** 增量账的格式版本。形状（不是加字段）变了才 +1。 */
const STATE_VERSION = 1

const shaOf = (text) => revisionOfBytes(Buffer.from(text, 'utf8'))

/**
 * 建一个导出器。
 *
 * @param {object} opts
 * @param {object} opts.ctx — 宿主上下文（只为 `warnLog`）
 * @param {string} opts.memoryDir — 主库目录（**只读**）
 * @param {string} opts.stateRoot — 状态根；副本落 `join(stateRoot, 'mirror')`
 * @param {Function} [opts.scan] — 测试注入用；默认 `scanMemoryDirDetailed`
 */
export function createMirrorExporter({ ctx, memoryDir, stateRoot, scan = scanMemoryDirDetailed }) {
  const mirrorDir = join(stateRoot, MIRROR_DIR_NAME)
  const stateFile = join(mirrorDir, MIRROR_STATE_NAME)
  const indexPath = join(mirrorDir, MIRROR_INDEX_NAME)

  /** 读增量账。坏文件 / 旧版本当空账（只影响「上次导了什么」的叙述，不影响是否要写）。 */
  async function readState() {
    try {
      const parsed = JSON.parse(await readFile(stateFile, 'utf8'))
      if (!parsed || typeof parsed !== 'object' || parsed.version !== STATE_VERSION) return { entries: {} }
      const entries = parsed.entries && typeof parsed.entries === 'object' && !Array.isArray(parsed.entries) ? parsed.entries : {}
      return { entries }
    } catch {
      return { entries: {} }
    }
  }

  /** 副本目录里现在有哪些**可读条目**（点文件与索引不算）。 */
  async function listMirrorNames() {
    const names = await readdir(mirrorDir).catch(() => [])
    return names.filter((n) => isMirrorReadableName(n))
  }

  /**
   * 跑一轮导出。**不抛**：任何失败都进 `errors` 并如实上报（挂载层会写进面板状态）。
   *
   * @param {object} external — `resolveExternal` 的产物
   * @returns {Promise<{ok:boolean, at:number, exposed:number, written:number, unchanged:number,
   *   deleted:number, indexed:boolean, skipped:string[], errors:string[]}>}
   */
  async function run(external) {
    const at = Date.now()
    const report = { ok: true, at, disabled: false, exposed: 0, names: [], written: 0, unchanged: 0, deleted: 0, indexed: false, skipped: [], errors: [] }
    // 开关关着时**什么都不碰**：不清副本、不写账。副本是「可重建的只读快照」，
    // 关掉端点不等于要求删文件；而「关一次清一次」会让下次打开时有一段空窗期。
    if (!external || !external.enabled) {
      report.disabled = true
      return report
    }

    // ── 1. 读主库（只读）─────────────────────────────────────────────
    const scanned = await scan(ctx, '', memoryDir)
    if (scanned.complete === false) {
      report.ok = false
      report.errors.push(`主库目录读不出来，本轮不动副本：${scanned.errors.map((e) => e.code || e.message).join('；') || '未知原因'}`)
      warnLog(ctx, `外部访问导出有问题：${report.errors.join('；')}`)
      return report
    }
    if (scanned.missing === true) {
      report.ok = false
      report.errors.push('主库目录不存在，本轮不动副本（避免把一次盘掉线当成「主库空了」）')
      warnLog(ctx, `外部访问导出有问题：${report.errors.join('；')}`)
      return report
    }

    // ── 2. 问 policy：这一轮该暴露谁 ─────────────────────────────────
    /** name → {content, meta, sha} */
    const desired = new Map()
    for (const file of scanned.files) {
      const meta = parseFrontmatter(file.content)
      if (!isExposed(file.file, meta.tags, external)) continue
      desired.set(file.file, { content: file.content, meta, sha: shaOf(file.content), mtimeMs: file.mtimeMs ?? 0 })
    }
    report.exposed = desired.size
    report.names = [...desired.keys()].sort()

    // ── 3. 落盘（内容 sha 相同就不写）────────────────────────────────
    try {
      await mkdir(mirrorDir, { recursive: true })
    } catch (err) {
      report.ok = false
      report.errors.push(`建不了副本目录（${err?.code ?? err?.message ?? err}）`)
      return report
    }
    const existing = new Set(await listMirrorNames())
    const next = {}
    for (const [name, item] of desired) {
      next[name] = { sha: item.sha, size: Buffer.byteLength(item.content, 'utf8'), mtimeMs: item.mtimeMs }
      const current = existing.has(name) ? await readFile(join(mirrorDir, name), 'utf8').catch(() => null) : null
      if (current !== null && shaOf(current) === item.sha) {
        report.unchanged += 1
        continue
      }
      try {
        await writeFileAtomic(join(mirrorDir, name), item.content)
        report.written += 1
      } catch (err) {
        // 单条写失败不拖垮整轮：报出来、下一轮再来。
        report.ok = false
        report.skipped.push(name)
        report.errors.push(`写副本失败 ${name}：${err?.code ?? err?.message ?? err}`)
      }
    }

    // ── 4. 删掉退出白名单 / 主库已删的副本 ───────────────────────────
    for (const name of existing) {
      if (desired.has(name)) continue
      try {
        await unlink(join(mirrorDir, name))
        report.deleted += 1
      } catch (err) {
        if (err?.code === 'ENOENT') continue
        report.ok = false
        report.errors.push(`删副本失败 ${name}：${err?.code ?? err?.message ?? err}`)
      }
    }

    // ── 5. 副本索引（重新生成；只有真的变了才写）──────────────────────
    const indexText = buildMirrorIndex(
      [...desired].map(([name, item]) => ({ name, title: item.meta.name, description: item.meta.description, tags: item.meta.tags })),
      { stamp: stampHuman(at) },
    )
    const currentIndex = await readFile(indexPath, 'utf8').catch(() => null)
    if (currentIndex !== indexText) {
      try {
        await writeFileAtomic(indexPath, indexText)
        report.indexed = true
      } catch (err) {
        report.ok = false
        report.errors.push(`写副本索引失败：${err?.code ?? err?.message ?? err}`)
      }
    }

    // ── 6. 记账 ─────────────────────────────────────────────────────
    try {
      await writeFileAtomic(stateFile, `${JSON.stringify({ version: STATE_VERSION, at, entries: next }, null, 2)}\n`)
    } catch (err) {
      report.ok = false
      report.errors.push(`写增量账失败：${err?.code ?? err?.message ?? err}`)
    }

    if (report.errors.length > 0) warnLog(ctx, `外部访问导出有问题：${report.errors.join('；')}`)
    return report
  }

  /**
   * 副本里的一条正文（MCP `memory_read` 用）。**不存在就返回 null**，不抛 ——
   * 外部调用方要的是一句「没有这条」，不是一个异常栈。
   */
  async function readMirrorEntry(name) {
    if (!isMirrorReadableName(name)) return null
    try {
      return await readFile(join(mirrorDir, name), 'utf8')
    } catch {
      return null
    }
  }

  /**
   * 副本里**此刻真的能读到**的条目（MCP `memory_list` / `memory_search` 的语料）。
   *
   * 读的是副本目录本身，不是增量账：账里可能记着一条刚被删掉的副本，
   * 而工具面必须只说「现在能读到什么」。
   */
  async function listMirrorEntries() {
    const out = []
    for (const name of await listMirrorNames()) {
      const content = await readFile(join(mirrorDir, name), 'utf8').catch(() => null)
      if (content === null) continue
      const meta = parseFrontmatter(content)
      out.push({
        name,
        title: meta.name || name.replace(/\.md$/i, ''),
        description: meta.description || '',
        type: meta.type || '',
        tags: meta.tags,
        content,
      })
    }
    out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    return out
  }

  /** 记在副本目录里的端点发现文件路径（MCP 层写它）。 */
  const mcpFile = join(mirrorDir, MIRROR_MCP_NAME)

  return { mirrorDir, stateFile, indexPath, mcpFile, run, readMirrorEntry, listMirrorEntries, listMirrorNames, readState }
}
