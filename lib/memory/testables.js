/**
 * **仅供测试**的只读出口（2.33.x 从 `lib/index.js` 末尾的 `export const __testables` 整段搬来）。
 *
 * 为何搬：组合根卡在 1000 行 / 20 条本地 import 两条硬线上，而这个对象的内容物
 * 全部来自 `memory/` 下层（`frontmatter.js` 的解析器、`retrieval.js` 的双字打分与名额裁剪、
 * `config.js` 的上限常量）—— 它本来就不该让组合根替它 import 一遍那三份模块。
 * 搬过来顺带还回一条 import 名额（`./memory/retrieval.js` 原来只服务这一个对象）。
 *
 * ⚠️ 组合根仍然 `export { testables as __testables }` 转发一次，**导出名不变**：
 * 消费方是四个测试套件（`test/inject-test.mjs` / `test/retrieval-test.mjs` /
 * `test/memory-tools-test.mjs` / `test/archive-test.mjs`），它们读的是 `lib/index.js` 上的
 * `__testables`。搬迁与改名是两件事，不该混在同一个改动里。
 *
 * 检索这条链（frontmatter 解析 → 双字打分 → 名额裁剪）没有任何对外可见的调用面：
 * 想验证「写了 aliases 之后换个说法能不能命中」，否则只能起一个真的 DSH 端到端跑一遍。
 * 把这些纯函数露出来是为了能写断言，**不是给外部用的 API**，别依赖。
 */
import { parseAliases, parseBaseline, parseBaselinePriority, parseFrontmatter, parseTags } from './frontmatter.js'
import { ageDays, bigrams, score, selectBaseline, selectRelevant } from './retrieval.js'
import { MAX_BASELINE, MAX_CHARS_PER_FILE, MAX_RESULTS, MAX_SESSION_BYTES, RECALL_DISCIPLINE, STALE_DAYS } from './config.js'

export const testables = {
  bigrams,
  score,
  parseFrontmatter,
  parseAliases,
  parseBaselinePriority,
  parseBaseline,
  parseTags,
  ageDays,
  selectRelevant,
  selectBaseline,
  limits: { MAX_RESULTS, MAX_CHARS_PER_FILE, MAX_BASELINE, MAX_SESSION_BYTES, STALE_DAYS },
  recallDiscipline: RECALL_DISCIPLINE,
}
