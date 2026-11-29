/**
 * sage-mem 记忆层 —— 文件名归一与保留名判定（**唯一**的名字比较基准）。
 */

import { NON_ENTRY_FILES, RESERVED_FILES } from './config.js'
import { isPlainMdName } from '../shared/md-name.js'
import { basename } from 'node:path'

/**
 * 文件名归一：只取单段文件名再小写。
 *
 * 这是**唯一**的名字比较基准（保留名、非条目名、扫描过滤全走它）。
 * 不能直接用原始字符串比：NTFS 不区分大小写，`memory.md` 与 `MEMORY.md`
 * 是同一个文件；`basename` 还顺手挡掉 `..\..\MEMORY.md` 这类带目录成分的输入。
 */
export function nameKey(raw) {
  return basename(String(raw ?? '')).toLowerCase()
}

/** 是否是保留名（写/删一律拒绝）。大小写不敏感。 */
export function isReserved(raw) {
  return RESERVED_FILES.has(nameKey(raw))
}

/** 是否是非记忆条目（索引与流水）：列出/检索/星图/读写全部排除。大小写不敏感。 */
export function isNonEntry(raw) {
  return NON_ENTRY_FILES.has(nameKey(raw))
}

/**
 * 同步冲突副本：**不是记忆条目**。
 *
 * 为什么必须单独认：任何同步工具撞到「两边都改了」都会在同一个目录里落一份副本，
 * 而副本的名字仍以 `.md` 结尾 —— 只按后缀判断的旧判据会把它当正常记忆读进去、
 * 参与检索、参与注入。3.0 调研 §2.1 用仓库自己的函数实测过：
 * `isMemoryEntry('x.sync-conflict-….md')` 返回 true。
 *
 * 认的模式都带**具体来源的专有标记**，不按「像不像副本」猜：
 *   - Syncthing：`<name>.sync-conflict-YYYYMMDD-HHMMSS-XXXXX.md`
 *   - Dropbox：`<name> (conflicted copy …).md`
 *   - 资源管理器中文 / 英文：`<name> - 副本.md`、`<name> - Copy.md`
 *
 * **故意不认** `x (1).md` 这种纯编号：太宽，会把正常按序号命名的文件误伤；
 * 也不认 `~$x.md`（那是 Word 锁文件，不以 .md 结尾的场景更多）。
 */
export function isConflictCopy(raw) {
  const n = nameKey(raw)
  return (
    n.includes('.sync-conflict-') ||
    n.includes('conflicted copy') ||
    n.includes(' - 副本') ||
    n.includes(' - copy')
  )
}

/** 目录扫描过滤：这个名字算不算一条记忆条目。 */
export function isMemoryEntry(name) {
  const s = String(name ?? '')
  return /\.md$/i.test(s) && !isNonEntry(s) && !isConflictCopy(s)
}

/**
 * 唯一的路径校验函数（防穿越 + 扩展名 + 排除非记忆条目）。
 *
 * MemoryGateway.readFile / StarmapGateway.readFile 都走这里，不再各写一套
 * —— 旧版 starmap 那套内联校验只排除了 'MEMORY.md'（大小写敏感）且**完全不排除
 * session-log.md**，于是 `starmap.readFile('session-log.md')` 能把整份流水
 * 整个拉进浏览器。
 *
 * 不复用 nameKey 的原因：这里要保留磁盘上的原始大小写（返回值直接 join 进路径）。
 * @param raw — 调用方传来的文件名（任意值）
 * @returns 通过校验的原始文件名；非法返回 null
 */
export function safeName(raw) {
  // 底线规则（单段 / .md / 无路径分隔符 / 无冒号）只有一份：shared/md-name.js。
  // 这里额外的是**记忆条目**语义：索引与流水不是一条记忆。
  if (!isPlainMdName(raw)) return null
  if (isNonEntry(raw)) return null
  return raw
}
