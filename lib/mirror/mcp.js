/**
 * mirror 层 —— 只读 MCP 端点（127.0.0.1，JSON-RPC 2.0 over HTTP）。
 *
 * 这里只做三件事：起一个回环口的 HTTP 服务、把 JSON-RPC 分派到三个只读工具、把「端点开着」
 * 这件事写进副本目录的 `mcp.json`（外部 agent 靠它发现地址）。
 *
 * 四条不许动的边界：
 *   1. **只绑 127.0.0.1** —— 不提供跨机器访问。真要跨机器，走 SSH 端口转发，别在这里开口子。
 *   2. **只读副本** —— 一切正文来自 `exporter`，本文件不 import 主库扫描，也不写主库。
 *   3. **不返回绝对路径** —— 工具面只给 `name`。记忆是「看不见的底座」：能引用，不能顺着路径去改。
 *   4. **没有写工具** —— 连一个都没有；写侧属于 2.26.0 的 `intake/` + 归并器。
 *
 * ⚠️ 无状态：不维持 session，不校验 `Mcp-Session-Id`。客户端每次带完整请求即可 ——
 * 这套端点的消费者是同一台机器上的 IDE agent，多一层会话状态只会多一种「连不上」的原因。
 */
import { createServer } from 'node:http'
import { unlink } from 'node:fs/promises'
import { buildStats, queryTermsOf, scoreDoc, termFreq, tokenize } from '../memory/bm25.js'
import { stripFrontmatterBlock } from '../memory/frontmatter.js'
import { warnLog, writeFileAtomic } from '../memory/util.js'
import { MIRROR_MCP_NAME, isMirrorReadableName } from './policy.js'
import { validateSubmission } from '../intake/policy.js'
import { currentVersion } from '../shared/version.js'

/** 认识且愿意应答的协议版本（按新到旧）。客户端报别的 → 回落最新一个。 */
const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05']
const PROTOCOL_FALLBACK = PROTOCOL_VERSIONS[0]

/** 请求体上限。三个工具的参数加起来不该接近这个数；超了就是走错门了。 */
const MAX_BODY_BYTES = 1024 * 1024

/** 片段长度上限（字符）。 */
const SNIPPET_MAX = 280

/**
 * 工具注册表：工具定义与 handler 在**同一次** `registerTool(def, handler)` 里登记。
 * `tools/list`、`tools/call` 与发现文件都从这一份表读 —— 不会出现「列得出来却调不到」
 * 或「调得到却没列出来」的两张表。
 */
function createToolRegistry() {
  /** @type {Map<string, {def: object, handler: Function}>} */
  const tools = new Map()
  return {
    registerTool(def, handler) {
      if (!def || typeof def.name !== 'string' || def.name === '') throw new TypeError('registerTool: def.name 必填')
      if (typeof handler !== 'function') throw new TypeError(`registerTool: ${def.name} 缺少 handler`)
      if (tools.has(def.name)) throw new Error(`registerTool: 工具 ${def.name} 重复注册`)
      tools.set(def.name, { def, handler })
    },
    /** 已注册的工具名（按注册顺序）—— 发现文件与 tools/list 同序。 */
    names() {
      return [...tools.keys()]
    },
    /** tools/list 的返回：逐项浅拷贝定义，调用方改不到注册表里的那一份。 */
    definitions() {
      return [...tools.values()].map(({ def }) => ({ ...def }))
    },
    /** tools/call 的 handler；没登记 → undefined（未知工具走 -32602）。 */
    handlerOf(name) {
      return tools.get(name)?.handler
    },
  }
}

const INSTRUCTIONS = [
  '这是一个记忆库端点：默认只能**读**（读的是主记忆库按白名单导出的副本）。',
  '可用工具：memory_list（有哪些）/ memory_search（按关键词找）/ memory_read（读全文）/ memory_submit（提交一条记忆或修改建议）。',
  '引用某条记忆时请带上它的 name（如 project_xxx.md），不要假设文件路径 —— 这里不提供路径。',
  '',
  '## 什么时候该用（这三条比工具说明更重要）',
  '- **开工前先看一眼**：接手一个项目或一段不熟悉的上下文时，先 `memory_list` 或 `memory_search` 项目名，比从零猜快得多。',
  '- **听到专有名词先搜**：用户提到某个项目名、模块名、历史决定时，先 `memory_search` 这个词 —— 库里可能已经有当初为什么那样定的记录。',
  '- **结论落定后再提交**：发现自己确认了一条可复用的结论（约定、坑、为什么这么选），用 `memory_submit` 提交；**不要**把过程流水、半成品猜测、或用户没同意的方案提交上来。',
  '- 库里没有的，就说没有。**不要**根据文件名编内容。',
  '',
  '## memory_submit 的格式',
  '- 提交**不会**直接写入用户的记忆库：它进入归并队列，由用户逐条批准。',
  '- kind=new：必填 source / name / description / type / body；type 只能是 project 或 reference，且 name 要以对应的 project_ / reference_ 开头。正文不要自带 frontmatter。',
  '- kind=patch：必填 source / name / changes / suggested；name 是**现有条目**的名字（不带 .md）。patch 永远不会自动写入，用户只会看到一份建议。',
  '- 体积上限：正文 32 KB，整条 64 KB。格式不对会被当场拒绝（isError 里写明原因）。',
  '- source 是你的**声明**（如 claude-code），不是凭证。',
].join('\n')

/** 正文 → 片段：去掉 frontmatter、压平空白、截断。 */
function snippetOf(content) {
  const body = stripFrontmatterBlock(String(content ?? '')).replace(/\s+/g, ' ').trim()
  return body.length > SNIPPET_MAX ? `${body.slice(0, SNIPPET_MAX)}…` : body
}

/** 参数不合法时的统一出口（MCP 的「工具执行失败」用 isError，不用 JSON-RPC 错误码）。 */
function toolError(text) {
  return { content: [{ type: 'text', text }], isError: true }
}

function textResult(value) {
  return { content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }] }
}

/**
 * 建一个 MCP 端点（**不自动启动**，由挂载层决定何时 start）。
 *
 * @param {object} opts
 * @param {object} opts.ctx — 宿主上下文（只为 `warnLog`）
 * @param {object} opts.exporter — `createMirrorExporter()` 的产物（只读面）
 */
export function createMirrorMcpServer({ ctx, exporter, intake }) {
  let server = null
  let listening = false
  let boundPort = 0
  let startedAt = 0
  /** 单飞锁：并发的 start() 共用同一次启动尝试，避免在 await currentVersion() 期间双监听/互相覆盖 server。 */
  let startingPromise = null
  /** stop() 进行中时，新的 start() 先等它收尾。 */
  let stoppingPromise = null
  /** 生命周期代次：stop() 递增，让还在 await currentVersion() 的启动尝试作废。 */
  let epoch = 0
  /** 端点自报的版本：**运行时**读 package.json（与 update.js 同一条理由：内联常量会与 bump 脱节）。 */
  let serverVersion = ''
  /** 起不来 / 中途失败的原因（空串 = 没问题）。 */
  let failure = ''

  const url = () => (listening ? `http://127.0.0.1:${boundPort}/mcp` : '')

  /** 当前是否真的接收外来提交（开关现读现用；没有 intake 依赖 = 关）。 */
  function submissionsOpen() {
    try {
      return !!(intake && typeof intake.acceptSubmissions === 'function' && intake.acceptSubmissions())
    } catch {
      return false
    }
  }

  /** 端点发现文件：只有在真的在听时才写（外部 agent 据此判断「现在能不能用」）。 */
  async function writeDiscovery() {
    const payload = {
      name: 'sage-mem-mirror',
      protocolVersion: PROTOCOL_FALLBACK,
      url: url(),
      transport: 'http',
      tools: registry.names(),
      // 对**记忆库**只读；提交只进归并队列，不写主库（2.26.0）。
      readOnly: true,
      acceptsSubmissions: submissionsOpen(),
      generatedAt: new Date().toISOString(),
    }
    try {
      await writeFileAtomic(exporter.mcpFile, `${JSON.stringify(payload, null, 2)}\n`)
    } catch (err) {
      // 发现文件写不出来不影响端点本身可用（面板里仍有地址）。
      warnLog(ctx, `外部访问：写不了端点发现文件（${err?.code ?? err?.message ?? err}）`)
    }
  }

  async function dropDiscovery() {
    await unlink(exporter.mcpFile).catch(() => {})
  }

  // ── 三个工具 ───────────────────────────────────────────────────────

  async function toolSearch(args) {
    const query = typeof args?.query === 'string' ? args.query.trim() : ''
    if (query === '') return toolError('memory_search 需要非空的 query')
    const rawLimit = Number(args?.limit)
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(20, Math.round(rawLimit))) : 5
    const corpus = await exporter.listMirrorEntries()
    if (corpus.length === 0) return textResult({ query, corpus: 0, hits: [] })
    const docs = corpus.map((e) => {
      const tokens = tokenize(`${e.title} ${e.description} ${e.content}`)
      return { entry: e, tokens, tf: termFreq(tokens), dl: tokens.length }
    })
    const stats = buildStats(docs.map((d) => ({ tokens: d.tokens })))
    const terms = queryTermsOf(query)
    const scored = []
    for (const d of docs) {
      const score = scoreDoc(terms, d.tf, d.dl, stats)
      if (score > 0) scored.push({ score, entry: d.entry })
    }
    scored.sort((a, b) => b.score - a.score)
    return textResult({
      query,
      corpus: corpus.length,
      hits: scored.slice(0, limit).map(({ entry }) => ({
        name: entry.name,
        title: entry.title,
        description: entry.description,
        type: entry.type,
        tags: entry.tags,
        snippet: snippetOf(entry.content),
      })),
    })
  }

  async function toolRead(args) {
    const name = typeof args?.name === 'string' ? args.name.trim() : ''
    if (!isMirrorReadableName(name)) return toolError('memory_read 的 name 必须是副本里的单段 .md 名字（如 project_xxx.md）')
    const content = await exporter.readMirrorEntry(name)
    if (content === null) return toolError(`副本里没有这条记忆：${name}（用 memory_list 看看现在有哪些）`)
    return textResult(content)
  }

  async function toolList() {
    const corpus = await exporter.listMirrorEntries()
    return textResult({
      corpus: corpus.length,
      entries: corpus.map((e) => ({ name: e.name, title: e.title, description: e.description, type: e.type, tags: e.tags })),
    })
  }

  /**
   * 提交一条记忆（2.26.0）。**全端点唯一的写入口**，而且它只写 intake/ —— 主库要人批准。
   *
   * 两道闸：开关（用户是否允许接收）+ 校验（格式不对当场拒，连 pending 都进不去）。
   */
  async function toolSubmit(args) {
    if (!intake || !intake.store) return toolError('这个端点没有开启接收提交')
    if (!intake.acceptSubmissions()) {
      return toolError('用户没有打开「接收外来提交」（external.acceptSubmissions=0）。请把这条内容直接告诉用户，或请他们开启后再提交。')
    }
    const check = validateSubmission(args)
    if (!check.ok) return toolError(`提交被拒：${check.error}`)
    const saved = await intake.store.save(check.submission)
    if (!saved.ok) return toolError(`提交没落盘：${saved.error}`)
    return textResult({ ok: true, id: saved.id, status: 'pending', note: '已进入归并队列，等待用户批准；不会直接写入记忆库' })
  }

  /** 工具注册表：读的三个 + 一个只写 intake 的提交口；每个工具的定义与 handler 一起登记。 */
  const registry = createToolRegistry()

  registry.registerTool(
    {
      name: 'memory_search',
      description: '在**记忆副本**里按关键词检索（词面匹配，中文按双字切词）。返回条目名与片段；读全文请用 memory_read。只读，不返回文件路径。',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '要检索的词或问句' },
          limit: { type: 'integer', minimum: 1, maximum: 20, description: '最多返回几条，默认 5' },
        },
        required: ['query'],
      },
    },
    toolSearch,
  )

  registry.registerTool(
    {
      name: 'memory_read',
      description: '读一条记忆副本的全文。name 取 memory_search / memory_list 返回的名字（形如 project_xxx.md）。只读。',
      inputSchema: {
        type: 'object',
        properties: { name: { type: 'string', description: '条目文件名，如 project_sage-mem.md' } },
        required: ['name'],
      },
    },
    toolRead,
  )

  registry.registerTool(
    {
      name: 'memory_list',
      description: '列出副本里全部可读条目（名字 + 一句话 + 类型 + 标签）。只读。',
      inputSchema: { type: 'object', properties: {} },
    },
    toolList,
  )

  // 2.26.0：写侧的唯一入口 —— 它不写记忆库，只把提交放进归并队列。
  registry.registerTool(
    {
      name: 'memory_submit',
      description: '向用户提交一条记忆（进入归并队列，由用户逐条批准后才可能进主库；不会直接写入记忆库）。kind=new 提交一条完整的新记忆（只接受 type=project/reference）；kind=patch 提交对现有条目的修改建议（永不自动写入）。格式见 initialize 的 instructions。',
      inputSchema: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: ['new', 'patch'], description: 'new = 新记忆；patch = 对现有条目的修改建议' },
          source: { type: 'string', description: '你的名字，小写字母 / 数字 / 连字符，如 claude-code' },
          name: { type: 'string', description: 'new：文件名（不带 .md，必须以 project_ 或 reference_ 开头）；patch：目标条目的名字' },
          description: { type: 'string', description: 'new 必填：一句话说明这条记忆是什么' },
          type: { type: 'string', enum: ['project', 'reference'], description: 'new 必填：只接受 project / reference' },
          tags: { type: 'array', items: { type: 'string' }, description: 'new 可选：最多 8 个标签' },
          body: { type: 'string', description: 'new 必填：正文 markdown（不要自带 frontmatter）' },
          changes: { type: 'string', description: 'patch 必填：要改的地方（引用原文片段）' },
          suggested: { type: 'string', description: 'patch 必填：建议改成什么' },
          reason: { type: 'string', description: 'patch 可选：为什么' },
        },
        required: ['kind', 'source', 'name'],
      },
    },
    toolSubmit,
  )

  // ── JSON-RPC 分派 ──────────────────────────────────────────────────

  /**
   * 处理一条 JSON-RPC 消息。
   * @returns {Promise<{status:number, body:object|null}>} `body === null` 表示「通知，不回包」
   */
  async function dispatch(message) {
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      return { status: 400, body: { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } } }
    }
    const id = message.id
    const isNotification = id === undefined || id === null
    const method = typeof message.method === 'string' ? message.method : ''
    const fail = (code, msg) => ({ status: 200, body: { jsonrpc: '2.0', id: id ?? null, error: { code, message: msg } } })
    if (method === '') return isNotification ? { status: 202, body: null } : fail(-32600, 'Invalid Request')

    if (method === 'initialize') {
      const asked = message.params?.protocolVersion
      const protocolVersion = PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_FALLBACK
      return {
        status: 200,
        body: {
          jsonrpc: '2.0',
          id: id ?? null,
          result: {
            protocolVersion,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: 'sage-mem-mirror', version: serverVersion || 'unknown' },
            instructions: INSTRUCTIONS,
          },
        },
      }
    }
    // 通知：客户端说「我初始化好了」。无回包。
    if (method.startsWith('notifications/')) return { status: 202, body: null }
    if (method === 'ping') return { status: 200, body: { jsonrpc: '2.0', id: id ?? null, result: {} } }
    if (method === 'tools/list') {
      return { status: 200, body: { jsonrpc: '2.0', id: id ?? null, result: { tools: registry.definitions() } } }
    }
    if (method === 'tools/call') {
      const name = message.params?.name
      const impl = registry.handlerOf(name)
      if (!impl) return fail(-32602, `Unknown tool: ${String(name)}`)
      try {
        const result = await impl(message.params?.arguments ?? {})
        return { status: 200, body: { jsonrpc: '2.0', id: id ?? null, result } }
      } catch (err) {
        warnLog(ctx, `外部访问：工具 ${name} 出错（${err?.message ?? err}）`)
        return { status: 200, body: { jsonrpc: '2.0', id: id ?? null, result: toolError(`工具执行失败：${err?.message ?? err}`) } }
      }
    }
    return fail(-32601, `Method not found: ${method}`)
  }

  /** 读请求体（带上限）。超限先回 413、再把剩下的请求排干（不缓存）。 */
  function readBody(req, res) {
    return new Promise((resolve) => {
      const chunks = []
      let size = 0
      /** 已经回过 413：后面只排干，不再缓存。 */
      let overflow = false
      req.on('data', (chunk) => {
        size += chunk.length
        if (overflow) {
          // 极端情况（有人往回环口灌包）：超过 8 倍上限就直接断，不留一条无限长的排干。
          if (size > MAX_BODY_BYTES * 8) req.destroy()
          return
        }
        if (size > MAX_BODY_BYTES) {
          overflow = true
          chunks.length = 0
          res.writeHead(413, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Request body too large' } }))
          return
        }
        chunks.push(chunk)
      })
      req.on('end', () => {
        if (overflow) { resolve(null); return }
        resolve(Buffer.concat(chunks).toString('utf8'))
      })
      req.on('error', () => resolve(null))
    })
  }

  async function onRequest(req, res) {
    // 所有请求（含 GET 状态页）先过 Host / Origin：只认本机回环 + 实际监听端口。
    if (!hostAllowed(req) || !originAllowed(req)) {
      res.writeHead(403, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'Forbidden' }))
      return
    }
    // GET：给人和探针看的一份状态（不含任何记忆正文）。
    if (req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        name: 'sage-mem-mirror',
        // readOnly 指不直接写主记忆库；memory_submit 只进归并队列（等待用户批准）。
        readOnly: true,
        readOnlyNote: '不直接写主记忆库；提交只进归并队列，等待用户批准',
        acceptsSubmissions: submissionsOpen(),
        waitingFor: 'POST JSON-RPC 2.0',
        ...status(),
      }))
      return
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { 'content-type': 'application/json', allow: 'POST, GET' })
      res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Method Not Allowed' } }))
      return
    }
    // POST 必须是 JSON（media type 不区分大小写，允许 charset 等参数）；否则 415，且不读体、不进 JSON-RPC。
    if (!isJsonContentType(req)) {
      req.resume()
      res.writeHead(415, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Unsupported Media Type' } }))
      return
    }
    const raw = await readBody(req, res)
    if (raw === null) return
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }))
      return
    }
    // 允许一次发一批（JSON-RPC batch）：MCP 客户端偶尔这么干。
    if (Array.isArray(parsed)) {
      // 空 batch 不是通知：按 JSON-RPC 2.0 回 -32600，不能当成「无回包」回 202。
      if (parsed.length === 0) {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } }))
        return
      }
      const out = []
      for (const one of parsed) {
        const r = await dispatch(one)
        if (r.body !== null) out.push(r.body)
      }
      if (out.length === 0) {
        res.writeHead(202)
        res.end()
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(out))
      return
    }
    const result = await dispatch(parsed)
    if (result.body === null) {
      res.writeHead(result.status)
      res.end()
      return
    }
    res.writeHead(result.status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(result.body))
  }

  /**
   * Host 校验：只接受 `127.0.0.1:<实际端口>` 或 `localhost:<实际端口>`。
   * 用 URL 解析而不是正则硬切；userinfo / path / query / hash 一律拒绝，失败统一 403 不解释细节。
   */
  function hostAllowed(req) {
    const raw = req.headers.host
    if (typeof raw !== 'string' || raw === '') return false
    let u
    try {
      u = new URL(`http://${raw}`)
    } catch {
      return false
    }
    if (u.username !== '' || u.password !== '' || u.pathname !== '/' || u.search !== '' || u.hash !== '') return false
    if (u.hostname !== '127.0.0.1' && u.hostname !== 'localhost') return false
    const port = u.port === '' ? 80 : Number(u.port)
    return Number.isInteger(port) && port === boundPort
  }

  /**
   * 带 Origin 时只放行本机回环 + 实际端口的 http 源（127.0.0.1 / localhost）；
   * 无 Origin 的非浏览器客户端放行；`null` 与其他站点拒绝。
   */
  function originAllowed(req) {
    const raw = req.headers.origin
    if (raw === undefined) return true
    if (typeof raw !== 'string' || raw === '') return false
    let u
    try {
      u = new URL(raw)
    } catch {
      return false
    }
    if (u.protocol !== 'http:' || u.username !== '' || u.password !== '' || u.pathname !== '/' || u.search !== '' || u.hash !== '') return false
    // Origin 是序列化后的源（无路径、无尾斜杠）；原样比对，避免 `http://127.0.0.1:p/evil` 之类混进来。
    if (u.origin !== raw) return false
    return u.origin === `http://127.0.0.1:${boundPort}` || u.origin === `http://localhost:${boundPort}`
  }

  /** POST 的 content-type 必须是 application/json（大小写不敏感，允许 `; charset=...` 参数）。 */
  function isJsonContentType(req) {
    const raw = req.headers['content-type']
    if (typeof raw !== 'string') return false
    return raw.split(';', 1)[0].trim().toLowerCase() === 'application/json'
  }

  /** 关掉一个 server 并等 close 回调；先切掉全部连接，避免 keep-alive 把 stop() 挂住。 */
  function closeServer(srv) {
    return new Promise((resolve) => {
      if (!srv) { resolve(); return }
      let settled = false
      const done = () => {
        if (settled) return
        settled = true
        resolve()
      }
      try {
        srv.closeAllConnections?.()
        srv.close(() => done())
      } catch {
        done()
      }
    })
  }

  /** 一次真正的启动尝试（由 start() 单飞调用）。 */
  async function doStart(port) {
    const myEpoch = ++epoch
    failure = ''
    serverVersion = await currentVersion()
    // await 期间被 stop() 作废：不要再监听。
    if (myEpoch !== epoch) return status()
    let srv
    try {
      srv = createServer((req, res) => {
        onRequest(req, res).catch((err) => {
          warnLog(ctx, `外部访问：处理请求失败（${err?.message ?? err}）`)
          try {
            res.writeHead(500, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32603, message: 'Internal error' } }))
          } catch { /* 已经回过了 */ }
        })
      })
    } catch (err) {
      failure = `建不了 HTTP 服务（${err?.code ?? err?.message ?? err}）`
      return status()
    }
    server = srv
    const outcome = await new Promise((resolve) => {
      let settled = false
      const finish = (result) => {
        if (settled) return
        settled = true
        resolve(result)
      }
      srv.on('error', (err) => {
        failure = err?.code === 'EADDRINUSE'
          ? `端口 ${port} 已被占用（换一个 external.port，或关掉占用的进程）`
          : `监听失败（${err?.code ?? err?.message ?? err}）`
        listening = false
        startedAt = 0
        // 失败实例不能留成「当前 server」：清引用并 close()，避免 EADDRINUSE 后残留坏实例。
        if (server === srv) server = null
        try { srv.close(() => {}) } catch { /* 可能压根没开始监听 */ }
        warnLog(ctx, `外部访问端点起不来：${failure}`)
        finish('error')
      })
      srv.on('listening', () => {
        if (myEpoch !== epoch) {
          // 已被 stop() 作废：不发布 listening 状态，直接关掉这只 server。
          if (server === srv) server = null
          listening = false
          startedAt = 0
          try { srv.close(() => finish('cancelled')) } catch { finish('cancelled') }
          return
        }
        listening = true
        boundPort = srv.address()?.port ?? port
        startedAt = Date.now()
        finish('listening')
      })
      try {
        srv.listen({ host: '127.0.0.1', port })
      } catch (err) {
        failure = `监听失败（${err?.code ?? err?.message ?? err}）`
        listening = false
        startedAt = 0
        if (server === srv) server = null
        try { srv.close(() => {}) } catch { /* 同上 */ }
        finish('error')
      }
    })
    if (myEpoch !== epoch) {
      // 监听刚成功就被 stop() 作废：自己关掉，别把 server 引用留给 stop 之外的路径。
      if (outcome === 'listening') {
        listening = false
        startedAt = 0
        if (server === srv) server = null
        await closeServer(srv)
      }
      return status()
    }
    if (outcome !== 'listening') return status()
    await writeDiscovery()
    return status()
  }

  /**
   * 开始监听。**不抛**：端口被占用等失败一律通过返回值 + `status()` 表达。
   * @param {number} port — 从设置来的端口（1024–65535）
   */
  async function start(port) {
    // 与 stop() 串行：stop 进行中先等它收尾，避免把刚关掉的 server 又拉起来。
    while (stoppingPromise) {
      try { await stoppingPromise } catch { /* stop 不该抛，这里只兜底 */ }
    }
    if (listening) return status()
    // 单飞：并发的 start() 共用同一次尝试，不在 await currentVersion() 期间双监听/覆盖 server。
    if (startingPromise) return startingPromise
    const attempt = doStart(port)
    startingPromise = attempt
    try {
      return await attempt
    } finally {
      if (startingPromise === attempt) startingPromise = null
    }
  }

  /** 关掉监听并删掉发现文件（幂等）。 */
  async function stop() {
    if (stoppingPromise) return stoppingPromise
    // 作废还在 await currentVersion() / listen 的启动尝试。
    epoch += 1
    const pendingStart = startingPromise
    const work = (async () => {
      if (pendingStart) {
        try {
          await pendingStart
        } catch { /* 失败的 start 不阻塞 stop */ }
      }
      const current = server
      server = null
      listening = false
      boundPort = 0
      startedAt = 0
      if (current) await closeServer(current)
      await dropDiscovery()
      return status()
    })()
    stoppingPromise = work
    try {
      return await work
    } finally {
      if (stoppingPromise === work) stoppingPromise = null
    }
  }

  /** 面板读的状态（不含任何正文）。 */
  function status() {
    return {
      listening,
      port: listening ? boundPort : 0,
      url: url(),
      since: startedAt,
      error: failure,
    }
  }

  return { start, stop, status }
}
