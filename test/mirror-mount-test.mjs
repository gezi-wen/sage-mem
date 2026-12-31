#!/usr/bin/env node
/** mirror 挂载的卸载竞态断言（3.6.3）：refresh 在等待读设置时被 dispose，恢复后不得再起 watcher/poll/MCP。 */
import { mkdtempSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mountMirror } from '../lib/assembly/mirror-mount.js'
let pass = 0
let fail = 0
const ok = (cond, name, extra = '') => { if (cond) { pass++; console.log('  PASS ' + name) } else { fail++; console.log('  FAIL ' + name + (extra ? ' — ' + extra : '')) } }
const root = mkdtempSync(join(tmpdir(), 'sage-mem-mirror-race-'))
const memoryDir = join(root, 'memory')
const stateRoot = join(root, '.sage-mem')
mkdirSync(memoryDir, { recursive: true })
mkdirSync(stateRoot, { recursive: true })
let resolveRead
let readCalls = 0
const gate = new Promise((r) => { resolveRead = r })
const mirror = mountMirror({}, { memoryDir, stateRoot, readExternal: () => { readCalls += 1; return gate } })
const pending = mirror.refresh()
await new Promise((r) => setImmediate(r))
await mirror.dispose()
resolveRead({ external: { enabled: 1, acceptSubmissions: 0, prefixes: [], tags: [], include: [], exclude: [], port: 45999, pollSeconds: 45 }, diagnostics: [] })
await pending
const st = mirror.status()
ok(st.watcher && st.watcher.ok === false, 'dispose 之后恢复的 refresh 不再启动 watcher', JSON.stringify(st.watcher))
ok(st.endpoint && st.endpoint.listening === false, '也不再启动 MCP 端点', JSON.stringify(st.endpoint))
await mirror.refresh()
ok(readCalls === 1, 'dispose 后再次 refresh 直接返回，不再读设置', String(readCalls))
mirror.dispose()
console.log(`\n结果：${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
