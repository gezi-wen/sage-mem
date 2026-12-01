/**
 * intake 层 —— **唯一**写 `intake/` 目录的地方（IO 与副作用层）。
 *
 * 三条纪律：
 *   1. **只写 intake，不写主库**。落盘、归档、报告、审计都在这里；主库那条路在 `merge.js`。
 *   2. **不做判据**。合不合法在 `policy.js`，该不该收由人决定 —— 这里只负责「放进去 / 挪走 / 记账」。
 *   3. **失败要出声**。写不进 `pending/` 时调用方要能拿到原因（提交方那边会看到 `isError`）；
 *      报告与审计写失败只告警，不影响已经完成的处置。
 */
import { appendFile, mkdir, readdir, readFile, rename, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { frontmatterField } from '../memory/frontmatter.js'
import { warnLog, writeFileAtomic } from '../memory/util.js'
import { stampCompact, stampHuman } from '../shared/stamp.js'
import { renderReport, renderSubmission } from './policy.js'

/** 状态账的格式版本。 */
const STATE_VERSION = 1

let seq = 0

/**
 * @param {object} opts
 * @param {object} opts.ctx — 宿主上下文（只为 `warnLog`）
 * @param {string} opts.stateRoot — 状态根；intake 落 `join(stateRoot, 'intake')`
 */
export function createIntakeStore({ ctx, stateRoot }) {
  const intakeDir = join(stateRoot, 'intake')
  const agentsDir = join(intakeDir, 'agents')
  const reportsDir = join(intakeDir, 'reports')
  const stateFile = join(intakeDir, 'state.json')
  const auditFile = join(intakeDir, 'audit.jsonl')

  /** 读状态账（坏文件当空账：最坏后果是同一条被再审一次，不会误删任何东西）。 */
  async function readState() {
    try {
      const parsed = JSON.parse(await readFile(stateFile, 'utf8'))
      if (!parsed || typeof parsed !== 'object' || parsed.version !== STATE_VERSION) return { version: STATE_VERSION, processed: {} }
      const processed = parsed.processed && typeof parsed.processed === 'object' ? parsed.processed : {}
      return { version: STATE_VERSION, processed }
    } catch {
      return { version: STATE_VERSION, processed: {} }
    }
  }

  async function writeState(state) {
    await mkdir(intakeDir, { recursive: true })
    await writeFileAtomic(stateFile, `${JSON.stringify(state, null, 2)}\n`)
  }

  /** 提交 id：时间戳 + 进程内序号 + 随机尾巴（同一毫秒里连提两条也不会撞）。 */
  function nextId(at = Date.now()) {
    seq += 1
    const rand = Math.random().toString(16).slice(2, 6)
    return `${stampCompact(at)}-${seq.toString(36)}${rand}`
  }

  /**
   * 把一份**已校验**的提交落进 `pending/`。
   *
   * @param {object} submission — `policy.validateSubmission()` 的产物
   * @param {number} [at]
   * @returns {Promise<{ok:true, id:string, agentId:string, file:string} | {ok:false, error:string}>}
   */
  async function save(submission, at = Date.now()) {
    const agentId = String(submission?.source ?? '').trim()
    if (agentId === '') return { ok: false, error: '提交缺少 source' }
    const id = nextId(at)
    const dir = join(agentsDir, agentId, 'pending')
    const file = join(dir, `${id}.md`)
    try {
      await mkdir(dir, { recursive: true })
      await writeFileAtomic(file, renderSubmission(submission, new Date(at).toISOString()))
    } catch (err) {
      const error = `写不进 pending（${err?.code ?? err?.message ?? err}）`
      warnLog(ctx, `外来提交：${error}`)
      return { ok: false, error }
    }
    await audit({ at, source: agentId, action: 'submit', target: `${agentId}/${id}`, result: `pending（${submission.kind}）` })
    return { ok: true, id, agentId, file }
  }

  /** 一条待处理提交的元数据（从落盘的 markdown 里读回来，不另存一份索引）。 */
  function describe(agentId, id, raw) {
    return {
      id,
      agentId,
      raw,
      kind: frontmatterField(raw, 'kind'),
      source: frontmatterField(raw, 'source') || agentId,
      submittedAt: frontmatterField(raw, 'submitted_at'),
      name: frontmatterField(raw, 'name'),
      description: frontmatterField(raw, 'description'),
      type: frontmatterField(raw, 'type'),
    }
  }

  /** 列出全部待处理提交（按 id 倒序 = 新的在前）。 */
  async function listPending() {
    const out = []
    let agents = []
    try {
      agents = await readdir(agentsDir, { withFileTypes: true })
    } catch {
      return out
    }
    for (const agent of agents) {
      if (!agent.isDirectory()) continue
      const dir = join(agentsDir, agent.name, 'pending')
      let names = []
      try {
        names = await readdir(dir)
      } catch {
        continue
      }
      for (const name of names) {
        if (!name.endsWith('.md')) continue
        const raw = await readFile(join(dir, name), 'utf8').catch(() => null)
        if (raw === null) continue
        out.push(describe(agent.name, name.replace(/\.md$/, ''), raw))
      }
    }
    out.sort((a, b) => (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))
    return out
  }

  /** 按 id 找一条待处理提交（找不到返回 null）。 */
  async function findPending(id) {
    const want = String(id ?? '')
    if (want === '') return null
    const pending = await listPending()
    return pending.find((p) => p.id === want) ?? null
  }

  /** 拒绝：把原件留档到 `rejected/`，不删。 */
  async function reject(id, reason = '') {
    const item = await findPending(id)
    if (!item) return { ok: false, error: '找不到这条待处理提交（可能已被处理）' }
    const from = join(agentsDir, item.agentId, 'pending', `${item.id}.md`)
    const to = join(agentsDir, item.agentId, 'rejected', `${item.id}.md`)
    try {
      await mkdir(join(agentsDir, item.agentId, 'rejected'), { recursive: true })
      await rename(from, to)
    } catch (err) {
      return { ok: false, error: `挪进 rejected 失败（${err?.code ?? err?.message ?? err}）` }
    }
    await markProcessed(item.id, { action: 'reject', target: item.name, note: reason })
    await audit({ source: item.source, action: 'reject', target: item.name || item.id, result: reason || '已拒绝' })
    return { ok: true, id: item.id, file: to }
  }

  /** 批准后的收尾：删掉 pending 原件（全文已在报告里），状态账记一笔。 */
  async function consume(id) {
    const item = await findPending(id)
    if (!item) return { ok: false, error: '找不到这条待处理提交（可能已被处理）' }
    const file = join(agentsDir, item.agentId, 'pending', `${item.id}.md`)
    try {
      await unlink(file)
    } catch (err) {
      if (err?.code !== 'ENOENT') warnLog(ctx, `外来提交：删 pending 失败（${err?.code ?? err?.message ?? err}）`)
    }
    return { ok: true, item }
  }

  /** 状态账：这条 id 已经被处置过（幂等用）。 */
  async function markProcessed(id, info) {
    const state = await readState()
    state.processed[id] = { at: Date.now(), ...info }
    try {
      await writeState(state)
    } catch (err) {
      warnLog(ctx, `外来提交：写状态账失败（${err?.code ?? err?.message ?? err}）`)
    }
  }

  async function isProcessed(id) {
    const state = await readState()
    return !!state.processed[String(id ?? '')]
  }

  /** 审计：一行一条 JSON（只追加，不改历史）。 */
  async function audit(entry) {
    const line = JSON.stringify({
      at: new Date(entry.at ?? Date.now()).toISOString(),
      time: stampHuman(entry.at ?? Date.now()),
      source: entry.source ?? '',
      action: entry.action ?? '',
      target: entry.target ?? '',
      result: entry.result ?? '',
    })
    try {
      await mkdir(intakeDir, { recursive: true })
      // 追加用 appendFile：审计是「只追加的流水」。整份读-改-写在两个进程同时记账时会丢行，
      // 而审计最不能接受的就是「少了一行」—— 那正是要查的那条。
      await appendFile(auditFile, `${line}\n`, 'utf8')
    } catch (err) {
      warnLog(ctx, `外来提交：写审计失败（${err?.code ?? err?.message ?? err}）`)
    }
  }

  /** 写一份人读报告；返回文件名（失败不抛）。 */
  async function writeReport({ submission, proposal, result, id, at = Date.now() }) {
    const atISO = new Date(at).toISOString()
    const name = `${stampCompact(at)}-${id}.md`
    try {
      await mkdir(reportsDir, { recursive: true })
      await writeFileAtomic(join(reportsDir, name), renderReport({ submission, proposal, result, atISO }))
      return name
    } catch (err) {
      warnLog(ctx, `外来提交：写报告失败（${err?.code ?? err?.message ?? err}）`)
      return ''
    }
  }

  /** 最近 N 份报告（新的在前）。 */
  async function listReports(limit = 5) {
    let names = []
    try {
      names = await readdir(reportsDir)
    } catch {
      return []
    }
    const picked = names.filter((n) => n.endsWith('.md')).sort((a, b) => (a < b ? 1 : a > b ? -1 : 0)).slice(0, Math.max(1, limit))
    const out = []
    for (const name of picked) {
      const text = await readFile(join(reportsDir, name), 'utf8').catch(() => '')
      out.push({ name, text })
    }
    return out
  }

  return {
    intakeDir,
    stateFile,
    auditFile,
    save,
    listPending,
    findPending,
    reject,
    consume,
    markProcessed,
    isProcessed,
    audit,
    writeReport,
    listReports,
  }
}
