/**
 * sage-mem 记忆层 —— 进程内串行队列：createWriteQueue / createKeyedWriteQueue / serializeByKey。
 *
 * 从 util.js 拆出，纯 JS 无外部依赖。⚠️ 只做进程内串行，不是跨进程锁；
 * 队内函数不许再调同一个队列上的函数（会自己等自己）。
 */

/**
 * 造一个**进程内串行队列**：同一个队列上的任务一个接一个跑，绝不并发。
 *
 * 给「读整份文件 → 改 → 整体覆盖」这类操作兜底。两个这样的操作并发时，后写的那个
 * 会把先写的成果盖回去，而两边都报成功 —— 已经踩过两次：
 *   · 索引 `MEMORY.md`（复审 R07：两条并发归档各摘一行，最后总留一条悬空）
 *   · 访问台账 `access.json`（复审复核点出：debounce 定时器与运行前强刷撞上时丢时间戳）
 *
 * ⚠️ 边界：本队列只做**进程内**串行。2.20.0 起，`locked.json` 与 `access.json`
 * 的整份 RMW 另由 `lib/shared/file-lease.js` 的跨进程短租约兜住；其它整份 RMW
 *（例如 `MEMORY.md`、settings）仍只靠本队列，不在这条跨进程保证里。
 *
 * ⚠️ **队内函数不许再调同一个队列上的函数**（会自己等自己，永久挂住）。
 *
 * @returns {(fn:()=>Promise<any>)=>Promise<any>}
 */
export function createWriteQueue() {
  let tail = Promise.resolve()
  return function enqueue(fn) {
    // 显式包一层：前一次失败的 reason 不该被当成参数传进 fn（fn 不接参数）。
    const run = tail.then(
      () => fn(),
      () => fn(),
    )
    // 队尾吞掉结果与异常：一次失败不该毒化后面所有排队的任务。
    tail = run.then(
      () => {},
      () => {},
    )
    return run
  }
}

/**
 * 造一个**按 key 分队列**的进程内串行器（2.1.8 / 外部审查 N02 引入）。
 *
 * 为什么不能用一个全局队列：冲突裁决按 conflict id 串行，但不同 id 之间不该互相排队 ——
 * 一条卡住的写入不该拖住整张冲突表。同一个 key 上，整段「读记录 → 写记忆 → 写收据」
 * 必须一个接一个：两个相反裁决并发时，各自改不同记忆文件都能合法成功，最后同一份收据
 * 只剩最后一份，而两份记忆都失效了 —— 单文件的版本 CAS 保护不了整项操作。
 *
 * 队列空闲后把 entry 摘掉：长进程里 id 会不断累积，不能每个 key 永久留一条闭包链。
 * ⚠️ 与 `createWriteQueue` 同一条边界：**进程内**串行，不是跨进程锁。
 *
 * @returns {(key:string, fn:()=>Promise<any>)=>Promise<any>}
 */
export function createKeyedWriteQueue() {
  const entries = new Map()
  return function enqueue(key, fn) {
    const k = String(key)
    let entry = entries.get(k)
    if (!entry) {
      entry = { queue: createWriteQueue(), pending: 0 }
      entries.set(k, entry)
    }
    entry.pending += 1
    const done = () => {
      entry.pending -= 1
      // pending 归零且这一条还是当前那条时才摘：期间有人入队的话 pending 不会到 0。
      if (entry.pending === 0 && entries.get(k) === entry) entries.delete(k)
    }
    const run = entry.queue(fn)
    // 只挂回调、不改返回的那条 promise（失败仍由调用方接住）。
    run.then(done, done)
    return run
  }
}

/**
 * 把一组「第一个参数是 `{id}`」的 remote 方法按 id 串行（2.1.8 / N02 的用法）。
 *
 * 为什么用原型包装而不是给每个方法再写一层：四个入口（invalidate / dismiss / undo /
 * removeRecord）的**方法体本身要重新读状态**（这是队列内重读的实现），外面只多一层
 * 「按 id 排队」的接线。包装发生在 class 定义之后、宿主清单之外；typert 的调用是
 * `Reflect.get(receiver, method)` 现取，所以包装后的原型方法就是真正被执行的那个。
 *
 * @param {Function} cls — 目标类（方法定义在它的 prototype 上）
 * @param {string[]} methods — 方法名
 */
export function serializeByKey(cls, methods) {
  const withLock = createKeyedWriteQueue()
  for (const name of methods) {
    const run = cls.prototype[name]
    cls.prototype[name] = function serializeOne(first) {
      return withLock(String(first?.id ?? ''), () => run.call(this, first))
    }
  }
}
