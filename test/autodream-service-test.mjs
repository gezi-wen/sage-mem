#!/usr/bin/env node
/**
 * autodream 服务解析断言（3.6.1）。
 *
 * DSH 0.4.1 的 Cordis 对未声明 `inject` 的实例，直接读 `ctx.timer` 会抛
 * `cannot get property "timer" without inject`。`AutodreamEngine.svc()` 先走 `ctx.get()`，
 * 再回落直接属性；后者必须挡住这个异常，让 `start()` 退回全局定时器，而不是把整个
 * autodream 挂在初始化。
 *
 * 用法: node test/autodream-service-test.mjs
 */
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const { AutodreamEngine } = await import('../lib/autodream/engine.js')

let pass = 0
let fail = 0
const ok = (cond, name, extra = '') => {
  if (cond) { pass++; console.log(`  PASS ${name}`) }
  else { fail++; console.log(`  FAIL ${name}${extra ? ' — ' + extra : ''}`) }
}

const root = await mkdtemp(join(tmpdir(), 'sage-mem-ad-svc-'))
const makeEngine = (ctx) => new AutodreamEngine(ctx, { memoryDir: join(root, 'memory'), sessionsRoot: '' })
const baseLogger = { warn: () => {}, error: () => {}, info: () => {}, debug: () => {} }

console.log('== 1. svc：ctx.get 优先，属性回落被保护 ==')
{
  const fakeTimer = { interval: () => () => {}, timeout: () => () => {} }
  const e1 = makeEngine({ get: (n) => (n === 'timer' ? fakeTimer : undefined), timer: { interval: 'wrong' }, logger: baseLogger })
  ok(e1.svc('timer') === fakeTimer, 'ctx.get 返回服务时优先用它，不看直接属性')

  const direct = { interval: () => () => {} }
  const e2 = makeEngine({ get: () => undefined, timer: direct, logger: baseLogger })
  ok(e2.svc('timer') === direct, 'ctx.get 返回 undefined 时回落直接属性')

  const ctxThrow = { get: () => undefined, logger: baseLogger }
  Object.defineProperty(ctxThrow, 'timer', {
    configurable: true,
    get() { throw new Error('cannot get property "timer" without inject') },
  })
  const e3 = makeEngine(ctxThrow)
  let got
  let thrown = null
  try { got = e3.svc('timer') } catch (err) { thrown = err }
  ok(thrown === null && got === undefined,
    '0.4.1 严格 inject：属性 getter 抛错时 svc 返回 undefined（不抛）', String(thrown?.message ?? got))

  const e4 = makeEngine({ get: () => { throw new Error('probe exploded') }, logger: baseLogger })
  let getThrown = null
  try { e4.svc('llm') } catch (err) { getThrown = err }
  ok(getThrown !== null && /probe exploded/.test(getThrown.message),
    'ctx.get 自身抛错仍向上冒（由 mountAutodream 捕获降级、host-facts 契约不变）')
}

console.log('== 2. start：严格 inject 下退回全局定时器，不抛 ==')
{
  const ctx = { get: () => undefined, logger: baseLogger }
  Object.defineProperty(ctx, 'timer', {
    configurable: true,
    get() { throw new Error('cannot get property "timer" without inject') },
  })
  const engine = makeEngine(ctx)
  engine.releaseLock = async () => {}
  let thrown = null
  try { engine.start() } catch (err) { thrown = err }
  ok(thrown === null, 'start() 不因 timer 属性抛错而失败', String(thrown?.message ?? ''))
  ok(engine.disposers.length === 2, '退回全局 setInterval + setTimeout，两条 disposer 都登记了', String(engine.disposers.length))
  let disposed = null
  try { engine.dispose() } catch (err) { disposed = err }
  ok(disposed === null && engine.disposers.length === 0, 'dispose() 能清掉全局定时器', String(disposed?.message ?? ''))
}

console.log('== 3. start：宿主 timer 助手可用时仍优先用它 ==')
{
  const calls = []
  const fakeTimer = {
    interval(fn, ms) { calls.push(['interval', ms]); return () => calls.push(['clearInterval']) },
    timeout(fn, ms) { calls.push(['timeout', ms]); return () => calls.push(['clearTimeout']) },
  }
  const engine = makeEngine({ get: (n) => (n === 'timer' ? fakeTimer : undefined), logger: baseLogger })
  engine.releaseLock = async () => {}
  engine.start()
  ok(calls.some((c) => c[0] === 'interval') && calls.some((c) => c[0] === 'timeout'),
    'start() 注册了 interval 与 timeout', JSON.stringify(calls))
  engine.dispose()
  ok(calls.some((c) => c[0] === 'clearInterval') && calls.some((c) => c[0] === 'clearTimeout'),
    'dispose() 调用两条 disposer', JSON.stringify(calls))
}

console.log(`\n结果：${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
