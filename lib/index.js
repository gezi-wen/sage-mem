/**
 * sage-mem — 组合根（薄装配）。
 *
 * 五个 Gateway 类已按阶段 3 迁入 lib/gateways/*.js：
 *   - MemoryGateway   —— 构造内装配注入链 / 各挂载面 + memory.* 25 个 remote
 *   - StarmapGateway  —— starmap.* 2 个 remote
 *   - ConflictGateway —— conflict.* 7 个 remote
 *   - SyncGateway     —— sync.* 2 个 remote
 *   - AutodreamGateway—— autodream.* 11 个 remote
 *
 * 这里必须**静态** import 全部五个 gateway 模块：每个模块顶层的 markRemote(...) 要在模块
 * 求值期执行并登记方法（Node 24 不解析装饰器语法，见 lib/gateways/mark-remote.js）。
 * 组合根只保留导出契约：五个具名导出、默认导出 MemoryGateway、__testables 转发。
 */
import { MemoryGateway } from './gateways/memory.js'
import { StarmapGateway } from './gateways/starmap.js'
import { ConflictGateway } from './gateways/conflict.js'
import { SyncGateway } from './gateways/sync.js'
import { AutodreamGateway } from './gateways/autodream.js'

export { MemoryGateway, StarmapGateway, ConflictGateway, SyncGateway, AutodreamGateway }
export default MemoryGateway

/**
 * **仅供测试**的只读出口（内容物在 `memory/testables.js`，2.33.x 搬走）。
 * 导出名不能变：inject-test / retrieval-test / memory-tools-test / archive-test 从这里取 `__testables`。
 */
export { testables as __testables } from './memory/testables.js'
