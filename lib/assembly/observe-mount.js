/**
 * 「模型自己翻了记忆目录」的观测挂载（1.2.0 从构造函数原样搬出）。
 *
 * 宿主的 `tools/result` 把**每一次**工具调用的 `exec`（含 name / arguments）交给我们，
 * 于是「模型用内置 read/grep 读了哪份记忆」第一次变得可观测 —— 此前台账只记得下
 * 「插件注入了什么」，记不下「模型主动翻了什么」。
 *
 * 三条纪律：
 *   1. **只记能可靠判定的**（`observe.js` 认 read/grep/glob 的路径参数；`pwsh` 一律不认，
 *      那是**已知观测盲区** —— 不许把「看不到」说成「没读」）。
 *   2. **按 session × 文件去重**：翻页（read 的 offset 不同）不刷计数，那是同一个动作。
 *   3. **失败绝不影响任何东西**：观测是副产品，它的问题不许冒泡到工具调用链上。
 *
 * ## 写事件：只转交，绝不记进台账（P0-B）
 *
 * `write` / `edit` 也走到这里，但它们**只进写后体检分支**：本挂载对它们是纯粹的
 * 转交者（`hooks.onWrite`），**不调用 `recordRead`、不标 `active_read`、一个字节都不写
 * `access.json`**。理由不是洁癖 —— 台账是「自动归档阈值」的**唯一**数据来源，
 * 一次 write 被记成一次 read，就会让「这条记忆有人用过」变成一句假话，
 * 进而让该归档的不归档、不该归档的提前退役。`hygiene-mount-test` 逐字节钉住这条。
 *
 * 为什么写分支必须在这里而不是另开一个 `tools/result` 监听器：判定（这次调用碰的是不是
 * 记忆文件）只有 `classifyToolExecution` 一份，多一个监听器就多一次「两处判据各自漂移」
 * 的机会。这里只多一个 `return` 分支，读路径一个字没动。
 */
import { accessEventKey, classifyToolExecution, createDeduper } from '../memory/observe.js'
import { recordRead } from '../memory/access.js'

/**
 * @param {object} ctx — 宿主上下文
 * @param {string} memoryDir — 记忆目录（绝对路径）
 * @param {{onWrite?:(file:string, meta:{sessionId:string})=>void}} [hooks]
 *   `onWrite` 由 `assembly/hygiene-mount.js` 提供；不给就是「没人关心写事件」，行为与旧版逐字相同。
 */
export function mountObserve(ctx, memoryDir, hooks = {}) {
  const observedReads = createDeduper()
  const onWrite = typeof hooks?.onWrite === 'function' ? hooks.onWrite : null
  try {
    ctx.on('tools/result', (exec) => {
      try {
        const cls = classifyToolExecution(exec?.name, exec?.arguments, memoryDir)
        /**
         * 写分支：**只有**「写的是记忆目录里的 .md」才转交。
         *
         * ⚠️ 这里刻意不用 `exec` 判成功（它没有 success / result / error 字段，见
         * `docs/host-facts.md` §3.3 事实 3）：转交出去的动作叫「模型试过写这个文件」，
         * 真的写没写成由 `hygiene-io.js` 读盘复核。校验通过 ≠ 写完，事件到了 ≠ 写成功。
         */
        if (cls.kind === 'write' && cls.file) {
          if (!onWrite) return
          try {
            // fire-and-forget：体检的耗时与异常都不许回流到工具调用链上。
            const pending = onWrite(cls.file, { sessionId: exec?.agent?.id ?? '' })
            if (pending && typeof pending.catch === 'function') pending.catch(() => {})
          } catch { /* 转交失败只损失一次体检，不影响写入本身 */ }
          return
        }
        if (cls.kind !== 'active_read' || !cls.file) return
        const key = accessEventKey({
          sessionId: exec?.agent?.id ?? '',
          file: cls.file,
          // revision 要读盘才算得出，这里拿不到 —— 所以去重粒度是「session × 文件」。
          // 写明这条口径，免得以后有人以为它按内容去重。
          revision: '',
          kind: cls.kind,
        })
        if (!key || !observedReads.shouldCount(key)) return
        recordRead(cls.file, '')
      } catch { /* 观测失败静默：它不该有任何存在感 */ }
    })
  } catch { /* 老宿主没有这个事件：不影响注入 */ }
}
