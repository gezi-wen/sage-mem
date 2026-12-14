/**
 * sage-mem 业务错误码的**唯一清单**（2026-11-03 归一，2.2.0）。
 *
 * 为什么要有它：`code` 曾经同时存在三套命名法 ——
 *   - snake_case：`io_error` / `not_found` / `stale_version`
 *   - kebab-case：`not-found` / `move-failed` / `lock-table-unknown`
 *   - UPPER：`UNVERIFIED_OVERWRITE` / `FLOOD`
 * 更糟的是**同一概念两个值并存**：`not_found`（reader）与 `not-found`（archive）、
 * `too_big` 与 `too-big`。消费方只能两边都匹配，漏一边就是静默的错误分支
 * （`client/50-shared-ui.js` 的 code → i18n 映射表就踩过）。
 *
 * 现在：**业务码一律 snake_case，且必须在本文件登记**。
 * `test/code-registry-test.mjs` 盯着两件事：
 *   1. `lib/**` 里出现的 `code:` 字面量必须在 `CODES` 里；
 *   2. 清单里不许出现 kebab-case。
 *
 * ⚠️ **不在本清单的三类码，不要往这里加：**
 *   - **Node errno**：`ENOENT` / `EEXIST` / `EIO` / `EACCES` …——不是我们的命名空间，
 *     它们来自 `node:fs`，我们只是判读。
 *   - **宿主的码**：`FS_SANDBOX_DENIED` / `FS_STALE_VERSION`——我们在解读 DSH 的文件沙箱
 *     与版本闸，改名等于假装自己拥有它。
 *   - **`Error.code`**：`SAGE_MEM_UNVERIFIED_OVERWRITE` / `LOCK_TABLE_UNKNOWN`——
 *     挂在**异常对象**上而非返回值里，保留 UPPER 前缀是为了与 errno 区分（`error.code`
 *     和 `result.code` 是两个命名空间，别合并）。
 */

/** 全部业务码。值的唯一合法拼写就是键名。 */
export const CODES = Object.freeze({
  // ── 读 / 扫描 ──
  missing: 'missing',
  not_found: 'not_found',
  denied: 'denied',
  symlink: 'symlink',
  stat_failed: 'stat_failed',
  not_file: 'not_file',
  not_dir: 'not_dir',
  too_big: 'too_big',
  malformed: 'malformed',
  // ── 写 ──
  invalid: 'invalid',
  invalid_transition: 'invalid_transition',
  io_error: 'io_error',
  changed: 'changed',
  stale_version: 'stale_version',
  revision_changed: 'revision_changed',
  unsupported: 'unsupported',
  exists: 'exists',
  // ── 归档 ──
  not_archived: 'not_archived',
  move_failed: 'move_failed',
  target_exists: 'target_exists',
  delete_failed: 'delete_failed',
  restore_failed: 'restore_failed',
  invalid_name: 'invalid_name',
  reserved: 'reserved',
  locked: 'locked',
  lock_unknown: 'lock_unknown',
  lock_table_unknown: 'lock_table_unknown',
  lock_busy: 'lock_busy',
  lock_io: 'lock_io',
  retry: 'retry',
  read_failed: 'read_failed',
  rollback_conflict: 'rollback_conflict',
  stale_revision: 'stale_revision',
  unverified_overwrite: 'unverified_overwrite',
  // ── 裁段（2.10.1 体积治理）──
  // 「裁一段下来归档」是一条独立的写路径（trim-archive），它的失败码不能借用整文件归档那套：
  // 归档失败后主文件还没动，与「归档成功、改主文件失败」是两种完全不同的现场。
  non_entry: 'non_entry',
  no_frontmatter: 'no_frontmatter',
  selector_missing: 'selector_missing',
  selector_conflict: 'selector_conflict',
  selector_invalid: 'selector_invalid',
  heading_not_found: 'heading_not_found',
  heading_ambiguous: 'heading_ambiguous',
  segment_too_small: 'segment_too_small',
  remain_too_small: 'remain_too_small',
  reason_too_short: 'reason_too_short',
  // ── 跨设备同步（2.27.0）──
  no_host: 'no_host',
  no_remote_path: 'no_remote_path',
  sync_failed: 'sync_failed',
  // 2.28.0 拉取：拉回来的正文与清单里的 sha256 不符（传输截断 / 行尾转换 / 远端刚好在改）。
  // 与 `stale_revision`（本地在报告之后被改过）分开：一个错在传输，一个错在并发。
  stale_remote: 'stale_remote',
  // 一次要搬的文件超过上限（本地库基本为空时会撞上）——「用法不对」不是「同步失败」。
  too_many: 'too_many',
  // 写协议已有的码（`write-protocol.js` 的 `ERR_ALREADY_EXISTS`）；拉取把它当「降级成冲突」的信号，
  // 所以这里必须能按值匹配。
  already_exists: 'already_exists',
  // ── 跨设备推送（3.0.0）──
  // 写入门：远端不是 sage-mem 库 / 身份文件读不出。与「连不上」分开 ——
  // 连不上是抛错（异常），门不过是一个明确的结论（返回值）。
  gate: 'gate',
  // 写入门要求人点头（首次向这台设备推送，或远端换了库）。
  need_confirm: 'need_confirm',
  // 上行没走完：传输断了、超时、或远端脚本在提交之前停下。三条的后果相同 ——
  // 「不知道进去了几个」，所以同一个码，靠 error 文案区分。
  upload_failed: 'upload_failed',
  // 本地文件在报告之后被改过：预演里没有它，就不推它。与 `stale_remote` 正好对称
  // （一个错在本地并发，一个错在远端并发）。
  stale_local: 'stale_local',
  // 远端没有回报某一条（脚本中途退出）：按未完成处理，绝不默认成功。
  no_report: 'no_report',
  // 3.1.9：远端 per-run 暂存目录 `$SD/incoming/<runId>` 的排他创建失败 —— 同名的断线残骸，
  // 或同一 runId 的并发调用。它**不是**业务失败：一个字节都没动，换个 runId 重跑即可。
  // 与 `mkdir_incoming`（父目录建不出来：权限 / 只读盘）分开，后者才是环境问题。
  // 这个码由远端脚本打在 `FATAL run_exists` 上，`parseUploadOutput` 原样带回来。
  run_exists: 'run_exists',
  // ── 跨设备裁决（3.0.0 第 4 步）──
  // 这六个码由 `sync/resolve.js` 返回。它们**不经过 `code: 'x'` 字面量**（走的是
  // `bad(code, …)` 的变量），所以 `code-registry-test` 的扫描抓不到 —— 正因为抓不到，
  // 更要按契约登记在这里：清单是给人和下一个维护者看的，不是只给测试看的。
  not_open: 'not_open',
  not_sync: 'not_sync',
  no_remote: 'no_remote',
  local_missing: 'local_missing',
  conflict: 'conflict',
  fatal: 'fatal',
  // 远端脚本对某一条回了 `FAIL <原因>`（`mv` 失败、备份失败…）。
  // 与 `upload_failed` 分开：那个是**整批传输层面**没走完（ssh 断了 / 超时），
  // 这个是「传到了，但远端那一条没落地」—— 前者不知道进去了几个，后者知道。
  failed: 'failed',
  // ── 其它 ──
  memory_unavailable: 'memory_unavailable',
  flood: 'flood',
})

/** 值集合（判据用）。 */
export const CODE_VALUES = new Set(Object.keys(CODES))

/** 这个 code 是不是登记过的业务码。 */
export function isKnownCode(value) {
  return typeof value === 'string' && CODE_VALUES.has(value)
}
