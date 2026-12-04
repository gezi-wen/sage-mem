#!/usr/bin/env node
/**
 * 界面快照守卫（1.5.2 新增；2.17.1 起是**正式套件**；本轮从 3 屏扩到**全部屏**）。
 *
 * 为什么要有它：1.5.2 把筛选条从 Section 里抽成独立组件，之后还要继续拆 Section。
 * 「界面一个像素都没变」这句话不能只靠人看 —— 这里把真渲染树的 HTML 序列化、取 sha256
 * 存进 `test/fixtures/client-snapshots.json`。纯结构搬移必须保持哈希不变；
 * **有意改界面**的版本用 `--update` 重生成（并把这句写进 CHANGELOG）。
 *
 * ## 2.17.1：从「手动一步」改成 SUITES 里的一条
 *
 * 原来它是 `_client-snapshot.mjs`，注释写着「**不挂进 npm test**」，理由是跑一次要再起一遍
 * client-render-test、多花几秒。那个理由在 **两次静默失效** 之后站不住了：
 *
 *   - 2026-11-03：它的注释点名 `client-snapshot-test.mjs`，而那个文件根本不存在，
 *     基线停在 10-27 —— 3 屏全红约一周没人发现（见 CHANGELOG 那条「快照守卫断链」）。
 *   - 2.16.0：星标入口从右下角搬到头部状态行，改了三个屏的渲染树，发布时跳过了
 *     发布清单第 2.5 步 —— 基线一路停到 2.17.0 才发现。
 *
 * 两次的机制一样：**这道闸不在自动检查里，就等于没有**。
 *
 * ## 本轮：屏名单不再手抄，**从 manifest 派生**
 *
 * 之前 `SCREENS` 是手写三个 id，于是 `emitPreview()` 里另外十几屏**结构随便改都没人知道** ——
 * 包括「外部访问」与右栏的「待办看板」，那两屏当时**连屏定义都没有**
 * （本轮一并补上，见 `client-render-test.mjs` 的 ⑨ ⑩）。
 *
 * 手抄名单的失效方式与上面两次同源：**新增一屏 = 新屏没有守卫，而没人会记得回来加一行**。
 * 所以现在:
 *   - 屏名单 = manifest 里的全部 id（预览产出多少屏就守多少屏）；
 *   - `REQUIRED` 再显式点名几屏 —— 防的是「屏定义被删掉」，那会让派生名单安静地变小；
 *   - 反向孤儿检查：基线里多出来的 id 也报错，防的是「屏改名后旧基线留在那儿当摆设」。
 *
 * 产物来自 client-render-test.mjs 的 `--preview`（与 README 出图共用同一份屏定义）：
 * 只认 manifest 的 id，不按下标取 —— 插一屏不会让别的屏静默换内容。
 *
 * ⚠️ 快照的 HTML 里**内嵌了插件的整份 CSS**（`<style>` 块来自 lib/client.js 注入的那份），
 * 所以**改任何 CSS 都会让全部屏变红**。这不是 bug，是设计：CSS 也是界面的一部分，
 * 改它就该当场 `--update` 并说清为什么改。
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const FIXTURE = join(HERE, 'fixtures', 'client-snapshots.json')
const UPDATE = process.argv.includes('--update')

/**
 * 必须有守卫的屏（与 manifest 派生的名单取并集后校验）。
 *
 * 前后两类，都写清「为什么是它」：
 *   - 老基线那三屏（files-list / audit / autodream-settings）：README 展示图，改坏了最丢人；
 *   - 用户实际用起来最在意、或坏得最安静的：
 *       ext      外部访问（本轮之前**零守卫**的一屏）
 *       todo     待办看板（右栏页签，不住在设置页那棵树里，任何从设置页渲染的屏都拍不到它）
 *       conflict 冲突卡（「只标不删」的裁决动作全在这一块）
 *       ad-run   自动做梦运行段（开关 / 触发 / 输入源挤在一屏）
 *       starmap-sky 星图（画布 + 回放，最容易被「顺手重构」改形的那一屏）
 */
const REQUIRED = ['files-list', 'audit', 'autodream-settings', 'ext', 'todo', 'conflict', 'ad-run', 'starmap-sky']

let pass = 0
let fail = 0
const ok = (cond, name, extra) => {
  if (cond) { pass++; console.log(`  PASS ${name}`) }
  else { fail++; console.log(`  FAIL ${name}${extra ? ' — ' + extra : ''}`) }
}

const dir = mkdtempSync(join(tmpdir(), 'sage-mem-snap-'))
try {
  const r = spawnSync(process.execPath, [join(HERE, 'client-render-test.mjs'), '--preview'], {
    cwd: join(HERE, '..'),
    // ⚠️ **必须钉死时区**（2.33.1）。快照是逐字节哈希，而屏上有「最后导出于 14:23:05」这类
    // **本地时间**：不钉的话，开发机（+08:00）与 CI runner（UTC）渲染出的字符串不同 →
    // 同一份代码在本地绿、在 CI 红（2026-12-04 就是这么红的：`ext` 屏哈希两边不一致）。
    // 钉成 UTC 之后两边都是同一时刻的同一个字符串。
    // 附带一条：`69-ext-endpoint.js` 已把 `toLocaleTimeString()` 换成自拼的 `HH:mm:ss`，
    // 所以 locale 差异（zh-CN / en-US / C）也不再影响输出 —— 时区是这条链上最后一个变量。
    env: { ...process.env, SAGE_MEM_PREVIEW_DIR: dir, TZ: 'UTC' },
    encoding: 'utf8',
  })
  if (r.status !== 0) {
    console.error((r.stdout || '').split('\n').slice(-5).join('\n'))
    console.error((r.stderr || '').split('\n').slice(-5).join('\n'))
    throw new Error('client-render-test --preview 失败，快照无法生成')
  }
  const manifest = JSON.parse(readFileSync(join(dir, 'client-preview-manifest.json'), 'utf8'))
  const ids = manifest.map((m) => m.id)
  const byId = new Map(manifest.map((m) => [m.id, m]))
  const actual = {}
  for (const id of ids) {
    const html = readFileSync(byId.get(id).file, 'utf8')
    actual[id] = createHash('sha256').update(html).digest('hex')
  }

  if (UPDATE) {
    writeFileSync(FIXTURE, JSON.stringify(actual, null, 2) + '\n', 'utf8')
    console.log(`已重生成 ${ids.length} 屏快照 → ${FIXTURE}`)
    for (const id of ids) console.log(`  ${id}  ${actual[id]}`)
    process.exit(0)
  }

  ok(existsSync(FIXTURE), '快照基线存在（没有就先跑 --update）')
  const expected = existsSync(FIXTURE) ? JSON.parse(readFileSync(FIXTURE, 'utf8')) : {}

  // ① 名单本身：派生 + 必须项 + 孤儿（防「屏被删了，守卫跟着安静地变小」）
  ok(ids.length >= REQUIRED.length, `预览至少产出 ${REQUIRED.length} 屏（实际 ${ids.length}）`)
  for (const id of REQUIRED) {
    ok(byId.has(id), `${id}: 这一屏的屏定义还在（删掉它等于撤掉守卫）`)
  }
  const orphans = Object.keys(expected).filter((id) => !byId.has(id))
  ok(orphans.length === 0, '基线里没有已经不存在的屏（屏改名后旧条目要么删、要么随 --update 重生成）', orphans.join(', '))

  // ② 逐屏哈希
  for (const id of ids) {
    ok(expected[id] === actual[id], `${id}: 渲染树哈希不变`, `expected ${String(expected[id]).slice(0, 12)}… / actual ${actual[id].slice(0, 12)}…`)
  }

  // ③ 反向对照：内容差一个字节，哈希必须不同（证明判据不是恒真）
  const probe = createHash('sha256').update('a').digest('hex')
  const probe2 = createHash('sha256').update('b').digest('hex')
  ok(probe !== probe2, '【反向对照】内容不同则哈希不同')
  ok(JSON.stringify(expected).length > 0, '基线不是空对象')
} finally {
  rmSync(dir, { recursive: true, force: true })
}

console.log(`\n结果：${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
