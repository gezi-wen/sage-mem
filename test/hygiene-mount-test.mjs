/**
 * 写后体检的**接线层**断言（`assembly/hygiene-mount.js` + `memory/hygiene-io.js` +
 * `memory/hygiene-state.js` + `assembly/observe-mount.js` 的写分支）。
 *
 * 这一套盯的是四件在纯判据里测不到的事：
 *   1. **写事件只进体检分支**：一次 write 之后 `access.json` 逐字节不变（它是自动归档
 *      阈值的唯一数据源，被 write 污染就会让「这条有没有人用过」变成假话）；
 *   2. **不复述「写成功」**：文件不存在 / 读不到 / 内容未变时一个字都不说；
 *   3. **索引只追加、不新建、读失败不覆盖**；
 *   4. **低噪**：同一批问题只发一次上下文，正常写入零输出，开关关掉零写盘。
 *
 * 全部夹具在 `mkdtemp` 里，`SAGE_MEM_DIR` / `SAGE_MEM_STATE_DIR` 显式指过去 ——
 * 绝不碰真实记忆库（宿主侧几个模块在**模块顶层**读环境变量，所以环境必须在 import 之前设好）。
 */
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const ROOT = await mkdtemp(join(tmpdir(), 'sage-mem-hygm-'))
const ENV_MEMORY = join(ROOT, 'env-memory')
const ENV_STATE = join(ROOT, 'env-state')
await mkdir(ENV_MEMORY, { recursive: true })
await mkdir(ENV_STATE, { recursive: true })
process.env.SAGE_MEM_DIR = ENV_MEMORY
process.env.SAGE_MEM_STATE_DIR = ENV_STATE
process.env.SAGE_MEM_WRITE_HYGIENE = ''
delete process.env.SAGE_MEM_WRITE_HYGIENE

const LIB = new URL('../lib/', import.meta.url)
const { mountHygiene } = await import(new URL('assembly/hygiene-mount.js', LIB).href)
const { mountObserve } = await import(new URL('assembly/observe-mount.js', LIB).href)
const { applyRuntimeExperimental, resetRuntimeExperimental, EXPERIMENTAL_SPECS } = await import(new URL('memory/experimental.js', LIB).href)
const { HYGIENE_CONTEXT_NAME, HYGIENE_ISSUE, HYGIENE_MAX_BYTES } = await import(new URL('memory/hygiene.js', LIB).href)
const { HYGIENE_MAX_ENTRIES, HYGIENE_FILE_NAME, HYGIENE_SCHEMA_VERSION, readHygiene, recordHygiene } = await import(new URL('memory/hygiene-state.js', LIB).href)
const {
  readEntryForHygiene,
  resolveDiskName,
  scanDuplicateHints,
  MAX_DUPLICATE_FILE_BYTES,
  MAX_DUPLICATE_SCAN_CONCURRENCY,
} = await import(new URL('memory/hygiene-io.js', LIB).href)
const { flushAccess, ledgerFileFor } = await import(new URL('memory/access.js', LIB).href)

let pass = 0
let fail = 0
const ok = (cond, name, extra = '') => {
  if (cond) { pass++; console.log(`  PASS ${name}`) }
  else { fail++; console.log(`  FAIL ${name}${extra ? '\n       ' + extra : ''}`) }
}
const group = (t) => console.log(`== ${t} ==`)
const j = (v) => JSON.stringify(v)

/** 假的宿主 ctx：只提供被用到的那两个面（`on` / `logger.warn`），并记下每次告警。 */
function mockCtx() {
  const handlers = new Map()
  const warnings = []
  const ctx = {
    logger: { warn: (m) => warnings.push(m), info() {}, debug() {} },
    on(name, fn, opts) { handlers.set(name, { fn, opts }) },
    get() { return undefined },
    // 测试便利：让 `fireWrite(ctx, …)` 能直接摸到注册过的监听器。
    handlers,
  }
  return { handlers, warnings, ctx }
}

/** 一次「下一步组装」的 waterfall 调用：下游什么都没加，返回带一个召回上下文的 assembly。 */
const assembleOnce = async (handlers, session) => {
  const h = handlers.get('system-prompt/assemble')
  if (!h) return null
  const base = { contexts: [{ name: 'sage-mem:recall', order: 1000, text: '召回正文', interpolate: false }] }
  return h.fn(base, { agent: session ? { session } : undefined }, async () => base)
}
const hygieneCtx = (out) => (Array.isArray(out?.contexts) ? out.contexts.find((c) => c?.name === HYGIENE_CONTEXT_NAME) : undefined)

const NOTE = ({ name = '甲项目', desc = '甲项目的部署流程与端口', type = 'project', extra = '' } = {}) =>
  `---\nname: ${name}\ndescription: ${desc}\ntype: ${type}\n${extra}---\n\n正文一段，绝不该出现在提示里。\n`

/** 造一个独立的记忆库：`{ memoryDir, stateRoot, index }`。 */
async function makeLib({ index = '# 索引\n\n- [乙](project_beta.md) — 乙\n', files = {} } = {}) {
  const base = await mkdtemp(join(ROOT, 'lib-'))
  const memoryDir = join(base, 'memory')
  const stateRoot = join(base, 'state')
  await mkdir(memoryDir, { recursive: true })
  await mkdir(stateRoot, { recursive: true })
  if (index !== null) await writeFile(join(memoryDir, 'MEMORY.md'), index, 'utf8')
  for (const [n, body] of Object.entries(files)) await writeFile(join(memoryDir, n), body, 'utf8')
  return { base, memoryDir, stateRoot }
}

/** 挂上两半（与交给 lead 的组合根片段**逐字同形**：先 hygiene，再把 onWrite 交给 observe）。 */
function wire({ ctx, memoryDir, stateRoot }, opts = {}) {
  const hygiene = mountHygiene(ctx, { memoryDir, stateRoot, delayMs: 0, ...opts })
  mountObserve(ctx, memoryDir, { onWrite: hygiene.onWrite })
  return hygiene
}

/** 轮询等条件成立：写后体检是 fire-and-forget，CI 慢机上不能用固定的几十毫秒赌它跑完。 */
async function waitFor(cond, timeoutMs = 3000, intervalMs = 10) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await cond()) return true
    await new Promise((r) => setTimeout(r, intervalMs))
  }
  return !!(await cond())
}

/** 模拟一次宿主的写入事件（`exec` 只带调用描述，没有任何成功标志）。 */
const fireWrite = (ctx, filePath, sessionId = 'sess-1') => {
  ctx.handlers.get('tools/result')?.fn({ name: 'write', arguments: { file_path: filePath, content: 'x' }, agent: { id: sessionId } })
}
const fireEdit = (ctx, filePath, sessionId = 'sess-1') => {
  ctx.handlers.get('tools/result')?.fn({ name: 'edit', arguments: { file_path: filePath }, agent: { id: sessionId } })
}
const fireRead = (ctx, filePath, sessionId = 'sess-1') => {
  ctx.handlers.get('tools/result')?.fn({ name: 'read', arguments: { file_path: filePath }, agent: { id: sessionId } })
}

try {
  group('1. 开关：默认关，关着时零写盘 / 零提示 / 不补索引')
  {
    resetRuntimeExperimental()
    ok(EXPERIMENTAL_SPECS.writeHygiene.dflt === 0, '公开默认关（dflt=0）', j(EXPERIMENTAL_SPECS.writeHygiene))
    ok(EXPERIMENTAL_SPECS.writeHygiene.live === true, '标 live（改完不必重启）')
    ok(EXPERIMENTAL_SPECS.writeHygiene.env === 'SAGE_MEM_WRITE_HYGIENE', '环境变量名固定（实验室显式打开的入口）')

    const { memoryDir, stateRoot } = await makeLib()
    const { ctx, handlers } = mockCtx()
    wire({ ctx, memoryDir, stateRoot })
    await writeFile(join(memoryDir, 'project_alpha.md'), NOTE(), 'utf8')
    fireWrite(ctx, join(memoryDir, 'project_alpha.md'))
    await new Promise((r) => setTimeout(r, 30))

    ok(!(await readdir(stateRoot)).includes(HYGIENE_FILE_NAME), '开关关：一个字节都没写台账', j(await readdir(stateRoot)))
    const idx = await readFile(join(memoryDir, 'MEMORY.md'), 'utf8')
    ok(!idx.includes('project_alpha.md'), '开关关：索引没被补（零自动索引）')
    ok(hygieneCtx(await assembleOnce(handlers, {})) === undefined, '开关关：零提示')
  }

  group('2. 硬约束：write/edit 只进体检分支，access.json 逐字节不变')
  {
    applyRuntimeExperimental({ writeHygiene: 1 })
    const { memoryDir, stateRoot } = await makeLib()
    // 预置一份**有内容**的访问台账：write 若被记成 read，它会变。
    const ledgerBody = '{\n  "v": 2,\n  "files": {\n    "project_beta.md": { "injected": 1765000000000, "read": 3, "readRev": "sha256:aaa" }\n  }\n}\n'
    await writeFile(join(stateRoot, 'access.json'), ledgerBody, 'utf8')

    const { ctx } = mockCtx()
    wire({ ctx, memoryDir, stateRoot })
    await writeFile(join(memoryDir, 'project_alpha.md'), NOTE(), 'utf8')
    fireWrite(ctx, join(memoryDir, 'project_alpha.md'))
    fireEdit(ctx, join(memoryDir, 'project_alpha.md'))
    await new Promise((r) => setTimeout(r, 50))

    const after = await readFile(join(stateRoot, 'access.json'), 'utf8')
    ok(after === ledgerBody, '**一次 write + 一次 edit 之后 access.json 逐字节不变**（含 read 计数与事件键）', after)
    const parsed = JSON.parse(after)
    ok(parsed.files['project_beta.md'].read === 3, 'read 计数没被 +1')
    ok(!Object.keys(parsed.files).some((k) => k === 'project_alpha.md'), '没有新增「project_alpha.md 被读过」这类键')
    ok(!after.includes('"write"'), '台账里没有 write 类事件键')
  }

  group('3. 读盘复核：不存在 / 读不到 / 内容未变 → 安静跳过')
  {
    applyRuntimeExperimental({ writeHygiene: 1 })
    const { memoryDir, stateRoot } = await makeLib()
    const { ctx, handlers } = mockCtx()
    wire({ ctx, memoryDir, stateRoot })

    // 事件到了但盘上没有这个文件（写失败 / 被拒 / 被改名）：不许说任何话。
    fireWrite(ctx, join(memoryDir, 'project_ghost.md'))
    await new Promise((r) => setTimeout(r, 30))
    ok(!(await readdir(stateRoot)).includes(HYGIENE_FILE_NAME), '文件不存在 → 不写台账（不把调用当写成功）')
    ok(hygieneCtx(await assembleOnce(handlers, {})) === undefined, '文件不存在 → 不发提示')

    // 内容未变：写同一个坏内容两次，只体检一次。
    const bad = NOTE({ desc: '' })
    await writeFile(join(memoryDir, 'project_alpha.md'), bad, 'utf8')
    fireWrite(ctx, join(memoryDir, 'project_alpha.md'))
    await waitFor(async () => (await readHygiene(stateRoot)).issues.some((i) => i.file === 'project_alpha.md' && i.code === HYGIENE_ISSUE.EMPTY_DESCRIPTION))
    const first = await readHygiene(stateRoot)
    ok(first.issues.some((i) => i.file === 'project_alpha.md' && i.code === HYGIENE_ISSUE.EMPTY_DESCRIPTION), '第一次写：记到台账', j(first.issues))
    const countBefore = first.issues.find((i) => i.code === HYGIENE_ISSUE.EMPTY_DESCRIPTION).count

    fireWrite(ctx, join(memoryDir, 'project_alpha.md'))
    await new Promise((r) => setTimeout(r, 120))
    const second = await readHygiene(stateRoot)
    const countAfter = second.issues.find((i) => i.code === HYGIENE_ISSUE.EMPTY_DESCRIPTION).count
    ok(countAfter === countBefore, '内容未变：不重复记（静默）', `${countBefore} → ${countAfter}`)
  }

  group('4. 幂等补索引：只追加一行、第二次不重复、无索引不新建、读失败不覆盖')
  {
    applyRuntimeExperimental({ writeHygiene: 1 })

    // — 新建 + 自动补一行 —
    const { memoryDir, stateRoot } = await makeLib()
    const { ctx, handlers } = mockCtx()
    wire({ ctx, memoryDir, stateRoot })
    await writeFile(join(memoryDir, 'project_alpha.md'), NOTE(), 'utf8')
    fireWrite(ctx, join(memoryDir, 'project_alpha.md'))
    await waitFor(async () => (await readFile(join(memoryDir, 'MEMORY.md'), 'utf8')).includes('project_alpha.md'))
    const idx1 = await readFile(join(memoryDir, 'MEMORY.md'), 'utf8')
    const hits = (idx1.match(/\]\(project_alpha\.md\)/g) || []).length
    ok(hits === 1, '新建记忆 → 索引补了**一行**', idx1)
    ok(idx1.startsWith('# 索引') && idx1.includes('](project_beta.md)'), '原有标题与其它条目原样保留（只追加，不重排）')
    ok(idx1.includes('— 甲项目的部署流程与端口') || idx1.includes('甲项目'), '补的那行带 frontmatter 的标题/描述', idx1.split('\n').filter((l) => l.includes('project_alpha')).join(''))

    // 上下文：第一次发过之后同批问题不再发（session 必须是**同一个对象**：签名按会话记）
    const session = { id: 'sess-idx' }
    const out1 = await assembleOnce(handlers, session)
    ok(hygieneCtx(out1) !== undefined, '新问题（漏索引）→ 下一步发一次上下文')
    const out2 = await assembleOnce(handlers, session)
    ok(hygieneCtx(out2) === undefined, '**同一批问题不重复发**（这一步零输出）')
    ok(out2.contexts.some((c) => c.name === 'sage-mem:recall') && out2.contexts.length === 1, '召回那段原样留着，没被挤掉')

    // 同一份文件再写一次（内容变了，避免「内容未变」那条闸门）
    await writeFile(join(memoryDir, 'project_alpha.md'), NOTE({ desc: '甲项目的部署流程与端口（改过）' }), 'utf8')
    fireWrite(ctx, join(memoryDir, 'project_alpha.md'))
    await new Promise((r) => setTimeout(r, 100))
    const idx2 = await readFile(join(memoryDir, 'MEMORY.md'), 'utf8')
    ok((idx2.match(/\]\(project_alpha\.md\)/g) || []).length === 1, '第二次写：索引里仍然只有一行（幂等）', idx2)

    // — 没有索引文件：不新建 —
    const noIdx = await makeLib({ index: null })
    const noIdxCtx = mockCtx()
    wire({ ctx: noIdxCtx.ctx, memoryDir: noIdx.memoryDir, stateRoot: noIdx.stateRoot })
    await writeFile(join(noIdx.memoryDir, 'project_gamma.md'), NOTE({ name: '丙', desc: '丙项目的说明文字' }), 'utf8')
    fireWrite(noIdxCtx.ctx, join(noIdx.memoryDir, 'project_gamma.md'))
    await new Promise((r) => setTimeout(r, 40))
    const noIdxNames = await readdir(noIdx.memoryDir)
    ok(!noIdxNames.includes('MEMORY.md'), '**没有索引 → 不新建**（索引是可选件）', j(noIdxNames))
    ok(noIdxCtx.warnings.length === 0, '没有索引不算失败，不告警', j(noIdxCtx.warnings))

    // — 索引读失败：一个字节都不写 —
    const broken = await makeLib({ index: null })
    await mkdir(join(broken.memoryDir, 'MEMORY.md'), { recursive: true }) // 名字在、但不是文件 → 读必然失败
    const brokenMtimeBefore = (await stat(join(broken.memoryDir, 'MEMORY.md'))).isDirectory()
    const brokenCtx = mockCtx()
    wire({ ctx: brokenCtx.ctx, memoryDir: broken.memoryDir, stateRoot: broken.stateRoot })
    await writeFile(join(broken.memoryDir, 'project_delta.md'), NOTE({ name: '丁', desc: '丁项目的说明文字' }), 'utf8')
    fireWrite(brokenCtx.ctx, join(broken.memoryDir, 'project_delta.md'))
    await new Promise((r) => setTimeout(r, 60))
    const stillDir = (await stat(join(broken.memoryDir, 'MEMORY.md'))).isDirectory()
    ok(brokenMtimeBefore === true && stillDir === true, '**索引读失败 → 绝不覆盖**（那个名字还是目录，没被写成文件）')
  }

  group('5. 跳过：保留名 / 流水 / 同步冲突副本 / 目录外 / 非法名')
  {
    applyRuntimeExperimental({ writeHygiene: 1 })
    const { memoryDir, stateRoot } = await makeLib()
    const { ctx, handlers, warnings } = mockCtx()
    const hygiene = wire({ ctx, memoryDir, stateRoot })
    const idxBefore = await readFile(join(memoryDir, 'MEMORY.md'), 'utf8')

    for (const bad of ['MEMORY.md', 'session-log.md', 'x.sync-conflict-20260101-000000-AAAA.md', 'project_a.txt', '']) {
      await hygiene.onWrite(bad ? join(memoryDir, bad) : bad)
    }
    // 目录外的写：`observe.js` 的 classifyWrite 已经判成「不在记忆目录内」，不会转交。
    fireWrite(ctx, join(ROOT, 'outside', 'project_zzz.md'))
    await new Promise((r) => setTimeout(r, 40))

    const idxAfter = await readFile(join(memoryDir, 'MEMORY.md'), 'utf8')
    ok(idxAfter === idxBefore, '这些名字一个都没触发补索引', idxAfter)
    ok(!(await readdir(stateRoot)).includes(HYGIENE_FILE_NAME), '一个都没进台账')
    ok(hygieneCtx(await assembleOnce(handlers, {})) === undefined, '一个都没发提示')
    ok(warnings.length === 0, '跳过是正常路径，不告警', j(warnings))
  }

  group('6. 近似重复：高确定性有提示、普通相似不误报')
  {
    applyRuntimeExperimental({ writeHygiene: 1 })
    const { memoryDir, stateRoot } = await makeLib({
      files: {
        'project_beta.md': NOTE({ name: '甲项目', desc: '乙项目的部署流程', type: 'project' }),
        'project_gamma.md': NOTE({ name: '丙项目', desc: '甲项目的部署流程与端口', type: 'project' }),
        'project_delta.md': NOTE({ name: '丁', desc: '完全无关的另一件事：遥感数据下载', type: 'project' }),
      },
    })
    const { ctx } = mockCtx()
    wire({ ctx, memoryDir, stateRoot })
    await writeFile(join(memoryDir, 'project_alpha.md'), NOTE(), 'utf8')
    fireWrite(ctx, join(memoryDir, 'project_alpha.md'))
    await waitFor(async () => (await readHygiene(stateRoot)).issues.some((i) => i.file === 'project_alpha.md' && i.code === HYGIENE_ISSUE.NEAR_DUPLICATE))

    const ledger = await readHygiene(stateRoot)
    const dups = ledger.issues.filter((i) => i.file === 'project_alpha.md' && i.code === HYGIENE_ISSUE.NEAR_DUPLICATE)
    ok(dups.length >= 1, '**同 name / 同 description 有提示**', j(ledger.issues))
    ok(!ledger.issues.some((i) => i.code === HYGIENE_ISSUE.NEAR_DUPLICATE && i.file === 'project_delta.md'), '无关的那份没被扯进来')
    // 绝不自动合并：三份文件都还在，一个字都没被改。
    const names = await readdir(memoryDir)
    for (const n of ['project_alpha.md', 'project_beta.md', 'project_gamma.md', 'project_delta.md']) {
      ok(names.includes(n), `没被自动合并/删除：${n}`)
    }
    const betaBody = await readFile(join(memoryDir, 'project_beta.md'), 'utf8')
    ok(betaBody.includes('乙项目的部署流程'), '别人的正文一个字都没被改')
  }

  group('7. 台账有界、只记元信息、不含正文')
  {
    applyRuntimeExperimental({ writeHygiene: 1 })
    ok(HYGIENE_MAX_ENTRIES <= 500 && HYGIENE_MAX_ENTRIES > 50, `上限有界（${HYGIENE_MAX_ENTRIES}）`)
    const { memoryDir, stateRoot } = await makeLib()
    const { ctx } = mockCtx()
    wire({ ctx, memoryDir, stateRoot })
    const SECRET = '这句是正文里的敏感内容，绝不该落进台账'
    for (let i = 0; i < 8; i++) {
      const n = `project_bulk_${i}.md`
      await writeFile(join(memoryDir, n), `---\nname: 批${i}\ndescription: ${SECRET}\ntype: project\n---\n\n${SECRET}\n`, 'utf8')
      fireWrite(ctx, join(memoryDir, n))
      await new Promise((r) => setTimeout(r, 15))
    }
    // onWrite 是异步 fire-and-forget：等所有 8 次体检写完并稳定下来，别让后面的手工
    // 塞爆被迟到的 onWrite 覆盖（2026-12-14 全量偶发失败就是它）。
    let raw = ''
    let prevRaw = ''
    for (let i = 0; i < 80; i++) {
      await new Promise((r) => setTimeout(r, 25))
      try { raw = await readFile(join(stateRoot, HYGIENE_FILE_NAME), 'utf8') } catch { continue }
      let count = 0
      try { count = JSON.parse(raw).issues.length } catch { continue }
      if (count >= 8 && raw === prevRaw) break
      prevRaw = raw
    }
    ok(!raw.includes(SECRET), '**台账里没有正文/敏感片段**', raw.slice(0, 200))
    const parsed = JSON.parse(raw)
    ok(parsed.v === 1 && Array.isArray(parsed.issues), '有格式版本，issues 是数组')
    ok(parsed.issues.length <= HYGIENE_MAX_ENTRIES, `条目数受上限约束（${parsed.issues.length} ≤ ${HYGIENE_MAX_ENTRIES}）`)
    const sample = parsed.issues[0]
    ok(sample && typeof sample.file === 'string' && typeof sample.code === 'string' && Number.isFinite(sample.lastAt),
      '每条只有文件名 / 问题码 / 时间 / 处置', j(sample))
    ok(Object.keys(sample).sort().join(',') === 'action,code,count,file,firstAt,lastAt', '字段集固定（没有偷偷加正文/路径）', Object.keys(sample).join(','))
    ok(!JSON.stringify(parsed).includes(memoryDir), '不记绝对路径（只记文件名）')

    // 有界：手工塞爆再记一条，必须被截回上限
    const { recordHygiene } = await import(new URL('memory/hygiene-state.js', LIB).href)
    const { writeFile: wf } = await import('node:fs/promises')
    const many = Array.from({ length: HYGIENE_MAX_ENTRIES + 40 }, (_, i) => ({ file: `old_${i}.md`, code: 'crlf', firstAt: 1, lastAt: 1 + i, count: 1, action: 'hinted' }))
    await wf(join(stateRoot, HYGIENE_FILE_NAME), JSON.stringify({ v: 1, updatedAt: 1, issues: many }), 'utf8')
    const rec = await recordHygiene(stateRoot, [{ file: 'new_one.md', code: 'no-type', action: 'hinted' }])
    ok(rec.ok === true, '记一条成功', j(rec))
    const bounded = JSON.parse(await readFile(join(stateRoot, HYGIENE_FILE_NAME), 'utf8'))
    ok(bounded.issues.length === HYGIENE_MAX_ENTRIES, `塞爆后被截回上限（${bounded.issues.length}）`)
    ok(bounded.issues.some((i) => i.file === 'new_one.md'), '新的那条留着（按最近出现截断）')
  }

  group('8. 失败降级：不失手于 next()，也不改原工具结果')
  {
    applyRuntimeExperimental({ writeHygiene: 1 })
    const { memoryDir } = await makeLib()
    // 状态根指到一个**文件**上：台账必然写不进去（mkdir / 写入都会失败）。
    const badState = join(ROOT, 'not-a-dir')
    await writeFile(badState, 'x', 'utf8')
    const { ctx, handlers, warnings } = mockCtx()
    wire({ ctx, memoryDir, stateRoot: badState })

    await writeFile(join(memoryDir, 'project_alpha.md'), NOTE({ desc: '' }), 'utf8')
    let threw = null
    try { fireWrite(ctx, join(memoryDir, 'project_alpha.md')) } catch (err) { threw = err }
    ok(threw === null, '写事件回调不抛（转交是 fire-and-forget）')
    await waitFor(() => warnings.some((w) => w.includes('台账')))

    const base = { contexts: [{ name: 'sage-mem:recall', order: 1000, text: '召回正文' }] }
    const h = handlers.get('system-prompt/assemble')
    const out = await h.fn(base, { agent: {} }, async () => base)
    ok(out && Array.isArray(out.contexts) && out.contexts[0].name === 'sage-mem:recall', '台账写失败 → next() 的结果原样返回（召回不受影响）')
    ok(warnings.some((w) => w.includes('台账')), '降级留痕（warnLog 一次），不是静默', j(warnings))
    ok(warnings.length <= 3, `告警限噪（每类一次，实际 ${warnings.length} 条）`)
  }

  group('9. 上下文形状：独立、带签名去重、不塞召回、不含正文')
  {
    applyRuntimeExperimental({ writeHygiene: 1 })
    const { memoryDir, stateRoot } = await makeLib()
    const { ctx, handlers } = mockCtx()
    wire({ ctx, memoryDir, stateRoot })
    await writeFile(join(memoryDir, 'project_alpha.md'), NOTE({ desc: '' }), 'utf8')
    fireWrite(ctx, join(memoryDir, 'project_alpha.md'))
    await waitFor(async () => (await readHygiene(stateRoot)).issues.some((i) => i.file === 'project_alpha.md' && i.code === HYGIENE_ISSUE.EMPTY_DESCRIPTION))

    const session = { id: 'sess-shape' }
    const out = await assembleOnce(handlers, session)
    const c = hygieneCtx(out)
    ok(c !== undefined, '独立上下文发出去了')
    ok(c.name === HYGIENE_CONTEXT_NAME, '名字是 sage-mem:hygiene（不是塞进 recall）', c.name)
    ok(c.order > 1000, '排在召回之后（不与正文抢位置）', String(c.order))
    ok(c.interpolate === false, 'interpolate:false（正文里的 {{ }} 不能炸整轮）')
    ok(Buffer.byteLength(c.text, 'utf8') <= HYGIENE_MAX_BYTES, `文本受上限约束（${Buffer.byteLength(c.text, 'utf8')}）`)
    ok(!c.text.includes('正文一段，绝不该出现在提示里'), '**提示里没有记忆正文**', c.text)
    ok(c.text.includes('project_alpha.md'), '点名了文件（可定位）')
    ok(!out.contexts.some((x) => x.name === 'sage-mem:recall' && x.text === ''), '召回段没被清空（另发一段，不替换）')

    const again = await assembleOnce(handlers, session)
    ok(hygieneCtx(again) === undefined, '同一会话同一批问题：不再发（签名去重）')
    // 另一场会话：新会话该看见当前的问题
    const other = await assembleOnce(handlers, { id: 'sess-other' })
    ok(hygieneCtx(other) !== undefined, '换一场会话 → 重新发一次（问题仍在，新会话并不知道）')

    // 修好之后：问题消失 → 零输出
    await writeFile(join(memoryDir, 'project_alpha.md'), NOTE({ desc: '甲项目的部署流程与端口' }), 'utf8')
    fireWrite(ctx, join(memoryDir, 'project_alpha.md'), 'sess-shape')
    await waitFor(async () => !(await readHygiene(stateRoot)).issues.some((i) => i.file === 'project_alpha.md' && i.code === HYGIENE_ISSUE.EMPTY_DESCRIPTION))
    const fixed = await assembleOnce(handlers, { id: 'sess-fixed' })
    ok(hygieneCtx(fixed) === undefined, '问题修好之后 → 零输出（不留一张常驻卡）')
  }

  group('10. 反向对照：旧行为（不补索引）确实会漏 —— 测试不是恒真')
  {
    applyRuntimeExperimental({ writeHygiene: 1 })
    const { memoryDir, stateRoot } = await makeLib()
    const { ctx } = mockCtx()

    // 旧版（3.1.8）在写完之后**什么都不做**：这里用一个只做判据、不补索引的替代调用模拟。
    const { lintMemory } = await import(new URL('memory/hygiene.js', LIB).href)
    const note = NOTE({ name: '戊', desc: '戊项目的说明文字' })
    await writeFile(join(memoryDir, 'project_epsilon.md'), note, 'utf8')
    lintMemory({ name: 'project_epsilon.md', content: note })
    const idxLegacy = await readFile(join(memoryDir, 'MEMORY.md'), 'utf8')
    ok(!idxLegacy.includes('project_epsilon.md'), '【反向对照】只体检不补索引 → 新建的记忆仍然漏索引（旧版的病）')

    // 新版：同一个动作走完整链路 → 补上
    wire({ ctx, memoryDir, stateRoot })
    fireWrite(ctx, join(memoryDir, 'project_epsilon.md'))
    await waitFor(async () => (await readFile(join(memoryDir, 'MEMORY.md'), 'utf8')).includes('project_epsilon.md'))
    const idxNew = await readFile(join(memoryDir, 'MEMORY.md'), 'utf8')
    ok((idxNew.match(/\]\(project_epsilon\.md\)/g) || []).length === 1, '新版：同一份文件补上一行 —— 断言抓住了差异', idxNew)
  }

  group('11. 读事件照旧进台账（写分支没有踩坏读路径）')
  {
    applyRuntimeExperimental({ writeHygiene: 1 })
    const { memoryDir, stateRoot } = await makeLib()
    const { ctx } = mockCtx()
    wire({ ctx, memoryDir, stateRoot })
    await writeFile(join(memoryDir, 'project_beta.md'), NOTE({ name: '乙', desc: '乙项目的说明文字' }), 'utf8')
    // 预置既有计数，证明读事件是「+1」而不是凭空写一条。
    const ledgerPath = ledgerFileFor(memoryDir)
    await mkdir(dirname(ledgerPath), { recursive: true })
    await writeFile(ledgerPath, JSON.stringify({
      v: 2,
      // 注意：access 台账的 `read` 字段是「最近一次主动读的时间戳」不是计数（`recordRead` 写 at）。
      files: { 'project_beta.md': { injected: 1765000000000, read: 1765000000000, readRev: '' } },
    }), 'utf8')
    fireRead(ctx, join(memoryDir, 'project_beta.md'))
    // recordRead 是内存累计 + 节流落盘；这里显式 flush 后读盘断言真实计数（不再用恒真的 ok(true)）。
    let flushed = null
    try { flushed = await flushAccess(memoryDir) } catch (err) { flushed = { ok: false, error: String(err) } }
    ok(flushed?.ok === true, 'recordRead 的增量成功落盘（flushAccess 成功）', j(flushed))
    const ledger = JSON.parse(await readFile(ledgerPath, 'utf8'))
    const readAt = ledger.files?.['project_beta.md']?.read
    ok(Number.isFinite(readAt) && readAt > 1765000000000 && readAt <= Date.now(),
      '**读事件真的记进 access.json：project_beta.md 的 read 时间戳推进到本次读取**', j(ledger.files))
    ok(ledger.files?.['project_beta.md']?.injected === 1765000000000, '原有 injected 字段不被读事件覆盖')
    ok(!JSON.stringify(ledger).includes('"write"'), '读路径的落盘里仍没有 write 类事件键')
  }

  group('12. N4：外部修好 / 改过内容 / 删除 → 发卡前现读复核，过期 pending 不发')
  {
    applyRuntimeExperimental({ writeHygiene: 1 })

    // — 外部直接修好（绕过 onWrite，直接 fs 写）→ 新会话零提示 —
    {
      const { memoryDir, stateRoot } = await makeLib()
      const { ctx, handlers } = mockCtx()
      const hygiene = wire({ ctx, memoryDir, stateRoot })
      const file = join(memoryDir, 'project_ext.md')
      await writeFile(file, NOTE({ name: '外', desc: '' }), 'utf8')
      await hygiene.onWrite('project_ext.md')
      const before = await assembleOnce(handlers, { id: 'sess-ext-before' })
      ok((hygieneCtx(before)?.text ?? '').includes('project_ext.md'), '写坏后仍坏的条目照常提示（基线）')

      await writeFile(file, NOTE({ name: '外', desc: '外部编辑器把描述补好了' }), 'utf8')
      const after = await assembleOnce(handlers, { id: 'sess-ext-after' })
      ok(hygieneCtx(after) === undefined, '**外部直接修好（不走 onWrite）→ 新会话零提示**', hygieneCtx(after)?.text)
      const ledger = await readHygiene(stateRoot)
      ok(ledger.issues.some((i) => i.file === 'project_ext.md' && i.code === HYGIENE_ISSUE.EMPTY_DESCRIPTION),
        '台账 hygiene.json 仍保留审计记录（设计如此，不要求删）')
    }

    // — 仍未修好（内容未变）→ 每一场新会话照常提示 —
    {
      const { memoryDir, stateRoot } = await makeLib()
      const { ctx, handlers } = mockCtx()
      const hygiene = wire({ ctx, memoryDir, stateRoot })
      await writeFile(join(memoryDir, 'project_keep.md'), NOTE({ name: '留', desc: '' }), 'utf8')
      await hygiene.onWrite('project_keep.md')
      const s1 = hygieneCtx(await assembleOnce(handlers, { id: 'sess-keep-1' }))?.text ?? ''
      const s2 = hygieneCtx(await assembleOnce(handlers, { id: 'sess-keep-2' }))?.text ?? ''
      ok(s1.includes('project_keep.md'), '仍坏且未变：第一场新会话有提示')
      ok(s2.includes('project_keep.md'), '仍坏且未变：第二场新会话照常提示（没被误清）')
    }

    // — 内容变了（仍是坏的）/ 文件被删 → 都不提示（卡片不能与磁盘现状不符）—
    {
      const { memoryDir, stateRoot } = await makeLib()
      const { ctx, handlers } = mockCtx()
      const hygiene = wire({ ctx, memoryDir, stateRoot })
      const changed = join(memoryDir, 'project_changed.md')
      const deleted = join(memoryDir, 'project_deleted.md')
      await writeFile(changed, NOTE({ name: '变', desc: '' }), 'utf8')
      await writeFile(deleted, NOTE({ name: '删', desc: '' }), 'utf8')
      await hygiene.onWrite('project_changed.md')
      await hygiene.onWrite('project_deleted.md')
      const baseline = await assembleOnce(handlers, { id: 'sess-chg-before' })
      ok(hygieneCtx(baseline) !== undefined, '改前两份都在 pending（基线）')

      // 外部改内容：仍坏但内容指纹变了；另一个文件被删除。
      await writeFile(changed, '---\nname: 变\ndescription: 外部改写后的新内容\n---\n\n正文\n', 'utf8')
      await unlink(deleted)
      const after = await assembleOnce(handlers, { id: 'sess-chg-after' })
      ok(hygieneCtx(after) === undefined, '外部改了内容 / 删了文件 → 新会话零提示（过期结论移除）', hygieneCtx(after)?.text)
    }
  }

  group('13. N6：规范键 = 目录里实际文件名（大小写敏感卷不误合并；NTFS 同文件不双份/不漏检）')
  {
    applyRuntimeExperimental({ writeHygiene: 1 })
    // 纯解析判据的两个方向。
    ok(resolveDiskName(['Project_A.md', 'project_a.md'], 'Project_A.md') === 'Project_A.md'
      && resolveDiskName(['Project_A.md', 'project_a.md'], 'project_a.md') === 'project_a.md',
      '大小写敏感卷：精确匹配各归各的（两个文件两个规范名）')
    ok(resolveDiskName(['project_a.md'], 'Project_A.md') === 'project_a.md',
      '大小写不敏感卷：两种写法映射到 readdir 返回的实际 casing')
    ok(resolveDiskName(['Project_A.md', 'project_a.md'], 'PROJECT_A.md') === 'PROJECT_A.md',
      '不唯一 / 不存在时不猜（原样返回）')

    // — 模拟大小写敏感卷：同一目录里 Project_A.md 与 project_a.md 两份不同文件 —
    {
      const { memoryDir, stateRoot } = await makeLib()
      const { ctx, handlers } = mockCtx()
      const contentA = '---\nname: 甲\ndescription: 有描述但没有类型\n---\n\n正文\n' // no-type
      const contentB = '---\nname: 甲小\ntype: project\ndescription:\n---\n\n正文\n' // empty-description
      const fake = new Map([['Project_A.md', contentA], ['project_a.md', contentB]])
      const hash = (s) => createHash('sha1').update(s, 'utf8').digest('hex')
      const deps = {
        readEntry: async (_dir, name) => {
          const content = fake.get(name)
          if (content === undefined) return { ok: false, reason: 'unreadable' }
          return { ok: true, content, bytes: Buffer.byteLength(content, 'utf8'), contentHash: hash(content), diskName: name }
        },
      }
      const hygiene = wire({ ctx, memoryDir, stateRoot }, { deps })
      await hygiene.onWrite('Project_A.md')
      await hygiene.onWrite('project_a.md')
      const out = await assembleOnce(handlers, { id: 'sess-case-sensitive' })
      const text = hygieneCtx(out)?.text ?? ''
      ok(text.includes('Project_A.md') && text.includes('project_a.md'),
        '**大小写敏感卷：只差 casing 的两份文件都在 pending / 卡片里（没被误合并）**', text)
      ok(text.includes('type 缺失') && text.includes('description 为空'),
        '两份各自的结论都在（后写没有覆盖前一份）', text)
    }

    // — 模拟大小写不敏感卷：两种 casing 指向同一个实际磁盘名 project_mixed.md —
    {
      const { memoryDir, stateRoot } = await makeLib()
      const { ctx, handlers } = mockCtx()
      let content = '---\nname: 混\ntype: project\ndescription:\n---\n\n正文\n' // empty-description
      const hash = (s) => createHash('sha1').update(s, 'utf8').digest('hex')
      const deps = {
        readEntry: async () => ({
          ok: true, content, bytes: Buffer.byteLength(content, 'utf8'),
          contentHash: hash(content), diskName: 'project_mixed.md',
        }),
      }
      const hygiene = wire({ ctx, memoryDir, stateRoot }, { deps })
      await hygiene.onWrite('Project_Mixed.md')
      content = '---\nname: 混\ndescription: 有描述但没有类型\n---\n\n正文\n' // no-type
      await hygiene.onWrite('project_mixed.md')
      const out = await assembleOnce(handlers, { id: 'sess-case-insensitive' })
      const text = hygieneCtx(out)?.text ?? ''
      ok((text.match(/project_mixed\.md/gi) || []).length === 1, '大小写不敏感卷：同一实际文件只列一份，不产生双份提示', text)
      ok(text.includes('type 缺失') && !text.includes('description 为空'),
        '大小写不敏感卷：最后写入的结论生效（体检没丢、没停在旧结论）', text)
    }

    // — 真实卷（NTFS 时成立）：写 Project_Mixed.md，再用小写路径写同一物理文件 —
    {
      const { memoryDir, stateRoot } = await makeLib()
      const { ctx, handlers } = mockCtx()
      const hygiene = wire({ ctx, memoryDir, stateRoot })
      const actual = 'Project_Mixed.md'
      await writeFile(join(memoryDir, actual), '---\nname: 混\ntype: project\ndescription:\n---\n\n正文\n', 'utf8')
      const caseInsensitive = await readFile(join(memoryDir, 'project_mixed.md'), 'utf8').then(() => true, () => false)
      if (caseInsensitive) {
        await hygiene.onWrite(actual)
        await writeFile(join(memoryDir, 'project_mixed.md'), '---\nname: 混\ndescription: 有描述但没有类型\n---\n\n正文\n', 'utf8')
        await hygiene.onWrite('project_mixed.md')
        const out = await assembleOnce(handlers, { id: 'sess-real-ci' })
        const text = hygieneCtx(out)?.text ?? ''
        ok((text.match(/Project_Mixed\.md/gi) || []).length === 1, '真实大小写不敏感卷：两种 casing 只提示一次', text)
        ok(text.includes('type 缺失') && !text.includes('description 为空'), '真实大小写不敏感卷：最新写入的结论生效', text)
        const ledger = await readHygiene(stateRoot)
        const fileKeys = [...new Set(ledger.issues.filter((i) => i.file.toLowerCase() === 'project_mixed.md').map((i) => i.file))]
        ok(fileKeys.length === 1 && fileKeys[0] === actual, `台账键也用实际磁盘名（同一文件只一种 casing：${j(fileKeys)}）`)
      } else {
        ok(true, '当前卷大小写敏感：真实 NTFS 方向由上面的模拟大小写不敏感卷用例覆盖')
      }
    }
  }

  group('14. N5：同文件并发写入按到达顺序串行；不存在的文件 / 异常不卡死队列')
  {
    applyRuntimeExperimental({ writeHygiene: 1 })
    const { memoryDir, stateRoot } = await makeLib()
    const { ctx, handlers, warnings } = mockCtx()
    const v1 = '---\nname: 竞\ndescription: 有描述但没有类型\n---\n\n正文\n' // no-type
    const v2 = '---\nname: 竞\ntype: project\ndescription:\n---\n\n正文\n' // empty-description
    const file = join(memoryDir, 'project_race.md')
    await writeFile(file, v1, 'utf8')
    let calls = 0
    let releaseFirst
    const gate = new Promise((r) => { releaseFirst = r })
    let signalFirst
    const firstCaptured = new Promise((r) => { signalFirst = r })
    let boomOnce = true
    const deps = {
      readEntry: async (dir, name) => {
        if (name === 'project_boom.md' && boomOnce) {
          boomOnce = false
          throw new Error('模拟 readEntry 异常')
        }
        const snapshot = await readEntryForHygiene(dir, name)
        calls += 1
        if (calls === 1) {
          signalFirst()
          // 第一条链已经拿到 v1 快照，但故意拖住不返回。
          await gate
        }
        return snapshot
      },
    }
    const hygiene = wire({ ctx, memoryDir, stateRoot }, { deps })
    const p1 = hygiene.onWrite('project_race.md')
    await firstCaptured
    await writeFile(file, v2, 'utf8')
    const p2 = hygiene.onWrite('project_race.md')
    releaseFirst()
    await Promise.all([p1, p2])
    const out = await assembleOnce(handlers, { id: 'sess-race' })
    const text = hygieneCtx(out)?.text ?? ''
    ok(text.includes('project_race.md'), '并发写完后该文件仍在 pending')
    ok(text.includes('description 为空'), '**最终 pending 是磁盘最新的 v2 结论**（description 为空）', text)
    ok(!text.includes('type 缺失'), '**旧链 v1 的结论没有覆盖新结论**（没有 type 缺失）', text)
    ok((await readFile(file, 'utf8')) === v2, '磁盘上确实是 v2')

    // 异常不能让队列卡死：第一次抛，第二次同文件应照常处理。
    await writeFile(join(memoryDir, 'project_boom.md'), v1, 'utf8')
    let threw = false
    try { await hygiene.onWrite('project_boom.md') } catch { threw = true }
    ok(threw === false, 'readEntry 抛异常 → onWrite 仍正常 resolve（不把异常抛给宿主）')
    await hygiene.onWrite('project_boom.md')

    // 文件不存在也不能让队列卡死：同一名字接着写好后应照常处理。
    await hygiene.onWrite('project_ghost_queue.md')
    await writeFile(join(memoryDir, 'project_ghost_queue.md'), v1, 'utf8')
    await hygiene.onWrite('project_ghost_queue.md')

    const after = await assembleOnce(handlers, { id: 'sess-queue-alive' })
    const textAfter = hygieneCtx(after)?.text ?? ''
    ok(textAfter.includes('project_boom.md'), '抛过异常的文件之后照常体检并提示（队列没卡死）')
    ok(textAfter.includes('project_ghost_queue.md'), '不存在过的文件写好后照常体检并提示（队列没卡死）')
    ok(warnings.some((w) => w.includes('本步跳过')), '异常走降级日志留痕，不静默吞掉', j(warnings))
  }

  group('15. N8：近似重复扫描有单文件体积上限 + worker 池并发上限（宁可漏报）')
  {
    ok(MAX_DUPLICATE_FILE_BYTES > 0 && MAX_DUPLICATE_FILE_BYTES <= 1024 * 1024,
      `单文件大小上限有界（${MAX_DUPLICATE_FILE_BYTES} 字节）`)
    ok(MAX_DUPLICATE_SCAN_CONCURRENCY >= 2 && MAX_DUPLICATE_SCAN_CONCURRENCY <= 16,
      `读盘并发上限有界（${MAX_DUPLICATE_SCAN_CONCURRENCY}）`)
    const subject = { file: 'project_alpha.md', name: '甲项目', description: '甲项目的部署流程与端口', aliases: [] }

    // 大文件跳过不读：即便它内容会命中 same-name，也不读、不报。
    {
      const readPaths = []
      const bigName = 'project_big.md'
      const smallName = 'project_small.md'
      const smallContent = NOTE({ name: '甲项目', desc: '甲项目的部署流程与端口' })
      const hints = await scanDuplicateHints('/fake/memory', subject, {
        readdir: async () => [bigName, smallName],
        stat: async (p) => ({ isFile: () => true, size: p.includes(bigName) ? MAX_DUPLICATE_FILE_BYTES + 1 : 128 }),
        readFile: async (p) => { readPaths.push(p); return smallContent },
      })
      ok(!readPaths.some((p) => p.includes(bigName)), '**超上限的大文件被 stat 判掉，readFile 一次都没调用（不读全文）**')
      ok(readPaths.some((p) => p.includes(smallName)), '上限内的小文件照常参与扫描')
      ok(hints.length === 1 && hints[0].file === smallName, '大文件宁可漏报，只报小文件', j(hints))
    }

    // 并发：40 份候选，峰值并发不得超过上限，结果仍按候选顺序判定。
    {
      const N = 40
      const names = Array.from({ length: N }, (_, i) => `project_bulk_${i}.md`)
      let active = 0
      let maxActive = 0
      let readCount = 0
      const hints = await scanDuplicateHints('/fake/memory', subject, {
        readdir: async () => names,
        stat: async () => ({ isFile: () => true, size: 128 }),
        readFile: async (p) => {
          active += 1
          readCount += 1
          maxActive = Math.max(maxActive, active)
          await new Promise((r) => setTimeout(r, 5))
          active -= 1
          const name = p.split(/[\\/]/).pop()
          return name === 'project_bulk_7.md'
            ? NOTE({ name: '甲项目', desc: '另一条不相关说明' })
            : NOTE({ name: `其它${name}`, desc: '完全无关的描述文字' })
        },
      })
      ok(readCount === N, `全部候选都扫了（${readCount}/${N}）`)
      ok(maxActive <= MAX_DUPLICATE_SCAN_CONCURRENCY,
        `**并发读盘不超过上限（峰值 ${maxActive} ≤ ${MAX_DUPLICATE_SCAN_CONCURRENCY}）**`)
      ok(maxActive > 1, `确实是池化并发而非退化成全串行（峰值 ${maxActive}）`)
      ok(hints.length === 1 && hints[0].file === 'project_bulk_7.md' && hints[0].reason === 'same-name',
        'worker 池没有改变判据：真重复仍被报出', j(hints))
    }
  }

  group('16. N12：readHygiene 只接受 v===1；未知版本 / 损坏数据不被误标当前版本、也不会被覆盖')
  {
    const dir = await mkdtemp(join(ROOT, 'statever-'))
    const file = join(dir, HYGIENE_FILE_NAME)
    const seed = (raw) => writeFile(file, raw, 'utf8')

    const v2raw = JSON.stringify({
      v: 2,
      updatedAt: 9,
      issues: [{ file: 'a.md', code: 'crlf', firstAt: 1, lastAt: 2, count: 1, action: 'hinted', extraV2: true }],
    }, null, 2)
    await seed(v2raw)
    const r2 = await readHygiene(dir)
    ok(r2.ok === false && r2.v === 2, 'v:2 → ok:false 且 v 如实为 2（不冒充当前版本）', j(r2))
    ok(r2.error === 'unsupported-version' && r2.issues.length === 0, 'v:2 不按 v1 形状解读出条目')
    const w2 = await recordHygiene(dir, [{ file: 'b.md', code: 'no-type', action: 'hinted' }])
    ok(w2.ok === false && typeof w2.error === 'string', 'v:2 时写入放弃并报错', j(w2))
    ok((await readFile(file, 'utf8')) === v2raw, '**v:2 文件逐字节未被覆盖（下次写入没改写成 v1）**')

    const v0raw = JSON.stringify({ v: 0, updatedAt: 1, issues: [] })
    await seed(v0raw)
    const r0 = await readHygiene(dir)
    ok(r0.ok === false && r0.v === 0 && r0.error === 'unsupported-version', 'v:0 → 也不接受', j(r0))
    const w0 = await recordHygiene(dir, [{ file: 'b.md', code: 'no-type', action: 'hinted' }])
    ok(w0.ok === false && (await readFile(file, 'utf8')) === v0raw, 'v:0 文件不被覆盖')

    const badJson = '{ 这不是 JSON'
    await seed(badJson)
    const rc = await readHygiene(dir)
    ok(rc.ok === false && rc.v === 0 && rc.error === 'corrupt', '损坏 JSON → ok:false / corrupt / v:0', j(rc))
    const wc = await recordHygiene(dir, [{ file: 'b.md', code: 'no-type', action: 'hinted' }])
    ok(wc.ok === false && (await readFile(file, 'utf8')) === badJson, '损坏 JSON 也保留原文件不被覆盖')

    await seed(JSON.stringify({ v: 1, updatedAt: 1, issues: 'nope' }))
    const rs = await readHygiene(dir)
    ok(rs.ok === false && rs.error === 'corrupt', 'v:1 但 issues 形状不对 → corrupt', j(rs))

    const v1raw = JSON.stringify({ v: 1, updatedAt: 1, issues: [{ file: 'ok.md', code: 'crlf', firstAt: 1, lastAt: 1, count: 1, action: 'hinted' }] })
    await seed(v1raw)
    const r1 = await readHygiene(dir)
    ok(r1.ok === true && r1.v === HYGIENE_SCHEMA_VERSION && r1.issues.length === 1, '合法 v1 照常接受')
    const w1 = await recordHygiene(dir, [{ file: 'ok2.md', code: 'no-type', action: 'hinted' }])
    const after = JSON.parse(await readFile(file, 'utf8'))
    ok(w1.ok === true && after.v === 1 && after.issues.length === 2, '合法 v1 可继续追加（旧行为不变）')

    const fresh = await mkdtemp(join(ROOT, 'stateempty-'))
    const rm1 = await readHygiene(fresh)
    ok(rm1.ok === true && rm1.v === HYGIENE_SCHEMA_VERSION && rm1.issues.length === 0, '文件不存在 → 空账（ok:true，当前版本）')
  }

  group('17. N10：issue.line 的 frontmatter 行片段不进上下文、不进台账')
  {
    applyRuntimeExperimental({ writeHygiene: 1 })
    const { memoryDir, stateRoot } = await makeLib()
    const { ctx, handlers } = mockCtx()
    const hygiene = wire({ ctx, memoryDir, stateRoot })
    const SECRET = 'frontmatter片段-机密标记-不能被抄走'
    const content = `---\nname: 秘\ntype: project\ndescription: 正常描述\nnote: 结论: ${SECRET}\n---\n\n正文\n`
    await writeFile(join(memoryDir, 'project_yaml.md'), content, 'utf8')
    await hygiene.onWrite('project_yaml.md')
    const raw = await readFile(join(stateRoot, HYGIENE_FILE_NAME), 'utf8')
    ok(raw.includes('yaml-colon'), '台账记了 yaml-colon 问题码')
    ok(!raw.includes(SECRET), '**台账不含 frontmatter 行片段**（recordHygiene 只取 file/code/action）', raw.slice(0, 200))
    const parsed = JSON.parse(raw)
    const keys = new Set(parsed.issues.flatMap((i) => Object.keys(i)))
    ok([...keys].sort().join(',') === 'action,code,count,file,firstAt,lastAt', '台账条目字段集仍固定', [...keys].join(','))
    const out = await assembleOnce(handlers, { id: 'sess-yaml' })
    const text = hygieneCtx(out)?.text ?? ''
    ok(text.includes('project_yaml.md') && /YAML|yaml/.test(text), '提示照常点名与解释 YAML 陷阱', text)
    ok(!text.includes(SECRET), '**上下文不含 frontmatter 行片段**', text)
  }
} finally {
  await rm(ROOT, { recursive: true, force: true }).catch(() => {})
}

console.log(`\n结果：${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
