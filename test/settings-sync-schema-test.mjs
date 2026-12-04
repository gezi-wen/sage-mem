#!/usr/bin/env node
/**
 * settings.sync 的传输契约 + intakeReject 的 reason 上限（2026-12-04 建）
 *
 * 这两条是**同一个病**的两处：宿主侧早就按 A 设计，传输层却按 B 收 ——
 * 而 strict（zod 与手写 codec 都是）对「没声明的字段」是**剥掉**，不是报错，
 * 于是缺陷的表现不是「报错」，而是「什么都没发生」。
 *
 *   1. `setSettings({ sync })`：`lib/settings.js` 的 `applySettingsPatch` 从 2.27.0 起
 *      就处理 `p.sync`，但 `settingsPatchSchema` 没声明 `sync` → 字段在**到宿主之前**
 *      就被剥掉 → 校验全过 → 最后判成 `empty patch`（{ok:false}）。
 *      同一份文件里 `readSettingsSnapshot` 也无条件返回 `sync` / `syncDiagnostics`，
 *      而 `settingsSchema` 也没声明它们 → 读回来同样少两项。
 *      **结论：跨设备同步的设置在面板上既存不进、也读不出。**
 *   2. `intakeReject(id, reason)`：`reason` 声明 `SubReason` 却挂 `subIdSchema`（max 80），
 *      而 `lib/intake/policy.js:159` 是按 1000 设计的 → 理由写详细一点就在传输层被拒，
 *      报错还来自网关、与业务毫无关系。`subReasonSchema`（max 1000）早就存在但没人用。
 *
 * 写法纪律（与 `schema-surface-test.mjs` 一致）：**不手写夹具当真相**。凡是能从真实代码
 * 拿到的东西就现拿 —— 真实 `readSettingsSnapshot()` 的返回、真实 `applySettingsPatch()` 的落盘、
 * 真实 `resolveSync()` 的字段集合。手写夹具只能证明「我以为的形状」，证不了「实现的形状」。
 *
 * 用法: node test/settings-sync-schema-test.mjs
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

// ── 沙箱：**必须在 import 业务模块之前**设好 ────────────────────────────────
// `lib/memory/config.js` 在模块加载时就把 `SAGE_MEM_DIR` / `SAGE_MEM_STATE_DIR` 固化进常量，
// 而本套件要真的调 `applySettingsPatch`（它写 `<状态根>/settings.json`）。所以先给一套临时
// 目录，再动态 import —— 单独跑本文件时也不会碰到真实状态根（`run.mjs` 的那套沙箱只会覆盖
// 子进程环境，管不到本文件自己的写盘）。
const SANDBOX = mkdtempSync(join(tmpdir(), 'sage-mem-sync-schema-'))
process.env.SAGE_MEM_DIR = join(SANDBOX, 'memory')
process.env.SAGE_MEM_STATE_DIR = join(SANDBOX, '.sage-mem')
process.env.DSH_HOME = join(SANDBOX, 'dsh-home')
mkdirSync(process.env.SAGE_MEM_DIR, { recursive: true })
mkdirSync(process.env.SAGE_MEM_STATE_DIR, { recursive: true })

const LIB = new URL('../lib/', import.meta.url)
const { TYPERT } = await import(new URL('typert.host.js', LIB).href)
const { settingsSyncSchema } = await import(new URL('typert/schemas.js', LIB).href)
const { applySettingsPatch, readSettingsSnapshot, SETTINGS_FILE } = await import(new URL('settings.js', LIB).href)
const { resolveSync, parseSyncPatch } = await import(new URL('sync/policy.js', LIB).href)

const ctx = { logger: { warn: () => {} } }
let pass = 0
let fail = 0
const ok = (cond, name, extra = '') => {
  if (cond) { pass++; console.log('  PASS ' + name) }
  else { fail++; console.log('  FAIL ' + name + (extra ? '\n       ' + extra : '')) }
}
const group = (t) => console.log('== ' + t + ' ==')

const invocation = (id) => {
  const found = TYPERT.invocations.find((i) => i.id === id)
  if (!found) throw new Error(`manifest 里没有 ${id}`)
  return found
}
/** 剥掉 zod 的 `.readonly()` / `.optional()` 外壳，拿到真正的字段集。 */
const shapeOf = (schema) => {
  let s = schema
  for (let i = 0; i < 8; i++) {
    if (s?.shape) return s.shape
    if (s?.innerType) { s = s.innerType; continue }
    if (typeof s?.unwrap === 'function') { s = s.unwrap(); continue }
    break
  }
  return s?.shape ?? {}
}
const keysOf = (schema) => Object.keys(shapeOf(schema))
const reads = (file) => JSON.parse(readFileSync(file, 'utf8'))

// ═══ 1. setSettings 的 patch 面（Bug 1 的写侧）══════════════════════════════
group('1. setSettings({ sync })：补丁过传输层后 sync 必须还在')
{
  const codec = invocation('sage-mem#memory/setSettings').parameters.find((p) => p.name === 'patch').codec
  ok(codec.typeSymbol === 'sage-mem/types#MemorySettingsPatch' && codec.mode === 'strict',
    'patch 参数的 typeSymbol / mode 没变（sage-mem/types#MemorySettingsPatch · strict)',
    `${codec.typeSymbol} · ${codec.mode}`)
  ok(keysOf(codec.schema).includes('sync'),
    'settingsPatchSchema 声明了 sync —— 不声明就会被 zod 剥掉，这是本 bug 的唯一根因',
    keysOf(codec.schema).join(','))

  const patch = { sync: { host: 'greycloud', remotePath: '~/shengdian/memory' } }
  const parsed = codec.schema.safeParse(patch)
  ok(parsed.success, '含 sync 的补丁过 settingsPatchSchema', parsed.success ? '' : JSON.stringify(parsed.error?.issues?.slice(0, 2)))
  ok(parsed.success && parsed.data.sync?.host === 'greycloud' && parsed.data.sync?.remotePath === '~/shengdian/memory',
    'sync 的两个字段都活下来了（不是被 strip 成 {}）',
    parsed.success ? JSON.stringify(parsed.data) : '')

  const partial = codec.schema.safeParse({ sync: { host: 'only-host' } })
  ok(partial.success && partial.data?.sync?.host === 'only-host' && !('remotePath' in (partial.data?.sync ?? {})),
    '只给 host 的补丁也认，且不编造没给的字段（补丁式语义：没给的不覆盖旧值）',
    parsed.success ? JSON.stringify(partial.data) : '')

  // 传输层的下一棒：业务判据（这是 `applySettingsPatch` 内部真的会调的那个函数）
  const judged = parseSyncPatch(parsed.data?.sync)
  ok(judged.ok === true && judged.patch?.host === 'greycloud' && judged.patch?.remotePath === '~/shengdian/memory',
    '活下来的 sync 能直接喂给 lib/sync/policy.js 的 parseSyncPatch（两侧字段同名同义）',
    JSON.stringify(judged))

  // 真写盘：这条断言就是 bug 的原始症状（改前这里回 {ok:false, error:'sage-mem: empty patch'}）
  const applied = await applySettingsPatch(ctx, parsed.data)
  ok(applied.ok === true,
    '含 sync 的补丁经 applySettingsPatch 落盘成功（不再被判成 empty patch）',
    JSON.stringify(applied.error || applied))
  ok(applied.ok && applied.settings?.sync?.host === 'greycloud',
    '回执里带回来的快照就是新值（面板不必再读一次才知道成没成）',
    JSON.stringify(applied.settings?.sync))

  const disk = reads(SETTINGS_FILE)
  ok(disk.sync?.host === 'greycloud' && disk.sync?.remotePath === '~/shengdian/memory',
    '磁盘上的 settings.json 真有 sync 段（写盘那一步没被跳过）',
    JSON.stringify(disk.sync))

  // 整份重写时的老坑：保存别的段把 sync 段抹掉（settings.js:455 的注释点名这件事）
  const other = await applySettingsPatch(ctx, { limits: { maxResults: 12 } })
  ok(other.ok === true && reads(SETTINGS_FILE).sync?.host === 'greycloud',
    '保存别的段（limits）时不会把 sync 段写丢',
    JSON.stringify(reads(SETTINGS_FILE).sync))

  const unknown = codec.schema.safeParse({ sync: { host: 'h', nope: 1 } })
  ok(unknown.success && !('nope' in (unknown.data?.sync ?? {})),
    'sync 里的未知键照样被剥掉（zod strip 语义，与 external 一致）')
}

// ═══ 2. getSettings 的 result 面（Bug 1 的读侧）═════════════════════════════
group('2. getSettings()：sync / syncDiagnostics 必须读得回来')
{
  const schema = invocation('sage-mem#memory/getSettings').result.schema
  const keys = keysOf(schema)
  ok(keys.includes('sync'), 'settingsSchema 声明了 sync', keys.join(','))
  ok(keys.includes('syncDiagnostics'), 'settingsSchema 声明了 syncDiagnostics')

  // 真实返回值，不是手写夹具
  const snapshot = await readSettingsSnapshot(ctx)
  ok('sync' in snapshot && 'syncDiagnostics' in snapshot,
    '宿主侧 readSettingsSnapshot() 确实无条件返回这两项（所以缺的是传输声明，不是产出）')
  const out = schema.safeParse(snapshot)
  ok(out.success, '真实快照过 getSettings 的 result schema', out.success ? '' : JSON.stringify(out.error?.issues?.slice(0, 2)))
  ok(out.success && out.data.sync?.host === 'greycloud',
    '同步设置读得回来（改前这里是 undefined：面板上永远是空的）',
    JSON.stringify(out.success && out.data.sync))
  ok(out.success && Array.isArray(out.data.syncDiagnostics),
    'syncDiagnostics 也活着（没有诊断时是空数组，不是 undefined）',
    JSON.stringify(out.success && out.data.syncDiagnostics))

  // 形状与判据逐字段对齐：判据在 sync/policy.js，这里只许声明它真的返回的东西
  const resolved = resolveSync(undefined).sync
  ok(JSON.stringify(keysOf(settingsSyncSchema).sort()) === JSON.stringify(Object.keys(resolved).sort()),
    'settingsSyncSchema 的字段集合 === resolveSync() 返回的字段集合',
    `${keysOf(settingsSyncSchema).join(',')} vs ${Object.keys(resolved).join(',')}`)
  // 坏值被清成空串（不是 null / undefined）—— 这是 resolveSync 的既定语义，schema 不许比它严
  const cleaned = resolveSync({ host: 'bad host with spaces', remotePath: 'x\n y' })
  ok(cleaned.sync.host === '' && cleaned.sync.remotePath === '' && cleaned.diagnostics.length === 2,
    'resolveSync 对坏值给空串 + 诊断（不是 null）')
  ok(settingsSyncSchema.safeParse(cleaned.sync).success,
    '诊断后的值（空串 + 空串）仍然过 schema —— 别把「被清空的坏值」判成坏结果')
  ok(settingsSyncSchema.safeParse({ host: 1, remotePath: '' }).success === false,
    '但类型真的错了要拒（host 是数字 → 不是「宽松放行」）')

  // 反向对照：additive 契约 —— 旧宿主没有这一段时，整条快照不许被判坏
  const legacy = { ...snapshot }
  delete legacy.sync
  delete legacy.syncDiagnostics
  ok(schema.safeParse(legacy).success === true,
    '【反向对照】没有 sync 段的旧快照仍判成功（optional 的理由：宁可少一项，不要把整条判坏）')
}

// ═══ 3. intakeReject 的 reason 上限（Bug 2）═════════════════════════════════
group('3. intakeReject 的 reason：设计是 1000 字，不是 80')
{
  const inv = invocation('sage-mem#memory/intakeReject')
  const idParam = inv.parameters.find((p) => p.name === 'id')
  const reasonParam = inv.parameters.find((p) => p.name === 'reason')
  ok(reasonParam.codec.typeSymbol === 'sage-mem/types#SubReason',
    'reason 参数的 typeSymbol 仍是 sage-mem/types#SubReason', reasonParam.codec.typeSymbol)
  ok(reasonParam.codec.schema !== idParam.codec.schema,
    'reason 与 id 挂的不是同一个 schema 对象（同一份 = 又要回退到 80 字）')
  ok(idParam.codec.typeSymbol === 'sage-mem/types#SubId', 'id 参数的 typeSymbol 仍是 sage-mem/types#SubId')

  const mk = (n) => 'x'.repeat(n)
  ok(reasonParam.codec.schema.safeParse(mk(100)).success,
    '100 字的拒绝理由通过（这是改前会被拒、改后必须通过的那一条）')
  ok(reasonParam.codec.schema.safeParse(mk(1000)).success, '1000 字刚好通过（上限不是 999）')
  ok(reasonParam.codec.schema.safeParse(mk(1001)).success === false,
    '1001 字被拒（上限确实有，不是「随便多长都行」）')
  ok(reasonParam.codec.schema.safeParse('').success, '不写理由（空串）照旧可以')
  ok(reasonParam.acceptsUndefined === true, 'reason 仍然可以不传（acceptsUndefined）')

  // 反向对照：id 那条**不许**跟着放宽
  ok(idParam.codec.schema.safeParse(mk(80)).success, 'id 80 字仍通过')
  ok(idParam.codec.schema.safeParse(mk(81)).success === false,
    'id 81 字仍被拒 —— 放宽的只有 reason，subId 的 80 字上限没被动过')

  // 与业务侧的宽度对拍：lib/intake/policy.js 是 1000 的那个数（那边是从上游来件截断的判据）
  const policySrc = readFileSync(new URL('../lib/intake/policy.js', import.meta.url), 'utf8')
  ok(/\.slice\(0,\s*1000\)/.test(policySrc),
    'lib/intake/policy.js 里的截断仍是 1000（传输层与业务层同宽；任一侧改了这里会红）')
}

rmSync(SANDBOX, { recursive: true, force: true })

console.log('')
console.log(`结果：${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
