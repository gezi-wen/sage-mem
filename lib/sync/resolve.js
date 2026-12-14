/**
 * sync 层 —— **冲突裁决**（3.0.0 第 4 步的后端，`docs/3.0.0-arbitration-ui.md` §3.4）。
 *
 * 跨设备冲突的三条出路，这里各给一条实现：
 *
 * | 动作 | 写什么 | 基线怎么走 | 记录 |
 * |---|---|---|---|
 * | `local`  | 本地版写远端（`overwrite`，走 `upload.js` 的协议） | 推进到**本地那份** | `resolved` + `decision:'local'` |
 * | `remote` | 远端版写本地（带 `expectedRevision`） | 推进到**远端那份** | `resolved` + `decision:'remote'` |
 * | `manual` | **一个字节都不写**（人自己改，改完重跑一次检查） | 不动 | `resolved` + `decision:'manual'` |
 *
 * ## 为什么「手工合并」不自动写
 *
 * 三方合并的坏结果不是报错，是「看起来对、其实改丢了半句」。让人自己改，插件只负责
 * 把两份摆在他面前（设计稿 §3.4）。所以这条分支**连读都不读**：不读远端、不读本地、
 * 不碰基线 —— 只把记录标成已裁决。
 *
 * ## 基线的三条纪律（与 `pull.js` ⑤ / `push.js` ⑧ 同一条，别在一处破例）
 *
 *   1. **只推进真的写成功的那些**。远端 STALE、本地 `stale_revision`、传输断、
 *      远端脚本 FATAL —— 一律不动基线，且**记录保持 `open`**。推进了就等于「这件事处理过了」，
 *      下次检查再也看不见它，而文件其实还是两份。
 *   2. **读基线时用与 `pull.js` 同一份 `usable` 判据**：`stored.host` / `stored.remotePath`
 *      与这次的远端对不上，就当**没有基线**（旧基线描述的是另一个库，拿它拼表会把
 *      另一个库的 sha 记成「这台已经同步过」）。
 *   3. **⚠️ 反向对照：不推基线 = 下次检查冲突复活。**
 *      「留远端」把远端那份写进本地之后，本地 = 远端，唯独基线还停在**旧的第三份**上 ——
 *      于是三方比对给出 `local: changed` + `remote: changed` = `both-changed`，同一条冲突
 *      原样再长出来。人会觉得「修了没用」。`test/sync-arbitration-test.mjs` 的 U9 就是
 *      把这句话写成一条会红的断言（基线写失败 → 冲突复活；写成功 → 变 `same`）。
 *
 * ## 本文件不碰的东西
 *
 *   - **不拼 `sh -s`、不自己写一份上行逻辑**：上行只有 `upload.js` 的三件套
 *     （`encodeUploadBatch` / `buildUploadCommand` / `parseUploadOutput`）。
 *     2026-12-05 真机七条用例全灭的根因就是「脚本 + 正文挤同一条 stdin」，见 `upload.js` 文件头。
 *   - **不直接调 DSH 网关**：本地写走注入的 `deps.writeMemory`（签名与 `pull.js` 一致），
 *     拿不到写通道就 `unsupported` —— 一条记忆的落盘口径只该有一处。
 *   - **不发明新状态**：状态机与字段白名单都在 `memory/conflicts.js`（`patchConflict`）。
 *
 * ## 记录上的三个新字段是**只读**的
 *
 * `origin` / `host` / `remotePath` 由第 4 步的另一条线（拉取 / 推送侧）写进记录，本文件只读：
 * 没有就按「缺失」处理（`origin` 缺失 → `not_sync`；`host` / `remotePath` 缺失 → 留本地时
 * `no_remote`，留远端时基线没有归属对象 → 不写基线并报告 `baseError`）。
 */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { patchConflict as patchConflictImpl, readConflict as readConflictImpl } from '../memory/conflicts.js'
import { readBase, writeBase } from './base.js'
import { sha256Of } from './content.js'
import { remoteStateDirOf } from './gate.js'
import { isSafeSyncName } from './policy.js'
import { spawnSshInput } from './remote.js'
import { buildUploadCommand, encodeUploadBatch, parseUploadOutput, resolveRunId } from './upload.js'

/**
 * 三种裁决方式。**顺序即界面顺序**（留本地 / 留远端 / 手工合并），不是优先级。
 *
 * 判据是「内容往哪边落」：`local` = 保本地那份、写远端；`remote` = 保远端那份、写本地。
 * 两个词说的都是**保留哪一份**，不是「操作谁」—— 界面上的按钮文案与这里必须同一个意思，
 * 否则人会点反（这是这一屏唯一不可挽回的操作）。
 */
export const RESOLVE_CHOICES = Object.freeze(['local', 'remote', 'manual'])

/**
 * 推进基线（**只在一个文件真的写成功之后调**）。
 *
 * 复用 `pull.js` ⑤ 的三件事：读旧表 → 判 `usable` → 拼新表写回。判据逐字一致，
 * 不在这里另立一套（两份 `usable` 会漂移，而漂移的后果是「另一台库的 sha 被当成这台已同步」）。
 *
 * @returns {Promise<{ok:true} | {ok:false, error:string}>} —— 失败只带文案，由调用方决定
 *   要不要把它降级成 `baseError`（写成功这件事已经发生了，不能因为基线写不进去就说没写过）
 */
async function advanceBase({ readBaseFn, writeBaseFn, stateRoot, record, file, sha, at }) {
  let stored = null
  try {
    stored = await readBaseFn(stateRoot)
  } catch {
    // 读不出来就按「没有基线」处理：与 `base.js` 的「坏基线当没有基线」同一条纪律。
    stored = null
  }

  // 远端身份：记录里的优先，其次沿用旧基线记着的那一对。两者都没有 = 这条基线没有归属对象。
  const host = String(record?.host ?? '') || String(stored?.host ?? '')
  const remotePath = String(record?.remotePath ?? '') || String(stored?.remotePath ?? '')
  if (host === '' || remotePath === '') {
    // **不写一份空身份的基线**：`usable` 判据里空 host / 空 remotePath 是通配符，
    // 那样一次「不知道写到哪台」的裁决会让这台库的基线对**所有**远端生效。
    return { ok: false, error: '记录里没有 host / remotePath，基线没有归属对象（没有写一份「任何远端都算数」的基线）' }
  }

  // 与 `pull.js` ⑤ 逐字同一份判据：对不上就当没有基线。
  const usable = Boolean(stored)
    && (!stored.host || stored.host === host)
    && (!stored.remotePath || stored.remotePath === remotePath)
  const files = new Map(usable ? stored.files : [])
  files.set(file, sha)

  try {
    await writeBaseFn(stateRoot, { files, host, remotePath, at })
  } catch (err) {
    return { ok: false, error: `基线写不进去（${err?.code ?? err?.message ?? err}）` }
  }
  return { ok: true }
}

/**
 * 裁决一条跨设备冲突。
 *
 * 前置（任何 `choice` 之前，顺序固定）：方式合法 → 记录读得出 → 记录还开着 →
 * 这条确实是跨设备冲突 → （留本地时）知道远端是哪一台。任何一条不过就**什么都不写**。
 *
 * @param {object} input
 * @param {string} input.id — 冲突 id
 * @param {'local'|'remote'|'manual'} input.choice
 * @param {string} input.memoryDir — 记忆目录（留本地时现读本地正文）
 * @param {string} input.stateRoot — 状态根（冲突记录 / 基线）
 * @param {number} [input.now] — 基线 `at` 用它（不自己读时钟，测试要能重放）
 * @param {number} [input.timeoutMs] — ssh 整体超时
 * @param {object} [input.deps] — 注入点（测试要能全假）
 * @returns {Promise<{
 *   ok: boolean, code?: string, error?: string,
 *   choice: string, wrote: 'remote'|'local'|'none',
 *   baseUpdated: boolean, baseError?: string,
 *   status: string, recordId: string,
 * }>}
 */
export async function resolveSyncConflict({
  id,
  choice,
  memoryDir,
  stateRoot,
  now = Date.now(),
  timeoutMs,
  deps = {},
}) {
  const readConflictFn = deps.readConflict ?? readConflictImpl
  const patchConflictFn = deps.patchConflict ?? patchConflictImpl
  const readBaseFn = deps.readBase ?? readBase
  const writeBaseFn = deps.writeBase ?? writeBase
  // 留本地：本地正文**现读**（不用记录里的 `onDisk`）—— 人要保的是「现在盘上那一版」。
  const readLocalFile = deps.readLocalFile ?? ((name) => readFile(join(memoryDir, name)))
  // 留远端：本地写通道（与本文件不直接调网关，装配方注入）。
  const writeMemory = deps.writeMemory
  const sendUpload = deps.sendUpload ?? ((args) => spawnSshInput(args))
  const buildUploadCommandFn = deps.buildUploadCommand ?? buildUploadCommand

  const at = new Date(now).toISOString()
  const timeout = Number.isFinite(timeoutMs) ? { timeoutMs } : {}
  const recordId = typeof id === 'string' ? id : ''
  const choiceText = String(choice ?? '')

  /** 统一的结果形状：没写成功的东西一律 `wrote:'none'` / `baseUpdated:false`。 */
  const echo = (extra) => ({
    choice: choiceText,
    wrote: 'none',
    baseUpdated: false,
    status: '',
    recordId,
    ...extra,
  })
  const bad = (code, detail, extra) => ({
    ok: false,
    ...echo(extra),
    code,
    error: `错误：${code} — ${detail}`,
  })

  // ── ① 方式合法 ──
  if (!RESOLVE_CHOICES.includes(choiceText)) {
    return bad('invalid', '未知的裁决方式')
  }

  // ── ② 记录读得出来（失败透传它的 code / error）──
  const read = await readConflictFn(id, { stateRoot })
  if (!read || read.ok !== true) {
    return bad(read?.code ?? 'io_error', read?.error ?? '冲突记录读不出来')
  }

  const record = read.record ?? {}
  const rid = String(record.id ?? recordId)
  const status = String(record.status ?? '')
  const origin = String(record.origin ?? '')
  const file = String(record.file ?? '')
  const host = String(record.host ?? '')
  const remotePath = String(record.remotePath ?? '')
  const known = { status, recordId: rid }

  // ── ③ 还开着吗（状态机在 `conflicts.js`：已裁决的记录不许回到 open）──
  if (status !== 'open') {
    return bad('not_open', `这条已经裁决过了（状态 ${status || '未知'}），要重开请新建一条记录`, known)
  }

  // ── ④ 是不是跨设备冲突（`origin` 缺省按 `manual` 处理 —— 旧记录没有这个字段）──
  if (origin !== 'sync') {
    return bad('not_sync', '这条不是跨设备冲突，请到冲突队列里处理', known)
  }

  // ── ⑤ 手工合并：一个字节都不写 ──
  if (choiceText === 'manual') {
    const patched = await patchConflictFn(rid, { status: 'resolved', decision: 'manual' }, { stateRoot })
    if (!patched?.ok) {
      return bad(patched?.code ?? 'io_error', patched?.error ?? '冲突记录改不动', known)
    }
    return { ok: true, choice: choiceText, wrote: 'none', baseUpdated: false, status: 'resolved', recordId: rid }
  }

  // 留本地要往远端写：连「写到哪一台」都不知道就不该往下走（这条前置排在文件名之前 ——
  // 契约里的五条前置顺序是固定的，多出来的守卫一律往后排）。
  if (choiceText === 'local' && (host === '' || remotePath === '')) {
    return bad('no_remote', '记录里没有 host / remotePath，不知道要写到哪台远端', known)
  }

  // 文件名来自记录（**外部输入**）：单段 `.md` 才放行 —— 它会进 `join(memoryDir, file)`
  // 与上行协议，一个 `../` 就够写到记忆目录之外。
  if (!isSafeSyncName(file)) {
    return bad('invalid', '记录里的文件名不安全（必须是单段 .md），已拒绝', known)
  }

  // ── ⑥1 留本地：本地版写远端 ──
  if (choiceText === 'local') {
    // 远端路径先算：配置错就是错，别在读过本地正文之后才发现（那时已经白读一次）。
    let command
    try {
      // 与 `push.js` 同口径：每次写远端都有自己的暂存命名空间（3.1.9）。
      // 裁决是**单条** overwrite，但两条裁决并发跑在同一条远端上时，共享 `incoming`
      // 一样会互删 `.tmp` / 串 `.plan` —— 所以这条路径也必须传。
      command = buildUploadCommandFn({
        remotePath,
        stateDir: remoteStateDirOf(remotePath),
        runId: resolveRunId(deps.runId),
      })
    } catch (err) {
      return bad('invalid', String(err?.message ?? err), known)
    }

    let buf
    try {
      const got = await readLocalFile(file)
      buf = Buffer.isBuffer(got) ? got : Buffer.from(String(got ?? ''), 'utf8')
    } catch (err) {
      return bad('local_missing', `读不到本地原件（${err?.code ?? err?.message ?? err}），没有推任何东西`, known)
    }

    // `expect` 是**远端当前那份**的 sha（记录里的 `actualVersion`）：远端在这期间又变过 → STALE，
    // 一个字都不写。编码器自己算 `sha`（「传的是什么」与「声明的是什么」不许有两个来源）。
    let encoded
    try {
      encoded = encodeUploadBatch({
        items: [{ name: file, action: 'overwrite', content: buf, expect: String(record.actualVersion ?? '') }],
      })
    } catch (err) {
      return bad('invalid', String(err?.message ?? err), known)
    }

    let res
    try {
      res = await sendUpload({ host, command, input: encoded.buffer, ...timeout })
    } catch (err) {
      const reason = err?.timedOut
        ? '超时'
        : String(err?.stderr ?? '').trim() || String(err?.message ?? err)
      return bad('upload_failed', `上行没有走完（${reason}）。远端脚本会自己清暂存区，远端记忆目录一个字节都没动`, known)
    }

    const parsed = parseUploadOutput(res?.stdout ?? '')
    if (parsed.fatal !== null) {
      return bad(
        'fatal',
        `远端脚本在提交之前停下了（\`${parsed.fatal.code}\`${parsed.fatal.detail ? `：${parsed.fatal.detail}` : ''}），`
        + '记忆目录一个字节都没动',
        known,
      )
    }

    const got = parsed.files.get(file)
    if (!got) {
      return bad('no_report', '远端没有回报这一条（脚本可能中途退出），按未写入处理', known)
    }
    if (got.status === 'stale_remote') {
      return bad('stale_remote', '远端这一版在这期间又变过，没有覆盖（重跑一次检查即可）', known)
    }
    if (got.status === 'conflict') {
      return bad('conflict', '远端已经有一份同名文件，覆盖被拒（远端比记录里的更新）', known)
    }
    if (got.status === 'failed') {
      return bad('failed', `远端报告没写成功（${got.code ?? '未知原因'}）`, known)
    }
    if (got.status !== 'overwritten' && got.status !== 'uploaded') {
      return bad(got.code ?? 'unknown', '远端报告了这一条但没说成功', known)
    }

    // 写成功了才动基线。推上去的是**盘上那一份**，所以基线取编码器算出的那份 sha。
    const sentSha = encoded.entries[0]?.sha ?? sha256Of(buf)
    const advanced = await advanceBase({
      readBaseFn, writeBaseFn, stateRoot, record, file, sha: sentSha, at,
    })

    const patched = await patchConflictFn(rid, { status: 'resolved', decision: 'local' }, { stateRoot })
    if (!patched?.ok) {
      // 远端已经写成功了 —— 不能因为记录改不动就说「没写过」。两件事分开报告。
      return {
        ok: false,
        ...echo({ wrote: 'remote', baseUpdated: advanced.ok, status }),
        ...(advanced.ok ? {} : { baseError: advanced.error }),
        code: patched?.code ?? 'io_error',
        error: `错误：${patched?.code ?? 'io_error'} — 远端已经写成，但冲突记录改不动（${patched?.error ?? '未知原因'}）；记录仍是 open`,
      }
    }
    return {
      ok: true,
      choice: choiceText,
      wrote: 'remote',
      baseUpdated: advanced.ok,
      ...(advanced.ok ? {} : { baseError: advanced.error }),
      status: 'resolved',
      recordId: rid,
    }
  }

  // ── ⑥2 留远端：远端版写本地 ──
  if (typeof writeMemory !== 'function') {
    return bad('unsupported', '这次装配没给本地写入通道（deps.writeMemory），无法把远端版写进本地库', known)
  }

  const text = typeof record.incoming === 'string' ? record.incoming : ''
  // `expectedRevision` = **冲突发生那一刻本地那一版**（记录里的 `expectedVersion`）。
  // 盘上已经变了 → 宿主版本守卫会拒（`stale_revision`），那时一个字都不写、记录保持 open。
  let written
  try {
    written = await writeMemory(file, text, { expectedRevision: String(record.expectedVersion ?? '') })
  } catch (err) {
    return bad('io_error', `本地写入抛了异常（${err?.code ?? err?.message ?? err}），记录保持 open`, known)
  }
  if (!written?.ok) {
    return bad(written?.code ?? 'io_error', written?.error ?? '本地写入被拒绝', known)
  }

  const incomingSha = sha256Of(Buffer.from(text, 'utf8'))
  const advanced = await advanceBase({
    readBaseFn, writeBaseFn, stateRoot, record, file, sha: incomingSha, at,
  })

  const patched = await patchConflictFn(rid, { status: 'resolved', decision: 'remote' }, { stateRoot })
  if (!patched?.ok) {
    return {
      ok: false,
      ...echo({ wrote: 'local', baseUpdated: advanced.ok, status }),
      ...(advanced.ok ? {} : { baseError: advanced.error }),
      code: patched?.code ?? 'io_error',
      error: `错误：${patched?.code ?? 'io_error'} — 本地已经写成，但冲突记录改不动（${patched?.error ?? '未知原因'}）；记录仍是 open`,
    }
  }

  return {
    ok: true,
    choice: choiceText,
    wrote: 'local',
    baseUpdated: advanced.ok,
    ...(advanced.ok ? {} : { baseError: advanced.error }),
    status: 'resolved',
    recordId: rid,
  }
}
