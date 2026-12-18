#!/usr/bin/env node
/**
 * sync-staging-gc-test.mjs — P0-A §4.4.1：远端暂存**残骸**的维护入口（3.1.9）。
 *
 * 隔离之后不会再互删，但断线（trap 没跑到 / `rm` 失败）仍会在远端留下
 * `$SD/incoming/<runId>/` 里的 `.tmp` 与 `.plan`。这个入口的唯一职责是**显式地**收它们：
 *
 *   - 默认 dry-run：只出 manifest，一个字节都不删；
 *   - `apply` 必须同时给 `expectedDeviceId`（来自 dry-run 那份 manifest）—— 换库就拒绝；
 *   - 只碰 basename 符合 runId 白名单的 per-run 子目录；
 *   - 只删其中的 `*.tmp` 与 `.plan`，再 `rmdir`；有**任何其他东西**就整目录留下并报告；
 *   - 绝无 `rm -rf`，不做后台定时，不嵌进上传脚本。
 *
 * 判据（谁可清、谁跳过）是纯函数，直接喂合成清单测；只有最后的「发命令 / 读结果」
 * 走注入点，不连真机。
 *
 * 用法: node test/sync-staging-gc-test.mjs
 */
let pass = 0
let fail = 0
function ok(cond, name, extra) {
  if (cond) { pass++; console.log('  PASS ' + name) }
  else { fail++; console.log('  FAIL ' + name + (extra ? ' — ' + extra : '')) }
}
function group(t) { console.log('== ' + t + ' ==') }
function throws(fn) {
  try { fn(); return null } catch (err) { return err }
}

const DAY = 24 * 60 * 60 * 1000
const NOW = Date.parse('2026-12-14T16:30:00.000Z')
const STATE_DIR = '/srv/sage/.sage-mem'
const INCOMING = `${STATE_DIR}/incoming`
const HOST = 'my-server'
const REMOTE_PATH = '/srv/sage/memory'

const {
  STAGING_RETENTION_DAYS,
  STAGING_RETENTION_MS,
  STAGING_ACTIVE_MS,
  STAGING_MIN_RETENTION_DAYS,
  STAGING_MIN_RETENTION_MS,
  buildStagingCleanupScript,
  buildStagingCleanupCommand,
  buildStagingListCommand,
  parseStagingCleanupOutput,
  parseStagingListing,
  planStagingCleanup,
  renderStagingManifest,
  runStagingCleanup,
} = await import('../lib/sync/staging-gc.js').catch((err) => {
  console.log('  FAIL 导入 lib/sync/staging-gc.js — ' + String(err?.message ?? err).slice(0, 160))
  console.log('\n结果：0 passed, 1 failed')
  process.exit(1)
})

/** 还原 `sh -c '<脚本>'`：与 upload 的编码同一条规矩（`'\''` 还原成单引号）。 */
function unwrapShellCommand(command) {
  const s = String(command ?? '')
  if (!s.startsWith("sh -c '") || !s.endsWith("'")) return s
  return s.slice("sh -c '".length, -1).replace(/'\\''/g, "'")
}

/** 造一条清单项（模拟 IO 层从远端读到的东西）。 */
function dirEntry(name, { ageDays = 8, files = [`${name}-part.md.tmp`, '.plan'], dirs = [], symlink = false, nowMs = NOW } = {}) {
  return {
    name,
    mtimeMs: nowMs - ageDays * DAY,
    files: [...files.map((f) => ({ name: f, isDir: false })), ...dirs.map((d) => ({ name: d, isDir: true }))],
    ...(symlink ? { symlink: true } : {}),
  }
}

// ══════════════════════════════════════════════════════════════════
group('0. 常量与 impl 形状')
{
  ok(STAGING_RETENTION_DAYS === 7, '默认保留期 7 天', String(STAGING_RETENTION_DAYS))
  ok(STAGING_RETENTION_MS === 7 * DAY, '保留期毫秒数与天数一致', String(STAGING_RETENTION_MS))
  ok(STAGING_ACTIVE_MS > 0 && STAGING_ACTIVE_MS < STAGING_RETENTION_MS,
    '活动窗口比保留期短（近期目录 ≠ 活动 run，两个跳过理由分开）', String(STAGING_ACTIVE_MS))
  ok(STAGING_MIN_RETENTION_DAYS === 1 && STAGING_MIN_RETENTION_MS === DAY,
    '保留期下界 1 天（与工具层同一个口径）', String(STAGING_MIN_RETENTION_MS))
  ok(STAGING_MIN_RETENTION_MS > STAGING_ACTIVE_MS,
    '保留期下界远高于活动窗口（0 / 负数不可能把保留期压到活动窗口以内）')
  ok(typeof runStagingCleanup === 'function' && typeof buildStagingCleanupScript === 'function',
    '入口与命令构造器都导出了')
}

// ══════════════════════════════════════════════════════════════════
group('1. 纯判据：超期只含 .tmp/.plan 的才可清，其余一律跳过并给理由')
{
  const plan = planStagingCleanup({
    incomingDir: INCOMING,
    now: NOW,
    dirs: [
      dirEntry('runOld1'),                                             // 8 天，只有 tmp/plan → 可清
      dirEntry('runOld2', { files: ['.plan'] }),                        // 只有 .plan → 可清
      dirEntry('runOld3', { files: [] }),                               // 空目录 → 可清
      dirEntry('runRecent', { ageDays: 6 }),                            // 6 天，未超期 → 跳过
      dirEntry('runActive', { ageDays: 0 }),                            // 刚动过 → 活动 run → 跳过
      dirEntry('runDirty', { files: ['.plan', 'stray.md'] }),           // 有别的文件 → 保留整目录
      dirEntry('runSub', { dirs: ['nested'] }),                         // 有子目录 → 保留整目录
      dirEntry('bad..name'),                                            // 非法 basename
      dirEntry('bad.name'),                                             // 点号 → 非法
      dirEntry('bad name'),                                             // 空格 → 非法
      dirEntry('-badstart'),                                            // 首字符不是字母数字 → 非法
    ],
  })

  const byName = new Map(plan.candidates.map((c) => [c.basename, c]))
  ok(plan.candidates.length === 11, '清单列出全部 11 个候选', String(plan.candidates.length))

  ok(byName.get('runOld1').decision === 'clean', 'runOld1 → clean', byName.get('runOld1').reason)
  ok(byName.get('runOld2').decision === 'clean', 'runOld2（只有 .plan）→ clean')
  ok(byName.get('runOld3').decision === 'clean', 'runOld3（空目录）→ clean')
  ok(byName.get('runRecent').decision === 'skip_recent', '6 天 → skip_recent', byName.get('runRecent').reason)
  ok(byName.get('runActive').decision === 'skip_active', '刚动过 → skip_active（活动 run）', byName.get('runActive').reason)
  ok(byName.get('runDirty').decision === 'skip_other_files', '含 stray.md → skip_other_files', byName.get('runDirty').reason)
  ok(byName.get('runSub').decision === 'skip_other_files', '含子目录 → skip_other_files', byName.get('runSub').reason)
  ok(byName.get('bad..name').decision === 'skip_invalid_name', '`bad..name` → skip_invalid_name')
  ok(byName.get('bad.name').decision === 'skip_invalid_name', '带点号 → skip_invalid_name')
  ok(byName.get('bad name').decision === 'skip_invalid_name', '带空格 → skip_invalid_name')
  ok(byName.get('-badstart').decision === 'skip_invalid_name', '首字符非字母数字 → skip_invalid_name')

  ok(plan.removable.join(',') === 'runOld1,runOld2,runOld3', '可清集合只含那三个', plan.removable.join(','))
  ok(plan.kept.every((c) => c.decision !== 'clean'), 'kept 里没有可清项')
  ok(plan.kept.length === 8, 'kept 8 个（含非法 basename）', String(plan.kept.length))

  for (const c of plan.candidates) {
    ok(typeof c.path === 'string' && c.path.startsWith(`${INCOMING}/`),
      `candidate.path 是绝对路径（${c.basename}）`, String(c.path))
    ok(Number.isFinite(c.mtimeMs) && typeof c.mtime === 'string', `candidate 带 mtime（${c.basename}）`)
    ok(typeof c.expired === 'boolean', `candidate 带 expired 布尔（${c.basename}）`)
    ok(Array.isArray(c.files), `candidate 带文件清单（${c.basename}）`)
  }
  ok(byName.get('runOld1').expired === true && byName.get('runRecent').expired === false,
    'expired 按保留期判（8 天 true / 6 天 false）')
  ok(byName.get('runDirty').files.join(',') === '.plan,stray.md', '文件清单逐字带出来', byName.get('runDirty').files.join(','))

  // 边界：正好等于保留期
  const exact = planStagingCleanup({
    incomingDir: INCOMING, now: NOW, dirs: [dirEntry('runExact', { ageDays: 7 })],
  })
  ok(exact.candidates[0].decision === 'clean', '恰好 7 天算超期（>= 保留期）', exact.candidates[0].decision)
  const justUnder = planStagingCleanup({
    incomingDir: INCOMING, now: NOW, dirs: [{ name: 'runJust', mtimeMs: NOW - 7 * DAY + 1000, files: [{ name: '.plan', isDir: false }] }],
  })
  ok(justUnder.candidates[0].decision === 'skip_recent', '差 1 秒未超期就跳过', justUnder.candidates[0].decision)

  // 自定义保留期
  const custom = planStagingCleanup({
    incomingDir: INCOMING, now: NOW, retentionMs: 2 * DAY, dirs: [dirEntry('run3d', { ageDays: 3 })],
  })
  ok(custom.candidates[0].decision === 'clean', '保留期可传（2 天时 3 天的可清）')

  // 保留期下界防御：0 / 负数 / 小于 1 天 / 非数字一律退回默认 7 天（失败关闭）
  for (const [label, bad] of [['0', 0], ['负数', -5 * DAY], ['半小时', 30 * 60 * 1000], ['NaN', NaN]]) {
    const guarded = planStagingCleanup({
      incomingDir: INCOMING, now: NOW, retentionMs: bad, dirs: [dirEntry('run3d', { ageDays: 3 })],
    })
    ok(guarded.retentionMs === STAGING_RETENTION_MS && guarded.candidates[0].decision === 'skip_recent',
      `retentionMs=${label} 被下界挡回默认 7 天（3 天的目录不删）`, `${guarded.retentionMs} / ${guarded.candidates[0].decision}`)
  }
  const minOk = planStagingCleanup({
    incomingDir: INCOMING, now: NOW, retentionMs: STAGING_MIN_RETENTION_MS,
    dirs: [dirEntry('run2d', { ageDays: 2 })],
  })
  ok(minOk.candidates[0].decision === 'clean', '正好 1 天（下界）允许，2 天前的可清', minOk.candidates[0].decision)

  // NB-2：未知 mtime（null / 0 / 负值 / 空串 / NaN）一律 skip_active，绝不拿 0 当 1970 判超期
  for (const [label, bad] of [['null', null], ['0', 0], ['负值', -1000], ['空串', ''], ['undefined', undefined], ['NaN', NaN]]) {
    const unknown = planStagingCleanup({
      incomingDir: INCOMING, now: NOW,
      dirs: [{ name: 'runUnknown', mtimeMs: bad, files: [{ name: '.plan', isDir: false }] }],
    })
    const c = unknown.candidates[0]
    ok(c.decision === 'skip_active' && c.mtimeMs === null && c.expired === false && c.ageMs === 0,
      `mtime=${label} → 未知 → skip_active（不判超期）`, JSON.stringify({ d: c.decision, m: c.mtimeMs, e: c.expired }))
    ok(c.reason.includes('mtime'), `mtime=${label} 的跳过理由说明是 mtime 读不出`, c.reason)
    ok(unknown.removable.length === 0, `mtime=${label} 不进 removable`)
  }

  // 空清单
  const empty = planStagingCleanup({ incomingDir: INCOMING, now: NOW, dirs: [] })
  ok(empty.candidates.length === 0 && empty.removable.length === 0, '没有候选时不炸')
}

// ══════════════════════════════════════════════════════════════════
group('2. plan 自带「这次要删什么」的证据，report 里都能读到')
{
  const plan = planStagingCleanup({
    incomingDir: INCOMING, now: NOW,
    dirs: [dirEntry('runOld1'), dirEntry('runDirty', { files: ['stray.md'] })],
  })
  const text = renderStagingManifest(plan)
  ok(text.includes(INCOMING), 'manifest 里有 incoming 的绝对路径')
  ok(text.includes(`${INCOMING}/runOld1`), 'manifest 里有每个候选的绝对路径', '')
  ok(text.includes('runOld1') && text.includes('runDirty'), 'manifest 里有 basename')
  ok(/2026-11-2\d|2026-12-0\d|2026-12-14/.test(text), 'manifest 里有可读的 mtime')
  ok(text.includes('runOld1-part.md.tmp'), 'manifest 里有文件清单')
  ok(text.includes('超保留期') || text.includes('已超期'), 'manifest 标了是否超保留期')
  ok(text.includes('dry-run') || text.includes('未删除'), 'manifest 明确写着「这是预演」')
  ok(text.includes('可清理') && (text.includes('跳过') || text.includes('保留')), 'manifest 同时列可清与跳过')
  ok(!text.includes('rm -rf'), 'manifest 里没有 rm -rf')

  // NB-7：纯文本报告也打印 deviceId（与工具描述 / JSON 里的 deviceId 同一份事实）
  const withDev = renderStagingManifest({ ...plan, deviceId: '8f3a2c1e' })
  ok(withDev.includes('DEV') && withDev.includes('8f3a2c1e'),
    'manifest 纯文本带 DEV 行并打印 deviceId', withDev.split('\n')[1])
  const noDev = renderStagingManifest(plan)
  ok(noDev.includes('DEV') && noDev.includes('读不出'),
    '没有 deviceId 时 DEV 行明确写「读不出」，不假装已确认', noDev.split('\n')[1])
}

// ══════════════════════════════════════════════════════════════════
group('3. 远端清单命令与解析（纯字符串，不执行）')
{
  const cmd = buildStagingListCommand(STATE_DIR)
  ok(cmd.startsWith("sh -c '") && cmd.endsWith("'"), '【NB-1】清单命令包在 `sh -c \'...\'` 里（固定 POSIX sh）', cmd.slice(0, 16))
  const raw = unwrapShellCommand(cmd)
  ok(raw.includes(`SD='${STATE_DIR}'`), '命令把状态根钉成字面量', raw.slice(0, 40))
  ok(raw.includes('INC="$SD/incoming"'), '清单只看 incoming')
  ok(raw.includes('stat -c %Y') && raw.includes('stat -f %m'), 'mtime 取 GNU 与 BSD 两种 stat')
  ok(raw.includes('${m:--}') && !raw.includes('${m:-0}'),
    '【NB-2】两条 stat 都失败时输出 `-`（未知），不输出 0', raw.slice(raw.indexOf('stat -c'), raw.indexOf('stat -c') + 140))
  ok(raw.includes('[ -L "$d" ] && continue'), '【NB-4】符号链接候选目录在 list 里就跳过（不跟随）')
  ok(raw.includes('instanceVersion') && raw.includes('DEV='),
    '【NB-6】deviceId 读不出 / instanceVersion 不匹配时 DEV 留空（apply 会拒）')
  ok(raw.includes('[0-9a-fA-F]*') && raw.includes("tr 'A-F' 'a-f'"),
    '【NB-6】deviceId 只提取 hex 并 lowercase 归一（与 gate 同域）')
  ok(!raw.includes('rm '), '清单命令里没有任何删除动作')
  // `[[:space:]]` 是 POSIX 字符类，不是 bash 的 `[[`；剥掉它再查。
  ok(!/\[\[/.test(raw.replace(/\[\[:[a-z]+:\]\]/g, '')), 'POSIX sh，不用 [[')
  ok(throws(() => buildStagingListCommand('relative/dir')) !== null, '相对路径的状态根被拒')
  ok(throws(() => buildStagingListCommand('/a\0b')) !== null, 'NUL 被拒（sh -c 编码前检查）')

  const text = [
    'G\trunOld1\t1765000000',
    'F\trunOld1\ta.md.tmp',
    'F\trunOld1\t.plan',
    'G\trunDirty\t1765000000',
    'F\trunDirty\tstray.md',
    'D\trunDirty\tnested',
    'END',
  ].join('\n')
  const parsed = parseStagingListing(text)
  ok(parsed.ok === true, '正常清单解析成功', String(parsed.error ?? ''))
  ok(parsed.dirs.length === 2, '两个目录', String(parsed.dirs.length))
  ok(parsed.dirs[0].name === 'runOld1' && parsed.dirs[0].mtimeMs === 1765000000 * 1000, '目录名与 mtime 秒转毫秒')
  ok(parsed.dirs[0].files.map((f) => f.name).join(',') === 'a.md.tmp,.plan', '文件清单按行归到目录下')
  ok(parsed.dirs[1].files.some((f) => f.name === 'nested' && f.isDir === true), '子目录被标成 isDir')

  ok(parseStagingListing('DEV 8f3a2c1e\nNONE\nEND\n').dirs.length === 0, '`NONE` = 没有 incoming 目录（不是错误）')
  ok(parseStagingListing('DEV 8f3a2c1e\nNONE\nEND\n').ok === true, '没有 incoming 也算解析成功')
  ok(parseStagingListing('DEV 8f3a2c1e\nNONE\nEND\n').deviceId === '8f3a2c1e', 'DEV 行带出 deviceId')
  ok(parseStagingListing('DEV -\nNONE\nEND\n').deviceId === null, '`DEV -` = 身份读不出（apply 会因此拒绝）')
  // NB-6：deviceId 与 gate 同域（小写 hex 8–64），解析时 lowercase 归一；非法值当读不出
  ok(parseStagingListing('DEV 8F3A2C1E\nNONE\nEND\n').deviceId === '8f3a2c1e',
    'DEV 大写 hex 解析时 lowercase 归一', String(parseStagingListing('DEV 8F3A2C1E\nNONE\nEND\n').deviceId))
  ok(parseStagingListing('DEV 8f3a2c1\nNONE\nEND\n').deviceId === null, '7 位 hex < 8 位 → 当读不出')
  ok(parseStagingListing('DEV 8f3a2c1e-0000\nNONE\nEND\n').deviceId === null, '带连字符 → 当读不出')
  ok(parseStagingListing('DEV not-hex-id\nNONE\nEND\n').deviceId === null, '非 hex → 当读不出')
  ok(parseStagingListing('').ok === false, '空输出 → 失败（不是「没有残骸」）')
  ok((parseStagingListing('').dirs ?? []).length === 0, '失败时 dirs 为空（调用方拿不到半份清单）')
  ok(parseStagingListing('G\trunX\tnot-a-number\nEND\n').ok === false, 'mtime 不是数字 → 解析失败（不猜）')
  ok(parseStagingListing('F\trunY\ta.md.tmp\nEND\n').ok === false, '文件行找不到所属目录 → 解析失败（不静默归错组）')
  ok(parseStagingListing('G\tr1\t1765000000\n').ok === false,
    '缺 END 也算不完整（输出被截断时不拿半份清单去删东西）')
  ok(parseStagingListing('G\tr1\t1765000000\nEND\nleftover\n').ok === false, 'END 之后还有输出 → 解析失败')

  // NB-2：未知 mtime 的三种写法都必须是「明确未知」而不是 1970 或解析失败
  for (const [label, val] of [['-', '-'], ['空串', ''], ['0', '0'], ['负值', '-5']]) {
    const unknown = parseStagingListing(`G\trunUnknown\t${val}\nF\trunUnknown\t.plan\nEND\n`)
    ok(unknown.ok === true && unknown.dirs[0].mtimeMs === null,
      `G mtime=${label} → 解析成功且 mtimeMs=null（未知）`, JSON.stringify(unknown).slice(0, 120))
    const p = planStagingCleanup({ incomingDir: INCOMING, now: NOW, dirs: unknown.ok ? unknown.dirs : [] })
    ok(p.candidates[0]?.decision === 'skip_active',
      `G mtime=${label} → skip_active（失败关闭）`, String(p.candidates[0]?.decision))
  }
  ok(parseStagingListing('G\trunX\tnot-a-number\nEND\n').ok === false, '非数字仍解析失败（不静默当未知）')
}

// ══════════════════════════════════════════════════════════════════
group('4. apply 脚本：先复核状态根与 deviceId，再只删 .tmp/.plan，禁止 rm -rf')
{
  const script = buildStagingCleanupScript({
    stateDir: STATE_DIR, expectedDeviceId: '8f3a2c1e', targets: ['runOld1', 'runOld2'],
  })
  ok(script.includes(`SD='${STATE_DIR}'`), '状态根是字面量')
  ok(/\[ ! -d "\$SD" \]/.test(script) && /REFUSE no_state/.test(script), '先确认状态根存在，否则 REFUSE')
  ok(/REFUSE no_instance/.test(script), '没有 instance.json 就 REFUSE')
  ok(/REFUSE device_mismatch/.test(script), 'deviceId 不符 → REFUSE device_mismatch')
  ok(script.includes('"8f3a2c1e"'), '期望的 deviceId 被写进脚本做同一条命令里的复核')
  ok(script.includes('for name in runOld1 runOld2'), '只处理 manifest 给的那几个 basename', '')
  ok(script.includes('rm -f "$d"/*.tmp') && script.includes('rm -f "$d"/.plan'), '只删 *.tmp 与 .plan')
  ok(script.includes('rmdir "$d"'), '删完再 rmdir（不是递归删目录）')
  ok(!script.includes('rm -rf') && !/rm -[a-zA-Z]*r/.test(script.replace(/rm -rf/g, '')),
    '脚本里没有 rm -rf / rm -r')
  ok(/KEEP other_files/.test(script), '有别的文件 → KEEP other_files')
  ok(/KEEP bad_name/.test(script), '运行时再验一遍 basename 白名单')
  ok(/\[ ! -d "\$INC" \]/.test(script), '父目录不存在就什么都不做')
  ok(!/\[\[/.test(script.replace(/\[\[:[a-z]+:\]\]/g, '')), 'POSIX sh')

  // NB-1：清理命令与上传同口径包 `sh -c '...'`；还原后逐字等于裸脚本
  const cmd = buildStagingCleanupCommand({
    stateDir: STATE_DIR, expectedDeviceId: '8f3a2c1e', targets: ['runOld1', 'runOld2'],
  })
  ok(cmd.startsWith("sh -c '") && cmd.endsWith("'"), '【NB-1】清理命令包在 `sh -c \'...\'` 里', cmd.slice(0, 16))
  ok(cmd.includes(`'\\''`), '【NB-1】内部单引号按 upload 的方式转义成 \'\\\'\'')
  ok(unwrapShellCommand(cmd) === script, '【NB-1】还原转义后逐字等于 buildStagingCleanupScript 原文')
  ok(throws(() => buildStagingCleanupCommand({ stateDir: '/a\0b', expectedDeviceId: '8f3a2c1e' })) !== null,
    'NUL 被拒')

  // NB-4：符号链接候选目录 → KEEP symlink（不跟随删目标）
  ok(/\[ -L "\$d" \]/.test(script) && /KEEP symlink/.test(script),
    '【NB-4】cleanup 对候选符号链接先判 -L → KEEP symlink')
  ok(script.indexOf('[ -L "$d" ]') < script.indexOf('[ ! -d "$d" ]'),
    '【NB-4】-L 判断在 -d 之前（-d 会跟随链接）')
  // NB-4：重扫口径与 JS 对齐 —— 名为 x.tmp 的子目录、点文件 .hidden.tmp 都算 other_files
  ok(script.includes('if [ -d "$f" ]; then other=1; continue; fi'),
    '【NB-4】重扫先排子目录（名为 x.tmp 的目录不算残骸）')
  ok(/\.plan\) : ;;/.test(script) && /\.\*\) other=1 ;;/.test(script) && /\*\.tmp\) : ;;/.test(script),
    '【NB-4】重扫只认 .plan 与非隐藏 *.tmp；点文件 .hidden.tmp 计入 other')

  // NB-6：expectedDeviceId 与 gate 同域（小写 hex 8–64；输入可 uppercase，嵌入前 lowercase）
  for (const [label, bad] of [['4 位', 'abcd'], ['7 位', '8f3a2c1'], ['大写之外的非 hex', 'zzzzzzzz'],
    ['连字符', '8f3a2c1e-0000'], ['下划线', '8f3a_2c1e'], ['65 位', 'a'.repeat(65)]]) {
    ok(throws(() => buildStagingCleanupScript({ stateDir: STATE_DIR, expectedDeviceId: bad, targets: ['runOld1'] })) !== null,
      `【NB-6】expectedDeviceId=${label} 被拒`)
  }
  const upper = buildStagingCleanupScript({ stateDir: STATE_DIR, expectedDeviceId: '8F3A2C1E', targets: ['runOld1'] })
  ok(upper.includes('WANT="8f3a2c1e"'), '【NB-6】expectedDeviceId 大写输入 lowercase 归一后嵌入')
  ok(/instanceVersion/.test(script) && /REFUSE bad_version/.test(script),
    '【NB-6】cleanup 脚本核对 instanceVersion，不匹配 → REFUSE bad_version')
  ok(/\[0-9a-fA-F\]\*/.test(script) && /tr 'A-F' 'a-f'/.test(script),
    '【NB-6】cleanup 只提取 hex deviceId 并 lowercase 归一')

  ok(throws(() => buildStagingCleanupScript({ stateDir: STATE_DIR, expectedDeviceId: '', targets: ['a'] })) !== null,
    '没给 expectedDeviceId 直接拒（拿旧 manifest 盲删不成立）')
  ok(throws(() => buildStagingCleanupScript({ stateDir: STATE_DIR, expectedDeviceId: '8f3a2c1e', targets: ['../escape'] })) !== null,
    '非法 basename 在构造期就被拒（不进脚本文本）')
  ok(throws(() => buildStagingCleanupScript({ stateDir: STATE_DIR, expectedDeviceId: '8f3a2c1e', targets: ['a.b'] })) !== null,
    '带点号的 basename 被拒')
  ok(buildStagingCleanupScript({ stateDir: STATE_DIR, expectedDeviceId: '8f3a2c1e', targets: [] }).includes('DONE_GC'),
    '没有目标时脚本仍然正常收尾（不空转、不报错）')

  const out = parseStagingCleanupOutput([
    'CLEANED runOld1',
    'KEEP other_files runDirty',
    'KEEP missing runGone',
    'REFUSE device_mismatch',
    'DONE_GC 20261214-163000',
  ].join('\n'))
  ok(out.cleaned.join(',') === 'runOld1', 'CLEANED 收进 cleaned', out.cleaned.join(','))
  ok(out.kept.length === 2 && out.kept[0].reason === 'other_files', 'KEEP 带理由', JSON.stringify(out.kept))
  ok(out.refused?.reason === 'device_mismatch', 'REFUSE 带码', String(out.refused?.reason))
  ok(out.done === true, 'DONE_GC → done')
  ok(out.unparsed === 0, '没有认不出的行')
  ok(parseStagingCleanupOutput('noise\nDONE_GC 1\n').unparsed === 1, '认不出的行被计数')
  const symlinkOut = parseStagingCleanupOutput('KEEP symlink runLink\nDONE_GC 1\n')
  ok(symlinkOut.kept[0]?.reason === 'symlink' && symlinkOut.kept[0]?.name === 'runLink' && symlinkOut.cleaned.length === 0,
    'KEEP symlink 被解析成 kept（不是 cleaned）', JSON.stringify(symlinkOut.kept))
}

// ══════════════════════════════════════════════════════════════════
group('5. runStagingCleanup：dry-run 零写入 / apply 复核 deviceId / 只清可清项')
{
  /** 一个假远端：只实现「列清单」与「执行清理」两条命令。 */
  function makeRemote({ dirs, deviceId = '8f3a2c1e', listing = null } = {}) {
    const remote = {
      calls: [],
      removed: [],
      deviceId,
      listing,
      run: async ({ command }) => {
        remote.calls.push(command)
        const raw = unwrapShellCommand(command)
        if (raw.includes('DONE_GC')) {
          // apply 段：脚本里会再复核一遍 deviceId（`WANT="..."`）
          const m = /WANT="?([0-9a-f]+)"?/.exec(raw)
          if (!m || m[1] !== remote.deviceId) {
            return { stdout: 'REFUSE device_mismatch\n', stderr: '' }
          }
          const names = [...(raw.match(/for name in ([^;]+)/)?.[1] ?? '').trim().split(/\s+/).filter(Boolean)]
          const lines = []
          for (const n of names) {
            const hit = dirs.find((d) => d.name === n)
            if (!hit) { lines.push(`KEEP missing ${n}`); continue }
            // 与真 shell 重扫同口径：先排符号链接与目录，再只认 .plan 与非隐藏 *.tmp
            if (hit.symlink === true) { lines.push(`KEEP symlink ${n}`); continue }
            const others = hit.files.filter((f) => f.isDir
              || !(f.name === '.plan' || (!f.name.startsWith('.') && f.name.endsWith('.tmp'))))
            if (others.length > 0) { lines.push(`KEEP other_files ${n}`); continue }
            remote.removed.push(n)
            lines.push(`CLEANED ${n}`)
          }
          lines.push('DONE_GC 20261214-163000')
          return { stdout: `${lines.join('\n')}\n`, stderr: '' }
        }
        // 清单段
        return { stdout: listing ?? buildListing(dirs, remote.deviceId), stderr: '' }
      },
    }
    return remote
  }

  function buildListing(dirs, deviceId) {
    const lines = [`DEV ${deviceId}`]
    for (const d of dirs) {
      // list 脚本会跳过候选符号链接；mtimeMs 为空时 G 行输出 `-`
      if (d.symlink === true) continue
      const sec = d.mtimeMs === null || d.mtimeMs === undefined ? '-' : Math.floor(d.mtimeMs / 1000)
      lines.push(`G\t${d.name}\t${sec}`)
      for (const f of d.files) lines.push(`${f.isDir ? 'D' : 'F'}\t${d.name}\t${f.name}`)
    }
    lines.push('END')
    return `${lines.join('\n')}\n`
  }

  // ① dry-run：只出清单，绝不下发删除命令
  const dirs = [dirEntry('runOld1'), dirEntry('runRecent', { ageDays: 6 }), dirEntry('runDirty', { files: ['stray.md'] })]
  const remote = makeRemote({ dirs })
  const dry = await runStagingCleanup({
    host: HOST, remotePath: REMOTE_PATH, now: NOW,
    deps: { remoteRun: remote.run },
  })
  ok(dry.ok === true, 'dry-run 成功')
  ok(dry.applied === false, '默认 applied=false（dry-run）')
  ok(remote.calls.length === 1, '只发了一条 ssh（列清单）', String(remote.calls.length))
  ok(remote.calls[0].startsWith("sh -c '") && remote.calls[0].endsWith("'"),
    '【NB-1】下发到 ssh 的清单命令是 `sh -c \'...\'`', remote.calls[0].slice(0, 16))
  ok(!remote.calls[0].includes('for name in'), '没有下发删除命令')
  ok(remote.removed.length === 0, '一个字都没删')
  ok(dry.manifest.removable.join(',') === 'runOld1', 'manifest 只把 runOld1 列为可清', dry.manifest.removable.join(','))
  ok(dry.deviceId === '8f3a2c1e', 'manifest 带上 deviceId（apply 要用它）', String(dry.deviceId))
  ok(String(dry.report).includes('dry-run') || String(dry.report).includes('未删除'), '报告明确写着预演')
  ok(String(dry.report).includes('DEV') && String(dry.report).includes('8f3a2c1e'),
    '【NB-7】dry-run 纯文本报告也带 DEV 行（deviceId 与 JSON 一致）')

  // ② apply 但没带 expectedDeviceId → 拒绝
  const noExpect = await runStagingCleanup({
    host: HOST, remotePath: REMOTE_PATH, now: NOW, apply: true,
    deps: { remoteRun: remote.run },
  })
  ok(noExpect.ok === false, 'apply 没给 expectedDeviceId → 拒绝')
  ok(noExpect.code === 'invalid', 'code=invalid', String(noExpect.code))
  ok(!remote.calls.some((c) => c.includes('for name in')), '被拒绝时一条删除命令都没发')

  // ③ apply 带了正确的 deviceId → 只清可清项
  const remote2 = makeRemote({ dirs })
  const applied = await runStagingCleanup({
    host: HOST, remotePath: REMOTE_PATH, now: NOW, apply: true, expectedDeviceId: '8f3a2c1e',
    deps: { remoteRun: remote2.run },
  })
  ok(applied.ok === true && applied.applied === true, 'apply 成功')
  ok(remote2.calls.length === 2 && remote2.calls.every((c) => c.startsWith("sh -c '")),
    '【NB-1】清单与清理两条远端命令都是 `sh -c \'...\'`', JSON.stringify(remote2.calls.map((c) => c.slice(0, 8))))
  ok(remote2.removed.join(',') === 'runOld1', '只删了 runOld1（近期 / 有别的文件都没碰）', remote2.removed.join(','))
  ok(applied.cleaned.join(',') === 'runOld1', 'cleaned 与远端回报一致', applied.cleaned.join(','))
  ok(applied.kept.some((k) => k.reason === 'other_files' && k.name === 'runDirty') === false,
    'runDirty 根本没进 apply 目标（它的跳过是在 manifest 阶段决定的）')
  ok(applied.manifest.kept.length === 2, 'manifest 里仍然记录了被跳过的两个')

  // ③b deviceId 大写输入：归一后与 manifest 一致，可以 apply
  const remoteUpper = makeRemote({ dirs })
  const upperApply = await runStagingCleanup({
    host: HOST, remotePath: REMOTE_PATH, now: NOW, apply: true, expectedDeviceId: '8F3A2C1E',
    deps: { remoteRun: remoteUpper.run },
  })
  ok(upperApply.ok === true && remoteUpper.removed.join(',') === 'runOld1',
    '【NB-6】expectedDeviceId 大写输入 lowercase 归一后可 apply', JSON.stringify({ ok: upperApply.ok, removed: remoteUpper.removed }))

  // ③c NB-4 / NB-2：symlink 候选 / 未知 mtime / 点文件 .tmp / x.tmp 子目录 一律不动
  const trickyDirs = [
    dirEntry('runLink', { symlink: true }),
    { name: 'runNoMtime', mtimeMs: null, files: [{ name: '.plan', isDir: false }] },
    dirEntry('runHiddenTmp', { files: ['.hidden.tmp'] }),
    dirEntry('runTmpDir', { dirs: ['x.tmp'] }),
    dirEntry('runNormalTmp', { files: ['a.md.tmp', '.plan'] }),
  ]
  const remoteTricky = makeRemote({ dirs: trickyDirs })
  const trickyDry = await runStagingCleanup({
    host: HOST, remotePath: REMOTE_PATH, now: NOW, deps: { remoteRun: remoteTricky.run },
  })
  const trickyByName = new Map(trickyDry.manifest.candidates.map((c) => [c.basename, c]))
  ok(!trickyByName.has('runLink'), '【NB-4】symlink 候选不进入清单（list 脚本已跳过）',
    JSON.stringify([...trickyByName.keys()]))
  ok(trickyByName.get('runNoMtime')?.decision === 'skip_active' && trickyByName.get('runNoMtime')?.mtimeMs === null,
    '【NB-2】mtime 未知的候选 → skip_active、mtimeMs=null', JSON.stringify(trickyByName.get('runNoMtime')))
  ok(trickyByName.get('runHiddenTmp')?.decision === 'skip_other_files',
    '【NB-4】点文件 .hidden.tmp 不算残骸 → skip_other_files', String(trickyByName.get('runHiddenTmp')?.decision))
  ok(trickyByName.get('runTmpDir')?.decision === 'skip_other_files',
    '【NB-4】名为 x.tmp 的子目录 → skip_other_files', String(trickyByName.get('runTmpDir')?.decision))
  ok(trickyDry.manifest.removable.join(',') === 'runNormalTmp',
    '只有普通 *.tmp + .plan 的目录可清', trickyDry.manifest.removable.join(','))
  ok(String(trickyDry.report).includes('skip_active') && String(trickyDry.report).includes('skip_other_files'),
    '报告文案与判据一致，写出跳过原因')
  // apply 也一样：只清 runNormalTmp
  const remoteTricky2 = makeRemote({ dirs: trickyDirs })
  const trickyApplied = await runStagingCleanup({
    host: HOST, remotePath: REMOTE_PATH, now: NOW, apply: true, expectedDeviceId: '8f3a2c1e',
    deps: { remoteRun: remoteTricky2.run },
  })
  ok(trickyApplied.ok === true && remoteTricky2.removed.join(',') === 'runNormalTmp',
    '【NB-4/NB-2】apply 也只清普通残骸', JSON.stringify({ ok: trickyApplied.ok, removed: remoteTricky2.removed }))
  // cleanup 脚本自己遇到 symlink 目标（list 到 apply 之间被换）→ KEEP symlink
  const linkOnly = makeRemote({ dirs: [{ name: 'runLink', symlink: true, mtimeMs: NOW - 30 * DAY, files: [] }] })
  const linkRaw = buildStagingCleanupScript({ stateDir: STATE_DIR, expectedDeviceId: '8f3a2c1e', targets: ['runLink'] })
  const linkOut = parseStagingCleanupOutput(await linkOnly.run({ command: linkRaw }).then((r) => r.stdout))
  ok(linkOut.kept[0]?.reason === 'symlink' && linkOnly.removed.length === 0,
    '【NB-4】真脚本形状下 symlink 目标 → KEEP symlink（不跟随删）', JSON.stringify(linkOut))

  // ④ apply 带了**过期** deviceId（换库了）→ 远端 REFUSE，什么都没删
  const remote3 = makeRemote({ dirs, deviceId: 'f00dbabe' })
  const moved = await runStagingCleanup({
    host: HOST, remotePath: REMOTE_PATH, now: NOW, apply: true, expectedDeviceId: '8f3a2c1e',
    deps: { remoteRun: remote3.run },
  })
  ok(moved.ok === false, 'deviceId 变了 → 拒绝')
  ok(moved.refused?.reason === 'device_mismatch', '理由是 device_mismatch', String(moved.refused?.reason))
  ok(remote3.removed.length === 0, '一个目录都没删')

  // ⑤ 清单解析失败 → 不发删除命令
  const remote4 = makeRemote({ dirs, listing: 'garbage without END\n' })
  const broken = await runStagingCleanup({
    host: HOST, remotePath: REMOTE_PATH, now: NOW, apply: true, expectedDeviceId: '8f3a2c1e',
    deps: { remoteRun: remote4.run },
  })
  ok(broken.ok === false, '清单读不懂 → 失败')
  ok(remote4.calls.length === 1, '只发了一条（没继续删）', String(remote4.calls.length))

  // ⑥ 状态根/路径的配置错误在发 ssh 之前就抛
  const badPath = await runStagingCleanup({
    host: HOST, remotePath: 'relative/memory', now: NOW, deps: { remoteRun: remote.run },
  }).catch((err) => ({ threw: true, message: String(err?.message ?? err) }))
  ok(badPath.threw === true, '相对远端路径在构造期抛错（与 push 同口径）', String(badPath.message ?? ''))

  // ⑦ 空 host
  const noHost = await runStagingCleanup({ host: '', remotePath: REMOTE_PATH, now: NOW, deps: { remoteRun: remote.run } })
  ok(noHost.ok === false && noHost.code === 'no_host', '空 host → no_host', String(noHost.code))
}

// ══════════════════════════════════════════════════════════════════
group('6. 纪律回扫：这一层不碰记忆目录、不递归删、不后台')
{
  const plan = planStagingCleanup({ incomingDir: INCOMING, now: NOW, dirs: [dirEntry('runOld1')] })
  ok(plan.candidates.every((c) => c.path.startsWith(`${INCOMING}/`)), '所有候选都在 incoming 下（不进记忆目录）')

  const script = buildStagingCleanupScript({
    stateDir: STATE_DIR, expectedDeviceId: '8f3a2c1e', targets: ['runOld1'],
  })
  ok(!/\bmv\b/.test(script), '维护脚本里没有 mv（它不搬文件，只清残骸）')
  ok(!/MEM=|\$MEM/.test(script), '维护脚本不引用记忆目录')
  ok(!/cron|at -|systemd|background|&$/.test(script), '没有后台/定时成分')
  ok(!/incoming\/\*/.test(script) && !/"\$INC"\/\*/.test(script),
    '不扫「incoming 下所有东西」——只按 manifest 给的 basename 逐个进')

  // 反向对照：把「含别的文件也照删」的想象实现喂进判据，必须被判成不可清
  const tricky = planStagingCleanup({
    incomingDir: INCOMING, now: NOW,
    dirs: [{ name: 'runTricky', mtimeMs: NOW - 30 * DAY, files: [{ name: 'a.md.tmp', isDir: false }, { name: 'a.md', isDir: false }] }],
  })
  ok(tricky.candidates[0].decision !== 'clean',
    '【反向对照】目录里混着正式文件时，一律不清（只删 *.tmp 与 .plan）', tricky.candidates[0].decision)
  const nested = planStagingCleanup({
    incomingDir: INCOMING, now: NOW,
    dirs: [{ name: 'runNested', mtimeMs: NOW - 30 * DAY, files: [{ name: 'deep.tmp', isDir: true }] }],
  })
  ok(nested.candidates[0].decision !== 'clean',
    '【反向对照】同名但其实是**子目录**的 `deep.tmp` 也不清（rm -f 删不掉目录，rmdir 会失败）',
    nested.candidates[0].decision)
}

// ══════════════════════════════════════════════════════════════════
group('7. 工具层 retentionDays：null/undefined 走默认，0/false/负数拒绝；下界防御')
{
  const { createSyncStagingCleanupTool } = await import('../lib/tools/sync-tool.js')
  const dirs = [dirEntry('run3d', { ageDays: 3 }), dirEntry('run8d', { ageDays: 8 })]
  // 工具层没有注入 now 的口子，runStagingCleanup 走真实时钟；这组的 mtime 必须相对当前时刻，
  // 否则墙钟过了固定 NOW+4 天，写死的「3 天前」就会被算成超期（时敏夹具）。
  const liveAt = Date.now()
  const liveDirs = [dirEntry('run3d', { ageDays: 3, nowMs: liveAt }), dirEntry('run8d', { ageDays: 8, nowMs: liveAt })]
  /** 本组只跑 dry-run：给出清单即可，不需要清理段模型。 */
  const makeRemote = (list = dirs) => {
    const calls = []
    return {
      calls,
      removed: [],
      run: async ({ command }) => {
        calls.push(command)
        const lines = ['DEV 8f3a2c1e']
        for (const d of list) {
          lines.push(`G\t${d.name}\t${Math.floor(d.mtimeMs / 1000)}`)
          for (const f of d.files) lines.push(`${f.isDir ? 'D' : 'F'}\t${d.name}\t${f.name}`)
        }
        lines.push('END')
        return { stdout: `${lines.join('\n')}\n`, stderr: '' }
      },
    }
  }
  const makeTool = (remote) => createSyncStagingCleanupTool({
    readSettings: async () => ({ sync: { host: HOST, remotePath: REMOTE_PATH } }),
    overrides: { deps: { remoteRun: remote.run } },
  })

  // 显式 null / undefined：不传 retentionMs → 默认 7 天（3 天的 skip_recent，8 天的可清）
  for (const [label, args] of [['undefined（不传）', {}], ['null', { retentionDays: null }], ['undefined 显式', { retentionDays: undefined }]]) {
    const remote = makeRemote(liveDirs)
    const tool = makeTool(remote)
    const out = await tool.execute(args)
    ok(out.ok === true && out.manifest.retentionMs === STAGING_RETENTION_MS && out.manifest.retentionDays === STAGING_RETENTION_DAYS,
      `retentionDays=${label} → 默认 7 天`, String(out.manifest?.retentionMs))
    ok(out.manifest.removable.join(',') === 'run8d', `retentionDays=${label} 时 3 天前的目录不删`, out.manifest?.removable?.join(','))
  }

  // retentionDays=1：下界，3 天前的可清
  {
    const remote = makeRemote(liveDirs)
    const out = await makeTool(remote).execute({ retentionDays: 1 })
    ok(out.ok === true && out.manifest.retentionMs === DAY && out.manifest.removable.join(',') === 'run3d,run8d',
      'retentionDays=1 生效（下界，3 天 / 8 天都超期）', JSON.stringify({ ms: out.manifest?.retentionMs, r: out.manifest?.removable }))
  }

  // 非法值：0 / false / true / 负数 / 字符串垃圾 / NaN / Infinity → invalid，并且一条 ssh 都不发
  for (const [label, bad] of [['0', 0], ['false', false], ['true', true], ['负数', -1], ['0.5（< 下界）', 0.5],
    ['空串', ''], ['非数字字符串', 'abc'], ['NaN', NaN], ['Infinity', Infinity], ['对象', {}]]) {
    const remote = makeRemote(dirs)
    const out = await makeTool(remote).execute({ retentionDays: bad })
    ok(out.ok === false && out.code === 'invalid' && /retentionDays/.test(out.error ?? ''),
      `retentionDays=${label} → invalid（既有失败风格）`, JSON.stringify({ ok: out.ok, code: out.code, err: out.error }))
    ok(remote.calls.length === 0, `retentionDays=${label} 被拒时一条 ssh 都没发`, String(remote.calls.length))
  }

  // staging-gc 自身的下界防御：绕过工具直接传 retentionMs=0 / 负数 → 退回默认 7 天，不删 3 天前的
  {
    const remote = makeRemote(dirs)
    const out = await runStagingCleanup({
      host: HOST, remotePath: REMOTE_PATH, now: NOW, retentionMs: 0,
      deps: { remoteRun: remote.run },
    })
    ok(out.ok === true && out.manifest.retentionMs === STAGING_RETENTION_MS && out.manifest.removable.join(',') === 'run8d',
      '【下界防御】runStagingCleanup(retentionMs=0) → 退回默认 7 天，3 天前的不删',
      JSON.stringify({ ms: out.manifest?.retentionMs, r: out.manifest?.removable }))
    const remoteNeg = makeRemote(dirs)
    const outNeg = await runStagingCleanup({
      host: HOST, remotePath: REMOTE_PATH, now: NOW, retentionMs: -DAY,
      deps: { remoteRun: remoteNeg.run },
    })
    ok(outNeg.ok === true && outNeg.manifest.retentionMs === STAGING_RETENTION_MS && outNeg.manifest.removable.join(',') === 'run8d',
      '【下界防御】runStagingCleanup(retentionMs=-1 天) → 同样退回默认 7 天')
  }
}

console.log(`\n结果：${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
