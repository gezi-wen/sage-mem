/**
 * 读一个 JSON 文件：读不到 / 解析失败都返回 null。
 *
 * autodream 的配置与快照清单、file-lease 的锁与接管标记都走这里 ——
 * 文件损坏不该拖死流程，由调用方决定 null 怎么降级。
 */
import { readFile } from 'node:fs/promises'

export async function readJson(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'))
  } catch {
    return null
  }
}
