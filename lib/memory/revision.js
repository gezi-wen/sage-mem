/**
 * sage-mem 记忆层 —— 正文内容 revision（两个同源但**不可互换**的值域）。
 *
 * 仓库里有两个 revision：
 *   · `revisionOfBytes(Buffer)` → 64 位裸 hex，**写守卫域**（expectedRevision / 删除确认）；
 *   · `revisionOfText(string)` → `sha256:<前 12 位>`，**展示 / 缓存域**（工具文本、检索缓存）。
 * 两者算的是同一份字节的 sha256；唯一差别是入参类型与截断方式。值域守卫见
 * `test/revision-domain-test.mjs`。
 *
 * 为什么单列一层：scan 需要 `revisionOfBytes`，但 scan 不能反向依赖写协议
 * （write-protocol → scan 是既有的单向依赖）；把哈希算法下沉到这里，
 * write-protocol 与 scan 都只依赖 revision，不再成环。
 * `sha256Hex` 是两个值域共用的唯一实现。
 */

import { createHash } from 'node:crypto'

/** 字节 / 字符串的 sha256 裸 hex（64 位）。两个值域共用这一处算法。 */
export function sha256Hex(input, encoding) {
  return createHash('sha256').update(input, encoding).digest('hex')
}

/**
 * 内容 revision（**全长守卫形**）：字节的 sha256，**64 位裸 hex**，入参是 `Buffer`。
 * 读与写必须用同一个算法，调用方原样回传。不要和 `revisionOfText` 混用。
 */
export function revisionOfBytes(bytes) {
  return sha256Hex(bytes)
}

/**
 * 内容 revision（**短展示形**）：`sha256:<前 12 位>`，入参是**字符串正文**。
 * 非字符串按空串算（保持原行为）。不要拿它当 `expectedRevision`。
 */
export function revisionOfText(content) {
  const hex = sha256Hex(String(content ?? ''), 'utf8')
  return `sha256:${hex.slice(0, 12)}`
}
