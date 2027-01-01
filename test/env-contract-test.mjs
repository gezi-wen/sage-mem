#!/usr/bin/env node
/**
 * env-contract-test.mjs — 守卫契约 §5（**环境变量那 8 行**）（2026-10-16 建，1.0.0）
 *
 * 为什么需要它：契约 §5 逐行写着「这个变量默认是 X、夹在 lo–hi」。做完「保证 ↔ 断言」
 * 绑定才发现，台账里关于这些变量的断言**只覆盖了一半**：
 *   - 「默认值」那半边，有几条（`MAX_RESULTS 默认 10`、`不设环境变量时默认 60 KB`）；
 *   - 「**范围 / 越界夹取**」那半边 —— **一条都没有**。
 *     `config.js` 的 `envInt()` 收敛在 `test/` 里零次被直接调用；
 *     `client-render-test.mjs` 那两条「范围是 1–30 / 0–365」测的是**设置页控件的属性**，
 *     不是 host 侧的收敛 —— 契约说是「照抄 host clamp」，断言抄的其实是界面文案。
 *   - `SAGE_MEM_DIR` 的**字面默认值**（`~/.sage-mem/memory`）也没人看着：所有套件里
 *     这个常量都被 `SAGE_MEM_DIR` 指到了临时目录，等于**拿被覆写过的值自证**。
 *
 * 一条没被断言碰过的承诺，和没有这条承诺是一样的 —— 所以这里把它补上，而不是降级。
 *
 * ⚠️ **所有取值都在干净子进程里读**。本套件自己就跑在 `run.mjs` 的沙箱环境里
 * （`SAGE_MEM_DIR` 等一概被设过），**直接继承环境会把「默认值」测成「沙箱值」** ——
 * 那正是这个项目栽过的那种「测了一个长得像它的东西」。所以每个断言前先清空
 * 全部 `SAGE_MEM_*`，再按需注入。
 *
 * 用法: node test/env-contract-test.mjs
 */
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'

let pass = 0
let fail = 0
function ok(cond, name, extra) {
  if (cond) { pass++; console.log('  PASS ' + name) }
  else { fail++; console.log('  FAIL ' + name + (extra ? ' — ' + extra : '')) }
}
function group(t) { console.log('== ' + t + ' ==') }

const HERE = fileURLToPath(new URL('.', import.meta.url))
const CONFIG_PATH = join(HERE, '..', 'lib', 'memory', 'config.js')
const CONFIG = pathToFileURL(CONFIG_PATH).href
const INDEX = join(HERE, '..', 'lib', 'index.js')

/** 契约 §5 的原始数字（两边都要对得上：改一边忘另一边就红）。 */
const SPEC = {
  MAX_RESULTS: { env: 'SAGE_MEM_MAX_RESULTS', dflt: 10, lo: 1, hi: 30 },
  MAX_CHARS_PER_FILE: { env: 'SAGE_MEM_MAX_CHARS', dflt: 1500, lo: 200, hi: 20000 },
  MAX_BASELINE: { env: 'SAGE_MEM_MAX_BASELINE', dflt: 8, lo: 1, hi: 50 },
  MAX_SESSION_BYTES: { env: 'SAGE_MEM_MAX_SESSION_BYTES', dflt: 60 * 1024, lo: 4096, hi: 512 * 1024 },
  STALE_DAYS: { env: 'SAGE_MEM_STALE_DAYS', dflt: 1, lo: 0, hi: 365 },
}

/**
 * 子进程要打回来的常量名单（`readConfig` 里的那段子进程代码与第 0 组的前置断言共用这一份）。
 * 抽出来是为了让「打回来了几个」可断言 —— 名单在两边各写一遍，就又会变回「看起来验了」。
 */
const KEPT = ['MEMORY_DIR', 'STATE_ROOT', 'SESSIONS_ROOT', 'MAX_RESULTS', 'MAX_CHARS_PER_FILE',
  'MAX_BASELINE', 'MAX_SESSION_BYTES', 'STALE_DAYS', 'STATUS_RESERVE', 'CONTENT_BUDGET']

/**
 * 起一个**干净**子进程加载 `config.js`，把常量原样打回来。
 * `overrides` 里给的值会在清空之后注入（所以 `{ SAGE_MEM_MAX_RESULTS: '' }` 是合法的空值场景）。
 */
function readConfig(overrides = {}, extraEnv = {}) {
  const env = { ...process.env, ...extraEnv }
  for (const k of Object.keys(env)) if (k.startsWith('SAGE_MEM_')) delete env[k]
  // 沙箱残留的两个也可能影响派生值，一并清掉再由 overrides 决定
  delete env.DSH_HOME
  // 2.1.11（Q04）：状态根现在会在**启动时**读 `<状态根>/settings.json`。默认状态根挂在
  // home 下，而开发机上真的可能有一份面板保存过的 settings.json —— 不隔离 home 的话，
  // 这组「默认值」断言的其实是**开发机自己的设置**（测试被环境配置污染）。显式给了
  // HOME/USERPROFILE 的场景（下面第 4 组）照旧用调用方给的。
  if (!('HOME' in overrides) && !('USERPROFILE' in overrides) && !extraEnv.HOME && !extraEnv.USERPROFILE) {
    env.HOME = join(sandbox, 'isolated-home')
    env.USERPROFILE = env.HOME
  }
  Object.assign(env, overrides)
  if (extraEnv.DSH_HOME) env.DSH_HOME = extraEnv.DSH_HOME

  const code = `
    const c = await import(${JSON.stringify(CONFIG)})
    const out = {}
    for (const k of ${JSON.stringify(KEPT)}) {
      out[k] = c[k]
    }
    console.log('@@' + JSON.stringify(out))
  `
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8', env })
  const line = `${r.stdout ?? ''}`.split('\n').find((l) => l.startsWith('@@'))
  if (!line) throw new Error(`子进程没打出配置：${r.stderr || r.stdout || '(空)'}`)
  return JSON.parse(line.slice(2))
}

const sandbox = mkdtempSync(join(tmpdir(), 'sage-mem-env-'))
const fakeHome = join(sandbox, 'home')

group('0. 前置：能在一个干净子进程里读到配置')
{
  let base = null
  try { base = readConfig() } catch (e) { ok(false, '子进程能加载 lib/memory/config.js 并打印常量', e.message) }
  if (base) {
    // 原先这里是 `ok(true, '子进程能加载 lib/memory/config.js 并打印常量')` —— 走到这一行
    // 本身就等于「加载成功」，所以它一个字都没验（恒真）。改成数**打回来了几个常量**：
    // 少一个（模块里没导出 / 拼错名）JSON 里就没有那个键，这句当场红。
    const missingKeys = KEPT.filter((k) => base[k] === undefined)
    ok(missingKeys.length === 0,
      `子进程打回全部 ${KEPT.length} 个常量（缺：${missingKeys.join(', ') || '无'}）`)
    ok(base.MAX_SESSION_BYTES > 0 && base.MEMORY_DIR.length > 0,
      '打回来的是一份像样的配置（不是空对象）')
    // 反向对照：本进程明明带着沙箱的 SAGE_MEM_DIR，但子进程读到的不该是它。
    ok(base.MEMORY_DIR !== process.env.SAGE_MEM_DIR,
      '【反向对照】默认值确实来自「清空环境」的子进程，不是继承本套件的沙箱值',
      `沙箱 ${process.env.SAGE_MEM_DIR} / 子进程 ${base.MEMORY_DIR}`)
  }
}

group('1. 五个上限的默认值与契约 §5 逐项相等')
{
  const base = readConfig()
  for (const [key, spec] of Object.entries(SPEC)) {
    ok(base[key] === spec.dflt, `${spec.env} 默认 ${spec.dflt}（实际 ${base[key]}）`)
  }
}

group('2. 越界夹取 —— 契约说「夹在 lo–hi」，两个方向都要验')
{
  for (const [key, spec] of Object.entries(SPEC)) {
    const low = readConfig({ [spec.env]: String(spec.lo - 1) })[key]
    const high = readConfig({ [spec.env]: String(spec.hi + 1) })[key]
    ok(low === spec.lo, `${spec.env} 低于下限 → 夹到 ${spec.lo}（实际 ${low}）`)
    ok(high === spec.hi, `${spec.env} 高于上限 → 夹到 ${spec.hi}（实际 ${high}）`)
  }
  // 区间内部的值必须原样穿过（否则上面两条可以靠「永远返回边界」蒙过去）
  const inside = readConfig({ SAGE_MEM_MAX_RESULTS: '17' }).MAX_RESULTS
  ok(inside === 17, '【反向对照】区间内的值原样穿过（17 → 17）')
  // 小数点四舍五入，与 lib/index.js 的 clampInt 同一套语义
  const rounded = readConfig({ SAGE_MEM_MAX_RESULTS: '7.6' }).MAX_RESULTS
  ok(rounded === 8, '小数按四舍五入收敛（7.6 → 8）', `实际 ${rounded}`)
}

group('3. 非法值回落默认，不报错')
{
  const base = readConfig()
  // 这条是纯空格的根因：`Number('   ')` 是 0 而不是 NaN，所以不 trim 的话
  // 『非法』会被当成『用户填了 0』→ 夹到下限。2026-10-16 修（config.js 的 envInt）。
  ok(Number('   ') === 0, '前置：`Number("   ")` 确实是 0（纯空格曾被静默夹到下限的根因）')
  for (const bad of ['abc', '', '   ']) {
    const v = readConfig({ SAGE_MEM_MAX_RESULTS: bad }).MAX_RESULTS
    ok(v === SPEC.MAX_RESULTS.dflt,
      `\`SAGE_MEM_MAX_RESULTS=${JSON.stringify(bad)}\` → 回落 ${SPEC.MAX_RESULTS.dflt}（实际 ${v}）`)
  }
  ok(readConfig({ SAGE_MEM_MAX_SESSION_BYTES: 'NaN' }).MAX_SESSION_BYTES === base.MAX_SESSION_BYTES,
    '非数字不炸、回落默认（NaN）')
}

group('4. 目录的默认值与派生规则')
{
  const clean = readConfig({}, { HOME: fakeHome, USERPROFILE: fakeHome })
  // Windows 的 homedir() 走 USERPROFILE，POSIX 走 HOME —— 两个都指到同一个临时 home。
  ok(clean.MEMORY_DIR.replaceAll('\\', '/').endsWith('/.sage-mem/memory'),
    'SAGE_MEM_DIR 缺省时是 <home>/.sage-mem/memory',
    clean.MEMORY_DIR)
  ok(clean.MEMORY_DIR.replaceAll('\\', '/').startsWith(fakeHome.replaceAll('\\', '/')),
    '而且确实挂在 home 下（不是硬编码的某个绝对路径）', clean.MEMORY_DIR)
  ok(clean.STATE_ROOT.replaceAll('\\', '/').endsWith('/.sage-mem'),
    'SAGE_MEM_STATE_DIR 缺省时是「记忆目录的上一层」+ /.sage-mem', clean.STATE_ROOT)

  const custom = readConfig({ SAGE_MEM_DIR: join(sandbox, 'my-memory') })
  ok(custom.MEMORY_DIR === join(sandbox, 'my-memory'), 'SAGE_MEM_DIR 覆写生效')
  ok(custom.STATE_ROOT === join(sandbox, '.sage-mem'),
    '状态根跟着记忆目录走（覆写记忆目录后派生到它的上一层）', custom.STATE_ROOT)

  const explicit = readConfig({ SAGE_MEM_DIR: join(sandbox, 'm2'), SAGE_MEM_STATE_DIR: join(sandbox, 's2') })
  ok(explicit.STATE_ROOT === join(sandbox, 's2'), '显式 SAGE_MEM_STATE_DIR 压过派生值')
}

group('5. 60 KiB 怎么拆成两本账（总预算 = 正文池 + 状态卡预留）')
{
  const base = readConfig()
  ok(base.STATUS_RESERVE === 3072,
    '默认 61440 的 5% = 3072，落在 [1 KiB, 4 KiB] 内（实际 ' + base.STATUS_RESERVE + '）')
  ok(base.CONTENT_BUDGET === base.MAX_SESSION_BYTES - base.STATUS_RESERVE,
    '正文池 = 总预算 − 状态卡预留（两本账相加不超总上限）')
  // 下限方向：小总预算时 5% 不够 1 KiB，被抬到 1024
  const small = readConfig({ SAGE_MEM_MAX_SESSION_BYTES: '5120' })
  ok(small.STATUS_RESERVE === 1024 && small.CONTENT_BUDGET === 4096,
    '总预算 5120 → 预留被抬到下限 1024、正文池 4096（与 inject-test 的 4 KB 夹具同源）',
    `预留 ${small.STATUS_RESERVE} / 正文池 ${small.CONTENT_BUDGET}`)
  // 上限方向：大总预算时 5% 超过 4 KiB，被压到 4096
  const big = readConfig({ SAGE_MEM_MAX_SESSION_BYTES: String(512 * 1024) })
  ok(big.STATUS_RESERVE === 4096 && big.CONTENT_BUDGET === 512 * 1024 - 4096,
    '总预算 512 KB → 预留被压到上限 4096',
    `预留 ${big.STATUS_RESERVE} / 正文池 ${big.CONTENT_BUDGET}`)
}

group('6. SAGE_MEM_TASK_ID（环境变量优先，否则回落会话 id）')
{
  // 这条分支写在 `lib/recall/injector.js` 里、没有导出，所以用**源码级**断言钉住写法 ——
  // 与 observe-test 的源码级断言、write-gate-wiring 组 7 是同一手法。
  // ⚠️ 1.2.0 把注入链从 `lib/index.js` 搬进 `lib/recall/`：守卫的**目标文件跟着搬**，
  // 判据本身没被删 —— 删守卫等于把真保护一起删掉。
  const INJECTOR = new URL('../lib/recall/injector.js', import.meta.url)
  const src = readFileSync(INJECTOR, 'utf8')
  ok(/process\.env\.SAGE_MEM_TASK_ID\s*\|\|\s*session\?\.id\s*\|\|\s*''/.test(src),
    '任务 id 的取值是「环境变量 → 会话 id → 空串」这条链',
    '没匹配到 process.env.SAGE_MEM_TASK_ID || session?.id || \'\'')
  ok(!/SAGE_MEM_TASK_ID/.test(readFileSync(CONFIG_PATH, 'utf8')),
    'config.js 不管任务 id（它的作用域是每次 step，不是模块常量）')
  // 只在**取值那一行**里判：注释里可以解释「为什么不许用查询文本」，那是说明不是实现。
  const exprLine = src.split('\n').find((l) => l.includes('process.env.SAGE_MEM_TASK_ID')) || ''
  ok(!/query|question|prompt/i.test(exprLine),
    '【不变量】作用域不许由查询文本决定（那句话是模型或用户写的，不该决定去读哪个目录）', exprLine.trim())
}

group('7. 反向对照：判据确实会因为真变化而变红')
{
  const a = readConfig()
  const b = readConfig({ SAGE_MEM_MAX_RESULTS: '3', SAGE_MEM_STALE_DAYS: '0' })
  ok(a.MAX_RESULTS !== b.MAX_RESULTS && a.STALE_DAYS !== b.STALE_DAYS,
    '【反向对照】改了环境变量，读回来的值确实跟着变',
    `${a.MAX_RESULTS}→${b.MAX_RESULTS} / ${a.STALE_DAYS}→${b.STALE_DAYS}`)
  const ghost = spawnSync(process.execPath, ['--input-type=module', '-e',
    `import(${JSON.stringify(CONFIG)}).then((c) => console.log('@@' + c.THIS_EXPORT_DOES_NOT_EXIST))`],
  { encoding: 'utf8', env: { ...process.env } })
  ok(`${ghost.stdout ?? ''}`.includes('@@undefined'),
    '【反向对照】不存在的导出读到 undefined（证明读的是真模块，不是被桩住的）')
}

// ═══ 8. createRuntimeConfig：显式 env/overrides 的多套配置（审计阶段 3，免子进程） ═══
group('8. createRuntimeConfig：两套 env + overrides 在同一进程内各自成立、互不污染')
{
  const cfg = await import(CONFIG)
  ok(typeof cfg.createRuntimeConfig === 'function', 'config.js 导出 createRuntimeConfig')
  if (typeof cfg.createRuntimeConfig !== 'function') {
    // 没有新 API 时下面的断言会因 TypeError 中断整套；这里显式记红并跳过。
    ok(false, '跳过第 8 组：createRuntimeConfig 不存在')
  } else {
    const envBefore = JSON.stringify(Object.entries(process.env).sort())
    const topBefore = JSON.stringify({
      MEMORY_DIR: cfg.MEMORY_DIR, STATE_ROOT: cfg.STATE_ROOT, SESSIONS_ROOT: cfg.SESSIONS_ROOT,
      MAX_RESULTS: cfg.MAX_RESULTS, MAX_SESSION_BYTES: cfg.MAX_SESSION_BYTES,
      RESERVED_FILES: [...cfg.RESERVED_FILES].sort(),
    })

    const homeA = join(sandbox, 'rt-home-a')
    const memA = join(sandbox, 'rt-env-mem-a')
    const stateA = join(sandbox, 'rt-env-state-a')
    const ovMemA = join(sandbox, 'rt-ov-mem-a')
    const ovStateA = join(sandbox, 'rt-ov-state-a')
    const ovSessA = join(sandbox, 'rt-ov-sessions-a')
    const dshA = join(sandbox, 'rt-dsh-a')
    const homeB = join(sandbox, 'rt-home-b')
    const memB = join(sandbox, 'rt-mem-b')
    const stateB = join(sandbox, 'rt-state-b')
    const dshB = join(sandbox, 'rt-dsh-b')
    for (const d of [ovStateA, stateB, homeA, homeB]) mkdirSync(d, { recursive: true })

    // A：settings.json 与 env 都给了 maxResults/maxChars → settings 赢；其余三项只给 env → env 赢。
    writeFileSync(join(ovStateA, 'settings.json'), JSON.stringify({ limits: { maxResults: 3, maxChars: 500 } }), 'utf8')
    writeFileSync(join(ovStateA, 'reserved.json'), JSON.stringify(['custom-a.md', 'bad name.txt', 'x.MD']), 'utf8')
    // B：只给 settings 的 maxBaseline；maxResults 给 env；其余走内置默认；reserved 只属于 B。
    writeFileSync(join(stateB, 'settings.json'), JSON.stringify({ limits: { maxBaseline: 2 } }), 'utf8')
    writeFileSync(join(stateB, 'reserved.json'), JSON.stringify(['custom-b.md']), 'utf8')

    const envA = {
      HOME: homeA, USERPROFILE: homeA,
      SAGE_MEM_DIR: memA, SAGE_MEM_STATE_DIR: stateA, DSH_HOME: dshA,
      SAGE_MEM_MAX_RESULTS: '5', SAGE_MEM_MAX_CHARS: '900', SAGE_MEM_MAX_BASELINE: '4',
      SAGE_MEM_MAX_SESSION_BYTES: '81920', SAGE_MEM_STALE_DAYS: '7',
    }
    const envB = {
      HOME: homeB, USERPROFILE: homeB,
      SAGE_MEM_DIR: memB, SAGE_MEM_STATE_DIR: stateB, DSH_HOME: dshB,
      SAGE_MEM_MAX_RESULTS: '9',
    }
    const a = cfg.createRuntimeConfig({ env: envA, overrides: { memoryDir: ovMemA, stateRoot: ovStateA, sessionsRoot: ovSessA, home: homeA } })
    const b = cfg.createRuntimeConfig({ env: envB, overrides: { home: homeB } })

    // 目录：overrides > env > 默认
    ok(a.memoryDir === ovMemA && a.stateRoot === ovStateA && a.sessionsRoot === ovSessA,
      'A：memoryDir/stateRoot/sessionsRoot 都取 overrides（压过 env 的 SAGE_MEM_DIR/SAGE_MEM_STATE_DIR/DSH_HOME）',
      JSON.stringify({ memoryDir: a.memoryDir, stateRoot: a.stateRoot, sessionsRoot: a.sessionsRoot }))
    ok(a.PATHS.memoryDir === ovMemA && a.PATHS.stateRoot === ovStateA && a.PATHS.sessionsRoot === ovSessA,
      'A：PATHS 与目录字段同源', JSON.stringify(a.PATHS))
    ok(b.memoryDir === memB && b.stateRoot === stateB && b.sessionsRoot === join(dshB, 'sessions'),
      'B：未给目录 overrides → memoryDir 取 SAGE_MEM_DIR、stateRoot 取 SAGE_MEM_STATE_DIR、sessionsRoot 由 DSH_HOME 派生',
      JSON.stringify({ memoryDir: b.memoryDir, stateRoot: b.stateRoot, sessionsRoot: b.sessionsRoot }))
    ok(b.PATHS.memoryDir === memB && b.PATHS.stateRoot === stateB && b.PATHS.sessionsRoot === b.sessionsRoot,
      'B：PATHS 与本实例目录字段一致')

    // 五项上限：settings.json > env > 内置默认
    ok(a.MAX_RESULTS === 3 && a.MAX_CHARS_PER_FILE === 500,
      'A：[settings.json] maxResults=3 / maxChars=500 压过 env 的 5 / 900',
      `${a.MAX_RESULTS} / ${a.MAX_CHARS_PER_FILE}`)
    ok(a.MAX_BASELINE === 4 && a.MAX_SESSION_BYTES === 81920 && a.STALE_DAYS === 7,
      'A：settings 未覆盖的三项走 env（4 / 81920 / 7）',
      `${a.MAX_BASELINE} / ${a.MAX_SESSION_BYTES} / ${a.STALE_DAYS}`)
    ok(a.STATUS_RESERVE === 4096 && a.CONTENT_BUDGET === 81920 - 4096,
      'A：派生预算跟随本实例的 MAX_SESSION_BYTES（81920 → 预留 4096 / 正文 77824）',
      `${a.STATUS_RESERVE} / ${a.CONTENT_BUDGET}`)
    ok(b.MAX_RESULTS === 9 && b.MAX_BASELINE === 2,
      'B：maxResults 取 env 9、maxBaseline 取 settings 2（均不是 A 的值）',
      `${b.MAX_RESULTS} / ${b.MAX_BASELINE}`)
    ok(b.MAX_CHARS_PER_FILE === 1500 && b.MAX_SESSION_BYTES === 61440 && b.STALE_DAYS === 1,
      'B：未在 settings/env 出现的三项回落内置默认（1500 / 61440 / 1）',
      `${b.MAX_CHARS_PER_FILE} / ${b.MAX_SESSION_BYTES} / ${b.STALE_DAYS}`)
    ok(b.STATUS_RESERVE === 3072 && b.CONTENT_BUDGET === 61440 - 3072,
      'B：派生预算按 B 的默认 60 KiB 算（3072 / 58368），不是 A 的 81920 那套',
      `${b.STATUS_RESERVE} / ${b.CONTENT_BUDGET}`)
    ok(a.STARTUP_LIMITS.limits.maxResults === 3 && b.STARTUP_LIMITS.limits.maxResults === 9,
      'STARTUP_LIMITS 也是各实例各自的一份')
    ok(Array.isArray(a.STARTUP_LIMIT_DIAGNOSTICS) && a.STARTUP_LIMIT_DIAGNOSTICS.length === 0,
      'A：settings/env 均合法 → 无诊断（不串入 B 的或别的）', JSON.stringify(a.STARTUP_LIMIT_DIAGNOSTICS))

    // reserved.json 从各自 stateRoot 读，互不污染
    ok(a.RESERVED_FILES.has('memory.md') && a.RESERVED_FILES.has('session-log.md') && a.RESERVED_FILES.has('custom-a.md') && a.RESERVED_FILES.has('x.md'),
      'A：RESERVED_FILES = 结构保留名 + A 的 reserved.json（小写、过滤非法名）', JSON.stringify([...a.RESERVED_FILES]))
    ok(!a.RESERVED_FILES.has('custom-b.md'), 'A：不含 B 的 reserved.json 条目')
    ok(b.RESERVED_FILES.has('custom-b.md') && !b.RESERVED_FILES.has('custom-a.md'),
      'B：只含自己的 reserved.json 条目，不含 A 的', JSON.stringify([...b.RESERVED_FILES]))
    ok(JSON.stringify(a.readExtraReserved()) === JSON.stringify(['custom-a.md', 'x.md']),
      'A.readExtraReserved() 读的是 A 的 stateRoot（custom-a.md / x.md）', JSON.stringify(a.readExtraReserved()))
    ok(JSON.stringify(b.readExtraReserved()) === JSON.stringify(['custom-b.md']),
      'B.readExtraReserved() 读的是 B 的 stateRoot（custom-b.md）', JSON.stringify(b.readExtraReserved()))
    ok(a.readSettingsFileSync().file === join(ovStateA, 'settings.json') && a.readSettingsFileSync().data?.limits?.maxResults === 3,
      'A.readSettingsFileSync() 绑定 A 的 stateRoot', a.readSettingsFileSync().file)
    ok(b.readSettingsFileSync().file === join(stateB, 'settings.json') && b.readSettingsFileSync().data?.limits?.maxBaseline === 2,
      'B.readSettingsFileSync() 绑定 B 的 stateRoot', b.readSettingsFileSync().file)

    // resolveStateRoot：等价路径仍认作本实例默认目录；别的目录照旧派生
    const sep = process.platform === 'win32' ? '\\' : '/'
    const variantsA = [ovMemA + sep, ovMemA + sep + '.']
    if (process.platform === 'win32') variantsA.push(ovMemA.replaceAll('\\', '/') + '/', ovMemA.toUpperCase())
    for (const v of variantsA) {
      ok(a.resolveStateRoot(v) === ovStateA,
        `A：等价路径 ${JSON.stringify(v)} 仍走 A 的 stateRoot（overrides.stateRoot）`, a.resolveStateRoot(v))
    }
    const variantsB = [memB + sep, memB + sep + '.']
    if (process.platform === 'win32') variantsB.push(memB.replaceAll('\\', '/') + '/', memB.toUpperCase())
    for (const v of variantsB) {
      ok(b.resolveStateRoot(v) === stateB,
        `B：等价路径 ${JSON.stringify(v)} 仍走 B 的 SAGE_MEM_STATE_DIR`, b.resolveStateRoot(v))
    }
    const otherA = join(sandbox, 'rt-other-a', 'memory')
    const otherB = join(sandbox, 'rt-other-b', 'memory')
    ok(a.resolveStateRoot(otherA) === join(dirname(otherA), '.sage-mem'),
      '【反向对照】A：不同的 memoryDir 仍派生 dirname(memoryDir)/.sage-mem', a.resolveStateRoot(otherA))
    ok(b.resolveStateRoot(otherB) === join(dirname(otherB), '.sage-mem'),
      '【反向对照】B：不同的 memoryDir 仍派生 dirname(memoryDir)/.sage-mem', b.resolveStateRoot(otherB))
    ok(b.resolveStateRoot(otherB) !== b.resolveStateRoot(memB),
      '【反向对照】B：派生值确实不同于默认记忆目录的覆写值（不是恒返回 stateB）')

    // resolvePaths：默认取本实例；显式别的目录时状态跟着派生、sessions 仍取本实例
    ok(JSON.stringify(a.resolvePaths()) === JSON.stringify(a.PATHS), 'A.resolvePaths() 缺省 = 本实例 PATHS')
    ok(JSON.stringify(b.resolvePaths({ memoryDir: otherB })) === JSON.stringify({ memoryDir: otherB, stateRoot: join(dirname(otherB), '.sage-mem'), sessionsRoot: join(dshB, 'sessions') }),
      'B.resolvePaths({memoryDir: 别的})：状态根派生，sessionsRoot 仍取 B 的', JSON.stringify(b.resolvePaths({ memoryDir: otherB })))
    ok(b.resolvePaths({ sessionsRoot: '' }).sessionsRoot === '' && b.resolvePaths().sessionsRoot === join(dshB, 'sessions'),
      'resolvePaths 的显式空串 sessionsRoot 仍被尊重（沿用旧语义）')
    ok(b.resolvePaths({ stateRoot: join(sandbox, 'rt-explicit-state') }).stateRoot === join(sandbox, 'rt-explicit-state'),
      'resolvePaths 显式 stateRoot 优先于派生')

    // 互不污染 + 没有偷改 process.env / 顶层默认实例
    ok(JSON.stringify(Object.entries(process.env).sort()) === envBefore,
      '【反向对照】两套配置的创建与查询全程没有改动 process.env')
    const topAfter = JSON.stringify({
      MEMORY_DIR: cfg.MEMORY_DIR, STATE_ROOT: cfg.STATE_ROOT, SESSIONS_ROOT: cfg.SESSIONS_ROOT,
      MAX_RESULTS: cfg.MAX_RESULTS, MAX_SESSION_BYTES: cfg.MAX_SESSION_BYTES,
      RESERVED_FILES: [...cfg.RESERVED_FILES].sort(),
    })
    ok(topAfter === topBefore, '默认实例的顶层常量未被 A/B 的创建改变')
    ok(a.RESERVED_FILES !== b.RESERVED_FILES && a.RESERVED_FILES !== cfg.RESERVED_FILES,
      '每个运行时配置持有自己的 RESERVED_FILES Set（不是共享同一个对象）')
  }
}

group('8b. 【反向对照】显式 env 的覆盖确实生效，不是仍读全局 process.env')
{
  const cfg = await import(CONFIG)
  if (typeof cfg.createRuntimeConfig !== 'function') {
    ok(false, '跳过第 8b 组：createRuntimeConfig 不存在')
  } else {
    const keys = ['SAGE_MEM_DIR', 'SAGE_MEM_STATE_DIR', 'DSH_HOME', 'SAGE_MEM_MAX_RESULTS']
    const saved = Object.fromEntries(keys.map((k) => [k, { had: Object.prototype.hasOwnProperty.call(process.env, k), value: process.env[k] }]))
    const poisonState = join(sandbox, 'rt-poison-state')
    mkdirSync(poisonState, { recursive: true })
    writeFileSync(join(poisonState, 'settings.json'), JSON.stringify({ limits: { maxResults: 29 } }), 'utf8')
    try {
      process.env.SAGE_MEM_DIR = join(sandbox, 'rt-poison-mem')
      process.env.SAGE_MEM_STATE_DIR = poisonState
      process.env.DSH_HOME = join(sandbox, 'rt-poison-dsh')
      process.env.SAGE_MEM_MAX_RESULTS = '29'

      const memC = join(sandbox, 'rt-reverse-mem-c')
      const dshC = join(sandbox, 'rt-reverse-dsh-c')
      const c = cfg.createRuntimeConfig({ env: { SAGE_MEM_DIR: memC, DSH_HOME: dshC, SAGE_MEM_MAX_RESULTS: '13' } })
      ok(c.memoryDir === memC && c.memoryDir !== process.env.SAGE_MEM_DIR,
        '显式 env 的 SAGE_MEM_DIR 生效，且不是进程全局的毒值', `${c.memoryDir}`)
      ok(c.stateRoot === join(dirname(memC), '.sage-mem') && c.stateRoot !== poisonState,
        '显式 env 未设 SAGE_MEM_STATE_DIR → 派生；没有偷用进程全局的毒状态根', c.stateRoot)
      ok(c.sessionsRoot === join(dshC, 'sessions') && c.sessionsRoot !== join(process.env.DSH_HOME, 'sessions'),
        '显式 env 的 DSH_HOME 生效，且不是进程全局的毒值', c.sessionsRoot)
      ok(c.MAX_RESULTS === 13 && c.MAX_RESULTS !== 29,
        '显式 env 的 SAGE_MEM_MAX_RESULTS=13 生效，且没有偷读全局的 29', `实际 ${c.MAX_RESULTS}`)

      // 连全局的 settings.json / 环境变量一个都不该漏进显式 env 的实例：空 env + home overrides 应回落默认。
      const homeD = join(sandbox, 'rt-reverse-home')
      const d = cfg.createRuntimeConfig({ env: {}, overrides: { home: homeD } })
      ok(d.memoryDir === join(homeD, '.sage-mem', 'memory') && d.stateRoot === join(dirname(join(homeD, '.sage-mem', 'memory')), '.sage-mem'),
        '显式 env 为空 + overrides.home → 目录落在给定的 home 下，状态根按既有规则从 dirname(memoryDir) 派生（不读全局 SAGE_MEM_DIR / SAGE_MEM_STATE_DIR）',
        JSON.stringify({ memoryDir: d.memoryDir, stateRoot: d.stateRoot }))
      ok(d.sessionsRoot === '', '显式 env 无 DSH_HOME、无 sessions override → sessionsRoot 为空串（不读全局 DSH_HOME）', d.sessionsRoot)
      ok(d.MAX_RESULTS === 10,
        '显式 env 为空 → 上限取内置默认 10（既不读全局 env 的 29，也不读全局状态根里 settings.json 的 29）', `实际 ${d.MAX_RESULTS}`)
      ok(d.MAX_BASELINE === 8 && d.MAX_CHARS_PER_FILE === 1500 && d.MAX_SESSION_BYTES === 61440 && d.STALE_DAYS === 1,
        '其余四项同样回落内置默认')
      ok(d.readExtraReserved().length === 0, '显式 env 的 reserved.json 只从它自己的 stateRoot 读（不读毒状态根）')
    } finally {
      for (const k of keys) {
        const s = saved[k]
        if (s.had) process.env[k] = s.value
        else delete process.env[k]
      }
    }
    ok(keys.every((k) => process.env[k] === saved[k].value && Object.prototype.hasOwnProperty.call(process.env, k) === saved[k].had),
      '【反向对照】本组设置的全局 process.env 毒值已全部还原')
  }
}

rmSync(sandbox, { recursive: true, force: true })

console.log('')
console.log(`结果：${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
