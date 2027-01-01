/**
 * Gateway 共用的 @Remote 标记与两个小工具（readReject / textOf）。
 *
 * markRemote 必须在模块求值期执行（Node 24 不解析装饰器语法，手写 decorator context）——
 * 这就是 lib/index.js 必须静态 import 全部 gateway 模块的原因。
 */
import { Remote } from '@deepseek-ai/dsh-typert-protocol'

/**
 * 读方法的拒绝：**抛**一个带 `.code` 的 Error（写方法返回 `{ok:false, code}` 回执，见 prepareWrite）。
 *
 * 为什么读要抛：调用方拿不到内容就没法继续，异常语义比「回一个空结果」更难被静默忽略。
 * 为什么必须带 code：客户端要靠结构化码判断「是不是真的不存在」——它以前只能正则匹配
 * ENOENT 文案，宿主改一个措辞就会让陈旧宿主降级链走错边。
 */
export function readReject(code, message) {
  return Object.assign(new Error(message), { code })
}
/**
 * 非空字符串才认（`code` / `error` 这类「有才带」的字段用它）。
 * 单独起名字的另一个理由见 SyncGateway.run：直接写 `typeof x.code === 'string'`
 * 会被错误码登记守卫当成「用了 `string` 这个业务码」。
 */
export function textOf(value) {
  return typeof value === 'string' && value !== '' ? value : ''
}
/**
 * 手动 @Remote marker 注册（Node 24 不解析装饰器语法，手写 decorator context）。
 */
export function markRemote(cls, method, exportName) {
  const instance = Object.create(cls.prototype)
  Remote(exportName)(undefined, {
    kind: 'method',
    name: method,
    private: false,
    static: false,
    addInitializer(fn) {
      fn.call(instance)
    },
  })
}
