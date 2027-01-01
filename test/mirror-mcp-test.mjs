#!/usr/bin/env node
/**
 * mirror-mcp-test.mjs — 2.25.0 读侧的**只读 MCP 端点**（真起 HTTP，真发 JSON-RPC）。
 *
 * 为什么必须真起服务：这一层的边界全在协议边上 —— 初始化握手、工具清单、通知不回包、
 * 未知方法报什么码、请求体超限怎么办。拿假 req/res 去断言只能证明「我以为的协议」，
 * 而外部 agent 用的是真协议。
 *
 * 覆盖：握手（协议版本回落）/ 通知 / 三个只读工具 / 越界名字 / 未知方法与未知工具 /
 * GET 状态 / 方法不允许 / 坏 JSON / 体过大 / 端口占用 / 停服务后发现文件消失。
 *
 * 用法: node test/mirror-mcp-test.mjs
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMirrorExporter } from '../lib/mirror/export.js'
import { MIRROR_MCP_NAME, resolveExternal } from '../lib/mirror/policy.js'
import { createMirrorMcpServer } from '../lib/mirror/mcp.js'

let pass = 0
let fail = 0
function ok(cond, name, extra) {
  if (cond) { pass++; console.log('  PASS ' + name) }
  else { fail++; console.log('  FAIL ' + name + (extra ? ' — ' + extra : '')) }
}
function group(t) { console.log('== ' + t + ' ==') }

const ROOT = mkdtempSync(join(tmpdir(), 'sage-mem-mcp-'))
const MEM = join(ROOT, 'memory')
const STATE = join(ROOT, '.sage-mem')
mkdirSync(MEM, { recursive: true })
const ctx = { logger: { warn: () => {} } }

const fm = (name, desc, type = 'project', tags = '') => `---\nname: ${name}\ndescription: ${desc}\ntype: ${type}\n${tags}---\n\n# ${name}\n\n正文：${desc}。这段内容用来验检索与读取。\n`
writeFileSync(join(MEM, 'project_alpha.md'), fm('项目甲', '遥感数据预处理流程', 'project'))
writeFileSync(join(MEM, 'reference_beta.md'), fm('参考乙', '瓦片服务的性能笔记', 'reference'))
writeFileSync(join(MEM, 'user_secret.md'), fm('用户私密', '这段绝不该出现在端点里', 'user'))

const exporter = createMirrorExporter({ ctx, memoryDir: MEM, stateRoot: STATE })
const external = resolveExternal({ enabled: 1 }, {}).external
await exporter.run(external)

const mcp = createMirrorMcpServer({ ctx, exporter })
const started = await mcp.start(0)
const URL_BASE = `http://127.0.0.1:${started.port}/mcp`

/** 发一条 JSON-RPC。返回 {status, json}（json 可能是 null：无回包）。 */
let BASE = URL_BASE
async function rpc(body, init = {}) {
  const res = await fetch(BASE, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
    ...init,
  })
  const text = await res.text()
  let json = null
  try { json = text === '' ? null : JSON.parse(text) } catch { json = null }
  return { status: res.status, json, text }
}

/** 原始 HTTP 请求：能精确控制 Host / Origin / content-type（fetch 会改写 Host，测不了这些边界）。 */
function rawHttp(port, { method = 'GET', path = '/mcp', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method, setHost: false, headers }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let json = null
        try { json = text === '' ? null : JSON.parse(text) } catch { json = null }
        resolve({ status: res.statusCode, headers: res.headers, text, json })
      })
    })
    req.on('error', reject)
    if (body !== null) req.write(body)
    req.end()
  })
}

/** 调一个工具，返回解析后的 payload（工具返回的是 text，里面是 JSON 或全文）。 */
async function callTool(name, args, id = 1) {
  const r = await rpc({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })
  const result = r.json?.result
  const text = result?.content?.[0]?.text ?? ''
  let payload = null
  try { payload = JSON.parse(text) } catch { payload = null }
  return { r, result, text, payload }
}

// ── 1. 起服务 ───────────────────────────────────────────────────────
group('1. 起服务：绑回环、报告端口、写发现文件')
{
  ok(started.listening === true, '端点起来了', started.error)
  ok(started.port > 0, `拿到真实端口（${started.port}）`)
  ok(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/.test(started.url), '地址是 127.0.0.1 形式', started.url)
  const discovery = JSON.parse(readFileSync(join(STATE, 'mirror', MIRROR_MCP_NAME), 'utf8'))
  ok(discovery.url === started.url, '发现文件里的地址与运行状态一致')
  ok(discovery.readOnly === true && discovery.tools.join(',') === 'memory_search,memory_read,memory_list,memory_submit', '发现文件写明「对主库只读」与四个工具（含提交口）', discovery.tools.join(','))
  ok(discovery.acceptsSubmissions === false, '发现文件的 acceptsSubmissions 按实际开关写（没接 intake 时不是硬编码 true）', JSON.stringify(discovery))
}

// ── 2. 握手 ─────────────────────────────────────────────────────────
group('2. initialize：协议版本、能力、instructions')
{
  const r = await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test' } } })
  ok(r.json?.result?.protocolVersion === '2025-06-18', '客户端报的受支持版本被原样接受')
  ok(r.json?.result?.capabilities?.tools !== undefined, '声明有 tools 能力')
  ok(/sage-mem/.test(r.json?.result?.serverInfo?.name ?? ''), 'serverInfo.name 带 sage-mem', JSON.stringify(r.json?.result?.serverInfo))
  const instr = r.json?.result?.instructions ?? ''
  ok(instr.includes('只能**读**') && instr.includes('memory_submit'), 'instructions 说明「读为主 + 可提交到队列」')
  ok(instr.includes('memory_read') && instr.includes('memory_search'), 'instructions 点出了工具名（不用等调工具才知道）')
  const unknown = await rpc({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '1999-01-01' } })
  ok(unknown.json?.result?.protocolVersion === '2025-06-18', '不认识的版本回落到最新受支持版本', unknown.json?.result?.protocolVersion)
}

// ── 3. 通知与 ping ──────────────────────────────────────────────────
group('3. 通知不回包、ping 回空对象')
{
  const n = await rpc({ jsonrpc: '2.0', method: 'notifications/initialized' })
  ok(n.status === 202 && n.text === '', 'notifications/initialized 收到 202 且没有回包', `${n.status} ${n.text}`)
  const p = await rpc({ jsonrpc: '2.0', id: 3, method: 'ping' })
  ok(p.json?.result && JSON.stringify(p.json.result) === '{}', 'ping 回 {}')
}

// ── 4. tools/list ───────────────────────────────────────────────────
group('4. tools/list：四个工具、都有入参 schema')
{
  const r = await rpc({ jsonrpc: '2.0', id: 4, method: 'tools/list' })
  const tools = r.json?.result?.tools ?? []
  ok(tools.length === 4, `四个工具（实际 ${tools.length}）`)
  ok(tools.map((t) => t.name).sort().join(',') === 'memory_list,memory_read,memory_search,memory_submit', '名字就是那四个')
  ok(tools.every((t) => t.inputSchema && t.inputSchema.type === 'object'), '每个工具都带 object 入参 schema')
  ok(tools.filter((t) => t.name !== 'memory_submit').every((t) => typeof t.description === 'string' && t.description.includes('只读')), '三个读工具的说明都写了只读')
  ok(tools.find((t) => t.name === 'memory_submit').description.includes('不会直接写入'), '提交工具明说不会直接写入记忆库')
}

// ── 5. memory_list ──────────────────────────────────────────────────
group('5. memory_list：只列副本里的条目')
{
  const { payload, result } = await callTool('memory_list', {}, 5)
  ok(Array.isArray(payload?.entries), '返回 entries 数组', result?.content?.[0]?.text)
  ok(payload.entries.length === 2, `只有两条（user_* 没被导出，实际 ${payload?.entries?.length}）`, JSON.stringify(payload?.entries?.map((e) => e.name)))
  ok(payload.entries.every((e) => e.name.endsWith('.md')), '条目都是 .md 名字')
  ok(!JSON.stringify(payload).includes('user_secret'), '列表里没有 user_*')
  ok(!JSON.stringify(payload).includes(STATE) && !JSON.stringify(payload).includes(ROOT), '不泄露任何绝对路径')
}

// ── 6. memory_search ────────────────────────────────────────────────
group('6. memory_search：词面检索、只给 name 与片段')
{
  const { payload } = await callTool('memory_search', { query: '遥感数据预处理' }, 6)
  ok(payload?.corpus === 2, `语料是 2 条（实际 ${payload?.corpus}）`)
  ok(Array.isArray(payload?.hits) && payload.hits.length >= 1, '至少命中一条')
  ok(payload.hits[0].name === 'project_alpha.md', '命中的是讲遥感的那条', JSON.stringify(payload.hits?.[0]?.name))
  ok(typeof payload.hits[0].snippet === 'string' && payload.hits[0].snippet.length > 0, '带片段')
  ok(!JSON.stringify(payload).includes(ROOT), '结果里没有绝对路径')
  const english = await callTool('memory_search', { query: 'zzz-none-zzz' }, 7)
  ok(english.payload?.hits?.length === 0, '搜不到时给空数组（不是报错）')
  const empty = await callTool('memory_search', { query: '   ' }, 8)
  ok(empty.result?.isError === true, '空 query 被拒（isError）')
  const limited = await callTool('memory_search', { query: '笔记', limit: 1 }, 9)
  ok((limited.payload?.hits ?? []).length <= 1, 'limit 生效')
}

// ── 7. memory_read ──────────────────────────────────────────────────
group('7. memory_read：读副本全文，越界名字一律拒')
{
  const good = await callTool('memory_read', { name: 'project_alpha.md' }, 10)
  ok(good.text.includes('遥感数据预处理流程'), '读得到正文')
  ok(good.text.startsWith('---'), '返回的是完整文件（含 frontmatter）')
  const missing = await callTool('memory_read', { name: 'project_genuinely_missing.md' }, 11)
  ok(missing.result?.isError === true && /副本里没有/.test(missing.text), '不存在的条目标 isError 并说明')
  const secret = await callTool('memory_read', { name: 'user_secret.md' }, 12)
  ok(secret.result?.isError === true, '主库里有、副本里没有的条目读不到（不会越级去读主库）')
  ok(!secret.text.includes('绝不该出现'), '拒绝的时候不把内容回显出来')
  const traversal = await callTool('memory_read', { name: '../memory/project_alpha.md' }, 13)
  ok(traversal.result?.isError === true, '带路径的名字被拒')
  const dotfile = await callTool('memory_read', { name: '.state.json' }, 14)
  ok(dotfile.result?.isError === true, '点文件被拒')
}

// ── 8. 错误面 ───────────────────────────────────────────────────────
group('8. 错误面：未知工具箱 / 未知方法 / 坏 JSON / 方法不允许')
{
  const unknownTool = await callTool('memory_write', { name: 'x.md' }, 15)
  ok(unknownTool.r.json?.error?.code === -32602, '未知工具 → -32602（连一个写工具的名字都不认）', JSON.stringify(unknownTool.r.json?.error))
  const unknownMethod = await rpc({ jsonrpc: '2.0', id: 16, method: 'resources/list' })
  ok(unknownMethod.json?.error?.code === -32601, '未知方法 → -32601')
  const badJson = await rpc('{ not json')
  ok(badJson.json?.error?.code === -32700, '坏 JSON → -32700')
  const put = await fetch(URL_BASE, { method: 'PUT', body: 'x' })
  ok(put.status === 405, 'PUT → 405（没有写入口）', String(put.status))
  const get = await fetch(URL_BASE)
  const status = await get.json().catch(() => null)
  ok(get.status === 200 && status?.readOnly === true, 'GET 回一份只读状态')
  ok(!JSON.stringify(status).includes('遥感数据预处理流程'), 'GET 的状态里没有记忆正文')
  const emptyBatch = await rpc([])
  ok(emptyBatch.status === 400 && emptyBatch.json?.error?.code === -32600 && emptyBatch.json?.id === null, '空 batch [] → -32600 Invalid Request（不是 202）', `${emptyBatch.status} ${emptyBatch.text}`)
  const mixedBatch = await rpc([
    { jsonrpc: '2.0', id: 30, method: 'ping' },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
  ])
  ok(mixedBatch.status === 200 && Array.isArray(mixedBatch.json) && mixedBatch.json.length === 1 && mixedBatch.json[0].id === 30, '非空 batch 照常只回有 id 的条目（通知不回包）', `${mixedBatch.status} ${mixedBatch.text}`)
  const noteBatch = await rpc([{ jsonrpc: '2.0', method: 'notifications/initialized' }])
  ok(noteBatch.status === 202 && noteBatch.text === '', '全是通知的 batch 仍回 202 无包（行为不变）', `${noteBatch.status} ${noteBatch.text}`)
}

// ── 8b. 传输边界：Host / Origin / content-type ─────────────────────
group('8b. Host 只认回环实际端口、Origin 只认本机同源、POST 只收 JSON')
{
  const port = started.port
  const pingBody = JSON.stringify({ jsonrpc: '2.0', id: 100, method: 'ping' })
  const postHeaders = (host, extra = {}) => {
    const h = { 'content-type': 'application/json', 'content-length': Buffer.byteLength(pingBody), ...extra }
    if (host !== undefined) h.host = host
    return h
  }
  const good = await rawHttp(port, { method: 'POST', headers: postHeaders(`127.0.0.1:${port}`), body: pingBody })
  ok(good.status === 200 && good.json?.result !== undefined, '合法 Host + application/json 正常应答', `${good.status} ${good.text.slice(0, 80)}`)

  // 缺失 Host：HTTP/1.1 解析器会先回 400（空体）；若到达处理器则 403。两种都是拒绝且不泄露内部信息。
  const missingHost = await rawHttp(port, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(pingBody) },
    body: pingBody,
  })
  ok((missingHost.status === 400 || missingHost.status === 403) && missingHost.text.trim() === (missingHost.status === 400 ? '' : '{"error":"Forbidden"}'), '缺失 Host → 被拒（400 空体或 403 通用拒绝）', `${missingHost.status} ${missingHost.text}`)
  ok(!missingHost.text.includes(String(port)) && !missingHost.text.includes('127.0.0.1') && !missingHost.text.includes('localhost'), '缺失 Host 的拒绝体不泄露内部主机/端口', missingHost.text)

  for (const [name, host] of [
    ['外部域名 Host', `evil.example:${port}`],
    ['错误端口 Host', `127.0.0.1:${port + 1}`],
    ['缺端口 Host', '127.0.0.1'],
    ['带路径的 Host', `127.0.0.1:${port}/evil`],
    ['userinfo 伪装的 Host', `127.0.0.1:${port}@evil.example`],
  ]) {
    const r = await rawHttp(port, { method: 'POST', headers: postHeaders(host), body: pingBody })
    ok(r.status === 403 && r.json?.error === 'Forbidden', `${name} → 403`, `${r.status} ${r.text}`)
    ok(!r.text.includes(String(port)) && !r.text.includes('127.0.0.1') && !r.text.includes('localhost'), `${name} 的拒绝体不泄露内部主机/端口`, r.text)
  }

  for (const [name, host, origin] of [
    ['127.0.0.1 同源', `127.0.0.1:${port}`, `http://127.0.0.1:${port}`],
    ['localhost 同源', `localhost:${port}`, `http://localhost:${port}`],
    ['回环别名同端口', `127.0.0.1:${port}`, `http://localhost:${port}`],
  ]) {
    const r = await rawHttp(port, { method: 'POST', headers: postHeaders(host, { origin }), body: pingBody })
    ok(r.status === 200 && r.json?.result !== undefined, `${name}：Origin ${origin} 放行`, `${r.status} ${r.text.slice(0, 80)}`)
  }

  for (const [name, origin] of [
    ['null Origin', 'null'],
    ['其他站点 Origin', 'http://evil.example'],
    ['其他端口 Origin', `http://127.0.0.1:${port + 1}`],
    ['https 同主机 Origin', `https://127.0.0.1:${port}`],
    ['带路径的 Origin', `http://127.0.0.1:${port}/evil`],
  ]) {
    const r = await rawHttp(port, { method: 'POST', headers: postHeaders(`127.0.0.1:${port}`, { origin }), body: pingBody })
    ok(r.status === 403 && r.json?.error === 'Forbidden', `${name} → 403`, `${r.status} ${r.text.slice(0, 120)}`)
  }

  // 无 Origin 的非浏览器客户端放行（原始 HTTP 不带 Origin）
  ok(good.status === 200, '无 Origin 的客户端放行')
  const getBadOrigin = await rawHttp(port, { method: 'GET', headers: { host: `127.0.0.1:${port}`, origin: 'http://evil.example' } })
  ok(getBadOrigin.status === 403, 'GET 带其他站点 Origin 也被拒', String(getBadOrigin.status))
  const getBadHost = await rawHttp(port, { method: 'GET', headers: { host: `evil.example:${port}` } })
  ok(getBadHost.status === 403, 'GET 带非法 Host 也被拒', String(getBadHost.status))
  const getGoodOrigin = await rawHttp(port, { method: 'GET', headers: { host: `localhost:${port}`, origin: `http://localhost:${port}` } })
  ok(getGoodOrigin.status === 200 && getGoodOrigin.json?.name === 'sage-mem-mirror' && getGoodOrigin.json?.readOnly === true, 'GET 合法本机 Host/Origin 仍返回状态页', String(getGoodOrigin.status))
  ok(getGoodOrigin.json?.acceptsSubmissions === false && /归并队列/.test(getGoodOrigin.json?.readOnlyNote ?? ''), 'GET 说明 readOnly 的范围，并在没有 intake 时 acceptsSubmissions=false', JSON.stringify(getGoodOrigin.json))

  const formPing = await rawHttp(port, {
    method: 'POST',
    headers: { host: `127.0.0.1:${port}`, 'content-type': 'text/plain', 'content-length': Buffer.byteLength(pingBody) },
    body: pingBody,
  })
  ok(formPing.status === 415 && formPing.json?.error?.code === -32600, 'POST text/plain → 415（不是 200/202）', `${formPing.status} ${formPing.text}`)
  const noTypePing = await rawHttp(port, {
    method: 'POST',
    headers: { host: `127.0.0.1:${port}`, 'content-length': Buffer.byteLength(pingBody) },
    body: pingBody,
  })
  ok(noTypePing.status === 415, 'POST 缺 content-type → 415', `${noTypePing.status} ${noTypePing.text}`)
  const charsetPing = await rawHttp(port, {
    method: 'POST',
    headers: { host: `127.0.0.1:${port}`, 'content-type': 'Application/JSON; Charset=UTF-8', 'content-length': Buffer.byteLength(pingBody) },
    body: pingBody,
  })
  ok(charsetPing.status === 200 && charsetPing.json?.result !== undefined, 'content-type 大小写不敏感且允许 charset 参数', `${charsetPing.status} ${charsetPing.text.slice(0, 80)}`)
}

// ── 9. 体过大 ───────────────────────────────────────────────────────
group('9. 请求体上限 1 MB')
{
  const huge = await rpc(JSON.stringify({ jsonrpc: '2.0', id: 17, method: 'ping', pad: 'x'.repeat(1100 * 1024) })).catch((e) => ({ status: 0, json: null, text: String(e) }))
  ok(huge.status === 413, `超限请求回 413（实际 ${huge.status}）`, huge.text?.slice(0, 80))
  // 服务仍然可用 —— 超限请求不该把端点带下水。
  const after = await rpc({ jsonrpc: '2.0', id: 18, method: 'ping' })
  ok(after.json?.result !== undefined, '超限之后端点照常应答')
}

// ── 10. 端口占用、并发启动、keep-alive 下停服务 ────────────────────
group('10. 端口被占用时报错、并发 start 单飞、keep-alive 不挂住 stop、停服务后发现文件消失')
{
  const second = createMirrorMcpServer({ ctx, exporter })
  const busy = await second.start(started.port)
  ok(busy.listening === false, '同一个端口再起一个 → 不起')
  ok(/占用/.test(busy.error), '说明是端口被占用', busy.error)
  ok(second.status().listening === false && second.status().port === 0, 'EADDRINUSE 后实例状态是未监听', JSON.stringify(second.status()))
  await second.stop()

  // 并发 start：两次调用共用同一次启动尝试，只监听一个端口（不会双监听/覆盖 server）。
  const lifeRoot = join(ROOT, '.life')
  const lifeExporter = createMirrorExporter({ ctx, memoryDir: MEM, stateRoot: lifeRoot })
  await lifeExporter.run(external)
  const single = createMirrorMcpServer({ ctx, exporter: lifeExporter })
  const [s1, s2] = await Promise.all([single.start(0), single.start(0)])
  ok(s1.listening === true && s2.listening === true && s1.port === s2.port && s1.port > 0, '并发 start(0) 共享同一次启动，两个调用拿到同一个端口', JSON.stringify([s1, s2]))
  ok(single.status().listening === true && single.status().port === s1.port, '并发启动后 status 只报告这一个 server', JSON.stringify(single.status()))

  // keep-alive 连接还开着时 stop 不能被挂住（closeAllConnections）。
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 })
  const kaStatus = await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: s1.port, path: '/mcp', method: 'GET', agent }, (res) => {
      res.resume()
      res.on('end', () => resolve(res.statusCode))
    })
    req.on('error', reject)
    req.end()
  })
  ok(kaStatus === 200, 'keep-alive GET 正常返回状态页', String(kaStatus))
  const stoppedRace = await Promise.race([
    single.stop().then((s) => ({ kind: 'stopped', s })),
    new Promise((resolve) => setTimeout(() => resolve({ kind: 'timeout' }), 1500)),
  ])
  ok(stoppedRace.kind === 'stopped' && stoppedRace.s.listening === false, 'keep-alive 连接未关闭时 stop() 仍在 1.5s 内返回', JSON.stringify(stoppedRace))
  agent.destroy()

  // 停掉后原端口能重新绑定 → 没有残留的监听 server。
  const rebind = createMirrorMcpServer({ ctx, exporter: lifeExporter })
  const rebound = await rebind.start(s1.port)
  ok(rebound.listening === true && rebound.port === s1.port, 'stop 后同一端口可重新绑定（没有残留 server）', JSON.stringify(rebound))
  await rebind.stop()

  // start 与 stop 交错：都不悬挂，最终未监听。
  const racer = createMirrorMcpServer({ ctx, exporter: lifeExporter })
  const startP = racer.start(0)
  const stopP = racer.stop()
  const raced = await Promise.race([
    Promise.all([startP, stopP]).then(([a, b]) => ({ kind: 'settled', a, b })),
    new Promise((resolve) => setTimeout(() => resolve({ kind: 'timeout' }), 1500)),
  ])
  ok(raced.kind === 'settled' && racer.status().listening === false && raced.b.listening === false, 'start/stop 立即交错：两个 promise 都落定且最终未监听', JSON.stringify(raced))

  // stop 进行中再 start：等 stop 收尾后重新启动，不被旧 stop 关掉。
  const restarter = createMirrorMcpServer({ ctx, exporter: lifeExporter })
  await restarter.start(0)
  const stopP2 = restarter.stop()
  const startP2 = restarter.start(0)
  const [stopped2, startedAgain] = await Promise.all([stopP2, startP2])
  ok(stopped2.listening === false && startedAgain?.listening === true && restarter.status().listening === true, 'stop 进行中再 start：等 stop 收尾后重新监听（不悬挂、不误关新 server）', JSON.stringify({ stopped2, startedAgain, now: restarter.status() }))
  await restarter.stop()

  const stopped = await mcp.stop()
  ok(stopped.listening === false, '停服务后状态是未监听')
  ok(!existsSync(join(STATE, 'mirror', MIRROR_MCP_NAME)), '停服务后删掉了发现文件（外部 agent 据此知道不可用）')
  const dead = await fetch(URL_BASE).then(() => 'answered').catch(() => 'refused')
  ok(dead === 'refused', '停服务后端口不再应答')

  // EADDRINUSE 的失败实例没有残留：端口空出来后同一个实例能重试成功。
  const retried = await second.start(started.port)
  ok(retried.listening === true && retried.port === started.port, '端口占用失败被清理干净，端口空出后同一实例可重试成功', JSON.stringify(retried))
  await second.stop()
}


// ── 11. memory_submit 的开关三态（2.26.1 补：这三条以前从没被断言过）──────
group('11. memory_submit：没有 intake / 开关关着 / 开关打开')
{
  const { createIntakeStore } = await import('../lib/intake/store.js')
  const subRoot = mkdtempSync(join(tmpdir(), 'sage-mem-mcp-submit-'))
  const store = createIntakeStore({ ctx, stateRoot: subRoot })
  const valid = { kind: 'new', source: 'claude-code', name: 'project_sub', description: '一条外来提交', type: 'project', body: '# 正文\n\n来自别的 agent。' }

  // ① 服务器没拿到 intake：直接拒（旧构造方式 / 只读部署）
  const bare = createMirrorMcpServer({ ctx, exporter })
  const bareStarted = await bare.start(0)
  const savedBase = BASE
  BASE = `http://127.0.0.1:${bareStarted.port}/mcp`
  const bareGet = await fetch(BASE).then((r) => r.json())
  ok(bareGet.acceptsSubmissions === false, '没有 intake 依赖时 GET acceptsSubmissions=false', JSON.stringify(bareGet))
  const noIntake = await callTool('memory_submit', valid, 200)
  ok(noIntake.result?.isError === true, '没有 intake 依赖时提交被拒（不是静默成功）', noIntake.text)
  await bare.stop()

  // ② 开关关着：拒，并且队列里一条都没有
  const gated = createMirrorMcpServer({ ctx, exporter, intake: { store, acceptSubmissions: () => false } })
  const gatedStarted = await gated.start(0)
  BASE = `http://127.0.0.1:${gatedStarted.port}/mcp`
  const gatedGet = await fetch(BASE).then((r) => r.json())
  ok(gatedGet.acceptsSubmissions === false && gatedGet.readOnly === true && /归并队列/.test(gatedGet.readOnlyNote ?? ''), '开关关着时 GET acceptsSubmissions=false 且保留 readOnly 语义说明', JSON.stringify(gatedGet))
  const closed = await callTool('memory_submit', valid, 201)
  ok(closed.result?.isError === true, 'acceptSubmissions=0 时提交被拒', closed.text)
  ok((await store.listPending()).length === 0, '关着时队列里没有留下任何东西')

  // ③ 开关打开：落进 pending，并且**没有**写主库
  const open = createMirrorMcpServer({ ctx, exporter, intake: { store, acceptSubmissions: () => true } })
  const openStarted = await open.start(0)
  BASE = `http://127.0.0.1:${openStarted.port}/mcp`
  const openGet = await fetch(BASE).then((r) => r.json())
  ok(openGet.acceptsSubmissions === true, '开关打开时 GET acceptsSubmissions=true（现读现用）', JSON.stringify(openGet))

  // text/plain / 缺 content-type 的提交必须 415，且队列里一条都不进。
  const openPort = openStarted.port
  const submitBody = JSON.stringify({ jsonrpc: '2.0', id: 204, method: 'tools/call', params: { name: 'memory_submit', arguments: valid } })
  const plain = await rawHttp(openPort, {
    method: 'POST',
    headers: { host: `127.0.0.1:${openPort}`, 'content-type': 'text/plain', 'content-length': Buffer.byteLength(submitBody) },
    body: submitBody,
  })
  ok(plain.status === 415 && plain.json?.error?.code === -32600, 'POST text/plain 的 memory_submit → 415（不执行 JSON-RPC）', `${plain.status} ${plain.text.slice(0, 120)}`)
  ok((await store.listPending()).length === 0, 'text/plain 的提交没有写进 intake')
  const noType = await rawHttp(openPort, {
    method: 'POST',
    headers: { host: `127.0.0.1:${openPort}`, 'content-length': Buffer.byteLength(submitBody) },
    body: submitBody,
  })
  ok(noType.status === 415, 'POST 缺 content-type 的 memory_submit → 415', `${noType.status} ${noType.text.slice(0, 120)}`)
  ok((await store.listPending()).length === 0, '缺 content-type 的提交没有写进 intake')

  const accepted = await callTool('memory_submit', valid, 202)
  const payload = accepted.payload
  ok(accepted.result?.isError !== true && payload?.ok === true, '打开时提交成功', accepted.text)
  ok(typeof payload?.id === 'string' && payload.status === 'pending', '回执带 id 与 pending 状态', JSON.stringify(payload))
  const pending = await store.listPending()
  ok(pending.length === 1 && pending[0].name === 'project_sub', '队列里出现了这条提交', String(pending.length))
  ok(!existsSync(join(MEM, 'project_sub.md')), '主库侧一个文件都没多（提交不写主库）')

  // ④ 开关打开但参数非法：入口就拒，队列不增
  const bad = await callTool('memory_submit', { ...valid, type: 'user', name: 'user_x' }, 203)
  ok(bad.result?.isError === true, 'type=user 被入口拒（开关打开也一样）', bad.text)
  ok((await store.listPending()).length === 1, '被拒的那条没进队列')

  await open.stop()
  BASE = savedBase
  rmSync(subRoot, { recursive: true, force: true })
}

console.log('')
console.log(`结果：${pass} passed, ${fail} failed`)
try { rmSync(ROOT, { recursive: true, force: true }) } catch { /* Windows 句柄 */ }
process.exit(fail ? 1 : 0)
