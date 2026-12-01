/**
 * sync 层 —— **本地清单**（IO）。只读记忆目录、只算哈希，**不写任何东西**。
 *
 * 范围与 sage-mem 自己「眼里的记忆」保持一致：走 `isMemoryEntry()` 同一道闸门
 * （`.md` + 非保留目录项 + 非冲突副本）。好处是两边口径不会分叉 ——
 * 同步报告里出现的文件名，一定也是检索/注入能看见的那些。
 *
 * 为什么不复用 `scanMemoryDirDetailed()`：那个带缓存与代次判断，为「每轮注入都要跑」
 * 设计；这里是一次性命令，缓存只会让第二次检查读到过期结果。
 */
import { createHash } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isMemoryEntry } from '../memory/naming.js'

/**
 * 扫一遍记忆目录，返回 `文件名 → sha256`。
 *
 * @param {string} memoryDir
 * @returns {Promise<{files: Map<string,string>, skipped: number}>}
 */
export async function localManifest(memoryDir) {
  let names
  try {
    names = await readdir(memoryDir)
  } catch (err) {
    const code = err?.code ?? 'unknown'
    throw new Error(`读不到记忆目录（${code}）：${memoryDir}`)
  }

  const files = new Map()
  let skipped = 0

  for (const name of names.sort()) {
    if (!isMemoryEntry(name)) {
      skipped += 1
      continue
    }
    let buf
    try {
      buf = await readFile(join(memoryDir, name))
    } catch {
      // 单个文件读失败（权限、正在被写、链接断了）不该让整次检查失败 ——
      // 记成跳过，报告抬头会写出来。
      skipped += 1
      continue
    }
    files.set(name, createHash('sha256').update(buf).digest('hex'))
  }

  return { files, skipped }
}
