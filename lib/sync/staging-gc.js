/**
 * sync 层 —— 远端暂存**残骸**的维护入口（3.1.9，P0-A §4.4.1）。
 *
 * ## 为什么需要它
 *
 * 3.1.9 把远端暂存从「共享的 `$SD/incoming`」改成「`$SD/incoming/<runId>`」之后，
 * 推送之间不再互删。但断线仍会留下东西：ssh 被杀时 `trap ... EXIT` 不一定跑得到，
 * `rm` 也可能因为权限/只读盘失败 —— 那些 `<runId>/` 目录会一直躺着。
 * 共享目录时代这个问题被「下一次推送清全场」掩盖了；**隔离之后必须有一个显式的出口**，
 * 否则就是把「互删」换成了「无界堆积」。
 *
 * ## 三条不可让步的纪律
 *
 * 1. **默认 dry-run**。不传 `apply: true` 时一个字节都不删，只出 manifest
 *    （绝对路径、basename、mtime、文件清单、是否超保留期）。
 * 2. **apply 要带 `expectedDeviceId`**，而且必须是**这次** dry-run 那份 manifest 里的值。
 *    远端状态根在两次调用之间换了库（或路径指向了别的 probe 根）就拒绝 ——
 *    「拿一份三天前的清单去删现在的目录」正是这类工具最容易造成的伤害。
 * 3. **只删 `.tmp` 与 `.plan`，再 `rmdir`**。目录里出现任何别的文件（哪怕一个）
 *    就整目录留下并报告。**没有 `rm -rf`，一行都没有** —— 这里删的是垃圾，
 *    但判断「什么是垃圾」的判据可能错，所以错的代价必须小到「什么都没删」。
 *
 * ## 有意不做的事
 *
 * - **不嵌进上传脚本**：推送路径上一次多余的 `rm` 就是一次跨 run 误删的入口。
 *   清理只能由人（或 agent）显式调用。
 * - **不做后台定时**：没有 cron、没有 interval、没有「顺手在启动时跑一下」。
 * - **不宣称解决提交期 TOCTOU**：`[ -e ] → mv` 的竞争是既有问题，与本模块无关。
 *
 * ## 判据与 IO 分开
 *
 * `planStagingCleanup()` 是纯函数：喂合成清单直接测，不需要磁盘也不需要 ssh。
 * 只有 `runStagingCleanup()` 碰远端，且两条命令（列清单 / 执行清理）都可注入。
 */
import { INSTANCE_VERSION, assertRemotePath, remoteStateDirOf } from './gate.js'
import { quoteForShell, spawnSsh, DEFAULT_TIMEOUT_MS } from './remote.js'
import { RUN_ID_RE, wrapPosixShellScript } from './upload.js'

/** 默认保留期：7 天。近期目录一律跳过 —— 这个工具不该替人做「是不是还在用」的判断。 */
export const STAGING_RETENTION_DAYS = 7

/** 默认保留期的毫秒数（与天数同源，别两处各写一个 7）。 */
export const STAGING_RETENTION_MS = STAGING_RETENTION_DAYS * 24 * 60 * 60 * 1000

/**
 * 保留期下界：**最少 1 天**（工具层与判据层同一个口径）。
 *
 * 活动窗口只有 10 分钟，但没有理由把它直接当保留期：保留期是「给还没到点的人留后悔时间」，
 * 不是「比活动窗口长一点点就够」。工具层对非法的 retentionDays 返回 invalid；
 * `planStagingCleanup` / `runStagingCleanup` 收到小于下界的值时**退回默认 7 天**（失败关闭）。
 */
export const STAGING_MIN_RETENTION_DAYS = 1

/** 保留期下界的毫秒数（与天数同源）。 */
export const STAGING_MIN_RETENTION_MS = STAGING_MIN_RETENTION_DAYS * 24 * 60 * 60 * 1000

/**
 * 「活动 run」窗口：目录 mtime 比这还新就当它**可能还在跑**，跳过。
 *
 * 与保留期是两个概念，所以两个理由分开报：
 *   - `skip_active`：刚刚还在写（可能是个慢链路正在暂存），碰它等于杀一次推送；
 *   - `skip_recent`：早就结束了，但还没到保留期，按规矩留着。
 * 10 分钟的依据：上行整体 30 秒超时（`remote.js`），慢链路实测数十秒，
 * 一个 run 从 mkdir 到 rmdir 的正常寿命远短于 10 分钟。
 */
export const STAGING_ACTIVE_MS = 10 * 60 * 1000

/** 判据的全部可能结论（报告与测试都按这些字符串断言）。 */
export const STAGING_GC_DECISIONS = [
  'clean',
  'skip_invalid_name',
  'skip_active',
  'skip_recent',
  'skip_other_files',
]

/** 判据版本的常量：manifest 结构以后若变，读旧 manifest 的人要看得出来。 */
export const STAGING_GC_MANIFEST_VERSION = 1

/**
 * `expectedDeviceId` 的形状：与 `gate.js` 的 `parseInstanceJson` 同域 ——
 * 小写十六进制 8–64 位。比较前统一 trim + lowercase（与 gate 的解析归一一致）。
 */
const DEVICE_ID_RE = /^[0-9a-f]{8,64}$/

/** 归一 deviceId：trim + lowercase，不合法返回 null（与 gate 同判据）。 */
function normalizeDeviceId(value) {
  const s = String(value ?? '').trim().toLowerCase()
  return DEVICE_ID_RE.test(s) ? s : null
}

/**
 * 纯判据：给定「有哪些候选目录」，算出「这次能删哪些、其余为什么不动」。
 *
 * @param {object} input
 * @param {string} input.incomingDir — 远端 `<状态根>/incoming`（只用来拼报告里的绝对路径）
 * @param {Array<{name: string, mtimeMs: number, files: Array<{name: string, isDir?: boolean}>}>} input.dirs
 * @param {number} [input.now]
 * @param {number} [input.retentionMs]
 * @param {number} [input.activeMs]
 * @returns {{
 *   version: number, at: string, incomingDir: string,
 *   retentionDays: number, retentionMs: number, activeMs: number,
 *   candidates: Array<object>, removable: string[], kept: Array<object>,
 * }}
 */
export function planStagingCleanup({
  incomingDir,
  dirs = [],
  now = Date.now(),
  retentionMs = STAGING_RETENTION_MS,
  activeMs = STAGING_ACTIVE_MS,
} = {}) {
  const base = String(incomingDir ?? '').replace(/\/+$/, '')
  const at = Number.isFinite(now) ? now : Date.now()
  // 保留期下界与工具层同口径：小于 1 天（含 0 / 负值 / NaN）一律退回默认 7 天。
  // 宁可多留，也不能让「保留期比活动窗口还短」的配置走到删除判据里。
  const keepFor = Number.isFinite(retentionMs) && retentionMs >= STAGING_MIN_RETENTION_MS
    ? retentionMs
    : STAGING_RETENTION_MS
  const activeFor = Number.isFinite(activeMs) && activeMs >= 0 ? activeMs : STAGING_ACTIVE_MS

  const candidates = []
  for (const raw of Array.isArray(dirs) ? dirs : []) {
    const name = String(raw?.name ?? '')
    const mtimeMs = raw?.mtimeMs === null || raw?.mtimeMs === undefined ? NaN : Number(raw.mtimeMs)
    const files = Array.isArray(raw?.files)
      ? raw.files.map((f) => ({ name: String(f?.name ?? ''), isDir: f?.isDir === true }))
      : []
    // 空 / 0 / 负值都按「未知」：这个目录可能刚被写，不能拿 0 当 1970 判成超期。
    // mtime 读不出来就当「刚刚动过」（skip_active），宁可漏清一个。
    const known = Number.isFinite(mtimeMs) && mtimeMs > 0
    const ageMs = known ? Math.max(0, at - mtimeMs) : 0
    const expired = known && ageMs >= keepFor

    // 除 `*.tmp` 与 `.plan` 之外的**任何**东西（含子目录）都算「别人的东西」。
    // 子目录也挡：`rm -f` 删不掉它，`rmdir` 又会失败，留着比半删干净。
    // 点文件口径与 shell 重扫对齐：只认非隐藏的 `*.tmp` 与 `.plan`，`.hidden.tmp` 不算残骸。
    const others = files.filter((f) => f.isDir
      || !(f.name === '.plan' || (!f.name.startsWith('.') && f.name.endsWith('.tmp'))))

    let decision = 'clean'
    let reason = '已超保留期，且目录里只有 *.tmp / .plan'
    if (!RUN_ID_RE.test(name)) {
      decision = 'skip_invalid_name'
      reason = 'basename 不是合法 runId（不在白名单里的目录一律不碰）'
    } else if (!known) {
      decision = 'skip_active'
      reason = 'mtime 读不出（空 / 0 / 负值都当未知），按刚刚动过处理，不清理'
    } else if (ageMs < activeFor) {
      decision = 'skip_active'
      reason = `mtime 距今不到 ${Math.round(activeFor / 60000)} 分钟，可能还有 run 在用`
    } else if (!expired) {
      decision = 'skip_recent'
      reason = `mtime 距今 ${Math.floor(ageMs / 86400000)} 天，未超 ${Math.round(keepFor / 86400000)} 天保留期`
    } else if (others.length > 0) {
      decision = 'skip_other_files'
      reason = `目录里还有 ${others.length} 个不属于暂存残骸的条目（${others.map((o) => o.name).slice(0, 3).join(', ')}），整目录保留`
    }

    candidates.push({
      path: base === '' ? name : `${base}/${name}`,
      basename: name,
      mtimeMs: known ? mtimeMs : null,
      mtime: known ? new Date(mtimeMs).toISOString() : null,
      ageMs,
      ageDays: Math.floor(ageMs / 86400000),
      expired,
      files: files.map((f) => f.name),
      fileCount: files.length,
      otherCount: others.length,
      decision,
      reason,
    })
  }

  return {
    version: STAGING_GC_MANIFEST_VERSION,
    at: new Date(at).toISOString(),
    incomingDir: base,
    retentionDays: Math.round(keepFor / 86400000),
    retentionMs: keepFor,
    activeMs: activeFor,
    candidates,
    removable: candidates.filter((c) => c.decision === 'clean').map((c) => c.basename),
    kept: candidates.filter((c) => c.decision !== 'clean'),
  }
}

/**
 * 把 manifest 渲染成**人能读、也能贴进报告**的文本（纯函数）。
 *
 * 刻意把「这是预演」放在第一行：这类文本最容易被从中间截一段拿去当「已经清理了」的证据。
 *
 * @param {ReturnType<typeof planStagingCleanup>} plan
 * @returns {string}
 */
export function renderStagingManifest(plan) {
  const p = plan ?? {}
  const candidates = Array.isArray(p.candidates) ? p.candidates : []
  const lines = []
  lines.push('sage-mem 远端暂存残骸清单（dry-run：本次一个字节都没有删除）')
  lines.push(`- DEV（deviceId）：${p.deviceId ?? '（读不出——不能用于 apply）'}`)
  lines.push(`- 远端 incoming：${p.incomingDir ?? '（未知）'}`)
  lines.push(`- 保留期：${p.retentionDays ?? STAGING_RETENTION_DAYS} 天；活动窗口：${Math.round((p.activeMs ?? STAGING_ACTIVE_MS) / 60000)} 分钟`)
  lines.push(`- 候选 ${candidates.length} 个：可清理 ${(p.removable ?? []).length} 个，跳过 ${(p.kept ?? []).length} 个`)
  if (candidates.length === 0) {
    lines.push('- （没有候选目录）')
    return `${lines.join('\n')}\n`
  }
  for (const c of candidates) {
    const verdict = c.decision === 'clean' ? '可清理' : `跳过（${c.decision}）`
    lines.push('')
    lines.push(`- ${c.path}`)
    lines.push(`  基名：${c.basename}  结论：${verdict}`)
    lines.push(`  修改时间：${c.mtime ?? '（读不出）'}（${c.ageDays} 天前）  超保留期：${c.expired ? '是' : '否'}`)
    lines.push(`  文件：${c.files.length === 0 ? '（空目录）' : c.files.join(', ')}`)
    lines.push(`  理由：${c.reason}`)
  }
  return `${lines.join('\n')}\n`
}

/**
 * 读远端暂存清单的 shell 命令（**只读**，一个删除动作都没有）。
 *
 * 输出协议（tab 分隔，名字放最后一段 —— 文件名里可以有空格，但不能有 tab：
 * 上行协议本身就拒 tab 名）：
 *
 * ```
 * DEV <deviceId>         ← 状态根的身份，apply 要靠它复核
 * NONE                   ← 没有 incoming 目录（不是错误）
 * G <dir> <mtimeSec>     ← mtime 读不出时是 `-`（解析成未知，判据按 skip_active）
 * F <dir> <fileName>
 * D <dir> <subDirName>
 * END
 * ```
 *
 * `DEV` 读不出时打 `DEV -`：那不影响 dry-run，但 apply 会因此拒绝。
 * 命令形状与上传脚本同口径：`sh -c '<脚本>'` 钉死 POSIX sh，单引号按 `'\''` 转义。
 *
 * @param {string} stateDir — 远端状态根
 * @returns {string}
 */
export function buildStagingListCommand(stateDir) {
  const sd = quoteForShell(assertRemotePath(stateDir, '远端状态目录'), '远端状态目录')
  const script = `SD=${sd}; INC="$SD/incoming"; `
    + 'if [ ! -d "$SD" ]; then printf \'DEV -\\n\'; printf \'NONE\\n\'; printf \'END\\n\'; exit 0; fi; '
    // deviceId 与 gate 同域：只认十六进制，提取后 lowercase 归一；instanceVersion 不是当前版本就当读不出。
    + 'DEV=$(sed -n \'s/.*"deviceId"[[:space:]]*:[[:space:]]*"\\([0-9a-fA-F]*\\)".*/\\1/p\' "$SD/instance.json" 2>/dev/null | head -n 1 | tr \'A-F\' \'a-f\'); '
    + 'IV=$(sed -n \'s/.*"instanceVersion"[[:space:]]*:[[:space:]]*\\([0-9][0-9]*\\).*/\\1/p\' "$SD/instance.json" 2>/dev/null | head -n 1); '
    + `[ "$IV" = "${INSTANCE_VERSION}" ] || DEV=; `
    + 'printf \'DEV %s\\n\' "${DEV:--}"; '
    + 'if [ ! -d "$INC" ]; then printf \'NONE\\n\'; printf \'END\\n\'; exit 0; fi; '
    + 'for d in "$INC"/*; do '
    + '[ -L "$d" ] && continue; '
    + '[ -d "$d" ] || continue; '
    + 'b=${d##*/}; '
    + 'if m=$(stat -c %Y "$d" 2>/dev/null); then :; else m=$(stat -f %m "$d" 2>/dev/null) || m=; fi; '
    // 两条 stat 都失败时明确输出 `-`（未知），绝不拿 0 冒充 1970。
    + 'printf \'G\\t%s\\t%s\\n\' "$b" "${m:--}"; '
    + 'for f in "$d"/* "$d"/.*; do '
    + '[ -e "$f" ] || [ -L "$f" ] || continue; '
    + 'fb=${f##*/}; '
    + 'case "$fb" in .|..) continue ;; esac; '
    + 'if [ -d "$f" ]; then printf \'D\\t%s\\t%s\\n\' "$b" "$fb"; else printf \'F\\t%s\\t%s\\n\' "$b" "$fb"; fi; '
    + 'done; done; '
    + 'printf \'END\\n\''
  return wrapPosixShellScript(script)
}

/**
 * 解析清单输出（纯函数）。
 *
 * 严格：认不出的行、没有 `END`（输出被截断）、文件行找不到所属目录 —— 一律
 * `ok: false`。这里的失败代价是「不删」，所以**故意不宽容**：半份清单拿去删东西
 * 比什么都不做危险得多。
 *
 * @param {string} text
 * @returns {{ok: true, dirs: Array<{name: string, mtimeMs: number, files: Array<{name: string, isDir: boolean}>}>, deviceId: string|null, missing: boolean}
 *   | {ok: false, error: string, line?: string}}
 */
export function parseStagingListing(text) {
  const lines = String(text ?? '').split('\n')
  let deviceId = null
  let missing = false
  let ended = false
  const order = []
  const byName = new Map()

  for (const raw of lines) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
    if (line === '') continue
    if (ended) {
      // END 之后还冒出东西 = 输出形态不对，不猜
      return { ok: false, error: 'trailing_output', line }
    }
    if (line === 'END') { ended = true; continue }
    if (line === 'NONE') { missing = true; continue }
    if (line.startsWith('DEV ')) {
      // 与 gate 的 parseInstanceJson 同域：小写 hex 8–64 位，其余一律当「读不出」。
      const v = line.slice('DEV '.length).trim().toLowerCase()
      deviceId = v === '' || v === '-' ? null : normalizeDeviceId(v)
      continue
    }
    const cut = line.indexOf('\t')
    if (cut < 0) return { ok: false, error: 'bad_line', line }
    const tag = line.slice(0, cut)
    const rest = line.slice(cut + 1)
    const cut2 = rest.indexOf('\t')
    if (cut2 < 0) return { ok: false, error: 'bad_line', line }
    const name = rest.slice(0, cut2)
    const value = rest.slice(cut2 + 1)
    if (tag === 'G') {
      const rawSec = value.trim()
      let mtimeMs = null
      if (rawSec !== '' && rawSec !== '-') {
        const sec = Number(rawSec)
        if (!Number.isFinite(sec)) return { ok: false, error: 'bad_mtime', line }
        // 0 / 负值同样按未知（与 planStagingCleanup 同口径），不当作 1970 的超期目录。
        if (sec > 0) mtimeMs = sec * 1000
      }
      if (byName.has(name)) return { ok: false, error: 'duplicate_dir', line }
      byName.set(name, { name, mtimeMs, files: [] })
      order.push(name)
      continue
    }
    if (tag === 'F' || tag === 'D') {
      const hit = byName.get(name)
      if (!hit) return { ok: false, error: 'orphan_entry', line }
      hit.files.push({ name: value, isDir: tag === 'D' })
      continue
    }
    return { ok: false, error: 'bad_tag', line }
  }

  if (!ended) return { ok: false, error: 'truncated_listing' }
  return { ok: true, dirs: order.map((n) => byName.get(n)), deviceId, missing }
}

/**
 * 远端清理脚本（**唯一一处会删东西的地方**）。
 *
 * 结构照着「错也错在什么都没删」写：
 *   ① 状态根不存在 / 没有 `instance.json` / `instanceVersion` 不是当前版本 /
 *      `deviceId` 读不出或与期望不符 → `REFUSE`，直接退出；
 *   ② 每个 basename 再来一次白名单校验（清单是外部输入，不能只信 JS 那一层）；
 *   ③ 候选是符号链接 → `KEEP symlink`（不跟随、不碰链接目标）；
 *   ④ 目录里有 `*.tmp` / `.plan` 之外的东西（含子目录、点文件 `.hidden.tmp`）→ `KEEP other_files`；
 *   ⑤ 只 `rm -f` 那两类，再 `rmdir`（非递归，失败就 `KEEP not_empty`）。
 *
 * 全程没有 `rm -rf`、没有 `mv`、不碰 `$MEM`。
 *
 * @param {object} input
 * @param {string} input.stateDir
 * @param {string} input.expectedDeviceId — 必须是这次 dry-run manifest 里的那个
 * @param {string[]} [input.targets] — 只处理这些 basename（都来自 manifest.removable）
 * @returns {string}
 */
export function buildStagingCleanupScript({ stateDir, expectedDeviceId, targets = [] } = {}) {
  const sd = quoteForShell(assertRemotePath(stateDir, '远端状态目录'), '远端状态目录')
  const want = normalizeDeviceId(expectedDeviceId)
  if (want === null) {
    throw new Error(
      '维护入口要一个明确的 expectedDeviceId（dry-run manifest 里的那个值，小写十六进制 8–64 位）：'
      + '没有它就没法证明「这次删的是同一台设备同一份库」，宁可拒绝',
    )
  }
  const names = []
  for (const t of Array.isArray(targets) ? targets : []) {
    const n = String(t ?? '')
    // 构造期就按 runId 白名单筛：非法 basename 根本不进脚本文本。
    if (!RUN_ID_RE.test(n)) throw new Error(`清理目标不是合法 runId（${JSON.stringify(n)}），拒绝生成脚本`)
    if (!names.includes(n)) names.push(n)
  }

  const loop = names.length === 0 ? ': # 本次没有可清理的目标' : `for name in ${names.join(' ')}; do`
  const body = names.length === 0 ? '' : `
  case "$name" in
    ''|.|..|*..*) printf 'KEEP bad_name %s\\n' "$name"; continue ;;
  esac
  case "$name" in
    [!A-Za-z0-9]*) printf 'KEEP bad_name %s\\n' "$name"; continue ;;
  esac
  case "$name" in
    *[!A-Za-z0-9_-]*) printf 'KEEP bad_name %s\\n' "$name"; continue ;;
  esac
  d="$INC/$name"
  if [ -L "$d" ]; then printf 'KEEP symlink %s\\n' "$name"; continue; fi
  if [ ! -d "$d" ]; then printf 'KEEP missing %s\\n' "$name"; continue; fi
  other=0
  for f in "$d"/* "$d"/.*; do
    [ -e "$f" ] || [ -L "$f" ] || continue
    fb=\${f##*/}
    case "$fb" in .|..) continue ;; esac
    if [ -d "$f" ]; then other=1; continue; fi
    case "$fb" in
      .plan) : ;;
      .*) other=1 ;;
      *.tmp) : ;;
      *) other=1 ;;
    esac
  done
  if [ "$other" -ne 0 ]; then printf 'KEEP other_files %s\\n' "$name"; continue; fi
  rm -f "$d"/*.tmp 2>/dev/null
  rm -f "$d"/.plan 2>/dev/null
  if rmdir "$d" 2>/dev/null; then printf 'CLEANED %s\\n' "$name"
  else printf 'KEEP not_empty %s\\n' "$name"; fi
done`

  return `SD=${sd}
INC="$SD/incoming"
WANT="${want}"

if [ ! -d "$SD" ]; then printf 'REFUSE no_state\\n'; exit 0; fi
if [ ! -f "$SD/instance.json" ]; then printf 'REFUSE no_instance\\n'; exit 0; fi
IV=$(sed -n 's/.*"instanceVersion"[[:space:]]*:[[:space:]]*\\([0-9][0-9]*\\).*/\\1/p' "$SD/instance.json" 2>/dev/null | head -n 1)
if [ "$IV" != "${INSTANCE_VERSION}" ]; then printf 'REFUSE bad_version\\n'; exit 0; fi
DEV=$(sed -n 's/.*"deviceId"[[:space:]]*:[[:space:]]*"\\([0-9a-fA-F]*\\)".*/\\1/p' "$SD/instance.json" 2>/dev/null | head -n 1 | tr 'A-F' 'a-f')
if [ -z "$DEV" ]; then printf 'REFUSE device_unreadable\\n'; exit 0; fi
if [ "$DEV" != "$WANT" ]; then printf 'REFUSE device_mismatch\\n'; exit 0; fi
if [ ! -d "$INC" ]; then printf 'DONE_GC %s\\n' "$(date +%Y%m%d-%H%M%S)"; exit 0; fi

${loop}${body}

printf 'DONE_GC %s\\n' "$(date +%Y%m%d-%H%M%S)"
exit 0
`
}

/**
 * 清理脚本的**远端命令**（`sh -c '<脚本>'`，与 `buildUploadCommand` 同一套引号编码）。
 *
 * `buildStagingCleanupScript` 仍返回裸脚本原文（它是被检查、被解析的对象）；
 * 真正交给 `spawnSsh` 的必须是这个固定 POSIX sh 的命令。
 *
 * @param {Parameters<typeof buildStagingCleanupScript>[0]} input
 * @returns {string}
 */
export function buildStagingCleanupCommand(input = {}) {
  return wrapPosixShellScript(buildStagingCleanupScript(input))
}

/**
 * 解析清理脚本的输出（纯函数）。
 *
 * @param {string} text
 * @returns {{cleaned: string[], kept: Array<{name: string, reason: string}>, refused: {reason: string}|null, done: boolean, unparsed: number}}
 */
export function parseStagingCleanupOutput(text) {
  const out = { cleaned: [], kept: [], refused: null, done: false, unparsed: 0 }
  for (const raw of String(text ?? '').split('\n')) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
    if (line.trim() === '') continue
    if (line.startsWith('CLEANED ')) { out.cleaned.push(line.slice('CLEANED '.length)); continue }
    if (line.startsWith('KEEP ')) {
      const rest = line.slice('KEEP '.length)
      const cut = rest.indexOf(' ')
      const reason = cut < 0 ? rest : rest.slice(0, cut)
      const name = cut < 0 ? '' : rest.slice(cut + 1)
      out.kept.push({ name, reason })
      continue
    }
    if (line.startsWith('REFUSE ')) {
      // 这里的值**不是业务码**（`codes.js` 里没有它，也不该有）：它是我们自己的 shell
      // 打出来的拒绝理由，和远端 FATAL 码同样是「协议文本」。所以字段叫 `reason`，
      // 消费方的业务码仍然是外面那个 `code: 'gate'`。
      if (out.refused === null) out.refused = { reason: line.slice('REFUSE '.length).trim() }
      continue
    }
    if (line.startsWith('DONE_GC')) { out.done = true; continue }
    out.unparsed += 1
  }
  return out
}

/**
 * 跑一次残骸维护（默认 dry-run）。
 *
 * @param {object} input
 * @param {string} input.host — ssh 别名
 * @param {string} input.remotePath — 远端记忆目录（状态根由 `remoteStateDirOf` 推出）
 * @param {boolean} [input.apply=false] — 真的删；必须同时给 `expectedDeviceId`
 * @param {string} [input.expectedDeviceId] — 来自 dry-run manifest
 * @param {number} [input.now]
 * @param {number} [input.retentionMs]
 * @param {number} [input.activeMs]
 * @param {number} [input.timeoutMs]
 * @param {object} [input.deps] — `{ remoteRun }` 注入点
 * @returns {Promise<object>}
 */
export async function runStagingCleanup({
  host,
  remotePath,
  apply = false,
  expectedDeviceId,
  now = Date.now(),
  retentionMs = STAGING_RETENTION_MS,
  activeMs = STAGING_ACTIVE_MS,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  deps = {},
} = {}) {
  // 路径形状的判据只有一份（`gate.js`）：配置错就现在抛，与 `push.js` / `resolve.js` 同口径。
  const stateDir = remoteStateDirOf(remotePath)
  const incomingDir = `${stateDir.replace(/\/+$/, '')}/incoming`
  const h = String(host ?? '').trim()

  const run = deps.remoteRun ?? ((args) => spawnSsh(args))
  const base = {
    ok: true,
    applied: false,
    host: h,
    remotePath,
    stateDir,
    incomingDir,
    deviceId: null,
    cleaned: [],
    kept: [],
    refused: null,
  }

  if (h === '') {
    return { ...base, ok: false, code: 'no_host', error: '错误：no_host — 还没配置远端主机（SSH 别名）' }
  }

  // ── ① 只读清单（一次 ssh）──
  let listing
  try {
    const res = await run({ host: h, command: buildStagingListCommand(stateDir), timeoutMs })
    listing = parseStagingListing(res?.stdout ?? '')
  } catch (err) {
    return {
      ...base,
      ok: false,
      code: 'io_error',
      error: `错误：io_error — 列远端暂存清单失败（${String(err?.stderr ?? '').trim() || String(err?.message ?? err)}），什么都没删`,
    }
  }
  if (listing.ok !== true) {
    return {
      ...base,
      ok: false,
      code: 'io_error',
      error: `错误：io_error — 远端清单读不懂（${listing.error}${listing.line ? `：${listing.line}` : ''}），什么都没删`,
    }
  }

  const plan = planStagingCleanup({ incomingDir, dirs: listing.dirs, now, retentionMs, activeMs })
  const manifest = { ...plan, deviceId: listing.deviceId, missing: listing.missing === true }
  const result = {
    ...base,
    deviceId: listing.deviceId,
    manifest,
    kept: plan.kept.map((c) => ({ name: c.basename, reason: c.decision })),
  }

  if (apply !== true) {
    return { ...result, applied: false, report: renderStagingManifest(manifest) }
  }

  // ── ② apply 前置：必须带这次 manifest 的 deviceId ──
  const want = normalizeDeviceId(expectedDeviceId)
  if (want === null) {
    return {
      ...result,
      ok: false,
      code: 'invalid',
      report: renderStagingManifest(manifest),
      error: '错误：invalid — apply 必须同时给 expectedDeviceId（dry-run manifest 里的那个值）；'
        + '不拿一份旧清单盲删',
    }
  }
  if (listing.deviceId === null) {
    return {
      ...result,
      ok: false,
      code: 'denied',
      report: renderStagingManifest(manifest),
      error: '错误：denied — 远端的 deviceId 读不出来，无法确认「这是同一份库」',
    }
  }
  if (listing.deviceId !== want) {
    result.refused = { reason: 'device_mismatch' }
    return {
      ...result,
      ok: false,
      code: 'gate',
      report: renderStagingManifest(manifest),
      error: `错误：gate — 远端的 deviceId 已经变了（清单里是 ${listing.deviceId}，你给的是 ${want}）。`
        + '这不是同一次 dry-run 看到的那份库，什么都没删；重新跑一次 dry-run 再说',
    }
  }

  // ── ③ 真的执行（脚本里还会再复核一遍状态根与 deviceId）──
  let out = null
  try {
    // 与上传脚本同口径：命令是 `sh -c '<脚本>'`，不让远端登录 shell 的方言碰它。
    const command = buildStagingCleanupCommand({ stateDir, expectedDeviceId: want, targets: plan.removable })
    const res = await run({ host: h, command, timeoutMs })
    out = parseStagingCleanupOutput(res?.stdout ?? '')
  } catch (err) {
    return {
      ...result,
      ok: false,
      code: 'io_error',
      report: renderStagingManifest(manifest),
      error: `错误：io_error — 清理命令没有正常返回（${String(err?.stderr ?? '').trim() || String(err?.message ?? err)}）；`
        + '已删掉的内容以远端现状为准，重跑 dry-run 即可看到',
    }
  }

  if (out.refused !== null) {
    result.refused = out.refused
    return {
      ...result,
      ok: false,
      code: 'gate',
      report: renderStagingManifest(manifest),
      error: `错误：gate — 远端在清理脚本里复核失败（${out.refused.reason}），什么都没删`,
    }
  }
  if (out.done !== true) {
    return {
      ...result,
      ok: false,
      code: 'io_error',
      report: renderStagingManifest(manifest),
      error: `错误：io_error — 清理脚本没有收尾（${out.unparsed} 行认不出）；已删的以远端现状为准`,
    }
  }

  return {
    ...result,
    ok: true,
    applied: true,
    cleaned: out.cleaned,
    kept: [...result.kept, ...out.kept.map((k) => ({ name: k.name, reason: k.reason }))],
    report: renderStagingManifest(manifest),
    unparsedLines: out.unparsed,
  }
}
