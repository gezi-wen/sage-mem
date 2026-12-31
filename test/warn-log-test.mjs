#!/usr/bin/env node
/** warnLog 的容错出口断言（3.6.3）：logger 取不到 / 取法抛错 / logger.warn 抛错都不能让告警本身炸掉。 */
import { warnLog } from '../lib/memory/util.js'
let pass = 0
let fail = 0
const ok = (cond, name, extra = '') => { if (cond) { pass++; console.log('  PASS ' + name) } else { fail++; console.log('  FAIL ' + name + (extra ? ' — ' + extra : '')) } }
const calls = []
const origWarn = console.warn
console.warn = (...args) => calls.push('console:' + args.join(' '))
try {
  warnLog({ get: (n) => n === 'logger' ? { warn: (m) => calls.push('get:' + m) } : undefined, logger: { warn: (m) => calls.push('prop:' + m) } }, 'one')
  ok(calls.length === 1 && calls[0].startsWith('get:sage-mem: one'), 'ctx.get(logger) 可用时优先走它', calls[0])
  calls.length = 0
  warnLog({ get: () => undefined, logger: { warn: (m) => calls.push('prop:' + m) } }, 'two')
  ok(calls.length === 1 && calls[0].startsWith('prop:sage-mem: two'), 'ctx.get 不可用时回落直接 logger', calls[0])
  calls.length = 0
  const broken = { get: () => { throw new Error('get failed') } }
  Object.defineProperty(broken, 'logger', { get() { throw new Error('cannot get property "logger" without inject') } })
  let thrown = null
  try { warnLog(broken, 'three') } catch (e) { thrown = e }
  ok(thrown === null && calls.length === 1 && calls[0] === 'console:sage-mem: three', '严格 inject 取 logger 抛错时回落 console.warn，不冒泡', String(thrown) + ' / ' + calls.join('|'))
  calls.length = 0
  warnLog({ get: () => ({ warn: () => { throw new Error('logger down') } }) }, 'four')
  ok(calls.length === 1 && calls[0] === 'console:sage-mem: four', 'logger.warn 自己抛错时也回落 console.warn', calls.join('|'))
  calls.length = 0
  warnLog({ get: () => undefined, logger: { warn: (m) => calls.push('with-session:' + m) } }, 'five', 's-9')
  ok(calls.length === 1 && calls[0].includes('(session s-9)'), 'sessionId 后缀保持原样', calls[0])
} finally { console.warn = origWarn }
console.log(`\n结果：${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
