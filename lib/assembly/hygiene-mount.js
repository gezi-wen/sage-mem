/**
 * 「写后体检」的挂载（P0-B）。**只接线**：判据在 `memory/hygiene.js`、IO 在
 * `memory/hygiene-io.js`、台账在 `memory/hygiene-state.js`，本文件不写判据。
 *
 * ## 接缝图（谁 import 谁，单向）
 *
 *     memory/frontmatter.js      frontmatter / YAML / CRLF 判据（唯一一份，审计共用）
 *     memory/size-policy.js      体积软线判据（唯一一份）
 *     memory/naming.js           名字归属（唯一一份）
 *            ↑
 *     memory/hygiene.js          纯判据：lint / 去重键 / 近似重复 / 文案（零 IO）
 *            ↑
 *     memory/hygiene-io.js       读盘复核 / 幂等补索引 / 扫候选
 *     memory/hygiene-state.js    有界 hygiene.json（租约 + 原子写）
 *            ↑
 *     assembly/hygiene-mount.js  ← 本文件
 *            ↑
 *     assembly/index.js          barrel
 *     index.js                   组合根里两行调用（见下）
 *
 * ## 两行接线（**必须成对**，这是本功能唯一的接线坑）
 *
 * ```js
 * const hygiene = mountHygiene(ctx, { memoryDir: MEMORY_DIR, stateRoot: STATE_ROOT })
 * mountObserve(ctx, MEMORY_DIR, { onWrite: hygiene.onWrite })
 * ```
 *
 * `mountHygiene` 自己挂「体检上下文」的监听器；**写事件由 `mountObserve` 的写分支转交**
 * （那条分支只做这一件事，绝不 `recordRead`、绝不碰 access 台账 —— 它是自动归档阈值的
 * 唯一数据来源）。只挂 `mountHygiene` 而不给 `onWrite`，功能整体不触发。
 *
 * ## 三条纪律
 *
 * 1. **低噪优先级最高**：上下文只在「问题集合与上一步不同」时出现，正常时**零输出**。
 *    `notice` 注入是**可选增强**，本版不实现也不默认启用（计划 §5.3 第 6 条）——
 *    因此也不可能出现「同一问题 notice 与状态卡双发」。
 * 2. **不塞进召回**：独立 `sage-mem:hygiene` 上下文，排在召回（1000）之后。
 *    11 个 recall golden 不该为体检被动变化。
 * 3. **失败一律降级**：任何异常 → `warnLog`（每类只响一次）+ 返回原 assembly。
 *    体检出问题绝不许影响宿主的 write/edit，也不许阻断下一轮。
 * 4. **键用磁盘上的实际文件名**（N6）：`readEntryForHygiene().diskName` 是 readdir 解析出的
 *    规范名 —— NTFS 上不同 casing 归到同一份，大小写敏感卷上同名不同大小写各是各的键。
 * 5. **发卡前现读复核**（N4）：pending 条目在注入前重读文件、比对内容指纹；外部改过 /
 *    删了 / 读不到的条目直接移出，卡片不许与磁盘现状不符（台账是审计记录，不跟着删）。
 * 6. **同文件写入串行**（N5）：按文件 key 链式排队，后一条等前一条结束再读盘落结论。
 *
 * ## 开关
 *
 * `experimental.writeHygiene`（默认 **0 = 关**）。关掉时：不读盘、不写台账、不补索引、
 * 一个上下文都不发 —— 挂载本身只留一个「读开关」的分支（与 `precompact-mount.js` 同款）。
 */

import { parseFrontmatter } from '../memory/frontmatter.js'
import { HYGIENE_CONTEXT_NAME, HYGIENE_CONTEXT_ORDER, HYGIENE_ISSUE, lintMemory, renderHygieneText, signatureOf } from '../memory/hygiene.js'
import { indexIfMissing, readEntryForHygiene, scanDuplicateHints } from '../memory/hygiene-io.js'
import { recordHygiene } from '../memory/hygiene-state.js'
import { isIndexName } from '../memory/index-file.js'
import { liveExperimental } from '../memory/experimental.js'
import { isMemoryEntry, isReserved, nameKey } from '../memory/naming.js'
import { warnLog } from '../memory/util.js'

/**
 * 写后读盘的默认延后。
 *
 * 为什么要延后：`tools/result` 是**结果事件**，但它给的是调用描述（见 `hygiene-io.js` 头注）。
 * 拿到事件的那一刻磁盘上可能还没落定（宿主写盘是异步的、杀毒/索引器可能正占着文件），
 * 立刻读会读到旧内容或 ENOENT，于是体检给出「上一次」的结论 —— 比不体检更坏。
 * 几十毫秒足够跨过宿主那一次落盘，又不至于让提示晚到需要它的那一步之后。
 */
const DEFAULT_DELAY_MS = 60

/** 内存里挂着的「当前未处理问题」最多几份（有界，别让长会话攒成一座山）。 */
const MAX_PENDING_FILES = 50

/** 开关：**每次现读**（面板改完不必重启，`live: true`）。 */
const readEnabled = () => Number(liveExperimental('writeHygiene')) > 0

/** 等一小段（可注入 0 供测试；生产用默认值）。 */
function sleep(ms) {
  if (!(ms > 0)) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    // 不让一个纯粹的提醒把宿主进程吊在退出前。
    if (typeof timer.unref === 'function') timer.unref()
  })
}

/**
 * 挂载写后体检。
 *
 * @param {object} ctx — 宿主上下文
 * @param {{memoryDir:string, stateRoot:string, delayMs?:number, deps?:{readEntry?:Function}}} opts
 *   `deps.readEntry` 是测试接缝（默认即 `hygiene-io.js` 的真实读盘复核）。
 * @returns {{installed:boolean, onWrite:(file:string, meta?:{sessionId?:string})=>Promise<void>}}
 *   `installed:false` 表示宿主没有 `system-prompt/assemble` 事件面 —— 体检整体不生效，
 *   写路径照常（`onWrite` 仍存在但不会产出任何提示）。
 */
export function mountHygiene(ctx, { memoryDir, stateRoot, delayMs = DEFAULT_DELAY_MS, deps = {} } = {}) {
  const seen = new Set()
  const logOnce = (key, msg) => {
    if (seen.has(key)) return
    seen.add(key)
    warnLog(ctx, msg)
  }

  /** 读盘复核（测试可注入；默认真实实现）。 */
  const readEntry = typeof deps?.readEntry === 'function' ? deps.readEntry : readEntryForHygiene

  /**
   * 当前未处理的问题：`规范文件名 → { file, issues, contentHash }`。
   *
   * 规范文件名 = 目录里实际存在的条目名（`readEntry.diskName`，N6）：NTFS 上不同 casing
   * 归到同一份，大小写敏感卷上 `Project_A.md` 与 `project_a.md` 各是各的键 —— 不再按
   * `nameKey` 折叠。`contentHash` 是出结论时读到的正文指纹，发卡前用它现读复核（N4）。
   */
  const pending = new Map()

  /** 上一次看到的正文指纹（键同上）：**内容没变就不重复体检**（重复写同一份坏内容是常见动作）。 */
  const lastHash = new Map()

  /**
   * 同一文件的写入事件按到达顺序串行（N5）：链式 promise，后一条等前一条结束再读盘/落结论，
   * 避免慢的旧链覆盖快的新结论。队列键用 `nameKey` **只用于「多串行」**，不作结论的键 ——
   * 大小写敏感卷上仅 casing 不同的两个文件会被多串行一次（无害）；NTFS 上同一文件的两种
   * casing 必须进同一条链。尾部任务完成后若仍是队尾就删除，防队列随文件数泄漏。
   */
  const writeChains = new Map()
  function enqueueWrite(queueKey, task) {
    const prev = writeChains.get(queueKey) ?? Promise.resolve()
    const run = prev.then(() => task(), () => task())
    const tail = run.then(() => {}, () => {})
    writeChains.set(queueKey, tail)
    tail.then(() => {
      if (writeChains.get(queueKey) === tail) writeChains.delete(queueKey)
    })
    return run
  }

  /** 会话级的「上次发出去的问题签名」（WeakMap：会话被回收时账跟着走）。 */
  const sigBySession = new WeakMap()
  /** 拿不到会话对象时的退化签名域（一场进程一次，与 `observe.js` 的去重域同一条思路）。 */
  let fallbackSig = ''

  const sigOf = (session) => {
    if (session && typeof session === 'object') {
      const sig = sigBySession.get(session)
      return typeof sig === 'string' ? sig : ''
    }
    return fallbackSig
  }
  const setSig = (session, sig) => {
    if (session && typeof session === 'object') sigBySession.set(session, sig)
    else fallbackSig = sig
  }

  /** 把一份文件的结论放回内存队列（没有问题时就是**移出**队列，签名随之变化）。 */
  function setPending(file, issues, contentHash) {
    const key = file
    if (issues.length === 0) {
      pending.delete(key)
      return
    }
    // 已存在的先删再插：让 Map 的插入顺序反映「最近被写过」，截断时先丢老的那批。
    pending.delete(key)
    pending.set(key, { file, issues, contentHash })
    while (pending.size > MAX_PENDING_FILES) {
      const oldest = pending.keys().next().value
      pending.delete(oldest)
    }
  }

  /**
   * 一次写入之后的复核（由 `observe-mount` 的写分支转交）。
   *
   * **绝不抛**：调用方是 fire-and-forget，而体检的任何问题都不该有存在感。
   *
   * @param {string} file — 记忆文件名（`observe.js` 的 `classifyWrite` 已经判定过在目录内）
   * @param {{sessionId?:string}} [meta]
   */
  async function onWrite(file, meta = {}) {
    if (!readEnabled()) return
    const name = typeof file === 'string' ? file : ''
    if (name === '') return
    // 索引 / 流水 / 同步冲突副本 / 非 .md：都不是「一条记忆」，体检与补索引都不该碰。
    if (!isMemoryEntry(name) || isIndexName(name) || isReserved(name)) return
    return enqueueWrite(nameKey(name), () => runWrite(name, meta))
  }

  /** 队列内的实际复核（同文件一次只跑一条；异常自己吞掉，绝不让队列卡死）。 */
  async function runWrite(name, meta = {}) {
    try {
      await sleep(delayMs)
      // 睡过一觉再判一次开关：这期间用户可能把它关了。
      if (!readEnabled()) return

      // ── 1. 读盘复核：读不到就是「什么都不说」 ──
      const read = await readEntry(memoryDir, name)
      if (!read || !read.ok) return
      // 结论的键用目录里实际存在的文件名（N6）：NTFS 上大小写变体归到同一份；
      // 大小写敏感卷上两个只差 casing 的文件各有各的键。
      const key = typeof read.diskName === 'string' && read.diskName !== '' ? read.diskName : name
      // 内容没变 → 静默。写同一个坏内容两次不该得到两次提示。
      if (lastHash.get(key) === read.contentHash) return
      lastHash.set(key, read.contentHash)

      // ── 2. 纯判据体检 ──
      const issues = [...lintMemory({ name: key, content: read.content, bytes: read.bytes }).issues]

      // ── 3. 幂等补索引：只追加缺失的那一行 ──
      let indexAction = 'unchanged'
      const indexed = await indexIfMissing(memoryDir, key)
      if (indexed.added) {
        issues.push({ code: HYGIENE_ISSUE.MISSING_INDEX })
        indexAction = 'added'
      } else if (indexed.ok === false && indexed.error && indexed.error !== 'no-index') {
        logOnce('index', `写后体检：补索引失败（不影响记忆本身）：${indexed.error}`)
        indexAction = 'failed'
      } else if (indexed.error === 'no-index') {
        indexAction = 'no-index'
      }

      // ── 4. 近似重复：只提示，绝不合并 ──
      const fm = parseFrontmatter(read.content)
      let duplicates = []
      try {
        duplicates = await scanDuplicateHints(memoryDir, {
          file: key,
          name: fm.name,
          description: fm.description,
          aliases: fm.aliases,
        })
      } catch (err) {
        logOnce('dup', `写后体检：近似重复扫描失败，本步跳过（${err?.message ?? err}）`)
      }
      for (const dup of duplicates) issues.push({ code: HYGIENE_ISSUE.NEAR_DUPLICATE, other: dup.file })

      // ── 5. 入队（内存）+ 落盘（有界台账，只记元信息） ──
      setPending(key, issues, read.contentHash)
      try {
        // 只取 {file, code, action}：issue 上可能带 frontmatter 行片段（`line`），绝不进台账（N10）。
        const rec = await recordHygiene(stateRoot, issues.map((i) => ({ file: key, code: i.code, action: actionOf(i.code, indexAction) })))
        if (!rec.ok && rec.error) logOnce('state', `写后体检：台账写入降级（不影响记忆与对话）：${rec.error}`)
      } catch (err) {
        logOnce('state', `写后体检：台账写入降级（不影响记忆与对话）：${err?.message ?? err}`)
      }
    } catch (err) {
      // 外壳：判据 / 读盘 / 任何意外的统一出口。
      logOnce('write', `写后体检：本步跳过（不影响这次写入）：${err?.message ?? err}`)
    }
  }

  /**
   * 下一步组装上下文时把「当前未处理的问题」发一次。
   *
   * 用 waterfall 的**标准写法**：`await next()` 拿到下游（含召回）组装好的 assembly，
   * 再往后追加一段 —— 因而不依赖监听器注册顺序，也不会挤掉别人的上下文。
   */
  const onAssemble = async (assembly, context, next) => {
    const assembled = await next()
    try {
      if (!readEnabled()) return assembled
      // ── N4：发卡前现读复核 pending ──
      // 外部编辑器修好 / 删除 / 改过内容（不经过 onWrite）的条目不能再提示：卡片说的是
      // 「当前还有问题」，磁盘上已经不成立了。仍坏的（内容指纹一致）照常保留。
      for (const [key, entry] of [...pending.entries()]) {
        let now = null
        try {
          now = await readEntry(memoryDir, entry.file)
        } catch {
          now = null
        }
        if (now && now.ok === true && now.contentHash === entry.contentHash) continue
        // 只删我们刚看到的那个 entry：复核 await 期间可能已有新写入替换了它。
        if (pending.get(key) === entry) pending.delete(key)
        // 同步 lastHash：外部已改成新内容时记下新指纹（避免之后再写同内容被误判为变化），
        // 文件已删除 / 读不到则清掉（之后重新创建同一份坏内容仍会被重新体检）。
        if (now && now.ok === true && typeof now.contentHash === 'string') lastHash.set(key, now.contentHash)
        else lastHash.delete(key)
      }
      const entries = [...pending.values()]
      const sig = signatureOf(entries)
      // 没有未处理的问题 → 一个字都不说。
      if (sig === '') return assembled
      const session = context?.agent?.session
      // 同一批问题只发一次：这是低噪设计的核心（与 `compose.js` 的卡签名去重同一条纪律）。
      if (sigOf(session) === sig) return assembled
      const text = renderHygieneText(entries)
      if (text === '') return assembled
      setSig(session, sig)
      return {
        ...assembled,
        contexts: [
          ...(Array.isArray(assembled?.contexts) ? assembled.contexts : []),
          {
            name: HYGIENE_CONTEXT_NAME,
            order: HYGIENE_CONTEXT_ORDER,
            text,
            // 与召回同一条安全边界（`recall/injector.js:353` 的真实事故）：文本里有用户写入的
            // 文件名，`{{ }}` 一旦被宿主当模板解析就是整轮对话报错。
            interpolate: false,
          },
        ],
      }
    } catch (err) {
      logOnce('assemble', `写后体检：上下文组装失败，本步不提示（${err?.message ?? err}）`)
      return assembled
    }
  }

  let installed = false
  try {
    ctx.on('system-prompt/assemble', onAssemble)
    installed = true
  } catch (err) {
    warnLog(ctx, `写后体检挂载失败（记忆注入与写入都不受影响）：${err?.message ?? err}`)
  }

  return { installed, onWrite }
}

/** 台账里的「处置」一栏：这一条问题我们做了什么（**只记动作，不记内容**）。 */
function actionOf(code, indexAction) {
  if (code === HYGIENE_ISSUE.MISSING_INDEX) return `index-${indexAction}`
  return 'hinted'
}
