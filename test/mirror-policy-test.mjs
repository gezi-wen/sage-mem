#!/usr/bin/env node
/**
 * mirror-policy-test.mjs — 2.25.0 读侧的**纯判据**（白名单 / 边界 / 副本索引文本）。
 *
 * 为什么这一份先写：白名单是「哪条记忆可以被外面看见」的唯一判据，而它的故障形态是
 * **静默导出一条本不该导的东西**。那种事故不会抛错、不会有日志，只会安静地发生 ——
 * 所以判据必须能对着字符串断言，而不是等导出跑完去磁盘上比对。
 *
 * 覆盖：默认值 / 四条优先级 / 大小写与路径安全 / 补丁校验严格性 / 环境变量与诊断 /
 * 索引文本 / 与 typert schema 的字段对拍。
 *
 * 用法: node test/mirror-policy-test.mjs
 */
import {
  DEFAULT_EXTERNAL,
  MIRROR_SPECS,
  buildMirrorIndex,
  exposedByOf,
  exposureOf,
  isExposed,
  isMirrorReadableName,
  parseExternalPatch,
  resolveExternal,
} from '../lib/mirror/policy.js'
import { externalStatusSchema, settingsPatchSchema, settingsSchema } from '../lib/typert/schemas.js'

let pass = 0
let fail = 0
function ok(cond, name, extra) {
  if (cond) { pass++; console.log('  PASS ' + name) }
  else { fail++; console.log('  FAIL ' + name + (extra ? ' — ' + extra : '')) }
}
function group(t) { console.log('== ' + t + ' ==') }

/** 起一份「默认开、前缀默认」的设置，测试里按需要覆盖。 */
const on = (patch = {}) => resolveExternal({ enabled: 1, ...patch }, {}).external

// ── 0. 前置 ─────────────────────────────────────────────────────────
group('0. 前置：解析器真的给出东西了')
{
  ok(!!DEFAULT_EXTERNAL && typeof DEFAULT_EXTERNAL === 'object', 'DEFAULT_EXTERNAL 存在')
  ok(Object.keys(MIRROR_SPECS).join(',') === 'enabled,acceptSubmissions,port,pollSeconds', '四个整数项：enabled / acceptSubmissions / port / pollSeconds', Object.keys(MIRROR_SPECS).join(','))
  const r = resolveExternal({}, {})
  ok(Object.keys(r.external).sort().join(',') === 'acceptSubmissions,enabled,exclude,include,pollSeconds,port,prefixes,tags', '解析结果覆盖全部八个字段', Object.keys(r.external).join(','))
}

// ── 1. 默认最小暴露 ─────────────────────────────────────────────────
group('1. 默认值：默认关，且只暴露 project_ / reference_')
{
  const r = resolveExternal({}, {})
  ok(r.external.enabled === 0, '默认关闭（新装用户不该有端口在听）')
  ok(r.external.prefixes.join(',') === 'project_,reference_', '默认前缀只有 project_ 与 reference_', r.external.prefixes.join(','))
  ok(r.external.port === 7461, '默认端口 7461')
  ok(r.external.pollSeconds === 45, '默认轮询 45 秒')
  ok(isExposed('project_a.md', [], r.external) === false, '开关关着时，连 project_ 也不暴露')
  ok(isExposed('project_a.md', [], on()) === true, '开关打开后 project_ 暴露')
  ok(isExposed('reference_b.md', [], on()) === true, 'reference_ 暴露')
		// 2.30.0：`exposedByOf` —— 「凭什么」与「导不导」分开，且它**不看总开关**。
		// 面板的勾选框要的就是这个：关着的时候用户仍然可以先勾名单，打开即生效。
		ok(exposedByOf('project_a.md', [], on()) === 'prefix', '前缀命中 → prefix')
		ok(exposedByOf('reference_b.md', ['可共享'], on({ tags: ['可共享'] })) === 'prefix', '前缀优先于标签')
		ok(exposedByOf('random_c.md', ['可共享'], on({ tags: ['可共享'] })) === 'tag', '只有标签命中 → tag')
		ok(exposedByOf('random_c.md', [], on()) === 'none', '什么都不命中 → none')
		ok(exposedByOf('project_a.md', [], on({ enabled: 0 })) === 'prefix', '★ 关着开关也照样给出原因（面板画的是「意图」）')
		ok(exposedByOf('PROJECT_A.md', [], on()) === 'prefix', '名字大小写不敏感')
		ok(exposedByOf('project_a.md', ['x'], Object.assign(on(), { exclude: ['Project_A.md'] })) === 'exclude', '排除压过前缀，且大小写不敏感')
  ok(isExposed('user_x.md', [], on()) === false, 'user_* 默认不给')
  ok(isExposed('feedback_y.md', [], on()) === false, 'feedback_* 默认不给')
  ok(isExposed('session-log.md', [], on()) === false, '非记忆名字（流水）不会被前缀蒙中')
}

// ── 2. 四条优先级 ───────────────────────────────────────────────────
group('2. 优先级：逐条排除 > 逐条包含 > 前缀 > 标签 > 不暴露')
{
  const ext = on({ include: ['user_pinned.md'], exclude: ['project_secret.md'], tags: ['可共享'] })
  ok(isExposed('user_pinned.md', [], ext) === true, 'include 能把 user_* 拉进来')
  ok(isExposed('project_secret.md', [], ext) === false, 'exclude 能压过前缀（面板上关得掉）')
  ok(isExposed('project_ok.md', [], ext) === true, '前缀仍然有效')
  ok(isExposed('random_note.md', ['可共享'], ext) === true, 'tags 命中即暴露')
  ok(isExposed('random_note.md', ['别的标签'], ext) === false, 'tags 不命中就不暴露')
  ok(isExposed('project_secret.md', ['可共享'], ext) === false, 'exclude 压过 tags 与 include 之外的一切')
  // 反向对照：把 exclude 拿掉，同一条必须变成暴露 —— 否则上面那条可能只是恒假。
  const noExclude = on({ include: ['user_pinned.md'], tags: ['可共享'] })
  ok(isExposed('project_secret.md', [], noExclude) === true, '【反向对照】去掉 exclude 后同一条就暴露了')
}

// ── 3. 大小写与路径安全 ─────────────────────────────────────────────
group('3. 大小写不敏感、路径一律不认')
{
  const ext = on()
  ok(isExposed('PROJECT_A.MD', [], ext) === true, '前缀判定对大小写不敏感（Windows 文件系统如此）')
  ok(isExposed('project_a.md', [], { ...ext, exclude: ['Project_A.md'] }) === false, '逐条排除也大小写不敏感')
  ok(isExposed('', [], ext) === false, '空名字不暴露')
  ok(isExposed('project_../../etc/passwd', [], ext) === false, '带路径成分的名字不会被前缀蒙中（必须仍是单段 .md 才算名字）')
  ok(isMirrorReadableName('project_a.md') === true, 'MCP 可读名：正常记忆名')
  ok(isMirrorReadableName('.state.json') === false, 'MCP 可读名：点文件拒绝')
  ok(isMirrorReadableName('MEMORY.md') === false, 'MCP 可读名：副本索引不走条目面')
  ok(isMirrorReadableName('a/b.md') === false, 'MCP 可读名：带路径拒绝')
  ok(isMirrorReadableName('a.txt') === false, 'MCP 可读名：非 .md 拒绝')
  ok(isMirrorReadableName('project_v1.2.md') === true, 'MCP 可读名：名字里的点不是路径成分（`project_v1.2.md` 可用）')
  ok(isMirrorReadableName('..md') === false, 'MCP 可读名：点开头的名字一律拒绝（`..md`）')
}

// ── 4. 补丁校验的严格性 ─────────────────────────────────────────────
group('4. 补丁：不认识的键直接拒、越界不夹、重复项要说话')
{
  ok(parseExternalPatch(undefined).ok === true && parseExternalPatch(undefined).patch === null, '没给 external → 空补丁（不报错）')
  const unknown = parseExternalPatch({ bogus: 1 })
  ok(unknown.ok === false && /unknown external setting/.test(unknown.error), '不认识的键被拒（绝不静默丢）', unknown.error)
  ok(parseExternalPatch({ enabled: 2 }).ok === false, 'enabled 只能是 0/1')
  ok(parseExternalPatch({ enabled: true }).ok === true && parseExternalPatch({ enabled: true }).patch.enabled === 1, 'enabled 收布尔并归一成 1')
  ok(parseExternalPatch({ port: 80 }).ok === false, '端口 < 1024 被拒（不夹到 1024）')
  ok(parseExternalPatch({ port: 70000 }).ok === false, '端口 > 65535 被拒')
  ok(parseExternalPatch({ pollSeconds: 5 }).ok === false, '轮询 5 秒被拒（下限 15）')
  ok(parseExternalPatch({ prefixes: 'project_' }).ok === false, 'prefixes 不是数组被拒')
  ok(parseExternalPatch({ prefixes: ['project_', 'project_'] }).ok === false, '重复前缀被拒（不静默去重）')
  ok(parseExternalPatch({ prefixes: ['../x'] }).ok === false, '带路径成分的前缀被拒')
  ok(parseExternalPatch({ tags: ['a', ''] }).ok === false, '空标签被拒')
  ok(parseExternalPatch({ include: ['.hidden.md'] }).ok === false, '点文件不能被逐条包含')
  ok(parseExternalPatch({ include: ['user_x.md'] }).ok === true, '合法的逐条包含通过')
  ok(parseExternalPatch({ exclude: ['a/b.md'] }).ok === false, '带路径的逐条排除被拒')
}

// ── 5. 环境变量与诊断 ───────────────────────────────────────────────
group('5. 环境变量与诊断：非法回落要出声')
{
  const env = resolveExternal({}, { SAGE_MEM_EXTERNAL: '1', SAGE_MEM_EXTERNAL_PORT: '7600', SAGE_MEM_EXTERNAL_POLL: '30' })
  ok(env.external.enabled === 1 && env.external.port === 7600 && env.external.pollSeconds === 30, '环境变量能覆写默认值')
  const persistedWins = resolveExternal({ enabled: 0 }, { SAGE_MEM_EXTERNAL: '1' })
  ok(persistedWins.external.enabled === 0, '持久设置压过环境变量')
  const bad = resolveExternal({ port: 'abc' }, {})
  ok(bad.external.port === 7461, '坏端口回落默认')
  ok(bad.diagnostics.some((d) => d.includes('external.port')), '坏端口留一条诊断（不静默）', bad.diagnostics.join('；'))
  const clamped = resolveExternal({ port: 99999 }, {})
  ok(clamped.external.port === 65535, '越界端口收敛到边界')
  ok(clamped.diagnostics.some((d) => d.includes('已收敛')), '越界也留诊断', clamped.diagnostics.join('；'))
  const badList = resolveExternal({ tags: 'oops' }, {})
  ok(badList.external.tags.length === 0 && badList.diagnostics.some((d) => d.includes('external.tags')), '非数组的列表回落默认 + 诊断')
  const partial = resolveExternal({ prefixes: ['project_', '  ', '../x'] }, {})
  ok(partial.external.prefixes.join(',') === 'project_', '列表里的非法项被丢掉')
  ok(partial.diagnostics.some((d) => d.includes('2 项')), '丢掉的项数写在诊断里', partial.diagnostics.join('；'))
  const envBad = resolveExternal({}, { SAGE_MEM_EXTERNAL_PORT: '   ' })
  ok(envBad.external.port === 7461, '纯空格的环境变量回落默认（不当 0）')
}

// ── 6. 副本索引文本 ─────────────────────────────────────────────────
group('6. 副本索引：重新生成、只列给它的条目、顺序稳定')
{
  const entries = [
    { name: 'reference_b.md', title: '参考 B', description: '第二份' },
    { name: 'project_a.md', title: '', description: '' },
  ]
  const text = buildMirrorIndex(entries, { stamp: '2026-12-01 13:00' })
  ok(text.startsWith('# 记忆副本索引'), '首行是副本索引标题')
  ok(text.includes('生成时间：2026-12-01 13:00 · 条目数：2'), '写明生成时间与条目数', text.split('\n')[4])
  ok(text.indexOf('project_a.md') < text.indexOf('reference_b.md'), '按名字排序（与输入顺序无关）')
  ok(text.includes('- [project_a](project_a.md)'), '没有 title 时用文件名当标题')
  ok(text.includes('- [参考 B](reference_b.md) — 第二份'), '有条目按 `- [标题](文件) — 描述` 成形')
  ok(!text.includes('user_'), '不出现没交给它的名字')
  ok(!/[A-Za-z]:\\|\/home\/|\/Users\//.test(text), '不含任何绝对路径')
  // 反向对照：少给一条，索引里就得少一行 —— 否则「只列白名单」这句话没有证据。
  const one = buildMirrorIndex([entries[1]], { stamp: 'x' })
  ok(!one.includes('reference_b.md') && one.includes('条目数：1'), '【反向对照】只给一条时索引就只有一条')
}

// ── 7. exposureOf：面板计数与导出共用同一判据 ────────────────────────
group('7. exposureOf：一批条目的暴露情况')
{
  const ext = on({ exclude: ['project_secret.md'] })
  const list = [
    { name: 'project_a.md', tags: [] },
    { name: 'project_secret.md', tags: [] },
    { name: 'user_b.md', tags: [] },
    { name: 'reference_c.md', tags: [] },
  ]
  const r = exposureOf(list, ext)
  ok(r.count === 2, '默认设置下 4 条里暴露 2 条（实际 ' + r.count + '）', r.names.join(','))
  ok(r.names.join(',') === 'project_a.md,reference_c.md', '名单按名字排序')
  ok(exposureOf(list, { ...ext, enabled: 0 }).count === 0, '开关关着时计数为 0')
  ok(exposureOf([], ext).count === 0, '空列表不炸')
}

// ── 8. 与 typert schema 的字段对拍 ──────────────────────────────────
group('8. 传输层：settings.external 与 externalStatus 的字段与判据一致')
{
  const fullSettings = {
    limits: { maxResults: 10, maxChars: 1500, maxBaseline: 8, maxSessionBytes: 61440, staleDays: 1 },
    pendingLimits: { maxResults: 10, maxChars: 1500, maxBaseline: 8, maxSessionBytes: 61440, staleDays: 1 },
    restartRequired: false,
    ui: { entry: 'both', sidebarEntry: true },
    reserved: [],
    reservedExtra: [],
  experimental: { mmr: 0, todoBoard: 0, preCompact: 0, preCompactLead: 8, writeHygiene: 0, timelineNudge: 0 },
  pendingExperimental: { mmr: 0, todoBoard: 0, preCompact: 0, preCompactLead: 8, writeHygiene: 0, timelineNudge: 0 },
    limitDiagnostics: [],
    external: on(),
    externalDiagnostics: [],
  }
  const parsed = settingsSchema.parse(fullSettings)
  ok(JSON.stringify(Object.keys(parsed.external).sort()) === JSON.stringify(Object.keys(DEFAULT_EXTERNAL).sort()),
    'settingsSchema 的 external 字段集合 === DEFAULT_EXTERNAL 的字段集合',
    Object.keys(parsed.external).join(','))
  ok(parsed.external.port === 7461 && parsed.external.enabled === 1, 'external 经过 schema 后取值不变')

  const status = {
    enabled: 1,
    mirrorDir: 'C:\\x\\.sage-mem\\mirror',
    exposed: 3,
    exposedNames: ['project_a.md'],
    lastExportAt: 1,
    lastOk: true,
    written: 1,
    unchanged: 2,
    deleted: 0,
    indexed: false,
    errors: [],
    pollSeconds: 45,
    watcher: { ok: true, reason: '' },
    endpoint: { listening: true, port: 7461, url: 'http://127.0.0.1:7461/mcp', since: 2, error: '' },
  }
  const st = externalStatusSchema.parse(status)
  ok(JSON.stringify(Object.keys(st).sort()) === JSON.stringify(Object.keys(status).sort()), 'externalStatusSchema 的字段集合与实现一致', Object.keys(st).join(','))

  const patch = settingsPatchSchema.parse({ external: { enabled: 1 } })
  ok(patch.external.enabled === 1 && Object.keys(patch.external).length === 1, 'patch 里 external 的字段是可选的（只带改动项）')
  const stripped = settingsPatchSchema.parse({ external: { nope: 1 } })
  ok(stripped.external && !('nope' in stripped.external), 'patch 的未知字段被剥掉（zod strip 语义，不是 reject）')
}

console.log('')
console.log(`结果：${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
