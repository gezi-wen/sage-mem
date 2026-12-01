# sage-mem 路线图（2026-12-01 更新 · 2.26.1）

> **发布流程现状（已落地，不用再改）**：push `v*` tag → `.github/workflows/publish.yml`
> （Trusted Publishing / OIDC，无 token、无 OTP、带 provenance）。tag 必须等于 `package.json` 版本。
> 预演：Actions 页面 Run workflow（`dry_run=true`，会临时改版本号跑 `--dry-run`，不发布）。
>
> **口径**：一版一件事。每版收尾同时更新 CHANGELOG、双语 README 锚点、`.release-notes.md`。

---

## 2.12.0 ·「初始记忆」→ **已发（2026-11-17）**，形态改了

原计划：安装后按需写 3–5 份默认记忆（`feedback_*` / `reference_*` 骨架），挂在实验开关后面。

**实际做法（当天推翻，见 `docs/decisions.md` D46）**：**插件一个记忆文件都不写**。改成一张卡：一段可复制 / 可下载的初始化提示词，用户把它粘给会话里的 agent，由 agent 先查已有文件、再建索引 `MEMORY.md`、流水 `session-log.md` 与三条起步记忆。**卡片位置 2.12.1 定了「实验性」页签顶部**。

**验收（已达成）**：提示词含防覆盖条款 / 索引与流水格式 / 三条起步记忆 / 收尾自检；界面有复制 + 下载 + 复制失败兜底；整个流程零写盘（`client-render-test` 第 28 组守着）；`test/initial-guide-test.mjs` 37 条断言。

---

## 2.14.0 · 记忆治理 —— **已发（2026-11-19）**

- **归档件名收短**：slug 40 → 16 code point，尾部加 4 位**正文**短 hash（`<原名>-<slug≤16>-<YYYYMMDD>-<hash4>.md`）。
  旧归档件不迁移；撞名仍是硬拒绝。
- **孤儿归档件检测**：体检新增 `orphans`（`no_source` / `duplicate`），**不进 problems**。
- **索引瘦身提案**：`indexProposals`，**只报不改**，走「复制修复提示词」。
- **`detail` ReferenceError**：搬到 `05-shared.js`；`client-scope-test` 第 7 组按作用域守这一类。

**明确不做（写在这里，免得下次重开）**：索引一键写盘（没有备份机制之前不开）；合并同主题行；
把超长节搬进 archive（复用不了 `planTrim`）。详见 `docs/decisions.md` D47。

---

## 2.15.0 · 待办看板收尾 —— **已发（2026-11-20）**

原计划叫 2.13，2026-11-19 因为先做治理而跳号；五项原样并进这一版（版本号只能往上走，
所以它们没有以 2.13.x 的名字出现过）。

1. **完成项留档自动化** ✅ —— 待删除块上的**「搬进流水」**：先追加 `session-log.md`、再删清单行；
   正文照抄、已记过的跳过（所以重试安全）、不可撤销（搬完清空撤销栈）。
2. **撤销栈可配** ✅ —— 3–5 步，默认 5；偏好进 `localStorage`，栈本身仍只在内存。
3. **跨文件聚合** ✅ —— `tasks/*/WORKING.md` 的「未完成」节汇总成**只读**区块（新 remote `memory/checkpoints`）。
4. **筛选** ✅ —— 「未完成 / 全部」切换，默认只看未完成；待删除块不受筛选影响。
5. **组展开状态记忆** ✅ —— 按节标题进 `localStorage`；「全部展开 / 收起」不写偏好。

**取舍**：搬进流水为什么不落成 host 工具（一次事务）—— 见 `docs/decisions.md` D48。
**行数余量（2026-11-25 复测）**：`lib/index.js` 876/1000、`lib/typert.host.js` 518/1160、
`lib/autodream/tools.js` 940/1160 —— 都还在线内，但 `tools.js` 已是最接近上限的那个；
下次要往 `lib/` 里加逻辑，先看看能不能放进既有模块的纯函数层，而不是继续往组合根与工具层堆。

---

## 2.19.0 · 搜索覆盖度

对账阶段（2.18.0）把 `search_sessions` 当证据用，而它当时会把自己的局限藏起来：只扫最近若干会话、
片段从行首硬切、预算按未切片的整行长度记账、旧代际静默跳过，零命中一律回「全部会话里没找到」。
这一版只修**说真话**这件事：

- **结果首行是覆盖率**：可用 / 进队（上限 40）/ 完整搜索 / 只读到一部分 / 读不动 / 因上限没看 /
  因输出预算没开始 / 旧格式未读 / 枚举失败。
- **两条轴分开**：`complete` 只说输入覆盖，`truncated` 只说输出被裁；「完整但被裁」是合法组合。
- **片段以关键词为中心**、每段最多 500 字；**8000** 是片段总预算（不是整份输出上限）。
- **零命中分两种说法**，不完整时必须限定范围并写明「这不等于会话里没有」。
- **对账 prompt 加一条纪律**：覆盖不完整时的零命中不能当成「过时 / 该归档」的反证。

**明确不做（写在这里，免得下次重开）**：扩大扫描面（要先做逐帧早停 / 流式）；读 v3 与无版本代际
（只计入覆盖率）；把 `search_sessions` 从「字符串返回」改成结构化返回（`llm-loop` 只吃字符串）。
理由见 `docs/decisions.md` D50。

**下一步的门槛**：`lib/autodream/session-search.js` 的枚举 + 读取是串行的，扩面之前必须先有早停。

---

## 2.19.1 · 开发安装统一（PATCH）

没有人改功能，改的是「怎么把仓库装起来」。以前有两套写法：README 让人 `npm install`，CI 却在装之前
**临时从 `package.json` 删掉** `@deepseek-ai/dsh-skill-filesystem` 这个 peer、手写五个版本号、
装完再还原，`publish.yml` 又复制了一遍。结果是谁也复现不了谁，仓库里也没有锁。

根因是声明：那个 peer 写的是 `"*"`，npm 对空范围走 `latest` 标签解析，而它的 `latest` 停在
`0.0.1-rc.3` 那一代 —— 旧链的 `dsh-session` 要求 `dsh-typert-protocol@^0.0.1-rc.5`，与仓库自己声明的
`>=0.1.2-rc.1` 落在同一个槽位、没有交集。修法是把声明补对，不是继续绕：

- **两侧镜像**：四个与宿主共享实例的 dsh 包同时写进 `devDependencies`（**精确版本**）与
  `peerDependencies`（范围），这是官方对「需要与宿主共享实例的包」的要求。
- **收窄最后一个 peer**：`skill-filesystem` 从 `"*"` 改成 `">=0.1.2-rc.1"`，与另外两个同风格。
- **单一入口**：`node scripts/install-dev.mjs`（默认 `npm ci`）—— 本地、`test.yml`、`publish.yml`
  都是这一条；`--refresh-lock` 才重写锁，普通路径绝不改 `package-lock.json`。
- **锁入库**：`package-lock.json` 成为依赖树的权威；`npm ci` 会核对它与 `package.json` 是否一致。
- **发布步不抽 reusable workflow**：npm 的 Trusted Publishing 绑「仓库 + workflow 文件名」，
  抽成 `workflow_call` 会让 provenance 身份变成调用方。只共用安装脚本，不共用发布步。

**明确不做**：改回临时摘 peer / `--legacy-peer-deps`（实测会把显式列出的 peer 也跳过，35 个套件成片红）；
把发布步搬进可复用 workflow；用 `overrides` 掩盖 peer 代差（那只是把冲突压下去，两家各自的 peer 要求
仍然对不上）。理由与实测细节见 `docs/decisions.md` D51。

---

## 2.20.0 · 跨进程状态写租约（MINOR）

`locked.json` / `access.json` 的整份 RMW 由共享 `file-lease` 原语串行；autodream 运行锁同步迁移。
只承诺同一本地卷、同一 stateRoot、sage-mem 自身写入；不是多文件事务。台账抢锁失败不摘 pending，
dead-key 回收在锁内逐个确认文件不存在。证据：真实双进程 120/120、60/60、竞争恰好 1 胜；父提交实测 61/120、30/60。
明确不做：把 `MEMORY.md` / settings / conflicts 顺手塞进本版；把 TTL 锁说成 fencing 事务；跨设备合并。
详见 D52。

---

## 2.20.1 · 过期锁接管竞态修复（PATCH）

四进程同时接管一把过期锁时，2.20.0 会出现两个赢家。修法：rename 前再 stat、复核后同一轮立刻创建新锁、
失败退避加抖动。四进程测试已恢复并连续 20 轮绿；2.20.0 父提交 10 轮红 2 轮。另在两个真实 DSH 宿主上
共用同一状态根、各锁 40 文件，连跑 3 轮 80/80。详见 D53。保证范围不变。

---

## 2.21.0 · 删除身份守卫（MINOR）

列表带内容 revision；面板确认删除时回传；宿主先原子接管再核对实物，确认后文件被改过就还回、拒绝删除。
旧调用不传 opts 仍兼容但留 warn。`.deleting-` 残留纳入体检。证据见契约 6.12 / 边界 C13。
下一步 2.22.0：回滚写回的身份守卫，外部新写入时跳过并报告。

---

## 2.22.0 · 回滚写回守卫（MINOR）

回滚前核对「运行结束后那一版」：用最后一条 change 的 `after.sha256`，未改文件用快照 sha。
外部改过的文件跳过并报告，整目录与文件级同一闸，不做自动合并。证据见契约 6.13 / 边界 C14。
同版附带修复过期锁接管：新增 `.steal` 独占标记，堵住 Node24 抓到的 0/2 赢家竞态（D56）。

---

## 2.23.0 · 收尾（PATCH）—— **已发（2026-11-29，拆成 2.23.0 / 2.23.1 / 2.24.0）**

三笔小债，一次清掉，每笔一版：

1. **删 `use` 死字段** —— `access.js` 的解析（58/64/68）与累加（152/307/340）六处 + `recordUse()` 定义（178）+ `access-v2-test.mjs` 断言。全库零调用点、界面零展示，删了不改任何行为。
2. **对账结果进整理声明** —— 2.18.0 的阶段 2.5 真的在跑（2026-11-28 那趟改对三处过时版本号），但 `report.js` 里 grep `reconcile` 零命中，也就是说「挑了几条候选、每条结论如何」永远不出现在报告里，记忆里定的验收标准没法验证。
3. **冲突副本挡在 `isMemoryEntry` 门外** —— 现在 `x.sync-conflict-*.md` 会被当正常记忆读进去（源码 + 实测双证，跨 agent 调研 §2.1）。现在没开同步所以没爆，但一旦挂网盘/Syncthing 就是静默污染。

> **实际发出去的编号**：① 删 `use` 死字段 → `2.23.0`；③ 冲突副本挡在门外 → `2.23.1`；② 对账结果进整理声明 → `2.24.0`；其后 `2.24.1` 是致谢重写的纯文档版。三笔债都清了，只是没有按原计划挤在同一个编号里。

---

## 2.25.0 · 读侧：白名单导出 + 只读 MCP —— **已发（2026-12-01）**

`.sage-mem/mirror/` + 白名单（默认 `project_*` / `reference_*`，四种粒度：前缀 / tags / 逐条包含 / 逐条排除）+ 增量导出（轮询 45s + `fs.watch` 非递归 + 10s 防抖，按**副本自己的内容 sha** 判增量）+ `127.0.0.1:7461` 只读 MCP（`memory_search` / `memory_read` / `memory_list`）+ 副本 `MEMORY.md` 重新生成 + 面板第 6 页「外部访问」。

设计全文见 `docs/2.25.0-plan.md`；取舍见 D57 / D58；验收记录见 `docs/2.25.0-progress.md` 第 0 节。

---

## 2.26.0 · 写侧：外来提交 + 归并器 —— **已发（2026-12-01）**

`intake/agents/<来源>/pending/` + `memory_submit`（`kind: new` / `patch`，必带 `source`，格式错在入口就拒）+ `initialize.instructions` 的格式说明 + **独立归并器**（只出提案：`create` / `conflict` / `manual` / `reject`）+ 面板「外部来件」卡（并在「外部访问」页里，不新开页签）。

三条硬边界：只有 `create` 能落库（排他创建、不覆盖）；`patch` 永不自动写主库；外来提交写不了 `user_*` / `feedback_*`。设计见 `docs/2.26.0-plan.md`，取舍见 D59 / D60。

---

## 跨 agent 共享（原编号 3.0.0）—— **已由 2.25.0 + 2.26.0 完成，不再单独发版**

**方案全文**：本机记忆里的《跨 agent 记忆共享》调研（49 个子代理扫 7156 个插件、49 个真跨 agent 实证；该文档不随本仓库发布）

**一句话**：不靠权限拦，靠可见性管。主库经白名单过滤导出成副本给外面读，外面只能提交、不能改。

- **2.25.0 读侧（已发 2026-12-01）**：`.sage-mem/mirror/` + 白名单（默认 `project_*`/`reference_*`）+ 增量导出（轮询 45s + `fs.watch` 非递归 + 防抖 10s）+ HTTP MCP 只读端点 + 副本 `MEMORY.md` 重新生成
- **2.26.0 写侧（已发 2026-12-01）**：`.sage-mem/intake/agents/<agentId>/pending/` + `memory_submit`（`kind: new`/`patch` 双格式，必带 `source`，格式错在入口就拒）+ `initialize.instructions` 格式说明 + **独立归并器**（不复用 autodream）+ 面板「外部来件」
- **2.26.1（已发 2026-12-01）**：补面板轮询间隔输入框 + 补 `memory_submit` 开关三态的断言

**所以没有 `3.0.0` 这个版本了**：跨 agent 共享是纯新增、默认关、老设置不用迁移 —— 按本仓库的 SemVer 判据（MAJOR = 破坏性变更），它落不进 MAJOR。它已经以 2.25 / 2.26 / 2.26.1 三个 MINOR/PATCH 发完了。

**明确不做**：每 agent 三档权限（被白名单暴露取代）、按敏感度迁移现有记忆目录（按标签白名单零迁移）、试图阻止别的 agent 读主库（单用户下 ACL 无效）。

---

## 2.27.0+ · 一核多 adapter —— **暂缓，且与「多 agent 共享」无关**

**这一条以前被写在上面的「跨 agent 共享」段里，是误导**：别的 agent 用不用得上你的记忆，取决于「有没有一个 HTTP 端点 + 一个来件目录」，**不取决于引擎在谁手里**。Claude Code / Cursor / Codex 通过 MCP 用上副本与队列，一行 core 代码都不需要。

抽 core 的真实动机只有一个：**让第二个运行时复用同一份引擎实现**。例如 DSH Go（手机端是 Go 写的）要跑同一套检索与注入逻辑，TS 引擎在它里面跑不起来；那时才需要把「存储格式 / 检索 / 注入组装 / 索引」下沉成零宿主依赖的 core，DSH 降为 adapter。

**触发条件（缺一不做）**：
1. 真的出现第二个运行时（不是第二个 agent），且它要**读同一份主库**而不是读副本；
2. 或者主库要嵌进一个非 Node 的程序里。

**代价**（记在这里，免得下次重开）：动的是注入链，全库最贵的一段；靠 11 个 golden 场景 + 6200 条断言兜底；用户可感知变化为零 —— 纯架构投资。最小切片是先抽 `search` / `inject` 只读路径 + byte-stable snapshot（约两小时能验通不通），绿了再迁 `write` / `sessionEnd`。

---

## 4.0.0 · 跨设备（大版本）

**为什么是现在最值得做的一版**：`intake/` 与归并器已经建好（2.26），跨设备复用同一套「先批后写」，只需把入口从 `intake/agents/` 换成 `intake/devices/<deviceId>/`。

不自研同步、不套邮局；Syncthing 可行但要常驻进程。目标：一份记忆在两台机器上可读、冲突可裁决。
先读 `docs/cross-device-sync-research.md`，别重复调研。


---

## 常驻清单（每版都做）

1. `npm test` 全绿（含 build-fresh / client-render-test / release-test / structure-test / suite-registry-test / **todo-board-render-test**）；
2. 脱敏：工作区文件 + 全部 git 历史 + 提交信息 + 发布物，四查 + **逐行通读**；
3. 版本面：`package.json` ↔ CHANGELOG 最新节 ↔ 双语 README 锚点 ↔ tag，四处同号；
4. 界面快照：`npm test` 已覆盖比对（`client-snapshot-test.mjs`，2.17.1 起）；**有意改界面**才 `node test/client-snapshot-test.mjs --update`，并把原因写进 CHANGELOG；
5. 发布：push tag，等 CI 绿；Release 用 `.release-notes.md` 当正文；
6. 装机与记忆：更新 `project_sage-mem.md` 的发布面段落。
