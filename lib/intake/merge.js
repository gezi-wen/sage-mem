/**
 * intake 层 —— **批准之后**唯一能写主库的地方。
 *
 * 四条纪律：
 *   1. **只有 `create` 能落库**。`patch` 永远不自动写（半成品直接写会毁目标文件），
 *      它只产出一份「建议」，由人复制过去。
 *   2. **排他创建**：写入用 `writeFileExclusive`。写之前查一次主库、写完再看一眼冲突 ——
 *      两步之间被人抢先建了同名文件时报冲突、不覆盖。
 *   3. **判据不在本文件**：合不合法在 `policy.validateSubmission`，该走哪条处置在
 *      `policy.proposeFor`。这里只负责「照着提案动手」。
 *   4. **没有第二套写入协议**：落库走既有的 `writeFileExclusive` 与 `ensureIndexEntry`，
 *      不绕过版本守卫，也不另写一份索引逻辑。
 */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parseFrontmatter, stripFrontmatterBlock } from '../memory/frontmatter.js'
import { frontmatterField } from '../memory/frontmatter.js'
import { ensureIndexEntry } from '../memory/index-file.js'
import { isReserved } from '../memory/naming.js'
import { scanMemoryDirDetailed } from '../memory/scan.js'
import { warnLog, writeFileExclusive } from '../memory/util.js'
import { proposeFor } from './policy.js'

/** 从落盘的提交 markdown 里还原出「批准时要写什么」。 */
function payloadOf(raw) {
  const meta = parseFrontmatter(raw)
  return {
    name: meta.name || frontmatterField(raw, 'name'),
    description: meta.description || '',
    type: meta.type || '',
    tags: meta.tags || [],
    body: stripFrontmatterBlock(raw),
    source: frontmatterField(raw, 'source'),
    submittedAt: frontmatterField(raw, 'submitted_at'),
  }
}

/** 生成写进主库的正文：干净 frontmatter + 原正文（外来那层的 `kind` 等字段不搬进来）。 */
function renderMemoryFile(payload, atISO) {
  const lines = ['---', `name: ${payload.name}`, `description: ${JSON.stringify(payload.description)}`, `type: ${payload.type}`]
  if (payload.tags.length) lines.push(`tags: [${payload.tags.join(', ')}]`)
  lines.push(`source: ${payload.source || 'external'}`)
  lines.push(`imported_at: ${atISO}`)
  lines.push(`updated: ${String(payload.submittedAt || atISO).slice(0, 10)}`, '---', '')
  lines.push(String(payload.body).replace(/^\s+/, '').replace(/\s+$/, ''))
  lines.push('')
  return lines.join('\n')
}

/** 一段正文用于列表预览（压平空白、截断）。 */
function excerptOf(text, max = 200) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max)}…` : flat
}

/**
 * @param {object} opts
 * @param {object} opts.ctx — 宿主上下文（`warnLog` 用）
 * @param {string} opts.memoryDir — 主库目录（**本文件唯一写它的地方**）
 * @param {object} opts.store — `createIntakeStore()` 的产物
 */
export function createIntakeMerger({ ctx, memoryDir, store }) {
  /** 主库现有文件名（一次扫描，供提案与冲突判定共用）。 */
  async function existingNames() {
    const scanned = await scanMemoryDirDetailed(ctx, '', memoryDir)
    if (scanned.complete === false) return { ok: false, names: [], error: '主库目录读不出来，本轮不判冲突' }
    // 目录不存在也不能当「空库」放行：写进去会失败，而且「盘掉线」与「新装」在这里长得一样。
    if (scanned.missing === true) return { ok: false, names: [], error: '主库目录不存在，本轮不判冲突（也不落库）' }
    return { ok: true, names: scanned.files.map((f) => f.file), error: '' }
  }

  /**
   * 面板要的一份总览：待处理条目 + 每条的提案 + 最近报告。
   * 提案**每次现算**（不落盘）：主库随时可能变，缓存提案等于让面板说旧话。
   */
  async function overview({ reportLimit = 5 } = {}) {
    const [items, scan, reports] = await Promise.all([store.listPending(), existingNames(), store.listReports(reportLimit)])
    const out = items.map((item) => {
      const kind = frontmatterField(item.raw, 'kind') || 'new'
      const body = stripFrontmatterBlock(item.raw)
      const proposal = proposeFor(
        kind === 'patch'
          ? { kind: 'patch', name: item.name }
          : { kind: 'new', name: item.name },
        scan.names,
      )
      return {
        id: item.id,
        source: item.source,
        kind,
        name: item.name || '',
        description: item.description || '',
        type: item.type || '',
        submittedAt: item.submittedAt || '',
        action: proposal.action,
        targetFile: proposal.targetFile,
        reason: proposal.reason,
        // 列表只给预览；完整原文在报告里、也在 pending 文件里。
        excerpt: excerptOf(kind === 'patch' ? body.replace(/^## +要改的地方/m, '') : body),
        // patch 的「建议改成」单独给一份：面板上的「复制建议」要的就是这一段（
        // 复制整份 patch 过去反而要人再删两段）。
        suggestion: kind === 'patch' ? String(body.split(/## +建议改成/)[1] ?? '').split(/## +理由/)[0].trim().slice(0, 4000) : '',
      }
    })
    return {
      pending: out.length,
      items: out,
      scanError: scan.ok ? '' : scan.error,
      reports: reports.map((r) => ({ name: r.name, text: r.text.slice(0, 2000) })),
    }
  }

  /**
   * 批准一条 `new` 提交：落进主库 + 补索引 + 记账 + 写报告。
   *
   * 失败一律**不删 pending**（人可以再试或改成拒绝），也不留半份文件：
   * 记忆写入与索引补齐是两步，索引失败只告警（记忆已在盘上，索引是可选件）。
   *
   * @param {string} id
   * @returns {Promise<{ok:boolean, action?:string, targetFile?:string, error?:string, report?:string}>}
   */
  async function approve(id) {
    const item = await store.findPending(id)
    if (!item) return { ok: false, error: '找不到这条待处理提交（可能已被处理）' }
    if (await store.isProcessed(item.id)) return { ok: false, error: '这条提交已经处理过了' }

    const raw = await readFile(join(store.intakeDir, 'agents', item.agentId, 'pending', `${item.id}.md`), 'utf8').catch(() => null)
    if (raw === null) return { ok: false, error: '读不到提交正文（文件可能已被移走）' }
    // patch **永远不自动写**：它不是一份成品，直接落盘会毁掉目标文件。这里先拦，不靠面板禁用按钮。
    if ((frontmatterField(raw, 'kind') || 'new') === 'patch') {
      return { ok: false, action: 'manual', error: '这是修改建议（patch）：插件不会自动写主库，请在面板里复制建议后手工并入' }
    }
    const payload = payloadOf(raw)
    const scan = await existingNames()
    if (!scan.ok) return { ok: false, error: scan.error }
    const proposal = proposeFor({ kind: 'new', name: payload.name }, scan.names)
    if (proposal.action !== 'create') {
      return { ok: false, action: proposal.action, targetFile: proposal.targetFile, error: proposal.reason }
    }
    // 用户声明的保护名（`reserved.json`）在真落盘前再兜一道：policy 只认识两个内置名。
    //
    // ⚠️ 2026-12-05 修：原来这里是 `RESERVED_FILES.has(String(targetFile).toLowerCase())` ——
    // **直接小写，丢了 `basename`**。于是 `targetFile = '../MEMORY.md'` 比对的是 `'../memory.md'`，
    // 不在 `RESERVED_FILES` 里 → 放行 → `join(memoryDir, '../MEMORY.md')` 写到目录外。
    // `isReserved` 走 `nameKey`（`basename(...).toLowerCase()`），那半正是挡路径成分的。
    // 第一道闸门现在放在 `proposeFor` 里（名字合法性），这里是第二道（保留名）。
    if (isReserved(proposal.targetFile)) {
      return { ok: false, action: 'reject', targetFile: proposal.targetFile, error: '目标是保留名（索引 / 流水 / 用户声明的保护名），不接受外来写入' }
    }

    const at = Date.now()
    const atISO = new Date(at).toISOString()
    try {
      await writeFileExclusive(join(memoryDir, proposal.targetFile), renderMemoryFile(payload, atISO))
    } catch (err) {
      if (err?.code === 'EEXIST') {
        return { ok: false, action: 'conflict', targetFile: proposal.targetFile, error: '目标文件已经存在（两次检查之间新建的），未覆盖' }
      }
      return { ok: false, error: `写主库失败（${err?.code ?? err?.message ?? err}）` }
    }
    const indexed = await ensureIndexEntry(memoryDir, proposal.targetFile).catch((err) => {
      warnLog(ctx, `外来提交：补索引失败（${err?.message ?? err}）`)
      return { ok: false }
    })
    if (indexed && indexed.ok === false) warnLog(ctx, `外来提交：补索引失败（${indexed.error}）`)

    await store.consume(item.id)
    await store.markProcessed(item.id, { action: 'approve', target: proposal.targetFile, note: payload.source })
    const report = await store.writeReport({
      submission: { kind: 'new', name: payload.name, source: payload.source, body: payload.body },
      proposal,
      result: `已写入主库：${proposal.targetFile}（索引 ${indexed && indexed.added ? '已补' : '未变或无索引'}）`,
      id: item.id,
      at,
    })
    await store.audit({ at, source: payload.source, action: 'approve', target: proposal.targetFile, result: 'written' })
    return { ok: true, action: 'create', targetFile: proposal.targetFile, report }
  }

  /** 拒绝一条提交（原件留档在 `rejected/`，不删）。 */
  async function reject(id, reason = '') {
    const item = await store.findPending(id)
    if (!item) return { ok: false, error: '找不到这条待处理提交（可能已被处理）' }
    const kind = frontmatterField(item.raw, 'kind') || 'new'
    const scan = await existingNames()
    const proposal = proposeFor({ kind, name: item.name }, scan.names)
    const result = await store.reject(item.id, reason)
    if (!result.ok) return result
    await store.writeReport({
      submission: { kind, name: item.name, source: item.source, body: stripFrontmatterBlock(item.raw) },
      proposal,
      result: `已拒绝${reason ? `：${reason}` : ''}`,
      id: item.id,
    })
    return { ok: true, id: item.id }
  }

  return { overview, approve, reject, existingNames }
}
