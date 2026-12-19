/**
 * 组合根的四块挂载（1.2.0 的模块边界）。
 *
 * 每块一个文件、一个 `mountXxx(ctx, …)`：组合根的构造函数只负责按顺序调用它们。
 * 顺序是语义的一部分（autodream → 工具 → 观测 → 写门），所以这里按同一顺序再导出。
 *
 * ⚠️ `mountWriteGate` 必须**同步**调用（注册窗口在 fs 就绪之前就关），
 * 这条约束写在 `write-gate-mount.js` 头注里，并由 `write-gate-wiring-test.mjs` 第 7 组看着。
 */
export { mountAutodream } from './autodream-mount.js'
export { mountMemoryTools } from './tools-mount.js'
export { mountObserve } from './observe-mount.js'
export { mountWriteGate } from './write-gate-mount.js'
// 2.17.0：第五块挂载。它不参与上面四块的顺序语义（不碰写门、不碰工具注册窗口），
// 只是两条事件监听 —— 所以排在最后，坏了也不影响前面任何一块。
export { mountPreCompact } from './precompact-mount.js'
// 2.25.0：第六块挂载 —— 外部访问读侧（白名单导出 + 只读 MCP 端点）。它与前五块互不依赖：
// 只读主库、只写 `<状态根>/mirror/`，开关关着时一行都不跑（refresh 第一句就返回）。
export { mountMirror } from './mirror-mount.js'
// P0-B：第七块挂载 —— 写后体检（实验性，默认关）。开关关着时写分支第一句就返回。
export { mountHygiene } from './hygiene-mount.js'
// 3.5.2：第八块挂载 —— 时间线阶段完成后的记忆自检提醒（实验性，默认关，live）。
// 只多一条 tools/result 监听；关着时第一句就返回，不依赖时间线的内部事件。
export { mountTimelineNudge } from './timeline-nudge-mount.js'
