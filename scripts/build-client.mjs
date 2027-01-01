/**
 * sage-mem client 拼接构建（零依赖，只用 node: 内置）。
 *
 * `lib/client.js` 是**提交进仓库的产物**，也是 `package.json` 的 `exports["./client"]`
 * 指向的那一份 —— 宿主与消费者不需要构建、不需要改 `files`、`pnpm pack` 照旧。
 * 这个脚本只解决「以后在哪儿写代码」：改 `client/*.js` → `npm run build:client` → 覆盖产物。
 *
 * 三条约定：
 *   1. **分片顺序写死在下面的数组里**（不靠文件名排序：显式列表更可读，改名也不会把顺序搞乱）；
 *   2. **用 Buffer 拼接**，产物必须与分片逐字节相同 —— 任何编码层面的自作聪明（BOM、行尾
 *      转换、末尾补换行）都会让 `test/build-fresh.mjs` 的漂移守卫失效；
 *   3. 被当模块 import 时**不写盘**（`test/build-fresh.mjs` 只借它的顺序表与拼接函数）。
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { join } from 'node:path'

const ROOT = fileURLToPath(new URL('..', import.meta.url))

/**
 * 分片清单（**唯一**的顺序来源）。
 *
 * 切点都落在顶层语句边界上，拼起来才是一个完整文件 —— 单看某一分片不保证能 parse。
 * ⚠️ 这文件里有**两处同名声明**（两个 `TYPERT_REMOTE`、两份 `CSS`），分属两个模块作用域：
 * 它们分别在 `10..13`（StarmapRuntime 那个 IIFE 里）与 `20..80`（工厂主体里），**别合错**。
 */
export const CLIENT_PARTS = [
  'client/00-header.js', // 文件头注释 + __ModuleLoader__.load 包装开头
  'client/05-shared.js', // 1.4.0：跨屏共享的小基元与类型词表（只此一份）
  'client/10-starmap-head.js', // StarmapRuntime IIFE 头：常量 / 纯函数 / Markdown 渲染 / overlay store
  'client/11-starmap-styles.js', // 星图那份 CSS（同名第一份，IIFE 作用域内）
  'client/12-starmap-render.js', // 渲染层：WebGL 星野 + canvas2d 兜底
  'client/13-starmap-panel.js', // 星图主体 / 按需重绘 / 诞生回放 / 全屏 overlay / 右缘浮标 + IIFE 收尾
  'client/20-codecs.js', // 手写 strict codec（浏览器无 zod）
  'client/30-descriptors.js', // 主模块的 TYPERT_REMOTE 描述符表
  'client/40-styles.js', // 主模块那份 CSS（同名第二份，工厂作用域内）
  'client/41-native-theme.js', // 2026-12-18：DSH 原生主题皮肤层（token + Dock + 组件视觉，纯 CSS，无业务）
  'client/50-shared-ui.js', // TYPE_META / frontmatter 纯逻辑 / Chip・Card・ArchivedCard / 体检・候选・原样编辑面板
  'client/55-i18n-memory-zh.js', // 1.9.0：settings.memory 的 zh 字典（纯数据；必须在 glue 之前）
  'client/55-i18n-memory-en.js', // 1.9.0：settings.memory 的 en 字典（纯数据；必须在 glue 之前）
  'client/55-i18n-memory.js', // 1.9.0：NS / i18nFill / i18nZh / t / typeLabel / tabLabel / setupI18n 胶水（依赖前两份字典；必须在用词的 50 分片之后、60+ 之前）
  'client/56-health-prompt.js', // 2.6.0：库健康的「复制修复提示词」—— 纯函数拼提示词 + 剪贴板 + 复制失败兜底
  'client/60-autodream-panel.js', // 「自动做梦」面板
  'client/62-archive-settings.js', // 「自动归档」面板（三档策略 + 三个阈值；v0.9.9 独立成页）
  'client/64-lab-settings.js', // 2.9.0：「实验性设置」面板（MMR 去重开关；只放会改变选材的开关）
  'client/65-tidy-scope.js', // 2.10.1：体积治理的「不参与整理的文件」（保护名单 chips + 勾选面板）
  'client/66-initial-guide.js', // 2.12.0：初始记忆提示词的正文（唯一真相源，纯字符串组装）
  'client/67-initial-guide-card.js', // 2.12.0：上面那段提示词的卡片（展开 / 复制 / 下载 / 复制提醒）
  'client/68-external-settings.js', // 2.25.0：「外部访问」一屏（白名单 + 逐条勾选 + 只读端点状态）
  'client/69-ext-endpoint.js', // 2.32.0：端点状态那两行（纯派生，从 68 搬出）
  'client/69-ext-guide.js', // 2.31.0：接入片段（贴进别的 agent 的规则文件）
  'client/69-ext-intake.js', // 2.30.0：外部来件（写侧）—— 2.30.0 从 68 拆出：读侧与写侧本来就是两件事
  'client/70-ext-sync.js', // 3.0.0：跨设备差异卡（只列 origin='sync' 且还开着的记录）+ 行级 diff 纯函数
  'client/71-sync-panel.js', // 3.1.0：跨设备同步卡（主机 / 远端目录 / 检查・拉取・推送）+ 它自己的样式
  'client/72-files-view.js', // 1.5.3：文件列表这一屏（纯渲染，状态在上层）
  'client/74-filter-bar.js', // 1.5.2：筛选条（只吃 props，语义在 Section）
  'client/70-memory-panel.js', // 记忆管理 Section：文件列表 / 筛选 / 归档 / 工具面板 / tab
  'client/76-sidebar-entry.js', // 1.8.0：侧栏入口（sidebar.panellist + main 整页 + 即时开关）
  'client/78-entry-visibility.js', // 2.7.0：界面入口三选一（能力探测 / 槽位增删 / EntryChooser）
  'client/79-todo-board.js', // 2.11.0：实验性「待办清单」右侧栏看板（解析 / 行级手术 / 注册与热开关）
  'client/80-apply.js', // inject + apply(ctx) + 收尾
]

/** 产物路径（相对仓库根）。 */
export const CLIENT_OUT = 'lib/client.js'

/** 按顺序读回所有分片并拼成一个 Buffer（不写盘）。 */
export function concatClient() {
  return Buffer.concat(CLIENT_PARTS.map((rel) => readFileSync(join(ROOT, rel))))
}

/** 拼接并覆盖产物，返回 { bytes, files }。 */
export function buildClient() {
  const out = concatClient()
  writeFileSync(join(ROOT, CLIENT_OUT), out)
  return { bytes: out.length, files: CLIENT_PARTS.length }
}

// 直接 `node scripts/build-client.mjs` 才写盘
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const r = buildClient()
  console.log(`${CLIENT_OUT} ← ${r.files} 个分片，${r.bytes} 字节`)
}
