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
  buildStagingCleanupScript,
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

/** 造一条清单项（模拟 IO 层从远端读到的东西）。 */
function dirEntry(name, { ageDays = 8, files = [`${name}-part.md.tmp`, '.plan'], dirs = [] } = {}) {
  return {
    name,
    mtimeMs: NOW - ageDays * DAY,
    files: [...files.map((f) => ({ name: f, isDir: false })), ...dirs.map((d) => ({ name: d, isDir: true }))],
  }
}

// ══════════════════════════════════════════════════════════════════
group('0. 常量与 impl 形状')
{
  ok(STAGING_RETENTION_DAYS === 7, '默认保留期 7 天', String(STAGING_RETENTION_DAYS))
  ok(STAGING_RETENTION_MS === 7 * DAY, '保留期毫秒数与天数一致', String(STAGING_RETENTION_MS))
  ok(STAGING_ACTIVE_MS > 0 && STAGING_ACTIVE_MS < STAGING_RETENTION_MS,
    '活动窗口比保留期短（近期目录 ≠ 活动 run，两个跳过理由分开）', String(STAGING_ACTIVE_MS))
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
}

// ══════════════════════════════════════════════════════════════════
group('3. 远端清单命令与解析（纯字符串，不执行）')
{
  const cmd = buildStagingListCommand(STATE_DIR)
  ok(cmd.includes(`SD='${STATE_DIR}'`), '命令把状态根钉成字面量', cmd.slice(0, 40))
  ok(cmd.includes('INC="$SD/incoming"'), '清单只看 incoming')
  ok(cmd.includes('stat -c %Y') && cmd.includes('stat -f %m'), 'mtime 取 GNU 与 BSD 两种 stat')
  ok(!cmd.includes('rm '), '清单命令里没有任何删除动作')
  // `[[:space:]]` 是 POSIX 字符类，不是 bash 的 `[[`；剥掉它再查。
  ok(!/\[\[/.test(cmd.replace(/\[\[:[a-z]+:\]\]/g, '')), 'POSIX sh，不用 [[')
  ok(throws(() => buildStagingListCommand('relative/dir')) !== null, '相对路径的状态根被拒')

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
  ok(parseStagingListing('').ok === false, '空输出 → 失败（不是「没有残骸」）')
  ok((parseStagingListing('').dirs ?? []).length === 0, '失败时 dirs 为空（调用方拿不到半份清单）')
  ok(parseStagingListing('G\trunX\tnot-a-number\nEND\n').ok === false, 'mtime 不是数字 → 解析失败（不猜）')
  ok(parseStagingListing('F\trunY\ta.md.tmp\nEND\n').ok === false, '文件行找不到所属目录 → 解析失败（不静默归错组）')
  ok(parseStagingListing('G\tr1\t1765000000\n').ok === false,
    '缺 END 也算不完整（输出被截断时不拿半份清单去删东西）')
  ok(parseStagingListing('G\tr1\t1765000000\nEND\nleftover\n').ok === false, 'END 之后还有输出 → 解析失败')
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
        if (command.includes('for name in')) {
          // apply 段：脚本里会再复核一遍 deviceId（`WANT="..."`）
          const m = /WANT="?([A-Za-z0-9_-]+)"?/.exec(command)
          if (!m || m[1] !== remote.deviceId) {
            return { stdout: 'REFUSE device_mismatch\n', stderr: '' }
          }
          const names = [...(command.match(/for name in ([^;]+)/)?.[1] ?? '').trim().split(/\s+/).filter(Boolean)]
          const lines = []
          for (const n of names) {
            const hit = dirs.find((d) => d.name === n)
            if (!hit) { lines.push(`KEEP missing ${n}`); continue }
            const others = hit.files.filter((f) => !(f.name.endsWith('.tmp') || f.name === '.plan'))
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
      lines.push(`G\t${d.name}\t${Math.floor(d.mtimeMs / 1000)}`)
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
  ok(!remote.calls[0].includes('for name in'), '没有下发删除命令')
  ok(remote.removed.length === 0, '一个字都没删')
  ok(dry.manifest.removable.join(',') === 'runOld1', 'manifest 只把 runOld1 列为可清', dry.manifest.removable.join(','))
  ok(dry.deviceId === '8f3a2c1e', 'manifest 带上 deviceId（apply 要用它）', String(dry.deviceId))
  ok(String(dry.report).includes('dry-run') || String(dry.report).includes('未删除'), '报告明确写着预演')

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
  ok(remote2.removed.join(',') === 'runOld1', '只删了 runOld1（近期 / 有别的文件都没碰）', remote2.removed.join(','))
  ok(applied.cleaned.join(',') === 'runOld1', 'cleaned 与远端回报一致', applied.cleaned.join(','))
  ok(applied.kept.some((k) => k.reason === 'other_files' && k.name === 'runDirty') === false,
    'runDirty 根本没进 apply 目标（它的跳过是在 manifest 阶段决定的）')
  ok(applied.manifest.kept.length === 2, 'manifest 里仍然记录了被跳过的两个')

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

console.log(`\n结果：${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
