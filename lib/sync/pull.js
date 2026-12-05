/**
 * sync 层 —— **拉取 wiring**（2.28.0）。跨设备第 2 步：把「一侧动过」的文件搬过来。
 *
 * 这里只做**顺序与错误处理**，判据全在 `policy.js`：
 *   先看清楚（`check.js`）→ 折成计划（`planPull`）→ 预演就到此为止 →
 *   真要动手时才拉正文（`content.js`）→ 逐文件处理 → 只把成功的那些推进基线。
 *
 * 三处顺序是有意为之，别调换：
 *   1. **预演不拉正文**。差异可能在几十个文件上，预演一个字节都不该占用带宽 ——
 *      更重要的是，「预演不写盘」这条承诺不能靠「拉了但没写」来成立。
 *   2. **备份先于覆盖**。备份失败就**不覆盖**：一份没有退路的覆盖，出问题时无法解释。
 *   3. **冲突不推进基线**。推进了就等于「这次差异已经处理过」，下次检查再也看不见它；
 *      而冲突项实际上还没被任何人裁决，主库里只有本地那一版。
 *
 * 没有第二套账本：动作痕迹 = `base.json`（成功了什么）+ 冲突记录（留了什么）+ 备份目录
 * （覆盖前长什么样）。再加一份 `actions.jsonl` 只会让「以哪个为准」变成新问题。
 */
import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { buildConflict, listConflicts, sameConflict, writeConflict } from '../memory/conflicts.js'
import { ensureIndexEntry } from '../memory/index-file.js'
import { writeFileAtomic } from '../memory/util.js'
import { stampCompact } from '../shared/stamp.js'
import { readBase, writeBase } from './base.js'
import { runSyncCheck } from './check.js'
import { fetchRemoteContents } from './content.js'
import { CLASS_LABEL, planPull, pullSummary, renderPullReport } from './policy.js'

/**
 * 一次拉取最多处理多少个文件。
 *
 * 这个数不是性能上限，是**语义护栏**：本地库基本为空时，远端 130 个文件全会被判成
 * 「远端新增」，一次搬 130 个等同于「整库首次搬迁」 —— 那种事该用 `scp -r` 明确做一次，
 * 而不是藏在一个增量同步工具里。撞上这条说明用法不对，报错比默默搬完有用。
 */
const MAX_PULL_FILES = 50

/**
 * 跑一次跨设备拉取。
 *
 * @param {object} input
 * @param {string} input.memoryDir — 记忆目录（读写）
 * @param {string} input.stateRoot — 状态根（基线 / 备份 / 来件正文）
 * @param {string} input.host — ssh 主机别名
 * @param {string} input.remotePath — 远端记忆目录
 * @param {boolean} [input.apply=false] — 默认预演；只有显式 true 才写盘
 * @param {number} [input.now]
 * @param {number} [input.timeoutMs] — ssh 整体超时（默认见 `remote.js`）
 * @param {object} [input.deps] — 注入点（测试用）
 * @returns {Promise<object>}
 */
export async function runSyncPull({
  memoryDir,
  stateRoot,
  host,
  remotePath,
  apply = false,
  now = Date.now(),
  timeoutMs,
  deps = {},
}) {
  const at = new Date(now).toISOString()

  const fetchContents = deps.fetchContents ?? fetchRemoteContents
  const writeMemory = deps.writeMemory
  const writeAtomic = deps.writeFileAtomic ?? writeFileAtomic
  const ensureIndex = deps.ensureIndexEntry ?? ensureIndexEntry
  const buildConflictFn = deps.buildConflict ?? buildConflict
  const writeConflictFn = deps.writeConflict ?? writeConflict
  const listConflictsFn = deps.listConflicts ?? listConflicts
  const sameConflictFn = deps.sameConflict ?? sameConflict
  const readBaseFn = deps.readBase ?? readBase
  const writeBaseFn = deps.writeBase ?? writeBase
  // 本地读：默认真读盘（备份与冲突都要用到本地那一版正文）。
  const readLocal = deps.readLocalFile ?? ((name) => readFile(join(memoryDir, name), 'utf8'))

  // ── ① 看清楚（复用 2.27.0 的整条链，且**不写基线**）──
  const check = await runSyncCheck({
    memoryDir,
    stateRoot,
    host,
    remotePath,
    updateBase: false,
    now,
    timeoutMs,
    deps: {
      fetchRemoteManifest: deps.fetchRemoteManifest,
      localManifest: deps.localManifest,
      readBase: readBaseFn,
      writeBase: writeBaseFn,
      remoteRun: deps.remoteRun,
    },
  })

  // ── ② 折成计划 ──
  const plan = planPull(check.result)
  const summary = pullSummary(plan)
  const todo = plan.filter((p) => p.action !== 'skip')

  const base = {
    ok: true,
    at,
    host,
    remotePath,
    hasBase: check.hasBase,
    applied: false,
    baseUpdated: false,
    plan,
    summary,
    results: [],
    skippedRemote: check.skippedRemote,
    skippedLocal: check.skippedLocal,
  }

  if (todo.length > MAX_PULL_FILES) {
    return {
      ...base,
      ok: false,
      code: 'too_many',
      error:
        `错误：too_many — 这次有 ${todo.length} 个文件可以搬，超过单次上限 ${MAX_PULL_FILES}。`
        + `本地库大概是空的 —— 整库首次搬迁请用 scp 明确做一次，别走增量同步。`,
      report: renderPullReport({
        plan, host, remotePath, at, apply: false, hasBase: check.hasBase,
        skippedRemote: check.skippedRemote, skippedLocal: check.skippedLocal,
      }),
    }
  }

  // ── ③ 预演：到此为止，一个字节都不读也不写 ──
  if (!apply) {
    return { ...base, report: renderPullReport({
      plan, host, remotePath, at, apply: false, hasBase: check.hasBase,
      skippedRemote: check.skippedRemote, skippedLocal: check.skippedLocal,
    }) }
  }

  if (typeof writeMemory !== 'function') {
    return { ...base, ok: false, code: 'unsupported', error: '错误：unsupported — 拉取需要写入通道，但这次装配没给（内部错误）' }
  }
  if (todo.length === 0) {
    return { ...base, report: renderPullReport({
      plan, host, remotePath, at, apply: true, hasBase: check.hasBase,
      skippedRemote: check.skippedRemote, skippedLocal: check.skippedLocal,
    }) }
  }

  // ── ④ 只拉要处理的那些（skip 一条命令都不发）──
  const stamp = stampCompact(now)
  const backupDir = join(stateRoot, 'sync', 'backup', stamp)
  const incomingDir = join(stateRoot, 'sync', 'incoming', stamp)
  const contents = await fetchContents({
    host,
    remotePath,
    names: todo.map((p) => p.name),
    ...(Number.isFinite(timeoutMs) ? { timeoutMs } : {}),
    ...(deps.contentRun ? { run: deps.contentRun } : {}),
  })

  const results = []
  const done = [] // 成功落进主库的：{ name, sha }

  // 队列里已经挂着的 open 记录。同一条冲突每次跑都会造出一个新的时间戳 id，
  // 靠 id 去重是不够的 —— 必须在建之前比对「是不是同一件事」。
  const openConflicts = []
  try {
    const listed = await listConflictsFn({ stateRoot })
    if (listed?.ok) openConflicts.push(...listed.items.filter((r) => r?.status === 'open'))
  } catch {
    // 读不出来就当没有：最坏后果是同一件事多一条记录，不会丢任何东西。
  }

  /** 记一条冲突：「两份都留下」的唯一实现。 */
  async function keepBoth({ name, className, remoteText, localText, expectSha, actualSha, note }) {
    const record = buildConflictFn({
      kind: 'external_change',
      file: name,
      incoming: remoteText,
      onDisk: String(localText ?? ''),
      // 两个版本字段在这里的含义（与「写失败」那条路的直觉不同，写清楚免得下一个人猜）：
      //   expectedVersion = **本地那一版**（报告那一刻的 sha）—— 对应 `onDisk`
      //   actualVersion   = **远端那一版** —— 对应 `incoming`
      expectedVersion: expectSha ?? '',
      actualVersion: actualSha ?? '',
      note: `跨设备同步：${CLASS_LABEL[className] ?? className}${note ? `｜${note}` : ''}`,
      tool: 'memory_sync_pull',
      // 3.0.0：这条冲突是**跨设备同步**造的，且能指着具体是哪台远端 / 哪个目录 ——
      // 面板靠它把「跨设备差异」与本地冲突分开渲染。`kind` 分不开这两种：
      // 这里的 `external_change` 与本地 autodream 撞上的那一类是同名同义的。
      origin: 'sync',
      host,
      remotePath,
      at,
    })
    // 队列里已经有「同一件事」就不再建第二条。判据走 `sameConflict`（同一判据只许一份实现）：
    // 每次运行的 `at` 不同、id 的时间戳前缀也就不同，光靠 id 去重是不够的。
    const twin = openConflicts.find((r) => sameConflictFn(r, record))
    if (twin) return { ok: true, id: twin.id, reused: true }

    try {
      await mkdir(incomingDir, { recursive: true })
      await writeAtomic(join(incomingDir, name), remoteText)
    } catch (err) {
      // 正文存不下来就不建记录：一条指向「不存在的那份」的记录比没有记录更误导。
      return { ok: false, code: 'io_error', error: `远端正文存不进 ${incomingDir}（${err?.code ?? err?.message ?? err}）` }
    }
    const written = await writeConflictFn(record, { stateRoot })
    if (!written?.ok) {
      return { ok: false, code: written?.code ?? 'io_error', error: written?.error ?? '冲突记录写不进去' }
    }
    openConflicts.push(record)
    return { ok: true, id: record.id }
  }

  for (const item of todo) {
    const got = contents?.get?.(item.name)
    if (!got || !got.ok) {
      results.push({
        name: item.name,
        status: 'failed',
        code: got?.code ?? 'io_error',
        error: got?.error ?? '没有拿到远端正文',
      })
      continue
    }
    // 清单里的 sha 是「拉之前」的事实；正文是「拉之后」的事实。两者不等说明远端在动，
    // 或者传输改了字节 —— 宁可不写，也不把一份没验过的内容放进主库。
    if (got.sha256 !== item.remote) {
      results.push({
        name: item.name,
        status: 'failed',
        code: 'stale_remote',
        error: `远端正文与清单不符（清单 ${String(item.remote).slice(0, 12)}…，实得 ${got.sha256.slice(0, 12)}…），未写入`,
      })
      continue
    }

    if (item.action === 'import') {
      const res = await writeMemory(item.name, got.text, { create: true })
      if (!res?.ok) {
        results.push({ name: item.name, status: 'failed', code: res?.code ?? 'io_error', error: res?.error ?? '写入被拒绝' })
        continue
      }
      results.push({ name: item.name, status: 'imported' })
      done.push({ name: item.name, sha: item.remote })
      // 索引失败不影响主文件已经落盘这件事（与 intake/merge 同口径）。
      try {
        await ensureIndex(memoryDir, item.name)
      } catch {
        // 索引是可选件：写不进去只意味着这一条暂时不在清单里，正文已经在了。
      }
      continue
    }

    if (item.action === 'overwrite') {
      let oldText
      try {
        oldText = await readLocal(item.name)
      } catch (err) {
        results.push({ name: item.name, status: 'failed', code: 'io_error', error: `读不到本地原件（${err?.code ?? err?.message ?? err}），未覆盖` })
        continue
      }
      try {
        await mkdir(backupDir, { recursive: true })
        await writeAtomic(join(backupDir, item.name), oldText)
      } catch (err) {
        results.push({ name: item.name, status: 'failed', code: 'io_error', error: `备份失败（${err?.code ?? err?.message ?? err}），未覆盖` })
        continue
      }
      // `expectedRevision` 用的是**检查那一刻**的本地 sha；盘上已经变了就拒绝覆盖。
      const res = await writeMemory(item.name, got.text, { expectedRevision: item.local })
      if (res?.ok) {
        results.push({ name: item.name, status: 'overwritten' })
        done.push({ name: item.name, sha: item.remote })
        continue
      }
      if (res?.code === 'stale_revision' || res?.code === 'already_exists') {
        // 报告之后、写入之前本地被改过（或文件被删/被建）：这正是「两侧都动过」，
        // 于是把它降级成冲突处理 —— 两份都留，谁赢由人定。
        let currentText = ''
        try {
          currentText = await readLocal(item.name)
        } catch {
          currentText = ''
        }
        const kept = await keepBoth({
          name: item.name,
          className: 'both-changed',
          remoteText: got.text,
          localText: currentText,
          expectSha: item.local,
          actualSha: item.remote,
          note: '本地在报告之后又被改过，覆盖被版本守卫拒下',
        })
        results.push(kept.ok
          ? { name: item.name, status: 'conflict', conflictId: kept.id }
          : { name: item.name, status: 'failed', code: kept.code, error: kept.error })
        continue
      }
      results.push({ name: item.name, status: 'failed', code: res?.code ?? 'io_error', error: res?.error ?? '写入被拒绝' })
      continue
    }

    if (item.action === 'conflict') {
      let localText = ''
      try {
        localText = await readLocal(item.name)
      } catch {
        // 本地没有（`local-deleted-remote-changed`）：留空是**事实**，不是失败。
        localText = ''
      }
      const kept = await keepBoth({
        name: item.name,
        className: item.class,
        remoteText: got.text,
        localText,
        expectSha: item.local,
        actualSha: item.remote,
      })
      results.push(kept.ok
        ? { name: item.name, status: 'conflict', conflictId: kept.id }
        : { name: item.name, status: 'failed', code: kept.code, error: kept.error })
    }
  }

  // ── ⑤ 基线：只推进真正落进主库的那些 ──
  let baseUpdated = false
  if (done.length > 0) {
    const stored = await readBaseFn(stateRoot)
    const reusable = stored && (!stored.host || stored.host === host) && (!stored.remotePath || stored.remotePath === remotePath)
    const files = new Map(reusable ? stored.files : [])
    for (const d of done) files.set(d.name, d.sha)
    await writeBaseFn(stateRoot, { files, host, remotePath, at })
    baseUpdated = true
  }

  return {
    ...base,
    applied: true,
    baseUpdated,
    results,
    report: renderPullReport({
      plan, host, remotePath, at, apply: true, hasBase: check.hasBase, results,
      skippedRemote: check.skippedRemote, skippedLocal: check.skippedLocal,
    }),
  }
}
