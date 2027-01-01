/**
 * 共享版本工具（宿主侧）：当前安装版本 + 轻量版本比较 + 仓库地址。
 *
 * 为什么放 shared：`lib/update.js`（更新检查）与 `lib/mirror/mcp.js`（端点自报版本）
 * 都要读当前版本；mirror 是下层，不该反向依赖根目录的 update.js。
 *
 * ⚠️ **当前版本一律运行时读自己的 `package.json`**，绝不内联常量：
 * 客户端 bundle 是构建期产物，如果版本号在构建时被写死，那么「先 build 再 bump」
 * 的发布流程会让插件永远拿旧常量去比最新 release —— 于是它**对自己报「有新版本」**，
 * 而其实已经是最新的。运行时读文件没有这个时间差。
 */
import { readFile, stat } from 'node:fs/promises'

/** 仓库与接口（单一事实源：界面上的「看更新内容」也指向它）。 */
export const REPO_SLUG = 'gezi-wen/sage-mem'
export const REPO_URL = `https://github.com/${REPO_SLUG}`
export const RELEASES_URL = `${REPO_URL}/releases`
export const RELEASES_LATEST_API = `https://api.github.com/repos/${REPO_SLUG}/releases/latest`

/** 本文件在 `lib/shared/`，往上两级才是仓库根。 */
const PACKAGE_JSON_URL = new URL('../../package.json', import.meta.url)

/**
 * package.json 版本的轻量缓存：键是 `mtimeMs + size`。
 *
 * 每次调用仍做一次 stat（比读文件 + JSON.parse 便宜得多），只有两者都没变才命中；
 * 发布/升级会改写 package.json，mtime 与 size 至少变一个，因此不会永久陈旧。
 * 读盘/解析失败时不保留旧值（下一次调用重新尝试），保持「读不到就回空串」的原语义。
 */
let versionCache = null

/** 当前安装的版本；读不到就回空串（宁可不提示，也不误报）。 */
export async function currentVersion() {
  try {
    const before = await stat(PACKAGE_JSON_URL)
    if (versionCache && versionCache.mtimeMs === before.mtimeMs && versionCache.size === before.size) {
      return versionCache.version
    }
    const raw = await readFile(PACKAGE_JSON_URL, 'utf8')
    const pkg = JSON.parse(raw)
    const version = typeof pkg?.version === 'string' ? pkg.version : ''
    // 读盘期间文件又变了：本次仍返回读到的值，但不写缓存（否则旧正文会绑在新 mtime 上永久陈旧）。
    const after = await stat(PACKAGE_JSON_URL)
    if (after.mtimeMs === before.mtimeMs && after.size === before.size) {
      versionCache = { mtimeMs: after.mtimeMs, size: after.size, version }
    } else {
      versionCache = null
    }
    return version
  } catch {
    versionCache = null
    return ''
  }
}

/**
 * 简易版本比较：数字段逐位比，忽略 `v` 前缀与预发布后缀（`-rc.1` 这种不参与）。
 *
 * **故意不引 semver 依赖**：这里只回答「有没有更新的正式版」，
 * 预发布前缀的比较规则（`1.0.0-rc.1 < 1.0.0`）不在这个问题的范围内。
 * @returns {number} a > b 返回正数，a < b 返回负数，相等返回 0
 */
export function compareVersions(a, b) {
  const parts = (v) =>
    String(v ?? '')
      .replace(/^v/i, '')
      .split('-')[0]
      .split('.')
      .map((n) => parseInt(n, 10) || 0)
  const pa = parts(a)
  const pb = parts(b)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0)
    if (diff !== 0) return diff
  }
  return 0
}
