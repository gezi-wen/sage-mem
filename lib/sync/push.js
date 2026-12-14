/**
 * sync 层 —— **推送 wiring**（3.0.0）。跨设备第 3 步：把「本地动过」的文件搬到远端。
 *
 * 与 `pull.js` 严格对称：判据全在 `policy.js`（类别 → 动作）、`gate.js`（写入门）、
 * `upload.js`（线格式），这里只做**顺序与错误处理**。
 *
 * 顺序是有意为之，五条都别调换：
 *
 *   1. **先探门**（一次 ssh）。门不过就停在这里 —— 连清单都不去读，因为「这个远端是不是
 *      我的库」还没确定的时候，连读它都算越界（读清单会跑 `find`，那是别人的目录）。
 *   2. **再看清楚**（`check.js`，第二次 ssh，只读）。复用 2.27.0 的整条链，基线不写。
 *   3. **折成计划**。`deviceId` 变了的那一轮，基线当**不存在**（见下）。
 *   4. **预演到此为止**。不带 `apply` 时，远端一个字节都没收、本地一个字节都没改。
 *   5. **要动真格**才：取冲突项的远端正文 → 一次 ssh 灌完正文 → 落冲突记录 → 推基线。
 *
 * 基线的三条纪律（与拉取共用，别在一处破例）：
 *   - **只在真的写成功之后推进**。`upload` 撞名、`stale_remote`、失败 —— 都不推基线。
 *     推进了就等于「这件事处理过了」，下次检查再也看不见它，而远端其实没变。
 *   - **推进的是「远端现在是什么」**。推成功的文件，远端内容 = 本地刚发过去的字节，
 *     所以基线取的是**编码器算出的那份 sha**，不是分类时看到的那份。两者正常情况下相等，
 *     但只有前者是「实际发出去的」。
 *   - **换库就清零**。`device_changed` 那一轮把旧基线当不存在 —— 旧基线描述的是另一个库，
 *     拿它来分类会把「两边都不一样」读成「远端没动过」，那是推送最危险的一种误判。
 *     （真正兜底的是远端那侧的 revision 复核，基线只是第一道。）
 */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { buildConflict, listConflicts, sameConflict, writeConflict } from '../memory/conflicts.js'
import { readBase, readConfirmedRemote, rememberConfirmedRemote, writeBase } from './base.js'
import { runSyncCheck } from './check.js'
import { fetchRemoteContents, sha256Of } from './content.js'
import { GATE_REASON_HINT, GATE_REASON_LABEL, gateVerdict, remoteStateDirOf } from './gate.js'
import { ensureLocalInstance, readRemoteInstance } from './instance.js'
import { planPush, pushSummary, renderPushReport } from './policy.js'
import { spawnSshInput, DEFAULT_TIMEOUT_MS } from './remote.js'
import { buildUploadCommand, encodeUploadBatch, parseUploadOutput, resolveRunId } from './upload.js'

/**
 * 一次推送最多处理多少个文件。
 *
 * 与拉取的 `MAX_PULL_FILES` 同一个理由：这不是性能上限，是**防呆**。慢链路上一次推
 * 几百个文件必然超时，而超时之后的半完成状态最难排查（远端进去了一部分，报告没生成）。
 * 撞上这条说明用法不对 —— 整库搬迁该用 `scp -r` 明确做一次。
 */
export const MAX_PUSH_FILES = 50

/** 一次推送的字节上限。记忆条目上限 512 KB，50 个正常文件远到不了 20 MB。 */
export const MAX_PUSH_BYTES = 20 * 1024 * 1024

/**
 * 跑一次跨设备推送。
 *
 * @param {object} input
 * @param {string} input.memoryDir — 记忆目录（只读）
 * @param {string} input.stateRoot — 状态根（基线 / 冲突 / 身份）
 * @param {string} input.host — ssh 主机别名
 * @param {string} input.remotePath — 远端记忆目录
 * @param {boolean} [input.confirm=false] — 首次 / 换库时的人点头
 * @param {boolean} [input.apply=false] — 默认预演
 * @param {number} [input.now]
 * @param {number} [input.timeoutMs]
 * @param {object} [input.deps] — 注入点（测试用）
 * @returns {Promise<object>}
 */
export async function runSyncPush({
  memoryDir,
  stateRoot,
  host,
  remotePath,
  confirm = false,
  apply = false,
  now = Date.now(),
  timeoutMs,
  deps = {},
}) {
  const at = new Date(now).toISOString()
  // 配置错误（空路径 / 相对路径 / 控制字符）一律在这里抛，与 `check.js` / `pull.js` 同口径。
  const stateDir = remoteStateDirOf(remotePath)
  // 3.1.9：这一趟推送的远端暂存命名空间。**在入口算一次**，不要算在 `sendUpload` 的参数里 ——
  // 那里已经在 try 里了，一个非法值会被 catch 成 `upload_failed`（「不知道进去了几个」），
  // 而事实是一条 ssh 都没发。测试可以注入固定值复现；生产路径不传 → 现生成一个。
  const runId = resolveRunId(deps.runId)

  const probeRemote = deps.readRemoteInstance ?? readRemoteInstance
  const checkRemote = deps.runSyncCheck ?? runSyncCheck
  const readBaseFn = deps.readBase ?? readBase
  const writeBaseFn = deps.writeBase ?? writeBase
  const readConfirmedFn = deps.readConfirmedRemote ?? readConfirmedRemote
  const rememberFn = deps.rememberConfirmedRemote ?? rememberConfirmedRemote
  const sendUpload = deps.sendUpload ?? ((args) => spawnSshInput(args))
  const fetchContents = deps.fetchContents ?? fetchRemoteContents
  const ensureInstance = deps.ensureLocalInstance ?? ensureLocalInstance
  const buildConflictFn = deps.buildConflict ?? buildConflict
  const writeConflictFn = deps.writeConflict ?? writeConflict
  const listConflictsFn = deps.listConflicts ?? listConflicts
  const sameConflictFn = deps.sameConflict ?? sameConflict
  const readLocalFile = deps.readLocalFile ?? ((name) => readFile(join(memoryDir, name)))
  const timeout = Number.isFinite(timeoutMs) ? { timeoutMs } : {}

  const gateLabel = GATE_REASON_LABEL
  const gateHint = GATE_REASON_HINT

  const base = {
    ok: true,
    at,
    host,
    remotePath,
    stateDir,
    hasBase: false,
    applied: false,
    confirmed: false,
    baseUpdated: false,
    plan: [],
    summary: { upload: 0, overwrite: 0, conflict: 0, skip: 0, total: 0 },
    bytes: 0,
    results: [],
    skippedRemote: 0,
    skippedLocal: 0,
  }

  // ── ① 探门（一次 ssh）──
  const probe = await probeRemote({
    host,
    remotePath,
    ...timeout,
    ...(deps.remoteRun ? { run: deps.remoteRun } : {}),
  })
  const known = await readConfirmedFn(stateRoot, { host, remotePath })
  const verdict = gateVerdict({
    hasStateDir: probe.hasStateDir,
    instanceText: probe.instanceText,
    knownDeviceId: known?.deviceId ?? null,
    confirmed: known !== null,
    confirmFlag: confirm === true,
  })

  const withGate = {
    ...base,
    gate: verdict,
    gateLabel: gateLabel[verdict.reason] ?? verdict.reason,
    gateHint: gateHint[verdict.reason] ?? '',
  }

  // 硬闸拦下：连清单都不读（见文件头第 1 条）。
  if (!verdict.allow && !verdict.needConfirm) {
    const reason = withGate.gateLabel
    return {
      ...withGate,
      ok: false,
      code: 'gate',
      reason: verdict.reason,
      error: `错误：gate — ${reason}。${withGate.gateHint}`,
      report: renderPushReport({
        plan: [], host, remotePath, at, apply: false, hasBase: false,
        gate: verdict, gateLabel: withGate.gateLabel, gateHint: withGate.gateHint,
      }),
    }
  }

  // ── ② 看清楚（第二次 ssh；`device_changed` 时旧基线一律当不存在）──
  const check = await checkRemote({
    memoryDir,
    stateRoot,
    host,
    remotePath,
    updateBase: false,
    now,
    ...(Number.isFinite(timeoutMs) ? { timeoutMs } : {}),
    deps: {
      fetchRemoteManifest: deps.fetchRemoteManifest,
      localManifest: deps.localManifest,
      // 换库那一轮：基线描述的是**另一个库**，拿它分类会把「两边都不一样」读成
      // 「远端没动过」→ 覆盖掉远端的新版本。宁可多报一堆「两侧各自新增」，也不能误判。
      readBase: verdict.reason === 'device_changed' ? async () => null : readBaseFn,
      writeBase: writeBaseFn,
      remoteRun: deps.remoteRun,
    },
  })

  // ── ③ 折成计划 ──
  const plan = planPush(check.result)
  const summary = pushSummary(plan)
  const todo = plan.filter((p) => p.action !== 'skip')

  // 要读的本地正文：只有 upload / overwrite 两类。
  // 预演也读一遍 —— 报告要报「总字节多少」，而这个数字只有真读文件才算得准（stat 也能，
  // 但要再引一个依赖，看不出更好）。
  const contents = new Map()
  const localProblems = new Map()
  for (const item of todo) {
    if (item.action === 'conflict') continue
    let buf
    try {
      buf = await readLocalFile(item.name)
    } catch (err) {
      localProblems.set(item.name, {
        name: item.name,
        status: 'failed',
        code: 'io_error',
        error: `读不到本地原件（${err?.code ?? err?.message ?? err}）`,
      })
      continue
    }
    if (!Buffer.isBuffer(buf)) buf = Buffer.from(String(buf ?? ''), 'utf8')
    // 分类时看到的是**报告那一刻**的本地 sha；这里是「现在」的字节。两者不等说明
    // 文件在这中间被改过 —— 预演里没有它，就不该把它推出去（与拉取的 stale_remote 同一条纪律）。
    if (sha256Of(buf) !== item.local) {
      localProblems.set(item.name, {
        name: item.name,
        status: 'failed',
        code: 'stale_local',
        error: '本地文件在报告之后又被改过，本条未推送（重跑一次即可）',
      })
      continue
    }
    contents.set(item.name, buf)
  }

  const uploadable = todo.filter((p) => p.action !== 'conflict' && contents.has(p.name))
  const bytes = uploadable.reduce((n, p) => n + contents.get(p.name).length, 0)

  const middle = {
    ...withGate,
    hasBase: check.hasBase,
    plan,
    summary,
    bytes,
    skippedRemote: check.skippedRemote,
    skippedLocal: check.skippedLocal,
  }
  const reportBase = {
    plan,
    host,
    remotePath,
    at,
    apply,
    hasBase: check.hasBase,
    gate: verdict,
    gateLabel: withGate.gateLabel,
    gateHint: withGate.gateHint,
    skippedRemote: check.skippedRemote,
    skippedLocal: check.skippedLocal,
  }

  // ── ④ 预演：到此为止 ──
  if (!apply) {
    return {
      ...middle,
      report: renderPushReport({
        ...reportBase,
        results: [...localProblems.values()],
        bytes,
      }),
    }
  }

  // 需要人点头但没点头：把计划念一遍（让人看清会推什么），然后**一个字都不发**。
  // 注意顺序：预演（`!apply`）走的是上面那条路，它不算「没点头」—— 看计划本来就不需要点头。
  if (!verdict.allow) {
    return {
      ...middle,
      ok: false,
      code: 'need_confirm',
      reason: verdict.reason,
      error: `错误：need_confirm — ${withGate.gateLabel}。${withGate.gateHint}`,
      report: renderPushReport({ ...reportBase, results: [...localProblems.values()], bytes }),
    }
  }

  // 确认痕迹**只在这里**写（`apply` + `confirm`）—— 一次预演不该产生信任。
  if (confirm === true) {
    await rememberFn(stateRoot, { host, remotePath, deviceId: verdict.deviceId, at })
  }
  // 本机身份：推送成功之后，别的机器会来读这份文件认我们。写不进去不阻断推送。
  await ensureInstance(stateRoot, { at })

  // ── ⑤ 上限（只在真动手时判 —— 预演拒绝预演没有意义）──
  if (todo.length > MAX_PUSH_FILES || bytes > MAX_PUSH_BYTES) {
    const why = todo.length > MAX_PUSH_FILES
      ? `${todo.length} 个文件 > 单次上限 ${MAX_PUSH_FILES}`
      : `${bytes} 字节 > 单次上限 ${MAX_PUSH_BYTES}`
    return {
      ...middle,
      ok: false,
      code: todo.length > MAX_PUSH_FILES ? 'too_many' : 'too_big',
      error: `错误：${todo.length > MAX_PUSH_FILES ? 'too_many' : 'too_big'} — ${why}。`
        + '整库首次搬迁请用 `scp -r` 明确做一次，别走增量同步。',
      report: renderPushReport({ ...reportBase, results: [...localProblems.values()], bytes }),
    }
  }

  const results = [...localProblems.values()]
  let baseUpdated = false

  // 队列里挂着的 open 记录（同一条冲突每次跑都会造出新时间戳 id，光靠 id 去重不够）。
  const openConflicts = []
  try {
    const listed = await listConflictsFn({ stateRoot })
    if (listed?.ok) openConflicts.push(...listed.items.filter((r) => r?.status === 'open'))
  } catch {
    // 读不出来就当没有：最坏后果是同一件事多一条记录，不会丢东西。
  }

  /** 记一条「两份都留下」。与 `pull.js` 的 `keepBoth` 同一个形状（UI 才能用同一套渲染）。 */
  async function keepBoth({ name, remoteText, localText, expectSha, actualSha, note }) {
    const record = buildConflictFn({
      kind: 'external_change',
      file: name,
      incoming: String(remoteText ?? ''),
      onDisk: String(localText ?? ''),
      // 与拉取同一含义：expectedVersion = 本地那一版（对应 onDisk），actualVersion = 远端那一版。
      expectedVersion: expectSha ?? '',
      actualVersion: actualSha ?? '',
      note: `跨设备同步（推送）：两侧都动过，未覆盖远端${note ? `｜${note}` : ''}`,
      tool: 'memory_sync_push',
      // 3.0.0：与 `pull.js` 同一套来源标注 —— 面板要靠它把「跨设备差异」挑出来。
      origin: 'sync',
      host,
      remotePath,
      at,
    })
    const twin = openConflicts.find((r) => sameConflictFn(r, record))
    if (twin) return { ok: true, id: twin.id, reused: true }

    const written = await writeConflictFn(record, { stateRoot })
    if (!written?.ok) {
      return { ok: false, code: written?.code ?? 'io_error', error: written?.error ?? '冲突记录写不进去' }
    }
    openConflicts.push(record)
    return { ok: true, id: record.id }
  }

  // ── ⑥ 冲突项：先把远端正文取回来（要留两份，就得有那两份的字节）──
  const plannedConflicts = todo.filter((p) => p.action === 'conflict')
  let conflictTexts = new Map()
  if (plannedConflicts.length > 0) {
    conflictTexts = await fetchContents({
      host,
      remotePath,
      names: plannedConflicts.map((p) => p.name),
      ...timeout,
      ...(deps.contentRun ? { run: deps.contentRun } : {}),
    })
  }
  for (const item of plannedConflicts) {
    const got = conflictTexts?.get?.(item.name)
    if (!got || !got.ok) {
      results.push({
        name: item.name,
        status: 'failed',
        code: got?.code ?? 'io_error',
        error: got?.error ?? '取不到远端正文，没有建冲突记录（远端那份仍在原处）',
      })
      continue
    }
    // 本地那份现读（而不是用分类时读到的）：记录里的 `onDisk` 必须是我**现在**留给人裁决的
    // 那一版。读不出来就留空 —— 空是事实（文件被删了），不是失败。
    let localText = ''
    try {
      const buf = await readLocalFile(item.name)
      localText = Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf ?? '')
    } catch {
      localText = ''
    }
    const kept = await keepBoth({
      name: item.name,
      remoteText: got.text,
      localText,
      expectSha: item.local,
      actualSha: got.sha256,
      note: got.sha256 !== item.remote ? '远端在检查之后又变过（记录的是最新那份的哈希）' : '',
    })
    results.push(kept.ok
      ? { name: item.name, status: 'conflict', conflictId: kept.id }
      : { name: item.name, status: 'failed', code: kept.code, error: kept.error })
  }

  // ── ⑦ 一次 ssh 灌完正文（脚本走 argv、正文走 stdin）──
  let parsed = null
  const applied = []
  if (uploadable.length > 0) {
    const encoded = encodeUploadBatch({
      items: uploadable.map((p) => ({
        name: p.name,
        action: p.action,
        content: contents.get(p.name),
        expect: p.remote,
      })),
    })

    let out
    try {
      out = await sendUpload({
        host: String(host).trim(),
        // ⚠️ 别改成 `sh -s`：那是把脚本和正文塞进同一条 stdin，shell 解析器会把正文吃掉。
        // 2026-12-05 真机七条用例全灭，根因就这一条（见 `upload.js` 文件头）。
        // `runId` 是**每次推送**的远端暂存命名空间（3.1.9）。这里不硬编码，也不许省略成
        // 固定值：`deps.runId` 只在测试里注入，生产路径不传 → 入口处已经现生成一个 UUID，
        // 所以两次推送永远不共用 `$SD/incoming/<id>`。
        command: buildUploadCommand({ remotePath, stateDir, runId }),
        input: encoded.buffer,
        ...timeout,
      })
    } catch (err) {
      // 传输层失败 = **不知道远端进去了几个**。宁可报「什么都没确认」，也不猜。
      const reason = err?.timedOut
        ? `超时（${timeout.timeoutMs ?? DEFAULT_TIMEOUT_MS} ms）`
        : String(err?.stderr ?? '').trim() || String(err?.message ?? err)
      return {
        ...middle,
        ok: false,
        code: 'upload_failed',
        error: `错误：upload_failed — 上行没有走完（${reason}）。`
          + '远端的暂存区会被脚本自己清掉；现在**不知道**有没有文件进去，重跑一次检查即可。',
        results,
        report: renderPushReport({ ...reportBase, results, bytes }),
      }
    }

    parsed = parseUploadOutput(out?.stdout ?? '')

    if (parsed.fatal !== null) {
      return {
        ...middle,
        ok: false,
        code: 'upload_failed',
        error: `错误：upload_failed — 远端脚本在提交之前停下了（\`${parsed.fatal.code}\`${parsed.fatal.detail ? `：${parsed.fatal.detail}` : ''}）。`
          + '暂存区已清空，记忆目录**一个字节都没动**。',
        results,
        report: renderPushReport({ ...reportBase, results, bytes }),
      }
    }

    // 编码器算出的 sha 是「真正发出去的那份」，基线要用它。
    const sent = new Map(encoded.entries.map((e) => [e.name, e]))

    // 运行期间远端冒出来的同名文件（`local-new` 被判成已存在）也要留两份 —— 但我们
    // 这时手里只有它的 sha，没有正文。取回来再建记录，代价是一次 ssh，而这种概率极低。
    const raced = []
    for (const e of encoded.entries) {
      const got = parsed.files.get(e.name)
      if (got?.status === 'conflict') raced.push(e.name)
    }
    let racedTexts = new Map()
    if (raced.length > 0) {
      racedTexts = await fetchContents({
        host,
        remotePath,
        names: raced,
        ...timeout,
        ...(deps.contentRun ? { run: deps.contentRun } : {}),
      })
    }

    for (const e of encoded.entries) {
      const got = parsed.files.get(e.name)
      const planItem = plan.find((p) => p.name === e.name)
      if (!got) {
        results.push({
          name: e.name,
          status: 'failed',
          code: 'no_report',
          error: '远端没有回报这一条（脚本可能中途退出），本条按未完成处理',
        })
        continue
      }
      if (got.status === 'uploaded' || got.status === 'overwritten') {
        results.push({ name: e.name, status: got.status })
        applied.push({ name: e.name, sha: sent.get(e.name)?.sha ?? e.sha })
        continue
      }
      if (got.status === 'stale_remote') {
        results.push({
          name: e.name,
          status: 'failed',
          code: 'stale_remote',
          error: '远端这一版在检查之后又变过，本条未覆盖（重跑一次检查即可）',
        })
        continue
      }
      if (got.status === 'conflict') {
        const remoteGot = racedTexts?.get?.(e.name)
        const kept = await keepBoth({
          name: e.name,
          remoteText: remoteGot?.ok ? remoteGot.text : '',
          localText: contents.get(e.name)?.toString('utf8') ?? '',
          expectSha: planItem?.local ?? '',
          actualSha: remoteGot?.ok ? remoteGot.sha256 : (planItem?.remote ?? ''),
          note: remoteGot?.ok ? '远端在推送期间冒出了同名文件' : '远端在推送期间冒出了同名文件（正文未取回）',
        })
        results.push(kept.ok
          ? { name: e.name, status: 'conflict', conflictId: kept.id }
          : { name: e.name, status: 'failed', code: kept.code, error: kept.error })
        continue
      }
      results.push({
        name: e.name,
        status: 'failed',
        code: got.code ?? 'unknown',
        error: '远端报告这一条没写成功',
      })
    }

    // ── ⑧ 基线：只推进真的写成功的那些 ──
    if (applied.length > 0) {
      const stored = await readBaseFn(stateRoot)
      // `device_changed` 那一轮已经按「没有基线」分类过，这里也照办，不要拿旧表去拼。
      const reusable = verdict.reason !== 'device_changed'
        && stored
        && (!stored.host || stored.host === host)
        && (!stored.remotePath || stored.remotePath === remotePath)
      const files = new Map(reusable ? stored.files : [])
      for (const d of applied) files.set(d.name, d.sha)
      await writeBaseFn(stateRoot, { files, host, remotePath, at })
      baseUpdated = true
    }
  }

  const finished = {
    ...middle,
    applied: true,
    confirmed: confirm === true && verdict.allow,
    baseUpdated,
    results,
    report: renderPushReport({ ...reportBase, results, bytes }),
  }
  if (parsed && parsed.unparsed > 0) finished.unparsedLines = parsed.unparsed
  return finished
}
