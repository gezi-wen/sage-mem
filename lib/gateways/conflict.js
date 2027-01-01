/**
 * ConflictGateway（冲突裁决入口，conflict.* 7 个 remote）。
 * 阶段 3 从 lib/index.js 整段迁入；serializeByKey 串行化随类保留在本文件顶层。
 */
import { TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { MEMORY_DIR, STATE_ROOT } from '../memory/config.js'
import { listConflicts, patchConflict, readConflict, removeConflict, summarizeConflict } from '../memory/conflicts.js'
import { invalidateMemory, undoMemoryInvalidation } from '../memory/arbitrate.js'
import { serializeByKey } from '../memory/util.js'
import { resolveSyncConflict } from '../sync/resolve.js'
import { markRemote } from './mark-remote.js'

/**
 * 2.0.0 的裁决入口：冲突队列的「可列、可读、可裁、可撤销」。单独一个 namespace（`conflict`）
 * 不并进 `memory`：这一层会**写用户的记忆文件**，与 memory 的读写正文不是一个权限面。
 *
 * 四条硬约束（`docs/2.0.0-plan.md` §5.5 / §7.3 / §7.6）：① 先写文件、后改记录（反过来会出现
 * 「记录说已裁决、文件没改」的半态，用户再也看不到它）；② `invalidate` 只能写这条记录自己提到的
 * 那一方（`file` / `otherFile`，文件名再过 `safeName` 闸门），防「借裁决入口写任意记忆文件」；
 * ③ 失败一律返回对象、绝不抛，`ok` 只在真的做了报告里那件事时为 true；④ 写路径走宿主
 * `fs.writeText`：版本守卫 + 逐次沙箱策略（收窄到记忆目录），与 autodream 同一口径。
 */
export class ConflictGateway extends TypertRemoteService {
  /**
   * @param {object} ctx
   * @param {(name: string, content: string, opts?: object) => Promise<object>} [writeMemory]
   *   记忆正文的写通道（本类 `MemoryGateway.writeFile`，三条闸门 + 版本守卫都在那边）。
   *   只在 `applyResolution` 的「留远端」分支用到；缺了就回 `unsupported`，绝不自己另写一份。
   */
  constructor(ctx, writeMemory) {
    super(ctx, 'conflict')
    this.writeMemory = typeof writeMemory === 'function' ? writeMemory : null
  }

  /** 解析「这次要标的是哪一方」：只能是记录里的 file 或 otherFile，否则 null。 */
  targetOf(record, requested) {
    const file = typeof requested === 'string' && requested !== '' ? requested : record.file
    if (file !== record.file && file !== record.otherFile) return null
    return file
  }

  /** 列全部记录的**摘要**（不含两份正文：一份记录正文上限 96 KB，列表不该整批搬运）。 */
  async list() {
    const listed = await listConflicts({ stateRoot: STATE_ROOT })
    if (!listed.ok) return { ok: false, code: listed.code, error: listed.error }
    const items = listed.items.map(summarizeConflict)
    return {
      ok: true,
      items,
      broken: [...listed.broken],
      ignored: [...listed.ignored],
      counts: { open: items.filter((i) => i.status === 'open').length, total: items.length },
    }
  }

  /** 读一条完整记录（含两份正文）。 */
  async read(opts) {
    const read = await readConflict(opts?.id, { stateRoot: STATE_ROOT })
    if (!read.ok) return { ok: false, code: read.code, error: read.error }
    return { ok: true, record: read.record, warnings: [...read.warnings] }
  }

  /**
   * 把记录里的一方标为失效：写记忆 frontmatter 的 `invalid_at`（+ 指向另一方的
   * `superseded_by`），**再**把记录改成已裁决。
   *
   * 幂等：同一方重复点，文件不重写（`invalidateMemory` 里判），记录也已 resolved，
   * 直接回原收据。
   */
  async invalidate(opts) {
    const read = await readConflict(opts?.id, { stateRoot: STATE_ROOT })
    if (!read.ok) return { ok: false, code: read.code, error: read.error }
    const record = read.record
    if (record.kind !== 'contradiction') {
      return {
        ok: false,
        code: 'invalid',
        error: '只有矛盾型（contradiction）记录能标失效：写失败型的那份盘上内容仍是现行版本，标失效会把有效记忆藏起来',
      }
    }
    const target = this.targetOf(record, opts?.file)
    if (!target) {
      return { ok: false, code: 'invalid', error: 'file 必须是这条记录里的 file 或 otherFile（不能借裁决入口写别的记忆）' }
    }
    if (record.status !== 'open') {
      if (record.status === 'resolved' && record.decision === 'invalidate' && record.invalidatedFile === target) {
        return {
          ok: true,
          record,
          wrote: { file: target, invalidAt: record.decidedAt || '', version: record.appliedVersion || '' },
        }
      }
      return { ok: false, code: 'invalid_transition', error: '这条记录已经裁决过了；要改判断先撤销，再重新裁决' }
    }

    // 事件时间由这一层给（纯函数不读时钟）：裁决时间就是失效时间 —— 用户此刻决定「从现在起不作数」。
    const invalidAt = new Date().toISOString()
    const otherFile = target === record.file ? record.otherFile : record.file
    const written = await invalidateMemory(
      { ctx: this.ctx, memoryDir: MEMORY_DIR },
      { file: target, invalidAt, supersededBy: otherFile },
    )
    if (!written.ok) return { ok: false, code: written.code, error: written.error }

    const patched = await patchConflict(
      record.id,
      {
        status: 'resolved',
        decision: 'invalidate',
        decidedAt: invalidAt,
        appliedVersion: written.version,
        invalidatedFile: target,
      },
      { stateRoot: STATE_ROOT },
    )
    if (!patched.ok) {
      // 文件已经改了、记录没改成 —— 这个方向是**可重试**的（再点一次幂等，只补记录），
      // 与「记录已裁决、文件没改」相反。如实报失败，别把半态说成成功。
      return {
        ok: false,
        code: patched.code,
        error: `记忆已标失效，但冲突记录状态没更新成功（再点一次即可，写入是幂等的）：${patched.error ?? ''}`,
      }
    }
    return { ok: true, record: patched.record, wrote: { file: written.file, invalidAt, version: written.version } }
  }

  /** 标记「看过、决定不管」：只改记录，不碰记忆文件。 */
  async dismiss(opts) {
    const read = await readConflict(opts?.id, { stateRoot: STATE_ROOT })
    if (!read.ok) return { ok: false, code: read.code, error: read.error }
    // 2.1.8（N02）：已裁决为「标失效」的记录不能直接驳回 —— 记忆上的失效标记还在，
    // 驳回只会让它变成一条没有撤销入口的孤儿标记。要收掉判断请先撤销。
    if (read.record.status === 'resolved' && read.record.decision === 'invalidate') return { ok: false, code: 'invalid_transition', error: '这条记录已裁决为失效且记忆仍带失效标记：先撤销，再决定要不要驳回' }
    // 记录里的 `note` 是冲突的由来（写进记录那一刻的事实），裁决理由**不覆盖**它 ——
    // 覆盖等于把证据改写成结论。
    const patched = await patchConflict(
      read.record.id,
      { status: 'dismissed', decision: 'dismiss', decidedAt: new Date().toISOString() },
      { stateRoot: STATE_ROOT },
    )
    if (!patched.ok) return { ok: false, code: patched.code, error: patched.error }
    return { ok: true, record: patched.record }
  }

  /**
   * 撤销失效：删掉 frontmatter 里那两行，再把记录退回「已驳回」。
   *
   * 状态机不允许回到 `open`（判断理由会丢），所以撤销后的落地状态是 `dismissed` ——
   * 界面文案要说明「已撤销、记忆重新参与注入」，而不是「又变回待裁决」。
   */
  async undo(opts) {
    const read = await readConflict(opts?.id, { stateRoot: STATE_ROOT })
    if (!read.ok) return { ok: false, code: read.code, error: read.error }
    const record = read.record
    if (record.decision !== 'invalidate') {
      return { ok: false, code: 'invalid_transition', error: '这条记录没有标过失效，没有可撤销的标记' }
    }
    const target = record.invalidatedFile || record.file
    const cleared = await undoMemoryInvalidation({ ctx: this.ctx, memoryDir: MEMORY_DIR }, target, record.decidedAt ? { expectedInvalidAt: record.decidedAt, expectedSupersededBy: target === record.file ? record.otherFile : record.file } : undefined)
    if (!cleared.ok) return { ok: false, code: cleared.code, error: cleared.error }

    const patched = await patchConflict(
      record.id,
      { status: 'dismissed', decision: '', decidedAt: '', appliedVersion: '', invalidatedFile: '' },
      { stateRoot: STATE_ROOT },
    )
    if (!patched.ok) {
      return {
        ok: false,
        code: patched.code,
        error: `失效标记已撤销，但冲突记录状态没更新成功（再点一次即可，写入是幂等的）：${patched.error ?? ''}`,
      }
    }
    return { ok: true, record: patched.record, cleared: { file: cleared.file } }
  }

  /**
   * 删掉一条记录（清理；不动记忆文件本身）。危险动作，两段式确认在界面侧。
   *
   * ⚠️ 方法名**不能叫 `remove`**：DSH 的客户端 RemoteNamespaceService 是 Cordis Service 的
   * 子类，`remove` 在它的原型上已被占用 —— 客户端声明同名方法会在 mountContribution 的
   * `assertMethodAvailable` 直接抛错，**整个 client 插件 activate 失败**（不是单个按钮失效）。
   * 2026-10-27 真机复现（`client api: method "conflict/remove" conflicts with its namespace service`）。
   * 所以两端统一用 `removeRecord`，id 也一起改；契约不承诺 remote 方法名（契约 §7），
   * 这条改名不影响对外承诺。
   */
  async removeRecord(opts) {
    // 2.1.8（N02）：删掉一条「记忆仍标着失效」的记录等于删掉撤销入口 —— 标记就永久留在了
    // 用户文件里。先撤销、再删记录。读不出来（坏记录）时照旧允许删：那是清理坏数据的出路。
    const cur = await readConflict(opts?.id, { stateRoot: STATE_ROOT })
    if (cur.ok && cur.record.status === 'resolved' && cur.record.decision === 'invalidate') return { ok: false, code: 'invalid_transition', error: '这条记录的记忆仍标着失效：先撤销（撤销会清掉标记）再删记录' }
    const removed = await removeConflict(opts?.id, { stateRoot: STATE_ROOT })
    if (!removed.ok) return { ok: false, code: removed.code, error: removed.error }
    return { ok: true }
  }

  /**
   * 3.0.0：裁决一条**跨设备**冲突（`docs/3.0.0-arbitration-ui.md` §3.4）。
   *
   * 三条出路，判据是「保留哪一份」（不是「操作谁」）：
   *   - `local`  —— 保本地那份，把本地正文推到远端（远端在这期间又变过就 STALE，一个字不写）
   *   - `remote` —— 保远端那份，把远端正文写回本地（带 `expectedRevision`，本地被改过就拒）
   *   - `manual` —— 人自己改，插件一个字节都不写
   *
   * 这一层只做三件事：把 id / choice 收成字符串、把**写盘通道**注进去、把回来的收据补齐成
   * 结果 schema 的形状。判断全在 `lib/sync/resolve.js`（状态机、基线、上行协议都在那里，
   * 单测 `test/sync-arbitration-test.mjs` 逐条守着）—— 这里再判一遍就是第二个真相源。
   *
   * 失败**不抛**：`{ ok:false, code, error }` 与其余六条同一种回执风格。同时六个「回声」字段
   * （choice / wrote / baseUpdated / status / recordId）一个都不省 —— 结果 schema 里它们必填，
   * 而界面要靠 `wrote` 说清「已经写到远端了，只是记录没改成」这种半态，不能在传输层被 strip。
   */
  async applyResolution(opts) {
    const id = typeof opts?.id === 'string' ? opts.id : ''
    const choice = String(opts?.choice ?? '')
    let res
    try {
      res = await resolveSyncConflict({
        id,
        choice,
        memoryDir: MEMORY_DIR,
        stateRoot: STATE_ROOT,
        // 拿不到写通道时**照样调**：resolve 会把 `remote` 这一支判成 `unsupported`，
        // 而 `local` / `manual` 不需要它（少一条通道不该让另外两条路也走不通）。
        deps: { writeMemory: this.writeMemory ?? undefined },
      })
    } catch (err) {
      return {
        ok: false,
        code: 'sync_failed',
        error: `错误：sync_failed — ${err?.message ?? err}`,
        choice,
        wrote: 'none',
        baseUpdated: false,
        status: '',
        recordId: id,
      }
    }
    const receipt = {
      ok: res?.ok === true,
      choice: String(res?.choice ?? choice),
      // 只有 resolve 明确说过的那两个值才算「写成了」；其余一律 `none`（不猜）。
      wrote: res?.wrote === 'remote' || res?.wrote === 'local' ? res.wrote : 'none',
      baseUpdated: res?.baseUpdated === true,
      status: String(res?.status ?? ''),
      recordId: String(res?.recordId ?? id),
    }
    // 基线写不进去是**部分成功**：文件已经写成，所以 baseError 与 code / error 分开报。
    if (res?.baseError) receipt.baseError = String(res.baseError)
    if (!receipt.ok) {
      receipt.code = String(res?.code ?? 'sync_failed')
      receipt.error = String(res?.error ?? `错误：${receipt.code} — 裁决没有完成`)
    }
    return receipt
  }
}

markRemote(ConflictGateway, 'list', 'list')
markRemote(ConflictGateway, 'read', 'read')
markRemote(ConflictGateway, 'invalidate', 'invalidate')
markRemote(ConflictGateway, 'dismiss', 'dismiss')
markRemote(ConflictGateway, 'undo', 'undo')
markRemote(ConflictGateway, 'removeRecord', 'removeRecord')
markRemote(ConflictGateway, 'applyResolution', 'applyResolution')

// 2.1.8（N02）：裁决入口整段按冲突 id 串行（第二方进队后重新读状态；理由见 util.js 的 serializeByKey）。
// 3.0.0 的 `applyResolution` 一并纳入：它同样「先读记录、再写文件、再改记录」，
// 两次并发点击若各自读到 open，就会各写一次正文（远端那一条甚至会被推两次）。
serializeByKey(ConflictGateway, ['invalidate', 'dismiss', 'undo', 'removeRecord', 'applyResolution'])
