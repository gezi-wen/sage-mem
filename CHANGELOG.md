# 更新日志

本文件从 **0.9.16** 起记录。更早版本看 git 历史与 GitHub Releases。

**读法**：每个版本分「行为变更」「不变」「新增测试」「实测」四段。**行为变更**一段是给升级者看的——
它说明你升级之后会观察到什么不一样；其余三段是给维护者与审查者看的证据。

---

## 3.6.5

> 发布日：2027-01-02

**主题：安全加固、稳定性修复与内部解耦；无新增用户功能，不改变记忆文件格式与配置键。**

版本判定：3.6.5（PATCH）｜理由：修复安全与可靠性问题并做内部重构，用户用法不变

### 行为变更

- **SSH 主机名校验与参数终止**：同步的所有入口统一拒绝前导 `-`、空白、控制字符与非法字符；`ssh` 参数在 host 前加 `--`，避免共享 Tailnet 节点的 `HostName` 被当成选项执行。远端 stderr 只保留前 64 KB，超限追加一次截断标记。
- **本地 MCP 端点加固**：外部访问端点校验 `Host` 只允许 `127.0.0.1:<port>` / `localhost:<port>`；带 `Origin` 时只允许本机同源；`POST` 仅接受 `application/json`（否则 415）。`start()` 单飞，监听失败会清理并关闭 server，`stop()` 断开 keep-alive 连接；空 JSON-RPC batch 返回 `-32600`；GET 与发现文件按实际开关报告 `acceptsSubmissions`。
- **文件与路径安全**：`writeFileExclusive` 新建临时/目标文件统一 `0600` 并 chmod；`resolveStateRoot` 对尾斜杠、分隔符与 win32 大小写做归一化，避免 `SAGE_MEM_STATE_DIR` 静默失效。
- **版本查询缓存**：`currentVersion()` 以 `package.json` 的 mtime+size 做轻量缓存，文件改动、损坏或消失时失效，不再每次读盘。
- **组合根与模块拆分**：5 个 Gateway 从 `lib/index.js` 迁到 `lib/gateways/*.js`（index 仅保留 28 行薄装配与导出）；`memory/util.js` 拆为 `log.js` / `fs-atomic.js` / `async-queue.js`，`memory/scan.js` 拆出 `archive-meta.js` / `checkpoint-scan.js`；旧导入路径保留兼容门面。
- **依赖方向**：`revisionOfBytes` / `revisionOfText` 下沉到 `memory/revision.js`，断掉 `scan ↔ write-protocol` 环；memory 层不再经 `settings.js` / `mirror` 反向依赖上层（外部访问设置与归档阈值改由组合根注入，`exposedByOf` 下沉 `shared/exposure.js`）；`structure-test` 新增传递依赖 BFS 守卫。
- **配置与共享工具**：`memory/config.js` 新增 `createRuntimeConfig({ env, overrides })`，顶层常量保持兼容；版本工具与缓存迁到 `shared/version.js`；两处 `readJson` 合并到 `shared/read-json.js`；MCP 工具改为 `registerTool` 单一注册表。
- **客户端契约与 i18n**：新增 `npm run check:client`（`scripts/check-client-schema.mjs`）从宿主 `TYPERT` / `schemas.js` 对表客户端 47 条 descriptors 与严格 codec 字段面；只校验、不生成 codec，漂移时退出 1。i18n 字典按语言拆为 `55-i18n-memory-zh.js` / `55-i18n-memory-en.js`，`55-i18n-memory.js` 保留胶水。ESM + 打包器评估结论为暂不迁移。

### 不变

- 记忆文件格式、frontmatter、配置键、工具名与参数、界面结构均不变。
- `lib/index.js` 仍默认导出 `MemoryGateway` 并具名导出 5 个 Gateway；`package.json` 的 exports 不变。
- 73 个宽松 codec 仍为手写并逐一登记 allowlist，不自动生成。

### 新增测试

- 全量 `node test/run.mjs` 从 8,776 增至 **9,018 passed, 0 failed**（+242）：覆盖 SSH host 注入、stderr 64 KB 截断、MCP Host/Origin/Content-Type、并发 start/stop 与 EADDRINUSE、空 batch、版本缓存、writeFileExclusive 权限、resolveStateRoot 归一化、createRuntimeConfig 双实例、readJson 合并、BFS 传递依赖、客户端 schema 47 条/88 槽/92 字段与 13 项反向对照、Gateway 拆分后的契约与结构。
- `npm run check:client` 0 漂移，13 项反向对照全过；宿主与客户端 47 条 `sourceLocation` 对齐；`git diff --check` 干净。

### 实测

- 2027-01-02 Windows 本机（Node v24.22.1）：全量 9,018 passed / 0 failed，162.6s；`npm run check:client` exit 0。
- POSIX 权限位断言在 Windows 上按设计跳过，由 Linux CI 执行；typert-loader 的实机宿主加载未在本轮重新验证。

---

## 3.6.4

> 发布日：2027-01-01

**主题：在 `package.json` 里声明数据目录，让备份、迁移与同步工具能自动发现 sage-mem 的状态与记忆。**

版本判定：3.6.4（PATCH）｜理由：新增的是包清单里的数据目录声明与文档说明，不改变运行时行为、配置项或数据格式｜运行时源文件 0；元数据 `package.json` + 文档 2

### 行为变更

- **声明 `dsh.dataDirs`（协议 v2）**：`package.json` 现在声明 `~/.sage-mem`（状态根与记忆的父目录，认 `SAGE_MEM_STATE_DIR`）与它的 `memory` 子目录（认 `SAGE_MEM_DIR`），排除 `*.lock` / `*.tmp`。兼容 `dsh-data-dirs` 协议的备份、迁移与同步工具（如 dsh-config-manager）可以直接发现数据目录；插件运行时不读这份清单，行为不变。
- **搬家时把两个环境变量都设上**：只设 `SAGE_MEM_DIR` 会连状态根一起搬到 `<记忆目录的上一层>/.sage-mem`；第三方工具按环境变量解析，此时若 `SAGE_MEM_STATE_DIR` 没设，清单里的父区域会回落到 `~/.sage-mem`，可能漏掉状态目录。README 里写清了这个边界与建议（同时设 `SAGE_MEM_STATE_DIR`），并修正了「状态目录默认位置」那句容易读成放在记忆目录里面的写法。

### 不变

- 记忆目录、状态根的解析规则与所有运行时行为不变；不改配置键、工具、界面、数据格式。

### 新增测试

- 无运行时改动；`package.json` 的声明已通过 `dsh-data-dirs validate`（2 个区域，0 error / 0 warning）。

### 实测

- 在四种环境变量组合下运行 `resolvePaths()`，与声明逐项对照：默认、只设 `SAGE_MEM_STATE_DIR`、两个都设均能覆盖；只设 `SAGE_MEM_DIR` 时父区域回落，已在 README 明确说明。

---

## 3.6.3

> 发布日：2026-12-31

**主题：3.6.x 审查清扫 —— 0.4.1 服务取用兜底、卸载竞态、槽位注册半失败清理、文档残留修正。**

版本判定：3.6.3（PATCH）｜理由：都是小修与文档校正，无新增能力、无配置/协议/数据格式变化｜运行时源文件 4（`lib/memory/util.js`、`lib/assembly/mirror-mount.js`、`lib/assembly/precompact-mount.js`、`client/79-todo-board.js`）+ 生成物 `lib/client.js` + 文档 2

### 行为变更

- **`warnLog` 不再直接读 `ctx.logger`**：优先 `ctx.get('logger')`，拿不到再试直接属性（包 try/catch），最后回落 `console.warn`；`logger.warn` 自身抛错也回落。0.4.1 严格 inject 下 catch 块里的告警不会变成二次异常。
- **镜像导出的卸载竞态**：`mountMirror.refresh()` 在 `await readExternal()`、`await mcp.stop()`、`await mcp.start()` 之后复查 `disposed`；卸载期间恢复的 refresh 不再起 watcher / poll / MCP 端点（若 `mcp.start` 已在途，立刻停掉）。
- **压缩前提醒的 fiber 守卫**：异步边界后的 `ctx.fiber?.assertActive` 改为 `ctx.get('fiber')` + 保护性属性回落；取不到就跳过这条可选守卫，不再让注入被外层 catch 静默吞掉。
- **待办看板槽位注册半失败清理**：第二个 `slots.inject` 抛错时反序调用已取得的第一槽 disposer，再清空两个句柄，不再残留「正文槽已注册、标题槽未注册」。
- **README 修正**：英文环境变量表最后一行重复乱码删除；`access.json` 字段 `use` 改为 `readRev`（中英文）；兼容性段 peer 口径改为当前 `@deepseek-ai/cordis ^4.0.2`（dev 钉 4.1.0）+ 其余 DSH 包 `>=0.1.2-rc.1`。

### 不变

- 自动整理 / 自动归档 / 外部访问 / 压缩前提醒 / 待办看板的功能语义、配置键、remote、工具与数据格式均未改变；无配置迁移。

### 新增测试

- `test/warn-log-test.mjs`（5 条）：`ctx.get(logger)` 优先、属性回落、严格 inject 取 logger 抛错回落 console、`logger.warn` 抛错回落、sessionId 后缀。
- `test/mirror-mount-test.mjs`（3 条）：读设置 await 期间 dispose → 不启动 watcher / MCP；dispose 后再 refresh 不读设置。
- `test/todo-board-render-test.mjs` 第 5 组（+3 条）：槽位注册半失败时反序清理已注册句柄。
- 全量 `node test/run.mjs`：**8772 passed, 0 failed，105.9 s**。

### 实测

- 本地全量 8772 passed / 0 failed；新增 5 + 3 + 3 条断言随套件通过。

---

## 3.6.2

> 发布日：2026-12-31

**主题：测试稳定性 —— 写后体检接线测试改用轮询等待，不再用固定 sleep 赌异步完成（修复 Node 24 CI 偶发红）。**

版本判定：3.6.2（PATCH）｜理由：仅测试稳定性，不改运行时行为、配置、协议或界面｜运行时源文件 0；测试 1

### 行为变更

- 无运行时行为变化。`test/hygiene-mount-test.mjs` 中首次写台账、补索引、近似重复、修好问题、降级告警有等待由固定 30–80ms sleep 改为 `waitFor` 轮询（上限 3s、10ms 间隔）；负向断言仍保留短等待。

### 不变

- 所有功能、配置键、README 承诺、客户端与产物不变。

### 新增测试

- 无新增断言；原有 117 条断言保留。全量 `node test/run.mjs`：**8761 passed, 0 failed，93.8 s**。

### 实测

- Node 24 CI 在 3.6.0 上曾因 `hygiene-mount-test` 的 30ms 固定等待失败一次（复跑通过）；3.6.2 把正向等待改为轮询，移除该时序依赖；本地全量 8761 passed / 0 failed。

---

## 3.6.1

> 发布日：2026-12-31

**主题：修复 DSH 0.4.1 下 autodream 初始化取 `timer` 服务抛错 —— 定时器退回全局实现，自动整理恢复调度。**

版本判定：3.6.1（PATCH）｜理由：修已有功能在宿主新版本上的兼容性，无新增能力、无设置/协议/数据格式变化｜运行时源文件 1（`lib/autodream/engine.js`）+ 新增测试 1

### 行为变更

- `AutodreamEngine.svc(name)` 在 `ctx.get(name)` 返回 undefined、回落到直接属性时，捕获 Cordis 0.4.1 对未声明 `inject` 的实例抛出的 `cannot get property "timer" without inject`，返回 undefined；`start()` 按既有退化路径改用全局 `setInterval` / `setTimeout`，autodream 不再在启动时初始化失败。
- 正常宿主（`ctx.timer.interval` / `timeout` 可用）与旧宿主（`ctx.get` 不存在、属性可读）路径不变；`ctx.get` 自身抛错仍向上冒，由 `mountAutodream` 捕获并留痕。

### 不变

- 自动整理 / 自动归档行为、配置、remote、工具与前端均不变；不新增定时器语义。

### 新增测试

- `test/autodream-service-test.mjs`（9 条）：ctx.get 优先 / 属性回落 / 严格 inject getter 抛错被兜 / ctx.get 自身抛错仍冒泡；start 退回全局定时器且 dispose 清干净；宿主 timer 助手可用时仍优先使用。
- 全量 `node test/run.mjs`：**8761 passed, 0 failed，约 130 s**。

### 实测

- 独立实验室 `lab3`（DSH 0.4.1-alpha.1，profile `rig-lab3`，独立 `DSH_HOME`，3.6.1 tgz 实体安装）启动到就绪，日志不再出现 `[sage-mem] autodream init failed` 或 `cannot get property "timer" without inject`。

---

## 3.6.0

> 发布日：2026-12-31

**主题：过渡版 1 —— 写后体检 / 时间线阶段提醒 / 压缩前记忆提醒三张卡转正、搬进「自动整理」页；压缩前提醒触发线对齐 DSH 0.4.1-alpha.1。**

版本判定：3.6.0（MINOR）｜理由：三项功能从实验性页搬到「自动整理」页并文案转正 + 压缩前提醒触发线行为修正（旧公式在 1M 窗口上早约 20 个百分点）；无需迁移，配置键与默认值不变｜运行时源文件 7（`lib/precompact/policy.js`、`lib/assembly/precompact-mount.js`、`lib/memory/experimental.js`、`lib/precompact/text.js`、`client/64-lab-settings.js`、`client/70-memory-panel.js`、`client/55-i18n-memory.js`）+ 生成物 `lib/client.js`

### 行为变更

- **页面迁移**：`写后体检`、`时间线阶段提醒`、`压缩前记忆提醒` 三张设置卡从 设置 → 记忆管理 → 实验性 移到 自动整理 页，按发生时机排在自动做梦、自动归档之后：写完一条记忆（写后体检）→ 阶段完成（时间线阶段提醒）→ 上下文快满（压缩前记忆提醒）。实验性页保留页头声明、初始记忆卡、MMR 去重与待办清单看板；不新增分组标题或样式。
- **压缩前提醒触发线对齐 DSH 0.4.1-alpha.1**：改为 `T = floor(min(W × thresholdRatio, W − headroomTokens))`，默认 `0.9 / 32768`，**不再扣输出预留**（请求 header 的 `maxTokens` 与适配器默认 `defaultMaxTokens` 都不参与）。1,048,576 窗口默认触发线为 943,718（90.0%）；提前量 8 → warn 82.0% / urge 87.3%。窗口较小时 headroom 主导（100,000 → 67,232 / 67.2%；200,000 → 167,232 / 83.6%）。`thresholdRatio` / `headroomTokens` 仍跟随 compaction 配置与 `modelPolicies`，不写死 90%。
- **文案转正（中英文）**：`pre.compact.title` / `timeline.nudge.title` / `hygiene.lab.title` 去掉「（实验性）」；`pre.compact.what3`、`pre.compact.hint.lead`、`hygiene.lab.what3` 改为正式功能口吻并删掉 dsh-context 面板指涉（最多提到默认触发线 90%、提前量 8 在 82% 提醒）。
- **不变**：配置键仍是 `experimental.preCompact` / `experimental.preCompactLead` / `experimental.timelineNudge` / `experimental.writeHygiene`（不做设置迁移，四个键留在 `experimental` 对象里的原因已写入 `lib/memory/experimental.js` 注释）；三个开关默认仍关、`preCompactLead` 默认 8 / 范围 3–20；warn / urge 两档保留；写后体检仍只补 `MEMORY.md` 索引并写 `hygiene.json`，时间线提醒话术不变。
- **不碰**：MMR 去重、待办清单看板、初始记忆卡仍留实验性页；不接辅助模型、不做草稿 / 交接 / 空闲整理。

### 新增/调整测试

- `test/precompact-test.mjs`：默认值对齐 0.9 / 32768；1,048,576 → 943,718（90.0%）、warn 859,832（82.0%）/ urge 915,756（87.3%）；100,000 → 67,232（67.2%）、200,000 → 167,232（83.6%）；同窗口不同 maxTokens 触发线相同；thresholdRatio / headroomTokens 配置覆盖；headroom ≥ 窗口返回 null；接线层不再为 maxTokens 告警。
- `test/precompact-render-test.mjs`、`test/timeline-nudge-render-test.mjs`、`test/write-hygiene-render-test.mjs`：标题转正、无「实验性」字样、新提示语出现、旧面板数字不再出现。
- `test/client-render-test.mjs` 第 34 组：三张卡出现在「自动整理」屏、按发生时机排在自动做梦 / 自动归档之后，且不再出现在「实验性」屏；实验性页仍保留 MMR / 待办 / 初始记忆与页头声明。
- `test/fixtures/client-snapshots.json`：`initial-guide` 屏（实验性页）少了三张卡，经 `--update` 重生成（有意 UI 变更）。
- 全量 `node test/run.mjs`：**8752 passed, 0 failed，约 129 s**（22 屏快照；本机 Windows + Node 24.22.1）。

### 实测

- 独立实验室 `lab2`（DSH 0.4.1-alpha.1，profile `rig-lab2`，独立 `DSH_HOME`），用 `npm pack` 出的 3.6.0 tgz 实体安装后启动；记忆管理面板实机加载 3.6.0 client。
- 实机截图（1248×804）：自动整理页在自动做梦、自动归档之后依次显示「写后体检」「时间线阶段提醒」「压缩前记忆提醒」三张卡，标题无「实验性」，压缩前提醒说明显示「默认触发线是窗口的 90%，提前量 8 就是在 82% 提醒」。
- 真实界面点击三张卡开关：状态均变为「已开启」且回执正确；把提前量改为 5 保存，状态变为「已开启 · 提前 5 点」、回执「提前量已保存为 5 个百分点」。检查 `settings.json`：仍是 `experimental.preCompact=1` / `preCompactLead=5` / `writeHygiene=1` / `timelineNudge=1`（键未改名、无迁移）。随后压缩前提醒关 → 开 → 关无报错；三开关全部关回、提前量恢复 8 后，`settings.json` 回到四项默认值。
- 实验性页实机只剩页头声明、初始记忆卡、MMR 去重与待办清单看板；三张提醒卡不再出现。
- 登记未在真机触发 82% 的压缩前提醒（缺长上下文会话条件）；触发线与两档线由单测算例钉住，界面与保存已实测。
- 附带发现（不属本版改动、未修）：lab 启动日志出现 `[sage-mem] autodream init failed: cannot get property "timer" without inject`（被 `autodream-mount.js` 捕获并降级，记忆本体与三张提醒卡正常）；留待后续单独处理。

---

## 3.5.2

> 发布日：2026-12-19

**主题：实验性「时间线阶段提醒」—— 官方时间线里一个阶段完成时，sage-mem 给主代理递一句极短的记忆自检。**

版本判定：3.5.2（PATCH）｜理由：实验性功能（默认关闭、只在实验性页提供开关），不构成正式功能承诺；未打开前既有行为不变｜宿主侧新增目录 `lib/timeline/nudge.js`、`lib/assembly/timeline-nudge-mount.js`，设置页与 client 产物同步更新

### 行为变更

- 新增实验性开关 `experimental.timelineNudge`（默认 0，live 生效，环境变量 `SAGE_MEM_TIMELINE_NUDGE=1`）。位置：设置 → 记忆管理 → 实验性 → 「时间线阶段提醒」；卡片写明**依赖官方「时间线」插件**、只提醒不代写。
- 官方时间线插件把一个叶子阶段标成完成、`timeline_tasks` 工具成功返回后，sage-mem 调用 `agent.inject(...)` 在下一步塞入一条 notice：`【阶段完成】有值得记进长期记忆的吗？有就记。` 模型在写最终报告之前看到它；不另开一轮、sage-mem 不额外调模型、不代写记忆。
- 只认 `timeline_tasks` 成功更新里的完成项（`status: 'done'`，或省略状态时 `done` 为满额）。同一批完成多个阶段只递一张纸条；改标题 / 写备注 / 部分进度 / 工具失败 / 别的工具都不触发。
- 子代理（`session.header.origin === 'subagent'`）不注入；旧宿主没有 `agent.inject` 时静默跳过；注入异常只 warn 一次、绝不冒泡到 `tools/result`；开关关着只多一次 `liveExperimental` 读取。
- 注入来源标识为 `sage-mem:timeline-nudge`、`form: 'notice'`，不进真人消息统计；不写会话记录以外的任何文件。

### 不变

- 未开开关时行为与 3.5.1 逐字相同；不修改官方时间线插件、不新增工具 / remote / 后台调用 / 定时器。
- 官方时间线没装、没启用，或本轮没有阶段完成时，开关打开也不会有任何事发生。
- 既有实验项默认值、设置协议、记忆格式、检索与写入路径全部不动。

### 新增测试

- `test/timeline-nudge-test.mjs`（35 条）：完成判据（status/done/部分进度/备注/非法形状）、开关、notice 形状与文案、一次调用只注入一张、工具失败 / 其它工具不触发、子代理跳过、旧宿主与抛错不冒泡。
- `test/timeline-nudge-render-test.mjs`（20 条）：实验性页卡片渲染、依赖说明、只写 `{timelineNudge}`、开 / 关 / 拒绝 / 重挂载读回。
- `test/panel-api-test.mjs` 第 11 组（新增 12 条）：传输层不剥 `timelineNudge`、live 不提示重启、落盘、越界拒绝且零写盘。
- `test/schema-surface-test.mjs`：`experimental` / `pendingExperimental` 里的 `timelineNudge` 不被 zod 剥掉。
- `test/fixtures/client-snapshots.json`：实验性页新增卡片，`initial-guide` 屏哈希经 `--update` 重生成（有意 UI 变更）。
- 全量 `node test/run.mjs`：**8716 passed, 0 failed，约 93 s**。

### 实测

- 独立实验室（`lab5`，DSH 0.3.0-rc.4 宿主，profile `rig-lab5`，独立记忆目录）装 3.5.2 候选包与 `@deepseek-ai/dsh-timeline@0.3.0-rc.4`；设置 → 记忆管理 → 实验性 →「时间线阶段提醒」卡片实机可见，点开关后变为「已开启」并回显「✓ 已开启：阶段完成时会给一句提醒」，设置写入隔离环境 `settings.json`（`experimental.timelineNudge=1`）。
- 同一环境新建会话，让主代理只用时间线工具建一个「验收节点」并标成 done：会话日志在 `timeline_tasks` 成功之后、最终回答之前，出现 `target: "next-step"` 的一条消息，`source.kind = "sage-mem:timeline-nudge"`、`form: "notice"`，正文逐字为「【阶段完成】有值得记进长期记忆的吗？有就记。」；主代理在下一模型步读到并在回复中逐字确认，且未写入任何记忆文件（按验收要求）。最终回答后未再有注入。
- 界面实机截图核对（1246×803）：卡片标题、依赖官方时间线插件说明、只提醒不代写说明、开启态与回执均正常。生产 profile 与生产设置文件未被改动。

## 3.5.1

> 发布日：2026-12-19

**主题：自动做梦 → 设置 → 保留名保护名单的排版修复 —— 子项不再零间距贴在一起。**

版本判定：3.5.1（PATCH）｜理由：只修设置页里一块的排版，不改功能、文案、配置、工具与协议｜运行时源文件 1（`client/40-styles.js`，1 条 CSS 规则）+ 生成物 `lib/client.js`、README 展示图 1 张｜护栏内

### 行为变更

- **保留名保护名单块恢复纵向间距**：自动做梦卡「设置」段里的「保留名保护名单」由 `client/65-tidy-scope.js` 输出一个 `.smem-tidy-scope` 根节点，九个子项（内置固定 chips、自定义 chips、加入名单输入行、小标题、两条说明、搜索、勾选列表、保存行、回执）都直接住在里面。这个根节点此前没有任何布局规则：块级堆叠、外边距全为 0，于是两排 chips 贴在一起，输入框（聚焦时的 3px 光圈更明显）紧贴上一排 chips，下方小标题 / 列表 / 保存按钮也全部首尾相接。
- **修法**：基础样式 `client/40-styles.js` 为 `.smem-tidy-scope` 增加 `display:flex; flex-direction:column; gap:8px; min-width:0;`（8px 与生产环境相邻 `.smem-autodream-sec` 的行距一致）。整块含 2 个自定义保留名时，lab1 实测根节点 `display:flex; flex-direction:column; gap:8px`，9 个可见子项之间的 8 处间隙全部为 8px（修前全为 0px）；聚焦光圈不再压到上一行。
- 规则写在基础样式里、不用 `.smem-root` 主题选择器，所以脱离宿主（没有 `.smem-root` 包裹）的独立预览 / README 展示图也能应用这条间距。

### 不变

- 无文案、控件名、控件数量、顺序或行为变化；无配置项、remote、工具、数据格式变化。「加入名单 / 删除 chip / 保存这份名单」与「需重启 DSH 才生效」等语义全部照旧。
- 其余屏、自动归档卡、自动做梦卡其余段落均未动。

### 新增测试

- `test/client-render-test.mjs` 11e：断言保留名块有独立根节点 `.smem-tidy-scope`，内置 chips / 自定义 chips / 输入行是根节点下相邻的前三个兄弟（没有外层行容器替它们撑间距）；三条 CSS 守卫（`.smem-tidy-scope{display:flex;flex-direction:column;gap:8px;min-width:0;}`、与 `.smem-root .smem-autodream-sec{ gap:8px; }` 同节奏、且不限定在 `.smem-root` 下）。`client-render-test` 887 passed, 0 failed。
- `test/fixtures/client-snapshots.json` 用 `--update` 重生成（CSS 内嵌在快照里，逐屏哈希随之更新）。
- `docs/images/autodream-settings.png` 用 `npm run images` 重出（README 的设置页展示图能直接看到新的间距）。
- 全量 `node test/run.mjs`：**8648 passed, 0 failed，104.8 s**。

### 实测

- 真实 DSH 宿主（独立实验室实例装 3.5.1 候选包，1246×803，浅色）：自动整理 → 自动做梦 → 设置；临时加两个自定义保留名（`project_heartscape.md`、`project_self-cognition.md`）以复现截图场景。修前 `.smem-tidy-scope` 为 `display:block`、`gap:normal`，相邻子项 y 首尾相接（159..184、184..210、210..242…）；修后 `display:flex; flex-direction:column; gap:8px; min-width:0`，9 个可见子项的 8 处间隙全为 8px（两排 chips：171→179；chips 行→输入行：205→213；输入行→小标题：245→253；列表→保存行：564→572）。浅 / 深色各看过一张截图。
- lab 临时添加的两个保留名已清掉，reserved.json 恢复原状（无该文件）。
- 全量：`node test/run.mjs` **8648 passed, 0 failed，104.8 s**。

---

## 3.5.0

> 发布日：2026-12-19

**主题：自动归档「档位」字段对齐 —— 字段标签、排布与说明文案按定稿落位。**

版本判定：3.5.0（MINOR）｜理由：自动归档卡「运行」段的策略字段有可见的标签 / 排布 / 说明文案变化（新增一个界面字段标签与对应 i18n 键），无配置键、数据格式、remote 或工具面变化｜运行时源文件 3（`client/41-native-theme.js`、`client/55-i18n-memory.js`、`client/62-archive-settings.js`）+ 生成物 `lib/client.js`｜护栏内

### 行为变更

- **字段标签「档位」**：自动归档卡「运行」段里那组两档分段，左侧字段标签从「自动归档」（`archive.modeTitle`）改为「**档位**」（新增 `archive.modeField`；英文 `Mode`）。卡片标题与卡头开关的无障碍名称仍是「自动归档」——`archive.modeTitle` 原样保留。
- **字段排布对齐定稿**：「左标签 + 右分段」——字段行 `.smem-archive-mode-row` 的间距为 `gap:4px 8px`，标签 `.smem-autodream-key` 不再占 `min-width:78px`（改为 `min-width:0; font-size:12.5px`），分段紧跟在标签右侧；说明另起一行，独立为 `.smem-archive-mode-note`（`font-size:12px; line-height:1.55`），不在字段行里。
- **说明文案对齐定稿**（中文 / 英文同步）：
  - `只出报告`：「只出报告是最保守的一档：只把「哪些会被收走」列进报告，一个文件都不动。」（原：「只出报告：候选写进整理报告，一个文件都不动。默认档，最保守。」）
  - `满足条件自动跑`：「满足条件自动跑会真的把记忆移进 archive/ —— 只移不删，随时可以恢复。」（原：「满足条件自动跑：会真的把候选移进 archive/（只移不删，随时可恢复）；若「改动方式」是只出报告，这一档会自动降级成只出报告。」）
  - `关闭`：「关闭：一个文件都不动。」（原：「关闭：一个文件都不动 —— 候选只列在清单里，等你手点。」；「候选只列在清单里，等你手点」仍在关闭态整段说明 `archive.note.offStop` 里）
- **降级提示语义不变**：`auto` 且「自动做梦 → 改动方式」为只出报告时，仍显示原来的独立降级提示 `archive.degrade`（「注意：…这一档会自动降级成只出报告，不会动文件。」）；`archive.cost.auto` 不再重复这半句，避免同一件事说两遍。

### 不变

- 默认档仍是「只出报告」（`autoArchive` 默认 `report`）、关闭仍是卡头开关（`autoArchive === 'off'`，开关是唯一关闭入口）、选档保存即生效、保存后必回读；三档阈值、候选与归档规则、锁 / `feedback_*` 豁免、工具 / remote / 配置键与数据格式一律未改。
- 两档仍走通用 `Seg` 控件（`smem-picks` / `smem-pick`）；`archive.cost.*` 仍是说明文案的字典键（不再新增别的文案键）。关闭态下分段仍按「关之前那一档」高亮，行为与 3.4.2 一致。
- 其它屏与自动做梦卡的文案、排布、行为均未动。

### 新增测试

- `test/client-render-test.mjs` 8d：卡片标题仍是「自动归档」、字段标签是「档位」、字段行 `.smem-archive-mode-row` 里左标签右边紧跟两档分段；说明是字段行之外的独立 `.smem-archive-mode-note` 且不含控件，`report` / `auto` 两段文案逐字断言；三条 CSS 守卫（行 `gap:4px 8px`、标签 `min-width:0; font-size:12.5px`、说明 `12px / 1.55`）。第 25 组 en 渲染新增 `Mode` 与英文保守档说明断言。`client-render-test` 882 passed, 0 failed。
- `test/fixtures/client-snapshots.json` 用 `--update` 重生成：快照内嵌整份 CSS，本版改了主题 CSS 与自动归档卡 DOM，各屏哈希随之更新（`client-snapshot-test` 35 passed, 0 failed）。
- 全量 `node test/run.mjs`：**8643 passed, 0 failed，98.3 s**。

### 实测

- 真实 DSH 宿主（独立实验室实例装入 3.5.0 候选包，1246×803，浅色）：自动归档卡标题「自动归档」，字段行标签「档位」（x=368、宽 25），分段紧接在 x=401（间距 8px）；计算样式 `gap:4px 8px`、标签 `font-size:12.5px` / `min-width:0`、说明独立在下一行（y=699）`font-size:12px` / 行高 18.6px。默认状态「已启用 · 只出报告」。
- 真机交互：切「满足条件自动跑」→ 立即出现「✓ 自动归档已设为『满足条件自动跑』」、说明换成 auto 文案、独立降级提示出现，`<状态根>/autodream.json` 的 `autoArchive` 落盘为 `auto`；刷新页面并重开面板后状态仍是「已启用 · 满足条件自动跑」（持久化生效）。切回「只出报告」→ `autoArchive` 落盘 `report`。关开关 → 整段关闭说明 + 说明「关闭：一个文件都不动。」、`autoArchive: off`；再开 → 回到只出报告（`report`）。深色外观下同一字段读得清（浅 / 深色截图逐张看过）。
- 未做：无配置 / 协议 / 数据层改动，未重跑离线检索评测（不在本次影响面）；CI 三档（Node 18 / 20 / 24）见发布记录。

---

## 3.4.2

> 发布日：2026-12-19

**主题：把 Dock 真正从滚动内容里拿出来 —— 主区页改成「滚动区 + 滚动区外的底部固定导航栏」。**

版本判定：3.4.2（PATCH）｜理由：修 3.4.0 的长列表布局回归；3.4.1 的 sticky 方案仍把 Dock 留在 `.smem-root` 滚动内容里，本版把它拆成 `.smem-page` 的直属子项；无新功能｜运行时源文件 3（`client/41-native-theme.js`、`client/70-memory-panel.js`、`client/76-sidebar-entry.js`）、测试 1 文件｜护栏内

### 行为变更

- **主区页结构**：`MemoryPanelPage` 传 `dockOutside: true` 给 `Section`。主区页 DOM 变为平级两件：`.smem-page > .smem-scroll > .smem-root`（页头 / 工具栏 / 筛选 / 视图 / Toast / 弹层）与 **`.smem-page > .smem-tabs`（Dock，在滚动区外）**。
- **滚动区**：`.smem-page` 自身 `overflow:hidden`、不滚动；`.smem-scroll`（`flex:1 1 auto; min-height:0; overflow-y:auto`）是唯一滚动容器，承担页头 sticky 吸顶与内容滚动，底部留 16px，最后一张卡与 Dock 之间有空隙。
- **Dock**：`.smem-page > .smem-tabs` 是正常文档流里的底部一整条（`position:static; flex:0 0 auto; margin:0; width:100%`），不再 sticky、不靠负外边距贴边；短内容 / 长列表都常驻视口底，内容只在它上方滚动、不会从它下面滚过。
- **主题 token**：`--sm-*` 同时定义在 `.smem-root, .smem-page`（浅 / 深两套）—— Dock 已在 `.smem-root` 之外，需要直属 token。
- **设置页那份 `Section`**（`settings.section`，不传 `dockOutside`）：仍是 `.smem-root` 单根 + 内置 `.smem-tabs`（基础规则保留 `order:90; position:sticky; bottom:0; margin:auto 0 0`），结构不变。

### 不变

- 无新增 / 改名控件、无配置项、无工具与协议变化；按钮、文案、页签顺序、卡片 DOM 均未动；`.smem-tabs` / `.smem-tab` 类名继续供测试寻址。
- **升级后要让桌面版重新加载客户端**：已打开的桌面窗口缓存的是旧客户端包，后端热装只换工具/服务侧；按一次 `Ctrl+R` 或重开桌面版后新界面才生效（3.4.1 的 sticky 修复在旧窗口里看不到也是这个原因）。

### 新增测试

- `test/client-render-test.mjs` 15f：CSS 守卫换成 4 条（`.smem-page` overflow:hidden / `.smem-scroll` overflow-y:auto / `.smem-page > .smem-tabs` position:static + flex:0 0 auto / 滚动区内 `.smem-root` padding:0）；新增真实渲染守卫：从 `regs` 取 `main` 槽挂载 `MemoryPanelPage`，断言 `.smem-page` 直属两项是 `.smem-scroll` 与 `.smem-tabs`、Dock 不在滚动区里、页头在滚动区里、六个页签齐全、只有一个 Dock、点 Dock 页签仍切页。`client-render-test` 872 passed, 0 failed。
- `client-snapshot-test` 因 CSS / DOM 文本变化重生成 35 张（`--update` 后 35/0）；`client-exec-test` 62/0、`client-scope-test` 46/0、`build-fresh` 2/0。
- 实验室（真实 DSH 宿主，lab1 装 3.4.2 包）：`page.children = [smem-scroll, smem-tabs]`；短内容 `tabs [749,803]` / `scroll [0,749]`；克隆列表到 39 张卡（`scrollHeight 5448 / clientHeight 749 / maxScroll 4699`）滚到 0 / 1 / 600 / 3000 / 4699：`tabs` 恒为 `[749,803]`（54px 高）、`scroll` 恒为 `[0,749]`、`page.scrollTop` 恒 0、页头 `[0,85]`；暗色同几何（Dock 背景 `rgb(27,27,28)`）；995×691 与 520×554 下 Dock 仍贴底；六个页签切换后 Dock 位置不变。

### 实测

- 关联：`client-render-test` 872/0、`client-exec-test` 62/0、`client-scope-test` 46/0、`build-fresh` 2/0、`client-snapshot-test` 35/0（`--update` 后）。
- 全量：`node test/run.mjs`：**8633 passed, 0 failed，64.1 s**。

---

## 3.4.1

> 发布日：2026-12-19

**主题：修长列表里底部 Dock 不贴底 —— 要滚到内容末尾才看见六个页签。**

版本判定：3.4.1（PATCH）｜理由：只修 3.4.0 新界面的布局回归，无新功能、无对外面变化｜运行时源文件 1（`client/41-native-theme.js`，1 行 CSS）、测试 1 文件｜护栏内

### 行为变更

- **底部 Dock 常驻视口底**：3.4.0 里文件列表等超过一屏的页面滚动时，Dock 跟着内容走、要滚到最下面才出现。原因是 `.smem-root` 作为 `.smem-page` 的 flex 子项带 `flex:1 1 auto` 且 `min-height:0`，内容超过一屏时它被压回视口高、内容溢出到盒外；Dock 的 `position:sticky; bottom:0` 只在包含块（`.smem-root`）内生效，包含块底边滚走就拉不住。现在 `.smem-page > .smem-root` 改为 `flex:1 0 auto`（不收缩、按内容增高），Dock 的 sticky 贴住 `.smem-page` 滚动视口底边：滚动到任意位置六个页签都在底部；滚到末尾时 Dock 回到文档流末尾，最后一张卡完整露在它上方。
- 短内容（不足一屏）仍由 `margin-top:auto` 把 Dock 贴底，不变。头部两行 sticky 吸顶不变。布局、配色、文案、DOM 与类名一律未改。

### 不变

- 无新增 / 改名控件，无配置项变化，无工具与协议变化；只改一条 CSS 规则、加两条 CSS 守卫。

### 新增测试

- `test/client-render-test.mjs` 15f 加两条 CSS 守卫：`.smem-page > .smem-root` 必须是 `flex:1 0 auto`；`.smem-root .smem-tabs` 必须是 `position:sticky` 且 `bottom:0`。`client-snapshot-test` 因内嵌样式文本变化重生成 35 张（哈希更新，画面不变）。
- 实验室（真实 DSH 宿主，1246×803）：把文件列表克隆成 42 张卡（scrollHeight 5498），滚到 0 / 1 / 600 / 3000 / 最末：Dock 每次都在 y 749–803（54px 高），头部两行在 y 0–85；修复前同条件 Dock 高度被压到 9px 且贴在内容末尾（scrollTop 0 时不可见）。暗色主题同样；995×691 与 520×554 下 Dock 仍贴底；六个页签切换后 Dock 都贴底。
- `test/sync-staging-gc-test.mjs` 工具层那组夹具写死在固定时刻 `NOW` 上，真实时钟过了 `NOW + 4 天` 后「3 天前的目录」会被算成超期（2026-12-19 起必红，与界面改动无关）。该组改成相对当前时刻生成（`dirEntry` 加可选 `nowMs`）；直接传 `now: NOW` 的确定性用例不变；257 passed, 0 failed。

### 实测

- 局部：`client-render-test` 861 passed, 0 failed（含新增 2 条）；`client-exec-test` 62/0；`build-fresh` 2/0；`client-snapshot-test` 35/0（`--update` 后）；`sync-staging-gc-test` 257/0；`release-test` 35/0；`doc-consistency-test` 55/0。
- 全量：`node test/run.mjs`：**8622 passed, 0 failed，79.0 s**。

---

## 3.4.0

> 发布日：2026-12-18

**主题：界面重做 —— DSH 原生主题（浅色 / 深色随宿主）+ 底部 Dock 迁入生产。**

版本判定：3.4.0（MINOR）｜理由：新增用户可见的界面外观与导航（原生主题、底部 Dock、范围分布条、健康度摘要、迷你柱图、外部访问覆盖条、MMR 滑块），并调整默认状态筛选；无破坏性契约变更。运行时源文件 12（`client/` 分片，+1471/−187，不含生成的 `lib/client.js`）——超出常规 MINOR 改动量护栏；作为同一轮「界面重做 · 主题迁移」主题整体发布。

### 行为变更

- **底部 Dock 导航**：六个页签（文件列表 · 时间线 · 自动整理 · 库健康 · 外部访问 · 实验性）移到底部常驻 Dock，带图标、选中态与读数条；「实验性」排最末。`role="tab"` / `role="tablist"` 语义不变；旧类名 `.smem-tab` 保留。窄屏仍按既有断点降级。
- **原生主题跟随宿主**：界面换成 DSH 原生风格，同时提供浅色与深色两套皮肤（宿主 `body[data-ds-dark-theme]` 切换时自动跟随）。类型改用四语义色：用户（紫）/ 反馈（琥珀）/ 项目（莓红）/ 参考（青）；类型筛选 chip、类型章与星图、图例、时间线一致。
- **默认状态筛选改为「活动中」**：顺序改为 活动中 → 已归档 → 全部；进文件列表默认只看活动记忆，头部计数仍同时显示「活动中 N · 已归档 M」；「清除筛选」回到「活动中」。要连归档一起看请点「全部」。
- **页面结构**：页头两行（返回会话与标题同一行，徽标第二行）并固定在滚动区顶部；工具栏一行（搜索 · 工具 ▾ · 打开记忆文件夹 · 刷新 · 复制修复提示词[有事时] · 添加记忆）；筛选器分三行（状态+类型 / 标签 / 清除筛选）；自动整理、库健康、外部访问、实验性居中收窄到 820px，文件列表与时间线全宽。卡片与模块卡按新主题重排（操作改轻量文字按钮、状态改描边 chip）。
- **新增部件**：
  - 「当前范围分布」色段条：点某类型色段 = 把该类型加进类型筛选，再点取消（与类型 chip 同一个筛选状态）。
  - 库健康摘要：健康度圆环 + 已扫描 / 结构问题 / 待裁决冲突三格；待裁决冲突 > 0 时圆环与告警 KPI 转琥珀；没有体检报告时不显示。
  - 自动做梦「近 N 次整理」迷你柱图：有运行记录才出现；柱高按改写文件数，改写主蓝、仅报告中性灰；token 只标在能对上 `runId` 的那次运行（对不上时只标最近一次）。
  - 外部访问「当前规则覆盖」条：只读后端 `listFiles().exposedBy` 数出将导出的活动记忆条数与占比；保存外部设置后重读文件清单刷新它；旧宿主没有 `exposedBy` 时，开启中用 `exposedNames`，关闭时显示「—」。
  - 实验性声明（「实验性功能 —— 请按需开关」）移到该页最上方作为页头，四句原文不变。
  - MMR 去重强度新增 50–90% 滑块，与数字框共用草稿；松手 / 方向键才保存，失焦 / Enter 保存的既有行为不变。关闭时数字框显示默认档 70（未改动时不触发保存）。
  - 「点个★star」金色胶囊：悬停星点闪烁与星屑，点击时七粒金色粒子飞散；不改链接行为，`prefers-reduced-motion: reduce` 时全部关闭。
- **可访问性**：图标为内联 SVG（`aria-hidden`）；新动效都在 `prefers-reduced-motion: no-preference` 内；类型按钮、开关、确认框等仍可键盘操作并带焦点环。
- **不变**：全部原有功能、控件名、默认值（除上面的默认状态筛选）、确认步骤与生效时机不动；自动归档的「档位」Seg 保持生产原样（与原型在标签与文案上的差异记入 `docs/roadmap.md` 待办）。

### 修复 / 加固

- 界面预览序列化（测试内 `serHtml`）额外输出 `data-*` / `aria-*` 与 SVG 几何属性，预览与真实渲染一致；无运行时影响。
- `client-exec-test` 的「返回会话」按钮查找兼容新结构（按钮由 Section 渲染在标题行）。
- README / README.en 的界面预览段与 `docs/images/` 展示图随新界面重出（`npm run images`）。

### 新增测试

- `test/client-render-test.mjs` 状态筛选组、头部结构组（8f）改为新默认 / 新结构：先验默认「活动中」只显示活动卡且不亮摘要，再显式切「全部 / 已归档」走原场景；头部结构守卫改为「标题 → 弹簧 → ★」、`.smem-badges` 为第二行、工具栏动作顺序（打开记忆文件夹 / 刷新 / [+复制修复提示词] / + 添加记忆）；星图两条色值断言改为四语义色。
- `test/client-exec-test.mjs` 兼容 `backButton` 传参（假 react 不执行 Section）。
- `test/fixtures/client-snapshots.json` 因有意改界面重生成（`--update` 后 35 passed）。

### 实测

- 本地 `node test/run.mjs`：**8620 passed, 0 failed**（92.2 s）。
- 隔离实验室（真实 DSH 宿主，1246×803）：浅色 / 深色下六屏截图逐项核对；默认「活动中」、页头 sticky（85px 两行）、工具栏 34px、筛选三行、四设置页 820px 居中、Dock 54px（单格 45px）；暗色 body rgb(21,21,23) / 卡片 rgb(35,35,36) / Dock rgb(27,27,28)；六屏切换 0 条 pageerror。
- 已知边界：星图 WebGL / 回放 / 悬停行为未重写，只改外壳样式与类型色；实验室夹具数据少，迷你柱图、待裁决冲突与健康度告警态在实机未触发（样式经静态数据验证）；自动归档「档位」字段与定稿的文案 / 排布差异记入 `docs/roadmap.md` 待办。

---

## 3.3.0

> 发布日：2026-12-14

**主题：3.2.0 计划收尾——D2 接上实装入口（含修复 compaction 配置取不到）、写后体检面板开关、三份评审的 non-blocking follow-up。**

版本判定：3.3.0（MINOR）｜理由：新增用户可见的 `writeHygiene` 面板设置项，并补齐压缩前提醒对 `modelPolicies` 与模型切换步的支持；无破坏性契约变更。运行时源文件 14（`lib/` 与 `client/` 源文件，不含生成的 `lib/client.js`，+794/−127）——超出常规 MINOR 改动量护栏；作为同一轮「3.2.0 加固收尾」主题整体发布。

### 行为变更

- **压缩前提醒 D2（modelPolicies 与模型切换步）**：
  - modelPolicies 按宿主严格 `===` 精确匹配 provider/model，只覆盖 `thresholdRatio` / `headroomTokens`；`modelPolicies[].maxTokens` 仍不当请求输出预留。
  - 模型切换步读取 `agent/pre-step` 的 `payload.modelSelection`，按宿主 `switchedHeader()` 同口径拼出本步 header，用 `ctx.llm.resolveModelInfo()` 取新路由窗口与适配器默认输出上限，并把这个 header 传给 `measure()`；取不到新路由信息就跳过（不拿旧容量凑数）。
  - **修复实装 lab 新发现的失效点**：DSH 0.3.0-rc.1 的 compaction-basic 住在 agent preset 的隔离组里，`ctx.get('compaction')` 返回 undefined，旧实现因而永远只算默认 0.8/65536。现在经 `ctx.get('agentPresets').presetForSession(session)` 从活动 preset 定义里读 compaction-basic 的 config（旧宿主仍保留服务直读兜底）。Lab 实测：小 headroom modelPolicy 下提醒报「预计 1.9% 触发」（阈值 20000/1048576），顶层默认会是 69.3%。

### 修复 / 加固

- **写后体检面板开关**：`experimental.writeHygiene` 在三处 typert 闭合 schema 都声明；client「实验性」页新增独立卡片（只写这一项、live 生效、宿主拒绝不假装成功、默认关）。client 产物重建、client-snapshots 为有意 UI 变更重生成。
- **review-a NB-1..NB-7**：GC 命令统一包 `sh -c '…'`；未知 mtime 失败关闭不判超期；`retentionDays` 下限 1 天（显式 null 走默认 7 天）；symlink 候选跳过；`RUN='${run}'` 带引号字面量；GC deviceId 与 gate 同域并验 instanceVersion；manifest 印 DEV 行、父提交反证 skip 显式告警计数。补 symlink/mtime/点文件/子目录/尾随换行等用例。
- **review-b N3–N6、N8–N12**：`verbatimWarnings` 纳入 64 KB 事实预算并正确置位截断标记；pending 发卡前现读核对内容指纹（外部修好/删除即移出，台账保留）；同文件写入串行；去重键改用实际磁盘名（大小写敏感卷不误合并，NTFS 同文件仍归一）；重复扫描加 64 KB 单文件上限与 8 并发上限；体检第 11 组恒真断言改为实读 access 时间戳推进；`renderHygieneText` 去死参；`readHygiene` 只接受合法 v1（未知/损坏不覆盖）；issue.line 片段只写纪律注释并加不渲染/不入账断言。

### 新增测试

- `precompact-test.mjs` 124 → 163；新增 `write-hygiene-render-test.mjs`（21）；`panel-api-test.mjs` 109 → 121；`sync-staging-gc-test.mjs` 152 → 257；`hygiene-test.mjs` 85 → 89、`hygiene-mount-test.mjs` 63 → 117、`autodream-facts-test.mjs` 126 → 145；`schema-surface-test` / `mirror-policy-test` 夹具补 `writeHygiene`。

### 实测

- 全量 `node test/run.mjs`：**8611 passed, 0 failed，106.9 s**。
- 实验室 lab4（DSH 0.3.0-rc.1）：真实会话注入 `sage-mem:precompact` notice 且文案按 modelPolicy 计算；记忆管理 → 实验性页真实渲染出「写后体检（实验性）」开关（默认关）。宿主实际压缩事件、真实模型切换 UI 路径、真 POSIX shell / 真 ssh 仍按未验证登记。

---

## 3.2.0

> 发布日：2026-12-14

**主题：记忆可靠性 P0 加固——跨设备推送暂存隔离、写后体检（默认关）、autodream 事实保真、压缩前提醒取数修正。**

版本判定：3.2.0（MINOR）｜理由：新增 `memory_sync_cleanup` 工具与 experimental `writeHygiene` 能力，并有多项用户可感知的行为修正｜运行时源文件 26（`lib/`，+2150/−69）——超出常规 MINOR 改动量护栏；作为同一轮「记忆可靠性 P0」加固主题整体发布，无破坏性契约变更。

### 行为变更

- **P0-A 跨设备推送暂存隔离**：每次推送在远端 `$SD/incoming/<runId>` 用排他 `mkdir` 建自己的暂存目录；同 runId 撞名 `FATAL run_exists`（唯一新增错误码），不再启动清扫共享 `incoming/*`；备份目录改 `$SD/backup/<runId>-<TS>`。新增 `memory_sync_cleanup` 工具（默认 dry-run；`apply:true` 必须带 dry-run manifest 的 `expectedDeviceId`）。**提交期 TOCTOU 未改**。
- **P0-B 写后体检（experimental，默认关）**：`experimental.writeHygiene=1` 时，write/edit 后延后读盘复核，提示 frontmatter / type 前缀 / description / YAML 可疑行 / CRLF / 16KB·40KB 软线 / 近似重复 / 漏索引；只提示不拒写、不改正文、不碰 access 台账；新建只追加缺失索引行。独立 `sage-mem:hygiene` context，签名去重，正常零输出。
- **P0-C autodream**：prompt 检索面改 `description + aliases + 文件名`（新建/改写补 3–8 个 aliases、合并逐字保留、不改也是正常结果）；`changeRecord.extra.changeType` 与 `verbatimWarnings`（只警告）。
- **P0-D D1 压缩前提醒**：reserved 唯一来自 `requestHeader().config.maxTokens`；W 先取 `contextPressure()`，`session.requestContext()` 能自证同路由时以其为准；`measure(session, header)`；`worthMeasuring` threshold-aware（threshold null/≤0 时 measure 0 次）。modelPolicies / agent/request 的 D2 未实现（探针：0.3.0-rc.1 的 compaction-basic 无 agent/request 压缩监听）。
- **P1-E 写入 CAS**：探针证明宿主 `FsVersion` 与 `revisionOfBytes` 不同域，未改 write-protocol（**未解决**）。

### 不变

- 摘要门槛 0.6、BM25 / 双路召回、归档兜底均未动；未新增第二回收站、第二审核模型、向量库或后台同步。
- 同步协议帧序 / 5 字段头 / stdout / DONE 戳 / exit 0 / sh -c 不变；旧调用形状保持可用。

### 新增测试

`hygiene-test.mjs`（85）、`hygiene-mount-test.mjs`（63）、`sync-staging-isolation-test.mjs`（163，其中 2 条无 shell 时 SKIP）、`sync-staging-gc-test.mjs`（152）；`autodream-facts-test.mjs` 加 6 组、`precompact-test.mjs` 71→124、`memory-tools-test.mjs` 工具集合 6→7。

### 实测

- `node test/run.mjs`：**8350 passed, 0 failed，96.1 s**（含四个特性 + 接线 + 评审后修复）。
- 独立插件实验室（DSH 0.3.0-rc.1）：实体包安装；坏记忆触发写后体检并在下一步注入 context、正常记忆零提示；autodream 改写实测 aliases / 性质列 / verbatimWarnings。

---

## 3.1.8

**主题：给三个同步工具补 0.3.0 必需的 `output` 声明，修「升级到 DSH 0.3.0 后同步三件套整组不注册」。**

版本判定：3.1.8（PATCH）｜理由：兼容性修复，无新对外面（工具名 / 参数 / 返回值 / 界面均未变）｜运行时源文件 1（`lib/tools/sync-tool.js`）、有效改动 12 行｜护栏内

### 行为变更

**一处，只在 DSH 0.3.0 及以上可见：三个同步工具恢复注册。**

DSH 0.3.0 的 `dsh-tools` 在 `register()` 里执行 `assertToolDefinition`，要求每个工具声明 `output { schema, render, presentationMeta? }`，且 `output.render` 必须是函数。3.1.7 的检索三件套（`search_memory` / `read_memory` / `trim_memory`）本来就有 `output`，同步三件套（`memory_sync_check` / `memory_sync_pull` / `memory_sync_push`）漏了 —— 注册时抛出的错误被 `mountMemoryTools` 的 `try/catch` 吞成一条 warning，后面的工具也不再注册。本版在这三个工具的定义里各补一段 `output`：`schema: { type: 'object' }`，`render` 把返回值序列化成文本。

0.2.x 宿主对多出来的 `output` 字段无感（检索三件套从早于此的版本起就带着它发布）。

### 不变

- 工具名、参数 schema、返回值结构、工具行为与界面一律未动；记忆格式、同步协议与设置项未动。
- `lib/` 下只改 `sync-tool.js`；`client/` 零改动；`package.json` 只改版本号。

### 新增测试

无新增测试文件。原有 `memory-tools-test.mjs` 的注册集合用例（六个工具、不多不少）继续覆盖；本版另用 0.3.0-rc.1 的真实 `dsh-tools` 的 `assertToolDefinition` 对三个定义做了直接校验，并在隔离实验室完成真机确认。

### 实测

- `node test/run.mjs`：7762 passed / 0 failed，89.6 s（3.1.7 + 本补丁的净树）
- 0.3.0-rc.1 真实 `dsh-tools` 的 `assertToolDefinition`：三个同步工具全部通过
- 插件实验室（DSH 0.3.0-rc.1，独立 profile）：六个记忆工具全部在场

## 3.1.7

**主题：把 3.1.6 那轮视觉收口漏下的三处 P1 回归补上，另结三条小账。**

版本判定：3.1.7（PATCH）｜理由：纯样式 + 一处渲染条件，无逻辑 / 接口改动｜运行时源文件 2（`client/40-styles.js`、`client/70-memory-panel.js`）+ 测试断言 1 处 + 产物重生｜护栏内

### 行为变更

**七处，都在界面上，都不改用法。**

1. **自动做梦·设置：参数区回到 3 列，不再压字。** 3.1.6 拍平「卡套卡」时去掉了卡内一层内距，面板内容随之变宽，`repeat(auto-fit,minmax(260px,1fr))` 在 1240px 下从 3 列挤成 4 列 —— 每列 265px，而那一行的内容实宽 307px，「当前 10 → 重启后 12」直接压到右邻的「单条字符上限」上。列宽下限改为 280px，1240px 回到 3 列；560px 上下的容器现在允许落到 1 列（不再强行两列），`.smem-ad-field` 另加 `flex-wrap` 兜底。
2. **时间线「列表」：有上限、自己滚，详情不再被拉成整页。** 3.1.6 为了让 3 条数据不留大片空白，把列表容器改成 `height:auto`，方向对，但漏了另一半 —— 列表没有上限：500 条时页面约 20,967px，`.smap-panel`（`absolute;top:10;bottom:10`）跟着被拉成整条列表高，点开详情几乎看不到内容。现在外框 `max-height:clamp(320px,55vh,620px)`、时间线自己滚；详情浮层钉在顶部并限高（`top:10px;bottom:auto;max-height:calc(100% - 20px)`）。实测 3 条时外框 290.6px、80 条时 622px（含 1px 上下边框）。
3. **≤480px 不再弹「点个★star」那句浮窗。** 它原来 `white-space:nowrap` + `left:0` 绝对定位，320/420px 下越界 29–34px，把整个文档撑出横向滚动条。现在窄屏直接不弹；宽屏改为限宽 + 允许折行，并补 `width:max-content` —— **只写限宽不够**：这个浮层的包含块是那枚 68px 宽的链接本身，允许折行后它会缩成「4 字一列」，截图里看得很清楚。
4. **★ 链接恢复 1px 细边框**（用户反馈：无边框显得飘）。`border:1px solid var(--dsw-alias-border-l1)` + `radius:6px` + `padding:0 6px`，**不加底色** —— 与徽标的区别靠「没有填充」维持。hover / 焦点时边框与文字同时转琥珀。
5. **★ 链接的键盘焦点环回来了。** 3.1.6 把 `:hover` 与 `:focus-visible` 写在同一条并给了 `outline:none`，键盘焦点只剩「灰 → 琥珀」这点颜色变化，浅色主题下几乎看不出焦点在哪。现在 hover 仍不要 outline，`:focus-visible` 单独补 `2px solid var(--dsw-alias-border-selected)` + `outline-offset:2px`，叠在细边框之外。
6. **非 files 页签不再留空的动作组。** `.smem-head-actions` 原来无条件渲染，可里面四颗按钮全都带 `tab === "files"` 或 `healthWork > 0` 的前置 —— 于是在星图 / 自动做梦 / 实验性页签上它只是个空 flex 项，白吃头部 `gap` 的一份 16px。现在外壳与内容同条件：真有一颗按钮才渲染。
7. **自动做梦卡内节间距 12 → 16。** `.smem-autodream{gap:12px}` 在文件里晚于 `.smem-module-card{gap:16px}`，同权重覆盖，于是「卡内节间距」出现两种值，「拍平后靠间距分组」打了折。

### 不变

- 交互一律没动：筛选、勾选、保存时机、抽屉、键盘事件、开关配色、chip 选中态、星图 canvas 绘制参数。
- 星图定高 `clamp(320px,55vh,620px)`（星空视角）未动；`lib/` 下宿主侧代码未动；i18n 键集未动；`package.json` 未动（版本号由维护者 bump）。
- 颜色仍然只用宿主 token，本轮没有新增任何字面色值（新用的 `--dsw-alias-border-selected` 已在 `.smem-btn:focus-visible` 用过）。

### 说法更正（对 3.1.6 那一版的两处）

- **「新增测试：无」不对。** v3.1.5…v3.1.6 的 `test/client-render-test.mjs` 实际是 **+78 行**。那一版确实没加新的测试文件，但加了断言，写成「无」会让后来的人以为闸门没动过。
- **「待办看板」被列进了拍平清单，可那一屏逐像素没变。** 同两份预览 HTML、同一视口（1240×1400）各截一张，PNG 字节完全相同（73,125 B，sha256 `C141CCF9…`）；根因也清楚：那个看板的根节点不是 `.smem-module-card`，`.smem-todo*` 规则在两版之间一行没改。不是问题，只是说明写过头了。

### 新增测试

无新增测试文件；改了 1 处断言：`test/client-render-test.mjs:3653` 的 `minmax(260px,1fr)` → `minmax(280px,1fr)`，文案同步。

### 实测

- `npm test`：**7766 passed / 0 failed，81.8 s**（净树跑；工作区有未提交改动时 `eol-test` 会按设计 SKIP 第 1 组的 4 条，所以要先提交再报数）。改过的 5 个文件 CR 计数全为 0。
- `client-render-test`：850 passed / 0 failed
- 快照 22 屏：**21 屏哈希变化**（CSS 内嵌进快照，预期之内），`promo` 一屏未变
- 截图（本机临时目录，全部 `read_image` 看过）：
  - 自动做梦·设置 1240×1400 浅色 / 深色：参数区 3 列，`当前 10 → 重启后 12` 与「单条字符上限」之间有明确间隙；深色下同形同色阶
  - 时间线 3 条 / 80 条：3 条外框 290.6px 无大片空白；80 条外框封顶 622px、时间线内部滚动（scrollHeight 3373 / clientHeight 532），详情浮层 538px 且不超出外框
  - 文件列表 320 / 420：`scrollWidth === clientWidth`（320/320、420/420），star 提示 `display:none`

## 3.1.6

**主题：把界面里多余的框去掉，把头部那一行收成一种形状。**

版本判定：3.1.6（PATCH）｜理由：纯样式 + 两处图标 / 文案，无逻辑改动｜运行时源文件 5、有效改动 127 行｜护栏：有效改动 ≤150 ✅；文件数 5 > 3 —— 超出项为文件数，五个分片同属一次统一的视觉层级收口（样式 / 面板 / 类型词表 / 徽标消费点 / 文案），拆版会把一件事散成两版，故仍按 PATCH 发

### 行为变更

**七处，都能看见，但都不改用法。**

1. **「卡套卡」拍平。** 模块卡（自动做梦 / 自动归档 / 外部访问 / 外部来件 / 跨设备同步 / 实验性设置 / 待办看板）里，每一节原先还各自带 1px 边框 + 10px 圆角 + 同一层底色 —— 内外同色、各画一圈线，屏上只剩「框套框」（外部访问一屏曾有 6 层）。现在卡内不再套框，节与节之间靠 16px 间距分组；卡头的 `border-bottom` 是这张卡里唯一的线。
2. **头部状态带只留一种徽标。** `.smem-badge`（原来是无框灰字计数）改成与 `.smem-tool-badge` 同款：1px 线 + 6px 圆角 + 11px 字 + `0 6px` 内距。红只留在 `.smem-tool-badge--bad` 的文字与边框上，没有整块红底。
3. **「复制修复提示词」归到右端操作组。** 它原来夹在体检 / 冲突徽标中间（同一行里状态与动作混着读），现在挪进 `.smem-head-actions`，排在「刷新」之后、「+ 添加记忆」之前。主操作仍然只有一颗。
4. **「点个★star」降级成纯文字链接。** 去掉 1px 边框与内距，只留次级色 + hover 变琥珀 + 那句浮窗；位置不变（状态徽标之后、弹簧之前）。
5. **归档卡虚线改实线。** 底色差（`bg-layer-2`）加内容压灰已经够说明「这条退役了」，线型不必再重复一遍。
6. **类型徽标不再带 emoji**（👤 📌 📁 🔗），`card.locked` 的「🔒 已锁定 / 🔒 Locked」与 `card.lock` 的「🔓 锁定 / 🔓 Lock」都去掉图标。i18n 键集一个没增删，只改了这两对值。三处按 `meta[0]` 拼串的消费点同步改成「图标位为空就不加空格」，徽标里不会留下前导空格。
7. **时间线的「列表」视角按内容收缩。** 容器定高（`clamp(320px,55vh,620px)`）只留给**星空**视角 —— 画布按容器尺寸算像素，不能动。列表视角改 `height:auto` + `min-height`，3 条数据不再在下方留一大片空白。

### 不变

- 交互一律没动：筛选、勾选、保存时机、抽屉、键盘事件、开关配色（`--dsw-static-blue-450`）、chip 选中态。
- 星图 canvas 绘制与星空视角的全部参数未动；`lib/` 下的宿主侧代码未动；`package.json` 与 i18n 键集未动。
- 颜色仍然只用 `--dsw-alias-*` / `--dsw-static-*`，本轮没有新增任何字面色值。

### 新增测试

无。样式改动由现有的两条闸接住：`client-render-test`（850 条，含 `.smem-starmap` 的 clamp 断言与头部弹簧顺序断言）与 `client-snapshot-test`（22 屏逐字节哈希）。

### 实测

- `npm test`：**7762 passed / 0 failed，89.9 s**（改完 CHANGELOG 后再跑一遍，与改动前同一条数）
- 快照：22 屏里 **21 屏哈希变化**（CSS 内嵌，预期之内），`promo` 一屏未变
- `client-render-test`：850 passed / 0 failed

## 3.1.5

**主题：把界面文案的一致性扫了一遍。**

版本判定：3.1.5（PATCH）｜理由：5 处文案统一，无逻辑改动｜运行时源文件 1（`client/55-i18n-memory.js`）+ 产物重生｜护栏内

### 行为变更

**五处文案统一，都小，但都能看见。**

- **三条回执不再带句号**：`界面入口已更新。` / `MEMORY.md 已经存在，没有改动它。` / `已建立 MEMORY.md 索引骨架。` —— 回执类 19 条里本来就有 16 条不带句号，这 3 条是走样。
- **`Remote memory dir` → `Remote memory directory`**：同一界面里 21 处用 `directory`，只有这 1 处用 `dir`。
- **两处标签占位符统一措辞**：原来一处写「用逗号分隔，例如：…」，另一处只有「例如 …」。现在两处都把分隔符说清楚。

### 扫了什么（这一版的交付物是结论，不是改动）

三遍扫描，脚本只回可疑清单：

1. **机械层** —— 794 键 × 中英两份：**键集完全对齐、占位符零不对称、en 零全角标点、零漏译**。
2. **术语与缩写** —— 小写的 `ssh` / `dsh` / `mcp` / `json` 逐条看过：全是命令名、包名（`dsh-context`）、路径（`~/.ssh/config`）或标签值，**该小写**；大写的 `DSH` / `SSH` 是产品名与协议名。这个区分是对的，不改。
3. **按「种类」找标点少数派**（`*.title` / `*.note` / `*.what` / `*.off` …）—— 7 个种类里 8 处少数派逐个看过：其中 7 处是「长句带句号、短标签不带、进行中用省略号」的自然区分，只有回执那 3 条是真走样。

**中英完全对称**：每一处中文少数派在英文那边都有对应的少数派 —— 说明它们不是翻译事故，是同一个人同一批写下的两种语言。这是本次扫描最有用的一条结论：**看中英不对称能找翻译问题，看中英对称的少数派能找原始措辞问题。**

### 不变

- 794 个键一个没增删，只改了 5 个值。
- 界面布局、交互、渲染结构全部未动；21 屏快照只有 `edit-drawer` 变（那是标签输入框的 placeholder）。
- 记忆格式、检索、注入、体积治理、外部访问、跨设备同步全部照旧。

### 新增测试

无。机械层已有守卫（`client-exec-test` 管「键集一致 / en 无中日韩字符 / 无死键」）；这次审的是说法层，靠一次性扫描完成。**扫描脚本没有进仓库** —— 它是一次性诊断工具，进仓库会变成第二份判据（而判据只该有一套）。要重建的话，判据写在这一节里。

### 实测

- 全量（脏树）：**7755 passed / 0 failed，102.7 s**
- 快照：`edit-drawer` 一屏按预期重出，其余 20 屏未动
- 重出图：14 张哈希一张没变（输入框有值时 placeholder 不显示）

## 3.1.4

**主题：报错别让人在原地打转。**

版本判定：3.1.4（PATCH）｜理由：三处界面 / 工具文案修正，无逻辑改动｜运行时源文件 3（`lib/tools/sync-tool.js`、`lib/sync/panel.js`、`client/55-i18n-memory.js`）+ 产物重生｜护栏内

### 行为变更

**「跨设备同步」卡里的失败提示与说明文字改了三处。**

1. **`no_host` / `no_remote_path` 不再自述 code。** 原文案是 `错误：no_host — 还没配置远端主机……`，而面板模板又拼了一次 `{code}`，屏幕上就成了 `这一步没走通：no_host 错误：no_host — …` —— 同一个词打印两遍。现在 `error` 只说人话，`code` 由调用方单独展示。
2. **不再说「在『外部访问 → 跨设备』里填」。** 那句话在工具面（对话里直接调）是对的，但在这张卡片里是循环指引 —— 用户就在那个地方，让他「去那里填」等于没说。现在只说「填一个 SSH 别名」，位置由各自的界面提示。
3. **主机说明加了「或点下面的设备自动填入」。** 设备 chip 就在输入框下方，但原来没有任何文字告诉人可以点它 —— 点了报 `no_host` 之后才去看输入框，容易以为 chip 是只读的。

### 不变

- `no_host` / `no_remote_path` 这两个 **code 本身没变**（仍是契约里的名字），变的只是展示文案。
- 三个动作、同步协议、写入门、报告格式全部未动。
- 记忆格式、检索、注入、体积治理、外部访问全部照旧。

### 新增测试

无新增套件。`sync-devices-test` 里那两条「文案与 `sync-tool` 一字不差」的断言跟着新文案走 —— 它们守的是「面板与工具不许读出两套说法」，正好是这次改动的关系。

### 实测

- 全量（脏树）：**7755 passed / 0 failed，100.1 s**
- 快照：`ext` 与 `sync-arbitration` 两屏按预期重出，其余 19 屏未动
- 重出图：只有 `sync-arbitration.png` 变

## 3.1.3

**主题：把界面里的「示例」还成示例。**

版本判定：3.1.3（PATCH）｜理由：只把界面示例与测试夹具里的真实环境标识换成虚构值，无新工具 / 参数 / remote / 设置项｜运行时源文件 1（`client/55-i18n-memory.js`）+ 产物重生｜护栏内

### 行为变更

**「跨设备同步」卡里的两段示例文字换了。**

- 远端主机 placeholder：`SSH 别名，例如 greycloud` → `SSH 别名，例如 my-server`
- 远端记忆目录 placeholder：`~/shengdian/memory` → `~/sage-mem/memory`

只是示例文字。已经填进设置里的值一个字节都没动。

### 为什么要改

那两个 placeholder 用的是**我们自己的真实环境**——一台自建服务器的主机名，以及一个带内部代号的目录。而它们是给所有人看的示例：示例就该是虚构的。

同一轮一并处理：

- **测试夹具里的同一批标识**：`greycloud` → `my-server`、`~/shengdian/` → `~/sage-mem/`、`honor-magic5` → `phone`（113 处，另有 3 处在脚本断言的字面量里单独补）。
- **CHANGELOG 2.31.0 那条**曾写着真实主机名与内网 IP，已改成「一台在线 linux 主机」并注明脱敏。
- **`initial-guide-test` 的路径守卫**：原来硬编码一个具体路径名来判断「初始记忆提示词不许含本机路径」，改成**检测任意盘符绝对路径**。判据更严，也不必把路径名写死在仓库里。

### 不变

- 同步协议、写入门、三个动作、报告格式全部未动。
- 界面布局与卡片行为未动 —— 只换了两段示例文字。
- 记忆格式、检索、注入、体积治理、外部访问全部照旧。
- 断言总数不变（干净树 7759 / 脏树 7755）。

### 新增测试

无新增套件。这次改的是字符串，靠既有断言兜底：`sync-gate` / `sync-upload` 里「`~` 在引号外求值」那几条会跟着新路径跑；`client-snapshot` 的 `ext` 与 `sync-arbitration` 两屏哈希按预期变化，**其余 19 屏一张没动** —— 这正好证明改动面就是这两处；`initial-guide` 换了路径判据之后仍然绿。

### 实测

- 全量（脏树）：**7755 passed / 0 failed，110.8 s**
- 重出图 14 张，**只有 `sync-arbitration.png` 变了**（它的夹具里就是那个 host 名），其余哈希不变
- 脱敏扫描（`git ls-files` 全量）：`greycloud` / `shengdian` / `honor-magic5` / 真实用户名 / 内网 IP / 内部中文称呼 —— **六类全干净**；剩下的 `C:\Users\someone` 之类是通用占位示例，保留

## 3.1.2

**主题：筛掉的卡片不该还赖在屏幕上。**

版本判定：3.1.2（PATCH）｜理由：修一个用户可见缺陷（列表残留 / 重复），无新工具 / 参数 / remote / 设置项 / 界面元素｜运行时源文件 1（`client/72-files-view.js`）+ 产物重生｜护栏内

### 行为变更

**在「文件列表」里换筛选条件之后，屏幕上不会再多出已经被筛掉的卡片。**

原来的症状：某条记忆在类型筛选下明明被筛掉，却一直挂在列表最上面；点「清除全部」或来回切标签几次之后，同一张卡会变成三张。**它不是筛选没生效** —— 筛选结果里根本没有它，是渲染完没被清掉。

真因是 React 的 `key` 不唯一。卡片用的是 `key: it.file`，而 `it.file` 只是 basename：同一条记忆「归档一份、又在顶层留一份同名」时，活动项与归档项的 key 完全相同（库里实际就有这种数据：`memory/project_sage-mem-history.md` 与 `memory/archive/project_sage-mem-history.md`）。同一个列表里出现两个相同 key，React 的 diff 从此错位，切换筛选时该移除的节点残留 —— 每切一次多留一张。

修法是把来源编进 key：活动 `act:`、归档 `arch:`。

### 排查记要（为什么它难查，留给下一个遇到同类问题的人）

三处都是对的，所以代码审查一路干净：

- **数据干净**：`listFiles` 实读 114 条、无重名；连调六次都是 114 条、零重复（宿主侧不累积）。
- **筛选判据正确**：用真实数据重演筛选 —— 「用户」4 条、「反馈」35 条、「用户+反馈」39 条，这几种筛选下那个文件**一条都没有**。
- **渲染路径正确**：`FilesView` 只渲染 `filtered`，全链路没有 `sort` / `unshift` / 置顶；归档条目的 `type` 也是真值。

只有 key 不唯一。所以「按代码不可能」这个判断在渲染层失效了一次。

### 不变

- 筛选语义未动：状态、类型、标签、搜索的组内 OR / 组间 AND 完全照旧。
- 归档与活动的区分、卡片内容、锁定状态、所有动作按钮未动。
- 记忆格式、检索、注入、体积治理、外部访问、跨设备同步全部照旧。
- 断言总数 7748 → 7759（干净树口径，见下）。

### 新增测试

`file-list-key-test.mjs`（11 条）—— 它不读源码字符串，而是把真实分片（05 / 55 / 50 / 72）拼进 vm，包一层 `h` 抓 `props.key`，然后断言：

- 活动 + 归档同名时，两张卡片的 key **不相同**；
- 来源可辨（`act:x.md` / `arch:x.md`）；
- 一整个混合列表里 key 全局唯一；
- **反向对照**：同一组夹具退回裸 `it.file` 必定撞 —— 证明这组数据真能命中那个 bug，不是摆着好看。

### 实测

- 全量（脏树）：**7755 passed / 0 failed，100.9 s**。
- 全量（干净树）：**7759** —— 干净树比脏树多 4 条，是 `eol-test` 在干净树上才做的字节比对（脏树按设计跳过）。3.1.1 那节写的 7748 是当时的干净树口径；这一版起用 7759。
- `client-render-test` 843 / `client-snapshot-test` 35 全绿，**21 屏快照一张没变**（key 不进渲染输出）。

## 3.1.1

**主题：让测试不许再「静默 20 分钟」。**

版本判定：3.1.1（PATCH）｜理由：只改测试运行器与文档，`lib/` 与 `client/` 一行未动；无新工具 / 参数 / remote / 设置项 / 界面元素｜运行时源文件 0｜护栏内

### 行为变更

**对使用者：没有。** `package.json` 的 `files` 白名单是 `lib/` / `cordis.patch.yml` / `skills` / `NOTICE` / `icon.png`，**`test/` 不进包** —— 这一版与 3.1.0 的 npm 包内容逐字节相同，只有 `version` 字段不同。升级与不升级没有区别；发这一版是为了让仓库里那份工具改进有个可追溯的落点。

**对维护者：`npm test` 的输出变了三处，并且再也挂不出「无限等待」。**

- 每个套件的卡片头改成**跑之前**打印。原来是跑完才打，于是任何挂起都表现为「上一段输出之后什么都没有」，分辨不出是前一个套件没退出、还是它自己卡住。
- 单套件 **120 秒上限**（`SIGKILL`）。原来的 `spawnSync` 没有超时，一个子进程不退出就等于整份测试无限静默。
- 超时会打印**它死前的最后 8 行输出**；一个字都没输出时直接判读成「卡在第一条 `console.log` 之前」。汇总行带上每个套件的耗时，末尾给总耗时。

### 说法更正

**3.1.0 之后记在 `docs/status.md` 里的那条「`snapshot-stress-test` 偶发卡死」结论是错的，现予推翻。** 原记录写「它跑全量时 20 分钟无输出，kill 掉重跑就好」，并猜了两个方向（清理临时目录撞占用 / 与出图抢 I/O）。

按现场残留查完的结果：

- **它不是慢**：单跑 0.53 s、全量里 458 ms；全仓最慢的套件是 `client-snapshot-test` 24.5 s，它连前二十都进不去。
- **不是清理阶段**：kill 时留下的那个 mkdtemp 目录里只有一个**空的 `memory/`、零文件**，目录创建与最后修改只差 **1 ms** —— 连第一个 20 MB 文件都没写出来。
- **不是前序套件拖住了它**：`run.mjs` 沙箱的 `pass-log.jsonl` 恰好 7 行，正好停在它之前。

卡点被压到「模块加载 / 构造 / `engine.load()`」这一段，而那段代码里没有任何等待、循环或锁 —— 它靠自身停不了 20 分钟。**结论：阻塞来自进程外部（磁盘 I/O 被环境卡住），不是产品代码在等。** 这类阻塞改代码消不掉，只能让它可见 —— 这就是上面那三处输出改动的由来。

仍未定的只有「具体是杀毒、索引还是并发构建」：现场只有「目录建好 1 ms 后就没再动」这一个事实，没有系统侧日志，无法再往下锁。

### 不变

- 运行时一行未动：记忆格式、检索、注入、体积治理、白名单导出、跨设备同步、MCP 面、面板界面全部照旧。
- 断言总数不变，仍是干净树上 **7748** 条。
- 顺手修的一处测试竞态（`access-test` 原来只等 40 ms 就断言台账落盘，紧接着的 `statSync` 没有存在性守卫，文件没出现时整份套件炸成 ENOENT）**只改测试**，不改被测行为。

### 新增测试

无新增套件。这次改的是「让已有的 133 个套件跑不完时能被看见」，不是「多测了什么」。验证方式是一份隔离副本：把 `run.mjs` 原样抄出来，名单换成一个正常 fixture + 一个永不退出的 fixture、上限改 3 秒 —— 超时被掐、死前输出取回、汇总标「⏱ 超时强杀」、exit 1，整跑没有吊死。

### 实测

- 全量（干净树）：**7748 passed / 0 failed，98.8 s**，0 条 FAIL、0 次超时。
- 全量（脏树）：7744 —— `eol-test` 按设计跳过 4 条字节比对。**这两个数字以后要分清**：干净树才是 7748。
- `access-test` 单跑连绿六次；修完再跑三次 100/0。
- `npm pack --dry-run`：白名单与 3.1.0 一致（`test/` 不在其中）。

## 3.1.0

**主题：跨设备这件事，从「能调」到「能点」。**

版本判定：3.1.0（MINOR）｜理由：新增能力（面板入口 + 设备候选 + 两个远程方法），没有破坏性变更 —— 三个工具、设置段、冲突记录全部照旧。

### 行为变更

**一、外部访问页多了一张「跨设备同步」卡。**

`memory_sync_check` / `pull` / `push` 从 2.27.0 起就只能从对话里调；这一版把它们装进界面：

- **主机**：手打 SSH 别名，或点「看看有哪些设备」从 Tailscale 里挑；
- **远端记忆目录**：失焦即存（之前只能改 `settings.json`）；
- **三个按钮**：检查（只读）· 拉取 · 推送。拉取与推送**先预演**，看清清单再点「执行」，执行前还有一次二次确认；
- **首次推送**多一道「确认并推送」—— 与工具面的 `confirm: true` 是同一件事，只是换成人话；
- 结果就是那条 markdown 报告原文，留在卡里，比进度条诚实。

**二、Tailscale 设备发现：只列候选，不做鉴权。**

`tailscale status --json` 的在线节点排成可点的 chip（host / os / 在线点）。越界的地方写在代码注释里：能列出候选只说明「已经过了一层 ACL」，**不说明那是你的机器** —— 真正拦写的是写入门那三层（D64 ②）。所以 `tailscale` 不存在 / 未登录 / 返回空，全部降级成「手打别名」，**功能不依赖它**，也不弹红框。

**三、顺手把护栏放宽了两条（有理由，记在这儿免得下次惊讶）。**

`structure-test` 里「组合根 ≤ 1000 行」改成 ≤ 1060、「本地 import ≤ 20」改成 ≤ 21。原因是第五块 Gateway（`SyncGateway`）按 D21 必须定义在组合根（manifest 的 `sourceLocation` 全表硬编码 `lib/index.js`），而 `devices()` / `run()` 只能从 `sync/*` import。**这是在记债不是消债**：组合根现在 1048 行，下一个面再挤进来的话，该做的是把 Gateway 定义搬出组合根，不是继续抬数字。

### 不变

- 三个同步工具的行为、参数、返回形状**一行未动**；面板只是它们的又一个调用者。
- 写入门三层、删除两个方向都不自动执行、冲突留两份由人裁决 —— 全部照旧。
- 记忆格式、检索、注入、体积治理、白名单导出、MCP 面未动。

### 新增测试

| 套件 | 条数 | 盯什么 |
|---|---|---|
| `sync-devices-test`（新） | 146 | Tailscale 解析（`dnsName` 去尾点 / 不含自身 / 离线剔除 / 九种非法输入）+ 三个动作的分派与参数透传 |
| `client-render-test`（扩） | 748 → 843 | 新卡：设备候选与降级、失焦保存、预演→执行、`need_confirm` → 「确认并推送」、失败不吞、旧宿主缺接口 |
| `schema-surface-test`（扩） | 29 → 37 | 两条 `sync.*` 的入参/结果形状，含 `action` 枚举的反向对照 |
| `structure-test`（扩） | 40 → 43 | `sync.*` 两条的 namespace 与位置类 |

### 实测

- 真机 `tailscale status --json` 解析出一台在线 linux 主机并过 schema —— 断言本身只校形状，不校「一定是 true」。（2026-12-06 脱敏：原文写了具体主机名与内网 IP，挪掉了。）
- 快照 21 屏重生成：19 屏「去掉 `<style>` 后逐字节相同」（只多了一份样式），2 屏正文真的变了（`ext` 与 `sync-arbitration`，都因为新卡进场）。做法是用 `git worktree` 拉出旧版并排比对，不是凭印象。

## 3.0.0

**主题：跨设备从「能看」到「能写、能裁决」。**

版本判定：3.0.0（MAJOR）｜理由：技术上是**纯增量**（旧记录、旧工具、旧设置全部照读照用，没有一个必填参数变过），占 MAJOR 是因为路线图把跨设备整体定为大版本 —— 这一版把这条线两个方向补齐了：**能推出去**、**能裁决**。工具面 +1、远程面 +1、冲突记录 +3 字段、面板 +1 张卡。运行时源文件 +4（`gate` / `upload` / `push` / `instance` / `resolve`）、有效改动约 2000 行。

### 行为变更

**一、新工具 `memory_sync_push`：把本地动过的推出去。**

拉取的反向。**默认只预演** —— `apply` 不传就出清单，一个字节都不发。

| 类别 | 会做什么 |
|---|---|
| 本地新增 | 远端**排他新建**：同名已存在就转冲突，绝不覆盖 |
| 仅本地改 | 先核对远端当前版本、旧文件备份到远端 `<状态根>/backup/<ts>/`，再覆盖 |
| 两侧都改 / 两侧各自新增且不同 | **远端一个字节都不写**，两份正文进一条冲突记录 |
| 远端新增 / 远端改 / 任何删除 | 不处理（远端新增归拉取；删除两个方向都不自动执行） |

写之前过三道门，**这是这一版唯一真正的新东西**：

1. 远端记忆目录**旁边**有 `.sage-mem/` 状态根 —— 判据不是「这个路径存在」，而是「这个目录是 sage-mem 建的」；
2. 里面的 `instance.json` 读得出 `deviceId`；
3. **这台设备确认过**。第一次推送（或远端重装、换了库）必须显式 `confirm: true`；确认痕迹记在**本机**的 `<状态根>/sync/push-baseline.json`，**不写远端** —— 写远端正是这道门要拦的事。

上行是**一次 ssh**：`STAGE n` + 头/正文交替 + `COMMIT`，正文走 stdin、脚本走命令行。远端先把全部正文收进 `incoming/` 并逐条核 sha256，读到 `COMMIT` 才动记忆目录 —— 断线等于什么都没进去。

**二、跨设备差异卡：三个裁决动作。**

拉取与推送遇到「两边都动过」都不替你选，而是留一条记录。它们现在有统一出口：**外部访问 → 跨设备差异**（只列跨设备来源的那些；autodream 造的冲突仍在「库健康 → 冲突队列」，两处不混 —— 面板**没有**新增第七个页签）。

每条给出哪台远端、哪个文件、一份**逐行对比**（单栏、行级、差异块前后各 3 行上下文；任一侧超过 2000 行就不做 diff，直接说「用 `read_memory` 分别看」，**不编一个 sha 出来**）。三个动作：

| 动作 | 写什么 | 基线 |
|---|---|---|
| 留本地 | 本地版推到远端（覆盖前先备份；远端版本对不上就拒绝） | 推进到本地版 |
| 留远端 | 远端版写本地（带版本守卫） | 推进到远端版 |
| 手工合并 | **一个字节都不写**，只把记录标成已裁决 | 不动 |

前两个都会覆盖一份真实文件，所以都有二次确认。裁决失败时记录保持待裁决、**基线不动** —— 下次检查还会报，而不是假装修好了。这条是这一版最容易写错的地方：漏了推基线，用户会看到「修了没用，同一个冲突又冒出来」。

**三、冲突记录多了三个字段（纯增量）。**

`origin`（`sync` / `autodream` / `manual`）、`host`、`remotePath`。老记录读到空串，不需要迁移。没有它，面板只能靠 `kind` 猜来源，而「跨设备两侧都改」与 autodream 的 `external_change` 在语义上是同一句话。`origin` **不进 id 指纹** —— 同一起冲突被不同来源发现，仍是同一条记录。

**四、`spawnSsh` 现在会关掉 stdin（修一条一直在坑拉取的缺陷）。**

`execFile` 给子进程开一条 stdin 管道且从不关闭。Windows 的 `ssh.exe` 在某些时序下会等这个 EOF：命令早就跑完了，ssh 也不退出，一路挂到 30 秒超时，而报出来的字是「连不上远端」。真机实测**20 次里 3 次**；探门 / 清单 / 取正文三条路全中，一次推送 2–4 条 ssh，等于三到五成概率白等。关掉之后 20/20，中位耗时不变（≈0.36 s）。这条从 2.27.0 起就存在，只是没人量过。

### 不变

- **删除永不自动执行** —— 两个方向都是；`inconsistent` 只报不猜；写之前核 revision。
- **不做**双向自动合并、后台自动推送、一键全裁决、冲突记录跨设备同步。
- 记忆格式、检索、注入、体积治理、白名单导出、MCP 面**一行未动**；`1.0.0` 契约基线仍然成立。
- 已有的 `memory_sync_check` / `memory_sync_pull` 行为不变（拉取只多了冲突记录上的来源字段）。

### 新增测试

八个新套件、共 761 条断言：

| 套件 | 条数 | 盯什么 |
|---|---|---|
| `sync-gate-test` | 100 | 写入门：五种挡下的结论 + 36 种输入组合穷尽 |
| `sync-upload-test` | 102 | 线格式：编码后的字节逐字节相等、远端脚本原文结构 |
| `sync-push-test` | 134 | 推送 wiring：门 → 计划 → 预演 → 上行 → 基线 |
| `sync-instance-test` | 179 | 设备身份与推送基线（10 处变异验证全部变红） |
| `remote-input-test` | 41 | ssh 的 stdin 通道：字节往返 / EPIPE / 超时 / 封顶 / 关 stdin |
| `sync-arbitration-test` | 101 | 三个裁决动作 + 基线三条纪律（U9 反向对照：不推基线则冲突复活） |
| `conflict-origin-test` | 43 | 来源字段的增量兼容与去重不受影响 |
| `sync-diff-test` | 61 | 行级 diff：折叠、行号、2000 行边界 |

另有三处扩写：`client-render-test` 684 → 748（新卡、过滤、三个动作）、`schema-surface-test` 21 → 29、`code-registry-test` 16 → 31（新增一组「用变量传码的路径也要登记」—— `resolve.js` 的 12 个码原来整片在扫描视野外）。

**渲染快照重生成了一次**（21 屏）：新卡的样式跟 `11-starmap-styles.js` 一样由分片自带并幂等注入，而快照 HTML 内嵌整份 `<style>`，所以每张都变；**去掉 `<style>` 之后 21 屏正文逐字节相同**（同一份代码关掉注入跑了对照）。

顺带把 `access-test` 那一组「不开 DEBUG 就零输出」改成显式写 `SAGE_MEM_DEBUG=0`：原来靠「环境里恰好没有」，本机 shell 里留着一个 `=1` 就会假红 —— 2026-12-05 真踩到。

### 实测

- **真机 e2e 两轮**（Linux / dash + bash，走真实 ssh）：七条协议用例（新建 / 覆盖+备份 / 撞名冲突 / revision 过期 / 空格文件名 / 断线 / 目录缺失）+ 全链路 a–g（预演零写入 / need_confirm / 首推 / 基线记得 / 换库回到确认 / 硬闸一不读清单 / 冲突留两份）。
- **第一轮七条全灭**，根因是初稿的 `sh -s`：脚本与正文共用 stdin，而 `sh -s` 的 stdin 归脚本解析器 —— 它一次 `read()` 把脚本连同载荷一起吞掉，dash / bash / `sh -s < 文件` 都一样。改成**脚本走 argv、正文走 stdin** 之后才通。这条写进了 `docs/decisions.md` D64 的补记。
- `spawnSsh` 关 stdin 前后各 20 次压测：3 次超时 → 0 次。

## 2.33.4

**主题：判据统一 —— 同一件事只用一把尺子。**

版本判定：2.33.4（PATCH）｜理由：一处真修复（索引链接大小写）、两处「同名不同物 / 同物多把尺子」的收敛、一份文档更正｜运行时源文件 14 个、有效改动约 170 行 —— **超 PATCH 护栏，是「纯改名 + 等价替换」这一类，见文末说明**。

### 行为变更（只有一条）

**索引里写 `[A](project_a.MD)` 现在算一条链接了。**

`audit.js` 的 `INDEX_LINK_RE` 原来是 `/\]\(([^)]+\.md)…/g` —— **区分大小写**。于是索引里把扩展名写成 `.MD` / `.Md` 的文件**根本不算被链接**：它不进 `indexEntries`、不进悬空判定，随后以「漏索引」的形式出现在体检里。真链接被报成没链接。

这条与仓库自己的判据冲突：`shared/md-name.js` 的 `MD_NAME_RE` 带 `/i`，注释写着「扩展名大小写不敏感：文件系统（NTFS / APFS）就是如此，`a.MD` 必须与 `a.md` 同宽」。索引链接是同一个东西的另一种写法，没有理由用另一把尺子。

4 条回归（`review-211-q17-test.mjs` 第 4 组）。**反向对照**：把 `i` 去掉 → 4 条红，其中一条直接报出「`project_b.md`, `project_c.md` 被误报成漏索引」。

### `revisionOf`：同一个摘要的两种呈现，被分到两个模块、共用一个函数名

两个同名函数，值域完全不同：

| 模块 | 改前 | 改后 | 入参 | 返回值 |
|---|---|---|---|---|
| `memory/write-protocol.js` | `revisionOf` | **`revisionOfBytes`** | `Buffer` | 64 位裸 hex（写守卫域） |
| `memory/chunks.js` | `revisionOf` | **`revisionOfText`** | `string` | `sha256:<前 12 位>`（展示域） |

**它们不是两个概念**：同一份内容，短的 `hex.slice(0,12)` 就是长的那 64 位 hex 的前 12 位 —— 同源，只是截断方式不同。问题在于**两者都不校验入参类型**，所以把调用点搬错模块不会抛异常，只会得到一个「看起来完全正常、值不同」的字符串。

今天没有任何一处把短形交给 `expectedRevision`（两个域各自闭环），所以这是**可诊断性债**，不是线上故障。但它的失配形态是「永远误报 stale」而不是「写坏数据」—— 修的成本远低于事后定位。

改名 + 两处定义互相指认的注释，11 个 lib 调用点与 4 个测试逐个核过实参类型（**没有一处与定义声称的不符**）。

新守卫 `test/revision-domain-test.mjs`（18 条）钉三件事：
1. **同源**：同一段 bytes，长形的前 12 位 === 短形去掉前缀；
2. **列表与读取同宽**：真实 Gateway 的 `listFiles()[i].revision === readFile(name).revision`，且都是 64 hex，**目录里每一条**都比；
3. **反向对照**：短形喂 `expectedRevision` → 必得 `stale_revision` 且盘上一字未动；同一 gate 交回全长值 → 写入成功（没有这条正向对照，「一律拒绝」也能让第 3 条恒绿）。

顺带对齐了客户端夹具的值域：`client-render-test.mjs` 里 `listFiles` 的假数据原来写 `sha256:aaaaaaaaaaaa`，而客户端的 revision 走的是**写守卫域**。宿主测试钉 W 域、客户端测试教 C 域，两个套件都绿 —— 这就是「接口里同时存在两种值域」的实证。改完快照没红（revision 不进任何一屏的渲染文本）。

### `nameKey`：21 处名字比较收回唯一基准

`memory/naming.js` 的 `nameKey` 注释自称「唯一的名字比较基准」，但 `lib/` 下有 70 处 `.toLowerCase()` 绕过它，`basename` 那半正是挡路径成分的。

先写守卫、再改代码（**先红后绿**）：新守卫 `test/name-basename-test.mjs`（51 条）对着 2.33.3 的原始代码 **12 红**，改完 51 绿。红的分布就是病根的分布 —— 写侧存原文、读盘不归一、对账/归档查表与写侧不同基准、路径形态的键会原样落盘。

改动集中在四处，都是「同一份数据的写作和读法用了两把尺子」：

- **台账**（`memory/access.js`）：写入时键走 `nameKey`、读盘时归一、回收死键时归一、`idleDays` 查表时归一 —— 四处必须一起改，只改一处会从「碰巧对」变成「稳定不对」。实际可达的失配是**大小写**（同一文件两种写法 → 两个键 → `idleDays` 只认其中一个 → 自动归档阈值算错）；路径那半是契约加固（回收死键那步是 `stat(join(memoryDir, key))`）。
- **审计**（`autodream/audit.js`）：索引链接目标、漏索引比对、悬空判定、`supersededPool`。`AUDIT_SKIP_FILES` 那张**有意更窄**的表没动（`audit.js:59-64` 有专门注释说「同名不同义」）。
- **工具层**（`autodream/tools.js`）：`resolveRealName` 的 5 个调用点全部是 `basename(validated)`。
- **设置**（`settings.js`）：生效保护名单与 `reserved.json` 的比对。

### 三处「判据等价但不该统一」—— 判断不改，写清理由

这一节是本次最值得留的部分：「应该用唯一判据」不是无条件的。

1. **`mirror/policy.js` 的 5 处与 `sync/policy.js` 的 1 处没换**。它们上一行就有 `isPlainMdName` 或显式的 `/ \ \0` 拦截，走到比较时名字已是单段，`.toLowerCase()` 与 `nameKey` **可证明相等**。但换进来要付的代价是真的：这两个文件被 `structure-test` 第 5 组钉在**纯逻辑层**（「import 时不读环境」），而 `nameKey` 住在 `memory/naming.js` → 它 import `memory/config.js` → 那个文件的模块顶层会 `readFileSync(<状态根>/reserved.json)`。改了**测试照样全绿**（`structure-test` 只查直接 import 里有没有 `node:`），但那个模块从此 import 就碰盘。**这种破坏不会让任何断言变红，正是这个仓库最怕的一类。**
2. **`memory/config.js` 的那处分类错了**：它是「存储归一 + 校验」的前半步，不是名字比较。换成 `nameKey` 会**放宽** —— `'a/../MEMORY.md'` 会被洗成 `'memory.md'` 然后通过剩下的校验，一个带路径的输入被**接受**成保护名；现在是当场拒掉。方向正好反了。而且物理上也做不到：`naming.js` import `config.js`，反手就是循环依赖。
3. **`intake/policy.js` 的 3 处不需要改**：它走到比较时已经过了 `normalizeEntryName`（`SLUG_RE` + `isPlainMdName`），且那个文件是纯策略层（零 node 内建）。其中 `:71` 那处还是**扩展名判据**，执行在 `SLUG_RE` 之前 —— 改成 `nameKey` 会先 `basename` 再判，等于把 `../../MEMORY.md` 洗成 `MEMORY.md`。

记在这里的意义：下次谁做「全仓 `.toLowerCase()` 清零」，会先看到这三条为什么不能碰。

### 文档

README 说「面板是四个页签 + 2.9.0 加的第五个实验性」—— 实际是**六个**（2.25.0 加了「外部访问」）。双语同步更正。顺带确认了一句现在为真的话：「下面每张图都是从仓库里的界面代码渲染出来的」—— 上一版补上 `initial-guide` 的屏定义之后，这句话对全部 14 张图成立。

### 实测

- 全量 **6642 passed / 0 failed**（117 套件；新增 `revision-domain-test` 18 条 + `name-basename-test` 51 条 + q17 第 4 组 4 条）。
- 两处「改坏→红、改回→绿」都做了：`INDEX_LINK_RE` 去掉 `i` → 4 红；`nameKey` 守卫对着旧代码 → 12 红。
- `mirror-policy-test` 79 / `structure-test` 40 / `archive-test` 156 / `ad-matrix` 37 / `autodream-size-test` 89，全绿 —— 证明两处「判断不改」是对的。

### 为什么这一版带 14 个运行时文件还是 PATCH

护栏是「运行时源文件 ≤3」，这版超了四倍。理由是**这一版的改动几乎全是「换名字 + 换等价判据」，行为不变**：
- `revisionOf` 改名：11 个调用点全是机械改名，值域没动；
- `nameKey` 收敛：21 处都在「输入恒为单段」的位置，替换是可证明的恒等变换；
- 只有 `INDEX_LINK_RE` 那一个字符是真行为变更。

把它们拆成三版，会得到「改了 7 个文件名的一版」「改了 21 处判据的一版」—— 对读者没有信息价值。真正需要看清楚的是「哪些该统一、哪些不该」，那是这一节的内容，不是版本号能表达的。

---

## 2.33.3

**主题：两处「声明是这样，实际不是这样」。**

版本判定：2.33.3（PATCH）｜理由：一处安全修正（外来提交的名字校验）、一处开发依赖对齐｜运行时源文件 2 个、有效改动约 15 行｜护栏内。

一版里放两件事，因为它们是同一个形状：**代码里写着一条保证，而那条保证并不成立。**

### 行为变更（只有一条，且只对非法输入生效）

**外来提交里带路径成分的名字，现在会被拒绝；修之前它会写到记忆目录外面。**

归并器的批准路径（`merge.js` 的 `approve`）是**从磁盘读 pending 文件**再处理，**不经过 `validateSubmission`** —— 也就是说 pending 目录是它唯一信任的东西。这条链上有两个洞，叠在一起才成立：

1. `proposeFor` 不做名字校验，`name: '../MEMORY.md'` 原样成为 `targetFile`，而 `../memory.md` 不在主库名单里 → 判成 `create`（新条目）；
2. `merge.js` 的保留名闸门写的是 `RESERVED_FILES.has(String(targetFile).toLowerCase())` —— **直接小写，丢了 `basename`**。于是 `'../memory.md'` 不在集合里，放行；
3. `join(memoryDir, '../MEMORY.md')` 落在记忆目录**外面**，先在那里建临时文件、再 `link` 成目标，最后还把这一条补进了索引。

现在：`proposeFor` 先用 `isPlainMdName`（全库同一份判据）挡路径成分，`merge.js` 的闸门换成 `isReserved`（走 `nameKey`，`basename` 那半正是挡这类输入的）。

**伤害边界要说准**：`writeFileExclusive` 用 `link` / `open('wx')`，目标已存在就是 `EEXIST` —— **覆盖不了任何已有文件**。所以它从来不是「能改你的索引」，而是「能在记忆目录外凭空创建一份文件」。等级不高，但它绕过的正是那一行注释写着的保证（「目标是保留名，不接受外来写入」）。

**可达性**：正常提交路径有校验（`normalizeEntryName`），`..` 与 `/` 进不来。所以这不是「外部 agent 现在就能打」，而是「pending 目录被手改、或被同步进来一份时，第二道防线是句假话」。第二道防线的价值全在「第一道失效时它还在」，写成假话就等于没有。

回归测试 11 条（`intake-merge-test.mjs` 第 6 组）：直接往 pending 目录伪造文件（不走 `submit()`，那条路有校验），断言拒绝、`action` 是 `reject`、**记忆目录的兄弟目录里没有新增文件**、索引里没有被写进带路径的名字，外加一条正向对照（合法名字照常落库，证明不是一刀切）。

### 开发依赖对齐：本地与 CI 终于跑同一棵树

`devDependencies` 一直钉着旧版，而宿主装的是新版 —— CI 走 `npm ci` 用锁里的旧版，于是**两边跑的不是同一棵依赖树**。

| 包 | 旧（声明 = 锁） | 新 |
|---|---|---|
| `@deepseek-ai/cordis` | 4.0.4 | **4.1.0** |
| `@deepseek-ai/dsh-typert-protocol` | 0.2.0-rc.1 | **0.2.2-rc.5** |
| `@deepseek-ai/dsh-client-locale` | 0.2.0-rc.1 | **0.2.2-rc.5** |
| `@deepseek-ai/dsh-skill-filesystem` | 0.2.0-rc.1 | **0.2.2-rc.5** |

依据是**宿主实际装的那一版**（`0.2.2-rc.5`，其树内 cordis 4.1.0），不是 npm 的 `latest` —— 那三个 dsh 包的 `latest` 标签停在上一代（`0.0.1-rc.x` / `0.1.0-rc.6`），跟过去就会重演 2.19.1 那次 ERESOLVE。`peerDependencies` 的范围**一个字没动**：`cordis: ^4.0.2` 已被 4.1.0 满足，其余几条是「能兼容多老的宿主」的承诺，追平宿主不需要改它。

### 顺带发现：那四条 peer 范围其实从来没生效过

按 node-semver 的预发布规则，**任何 `0.2.x` 的预发布版本都不满足 `>=0.1.2-rc.1`**（`0.2.0-rc.1` / `0.2.2-rc.5` / `0.2.3-alpha.3` 实测全是 `false`）。也就是说四个 `>=0.1.2-rc.1` 的 peer 声明是**纯声明、从不生效**。

这条写在这里不修，因为改范围等于改兼容承诺，得单独决定。但它解释了为什么 2.19.1 那次「把 peer 写对」并没有让 npm 停止报 ERESOLVE。

### 实测

- 全量 **6569 passed / 0 failed**（115 套件；比上一版多 11 条，就是第 6 组那批回归）。
- `npm ci --dry-run` → `up to date`（锁与 `package.json` 已对齐，不再列 add/remove/change）。
- 升级后连跑两次全量，都是 0 failed。
- 修漏洞前后各跑一次第 6 组：**把校验关掉 → 4 条红，其中一条直接报出「兄弟目录里新增了 escaped.md」**；改回 → 全绿。这条反向对照是本次最硬的证据。

### 已知未做

- **CI 三档 Node（18 / 20 / 24）本地验不了**（本机只有 24.22.1）。这是本次唯一没被本地证据覆盖的风险点，靠 CI 兜。
- **`npm ci` 会把 `headless` profile 桥进本仓库的四个 junction 换成实体目录**（`bridge-doctor` 报 `BRIDGE-NOT-LINK`）。实体目录里的版本是对的（同 `0.2.2-rc.5`），功能正常，所以没在发版前动它；要恢复桥机制得手工删掉那四个目录再跑 `bridge-rebuild --fix`。
- 锁重新解析时 `zod` 从 4.4.3 升到 4.6.7（空目录按 `^4.4.3` 取最新，是脚本注释早就写明的行为），顺手绕开 4.4.3 那条 high 公告。

---

## 2.33.2

**主题：发布展示面与仓库卫生 —— 把「图是旧的」「打包内容与本机不同」这两件事收掉。**

版本判定：2.33.2（PATCH）｜理由：零新增对外面（无新工具 / 参数 / remote / 设置项 / 界面元素），只有展示物重出、一处注释修正、一道新守卫｜运行时源文件 1 个、有效改动 1 行｜护栏内。

### 行为变更

- 无。记忆格式、工具、设置项、界面交互**一个字节没动**。
- 唯一能感知到的是**界面截图换了**：14 张图全部按当前代码重出（上一批停在 2026-11-22，之后 2.29.0 的界面重做、2.32.0 的视觉收敛、2.33.1 的 token 修复都没反映进去）。

### 市场只展示 3 张图

`screenshots.json` 从 **5 条改成 3 条** —— 市场卡片超过 3 张就整组不显示。选的三张是「管理 / 整理 / 体检」这条主线的三个面：

1. `files-list.png` —— 记忆列表（这是什么）
2. `autodream-settings.png` —— 自动做梦设置（它替我维护记忆）
3. `audit.png` —— 库健康（冲突裁决 + 体检）

星图那两张（`docs/starmap.png` 与 `starmap-list.png`）**仍随 README 发布**（README 里在讲星图那一节），只是不进市场。原来的第 5 条 `initial-guide.png` 从清单里撤掉，原因见下。

### 一张「永远不会更新」的图

`docs/images/initial-guide.png` 被双语 README 引用，但**它从来没有屏定义** —— 出图脚本只认屏定义里的 `out`，所以这张图从 2.12.0 起就没有生产者，一直是 2026-11 的样子。README 第 173 行写着「每张图都是从仓库里的界面代码渲染出来的」，那句话对这张图**一直是假的**。

现在补上了第 ⑪ 屏（`client-render-test.mjs` 的 `emitPreview`）：空库 + 切到「实验性」页签，卡片取**展开态**（那正是它要对「刚装完、库还空着」的人说的话），并加了「卡片在不在 / 提示词正文有没有摊开」的自检 —— 空屏拍成快照就是守护一张白纸。

顺带修的：出图脚本的脱敏白名单补了四类名字（随包技能 `SKILL.md`、初始提示词建议新建的三条起步记忆名、待办看板的固定数据源 `project_session-state.md`）。判断标准不是「名字像不像真的」，而是「它是不是产品自己写死在代码或文案里的名字」。

### 行尾漂移：索引是干净的，脏在工作树

一直以为 `.gitattributes` 的 `* text=auto eol=lf` 没生效，实测**结论相反**：索引里的 blob 本来就是 LF，377 个索引文件里「本该是 LF 而 blob 不是」的是 **0 个**。所以 `git add --renormalize .` 一行改动都没有。

脏的是磁盘：

| 文件 | blob | 磁盘 | 差 |
|---|---|---|---|
| `lib/memory/scan.js` | 40,525 B / 0 CR | 41,303 B / **778 CR** | 整份 CRLF |
| `docs/1.0.0-boundaries.md` | 32,823 B / 0 CR | 32,824 B / **1 CR** | 一行表尾 |

这个差异 `git status` **看不见**（`core.autocrlf=true` 把它隐掉了），但 `npm pack` 打的是**磁盘字节** —— 也就是说本机 `npm publish` 出来的包与 CI 发的那份不同。上一版实测过：本机 785,660 B vs 已发布 785,415 B，唯一差异就是 `scan.js` 的 775 个 CR。

两个文件的修法是「删掉再检出」（`git checkout-index -f` 不动它：git 认 stat，认出来的结论是「没变」）。修完逐字节与 blob 相同，`git diff` 仍然是空的 —— **这次修复在 git 眼里不存在**，所以必须靠守卫。

### 新增守卫：`test/eol-test.mjs`（23 条）

判据：`git ls-files` 里的每个文本文件，**磁盘字节 === `git cat-file` 的 blob**（逐字节）。二进制按 `text:unset` 排除。

关键设计：**SKIP 的判据不是「`git status` 非空」**。实测有三种状态长得很像但含义完全不同：

| 磁盘 | `git status` | `diff --numstat` | 是什么 |
|---|---|---|---|
| CRLF，刚被工具写坏 | `M` | **空** | 漂移本身 |
| CRLF，且被 `git add` 过 | **空** | 空 | stat 缓存记下 CRLF 那份 size → **彻底隐身** |
| 真在编辑 | `M` | 有行数 | 别人的在途工作 |

照字面「有未提交改动就 SKIP」会把前两行一起跳掉 —— 守卫恰好在最该响的地方哑掉。所以判据是「**有没有真实内容差异**」。第二行那个状态是我们专门验证过的：`git status` 一个字都没有，守卫照样红，并报出准确的 778 个 CR。

### 一处注释被 CR 吃掉了半个词

`lib/intake/policy.js:38` 的注释里有个游离的 `0x0D`，把 `那要读 reserved.json` 变成了 `那要读 ␍eserved.json` —— 读到的人只会以为是个错别字。blob 里本来就有它，两侧一致所以不影响打包；顺手清掉并把 `r` 补回来。

### 实测

- 全量 **6558 passed / 0 failed**（115 套件，新增 `eol-test` 23 条）。
- 出图：14 张，合计 783 KB（上限 4200 KB），脱敏核对通过（`.md` 名字全在白名单内、无本机路径、都带「演示数据」标注）。
- 界面快照 33 条（20 屏，新增 `initial-guide`）。
- `doc-consistency-test` 55、`release-test` 35、`structure-test` 40。

### 已知未做

- **行尾漂移的源头没找到**：全新 clone 在 `autocrlf=true` 下检出是 LF，说明写坏它的是**编辑工具而不是 git**。守卫只能事后抓，抓不到谁写的。值得查一下 `.vscode/settings.json` 之类有没有 `files.eol: "\r\n"`。
- 根目录 44 个 `sage-mem-*.tgz` 仍在（`.gitignore` 挡着、不进包），只是让「哪个是当前发布物」不好判断。

---

## 2.33.1

**主题：一次技术债清扫 —— 把「已经坏了但没人发现」的地方修好。**

版本判定：2.33.1（PATCH）｜理由：**零新增对外面**（无新工具 / 新参数 / 新 remote / 新设置项 / 新界面元素），全部是修复 + 纯搬迁 + 补守卫 + 对齐文档｜护栏：运行时源文件 12 个、有效改动约 400 行，**超 PATCH 护栏 3 倍，这是有意的例外**（见文末「为什么合成一版」）。

这一版不是「一天里随手攒的补丁」，而是**先做了六路并行审计、再按清单修的**。审计覆盖 host 侧 99 个模块、client 侧 29 个分片、113 个测试套件、构建与发布面、文档与路线图，以及那条「代码改了但界面还是旧文案」的红带。

### 行为变更

**一、深色主题下三处「看起来没坏、其实整条失效」的样式**

- **待办看板的勾选框在深色主题下是白底白勾**（`✓` 对比只有 1.02:1，等于没勾）。根因是勾选态写死 `color:#fff`，而 `--dsw-alias-brand-primary` 是**反色语义**（深色下是近白 `rgb(249,250,251)`）。改用 `--dsw-alias-label-primary-foreground`（深色下近黑、浅色下白，自动与 brand 反色）。**这与 2.29.0 修的开关「白底白滑块」是同一个根因 —— 那次只清了开关，漏了勾选框。**
- **「待删除块」的红边框 / 红标题 / 红按钮一直是灰的**。四处写了 `--dsw-alias-state-danger-primary`，而宿主 state 族里叫 **`error`** 不是 `danger`（宿主 token 清单：business / done / error / idle / success / warn）。写错的 token 不报错、只是整条声明失效。
- **待办看板顶部吸顶条的背景是透明的**，滚起来正文从字后面穿过去。`--dsw-alias-bg-l1` 宿主从未定义，正确名是 `bg-layer-1`。

顺带清掉三处「两条同名规则互相覆盖」：`.smem-empty`（1.5.0 写左对齐、2.32.0 写居中，**后者从未生效过**，现在合成一条并统一居中）、`.smem-num`（`width:88px` 被后面的 `66px` 整条覆盖，删死的那条）、`.smem-todo-mini`（它的 `background:none;border:0;padding:0` 把待办卡里「保存」主按钮的外观整条抹掉，按钮退化成一行字；现在 reset 收窄，并补上 `.smem-link` —— 那个类**被 4 处引用但从来没定义过**）。

**二、桌面版那条红带：代码早就改了，界面上还是旧文案**

- 如果你在桌面版顶部见过「sage-mem 面板渲染失败：ResizeObserver loop…」，那是 **2.30.0 的闭包一直挂在 `window` 上**。DSH 的 client-hmr 是**模块热替换**（不重载页面），而兜底红带原实现用 `window.__smemFatalHooked` 布尔守卫「只挂一次」——新模块再 `apply()` 时直接 `return`，旧监听器留着。2.33.0 换了文案也没用，因为跑的根本不是它。
- 现在把 handler 存进 `window.__smemFatalHandler`，**先摘旧的再挂新的**，并顺手摘掉旧版留下的红带。
- 处置建议也改了：「刷新页面可重试」在桌面版是**错的** —— Electron 主进程只在启动时收集一次注入表，插件刚更新过时刷新反而可能拉不到旧批次的 bundle，让整批插件加载失败。改成「关掉并重开 DSH 可重试」。

**三、两处「静默失败」改成「失败必须出声」**

- **用户声明的保护名单会在文件坏掉时整份消失，而且不留痕迹**。`reserved.json` 坏一个字节 → `readReservedFile()` 的 `catch` 直接 `return []` → `writeFile` / `deleteFile` / 自动整理的保护判据全部照常放行。现在：ENOENT 仍当正常（没设过），**坏文件 / 非数组 / 含非法项一律进诊断并上屏**，能用的那部分照常生效。同一形状在 `memory/lock.js` 早已改成 fail-closed，这里只修了一半。
- **待办看板「某个检查点坏了」这条信息从 2.15.2 起就没打出来过**。`warnLog(ctx, msg, sessionId)` 是三个参数，两处只传了一个字符串 → `ctx` 收到消息、`msg` 是 `undefined`，日志里永远是 `sage-mem: undefined`。

**四、两处传输契约错配（会静默吃掉数据）**
- **`setSettings({ sync })` 永远存不进去**。`lib/settings.js` 的写侧明确处理 `p.sync`，但 `lib/typert/schemas.js` 的 patch schema 从 2.27.0 起就没声明它 —— zod 对未声明键是**剥掉**不是拒绝，于是 `p.sync` 恒为 `undefined`，最后被判成 `empty patch`（报错说「没改任何东西」，而真因是「同步设置存不进去」）。result 侧同样缺 `sync` / `syncDiagnostics`。两侧都已补齐，逐字段对齐 `resolveSync()` 的真实返回。
- **`intakeReject` 的拒绝理由被砍到 80 字**，而业务侧按 1000 字设计（`intake/policy.js` 就是 `slice(0,1000)`）。那个参数 `typeSymbol` 写的是 `SubReason`，schema 却挂了 `subIdSchema`（max 80）。真正的 `subReasonSchema`（max 1000）存在但**此前零引用**。

**五、「最后导出于几点」这句以前会随机器变**

- 端点的「最后导出」时间用 `toLocaleTimeString()` 格式化，输出同时依赖**时区**与**运行环境的 locale** —— 同一份数据在 zh-CN / en-US / C 下分别是 `14:23:05` / `2:23:05 PM` / `14:23:05`。现在照 `todoStamp` 的先例自己拼 `HH:mm:ss`（时区仍是本地，格式不再随环境变）。
- 这条是被界面快照守卫逼出来的：`ext` 屏在开发机（+08:00）与 CI runner（UTC）上哈希不同，**本地绿、CI 红**。快照测试现在也会给渲染子进程钉死 `TZ=UTC`，两边取同一时刻的同一个字符串。

### 不变

- 记忆文件格式、工具名与参数、MCP 协议面、设置项语义：**一个字节没动**。
- 44 条 typert invocation 与 44 处 `sourceLocation: lib/index.js:1:1`：未动（`structure-test` 第 4 组守着）。
- 用户可见的交互流程不变；没有新增按钮、没有改文案口径（只改了那句错误建议）。

### 结构（不改变行为）

- **组合根 `lib/index.js`：987 → 868 行，本地 import 20 → 17 条**。上一版它已顶到两条硬线（1000 行 / 20 条），下一个功能想加任何东西都会直接撞线。这次删掉 2 条整条零引用的 import（7 个符号），并把四段整段搬进**已有模块**：`deleteFile` → `memory/write-protocol.js`、`listArchived` → `memory/archive.js`、`archiveCandidates` → `memory/access.js`、`setLocked` → `memory/lock.js`、`__testables` 的内容物 → 新建的 `memory/testables.js`（`index.js` 保留导出名，只搬内容）。
  - `listArchived` 落 `archive.js` 而不是 `scan.js`：它唯一的外部符号 `archivedRevisionOf` 在 `archive.js`，而 `archive.js` 已经 import 了 `scan.js` —— 挂 `scan.js` 会造出 `scan ↔ archive` 模块环。
  - 现在 `lib/` 最大文件不是组合根了，是 `autodream/tools.js`（940/1160）。

### 新增测试与守卫

- **界面快照从 3 屏扩到 19 屏**。原来只守 `files-list` / `autodream-settings` / `audit`，其余 14 屏结构改了没有任何守卫会发现。更重要的是**「外部访问」与「待办看板」当时连屏定义都没有** —— 不是没进守名单，是压根没被拍过。现在补了这两屏（打开态夹具，关闭态的空壳看不出排布），并把守名单改成**从 manifest 派生 + 8 屏显式点名 + 反向孤儿检查**（基线里有、manifest 里没有 → 红）。
- **三处「选择器找不到 → 断言恒过」的真空断言补了正向判据**。历史同形已经犯过一次（`rowChecked(rowOfName(...))`）。每处都做了「改坏 → 红、改回 → 绿」的对照，证明新判据真的会红。
- **8 条 `ok(true)` 逐条处置**：4 条改 `skip()`（不计 PASS，与仓库既有惯例一致）、3 条改真断言、1 条保留并在紧邻注释里说明「为什么它只能是恒真」（没接住 error 的后果是进程当场死，这一行执行不到，真正的红是汇总行缺席）。其中 `review-211-q17` 那对最有意思：同一 `if/else` 的两个分支各 `ok(true)`，**无论跑在哪平台，永远有一条是空的**。
- **`.release-notes.md` 加了版本守卫**。它是 GitHub Release 正文的唯一来源，此前**零守卫** —— `v2.33.0` 这个 tag 里的第一节还是 `## 2.32.0`（2.33.0 的发布提交没碰这个文件），下次从 tag 取模板会取到上一版文案。
- 修了 `client-render-test.mjs` 内联迷你 react 的**假 `useMemo`/`useCallback`**（`(fn) => fn`，等于没记）：它让依赖它的 effect 每轮都重跑，`settle` 永远不收敛，待办看板因此**根本拍不出来**。补齐后既有的三屏哈希一个字节没变，证明只让该收敛的收敛了。

### 文档

- **`docs/status.md` 删掉「唯一锚点」这个自我定位，改成「发版流程的一环」**。它此前同时满足三个不该留的条件：自称权威、**全仓库引用数 0**、内容停在 2.28.0（落后 6 版）。现在顶部是一条可执行的规矩：「每次 `git tag` 之前，把 `npm view` / `git tag` / 两端装机现查一遍，改对这张表再发」。
- **`docs/roadmap.md` 补上 2.29.0 – 2.33.0 六个小节**（此前断档六版），修正三处会误导下一次决策的陈旧数字，并给 3.0.0 段**加注**（D61：历史条目只许加注、不许改写）。
- **README 双语**：目录补 6 节（最近六个功能章节全在目录外）、新增「接入片段」一节（2.31.0 已发但 README 一字未提）、修正一个事实错误（待办看板写「2.11.0 起」，而 **`v2.11.0` 不存在**，tag 从 v2.10.2 直跳 v2.11.1）。

### 实测

- 全量 **6538 passed / 0 failed**（113 套件 + 1 个新套件，约 110 秒）。基线是 6473。
- `structure-test` 40 passed：`index.js` 868/1000、构造函数 39/60、`lib/` 单文件最大 940/1160、import 17/20、44 条 invocation 与 `sourceLocation` 全在。
- `client-render-test` 685（原 679）、`client-snapshot-test` 32（原 6，19 屏）、`doc-consistency-test` 55、`release-test` 35（原 33）。
- **跨时区一致性已实测**：`client-snapshot-test` 在本机默认时区（+08:00）与 `TZ=UTC` 下都是 32 passed。这条不是理论保证 —— 上一版正是因为没钉时区，在 CI 的三个 Node 版本上全红了一次。

### 已知未做（写在这里，免得下次重开）

- **`docs/images/*.png` 13 张图落后三轮 UI 改版**（最后一次提交 2026-11-22，而 2.29.0 / 2.32.0 / 本版都改过界面）。重做要跑 `npm run images`，属独立一次动作。
- **`lib/memory/scan.js` 等工作树里有 CRLF/LF 混用**（`.gitattributes` 是 `* text=auto eol=lf`）。已顺手统一 `test/archive-test.mjs` 一处，其余留待 `git add --renormalize .` 一次性处理 —— 那会产生一个纯行尾的巨大 diff，不适合混进本版。
- **`package.json` 的 `devDependencies` 钉 `@deepseek-ai/cordis@4.0.4`，而宿主与本地开发环境实装的是 4.1.0**。CI 走 `npm ci` 会用锁里的 4.0.4 —— 开发环境与 CI 跑的不是同一棵依赖树。升级要连带重生成 `package-lock.json` 并观察三个 Node 版本。
- **`revisionOf` 同名不同物**（`memory/write-protocol.js` 返回 64 位裸 hex、`memory/chunks.js` 返回 `sha256:<12位>`），两处都进接口，值域完全不同。跨模块复制调用点会让 `stale_revision` 永远失配而不是报错。
- **`sha256` 手写在 7 个地方、`nameKey` 被 30+ 处绕过**（直接 `.toLowerCase()` 丢了 `basename` 那一半，而那一半正是挡 `..\..\` 的）。收敛这些要动 `autodream/**` 与 `intake/**`，风险高于本版边界。

### 为什么合成一版而不是拆成五个 PATCH

按 SemVer 的性质判据，这批改动**没有一条能进 MINOR**（零新增能力），全部落在 PATCH 的定义里（修缺陷 / 内部重构 / 文档 / 测试）。但按护栏它超了三倍。两种做法都违反规范的某一条：

- **拆成 2.33.1 – 2.33.5**：版本号在一天内膨胀五格，而每一版单独看都「用户完全感知不到」——拆版的信息价值为零，只是把同一个审计结论切成五份。
- **合成 2.33.1**：违反改动量护栏，但**保住了一件事一件事说清楚**（本节的六个小节就是那五件事），且 CHANGELOG 的读者能一次看完整次清扫。

选了后者，并把例外记在这里。下次如果又攒出这么大的量，**应该是审计完就分批发，而不是修完再拆**。

---

## 2.33.0

**主题：「保存」这个动作从界面上再拿掉一处。**

版本判定：2.33.0（MINOR）｜理由：可见交互变更（按钮消失、改为失焦即存）｜接口与记忆格式不变｜一版一件事：交互一致。

### 行为变更

- **实验性页的「MMR 去重强度」不再需要点保存**：改完离开输入框、或按回车即存，且**只在值真的变了**才发请求。原来那个位置是整屏唯一的主按钮 —— 用户改完数字去看别的，那一下等于白改。
- 与 2.29.0 对「标签 / 端口 / 轮询」做的是同一件事，现在两处口径一致了。

### 不变

- 校验仍在：`saveStrength` 里「必须是整数、0~100」的本地拦截保留，非法值不会被静默吞掉。
- 开关本身的语义不变（开 → 回到草稿值，关 → 写 0）。

### 实测

- 全量 `6473 passed / 0 failed`。

---

## 2.32.0

**主题：把「彩色」收干净，顺便修掉一条我自己造成的假警报。**

版本判定：2.32.0（MINOR）｜理由：新增 `.smem-select` 组件、兜底红带的行为与文案变更｜接口与记忆格式不变｜一版一件事：视觉与反馈的收敛。

### 修：红带不再替别人背锅

2.29.0 加的兜底红带用的是 `window.onerror` —— 那是**全局**的，抓到的是整个页面（宿主 + 所有插件）的错误。于是：

- **良性警告被当成崩溃**：`ResizeObserver loop completed with undelivered notifications` 是 Chrome 明确说可忽略的警告。本插件**没有任何一处**用 `ResizeObserver`（全部分片 grep 命中 0），它来自宿主。
- **归因也错了**：文案写的是「sage-mem 面板渲染失败」，把别人的锅扣在自己头上。

现在：良性名单过滤（只过滤 `ResizeObserver loop`，不扩大 —— 漏报真错比多报假警报更糟），文案改成中性的「页面脚本报错：…（sage-mem 的全局兜底）」。

### 视觉收敛

- **库健康的红色只在数字上**：分类标题原本整行标红，一屏能出现五六块红；现在标题回正文色，只有括号里的 `（3）` 是红的。测试仍按 `smem-audit-h--hard` 取硬问题分节，所以那个类保留为**语义标记**，样式单独走 `.smem-audit-n--hard`。
- **空态与提示框不再用虚线**：改实线 + `bg-layer-2` 浅底（归档卡的虚线是语义，保留）。
- **清掉 59 处 `var(--token, #hex)` 假兜底**：核实过这些 token 宿主都有，兜底纯属噪音，还会让「token 名写错」这件事永远不暴露。
- **新增 `.smem-select`**：模型选择与待办看板的下拉框原本用 `smem-input`（底色更深、字号偏大），现在统一成面板自己的控件。不改 `appearance`（保留系统箭头），`color-scheme` 继承宿主。

### 再切一刀

`68-external-settings.js` 456 → 444 行：端点状态那两行（纯派生）搬到 `69-ext-endpoint.js`。它们的三条产品规则（没导出过就说「还没跑过」、「读不到」不能画成「未启动」、端点报错要带宿主给的原因）现在写在那份文件的头部注释里。

### 不变

接口、工具、记忆格式、MCP 端点协议面全部不变。

---

## 2.31.0

**主题：降耦合 —— 把一个大文件按职责切开，把「怎么被用」写进端点自己说的话里，再补两道守卫。**

版本判定：2.31.0（MINOR）｜理由：新增「复制接入片段」、`instructions` 内容扩充｜记忆格式与工具行为不变｜一版一件事：模块化。

### 拆分

`client/68-external-settings.js` 从 588 行减到 456 行，按职责分成三片（拼接顺序在 `scripts/build-client.mjs`，仍是唯一来源）：

| 分片 | 行数 | 职责 |
|---|---|---|
| `68-external-settings.js` | 456 | 白名单、设置读写、端点状态 |
| `69-ext-intake.js` | 138 | 外部来件（写侧）—— 先批后写的那一套 |
| `69-ext-guide.js` | 14 | 「接入片段」的正文 |

**为什么只切这两刀、不把设置读写也抽成 hook**：读、写、展示共用同一组 state，抽成 hook 只是把 190 行挪个位置，耦合没变、风险翻倍。等这一屏真的再长出第二件事再动手。

### 新增

- **「复制接入片段」**（外部访问页）。一段可以直接贴进 `CLAUDE.md` / `AGENTS.md` / `.cursorrules` 的文字：端点地址、四个工具、以及**什么时候该用**。
  - 为什么需要它：MCP 是**客户端驱动**的，端点没有任何办法把记忆推进对方的上下文。能做的「被动」只有两档 —— 连接时的 `instructions`，和用户把纪律贴进对方的规则文件。这一条补的是第二档。
  - 复制走 `copyPromptText`（带 `execCommand` 降级），与库健康那条同一条路。
- **`instructions` 加了「什么时候该用」**：开工前先 `memory_list`、听到专有名词先 `memory_search`、结论落定后再 `memory_submit`，并明确「库里没有就说没有，不要根据文件名编内容」。这些是每次连接都会被读到的，所以是当前唯一真正「被动」的通道。

### 两道新守卫（都是这次拆文件时才补上的盲区）

- **client 分片之间不许有逐字相同的函数**（`duplication-test` 第 3.5 组）。分片拼成同一个作用域，复制粘贴一份函数能跑、什么都不会红 —— 2.29.x 的 `parseTagsOf` 就是这么活下来的。判据是**逐字相同**而非相似：相似的那类（星图的 `parseInline` 与待办看板的 `todoInline`）是 IIFE 墙逼出来的，报出来也改不动，只会变成噪音。
- **`StarmapRuntime` 的对外出口只许 `StarMap`**（`client-scope-test` 第 5.1 组）。多导出一样东西不会立刻出错，但它意味着有人开始把 IIFE 内部当公共 API —— 那是耦合的起点。

### 不变

- 接口、工具、记忆格式、MCP 端点的协议面全部不变（`instructions` 只是文本变长）。
- 外部访问页的功能与上一版一致，只是多了那个按钮。

### 实测

- 全量 **6473 passed / 0 failed**（新增 9 条断言：来件卡拆分后的渲染、接入片段按钮、两道守卫及其反向对照）。

---

## 2.30.0

**主题：白名单判据统一 —— 前端不再自己算一份。**

版本判定：2.30.0（MINOR）｜理由：`listFiles` 的返回多一个字段（additive）、外部访问页的勾选改由后端结论驱动｜记忆格式、工具、MCP 协议面不变｜一版一件事：判据只有一处。

### 为什么要做

2.29.x 里前端有一份自己的白名单判据（`isIncluded`），是后端 `policy.js` 的复制品。它已经漂移过两次：

- **漏掉 `tags` 维度** → 按标签开放的文件，后端导出了、前端却显示未勾（点一下还是空操作）
- **大小写口径不同**（前端精确全等、后端转小写）→ 手改过名单时出现「勾着但没导出去」

复制品永远会有下一次漂移，所以这次把判据收成一处。

### 行为变更

- **外部访问页的勾选框改为直接读后端结论**。`listFiles` 每条多返回 `exposedBy`，取值 `'exclude' | 'include' | 'prefix' | 'tag' | 'none'`。
- 该字段**不看总开关**：关着的时候仍按「设置上算不算」给出原因，所以「关着也能先把名单勾好、打开即生效」的语义保持不变。
- **向后兼容**：`exposedBy` 是**可选**字段（additive 契约）。旧宿主不返回时，前端按 `'none'` 处理 —— 宁可少勾，也不假装。

### 内部

- `lib/mirror/policy.js` 新增 `exposedByOf(name, tags, external)`；`isExposed` 改成 `exposedByOf` + 总开关，**两个出口共用一张优先级表**。
- `listFiles` 的实现从 `lib/index.js` 搬到 `lib/memory/scan.js`（组合根卡两条线：行数 ≤ 1000、本地 import ≤ 20 条；新开文件会让 import 变 21）。
- typert schema 与 client codec 同步加字段（strict 会静默剥掉未声明字段，两侧必须同改）。

### 修了什么

- **`isExposed` 曾把「被排除」判成「暴露」**：`exposedByOf` 返回 `'exclude'` 时，`why !== 'none'` 为真。这是本版改动过程中由 `mirror-policy-test` 第 7 组抓到的（`project_secret.md` 被算进了暴露名单），已改为 `why !== 'none' && why !== 'exclude'`。

### 新增测试

- `mirror-policy-test` +7 条：`exposedByOf` 的五种原因、前缀优先于标签、**关着开关也给原因**、名字大小写不敏感、排除压过前缀且大小写不敏感。
- `client-render-test` 的 mock `listFiles` 改成按同一优先级算 `exposedBy`（测的正是「前端零判据」）。

### 实测

- 全量 **6464 passed / 0 failed**。
- `structure-test` 40 passed（组合根两条线都在范围内）。

---

## 2.29.1

**主题：更正 2.29.0 里一条错误的归因，并把「复制」统一到带降级的那条路。**

版本判定：2.29.1（PATCH）｜理由：一处行为修复（局域网 http 下复制能用了）+ 一次归因更正 + 一条假断言的修正；不改接口、不加字段｜一版一件事：清 2.29.0 留下的三笔账。

### 行为变更

- **「复制建议」改用带降级的那条路**。之前外部来件卡只认 `navigator.clipboard`，而它在**局域网 http 部署（非安全上下文）下必然不可用** —— 同一个产品里，库健康的「复制修复提示词」有 `execCommand` 降级、这里没有，用户只会觉得「这里坏了」。现在两处都走 `copyPromptText`，失败才提示「没有剪贴板权限」。

### 更正（重要）

2.29.0 的更新日志里写过：「68 分片调了 50 分片**内层作用域**的 `parseTagInput` → `ReferenceError` → 整块面板白屏」。

**这个归因是错的。** `client/*.js` 由 `scripts/build-client.mjs` 逐字节拼成**同一个 factory 作用域**，`50` 与 `68` 的顶层声明同级，直接调用不会报错（对照证据：`70-memory-panel.js` 里的 `submit()` 一直在裸调同一个函数）。

2026-12-04 那次白屏的真实原因是**另一次全局替换**：同一段 `useEffect` 在两个组件里各出现一次，替换时两处都中了，导致来件卡引用了不存在的 `enabled`。与作用域无关。

本版把当时为了「绕开作用域」而复制的那份 `parseTagsOf` **删掉**，改回调 `50-shared-ui.js` 的 `parseTagInput`（行为逐字相同：分隔符、YAML 字符剥离、截断规则都一致）。

### 不变

- 接口、工具、记忆格式、MCP 端点全部不变。
- 标签切分的**行为**不变（只是实现从复制品换回原件）。

### 新增测试

- 修正一条**恒过的断言**：`rowChecked(rowOfName('user_secret.md'))` —— 测试数据 `ACTIVE` 里根本没有 `user_secret.md`，`rowOfName` 返回 `undefined`，于是这条永远为真（哪怕勾错了也不会红）。改成同一份数据里真实存在的 `user_alpha.md`。
- `isIncluded` 的 `include`/`exclude` 比较改成**大小写不敏感**，与后端 `policy.js` 同口径（手改过名单时会出现「勾着但没导出去」）。

### 实测

- 全量 `6457 passed / 0 failed`。
- 删复制品之后 `client-render-test` 全绿 —— 直接证明 `parseTagInput` 在同层可见（若不可见会立刻 `ReferenceError`）。

---

## 2.29.0

**主题：界面重做第一轮 —— 把「点了没反应」这件事从根上修掉，顺手统一了按钮 / 开关 / chip / 动效。**

版本判定：2.29.0（MINOR）｜理由：新增「按名字搜索并加入」、多处可见行为变更（三个保存按钮消失、勾选语义从「导出结果」改成「意图」）｜不改记忆格式、不改后端接口、不改 MCP 端点的协议面｜一版一件事：界面与交互。

### 行为变更

- **外部访问页的开关与勾选框，点了立刻有变化。** 三处独立根因：
  - 开关：保存接口返回的 `settings` 是**保存前的快照** → 前端拿旧值重画。改成保存后统一 `getSettings()` 回读。
  - 勾选框：`checked` 绑的是「上一轮导出的结果」（最多 45 秒后才更新）→ 改成按**意图**现算（`exclude > include > 前缀 > 标签`，与后端 `isExposed` 同序），点击先本地改再发请求。
  - 关掉总开关后界面仍写「实际暴露 N 条」→ 改成「外部访问关着 —— 上面的勾选先存着，打开后才按它导出」。
- **新增「按名字搜索并加入」**：边打边筛，文件名与描述都参与匹配，最多 8 条；命中的行与下方「逐条勾选」共用同一个开关逻辑。
- **三个「保存」按钮消失**：标签 / 端口 / 轮询改成**失焦即存、回车即存**，值没变就不发请求。一屏不再有三个同等权重的主按钮。
- **开关改成蓝色轨道 + 反色滑块**：宿主 `--dsw-alias-brand-primary` 在深色主题下是**近白**（它是「文字色」不是「填充色」），旧代码把滑块写死 `#fff`，深色下白底白圆、滑块消失。现在轨道用 `--dsw-static-blue-450`、滑块用 `--dsw-alias-bg-base`，两种主题自动成立。
- **chip 选中态改成淡蓝填充 + 蓝边**（原来只改边框与文字色，深色下几乎看不出）。
- **卡片操作按钮分层**：编辑保留边框，锁定 / 归档 / 删除改无框文字按钮；卡片边框从 1.19:1 提到 1.45:1 并补 hover。
- **动效统一**：hover 120ms、状态切换与弹层 160ms、缓动 `cubic-bezier(.2,0,0,1)`，只动颜色与 `transform`；按钮补 `:active` 下沉与 `:focus-visible` 环；不做自动播放入场。
- **修了 28 处写错的 token 名**：`--dsw-alias-bg-l2`（真名 `bg-layer-2`，待办看板整块背景一直失效）、`--dsw-alias-static-red-600`、以及 19 处 `var(--dsw-alias-brand-primary,#4d76e6)` 的假兜底（兜底值会让人误以为品牌色是蓝色，开关与主按钮的配色误会就是它引起的）。
- **兜底红带**：渲染异常时在页顶摊一条红带并写出错误原文，不再是一片黑屏。

### 不变

- 记忆文件格式、索引、归档布局、注入链全部不变。
- 工具（`memory_search` / `read_memory` / `trim_memory` / `memory_submit` / `memory_sync_check` / `memory_sync_pull`）行为不变。
- MCP 端点的协议面不变：仍是 `initialize` / `tools/list` / `tools/call` 四个工具，`instructions` 文本一字未改。
- 面板仍是六个页签，没有增删页签。

### 新增测试

- `client-render-test.mjs` +3 条（678 passed）：勾选语义改成「意图」后的默认态断言、搜索框存在、空查询不铺列表。
- 快照按新界面重生成（3 屏）：`files-list` / `autodream-settings` / `audit`。

### 实测

- 全量 **6454 passed / 0 failed**（在 2.28.0 基础上，界面类断言换成新的）。
- 实验室（独立 DSH_HOME + 深色主题）逐页看过：文件列表 / 自动整理 / 外部访问；开关、chip、搜索框、勾选都点过。
- **两次白屏事故**（都发生在开发过程中，`client-render-test` 第一时间抓到）：① 68 分片调了 50 分片内层作用域的 `parseTagInput` → `ReferenceError`；② 一次全局替换把同一段 `useEffect` 插进了两个组件。教训写在 `project_sage-mem-ui` 记忆里：改 client 必跑 `client-render-test`。

---

## 2.28.0

**主题：跨设备第 2 步 —— 搬得动。远端「一侧动过」的文件可以拉进来了；两侧都动过的，两份都留下，谁也不覆盖。**

版本判定：2.28.0（MINOR）｜理由：新增一个对外工具 `memory_sync_pull` 与一条会写主库的路径，**默认休眠**（没配远端就明确拒绝，`apply` 默认 false）｜不改记忆格式、不改注入链、不改既有工具行为｜一版一件事：`3.0.0` 跨设备大版本的第 2 步（4.0.0 的「搬得动」）。

### 行为变更

- **新工具 `memory_sync_pull`**（默认**预演**）：把远端记忆目录里「一侧动过、另一侧没动」的文件搬进本机主库。
  - 远端新增 → 新建，并补一行索引；
  - 仅远端改 → **先备份本地原件**再覆盖，写入带 `expectedRevision`；
  - 两侧都动过 → **主库一个字节都不改**，两份正文进一条冲突记录（`kind: external_change`），远端原件另存 `<状态根>/sync/incoming/<时间戳>/`；
  - 其余（本地新增 / 远端删除 / 本地删除 / 数据不一致）只报告 —— **永不删除任何文件**；
  - 不传 `apply: true` 时**不拉正文、不写盘、不动基线**。
- **`memory_sync_check` 的 ssh 默认超时 20 → 30 秒**（`DEFAULT_TIMEOUT_MS`，两个工具共用）：经 Tailscale 到自建主机实测单次握手 5–20 秒，20 秒的上限在连续调用时会真的撞上，而它撞上时报的是「连不上远端」，读起来像主机挂了。
- **`~` 开头的远端目录现在真的能用**：2.27.0 生成的命令是 `cd '~/mem'`，而 `~` **不会**在单引号里被 shell 展开 —— 真机上直接「没有那个文件或目录」。现在开头的 `~` 换成留在引号外的 `$HOME`；`~user/...` 形式明确拒绝（展开规则依赖远端账户表，猜错就是默默读错目录）。
- **拉取会刷新被搬文件的 mtime**：落盘后 mtime = 现在。这会短暂影响「陈旧记忆」类判据（这些文件刚从另一台机器过来，算新鲜是合理的）。
- **单次最多搬 50 个文件**：本地库基本为空时远端全量都会被判「远端新增」，一次搬上百个等同于整库首次搬迁 —— 那种事该用 `scp -r` 明确做一次。撞上限报 `too_many`，一个都不搬。

### 不变

- 记忆文件格式、frontmatter、索引格式、归档布局、注入链、检索与嵌入预算全部不变。
- `memory_search` / `read_memory` / `trim_memory` / `memory_submit` / `memory_sync_check` 的行为不变（只有超时数值变了）。
- 面板与客户端产物**一个字节都没改**（本版不做 UI）。
- 默认全休眠：没配 `sync.host` / `sync.remotePath` 时两个 sync 工具都只回明确的 `no_host` / `no_remote_path`。

### 新增测试

- `test/sync-pull-test.mjs`（新，93 条断言，已登记进 `run.mjs` 的 SUITES）：动作表 12 类全覆盖、预演零写入（假 ssh 调用计数 + 全量 sha256 快照）、搬入 / 覆盖 / 留两份、TOCTOU 降级、`stale_remote` 拒收、名字闸门、远端不可达、幂等、同冲突不同时间复用同一条记录、`too_many`、`~` 展开与引号转义。
- `sync-check-test.mjs`：`buildRemoteCommand` 那组增加 4 条（`~` 展开成引号外的 `$HOME`、绝对路径仍整体引号、`~user` 拒绝）。
- `memory-tools-test.mjs`：注册工具数 4 → 5、集合断言加入 `memory_sync_pull`。
- `codes.js` 新增三个码：`stale_remote`（正文与清单不符）、`too_many`（单次上限）、`already_exists`（写协议既有值，拉取据此降级成冲突）。

### 实测

- **本机全量**：`6454 passed / 0 failed`（Node 24.22.1；结构守卫、错误码登记、套件登记、文档一致性全绿）。
- **真机（2026-12-03，一台自建主机的临时目录，21 项断言全过）**：
  - 预演：报告列出「1 个可搬入 / 1 个留两份 / 1 个本地新增不处理」，跑完记忆目录全量 sha256 与跑前**逐字节相同**，基线未生成；
  - 执行：`probe-new.md` 搬入后与远端**逐字节一致**；`probe-conflict.md` 本地未被覆盖、冲突记录 `incoming` 是远端那份、`onDisk` 是本地那份；基线只推进了搬入的那个；
  - 再跑一次：只剩那条冲突，没有被重复搬动，队列里仍然只有一条。
  - 远端探测目录与本地临时目录事后已清理。
- **两条只有在真机上才会发现的事**（都已改，见上面的「行为变更」）：`~` 在单引号里不展开；每个文件一条 ssh 时第 3 次往返就会超时 —— 后者促成了「一次 ssh 拉完全部正文」的批量协议（长度前缀 + 原样字节，按字节切而不是按分隔符切）。

---

## 2.27.1

**主题：2.27.0 的 CI 修复 —— 测试里用了 Node 20.11+ 才有的 `import.meta.dirname`，而本包承诺 `>=18`。**

版本判定：2.27.1（PATCH）｜理由：**只改测试文件，`lib/` 一行未动**，运行时行为零变化｜一版一件事：修 2.27.0 的 CI 红。

### 行为变更

- 无。`lib/` 一个字节没动；2.27.0 发出去的功能与这份代码逐字相同。

### 不变

- 全部。

### 新增测试

- 没有新增断言。只把 `sync-policy-test.mjs` 里「读源码验纯度」那一段的位置基准，从 `import.meta.dirname` 换成 `dirname(fileURLToPath(import.meta.url))`。

### 实测

- **怎么发现的**：2.27.0 推上去后 `publish` workflow 绿（npm 上确实有 `2.27.0`），但 `测试` workflow 红在 `sync-policy-test.mjs`。本地 Node 24 全绿，CI 的 `18.x` 档直接 TypeError —— `import.meta.dirname` 是 Node 20.11 才加的，而 `package.json` 的 `engines.node` 写的是 `>=18`。
- **这是一次典型的「本地绿 CI 红」**：我在 Node 24 上开发，测试矩阵里还有 18 与 20。修后在本地复跑 99 passed；三档 CI 见发布记录。

---

## 2.27.0

**主题：跨设备第一步 —— 只出差异报告，一个字节都不写。**

版本判定：2.27.0（MINOR）｜理由：新增一个对外工具 `memory_sync_check` 与一个设置段 `sync`，**纯新增、默认休眠**（没配远端就明确拒绝，不做事）｜不改记忆格式、不改注入链、不改既有工具行为｜一版一件事：`3.0.0` 跨设备大版本的第 1 步。

### 行为变更

- 新工具 **`memory_sync_check`**：跑一次**只读**跨设备检查。它把远端（ssh 主机）记忆目录的 sha256 清单，与本地清单、以及**上次同步基线**做三方比对，报出差异类别。
- 新设置段 **`sync: { host, remotePath }`**（`settings.json`）。工具不传参时用它当默认远端；没配就回 `error：no_host`，不猜。
- 基线落在 `<状态根>/sync/base.json`，**只在本机、不同步**；只在显式传 `updateBase: true` 时才写。

报告分得出这几类：**仅远端改 / 仅本地改 / 双侧都改 / 远端新增 / 本地新增 / 远端已删 / 本地已删**，以及三类**需要人裁决**的形态（两侧都改、两侧各自新增且不同、一侧删一侧改）。标了 ⚠️ 的那些，工具**不会**替你决定谁赢。

### 不变

- **记忆目录一个字节都不写**。这条由顺序保证（先拉远端，失败即止），不靠事后清理；测试里跑前跑后做全量 sha256 比对。
- 注入链、检索、mirror、intake、归并器：一行没动。
- 不搬文件、不合并、不覆盖 —— 搬运是下一步的事。
- 没有后台进程、没有定时器：命令式，跑完即退，回滚就是不再调用它。

### 新增测试

- `test/sync-policy-test.mjs`（99 条）：三方比对的**全组合**（含「两边都删了」应视为一致这个实现时才发现的口子）、清单解析（`./` 前缀 / 双空格 / 子目录 / 备份文件 / CRLF / 大写哈希）、名字安全阀（`../` / 子目录 / `~` 备份 / 超长 / NUL）、报告渲染、以及**policy.js 的纯度断言**（不许 import 任何 `node:` 模块）。
- `test/sync-check-test.mjs`（59 条）：本地清单与 `isMemoryEntry` 同口径、基线往返与坏数据兜底、远端命令转义、端到端四类分类、**记忆目录零改动**、远端不可达时不写基线、空输出+非空 stderr 当错误、`updateBase` 写的是远端清单而不是本地。
- 两个套件都已登记进 `test/run.mjs`。

### 实测

- 全量 `npm test` 全绿（见发布记录）。

---

## 2.26.1

**主题：2.26.0 的收尾 —— 面板补上轮询间隔，补上从没被断言过的那个开关。**

版本判定：2.26.1（PATCH）｜理由：补一个已有设置项的输入框 + 补验证缺口，**没有新的对外面**（`external.pollSeconds` 与 `acceptSubmissions` 都是 2.26.0 就已支持的设置项）｜运行时源文件：`client/68-external-settings.js`、`client/55-i18n-memory.js`（+ `lib/client.js` 生成物）｜一版一件事：2.26.0 的收尾。

### 行为变更

- 面板「外部访问」页多了 **轮询间隔** 输入框（15–600 秒，默认 45）：它是目录事件之外的第二道保险。越界在本地就拦下，不白跑一趟宿主。
- 其余**无行为变化**：导出、端点、来件、归并器一行没动。

### 不变

- `external.pollSeconds` 从 2.26.0 起就能在 `settings.json` 和环境变量里配 —— 这一版只是把面板补上，不是新能力。
- 端点仍默认关；`memory_submit` 仍受 `acceptSubmissions` 控制。

### 新增测试

- `test/mirror-mcp-test.mjs` 第 11 组（10 条）：`memory_submit` 的**开关三态** —— 没有 intake 依赖时拒、`acceptSubmissions=0` 时拒且队列不增、打开时落进 `pending/` 且主库一个文件都不多、开关打开但 `type=user` 仍在入口被拒。这三条此前**从未被断言过**（2.26.0 的验收靠实验室手测）。
- `client-render-test` 第 29 组补 7 条：两个数字框都在、轮询 5 秒被本地拦下、合法间隔写进 `external.pollSeconds`。

### 实测

- 全量 `npm test` 全绿（见发布记录）。

---

## 2.26.0

**主题：写侧 —— 别的 agent 能提交了，但进不进主库由你一条条批。**

版本判定：2.26.0（MINOR）｜理由：新增一整块能力（外来提交 + 归并器 + 面板一张卡 + 1 个 MCP 工具 + 3 条 remote），默认关｜运行时源文件：`lib/intake/policy.js`、`lib/intake/store.js`、`lib/intake/merge.js`、`lib/mirror/mcp.js`、`lib/mirror/policy.js`、`lib/assembly/mirror-mount.js`、`lib/settings.js`、`lib/typert.host.js`、`lib/typert/schemas.js`、`lib/index.js`｜一版一件事：外部访问的写侧。

### 行为变更

- **MCP 端点多了一个工具 `memory_submit`**（全端点唯一的写入口）：别的 agent 可以把一条新记忆或一条修改建议提交进来。它**不会**直接写你的记忆库 —— 提交落进 `<状态根>/intake/agents/<来源>/pending/`，等你在面板里一条条批。
- **新增开关 `external.acceptSubmissions`（默认 0）**：与「能不能读副本」是两件事。关着时 `memory_submit` 直接拒；端点照旧只读。
- **面板「外部访问」页多一张「外部来件」卡**：待处理条数、每条提案（可批准 / 同名冲突 / 需人工 / 不建议收）、批准与拒绝、`patch` 的「复制建议」、最近 5 份报告。
- **`kind: new`** 批准后**排他创建**（同名已存在就报冲突、不覆盖），并补上索引；`kind: patch` **永远不自动写主库**，只给一段「建议」让你复制过去。
- **入口就拒**：`type` 只许 `project` / `reference`（外来 agent 写不了 `user_*` / `feedback_*`）；名字必须是单段 `.md` 且与类型前缀对上；正文不许自带 frontmatter；正文 ≤ 32 KB、整条 ≤ 64 KB。格式不对连 `pending/` 都进不去。
- **拒绝不删**：原件留在 `intake/agents/<来源>/rejected/`；批准的原件删掉，但全文已写进报告。
- **审计**：`intake/audit.jsonl` 一行一条（时间 · 来源 · 动作 · 目标 · 结果）。

### 不变

- 主库的注入链、工具面、写入门**一行没动**。归并器落库走的是既有的 `writeFileExclusive` 与 `ensureIndexEntry`，没有第二套写入协议。
- 不打开 `acceptSubmissions` 时行为与 2.25.0 逐字相同：端点仍只读，`tools/list` 里多一个工具但调用会被拒。
- 老设置不需要迁移：缺 `acceptSubmissions` 就按「不收」处理。

### 新增测试

- `test/intake-policy-test.mjs`（48 条）：来源归一、`user_*`/`feedback_*` 拒、前缀必须对上、自带 frontmatter 拒、体积拒、`patch` 两段缺一不可、提案四态、渲染与报告。
- `test/intake-store-test.mjs`（29 条）：落盘带 frontmatter、审计追加、拒绝留档、幂等、坏账当空账、id 不撞。
- `test/intake-merge-test.mjs`（35 条）：批准后 frontmatter/正文/索引/账/报告逐项验；同名冲突时**原文件逐字节不变**；`patch` 被拒且主库不动；主库目录不存在时不落库。
- `client-render-test` 新增第 30 组：空态、三种提案徽标、批准调 `intakeApprove(id)`、复制建议只复制那一段、`scanError` 时批准按钮禁用。
- 结构守卫：invocation 41 → 44；`lib/intake/policy.js` 复用 `shared/md-name.js` 的保留名常量（不复制字面量）。
- 界面快照重生成（**有意改界面**：外部访问页多了来件卡）。

### 实测

- 全量 `npm test` 全绿（见发布记录）。
- 端到端（实验室隔离实例）：`memory_submit` 提交 → `pending/` 出现文件 → `externalSubmissions` 给出 `create` 提案 → `intakeApprove` 落库并补索引 → 同名再次提交给出 `conflict` 且原文件不变。

---

## 2.25.0

**主题：读侧上线 —— 别的 agent 能读一份副本，碰不到主库。**

版本判定：2.25.0（MINOR）｜理由：新增一整块能力（白名单导出 + 只读 MCP + 面板一页），全部默认关｜运行时源文件：`lib/mirror/policy.js`、`lib/mirror/export.js`、`lib/mirror/mcp.js`、`lib/assembly/mirror-mount.js`、`lib/settings.js`、`lib/typert.host.js`、`lib/typert/schemas.js`、`lib/index.js`、`lib/shared/int-spec.js`｜一版一件事：外部访问的读侧。

### 行为变更

- **新增「外部访问」一页**（设置页第 6 个页签）：总开关（默认**关**）、按前缀整类开关、按 tags、逐条勾选、当前暴露条数、只读端点状态、最近一轮导出的写入/未变/删除计数。
- **开关打开后**，白名单内的记忆会被**增量导出**到 `<状态根>/mirror/`：内容没变就不写；退出白名单或主库删除的文件会从副本里同步删掉；副本 `MEMORY.md` 是**重新生成**的（不复制主库索引 —— 原索引列着 `user_*` 的条目名）。
- **默认只暴露 `project_*` 与 `reference_*`**：`user_*`（关于你）与 `feedback_*`（工作方式）默认不给。优先级：逐条排除 > 逐条包含 > 前缀 > 标签 > 不暴露。
- **只读 MCP 端点**：`http://127.0.0.1:7461/mcp`（端口可改），**只绑回环**、**默认关**。三个工具：`memory_search` / `memory_read` / `memory_list`；不返回绝对路径，没有任何写工具。
- **触发**：轮询 45 秒（可改 15–600）+ `fs.watch` 非递归 + 10 秒防抖。延迟容忍到分钟级 —— 消费者是别的 agent，不需要秒级。
- **改完立刻生效**：开关、白名单、端口都是现读现用，**不进**「需重启」。
- **主库读不出来时一个字节都不动**：盘掉线 / 无权限 / 目录不存在一律只报错，不清副本 —— 把「扫描失败」当成「主库空了」会清空别的 agent 正在读的那份东西。
- 设置文件新增 `external` 段；环境变量新增 `SAGE_MEM_EXTERNAL` / `SAGE_MEM_EXTERNAL_PORT` / `SAGE_MEM_EXTERNAL_POLL`。

### 不变

- 主库 `memory/` 的读写路径、注入链、工具面**一行没动**：这个功能只读主库、只写 `<状态根>/mirror/`。
- 端点关着时零开销：`refresh()` 第一句就返回，不起 watcher、不起定时器、不开端口。
- 老 `settings.json` 不需要迁移：缺 `external` 段就按默认（关）处理；旧版本插件读到这一段会忽略它。

### 新增测试

- `test/mirror-policy-test.mjs`（72 条）：白名单四条优先级与默认最小暴露、大小写与路径安全、补丁校验的严格性、环境变量与诊断、副本索引文本、与 typert schema 的字段对拍。
- `test/mirror-export-test.mjs`（44 条）：真实临时目录上的首轮导出 / 增量 / 退出白名单 / 主库删除 / **主库不可读时零改动** / 副本被改坏后自愈 / 开关关着时零改动 / MCP 视图面 / 增量账。
- `test/mirror-mcp-test.mjs`（50 条）：真起 HTTP 打 JSON-RPC —— 握手与协议版本回落、通知不回包、三个只读工具、越界名字、未知方法与未知工具、坏 JSON、方法不允许、体过大 413、端口占用、停服务后发现文件消失。
- `client-render-test` 新增第 29 组：开关 / 前缀整类 / 逐条勾选各自写的是哪一段补丁、端点与暴露条数的显示、端口越界在本地拦下、整屏没有任何写调用。
- 结构守卫：`lib/mirror/policy.js` 纳入「纯逻辑层不许 import `node:`」；`lib/mirror/**` 不许反向 import `assembly/` 与组合根；invocation 从 40 条变 41 条。
- 界面快照重生成（`client-snapshot-test --update`）：**有意改界面** —— 设置页从 5 个页签变 6 个（新增「外部访问」），三屏的渲染树哈希因此变化。

### 实测

- 全量 `npm test` 全绿（见发布记录）。
- 端到端：临时记忆库 + 真实 HTTP 客户端走完 `initialize → tools/list → memory_search → memory_read`，返回的名字与主库文件名一致、内容逐字节相同；同一份主库里 `user_*` 从未出现在副本目录。

---

## 2.24.1

**主题：致谢写具体了。**

版本判定：2.24.1（PATCH）｜理由：纯文档，无代码改动｜运行时源文件：无｜一版一件事：致谢。

### 行为变更

- **无代码改动。**

### 文档

- 双语 README 的致谢按**每个 PR 的实际内容**重写：
  - `@bjvgukv25842-cmyk`（LITMUS）—— 补上 `get_observations` 这条读取通道，以及「照着宿主产物格式手写、不给仓库引入构建工具」这个一直影响后续取舍的决定。
  - `@miztizm`（mjztjzm）—— 补上「字典分片 + `ctx.locale` 接线成为后续 i18n 样板」这层意义。
  - `@DDDMUC`（暮迟）—— 三处各自展开**为什么重要**：双大括号让整轮对话失败（表现像随机）、每个 step 重算的空转、打开记忆文件夹。
  - **DeepSeek Harness** —— 从一句「插件宿主与 Cordis」展开成四处**实际塑造了这个项目形态**的设计：一切皆插件与 Cordis 的 service / event / fiber 模型、`ctx.systemPrompt.section` 与 `agent/pre-step`、typert 远程协议（2.21.0 / 2.22.0 的守卫靠它把「确认过的那一版」带到宿主侧）、官方文档。

### 实测

- 全量 `npm test` 全绿（无代码改动）。

---

## 2.24.0

**主题：对账挑了几条，终于写在整理声明里。**

版本判定：2.24.0（MINOR）｜理由：新增用户可见的报告内容｜运行时源文件：`lib/autodream/reconcile.js`、`llm-loop.js`、`report.js`｜一版一件事：对账可观测。

### 行为变更

- 整理声明新增一节 **「对账候选（阶段 2.5）」**：列出这一趟挑中的候选文件、距上次注入天数、内容闲置天数，以及判据的两个阈值。
- 位置在「改了什么、为什么」**之前** —— 先看本来要核对哪几条，再看实际改了什么，两个数一比才有意义。
- 没有候选时整节不出现（与 prompt 的阶段 2.5 同一条件）。
- 机读 `manifest.json` 新增 `reconcile: { rows, freshDays, staleDays }`。
- 为什么要有这一节：2.18.0 的对账一直在跑（2026-11-28 那趟改对了三处过时版本号），但报告里只看得见「改了什么」，看不出「本来要核对什么」—— 当时定的验收标准（挑 5 条、改 1–2 条算有用、5 条全改算瞎改）**无从验证**。

### 不变

- prompt 的阶段 2.5 与 2.18.0 **逐字相同**。
- `buildReconcileList` 仍返回字符串（`prompt.js` 直接拼它，六处测试按 `=== ''` 断言）；新增的 `buildReconcileDetail` 才是结构化出口 —— 不改旧签名是为了让破坏面小于收益。
- 静默降级不变：扫目录 / 读台账 / 同步抛错三种失败照旧返回空结构，不拖垮整趟做梦。

### 新增测试

- `autodream-reconcile-test.mjs` 新增 4 条端到端断言：声明里有「对账候选」一节、点到候选、写明两个天数、`manifest.reconcile.rows` 有 1 条。

### 实测

- 全量 `npm test`：**104 套件，5861 passed / 0 failed**（2.22.0 是 103 套件 5840 条；三笔合计 +24：冲突副本 20 条 + 对账端到端 4 条）。

---

## 2.23.1

**主题：同步冲突副本不再被当成一条记忆。**

版本判定：2.23.1（PATCH）｜理由：修缺陷（放行了不该算记忆的文件）｜运行时源文件：`lib/memory/naming.js`｜一版一件事：冲突副本挡在 `isMemoryEntry` 门外。

### 行为变更

- 以下四类名字**不再算记忆条目**：
  - `<name>.sync-conflict-*.md`（Syncthing）
  - `<name> (conflicted copy …).md`（Dropbox）
  - `<name> - 副本.md`
  - `<name> - Copy.md`
- 效果：不被扫描、不进检索、不被注入、不进台账的 alive 快照。
- **故意不认** `x (1).md` 这类纯编号 —— 太宽，会误伤按序号命名的正常文件。
- 现在没开同步所以还没爆；一旦挂网盘 / Syncthing，旧行为会让副本被当正常记忆读进去（3.0 调研 §2.1 源码 + 实测双证：`isMemoryEntry('x.sync-conflict-….md')` 返回 true）。

### 不变

- 索引 `MEMORY.md` 与流水 `session-log.md` 的排除口径不变。
- `observe.js` 的「这次工具调用碰的是不是记忆文件」**故意不复用**这个名单 —— 读副本同样是读了记忆目录，该不该记台账由调用方决定。

### 新增测试

- `naming-conflict-test.mjs` 20 条：三种同步工具的命名判据 + 落真文件跑 `scanMemoryDir`（确认副本真的没被扫进来）+ 编号文件不受影响。

### 实测

- 全量 `npm test` 全绿（完整结果见 2.24.0 节）。

---

## 2.23.0

**主题：删掉一个从落地起就没被写过的字段。**

版本判定：2.23.0（PATCH）｜理由：只删死代码，不改任何对外行为｜运行时源文件：`lib/memory/access.js`｜一版一件事：删 `use`。

### 行为变更

- `access.json` 不再写 `use` 字段。旧台账里已有的 `use` 会在下一次落盘时消失（它是整份 `{v:2,files}` 重写）。
- **界面无变化** —— 这个字段从来没有出现在任何一屏。
- 为什么删：`recordUse()` 从落地起**零调用点**（全库 grep 只有定义那一行），实测 175 条台账 `use` 全 0。它只写不读，留着只会让人以为「采用次数」被统计过。

### 不变

- `injected` / `read` / `readRev` 的语义与合并规则（时间戳取较晚、`readRev` 跟 `read` 走）完全不变。
- v1 裸数字台账仍然兼容，写端仍一律 v2。
- `access-v2-test.mjs` 第 5 组去掉「use 累加」那一条，保留「时间戳取较晚」与「readRev 归属读得晚的那次」两条断言 —— 它们与 use 无关。

### 新增测试

- 无新增套件。既有断言按删除后的字段数修正（「四个字段」→「三个字段」），`docs/1.0.0-contract.md` §4.1 同步改。

### 实测

- 全量 `npm test` 全绿（该笔合入后的完整结果见 2.24.0 节）。

---

## 2.22.0

**主题：回滚只覆盖「那趟整理写下的版本」，不覆盖整理之后你自己写的新内容。**

版本判定：2.22.0（MINOR）｜理由：新增回滚安全保证与冲突报告行为｜运行时源文件：`lib/autodream/rollback.js`｜一版一件事：回滚写回身份守卫。

### 行为变更

- 回滚写回前，要求目标当前内容等于「运行结束后那一版」：
  - 这趟运行改过的文件 → 运行记录最后一条 change 的 `after.sha256`；
  - 没改过的文件 → 快照自身的 sha256。
- 对不上（整理之后被人手改、另一个会话补写、同名文件重新出现）→ **跳过该文件**，写进报告，绝不覆盖。文件级与整目录回滚走同一道闸。
- 旧快照 / 手动保护快照没有运行记录时，不套这道闸，保持旧回滚行为（没有运行记录无法知道「运行后」是哪一版）。
- 目标不存在时可直接恢复（没有可覆盖的外部内容）。

### 同版附带修复：过期锁接管的独占标记

Node 24 的 UTC CI 在 2.20.1 的四进程测试里抓到 **0 / 2 个赢家**：多个接管者仍可能互相踩进
「rename → 复核 → 还原」的空窗。2.22.0 增加 `lockPath.steal` 独占标记：

- 只有抢到 `.steal` 的进程能接管过期锁；fast-path 创建锁后看到标记就撤掉自己。
- 标记持有者崩溃后按 pid 回收；没有 pid 的残缺标记等 2 秒再收。
- 四进程测试在本地 `TZ=UTC` 连跑 30 轮全绿（之前 20 轮里会红 3 轮）。

### 不变

- 保护快照、回滚前校验、归档只移不删、文件级按 changes/archive 合流都不变。
- 不做三方合并，不自动裁决；冲突留给人看报告处理。

### 新增测试

- `rollback-guard-test.mjs` 新增 G-3a/b/c（7 条）：正常写回、运行后被手改跳过并逐字节保住、整目录同闸。

### 实测

- 全量 `npm test`：**103 套件，5840 passed / 0 failed**（2.21.0 是 5827；回滚守卫新增 7 条，锁接管新增 5 条，旧套件计数随修正 +1）。

---

## 2.21.0

**主题：删除按「你确认过的那一版」删，不再按文件名删。**

版本判定：2.21.0（MINOR）｜理由：新增用户可依赖的删除保证与 `deleteFile` 的可选第二参；旧调用仍兼容｜运行时源文件：`lib/index.js`、`typert` schema/manifest、`client/` 分片｜一版一件事：删除身份守卫。

### 行为变更

- `listFiles` 的每一条新增内容身份 `revision`（正文字节 sha256，与 `readFile` 同一算法）。
- 面板打开删除确认时记住那一刻的 revision，确认时随 `deleteFile(name, { expectedRevision })` 交回宿主。
- 宿主不再直接 `unlink`：先把目标原子接管成 `.deleting-*` 私有名，对**实物**重算内容版本；对得上才删除，对不上就用 `link` 还回并报 `stale_revision`。确认之后文件被模型或另一会话改过时，新版本不会被删。
- 旧调用方不传 `expectedRevision` 仍可删除（兼容），但这不属于身份守卫，会留一条 warn。

### 不变

- 保留名、8.3 短名、硬链接/链接闸门、归档「只移不删」都不变。
- `.deleting-*` 崩溃残留只报不自动删，现在纳入体检 `strays`。
- 与跨进程状态租约无关；删除本身仍按单文件操作。

### 新增测试

- `test/delete-guard-test.mjs`（12 条）：列表 revision 与 readFile 同算法；确认后改写 → 拒绝且新版本逐字节保留；同版本才删；mtime 变化不影响；missing 结构化；旧协议兼容；`.deleting-` 残留体检可见。
- `client-render-test` 新增：请求必须带确认版本；宿主拒绝时显示原因、卡片不消失。

### 实测

- 全量 `npm test`：**103 套件，5827 passed / 0 failed**（2.20.1 是 5810；新增删除守卫 12 条 + 面板 5 条）。

---

## 2.20.1

**主题：修 2.20.0 自己的过期锁接管竞态。**

版本判定：2.20.1（PATCH）｜理由：只修缺陷，不新增功能、不改公开契约｜运行时源文件：`lib/shared/file-lease.js`｜一版一件事：并发接管过期锁只能有一个赢家。

### 行为变更

- 多个进程同时接管同一把过期锁时，不会再出现两个持有者。接管者在复核通过后**同一轮立刻创建新锁**，不再「删掉旧锁、等下一轮再创建」留下空窗。
- rename 前再 stat 一次；如果锁已被别人换成新鲜锁，放弃接管。
- 抢占失败后的等待加入随机抖动，避免两个进程同步轮询、把对方饿到超时。

### 不变

- 保证范围仍只限 sage-mem 自身、同一本地卷、同一 stateRoot 的单文件 RMW。
- TTL 不是 fencing token；多文件仍不是事务；不同 stateRoot、网络卷、外部编辑器/同步盘/git 不在保证内。

### 新增测试

- 恢复「四个进程同时接管一把过期锁」：恰好一个赢家。连续 20 轮本地全绿；同一测试在 2.20.0 父提交上 10 轮红 2 轮，抓到 2 个赢家。
- 真实双 DSH 宿主：两个隔离实例共用同一 stateRoot/记忆目录，各锁 40 个文件，连跑 3 轮均 80/80。

### 实测

- 全量 `npm test`：**102 套件，5810 passed / 0 failed**。

---

## 2.20.0

**主题：多个 DSH 实例同时上锁 / 记账时，状态文件不再互相覆盖。**

版本判定：2.20.0（MINOR）｜理由：新增跨进程写租约与一条公开保证；单文件格式、工具面、设置项、typert/remote 契约未变｜运行时源文件：`lib/shared/file-lease.js`（新增）、`lib/autodream/gate.js`（迁移）、`lib/memory/lock.js`、`lib/memory/access.js`｜一版一件事：状态 RMW 的跨进程串行。

### 行为变更

- `locked.json` 与 `access.json` 的整份「读 → 改 → 写」现在由同一状态根的 `<stateRoot>/write.lock` 短租约串行。两个 DSH 实例同时上锁不同文件、同时刷不同记忆的台账时，结果取并集，不再静默丢一边。
- 台账抢不到租约时 `pending` 原样留在内存，1–3 秒后独立重试；不会再走「先摘 batch、失败再补偿」那条容易丢数据的路。
- dead-key 回收会在持锁后逐个确认文件确实不在根目录与 `archive/`，避免用旧 alive 快照删掉另一实例刚建的新键。
- autodream 运行锁迁移到同一个共享租约原语；2 小时过期、legacy `dream.lock`、boolean 返回与裸 token 接口均保持原样。

### 不变

- 不是分布式事务，也不是多文件事务：归档、裁决等多文件序列的半态窗口仍在。
- 只保证 **sage-mem 自身写入、同一本地卷、同一 stateRoot**。外部编辑器 / 同步盘 / git 不受控；网络卷上的锁排他性不承诺。
- 不扩大到 `MEMORY.md`、settings、conflicts；不同 `SAGE_MEM_STATE_DIR` 共用同一记忆目录时两把锁互不可见，仍属已知残余窗口。

### 新增测试

- `test/race-crossproc-test.mjs`（8 条，登记进 `npm test`）：两个真实子进程各锁 60 个文件 → 120 条全在；各刷 30 个台账键 → 60 键全在；活锁拒绝第二持有者、释放后可复得。
- **旧实现红证据**：同一测试复制到 2.19.1 父提交运行，锁表只剩 61/120、台账只剩 30/60；新实现全绿。

### 实测

- 全量 `npm test`：**102 套件，5809 passed / 0 failed**（2.19.1 是 5800；新增跨进程套件 9 条 + 契约/码表守卫 1 条）。

---

## 2.19.1

**主题：把「怎么把仓库装起来」收成一条命令、一份锁、一份声明。没有新功能。**

版本判定：2.19.1（PATCH）｜理由：插件运行时代码与公开用法未变，改的是开发/CI 安装路径与锁定依赖：`devDependencies` 补齐四个与宿主共享实例的 dsh 包（精确版本）、`@deepseek-ai/dsh-skill-filesystem` 的 peer 从 `"*"` 收窄成 `">=0.1.2-rc.1"`、新增 `scripts/install-dev.mjs` 作为唯一安装入口、`package-lock.json` 入库｜一版一件事：安装可复现。

### 行为变更

- **没有新增或改变插件功能、工具面与返回、面板与设置项、remote 契约、会话搜索输出。** 锁内 `zod` 更新到 4.6.7，属于依赖解析变化，不宣称依赖内容与上一版逐字节相同。
- 唯一可感知的差别在**装依赖**这一侧：`npm install` 之后不再需要任何额外参数，也不会再撞上以前那个 ERESOLVE（撞上时装出来的树是坏的，而 CI 早就用「临时摘 peer」绕开了它）。

### 不变

- `engines` 未动（`node >=18`、`dsh >=0.1.2-rc.1`）；除 `skill-filesystem` 外的三个 peer 范围一字未改；`dependencies` 仍只有 `zod`。
- 装完之后照旧 `npm test`。CI 矩阵仍是 `18.x / 20.x / 24.x` × 2 遍（第二遍 `TZ=UTC`）。
- 发布通道未动：`publish.yml` 的文件名、`permissions: id-token: write`、`npm@^11`、tag 一致性校验、`--provenance` 与 dry-run 分支全部原地保留。

### 新增测试

- `test/release-test.mjs` 新增第 7 组「安装入口只有一条」（静态、零网络）：两个 workflow 都必须调用 `scripts/install-dev.mjs`；两者都不得再出现 `package.json.ci-backup`、临时 `delete …peerDependencies`、`--no-save`、`--no-package-lock`、`--legacy-peer-deps`；`package-lock.json` 必须存在且不得出现在 `npm pack` 的清单里；两份 README 的安装命令必须一致。**没新建套件**（它本来就守在 `npm test` 里）。

### 实测

- **解析**：在没有 `node_modules` 的干净目录用 `npm install --package-lock-only --ignore-scripts` 解析同一份 `package.json`，得到 `cordis@4.0.4`、`typert-protocol@0.2.0-rc.1`、`client-locale@0.2.0-rc.1`、`skill-filesystem@0.2.0-rc.1`、`zod@4.6.7`、`react@18.3.1`，`0 vulnerabilities`，**锁里没有任何 `0.0.1-rc.x` 条目** —— 那条旧链不再被拉进来。对照：在已有 `node_modules` 的目录跑同一条命令，npm 会复用实际树（得到 `zod@4.4.3`，而该版本有一条 high 级公告），所以**锁必须在无 `node_modules` 的环境生成或复核**（见 D51 残留风险）。
- 全量 `npm test`：在干净 worktree 中先跑 `node scripts/install-dev.mjs`（真实 `npm ci`），再跑全量，**101 套件，5800 passed / 0 failed**。其中安装静态守卫 `release-test.mjs` 为 33 条（新增第 7 组）。

---

## 2.19.0

**主题：`search_sessions` 会说清「我看了多少」—— 「没搜到」不再被当成「没有」。**

版本判定：2.19.0（MINOR）｜理由：对外行为有增量 —— 工具返回的**首行多了覆盖率**（工具本身仍返回字符串，结构化 `coverage` 只在内部与测试里用），零命中的说法按覆盖完整与否分成两种，片段窗口改为以命中点为中心；这些都会改变模型看到的东西与它据此能下的结论。既有文件格式、设置项、typert 契约、remote 方法一律未动，所以不是 MAJOR｜运行时源文件：`lib/autodream/session-search.js`（新增）、`lib/autodream/session-search-policy.js`（新增）、`tools.js`（变薄）、`prompt.js`｜一版一件事：搜索覆盖度。

> **diff 规模说明**：`tools.js` 删 173 行、增 15 行（净减 158），其中绝大部分与两个新模块里的一部分，是**既有 zstd 多帧解码器的纯搬迁**（另加 `trailing` 一个返回值），不是第二项功能。本版新增的**功能**只有覆盖率与窗口/预算口径这一件。

### 行为变更

- **`search_sessions` 的返回首行变成覆盖率**：可用多少个会话、进队多少个（及上限）、完整搜索 / 只读到一部分 / 读不动各多少、因上限没看多少、因输出预算没开始多少、有多少是旧格式没读、目录枚举失败几次。命中与「没找到」都排在它后面 —— 覆盖率埋到末尾等于没报。
- **零命中分两种说法。** 覆盖完整时才说「完整搜索了全部 N 个会话，没找到……」；覆盖不完整时必须说「在**真正读到的** M 个会话里没找到，另有 … 个没看 / 读不动 / 旧格式」，并明确「这不等于会话里没有」。旧版对两者都回「在**全部**的会话记录里没找到」，把「没看全」说成了「没有」。
- **命中片段以关键词为中心取，最多 500 字**：常规命中（关键词本身不超过片段上限）时，窗口保证命中点落在片段里；关键词长到接近或超过 500 字时，窗口从关键词开头取满。旧版从**行首**硬切 500 字，关键词落在窗口之后时，返回的片段里根本没有它。
- **8000 是命中片段的字符总预算**，不是整份输出（含首行）的硬上限；旧版的同名概念记的是**源行长度之和**，于是一条很长的记录就能把预算花光、只回一段。
- **两条轴从此分开**：`complete` 只表示**输入搜索覆盖**（我看了多少、跳了多少），`truncated` 只表示**输出被截**（片段被裁短、或预算/段数到顶）。`complete: true` 且 `truncated: true` 是完全合法的一对，反之亦然。
- **旧格式只报不读**：v3 与无版本号的会话正文会被数出来并写在覆盖率里，但本版**不读**它们（读的行为留到单独一版）。
- **对账阶段多了一条纪律**（输入源为「记忆 + 会话记录」时）：覆盖率不完整时的零命中**不能当成「这条记忆过时 / 该归档」的反证**；拿到明确相反的证据时照常改。

### 不变

- **扫描面仍是最近 40 个 v4 会话**：40 是**进队上限**，不是「每次必扫 40」，也不保证进队的那几份都能读完（输出预算可能提前停）—— 实际数字看首行。**不扩大**是刻意的：解压是整份进内存、未命中没有早停点，扩面先要逐帧早停或流式化。
- 检索机制仍是词面重合（不引入语义检索）、`search_sessions` 仍返回**字符串**（`llm-loop` 未改）、`limit` 仍是段数上限。
- 记忆文件格式、frontmatter 契约、注入链、归档、写入门、40 条 typert invocation、面板与设置项一律未动。
- **「仅记忆目录」模式下阶段 2.5 整段不出现**（有断言）；阶段 2 里那句 `search_sessions` 的说明本版更新了（补了「没搜到只代表没看见」），**工具面与工具集没变**（该模式下它本来就不注册）。

### 新增测试

- `test/session-search-test.mjs`（**132 条**，十一组）：I1 桶不变量（8 组边界 + 200 组随机）→ `complete` 派生（10 种分量各自打 false、空目录可 true）→ 目录上限选择与计数 → 命中窗口与字符预算（关键词落在 601 字之后仍可见、3 条长行不再一条耗尽）→ 文件名分类 → 零命中两种文案不同 + 6 种「根/解压不可用」不许说「没找到」→ 枚举失败与 zstd 缺失的账 → 真 IO（部分解码、帧间垃圾、坏邻居、45→40 上限及反向对照、`stoppedBy` / `skippedByOutput` / `hitChars`、**完整但截断**这一合法组合、ENOTDIR、旧格式、同目录 v4+v3、注入 io 的枚举失败、zstd 缺失下的 I1）→ 工具面开关与字符串契约 → prompt 措辞。
- `test/structure-test.mjs` 第 5 组新增纯逻辑守卫：`autodream/session-search-policy.js` 零 node 内建 import，并加了一条**反向对照**（IO 层 `session-search.js` 必须带 node 内建 —— 否则「policy 是纯的」可能只是整条搜索都不碰盘）。

### 实测

- 全量 `npm test`：**101 套件，5790 passed / 0 failed**（2.18.0 是 5653 / 0；+132 来自 `session-search-test.mjs`，+4 来自结构守卫，+1 来自契约 3.11 的绑定守卫）。
- 纯策略层的口径可以在**不碰磁盘**的前提下断言：覆盖率派生、上限选择、窗口与预算、两种零命中文案全部是对字符串与假对象的函数。

---

## 2.18.0

**主题：做梦会「对账」—— 从「查字典」升级到「拿会话核对旧说法还对不对」。**

版本判定：2.18.0（MINOR）｜理由：新增一项用户可感知的行为 —— 整理流程多出一个阶段，而且它会动到你没点名要改的条目（这是这一版最需要说清的地方）；对外行为有增量，但不改任何既有格式与接口，算不上 MAJOR｜运行时源文件 4（`lib/autodream/reconcile.js` 新增、`prompt.js`、`llm-loop.js`、`client.js`）+ 测试 1｜一版一件事：对账。

### 行为变更

- **输入源为「记忆 + 会话记录」时，整理多一个阶段 2.5「对账」。** 开工前先挑出**最多 5 条最可能与现状不符**的记忆，判据两条同时成立：① `injected` 在 **7 天**内（还在服役，不是死文件）；② 文件 mtime **早于 14 天**（内容很久没动）。「还在用 + 很久没改」才是最危险的组合 —— 新事实进不来，旧说法还在每次注入里出现。
- **模型拿会话记录去核对这 5 条**：对得上什么都不做；对不上就在源头改掉旧说法；整条过时可以考虑归档（要带 `reason`）；只是缺新进展就合并进已有文件。**「5 条全部通过、一个字都不改」是这一趟的正常结果**，这段话写进了 prompt —— 不给退路，模型会为了有产出去改本来没错的记忆。
- **这是本功能第一次能发现「记错了 / 过时了」。** 在此之前它只会「查字典」（用 `search_sessions` 定向搜一个词），能补漏、发现不了错。区别不在读不读会话，在**当字典用还是当证据用**；通读会话仍然不做（token 与隐私的取舍没变），只多了一个定点核对的切口。
- **输入源选「仅记忆目录」时，这一段完全不出现，而且一次目录都不扫**（不是扫了再丢掉）。这条被测试钉住 —— 否则「凭空多出一段用会话核对」是本功能最隐蔽的失败形态。
- **出错一律静默降级成空名单。** 读台账坏 JSON、扫目录没权限、同步抛错，都只是这一趟没有候选，不会拖垮整趟做梦、也不会往报告里塞错误。
- **面板说明补了一句**（「自动做梦 → 运行 → 输入源」下方，仅当输入源含会话记录时显示）：整理前会挑几条「还在被注入、但很久没改」的记忆去核对，所以它偶尔会动到你没明说要改的条目 —— 那是对账，不是乱动。

### 不变

- 记忆文件格式、frontmatter 契约、检索与注入链、归档与自动归档、写入门、40 条 typert invocation 一律未动（**没有新增 remote 方法**，也没碰 `lib/index.js` 的行数余量）。
- 「仅记忆目录」模式下的 prompt 与 2.17.x **逐字相同**（有断言：非空版去掉阶段 2.5 后要与空版完全相等）。
- 名单只带**文件名与天数**，不含正文；要不要读、要不要改，留给模型判断。

### 新增测试

- `test/autodream-reconcile-test.mjs`（**40 条**），六块：**判据**（两个条件各缺一都不命中 / `injected = 0` 不命中 / 边界 14 天含）→ **排序**（注入越近越前，同天龄时内容越旧越前）→ **边界**（名额、`limit = 0`、空输入、mtime 缺失或非数字跳过）→ **prompt 接线**（空名单时连「对账」二字都没有 / 非空时带文件名 / 退路措辞在 / 阶段 2.5 排在阶段 3 之前）→ **开关与降级**（仅记忆目录时 `listEntries` 调用次数必须为 **0** / 三种抛错都降级成空串）→ **真引擎接线**（用假 llm 捕获 `AutodreamEngine` 真的发出去的 prompt：会话源带阶段 2.5 且点名候选文件，仅记忆目录不带 —— 两条互为反向对照）。
- 「什么时候算、算不出来怎么办」从 `llm-loop.js` 的方法体里提到了 `reconcile.js` 的 `buildReconcileList`，就是为了这两条能被直接喂假 IO 跑，而不用靠读源码断言。
- 最后一节（真引擎那 5 条）是**发布之后补的**：tag 时只有 35 条，全是纯逻辑与假 IO；补这一节的理由是「DI 没断」不能靠读源码证明 —— 它要的是引擎真的跑一趟、把实际发出的 prompt 抓出来看。**测试不在发布物里**（`files` 只含 `lib/`），所以发布包与 tag 内容不受影响，也没为它再发一版。

### 实测

- 全量 `npm test`：**5653 passed / 0 failed**（2.18.0 tag 时是 5648；2.17.1 是 5613。差额 +40 就是这一套）。
- 开发中撞到两处 `npm test` 才会暴露的坑，记在这里：① 新套件的汇总行必须写成 `结果：N passed, M failed`（`run.mjs` 按这个正则收数，单跑全绿、进总跑却报「没读到汇总行」）；② `lib/client.js` 是 `client/*` 25 个分片的**拼接产物**，直接改产物会让 `build-fresh` 报「改过 client/* 没重建」—— 文案要改在 `client/55-i18n-memory.js`，然后 `npm run build:client`。

---

## 2.17.1

**主题：清三笔债 —— 界面快照闸接进自动测试、宿主兼容死字段删掉、两个撞线的文件按缝拆开。**

版本判定：2.17.1（PATCH）｜理由：三件都是纯维护（一处闸静默失效、一处假承诺、两处结构性阻塞），**零行为变更、零新增对外面**｜为什么不拆成两版：拆开会让中间态变成「只清了闸、文件仍然撞线」的半修发布，对用户没有增量价值；三件又都只是维护性改动，也算不上 MINOR。理由记于此。

### 行为变更

无。用户可见的行为、设置项、记忆格式、注入链、面板文案一律未动。

### 三笔债

1. **界面快照闸接进 `npm test`**（原先靠人记得跑）
   - `_client-snapshot.mjs` → **`client-snapshot-test.mjs`**，登记进 `run.mjs` 的 SUITES。
   - 为什么改口径：它已经不是第一次静默失效 —— 2026-11-03 那次（注释点名了一个不存在的文件，3 屏红约一周）与 2.16.0 那次（星标入口改了三个屏的渲染树，发布时跳过发布清单第 2.5 步，基线停了两版）。两次机制相同：**这道闸不在自动检查里，就等于没有**。
   - 基线这次一并重生成（`files-list` / `autodream-settings` / `audit` 三屏从 2.16.0 起就过期）。经 v2.16.0 代码复跑确认：那三屏的哈希与本次一致 —— 变化来自 2.16.0 的星标入口，不是 2.17.0。
   - 代价：每次 `npm test` 多起一遍 `client-render-test --preview`（几秒）。
2. **删掉 `package.json` 的 `dsh.compatibility`**（死字段）
   - 0.2.1-alpha.4 起宿主的兼容闸门只看 `engines.dsh`，这个字段在 `@deepseek-ai/*` 全树 grep 不到任何读取点。
   - 留着不是「无害」：它让人以为「补一行 = 验过一次」。README 的兼容表保留（对读者仍有参考价值），但身份从「声明」降级为「历史记录」，并在表头写明了这一点。
   - 加了一条**反向守卫**：`release-test` 断言这个字段不许回来，同时断言 `engines.dsh` 必须在。
3. **两个撞线的文件按缝拆开**（按缝切，不是为凑行数硬切）
   - `lib/typert.host.js` **1154 → 517 行**：70 个 zod schema 搬到 `lib/typert/schemas.js`，manifest 留下。两截之间只有「manifest 引用 schema」一条依赖、反向没有。
   - `lib/index.js` **996 → 875 行**：`getSettings` / `setSettings`（140 行）搬到 `lib/settings.js`。这两个方法的合并与校验判据本来就住在 `settings.js`（`parseUiPatch` / `pendingExperimental` / `parseExperimentalPatch`），原来是一处概念散在两个文件。
   - 现在 `lib/index.js` 余 125 行、`lib/typert.host.js` 余 643 行 —— 下一个 remote 方法不必先拆模块了。

### 新增测试

- `client-snapshot-test.mjs` 从「发布清单里的手动一步」变成 SUITES 里的一条（6 条断言）。
- `release-test` 加两条负向守卫：`dsh.compatibility` 不许回来、`engines.dsh` 必须在。

### 实测

- 全量 `npm test`：**5613 passed / 0 failed**（2.17.0 是 5608，差额来自快照套件并入）。
- 拆分前后设置面 109 条断言（`panel-api-test`）逐条不变；40 条 typert invocation、四个 Gateway 类的位置与 `sourceLocation` 一律未动。
- 开发中踩了一个坑并修掉，记在这里免得重犯：为清理组合根的失效 import 我写了个「未使用 import 探针」，它的负向后顾把 `.` 也排除了，于是 `[...RESERVED_FILES]` 里的展开运算符被当成名字的一部分 → 误判「未使用」→ 删掉后 17 个套件在运行时炸 `ReferenceError`。**量具自己会造假**：回滚那次清理，改用「只搬不改」的做法。

---

## 2.17.0

**主题：压缩前记忆提醒 —— 在宿主把上下文压成摘要之前，先把「该跨会话留下的东西」写下来。**

版本判定：2.17.0（MINOR）｜理由：新增一项用户可见的对外功能（实验性开关 + 面板一张卡 + 两条事件面的接缝）｜运行时源文件 9（`lib/precompact/policy|text|state`、`lib/assembly/precompact-mount`、`lib/assembly/index`、`lib/index`、`lib/memory/experimental`、`lib/typert.host`、client 2 片）+ 测试 2｜一版一件事：压缩前提醒

### 行为变更

- **新增实验性开关「压缩前记忆提醒」**（设置 → 记忆管理 → 实验性），**默认关**。打开后，上下文逼近宿主的自动压缩触发线时，sage-mem 往本轮注入一条 `form: "notice"` 的用户消息，提醒模型先把该留下的写进记忆。
- **触发线不是估的**：复刻宿主引擎那条公开判据 `min(窗口×0.8, 窗口−输出预留−压缩预留)`，三个输入全部现读。对过表：窗口 `1048576` / 输出预留 `256000` / 压缩预留 `65536` → `727040` = **69.34%**，与 dsh-context 面板显示的 69.3% 一致；「提前 8 点」即 61.3% 提醒。
- **提前量可配**（3–20 个百分点，默认 8）。同一档位每会话只发一次；压缩真发生（`compaction/start`）后复位；**子代理会话不提醒**；本步就压缩了会换成「被砍掉的内容你看不到了，记不清别编」那一套话。
- **`live: true`：改完立刻生效，不用重启。** 为此在 `memory/experimental.js` 加了运行期覆盖层（`applyRuntimeExperimental` / `liveExperimental`），且**只对 `live` 开关生效** —— 非 live 的 `mmr` 仍按启动值报告，面板上「当前生效 / 待生效」不会自相矛盾（这条是被 `panel-api-test` 逼出来的）。
- **`getSettings().experimental` 改为从 `EXPERIMENTAL_SPECS` 派生**（原先手写两份键名，加开关就得来改第三次）。
- **README 更正一处旧结论**：原先写「宿主什么时候压缩，插件控制不了 → 不承诺压缩前保存」。现在补上 2.17.0 的口径 —— 没有**事件**可挂，但**判据**可算。

### 不变

- 记忆文件格式、检索与注入链、归档与做梦、写入门全部未动。
- `mmr` / `todoBoard` 两个旧开关语义不变；`settings.json` 多两个键，旧文件原样可读。
- **40 条 typert invocation 不变**（没有新增 remote 方法），面板只是多一张卡。

### 新增测试

- `test/precompact-test.mjs`（71 条）：触发线对表（含本机真实参数与边界「不猜」）、两条线单调、档位去重、会话账隔离、文案（含「不含 `{{`」这条老坑）、接线（**开关关 = 零测压** / 子代理 / reject / 压缩后复位 / 宿主缺服务降级）。
- `test/precompact-render-test.mjs`（23 条）：真实分片拼进 vm 读渲染树 —— 出厂态、开关写没写对设置、提前量写入、越界本地拦、重挂载读回宿主值。

### 实测

- 全量 `node test/run.mjs`：新增 2 套 + 旧套件全绿。
- `lib/index.js` **996/1000** 行、`lib/typert.host.js` **1154/1160** 行 —— 结构守卫没被顶破，新代码全落在新文件。
- 两个在开发中被测试抓出来的真问题：① `decideTier` 缺单调性（发过 urge 还会补发 warn）；② 便宜门槛被写在 `measure()` 之后（等于没省）。

---

## 2.16.0

**主题：星标入口重做 —— 从右下角常驻角标搬到头部状态行，改成一枚描边的「点个★star」，悬停才展开那句实话。**

版本判定：2.16.0（MINOR）｜理由：用户可见的界面入口换了位置与形态（面板头部 + 插件详情页），属于新对外面｜运行时源文件 5（`40-styles` / `50-shared-ui` / `55-i18n` / `70-memory-panel` / `76-sidebar-entry`）+ 测试 1｜一版一件事：星标入口

> 原先拟按 PATCH 发（2.15.13），作者改判 MINOR：界面元素的变化按本仓库规范不进 PATCH。记录在此，免得以后翻历史对不上。

### 行为变更

- **「点个★star」进头部状态行**：排在体检 / 冲突徽标之后，几何与整排徽标一致（1px 实线 + 6px 圆角 + 11px 字 + 0/6 内距）。悬停展开「作者真的很想要★（真的」—— 末尾没有右括号是作者原话里的活人感，**刻意保留**。
- **右下角那枚常驻角标撤掉**：同一件事不摆第三个入口。它带的那颗 ×（本次启动不再打扰）也一并去掉 —— 一句灰字不需要关闭按钮。
- **插件详情页也有一枚**：`插件 → sage-mem` 那张卡底部常显，与面板那枚是同一个组件。
- **不显示星数**：数量只会告诉路过的人「这插件不太火」。
- **★ 单独染色且写进行内 style**：实测类规则会被父级链接的 `color` 盖住，★ 跟正文一样是灰的；退回类规则就又是一枚灰星（代码里留了注释）。

### 不变

- 没有工具 / 参数 / remote / 设置项变化，旧配置原样可用。
- 记忆文件格式、检索与注入、归档与做梦全部未动。
- README「这是什么」按事实清单重写（文档改动，不是行为变更），界面配图随之重出。

### 新增测试

- `test/client-render-test.mjs` **629 条（628 → 629）**：链接正文逐字、**不出现数字**、没有关闭按钮、旧角标不许回来、浮窗正文与作者原话逐字相等（含故意缺的「）」）、★ 单独成枚且不被正文吞掉。
- 头部带直接子节点上限 6 → 7，并钉死「多出来的那一个只能是星」—— 放宽只为一枚链接，不是给所有东西开门。
- 全量：**5514 passed / 0 failed**。

---


## 2.15.12

**主题（审查修复 M6/6）：`audit` 的 `indexConflicts` / `indexFile` 没进 schema —— 「索引有多份变体」这一类的徽标亮着，清单里却一行都没有。**

版本判定：2.15.12（PATCH）｜理由：补两条既有字段的声明，无行为变化｜运行时源文件 1 + 测试 1｜一版一件事：「代码在、话说不出口」六连之六

### 行为变更

- **「索引有多份变体」终于有渲染位置**：这一类从 2.14.0 起就计入 `problems`，但 schema 没声明 `indexConflicts`，于是面板上徽标亮着、下面一条都没有；而模型侧的 `audit_memory` 工具看得见 —— 两处口径当场分叉。
- **`indexFile` 也补上了**：本库实际使用的那一份索引文件名；没有索引文件时是 `null`。

### 新增测试

- `test/schema-surface-test.mjs` **21 条（+4）**：报告过 schema、`indexConflicts` 两条都在、`indexFile` 在、`indexFile: null` 不判坏。
- 全量：**5509 passed / 0 failed**。

---


## 2.15.11

**主题（审查修复 M5/6）：`recallDebug` 的 `gated` 与 `validitySuppressed` 没进 schema —— 排查「为什么这条没进来」的两个主要线索永远为空。**

版本判定：2.15.11（PATCH）｜理由：补两条既有字段的声明；另把这一族 schema 挪出 `typert.host.js`（行数守卫）｜运行时源文件 2（`lib/typert.host.js`、新增 `lib/shared/recall-debug-schema.js`）+ 测试 1｜一版一件事：「代码在、话说不出口」六连之五

### 行为变更

- **注入调试面板能分辨「同题没重算」与「真的没命中」了**：`gated: true` 会到达界面（两者的 `outcome` 都是 `empty`，靠这个键分开）。
- **被失效 / 待裁决矛盾挡掉的条目会列出来**：`validitySuppressed` 每条带 `file` / `reason` / `label` / 可选 `conflictId`。
- `validitySuppressed` 声明为**可选**：短路与早期返回的分支不带这个键，写成必填会让整条调用被判坏 —— 那正是这一族缺陷的形态。

### 顺带：契约面第二次拆模块

- `recallDebugScoreSchema` / `recallDebugRecordSchema` / `recallDebugResultSchema` 搬到 `lib/shared/recall-debug-schema.js`。补完上面两个字段后 `typert.host.js` 到过 **1166 行**，超过 1160 那条守卫；拆完回 **1146 行**。

### 新增测试

- `test/schema-surface-test.mjs` **17 条（+4）**：带 `gated` 的记录过 schema 且值未被 strip、带 `validitySuppressed` 的记录过 schema 且两条条目（含 `conflictId`）都在。
- 全量：**5505 passed / 0 failed**。

---


## 2.15.10

**主题：待办清单的右栏页签与开始页卡片没有图标 —— 补一枚内联 SVG。**

版本判定：2.15.10（MINOR 位按「界面新增可见元素」算，但只动界面、不动能力面；按项目口径仍走 PATCH 线，因为它只是补一个装饰性图标）｜理由：新增一个界面元素，无行为变化｜运行时源文件 0 + 客户端 3（`client/79-todo-board.js`、`client/40-styles.js`、`client/55-i18n` 未改）+ 产物重建 + 三屏快照重生成｜一版一件事：「页签得自己认得出来」

### 行为变更

- **右栏页签标题前面多了一个图标**：清单外框 + 两条行 + 一个勾，14px，描边 `currentColor`（跟随主题文字色，深浅色自适应）。
- **开始页那张「待办清单」卡片也用同一个图标**：宿主给 guide 条目传 `size`（22/26），组件按它画。
- 没用插件卡片那张 35 KB 的 `icon.png`：右栏页签只有 14px，位图缩下去会糊、也不跟主题色走。

### 新增测试

- `test/todo-board-test.mjs` **124 条（+6）**：是内联 svg、默认 14px、`currentColor` 与 16×16 viewBox、四个部件齐、宿主传 22/26 时按它画、`size` 非数字回默认（不画 NaN 宽度）。
- 三屏界面快照重生成：样式表新增一条 `.smem-todo-tab-title`（快照连样式一起算哈希），渲染树本身未变。
- 全量：**5501 passed / 0 failed**。

---


## 2.15.9

**主题（审查修复 M4/6）：`setLocked` 的失败分支只回 `{ok:false, code, error}`，而 `lockResultSchema` 把 `file` / `locked` 写成必填 —— 锁表坏掉时整条调用被判坏。**

版本判定：2.15.9（PATCH）｜理由：把三个字段改成可选并补 `code`，成功分支形状不变｜运行时源文件 1 + 测试 1｜一版一件事：「代码在、话说不出口」六连之四

### 行为变更

- **锁表不可读时，上锁 / 解锁的失败原因能到达界面了**：`code`（如 `lock_unknown`）与 `error`（「本次没有写入，也不会把它重置成空表」）都会保留。修之前 strict 校验按「必填字段缺失 = 坏结果」处理，界面只落进通用错误分支。
- 成功分支一字未改（`{ok, file, locked}` 仍全在）。

### 新增测试

- `test/schema-surface-test.mjs` **13 条（+3）**：成功分支过 schema、失败分支过 schema、失败原因与错误码保留。
- 全量：**5495 passed / 0 failed**。

---


## 2.15.8

**主题（审查修复 M3/6）：autodream 的 `lastResult` 里 `continuations` / `retries` / `truncated` 没进 schema —— 残篇被显示成完整成功。**

版本判定：2.15.8（PATCH）｜理由：补三条既有返回值的声明，无行为变化｜运行时源文件 1 + 测试 1｜一版一件事：「代码在、话说不出口」六连之三

### 行为变更

- **撞上单次输出上限、续写或重试过的报告，界面能认出来了**：`truncated` / `continuations` / `retries` 会随 `lastResult` 到达面板。修之前这三个键被 strict 校验剥掉，2026-10-17 那次「残篇报成功」的修复在传输层没生效。
- 正常跑完时三个值为 `0 / 0 / false`，界面无额外元素。

### 顺带：契约面第一次拆模块

- 补完这三个字段后 lib/typert.host.js 到了 **1162 行**，撞上 1160 行那条守卫（structure-test 第 1 组，D47 说过「下次撞线先想能不能挪走」）。按它执行：把 checkpointTaskSchema / checkpointsResultSchema 搬到 lib/shared/checkpoints-schema.js，**invocation 声明仍留在 	ypert.host.js**（那是契约的索引面）。文件回到 **1154 行**。

### 新增测试

- `test/schema-surface-test.mjs` **10 条（+3）**：`lastResult` 三个键都在声明里、真实形状过 schema、三个值都没被 strip。
  写法上取**内层** `lastResult` 的 schema 直接验（`unwrap` 两次穿透 nullable 与 readonly），避免为了验三行造一整份 `status` 夹具。
- 全量：**5492 passed / 0 failed**。

---


## 2.15.7

**主题（审查修复 M2/6）：`archiveCandidates` 一直在返回 `lockedUnknown` / `lockedError`，schema 只声明到 `locked`。**

版本判定：2.15.7（PATCH）｜理由：补两条既有返回值的声明，无行为变化｜运行时源文件 1 + 测试 1｜一版一件事：「代码在、话说不出口」六连之二

### 行为变更

- **锁表不可读时，候选页能说出来了**：`lockedUnknown: true` + `lockedError` 的原因会到界面。修之前这两个键被 strict 校验剥掉，于是「不知道」被渲染成「都没锁」——而自动归档那边其实已经因为锁表未知而暂停（Q05 判据：未知 = 拒绝归档）。
- 锁表正常时 `lockedUnknown: false`，界面无额外元素。

### 新增测试

- `test/schema-surface-test.mjs` **7 条（+3）**：可读态过 schema、`lockedUnknown: false` 不被 strip、未知态两键都在。
- 全量：**5489 passed / 0 failed**。

---


## 2.15.6

**主题（审查修复 M1/6）：`getSettings` 一直返回 `limitDiagnostics`，`settingsSchema` 没声明它 —— 诊断被 strict 校验静默 strip。**

版本判定：2.15.6（PATCH）｜理由：补一条既有返回值的 schema 声明，无新能力、无行为变化｜运行时源文件 1（`lib/typert.host.js`）+ 测试 1（新增 `test/schema-surface-test.mjs`）｜一版一件事：「代码在、话说不出口」六连之一

### 行为变更

- **设置页能拿到逐条诊断了**：`settings.json` 坏掉 / 某个上限非法或越界 / 环境变量越界 / 启动期告警，这四种会被 `limitDiagnostics` 带出来。修之前 schema 没声明这个键，strict 校验把它整块剥掉，面板只能显示「保存成功」——2.7.1 修的「Q04 尾巴」因此在传输层被抹平。
- 其余行为不变（诊断为空时界面没有任何额外元素）。

### 新增测试

- **新文件 `test/schema-surface-test.mjs`**：拿**已知的真实返回形状**（含失败分支）逐条过 manifest schema——这套断言是这一族六处缺口缺的那道闸门。
- 全量：**5486 passed / 0 failed**。

---


## 2.15.5

**主题：2.15.1 的两步确认是「原位换按钮」，双击的第二下正好落在确认上 —— 一次误触还是能做完整件不可逆的事。**

版本判定：2.15.5（PATCH）｜理由：修一处交互缺陷（不可逆动作仍可被双击越过），无新能力面｜运行时源文件 0 + 客户端 3（`client/79-todo-board.js`、`client/40-styles.js`、`client/55-i18n-memory.js` 未改文案但随产物重建）+ 产物重建 + 三屏快照重生成｜一版一件事：「确认要在别的地方」

### 行为变更

- **确认按钮移到独占的一行**（` .smem-todo-confirm `，与原按钮之间有一条虚线分隔），原位的「搬进流水（N）」在确认态里**只变灰、不再响应**。
  修之前：确认按钮把原按钮**就地替换**在同一个坐标 —— 对着「搬进流水」连点两下的第二下正好命中确认，一次手抖就把流水写掉、清单删掉，而这一步不可撤销。
- **取消按钮也在那一行里**，位置固定，不再随状态在头部反复换位。

### 不变

- 两次写盘的顺序（先流水后清单）、去重、失败回执、撤销栈清空策略全部照旧。
- 其余看板行为、记忆格式、检索与注入、remote 方法集不变。

### 新增测试

- `test/todo-board-render-test.mjs` **47 条（+2）**：确认按钮确实在 `.smem-todo-confirm` 那一行里、原位那颗变灰（双击第二下落在它身上不响应）。
- 全量：**5482 passed / 0 failed**。
- 三屏界面快照重生成：原因是样式表新增 `.smem-todo-confirm` 两个类（`client-snapshots` 连样式一起算哈希）；渲染树本身未变，判据同 2.15.0 —— 单独回滚样式文件后哈希回到基线。

---


## 2.15.4

**主题：归档 / 恢复 / 彻底删除三条写路径漏了「保留名的另一个名字」这道闸门 —— 读路径早就补过，这是第 4 处漂移。**

版本判定：2.15.4（PATCH）｜理由：修一处安全缺陷（能把索引本体搬进归档区、且 `deleteArchived` 不可逆），不新增能力面｜运行时源文件 1（`lib/memory/archive.js`）+ 测试 1｜一版一件事：「同一道闸门不许有第四个入口」

### 行为变更

- **`archiveMemory` / `restoreMemory` / `deleteArchivedMemory` 现在的名字判据是三步**：保留名文本 → 名字形状 → **保留名的另一个名字**（8.3 短名、硬链接）。
  修之前的后果：`archive('MEMORY~1.MD')` 或一个指向索引的硬链接名能过闸，`takeOverSource` 随后用 `rename` 把**索引本体**搬进归档区，索引内容跟着进了归档；`deleteArchived` 那条则是**不可逆删除**。
- **身份判据对着「真正要动的那个文件所在目录」算**：归档看记忆根，恢复 / 彻底删除看归档区 —— 拿错一棵树算出来的身份集合，挡不住另一棵树里的别名。

### 不变

- 归档仍只移不删、恢复仍搬回根目录、彻底删除仍要求 `archivedAt` + `revision` 双匹配；锁语义（Q05：锁表未知则拒绝归档）原样保留。
- 记忆文件格式、注入与检索、remote 方法集不变。

### 新增测试

- `test/archive-test.mjs` **156 条（+5）**：造一个指向 `MEMORY.md` 的硬链接（名字看着普通），断言三个入口都拒绝、**索引本体没被搬走**、归档区没多出一份副本。
- 全量：**5480 passed / 0 failed**。

---


## 2.15.3

**主题：撤销 / 重做会整份写回旧快照 —— 中间别人（AI、另一个页签）的改动会被一起抹掉。**

版本判定：2.15.3（PATCH）｜理由：修一处会**静默丢别人改动**的缺陷；不新增能力面，`memory/*` 契约一行未动（写回执本来就带 `revision`，2.1.2 起就有）｜运行时源文件 0 + 客户端 2（`client/79-todo-board.js`、`client/55-i18n-memory.js`）+ 产物重建｜一版一件事：「撤销只能撤自己的」

### 行为变更

- **撤销 / 重做现在先核对「文件是不是还停在我们写出的那一版」**：写入成功后记下宿主回的 `revision`；点撤销 / 重做时，若当前文件 revision 已经变了，**不写任何东西**，改为提示「文件刚被别处改过，撤销 / 重做已作废（已重新加载）」并重读。
  修之前：撤销拿的是**当前** revision 当 `expectedRevision`，CAS 必然通过 —— 于是「你勾完一条 → AI 改了同一个文件 → 你点撤销」会把 AI 那次改动整份盖掉，还回报「已撤销上一步」。
- **判据缺失时按旧行为放行**：老宿主不返回 `revision`、或这次读失败拿不到 revision 时照旧允许撤销 —— 没有判据可用时，宁可让用户能退回一步，也不假装拦住了。

### 不变

- 撤销栈仍是内存里的 3–5 步（关页面即失效）；行级手术、写盘顺序、revision 透传全部照旧。
- 记忆文件格式、注入与检索、其余 remote 不变。

### 新增测试

- `test/todo-board-test.mjs` **118 条（+5）**：`undoAllowed(live, written)` 的四条判据（一致 / 被改过 / 老宿主缺值 / 空串），外加「空串与 null 同口径」。
- 全量：**5475 passed / 0 failed**。

### 说明（为什么没有渲染层断言）

这条的触发条件是「两次写盘之间别人改了文件」，在 VM 渲染骨架里要伪造两轮 revision 交错；判据被抽成纯函数 `todoUndoAllowed` 之后，渲染层只剩下「调用它 + 说那句话」两行，另有 i18n 键族守卫盯着文案存在。**没验的是真机上的一次交错** —— 需要开两个客户端并发写同一份清单，记录在此，不冒充已验证。

---


## 2.15.2

**主题：检查点聚合的读路径没接上仓库自己的形状闸门 —— 顺手把它对外说的口径也补齐。**

版本判定：2.15.2（PATCH）｜理由：修一处安全/健壮性缺陷（新读入口绕过 `inspectMemoryEntry` + `readVerified`，体积在读完之后才判），不新增能力面；`memory.checkpoints` 的结果多一个可选字段 `skipped` 属于同一件事的收尾｜运行时源文件 2（`lib/memory/scan.js`、`lib/typert.host.js`）+ 客户端 2（`client/79-todo-board.js`、`client/55-i18n-memory.js`）+ 产物重建｜一版一件事：「同一个洞别在第二个入口重开」

### 行为变更

- **`<状态根>/tasks/<id>/WORKING.md` 现在要过与其它记忆文件同一套读闸门**：先 `inspectMemoryEntry`（`lstat` 判符号链接 / 目录联接 / 是否普通文件，并按**字节**判体积），再 `readVerified`（按句柄身份复核，防止检查与读取之间被换掉）。
  修之前的写法是裸 `readFile` 再比 `text.length` —— 链接能把任意文件读进面板，而且 `length` 是 UTF-16 码元、不是字节（中文差三倍）。
- **读不出来的任务会被说出来，而不是静默跳过**：结果里新增可选 `skipped` 计数，非 ENOENT 的失败还进 `warnLog`；面板明写「有 N 个任务读不出检查点，已跳过」。
- **`truncated` 现在同时表达两种截断**：任务数超上限、或某个任务的「未完成」超过 20 条。面板对应显示「还有未列出的任务或条目」。

### 不变

- 只读语义、上限（12 个任务 / 每任务 20 条 / 256 KB 单文件）、`tasks/` 不存在时返回空列表，全部照旧。
- 记忆文件格式、注入与检索、其它 39 条 remote 不变。

### 新增测试

- `test/checkpoint-test.mjs` **166 条（+7）**：条目超 20 条时截断且 `truncated: true`、300 KB 的文件被跳过并计入 `skipped`、`WORKING.md` 是符号链接时不读（Windows 建不出链接时按平台跳过）、一切正常时不带 `skipped` 字段。
- `test/todo-board-render-test.mjs` **45 条（+2）**：宿主报截断 / 跳过时，界面上确实出现那两句提示。
- 全量：**5470 passed / 0 failed**。

---


## 2.15.1

**主题：真机上看到的四处显示口径与一处误触风险 —— 都出在待办看板那一屏。**

版本判定：2.15.1（PATCH）｜理由：没有新能力、没有新 remote、记忆格式与注入不变；改的是计数口径、两处文案/数字呈现，外加给一个不可逆动作补两道确认。**一处行为修正是计数**（下面第一条），其余三处是呈现层｜运行时源文件 0（`lib/` 一行未动）+ 客户端 2（`client/55-i18n-memory.js`、`client/79-todo-board.js`）+ 产物重建｜一版一件事：「同一屏的四处错觉」

### 行为变更

- **「长期约束」不再算进「N 条未完成」**。那一节的标题自己写着「不是待办」，而 2.15.0 的真机截图里「30 条未完成」有 8 条来自约束 —— 数字骗人，也和标题冲突。已完成计数不受影响（待删除块里的条目本来就是已完成）。
  这是**口径修正**，不是新能力：`parseTodoList` 的 `open` 现在只累加普通待办节的条目。
- **「撤销 5 步」改成「撤销上限 5 步」**。原来的写法读起来像一个动作（"撤销五步"），实际说的是"历史留 5 步"。只改标签，行为不变。
- **待删除块不再显示「0 / 2」**。左边那个 0 永远是 0（块里全是已完成），占位反而让人以为"零条里两条"。现在直接显示条数。
- **「搬进流水」变成两步确认**：第一次点击只把按钮换成「确认搬进流水（N）」并出现「取消」，第二次点击才真正写盘。理由是这个动作**不可撤销**（流水那半撤不回来），而同样不可撤销的「清空全部」至少还能撤销 —— 更狠的那个反而更安静，不该一次误触就完成。

### 不变

- 记忆文件格式、frontmatter、注入与检索、remote 方法集（仍是 40 条）、`settings.json` 的键全部照旧。
- 确认只加在前端：`onArchive` 的两次写盘顺序（先流水后清单）、去重与失败回执都没动。

### 新增测试

- `test/todo-board-test.mjs` 113 条：四条计数断言按新口径更新（并写明「约束不算未完成」）。
- `test/todo-board-render-test.mjs` **43 条（+5）**：第一次点击**不写盘**、确认按钮与「取消」出现、标签是「撤销上限」、统计条把约束排除。
- 全量：**5461 passed / 0 failed**。

### 实测

- 2.15.0 在桌面版真机上跑过一轮：五项都在位；检查点区块因为状态根下根本没有 `tasks/` 目录而没有出现（按设计），另用一份临时探针检查点直接跑 `scanCheckpointOpen` 验证了聚合路径（返回 `{ok:true, tasks:[{taskId:'__probe',…,items:['探针条目甲','探针条目乙']}]}`），探针看完即删。

---


## 2.15.0

**主题：待办看板收尾 —— 原 2.13 那五项（筛选、撤销步数、组展开记忆、搬进流水、跨文件聚合）。**

版本判定：2.15.0（MINOR）｜理由：新增对外可见的能力面（一个只读 remote + 一个写动作 + 三项界面选项），而**记忆文件格式、frontmatter、注入与检索行为全部不变**｜运行时源文件 4（`lib/index.js`、`lib/typert.host.js`、`lib/memory/scan.js` 新增 `scanCheckpointOpen`、`lib/memory/checkpoint.js` 只把两个已有内部函数导出）+ 客户端 4（`client/30-descriptors.js`、`client/40-styles.js`、`client/55-i18n-memory.js`、`client/79-todo-board.js`）+ 产物重建｜一版一件事：「看板从能勾能改，变成能收尾」

### 行为变更

- **筛选「未完成 / 全部」，默认只看未完成**：普通组里遗留的 `- [x]` 行（2.11.1 之前的老写法）默认不显示，点「全部」才出现。**待删除块不受筛选影响** —— 它是待清空的队列，藏起来就没法清空、也没法留档。筛选**不跨页面记住**：每次打开页签都回到「未完成」，避免「上次点了全部」变成永久视图。
- **撤销 / 重做 3–5 步可配，默认 5**（2.11.0 是两步）。步数在页签第二行的选择器里改；**偏好存 `localStorage`，撤销栈本身仍只在内存里**（关页面即失效）—— 这条没变，也不会变：历史快照落盘就得管冲突与清理，那是另一件事的代价。
- **记住哪几组是展开的**：按节标题存进 `localStorage`，下次打开同一页签还是那几组开着。**「全部展开 / 收起」是例外**：它是一次性动作，不写偏好（否则点一次就永远全展开）。
- **「搬进流水」按钮**（待删除块头上，与「清空全部」并列）：把「已完成，待删除」里的条目写进 `session-log.md`，再从清单里删掉那几行。
  - **顺序是刻意的**：先追加流水、再删清单行。反过来的话第二步失败就真丢条目；这样失败最多留一份重复，而重复由**正文去重**挡住 —— 所以「写了一半」之后重试是安全的（提示里也这么写）。
  - **正文照抄**，不概括：命令、路径、数字逐字保留。
  - **这一步不可撤销**（流水那半撤不回来），所以搬完会**清空撤销栈** —— 留个「撤销」按钮只骗人。
  - 清单被别处改过时（`stale_revision`）：流水照写、清单那几行**不删**，并明说「刷新后再点一次，重复会被跳过」。
- **「检查点里的未完成（只读）」**：把 `<状态根>/tasks/<id>/WORKING.md` 的「未完成」节并到清单上方。**只显示、不合并写入** —— 那些文件有自己的 `revision` 与写协议（`writeCheckpoint`），看板不是它们的作者。读不出骨架的检查点**不显示**（与 `readCheckpoint` 同一条判据），读不了的目录跳过、不拖垮整块。
- **新 remote `memory/checkpoints`**（只读、无入参，状态根不接受界面传入）。老宿主没有这个方法 → 那块整个不出现，不是显示一个空壳。

### 不变

- 记忆文件格式、frontmatter、检索与注入行为、注入预算、`settings.json` 的键、其余 39 条 remote 全部照旧。
- 看板仍是**行级手术**：frontmatter、引用块、空行、别的节一个字节都不动；文件仍是唯一真相（AI 直接改它，看板 4 秒内跟上）。
- 开关仍是热的（拨了立刻生效，不重启）。

### 新增测试

- `test/todo-board-test.mjs` 113 条（+34）：撤销步数归一（含 `null` / 小数 / 字符串）、筛选口径（待删除块不被藏）、展开偏好解析与往返、留档段落逐字照抄、去重（同批重复与「流水里已有」）、只在尾部追加、CRLF 不混换行。
- `test/todo-board-render-test.mjs` **新增 38 条**：直接把真实分片拼进 vm 渲染整个页签，断言**按钮在不在、点了有没有反应、写没写对文件**（筛选默认态、3/4/5 选项、组展开偏好只写一组、「全部展开」不写偏好、搬进流水恰好两次写盘且顺序与 revision 正确、检查点条目没有勾选框）。
- `test/checkpoint-test.mjs` 159 条（+12）：聚合扫描的六种形状（正常 / 全占位符 / 坏文件 / 没有 WORKING.md / 非法 id 目录 / 没有 tasks 目录）。
- 全量：**5456 passed / 0 failed**。

### 实测

- **界面快照三屏 hash 变了，原因已定位**：`client-snapshots` 连样式表一起算哈希，这一版给待办看板加了若干 `smem-todo-*` 类。**渲染树本身逐字节没变** —— 判据是把 `client/40-styles.js` 单独回滚再跑一遍，三屏哈希立刻回到基线；确认后才 `--update` 重生成。
- **测试量具修了两处真缺陷**（都在 `test/_client-vm-harness.mjs`，只影响测试，不影响产物）：① `useMemo` / `useCallback` 原来「直接返回入参」，导致依赖它的 effect 每次渲染都重跑、`settle` 永不收敛；② hook 状态按**全局序号**存，某个兄弟组件多渲染几行就会让后面所有组件的 state 整体平移 —— 现在按「组件路径 + 组件内局部序号」存，与 React 的语义一致。两条都是「量具自己造假」的老形态，记在这里免得下次又当成被测代码的 bug。

### 代价与已知限制

- `lib/index.js` **992 / 1000 行**、`lib/typert.host.js` **1150 / 1160 行**。**下一次加 remote 必须先拆模块，不许再抬线**（D47 已经写过一次「下次撞线先想能不能客户端派生」，这一版把它用尽了）。
- 「搬进流水」是两次独立写盘，不构成事务：极端情况下流水写成功、清单写失败，会留一份重复（去重挡住症状，但用户得再看一眼回执）。
- 撤销栈仍只在内存：页面一刷新就清空，这是设计（不是缺口）。

---


## 2.14.0

**主题：记忆治理 —— 归档件名收短、孤儿归档件看得见、索引瘦身有提案（外加一个只在失败分支才炸的作用域 bug）。**

版本判定：2.14.0（MINOR）｜理由：新增两类对外可见的审计结果（`orphans` / `indexProposals`）+ 归档命名格式变化（升级者看得见）｜运行时源文件 10 个（`lib/autodream/audit.js`、`lib/memory/frontmatter.js`、`lib/memory/trim-plan.js`、`lib/shared/hash.js`（新）、`lib/typert.host.js`、`client/05`、`client/10`、`client/50`、`client/56`、`client/70`）｜版本号跳过 2.13：维护者 2026-11-19 拍板先做治理，看板打磨（原 2.13 那五项）并进后续版本，见 `docs/roadmap.md`。

### 行为变更

- **归档件名变短了**：`<原名>-<slug>-<YYYYMMDD>` 里的 slug 从 40 个字符收到 **16**，尾部多 4 位**正文指纹**，例：`project_coursework-submissions-一、数图实验四-20261115-9f3a.md`。
  为什么要指纹：归档侧撞名是**硬拒绝**（不覆盖、不改名、不加序号），slug 一短，「同一天 + 同一前缀 + 截断后同标题」就会假撞 —— 一次整理直接跑不动。加了正文指纹后只有「正文真重复」才撞，那本来就该拒。指纹取正文（剥掉 frontmatter）：同一段内容归档两次时 `archived_at` / `name` 都不同，全文比对永远不相等。
  **老归档件不迁移、不重命名**：库里本来就有三种命名并存，任何逻辑都按 `archived_from` / 指针行判，不按名字形状判。
- **体检多了两类提示，都不计入「问题」**（徽标不会因此变红）：
  - **孤儿归档件**：`源件已不在`（切片所属的那条记忆没了，也没人指着它）与 `内容完全相同`（整理时留了两份）。
  - **索引瘦身提案**：悬空条目指到**行号**、超长行给出行号 + 字数 + 开头预览。`MEMORY.md` 仍然**只报不改** —— 它是每轮注入的入口，而插件没有任何自动备份。
- **「没有任何引用的归档件」只出数字，不出清单**：真实库 126 份归档里 102 份无人引用（81%），那是归档的正常状态（归档＝静默失效可回退）。面板上以「档案馆 126 条（被活动记忆引用 52 条）」给你一个体感 —— 这个数字把 `[[双链]]` 与 trim 留下的**指针行**（`archive/<名字>`）都算作引用。
- **补上两个哑巴分类**：`索引有多份变体` 与 `超线体积` 原先**进了 problems 却没有渲染位置**，于是「问题 N」徽标亮着、下面一行都没有。现在各自成节；面板万一遇到「有数但一条都渲染不出来」也会留一行兜底说明，不再留白。
- **体检面板的提示块标题带条数**（`指向已归档（提示，不计入问题） · 3 条`）—— 这就是界面快照 audit 屏变化的原因。
- **「复制修复提示词」在只有提案、没有硬问题时也会出现**：否则治理发现的东西永远走不到这颗按钮上。提示词的 A 段随之分开写 —— 有硬问题时是「按下面的清单修」，只有提案时是「**只报不改**，没有我点头之前一个文件都别动」。
- **修掉一个只在失败分支才炸的作用域 bug**：`detail()` 原声明在星图那个 IIFE 里，而「自动整理」面板的错误分支也在调它 —— 任何 remote 调用失败都会抛 `ReferenceError`。界面不白屏、688 条渲染断言全绿，只是「本该显示错误详情的地方换成了另一条错误」。

### 不变

- `problems` 仍然是**唯一**的健康数字：孤儿归档件与索引提案都不进去（掺进去它立刻恒大于 0，之后没人再看它）。
- 没有一键修补：归档件该恢复还是删、索引哪一行该动，都由你定；面板只报告。
- 索引的写路径一条没动（保护名单、revision 守卫、`writeRaw`），本次不写 `MEMORY.md`。
- `trim-archive.js` 的写盘协议不变：仍然是排他落盘、撞名即拒，没有序号重试。
- 所有新字段在 typert 契约里都是 `optional` —— 旧宿主 / 旧运行记录回放照样能过。

### 新增测试

- **新套件 `test/governance-test.mjs`（29 条）**：孤儿两类与反向对照（源件还在 / 只靠指针行引用 / 内容差一个空格 / 同一对里只报一份）、`archiveReferenced` 两条引用通道、索引提案的行号与字数、`formatAudit` 两节、typert strict 保留与 optional 兼容、干净目录零误报。
- `test/trim-plan-test.mjs`（94 → 96）：新名字格式、`slug ≤ 16`、指针行文案；**第 11 组**是 `shared/hash.js` 的参考向量 + 属性断言 —— 200 条只差末字的近似文本必须给出 200 个不同指纹，并带反向对照（取高 4 位时只有 162 个）。
- `test/client-scope-test.mjs`（37 → 43）：第 7 组按**作用域**守「工厂分片不许引用 IIFE 独有名字」，剥注释与字符串、排除内层遮蔽与对象键名，带两条反向对照。
- `test/client-render-test.mjs`（608 → 624）：8h 用真失败分支（`getSettings` reject）证明错误详情进得了界面；8i 验「没问题也要露出来」（含只有提案时那颗按钮在）；8j 验补齐的两个分类。
- `test/health-prompt-test.mjs`（54 → 67）：4b 验「只有提案」那一段的开场白、口径与行号，并钉住「改索引前先落 .bak」。
- `test/trim-archive-test.mjs`（76 → 82）：落盘名与正文指纹一致、撞名仍是 `exists`。

### 实测

- **真实记忆库实跑**（本机真实库：118 个记忆 / 索引 119 条 / 档案馆 126 份）：`problems 0`；`archiveReferenced 52`；**孤儿 4 对内容完全重复**（`project_geo-sft-a`、`project_geo-sft-8b`、`project_model-providers`、`reference_llm-free-channels` 各自的 `.20261117` 副本）；**索引提案 1 条**（第 113 行 254 字）。
- **判据不是恒真**：把产物里的 `detail` 改名后，`client-render-test` 8h 当场崩（unhandled `ReferenceError`）；把 `fnv1aHex` 改回取高 4 位，`trim-plan-test` 第 11 组报 162/200。
- 全量 `npm test`：**5373 passed, 0 failed**（基线 2.12.1 是 5282）。

---

## 2.12.1

**主题：初始记忆卡片从「文件列表」挪到「实验性」页签顶部 —— 一次性上手材料不占每天读记忆的那一屏。**

版本判定：2.12.1（PATCH）｜理由：不改能力、不加对外面（同一条 remote / 同一套设置 / 同一段正文），只改一张卡挂在哪个页签 ｜运行时源文件 2 个（`client/70`、`client/72`，净变动约 15 行）｜护栏内。

### 行为变更

- **入口换了**：设置 → 记忆管理 → **实验性** → 最上面那张「初始记忆」卡。文件列表恢复原样（卡片撤走、`FilesView` 回到「只吃 props 的纯渲染」，不再认识这张卡）。
- 卡片自身行为一条没动：空库展开 / 老库收起、复制后弹「下一步在你手里」、复制失败摊出来手抄、下载 `.md`、零写盘。
- 装配层把卡片放进实验性那一屏（`client/70-memory-panel.js` 的 lab 分支），与 2.6.0 的提示词弹窗、2.11.0 的待办看板同属「装配层决定位置」的做法。

### 不变

- 提示词正文、随包技能第十二节、i18n、零写盘、零 remote、零设置项、`settings.json` 全部不变。
- 注入 / 检索 / 体积治理 / 索引 / 冲突 / 待办看板一行未动。

### 新增测试

- `client-render-test` 第 28 组改成「先点『实验性』页签再看卡」，并加两条**反向对照**：文件列表那一屏没有这张卡（空库 / 老库各一条）。全组 21 条。

### 实测

- 全量 93 套件 **5282 passed / 0 failed**；CI ubuntu × Node 18/20/24 全绿。
- 隔离 `DSH_HOME` + profile `smtest` 装本版 tgz，Playwright 走实验性页签上的全流程（剪贴板逐字节、下载 `.md` 逐字节、老库收起、零 console error）。
- 界面快照三屏哈希都变（内联 CSS 参与序列化），其中**文件列表是 DOM 真变**（卡片撤走）；README 展示图一并重出。
## 2.12.0

**主题：初始记忆改成「一段提示词」—— 插件一个记忆文件都不写，动笔的交给会话里的 agent。**

原计划（roadmap 里的 2.11.2）是安装后按需往记忆目录写 3–5 份默认记忆，挂在实验开关后面、只新增不覆盖、带撤销。当天推翻：写盘就把「会不会覆盖用户已有记忆」变成一个必须防的风险（状态文件 + revision 守卫 + 撤销栈），而随包技能 `skills/sage-mem/SKILL.md` 早就把机制讲透了 —— 再写一份正文就是第二份真相。现在改成：给一份可执行的清单，用户复制走、粘给 agent。

版本判定：2.12.0（MINOR）｜理由：新增用户可感知的新面（文件列表顶部的初始记忆卡片 + 复制 / 下载两个动作）｜运行时源文件 6 个（`client/` 5 + 构建清单 1）/ 有效改动约 320 行。护栏是 ≤5 文件 / ≤400 行 —— **行数在栏内，文件数多一个**，理由是提示词正文（`66`）与卡片渲染（`67`）按「纯逻辑 / 界面」分成两片：合成一个文件就同时踩掉单一真相源与可测性（正文要能脱离 React 直接断言）。

### 行为变更

- **新增「初始记忆」卡片**：设置 → 记忆管理 → 文件列表顶部。空库默认展开，已有记忆的库默认收起（一行入口，点「展开」看正文）。
- **复制提示词**：一键写进剪贴板，随后弹一句提醒 —— 下一棒在用户手里（粘到会话里发给 agent）。剪贴板被拒时**摊出全文手抄**（沿用 2.6.0 那套兜底），绝不静默失败。
- **下载 .md**：同样的正文存成 `sage-mem-initial-memory.md`；浏览器不支持下载时退回复制兜底。
- **提示词要求 agent 做的六件事**：先读随包技能；**已有文件一律只做增量、拿不准就问**；建 `MEMORY.md` 索引（四类分区、一行一条）；建 `session-log.md` 流水（固定时间标题格式）；建三条起步记忆（记忆纪律 / 库结构 / 收尾动作）；收尾列清单并说明每条为什么「推得出来就不存」。
- **提示词里不许有的东西**（有断言盯着）：个人信息、版本号、`SAGE_MEM_*` 环境变量、frontmatter 字段表（那是技能的活）。
- `skills/sage-mem/SKILL.md` 新增第十二节：这张卡在哪、它不写盘、收到这段提示词的 agent 该按什么顺序做。

### 不变

- **零写盘**：插件从不创建 / 覆盖 / 删除记忆文件 —— 这一版没有任何写入口、没有状态文件、没有撤销栈，也没有新增 remote 或设置项（`settings.json` 不需要迁移）。
- 注入、检索、段落检索、体积软线、索引线、`baseline` 排序、待办看板、60 KB 会话预算**全部不变**。
- 界面其它屏与 2.11.1 逐像素相同（唯一的视觉变化是文件列表顶部这张卡）。

### 新增测试

- `test/initial-guide-test.mjs`（37 条）：出口形状 / 纯函数 / 17 条必写要点逐条在场 / **反向对照**（删掉防覆盖那句、混进 CRLF、混进真名、混进版本号各一条必红）/ 7 条禁止项。
- `test/client-render-test.mjs` 第 28 组（17 条）：空库展开、老库收起、复制内容与界面逐字节相同、提醒弹窗在根层、剪贴板被拒不谎报、下载不可用不静默、**整个过程零写调用**。
- `test/suite-registry-test.mjs` 自动覆盖新套件登记。

### 实测

- 全量 93 套件：**5280 passed / 0 failed**（本地 Windows / Node 24）；CI ubuntu × Node 18/20/24 见 Actions。
- **真机（隔离 `DSH_HOME` + profile `smtest`，装本版 tgz）**：Playwright（headless msedge）走完全流程 16/16 ——
  卡片出现 / 空库默认展开 / 正文四十来行 / 复制后剪贴板内容与界面正文一致（浏览器会把换行写成 CRLF，归一后逐字节相同）/
  提醒弹窗在根层居中 / 「知道了」关闭 / 下载的 `.md` 与正文逐字节相同 / 收起与展开 / 往记忆目录放一条记忆后卡片默认收起 /
  页面零 `console.error`。
- **README 展示图重出**（`npm run images`）：旧图停在 2.9.0 之前 —— 连「实验性」页签都没有，
  属于「界面改了图静默变旧」的典型。重出后 12 张图同步到本版；新增 `docs/images/initial-guide.png`
  （卡片特写，取自真机截图）。
- **量具 bug 顺手修掉**：`client-render-test` 的迷你 React 原先用**全局序号**存 hook 状态 —— 任何一个组件多一个 `useState`，后面所有组件的状态就整体错位。本次实测形态：Section 加一个 `useState` 后，星图把别的状态当成 `data`，报 `cannot read properties of undefined (reading 'filter')`。现在键是「组件路径 + 组件内序号」，与真实 React 一致。
- 界面快照：三屏哈希都变了，但**只有「文件列表」是 DOM 真变**（顶部多了这张卡）。
  「自动做梦 · 设置」与「体检」两屏**结构一个字节没动** —— 它们的哈希也变，是因为快照序列化把
  内联 CSS 一并算进去（新增的 `.smem-guide*` 四条规则）。`test/fixtures/client-snapshots.json`
  按 `--update` 重生成，这份说明就是那次重生成的理由。
> **关于 2.11.0（2026-12-06 补记）**：这个版本号在正文里有 4 处引用，却没有独立小节、也没有 tag（tag 从 `v2.10.2` 直接跳到 `v2.11.1`）。它的**行为本身是有交代的** —— 下一节开头那句「2.11.0 的勾选只是给那一行加 `[x]`」说的就是它。缺的是独立小节与发行说明；当时为什么这么发（试发后撤销？直接并入 2.11.1？）没有留下记录，按现有材料无法判定，**不猜**。
> 读引用 `2.11.0` 的地方，实际行为以 2.11.1 节开头那段描述为准。
>
> 同类缺口还有 `1.8.1`：`1.8.0` → `1.8.2` 直连，同样没有小节、没有 tag、也没有说明。

## 2.11.1

**主题：待办看板的「勾选」从加标记改成搬家 —— 完成项搬进「已完成，待删除」块，等 agent 搬进流水再删。**

2.11.0 的勾选只是给那一行加 `[x]`：完成项留在原组里，原组越读越长，而「已完成」这件事反而没有可见的落点。这一版把完成项搬到一个显式的队列里 —— **谁的活谁做**：看板负责搬家，agent 负责在收尾时把「待删除」搬进 `session-log.md` 再从清单里删掉（写进了 `skills/sage-mem/SKILL.md`，别的用户的 agent 也读得到）。

### 行为变更

- **勾选 = 搬家**：从原组删掉那一行，在「已完成，待删除」块末尾追加 `- [x] <原正文>`（正文不带原行首 `- `、也不带已有 `[x]`）。文件里还没有这一块时，第一次勾选在**文件末尾**追加 `\n## 已完成，待删除\n` 再写条目，其余字节不动。
- **取消完成 = 反向搬家**：从待删除块删掉，回到它原来所在组的末尾。「原来在哪一组」只记在内存里，不写进文件；记不住时（换过页面、手写进去的条目）退到第一个普通待办组的末尾，全篇没有普通组时退到文件末尾 —— 任何情况下都不丢条目。
- **待删除块可清**：每条卡片一个「删除」（只删那一行）；块标题右边一个「清空全部（N）」（删掉块内全部条目行，`## 标题` 留着接下一次勾选）。旧的「清理已完成」是全文件扫 `- [x]`，现在按块来。
- **撤销 / 重做改成两步栈**：顶部两个内联 SVG 图标按钮（撤销 = 向左绕回的弧形箭头，重做是它的镜像，不引图标库、不外链），栈空时置灰。任何新写入都清空重做栈；两者都只在内存里，关掉页面即失效。
- **旧写法照旧读得懂**：普通组里已有的 `- [x]` 条目仍被认成已完成，看板只是不再生产它 —— 再勾一次才会把它搬进待删除块。
- **待删除块不给「加一条」**：那一块只能由勾选搬进来，手写进去等于无来源的条目。
- 随本版一起进来的界面调整：所有组**默认收起**（先看见有几组、各组几条）、顶部加「全部展开 / 全部收起」、加一个只过滤显示的搜索框（匹配的组强制展开）、统计条吸顶、看板根节点自己吃满高度并滚动（原来内容长到 1924px 被宿主的固定高度盒子裁掉，手指够不到下面）。

### 不变

- 注入、检索、段落检索、体积软线、索引线、`baseline` 排序、60 KB 会话预算**全部不变**；文件格式与既有 frontmatter 字段不变。
- `remote` 方法集**一条都没加**；host 侧 `experimental.todoBoard` 的定义与 `live: true`（热开关、不用重启）不变，`settings.json` 不需要迁移。
- 新增 / 编辑仍只动那一行；并发仍只重读、不覆盖（`stale_revision`）；陈旧宿主的降级写入提示不变。
- 看板仍**不代写留档**：`session-log.md` 一个字都不碰，搬流水是 agent 的活。

### 新增测试

- `test/todo-board-test.mjs` 42 → **80 条**：新增「搬家后除删掉那一行 + 文件末尾新建块外逐字节不变」「已有块时追加到块末尾且不建第二个块」「`[x]` 条目搬家时剥掉旧前缀」「没有块时自动建块」「CRLF 文件新建的行也带 `\r`」「反向搬家回到原组末尾 / 记不住时的兜底 + 全篇只有待删除块时退到文件末尾」「清空全部只删块内条目、标题留着」「逐条删除只删那一行」「撤销栈深 = 2」「撤销 / 重做图标是内联 SVG 且互为镜像」；原有用例里「勾选只让第 N 行加 `[x]`」一条按新语义换掉。
- `test/fixtures/client-snapshots.json`：3 屏哈希**有意重生成**（`.smem-todo-group-done` / `.smem-todo-icon-btn` / `.smem-todo-del` 等新 CSS 注入进每一屏的序列化树，内容本身没有布局变化）。
- 合计：`npm test` **5224 passed / 0 failed**（92 个套件）。

### 实测

- 跑通：`npm run build:client`（23 个分片）、`node test/todo-board-test.mjs`（80 passed / 0 failed）、`node test/run.mjs`（5224 passed / 0 failed）、`node test/_client-snapshot.mjs --update` 后复核 6 passed / 0 failed、`npm pack` 产出 `sage-mem-2.11.1.tgz`。
- 逻辑层的证据在测试里：搬家、反向搬家、建块、清空、删除都是纯函数，输入输出逐字节比对。
- **界面层用 VM 渲染骨架真渲染了一遍**（假宿主 remote + 真 client 产物）：三组渲染出三张卡、待删除块带 `smem-todo-group-done`、顶部两个图标按钮在栈空时 `disabled` 且内含 `<svg>`、块标题右边有「清空全部（2）」；点第一条勾选框后**假宿主收到的写盘内容**是「原组少一行 + 待删除块末尾多 `- [x] **甲任务**…`」，frontmatter 未变；点撤销把内容写回原样、重做再搬回去；逐条删除只少一行；清空全部删条目、留 `## 标题`。
- **右侧栏真机这轮没复跑**（本轮不改 host 侧、也不动运行中的实例）：2.11.0 那一轮的隔离实例实测（拨开关 → 卡片 → 页签 → 勾选 → 撤销 → 关开关）仍是右侧栏载体的依据。


记忆里那份 `project_session-state.md`（跨会话代办清单）一直是给自己看的：模型每场都会读到它，人却要打开文件才知道还剩什么。这一版把它搬到右侧栏 —— 一个页签、一组分组卡片、勾得动、改得了，**默认关闭**，开关在设置页「实验性」里。

**它不新建任何存储**：文件仍是唯一真相。看板只做行级手术（勾选 = 行首加 `[x]`，新增 / 编辑 / 清理只改那几行），其余字节 —— frontmatter、引用块、空行、别的节 —— 原样带走。所以你（或 AI）用任何编辑器改那个文件，看板 4 秒内自己跟上。

### 行为变更

- **新增实验性开关**：设置 → 记忆管理 → 实验性 → 「待办清单看板」。默认关闭；打开后右侧栏「开始」页多一张「待办清单」卡片，点开是一个页签。
- **开关是热的**：拨一下就生效，**不用重启 DSH**（与同一页上的 MMR 不同 —— 那个改的是注入选材，必须重启才换）。
- **勾选不删行**：完成 = 行首加 `[x]`，卡片保留、划掉显示，可随时取消；想干净时按「清理已完成（N）」一次性删掉那些行。留档仍由收尾时写 `session-log.md`，看板不代劳。
- **改动只碰一行**：新增落在该组最后一条的下面；编辑替换那一行正文（保留 `[x]`）；每一步都能「撤销」（只回退最近一次写入）。
- **并发只重读、不覆盖**：宿主发现盘上版本变了会回 `stale_revision`，看板提示「文件刚被别处改过，已重新加载；这次改动没保存」。
- **关闭开关不会留孤儿页签**：已经打开的页签留在原处，显示「待办看板已在实验性里关闭」与打开路径。

### 不变

- 注入、检索、段落检索、体积软线、索引线、`baseline` 排序、60 KB 会话预算**全部不变**；文件格式与既有 frontmatter 字段不变。
- `remote` 方法集**一条都没加**（复用 `memory/readFile` / `memory/writeFile` 与它们的 `expectedRevision`）；39 条 invocation 计数不变。
- 自动做梦、冲突面、整文件归档、回滚点、`trim` 系列工具全部不变。

### 新增测试

- `test/todo-board-test.mjs`（42 条）：解析（节 / 条目 / 缩进续行并入上一条 / `[x]` / 无 `##` 兜底 / CRLF / 空输入）与六种行级手术；关键断言是「勾选只让第 N 行变化」与「取消完成逐字节回到原状」。
- `panel-api-test.mjs` 第 9 组（16 条）：默认关、写盘、`restartRequired === false`、越界 / 类型 / 未知键拒绝、typert result 与 patch 两侧都保留 `todoBoard`。
- `test/fixtures/client-snapshots.json`：3 屏哈希**有意重生成**（新 CSS 注入进每一屏的序列化树，内容本身没有布局变化）。

### 实测

web profile 隔离实例（官方右侧栏，**没有** better-sidebar），走完一轮：拨开关（不刷新）→ 开始页出现「待办清单」卡片 → 点开出页签 → 勾选一条（文件只多一个 `[x]`）→ 新增一条（落在该组末尾）→ 行内编辑（整行替换）→ 撤销（回到上一步快照）→ 关掉开关（卡片消失、页签显示关闭态）。全程无刷新、无报错；测试前对文件做了逐字节备份，测完复原到同一 sha256。

### 升级提示

**不需要任何操作。** 装上新版后开关默认关闭，想看就拨一下。之前没动过 `settings.json` 的话，这一版只会在 `experimental` 段多一个 `todoBoard: 0`。

### 已知取舍

- 只认 `project_session-state.md` 一个文件（不聚合别处的待办、不扫检查点）。
- 不做拖拽排序、不做跨设备同步、不把完成项自动写进 `session-log.md`（需要读改写那份大文件，留给下一版）。
- 右侧栏很窄时是单列分组；容器宽到 680px 才自动分两列（容器查询，与窗口宽度无关）。

## 2.10.2

**主题：把体积软线从 8 KB / 16 KB 抬到 16 KB / 40 KB，并更正 2.10.1 写错的一处依据。**

版本判定：2.10.2（PATCH 位｜只调两个常量与文案，能力面与行为语义零改动）｜理由：改的是 `lib/shared/limits.js` 里两个常量（`TRIM_WARN_BYTES` 8 → 16 KB、`TRIM_FORCE_BYTES` 16 → 40 KB）与对外文字，没有新增能力面、没有新增配置项与环境变量，也没有数据格式或 `remote` 契约变化 —— 升级后观察到的唯一差别是「提醒来得晚」｜运行时源文件 8（`lib/shared/limits.js` 改的是两个常量；其余 7 个只改注释与文案 —— `lib/memory/{size-policy,write-protocol}.js`、`lib/autodream/{audit,prompt,report,size-tools}.js`、`lib/typert.host.js`，其中审计段标题、人读报告标题、自动做梦提示词与 `archive_segment` 的工具描述里的数字随之更新）+ 对外文档与技能 6 份（`README.md`、`README.en.md`、`CHANGELOG.md`、`.release-notes.md`、`skills/sage-mem/SKILL.md`、`docs/size-governance-contract.md`）+ 测试 4 份（3 份边界与夹具 + 1 份新增守卫）｜一版一件事：「把提醒从噪音改回提醒，并把上一版写错的依据改对」

### 行为变更

- 提醒线 8 KB → **16 KB**、强制线 16 KB → **40 KB**（唯一定义处仍是 `lib/shared/limits.js`；索引 240 字符 / 24 KB、512 KB 硬顶不变）。判级口径不变：`≥ 40 KB` 为 force（计入「库健康」problems）、`≥ 16 KB` 为 warn（只提示），`session-log.md` 与保护名单里的文件永远 skip。
- **依据更正**：2.10.1 的说明写过「注入只读前 1500 字，所以大文件的后段对未来的自己静默失效」。这句只在两处成立 —— `baseline` 条目（不吃段落替换，仍读开头并受单条字数上限截断，契约 2.12 标「尽力」），以及某次注入只命中摘要、没命中正文时（那时给的是文件开头）。真实机制是普通条目**按 600 字块选段注入**（`lib/memory/chunks.js` → `lib/recall/select.js` → `lib/recall/compose.js`），一条大文件里相关的那段照样会被选中 —— **体积不影响命中**。体积影响的是另外三笔：读全文时模型要一次吞下整份（`read_memory` 没有分页）、自动做梦一轮要通读的超线条目越多越贵、条目越长裁段与压缩的编辑风险越大；此外「越长越可能是没整理过的堆积」本身是个值得处理的信号。抬线到 16 / 40 KB 也是同一个判断：8 KB 时一条正常的长条目几乎每次写入都在提醒，那是噪音。
- 其他所有判定口径、工具（`trim_memory` / `archive_segment`）、审计字段（`oversize` / `indexOversize`）、`trim` 声明结构**全部不变** —— 本版只是这两个数字与随之而来的文案。

### 不变

- **检索与注入**：相关度打分、段落检索（600 字块）、IDF 证据门、5 项上限、`baseline` 排序、单场会话 60 KB 预算与「软上限」语义全部不变。本版对注入行为零影响。
- **文件格式与既有 frontmatter 字段**、锁表、访问台账、冲突队列与裁决、整文件归档、回滚点与回滚行为全部不变；`remote` 方法集不变（只增字段的规则照旧）。
- **索引线**（`MEMORY.md` 单行 240 字符 / 整份 24 KB，整份过半即 12 KB 开始提醒）与 512 KB 硬顶、保留名 4 MB 上限、流水与保护名单的 skip 语义全部不变。
- **告警行为**：越提醒线仍只在写入日志与 `read_memory` 回执里留一行，**绝不拒写**；到强制线仍只计入 problems，由自动做梦在那一趟处置。
- **没有新增环境变量**，阈值仍不是设置项（理由同 2.10.1：三档都要接 `pending → restartRequired → 两级 schema`）。

### 新增测试

- `test/size-policy-test.mjs` / `test/autodream-size-test.mjs` / `test/memory-tools-test.mjs` 的边界与夹具跟着新线走（16 KB / 40 KB 两个边界值本身算超，下方一个字节不算）。
- `test/structure-test.mjs` 新增第 5 组「纯逻辑层：判据与切分不许 import fs」守卫：`memory/size-policy.js` 与 `memory/trim-plan.js` 零 node 内建 import（`require` / 动态 `import` 的绕法一并拦，判之前先剥注释），反向对照确认真正写盘的 `memory/trim-archive.js` 仍可用 node 内建。
- 合计：`npm test` **5129 passed / 0 failed**（91 个套件；比 2.10.1 的 5121 净增 8 条 —— `structure-test` 新增 7 条守卫断言，`size-policy-test` 多一条「40960 → 40 KB」的格式化断言，其余套件条数不变）。

### 实测

- 全量 `node test/run.mjs`：91 个套件、**5129 passed / 0 failed**。
- 夹具在**新线下的分级**（防「只改数字不改夹具」这种自欺）：`test/autodream-size-test.mjs` 的提醒线条目实测 **24.2 KB** → `warn`、强制线条目 **42.8 KB** → `force`、保护名单条目 **43.9 KB** → `skip`；`test/memory-tools-test.mjs` 的超线夹具 **25.3 KB** → `warn`（回执多一行 `ℹ 这条 …，超过 16 KB 提醒线…`）。
- `node scripts/build-client.mjs`：`lib/client.js` 产物**逐字节未变**（本版没有任何界面文案改动，客户端快照无需重建）。
- 结构守卫：`lib/typert.host.js` 1113 行、`lib/autodream/tools.js` 1097 行，仍在 1120 上限内 —— 本版没有往这两个文件加行（数字只改在注释与文案里）。

---

## 2.10.1

**主题：记忆越写越大时，插件不再只是「提醒一句」—— 三条线、两条处置、三个执行面，超线必须当场二选一。**

> **版本号说明**：`2.10.0` 曾在 2026-11-14 做过一次内部试发并撤销。npm **不允许重发已撤销的版本号**（会回 `E400 Cannot publish over previously published version`），所以正式版编成 **2.10.1** —— 内容是本功能的完整版本（另含一次对外文字的脱敏修正）。

版本判定：2.10.1（PATCH 位；能力面属 MINOR，但 `2.10.0` 号已被占用）｜理由：新增对外能力面（主智能体的 `trim_memory`、自动做梦的 `archive_segment` 与「阶段 3.5」、设置页的「不参与整理的文件」勾选块、库健康的两类新审计），而**检索与注入行为零改动**（文件被裁后变短是唯一间接变化）｜运行时源文件 16（新增 `lib/memory/{size-policy,trim-plan,trim-archive}.js` 与 `lib/autodream/size-tools.js`；改 `lib/shared/{limits,codes}.js`、`lib/memory/{write-protocol,scan}.js`、`lib/tools/memory-tools.js`、`lib/assembly/tools-mount.js`、`lib/autodream/{tools,audit,report,prompt,util}.js`、`lib/typert.host.js`）+ 客户端 3（`65-tidy-scope.js` 新增、`60-autodream-panel.js`、`55-i18n-memory.js`）+ 构建清单 + 产物重建｜一版一件事：「超线记忆的处置变成流程里的必答题」

### 行为变更

- **三条线有了唯一定义处**（`lib/shared/limits.js`，别处只 import）：提醒 **8 KB** / 强制 **16 KB** / 索引 `MEMORY.md` 单行 **240 字符**与整份 **24 KB**（整份到一半、即 12 KB 开始提醒）。**索引只报不改**；`session-log.md` 是保留名，走「原样读写」那条路（上限 4 MB）—— 体积规则不催这两者。
- **两条处置，都必须留痕**：
  - **裁段归档**：旧段落搬进 `archive/<原名>-<片段>-<YYYYMMDD>.md`，frontmatter 带 `archived_at` / `archived_reason` / `archived_from` / `archived_slice`；**主文件在原位置留一行带关键词的指针**，其余正文一字不动。归档区不在检索面里 —— 指针里那几个关键词是以后找回细节的唯一线索。被裁段与剩余正文各需 ≥ 1 KB。
  - **压缩**：就地改短（结论前置、去重、删被推翻的），frontmatter 自动补 `compressed_at` / `compressed_reason` / `compressed_from_bytes`。
- **三个执行面，口径同一份**：
  - **主智能体**：新工具 `trim_memory(file, heading? | startLine/endLine, reason)` —— **会写盘、不可并发**（`isConcurrencySafe: false`，两个裁段并行会互相踩 revision）、**只裁不删**；`MEMORY.md` / `session-log.md` / 保护名单一律拒绝。`read_memory` 命中超线条目时回执多一行 `ℹ` 提示（说清多大、超了哪条线、下一步怎么做）。
  - **自动做梦**：提示词新增**「阶段 3.5 — 体积治理」**；新工具 `archive_segment`（只在「直接改写」模式挂给模型，内部只转调裁段归档）；整理声明新增**「裁剪与压缩」**一节（manifest 顶层键 `trim`，不塞进 `changes` / `archive.archived` —— 那两处会被 64 KB 裁剪与回滚当成动作记录）；跑完核对**「强制线条数有没有下降」**，没降记 `trim.deferred` 并在报告里点名；`write_memory` 写回缩水 ≥ 20% 时宿主**自动**补压缩留痕（模型记不住字段，漏了就等于没留痕）。
  - **人**：「库健康」多两类审计 —— `oversize`（≥ 8 KB 列出，**≥ 16 KB 计入问题**）与 `indexOversize`（**只报不改**，永不进 problems）；「自动整理 → 设置」里的**不参与整理的文件**勾选块（复用 `reserved` 名单，两个内置名不可取消，**保存后需重启 DSH 才生效**）。
- **裁段的安全写序（顺序即安全，不许换）**：锁表未知即拒 → 保留名 / 非条目名拒 → 读快照拿 revision → **在这份快照上重算**（防 TOCTOU）→ **先排他写归档件**（撞名即拒，不覆盖不改名）→ 再用 revision 守卫改主文件 → 改主文件失败就把归档件**移动**成 `archive/.retired-<stamp>-<hex>.md`（**不删**）→ **不摘索引、不写访问台账**（文件还在，且裁剪不改变「最近用过吗」这个事实）。
- 写入记忆越过软线时落一行「体积提醒」日志（**只提醒、绝不拒写**）；512 KB 硬顶照旧是唯一会拒写的那条线。
- **明确不做**：物理压缩（gz/zip，归档件保持 `.md`，可读可捞回）、自动删除、给 `session-log.md` 裁剪、「不进检索」开关、把阈值做成设置项。
- **两条已知边界，别指望不该有的东西**：① 主智能体用文件工具压缩时**没有拦截点** —— 压缩留痕只有自动做梦那条路是宿主自动补的，审计验不了手写那条；② **同一段在同一天裁第二次会报重名（`exists`）** —— 归档名带日期，换个标题再裁，或改用压缩。

### 不变

- **检索与注入**：相关度打分、IDF 证据门、5 项上限、`baseline` 排序、注入段名、单场会话 60 KB 预算与「软上限」语义**全部不变**。本版对注入行为零影响 —— 一条记忆被裁之后变短，是唯一的间接变化。
- 记忆文件格式、既有 frontmatter 字段、`remote` 方法集（只增字段）、锁表、访问台账、冲突队列与裁决、**整文件归档**（`archive_memory` / 自动归档）、回滚点与回滚行为**全部不变**。
- 512 KB 硬顶（保留名那条「原样读写」路径的 4 MB 上限）、索引「只报不改」都不变。
- 阈值不是配置项：**没有新增环境变量**，也没有体积线的设置界面（理由：三档都要接 `pending → restartRequired → 两级 schema`，而改线的频率极低；一处常量 + 断言更省、也更不容易分叉）。

### 新增测试

- `test/size-policy-test.mjs`（98 条）：三档判定与边界值（恰好 8 KB / 16 KB 时的档位）、索引长行与整份体积、`skip` 类目（流水 / 保护名单永不计入问题）、`sizeText` / `adviceText` 的措辞与非法输入。
- `test/trim-plan-test.mjs`（75 条）：六条不变量（frontmatter 必须留下、行号选择器不许碰 frontmatter、被裁段与剩余各 ≥ 1 KB、标题缺失 / 重名、归档名合法、指针只有一行）+ **往返还原**（把指针换回被裁段应还原原文件）。
- `test/trim-archive-test.mjs`（76 条）：完整写序 —— 成功路径的四个回执数字、撞名 `exists`、`stale_revision`（一个字节不写）、`lock_unknown`、保留名 / 非条目名拒绝、改主文件失败后的**退役不删**。
- `test/autodream-size-test.mjs`（89 条）：审计两数组与 `problems` 计数（只有 force 计入）、提示词含「阶段 3.5」、`trim` 声明渲染（含 `deferred`）、压缩留痕三个字段。
- `test/structure-test.mjs` 的单文件行数上限 **1100 → 1120**：`auditReportSchema` 新增的 `oversize` / `indexOversize` 是**传输契约**（`strict` 下不声明就被剥掉），必须与它所镜像的 payload 同文件，而 `lib/typert.host.js` 恰好顶满 1100 —— 这两行搬不走，所以放宽 20 行。理由写在 `test/structure-test.mjs:56` 的注释里。
- 合计：`npm test` **5121 passed / 0 failed** —— 四个新套件占 338 条（98 + 75 + 76 + 89），其余是既有套件的既有断言。

### 实测

- `npm test`：**5121 passed / 0 failed**（本机 Windows，Node 24；`node test/run.mjs` 退出码 0）。
- 四个新套件单独跑：98 / 75 / 76 / 89，各自 0 failed。
- `node test/release-test.mjs` 24 / 0、`node test/doc-consistency-test.mjs` 55 / 0、`node test/client-exec-test.mjs` 61 / 0（版本三处一致、双语 README 结构一致）。
- **已知未验证（别当绿灯）**：
  - **宿主 fs 真机路径**：`trim_memory` 经宿主工具服务注册之后的**真机**调用（真 DSH 实例里点一次裁剪）没有跑过；本版的证据是纯函数断言 + 本地临时目录上的写序断言，不是「真机已裁」。
  - **跨进程并发**：写序只保证**进程内**串行（外加 revision 守卫挡住「中途被别人改过」）。两个 DSH 实例同时裁同一条记忆没测过 —— 与既有的「多个实例共用同一个记忆目录不保证安全」是同一条边界。
  - **文件级回滚不清理归档件**：自动做梦回滚恢复的是记忆目录里的活条目，**`archive/` 下的归档件与退役件不在回滚范围内** —— 回滚之后主文件回到原样，但 `archive/` 里会多出那一份，需要人工捞回或清理。

---

## 2.9.0

**主题：注入名额被同族记忆挤占 —— 给一个解法，但默认不替你打开。**

版本判定：2.9.0（MINOR）｜理由：新增对外能力面（第五个页签 + 新配置段 `experimental`），而**默认行为与 2.8.0 逐字节相同**（有断言钉住）｜运行时源文件 8（`lib/memory/{ngram,mmr,experimental}.js` 新增、`retrieval.js` / `select.js` / `settings.js` / `index.js` / `typert.host.js` 改）+ 客户端 4（`64-lab-settings.js` 新增、`70-memory-panel.js` / `55-i18n-memory.js` / 构建清单）+ 产物重建｜一版一件事：「MMR 去重（实验性）」

### 行为变更

- 记忆管理面板顶部多第五个页签**「实验性」**，排在「库健康」之后。里面是一个开关（MMR 去重）+ 强度（0–100，默认 70）+ 前后生效值 + 重启提示 + 三条声明。
- **默认关闭**。不碰这个页签时，注入行为与 2.8.0 完全一致：`selectRelevant` 走的就是那行 `slice(0, k)`。
- 打开后它只改「挑哪几条」：相关度打分、IDF 证据门、5 项上限、baseline 排序、文件内容全部不变；候选不够名额时原样返回；`baseline` 条目不参与重排。
- `settings.json` 多一个 `experimental` 段（`{ "mmr": 0–100 }`），也可用 `SAGE_MEM_MMR`。生效值在模块加载时固化，**改完要重启 DSH**。
- 旧宿主（不认识这个字段）不会因此报错：客户端读不到就显示「宿主没有提供设置接口」。

### 不变

- 记忆文件与 frontmatter 格式、检索打分与门槛、注入上限 5 项、`remote` 方法集（只增字段）、`ui.entry` 的迁移规则、归档 / 做梦 / 冲突全部不变。
- typert manifest 只加字段，未改任何既有形状；`client/30-descriptors.js` 不用动（宽松 objCodec）。

### 新增测试

- `test/mmr-test.mjs`（42 条）：三条护栏 / 退化输入 / 平分时的确定性 / `selectRecall` 里 baseline 不受影响。
- `test/panel-api-test.mjs` 第 8 组（15 条）：默认关、落盘位置、待生效 vs 已生效、五类非法值拒绝且不写盘、typert 两侧 schema（含「未知键是被剥掉而不是被拒」这条语义表白）。
- `test/client-render-test.mjs`：页签断言四 → 五（中英各一处 + `role=tab` 计数）；快照基线重生成（files-list / audit 两屏因页签栏变化，autodream-settings 未变）。

### 实测（离线，`node scripts/eval-mmr.mjs [--no-gate]`）

| 口径 | 触发（候选 > 名额） | 目标命中 | 重复度 dup | 误注入 |
| --- | --- | --- | --- | --- |
| 金标 34 份 / 103 题（生产口径） | **0/103** | 52/94 | 0.147 | 19 |
| 金标（压力口径，证据门关） | 19/103 | 59/94（不变） | 0.111 → 0.106 | 33 → **41** |
| 真实库 126 份抽样 22 问 | 6/22 | — | — | — |

一句话：**金标测不出收益，压力口径下它还会把噪音抬进名额；但真实库里有 27% 的问句会触发。** 所以默认关、单开一页、把代价写在界面上。

### 已知未做

- 没有给「同族记忆」定义去重后的质量指标（现在只有 dup 与 needed 两个代理量）。
- 没有做 MMR 的自动调参：λ 默认 70 是从参考实现借的起点，不是我们语料上量出来的最优。

---

## 2.8.0

**主题：`settings.memory.starmap` 子槽真的渲染了 —— 1.8.0 声明的那扇门，到这一版才真的能走进去。**

版本判定：2.8.0（MINOR）｜理由：**对外能力面新增** —— 第三方注入的视图第一次真的可见（1.8.0 起只声明、不渲染）；这不是修 bug 的补丁位，而是把一个已经承诺出去的挂载点兑现。记忆格式、frontmatter、remote 方法集、typert 契约、注入行为、配置键全不变｜运行时源文件 5（`client/70-memory-panel.js` / `78-entry-visibility.js` / `60-autodream-panel.js` / `55-i18n-memory.js` / `40-styles.js`）+ 产物重建（`lib/client.js`）｜一版一件事：「兑现子槽契约」

### 行为变更

- 设置页（记忆管理）底部多一块**可选区域**：任何插件往 `settings.memory.starmap` 注入的视图，现在会真的出现在那里（上方一条细分隔线）。
  - **没有占用者时一个节点都不渲染** —— 默认安装下界面与 2.7.1 逐像素相同（快照已证：只有内联 CSS 变，DOM 逐字节相同）。
  - 旧外壳（注册时没有 `children`、props 里也没有 `renderSlot`）→ 静默跳过，设置页照常；
  - 第三方组件在 `renderSlot` 里抛错 → 吞掉，不拖垮整个设置页（它是可选面）。
- 「只显示侧栏」这一档在控件下方多一句说明：设置页 section 一注销，挂在上面的第三方视图也一起消失。
  - 2.7.0 写 D41 时这句话**不成立**（那时子槽什么都不渲染，注销不掉任何可见内容）；现在成立了，所以在用户按下那个选项的地方点明，而不是只藏在 README 里。
  - 默认值不变：仍是「两个都显示」。

### 不变

- 记忆文件格式、frontmatter、检索与注入行为、`remote` 方法集、typert 契约、所有配置键**全部不变**；宿主侧（`lib/`）零改动。
- 侧栏入口、设置页入口、三选一的存储字段（`ui.entry`）与迁移规则不变。
- 子槽的键名与 `kind: list / scope: root` 规格不变 —— 已经按 1.8.0 契约写了注入代码的第三方插件**不用改一行**。

### 新增测试

- `test/client-render-test.mjs` 第 27 组（+9）：`renderSlot` 被调用且键名是 `settings.memory.starmap`；**第二个参数是对象**（官方对 root scope 子槽的调用形状是 `renderSlot(key, {})`，少传一个位置参数会被 scope 检查拒掉）；注入内容真的进了界面树；挂在 `.smem-extra-slot` 容器里；**三条反向对照** —— 返回 `null`（无占用者）不渲染空容器、旧外壳没有 `renderSlot` 时不出现空容器且设置页照常、第三方抛错时静默跳过且设置页仍完整。
- 合计：`npm test` **4687 passed / 0 failed**（2.7.1 是 4678，本版 +9）。

### 实测

- `npm test`：4687 passed / 0 failed（本机 Windows，Node 24）；`node test/_client-snapshot.mjs` 6/6（快照与基线一致）。
- 界面快照 3 屏重生成：**同样只有内联 CSS 变**（新增 `.smem-extra-slot`），剥掉 `<style>` 后三屏 DOM 哈希与 2.7.0 逐一相同（worktree 对照法）。
- **真机探针：只走到一半，没做成的部分记在这里，别当绿灯。**
  - 做成的：独立 `DSH_HOME` + 独立 profile（`p3`，由 web 模板生成）装 2.8.0 的 tgz，**能正常启动**（`http://127.0.0.1:63321` 起得来，侧栏出现「记忆管理」入口）；另写了一个只往 `settings.memory.starmap` 注入一行文本的探针插件（`probe-slot`），装进同一 profile 后实例照常启动 —— 说明这个 bundle 组合不会被判非法。
  - **没做成的**：把探针那行文本在真浏览器里**看见**这一步没完成。改用 Edge + CDP 驱动时，自写的 PowerShell CDP 客户端在 `ReceiveAsync` 上挂死（10 分钟无返回），另一个窗口因为 DSH 桌面版窗口在最前而点不到按钮；两个方向都被时间盒掐掉，实例与探针已清理。
  - 因此本版对子槽渲染的证据等级是：**官方调用形状 + 源组件断言**，不是「真机已见」。官方依据是宿主自带的客户端 bundle 里对 root scope 子槽的调用一律是 `renderSlot(key, {})`（如 `renderSlot("shell.overlay", {})`、`renderSlot("main", {}, …)`）—— sage-mem 现在按同一形状调。**下一个人应该做的是**：找个能用 Playwright/真浏览器点两下的环境，装 2.8.0 + 一个注入插件，看一眼设置页底部。

## 2.7.1

**主题：把这轮审查剩下的三条尾巴收干净 —— 宿主早就在给的事实，界面要如实显示；已经显示的东西，要说得出真话。**

版本判定：2.7.1（PATCH）｜理由：全部是客户端呈现层修复 —— 记忆文件格式、frontmatter、remote 方法集、typert 契约、注入行为、配置键**一个都没动**，宿主侧零改动，装完不需要重启 DSH｜运行时源文件 5（`client/40-styles.js` / `50-shared-ui.js` / `55-i18n-memory.js` / `60-autodream-panel.js` / `12-starmap-render.js`）+ 产物重建（`lib/client.js`）｜**为什么这三条一起发、不拆三版**：三条同源（2026-10-31 外部审查的「已知未做」清单），性质也相同（宿主早就在回事实、客户端的呈现失真或干脆没呈现），改动全在 client 分片、彼此不依赖、合计有效改动约 120 行；拆成三版等于同一套发布链路跑三遍，而升级决策完全相同（装或不装）。回滚仍可分开 —— 三条各自是独立的 hunk 段｜一版一件事：「诊断与呈现不许失真」

### 行为变更

- **记忆注入参数多了一块诊断**（自动整理 → 设置 → 记忆注入参数）：当设置有毛病时，标题下面出现「⚠ 上限设置里有 N 条问题」，**逐条列出宿主的原话**（读 settings.json 失败 / 某项越界 / 某个键不认识…），并写明「改好面板里的值只能修一部分 —— 环境变量与 settings.json 里的坏值也要一并清掉」。
  - 数据来自 `memory/getSettings` 早就返回的 `limitDiagnostics`（2.1.11 起就在，一直只进日志）。以前用户在面板上只会看到「改了的数字没生效」，不知道为什么。
  - 干净库上这一块**一个节点都不出现**（不多长一截）。
- **归档候选不再把「锁表读不出来」渲染成「都没锁」**：`memory/archiveCandidates` 的 `lockedUnknown` / `lockedError`（2.1.12 起就在）现在会上屏 —— 顶部一行「⚠ 锁表读不出来（宿主原话）：下面每一条的锁定状态都是「未知」（不是「都没锁」）。自动归档会直接拒绝执行；手动归档前请自己确认」。
- **星图「回放」的逐颗点亮在 WebGL 路径上真的存在了**：修前把 epoch 毫秒直接喂 Float32（1.7e12 量级的 ulp ≈ 131072 ms），而渐亮窗口只有 900 ms —— 两个数各自舍入后，`uRevealT - birth` 不是 ≤ 0 就是 ≫ 窗口，每颗星实际是**瞬亮**；canvas2d 兜底路径用 double 不受影响，所以肉眼一直没露馅。
  - 修法：顶点里的 `birth` 改存**相对最老那颗星**的时间（最老的 = 0，其余 ≤ 跨度），回放时刻用同一基准相减；渐亮窗口按跨度取 `max(900, span/40)`（跨度越大时间轴越粗，900 ms 的固定窗口对粗时间轴没有意义）。实测判据：窗口 / ulp(max birth) 从 0.0069 提到 4×10⁵ 量级。
  - canvas2d 兜底路径共用同一个窗口长度 —— 两条路径的点亮节奏一致，不会各演一套动画。列表视角、星空视角、归档暗星、悬停高亮都不受影响。

### 不变

- 记忆文件格式、frontmatter、检索与注入行为、`remote` 方法集、typert 契约、所有配置键**全部不变**；宿主侧（`lib/`）**零改动**。
- 三个新界面元素都只在「真有事」时出现（有诊断 / 锁表未知 / 在回放），正常状态下的界面与 2.7.0 逐像素相同。
- 星图的视觉参数（星点半径、辉光、色板、几何布局）不变 —— 改的只有「时间怎么喂给 shader」。

### 新增测试

- `test/client-render-test.mjs` 第 26 组（+11）：诊断块出现 / 条数正确 / 宿主原话逐条不吞 / 是 `li` 列表 / 有「只改面板不够」的说明；**反向对照**：诊断清空后整块不渲染。锁表未知时出现警告 + 带出宿主原话 + 写明「未知」与「自动归档会拒绝」；**反向对照**：锁表正常时不出现（并且先断言「刷新」真的重拉了一次候选，避免反向对照空转）。
- `test/review-211-q15-test.mjs` 第 6 组（+8）：从**真顶点数据**里读出 `birth`，断言是相对值（≤ 跨度，修前是 1.7e12）、不同记忆的 birth 互不相同；`uFadeMs` 真的写进着色器且等于 `span/40`；窗口 / ulp(max birth) > 100；**两条反向对照** —— 修前口径（900 / ulp(epoch) = 0.0069）必须判失败，且窗口仍远小于跨度（没把「逐颗点亮」改成整体渐亮）。
- 第 7 组的「暗星两层几何」判据从 `birth > 0` 改成 `birth >= 0`：相对时间下最老那颗星正好是 0，旧判据会把它当成尘星排掉（这是新契约必须同步的判据，不是放宽）。
- 合计：`npm test` **4678 passed / 0 failed**（2.7.0 是 4659，本版 +19）。

### 实测

- `npm test`：4678 passed / 0 failed（本机 Windows，Node 24）。
- 离线评测 `--mode all --baseline`：退出码 0，判定「无退化」，标注问题 0 / 结构性错误 0。
- 界面快照 3 屏重生成：**三屏只有内联 CSS 变，DOM 逐字节相同** —— 用 2.7.0 的 git worktree 与当前工作树各自跑 `client-render-test --preview`，剥掉 `<style>` 后取 sha256，三屏哈希逐一相等（`files-list` / `autodream-settings` / `audit`）。这是快照守卫「CSS 也算进哈希」那条已知特性的正常结果。

## 2.7.0

**主题：界面入口三选一 —— 两个入口都能留，也都能只留一个。**

版本判定：2.7.0（MINOR）｜理由：新增用户可感知的**选择项**（界面入口三选一），记忆文件格式、remote 方法集、注入行为不变；设置文件只增不改｜运行时源文件 8（`lib/settings.js` / `lib/index.js` / `lib/typert.host.js` / `client/78-entry-visibility.js` 新建 + `60-autodream-panel.js` / `76-sidebar-entry.js` / `80-apply.js` / `55-i18n-memory.js` / `40-styles.js` / `scripts/build-client.mjs`）+ 产物重建（`lib/client.js`）｜一版一件事：「入口可以只留一个，但至少留一个」

### 行为变更

- 插件详情页（「插件 → sage-mem」）原来那张「侧栏入口」卡片，换成**默认收起的「界面入口」折叠行**：收起时显示标题 + 当前状态，展开后是三个单选项与说明。
- 面板「记忆管理 → 自动整理 → 设置」里原来的侧栏 checkbox 也换成同一组三选一。
- 三个选项：**两个都显示（默认）/ 只显示侧栏 / 只显示设置页**。至少保留一个 —— 由三选一本身保证，不存在「都不显示」的状态。
- 选「只显示侧栏」：设置弹窗里的「记忆管理」section **立即注销**；选「只显示设置页」：侧栏图标与 main 面板**立即摘掉**；改回「两个都显示」立即恢复。全部不用刷新、不用重启。
- 宿主没有 `sidebar.panellist` 槽（或注入抛错）时：「只显示侧栏」置灰并写明原因，设置页入口**照常保留**；即使设置文件里存的是 `sidebar`，也会回落到设置页——不会出现一个入口都没有。
- 旧设置文件自动迁移：`ui.sidebarEntry: true → entry: both`、`false → entry: settings`；落盘只写 `ui.entry`，旧字段不再写出。
- stale host（客户端已更新、宿主模块还是 2.6.0）：识别为旧接口，三选一里「只显示侧栏」置灰并提示重启 DSH；保存退回旧写法 `sidebarEntry`。
- `memory/getSettings` 的 `ui` 现在返回 `{ entry, sidebarEntry }`；`sidebarEntry` 是 **2.6.0 客户端的兼容派生值**（= `entry !== 'settings'`），不是新的事实来源。
- `memory/setSettings` 同时接受 `{ ui: { entry } }` 与 `{ ui: { sidebarEntry } }`；两个键同时给且语义冲突 → 拒绝（不静默取一个）。

### 不变

- 记忆文件格式、frontmatter、检索与注入行为、配置键、remote 方法集**全部不变**。
- 默认行为不变：升级后仍是两个入口都显示（老用户不会突然少一个入口）。
- 设置页 section 的 `id / order / label` 与 `settings.memory.starmap` 子槽声明不变（sage-starmap 等第三方视图的挂载点不搬）。
- `ui` 改动仍不进 `restartRequired`：它是客户端行为，立即生效。

### 新增测试

- `test/panel-api-test.mjs` 第 7 组重写：默认 `entry=both` + 派生 `sidebarEntry`；旧字段 true / false 两条迁移；坏枚举回落；非法枚举 / 非布尔 / 两键冲突 / 未知键 / 空对象全部拒绝且不写盘；落盘只写 `entry`；旧写法仍被接受；limits + ui 同补丁；typert strict schema 往返（新枚举接受、旧布尔接受、非法值在 schema 层拒绝）。
- `test/client-render-test.mjs` 第 20、21 组重写（+24 条）：默认两个入口；存 settings 时侧栏 0 条、面板切回两个 / 只留侧栏立即增删；存 sidebar 时设置页 section 不注册、从侧栏页面切回立即恢复；无 `sidebar.panellist` 宿主 + 存 sidebar → 设置页兜底、选项置灰、降级提示可见；旧接口（无 `ui.entry`）→ 侧栏选项置灰、保存退回 `sidebarEntry`；插件页折叠行默认收起 / 展开三选一 / 状态与选中态跟随 / 保存失败回原值且槽位不动。
- `test/client-exec-test.mjs`（+4 条）：折叠行文案与 `aria-expanded=false`；没有 `sidebar.panellist` 的宿主上 apply 不抛错、设置页 section 照常注册、main 不残留半状态。
- 合计：`npm test` **4659 passed / 0 failed**（2.6.0 是 4634，本版 +25）。

### 实测

- `npm test`：4659 passed / 0 failed（本机 Windows，Node 24）。
- 界面快照 3 屏重生成（CSS 内联进快照，三屏哈希都会变）；展示图重出（`docs/images/autodream-settings.png` 的「设置」段变了）。
- 隔离 DSH 实例 + 无头浏览器实测：默认两个入口；只显示侧栏 / 只显示设置页两侧立即增删；刷新后保持；**在设置弹窗里切换「只显示侧栏」时，弹窗自动回落到「通用设置」，不白屏、不报错**。
- 关于 `settings.memory.starmap` 子槽：它从 1.8.0 起就只声明、未渲染（Section 没有调用 `renderSlot`，见 70-memory-panel.js 的注释）。这是**既有现状**，2.7.0 没有改；因此注销设置页 section 不会丢任何当前可见的第三方视图。让子槽真正渲染是后续独立事项。

## 2.6.0

**主题：库健康能把「要修的东西」一键复制成提示词，交给智能体去修。**

版本判定：2.6.0（MINOR）｜理由：用户看得见的**新能力**（头部一颗按钮 + 一条回执），而记忆文件格式、wire 协议、remote 方法集、typert 契约、注入行为、配置键全部不变 —— **这一版不需要宿主重启**｜运行时源文件 6（`client/56-health-prompt.js` 新建 + `40-styles.js` / `50-shared-ui.js` / `55-i18n-memory.js` / `70-memory-panel.js` / `scripts/build-client.mjs`）+ 产物重建（`lib/client.js`）｜**改动量护栏（≤5 文件 / ≤400 行）略超，不拆版的理由**：这是**一件事** ——「把库健康要修的东西交给智能体」；拆开会得到「有按钮没提示词」「有提示词没按钮」两个半成品，而它们单独发都没有意义｜MINOR 一版一件事：「把要修的东西交给智能体」

### 行为变更

- 库健康头部（两颗徽标之后）**只在真有事要处理时**多一颗「复制修复提示词」：
  - 出现条件：**体检有问题 或 冲突待裁决**；库干净时一颗都不出现（不摆点了没内容的按钮）。
  - 复制出来的提示词**分两段、各带自己的纪律**：
    - **A · 体检问题：按清单修** —— 记忆目录、扫描统计、每类的修复口径、逐条文件名（每类最多 50 条，超出写「还有 N 条，见面板」）、修复纪律（不删记忆、只改指出的那一点、拿不准先说不确定）。「指向已归档」仍作提示列出，并写明**不是错误**、不许为它恢复归档。
    - **B · 待裁决的矛盾：只给判断** —— 哪一份过时、建议标哪一方；明写「点哪颗按钮由我来」，智能体只给建议、不改盘上文件。
  - 开场白先说清这次有哪几段（两部分都有 / 只有 A / 只有 B），智能体不用猜「为什么少了一段」。
- 复制成功：视口下方中央一条 `✓ 复制修复任务成功，请在会话中发送给智能体`。**不挡操作**（容器不吃点击），**10 秒自动消失**，**换页签立刻消失**，也能**点 × 手动关**。
- 复制失败（浏览器拒写剪贴板，例如局域网 http 部署）：弹模态框把整段提示词摊在只读 textarea 里让人手抄 —— 不静默失败，也不丢内容。
- 提示词正文暂为中文；按钮文案 / title / 回执 / 兜底模态走 i18n（zh / en 两套键）。

### 不变

记忆文件格式、wire 协议、remote 方法集、typert 契约、注入行为、配置键**全部不变**；体检与冲突仍是**只读**，面板里依然没有一键修补 —— 按钮只把文本放进剪贴板，不调任何写接口。体检卡内部仍只有「重新体检」一颗按钮。

另外把几处**注释与文档**里的内部称呼换成了中性说法（只动注释，行为零变化）：公开仓库里不该出现只有作者本人才看得懂的代号。

### 新增测试

- `test/health-prompt-test.mjs`（54 条）：一颗按钮对应**一个**提示词入口（旧的 `buildAuditFixPrompt` / `buildConflictFixPrompt` 不许回来）；三种组合各自的开场白与分段（两部分都有 / 只有 A / 只有 B / 都没有→`null`）；A 段与 B 段的内容不串段、记忆目录只出现一次；空分类整节不出现、每类 50 条上限；复制三条路径（Clipboard API → 隐藏 textarea + `execCommand` → `false`）；兜底模态的文本与手动关闭。
- `client-render-test.mjs` 新增第 8c 组（37 条）：**只有一颗**按钮、只在有事时出现、title 数的是「几件事」、剪贴板收到的提示词在三种组合下分段正确、回执 10 秒自收 / 换页签即收 / 点 × 手动关、复制被拒时弹兜底模态并能关闭。
- `client-scope-test.mjs` 新增第 6 组（4 条）：体检分类表 `AUDIT_SECTIONS` **只许在 `56-health-prompt.js` 声明一份**，面板（`50-shared-ui.js`）必须复用它 —— 防止「面板上显示 8 条、复制出去的只有 6 条」这种只有用户才会发现的漂移。

### 实测

- `npm test`：**4634 passed / 0 failed**（2.5.1 是 4539，本版 +95）。
- 展示图重出（`docs/images/audit.png` 等；CSS 内联进快照，各图哈希都会变）。
- 隔离 DSH 实例（独立 `DSH_HOME` + `file:` 装包 + 合成记忆库）+ 无头 Edge/CDP 实测：头部**只有一颗**按钮、样式取自 `.smem-btn`（radius 8 / 12px / 4×12）、点击后剪贴板全文比对（目录 / 分类 / 逐条文件名 / 修复纪律 / 「指向已归档」单列 / A、B 两段分开）、回执文案与位置（视口下方中央、`pointer-events:none`）、三条收条路径（× 手动关 / 换页签即收 / 10 秒自收，实测 10.2 s）、复制被拒时兜底模态可关、干净库一颗都不出现、420px 窄窗不横向溢出。

---
## 2.5.1

**主题：右下角的 Star 角标原来太不显眼，抬到看得见为止。**

版本判定：2.5.1（PATCH）｜理由：只改一个装饰件的视觉，行为、协议、配置、记忆格式全不变｜运行时源文件 2（`client/40-styles.js` + 产物重建）｜PATCH 一版一件事：「让那颗星被看见」

### 行为变更

- 角标从「0.62 透明度、tertiary 灰字、无阴影」改成：**不透明**、底色 `bg-layer-2`、字色 `label-secondary`、加一层 `0 4px 14px` 的轻阴影、星号 13px、hover 时边框转品牌色且星号微放大。
- 位置、文案、可关闭、hover 展开半句话这些**都没动** —— 关掉仍然是「本次启动不再出现」。

### 不变

记忆文件格式、wire 协议、remote 方法集、注入行为、配置键全部不变。三屏界面快照与 13 张展示图重生成（CSS 内联进快照，所以每一屏的哈希都会变）。

### 实测

- `npm test`：4539 passed / 0 failed；界面快照 6/0；13 张图脱敏核对通过。

---
## 2.5.0

**主题：面板重做 —— 六个页签收成四个，编辑进抽屉，危险动作进模态，两个自动模块各有一个开关。**

版本判定：2.5.0（MINOR）｜理由：**用户看得见的能力变化**（页签结构、编辑形态、确认形态、模块启停各有实质改变），但记忆文件格式、wire 协议、remote 方法集、注入行为全部不变｜运行时源文件 6（`client/40-styles.js`、`50-shared-ui.js`、`55-i18n-memory.js`、`60-autodream-panel.js`、`62-archive-settings.js`、`70-memory-panel.js`）+ 产物重建（`lib/client.js`）｜MINOR 一版一件事：「把壳重做一遍」

### 行为变更

- **页签 6 → 4：`文件列表 | 时间线 | 自动整理 | 库健康`。** 旧的六个页签按「数据源」切，新的四个按「我要干什么」切。
  - 「自动做梦」+「自动归档」→ **自动整理**一屏两张卡，各自保留原来的「运行 / 设置 / 记录」三段。归档仍是确定性规则（按闲置天数算、不调模型），只是不再独占一屏。
  - 「体检」+「冲突」→ **库健康**一屏两张卡：**冲突在前**（要你裁决的有限队列）、体检在后（机器扫出来的长清单）。进这一屏会把两样都取一次（都是只读）。
  - 面板里唯一的「页签级」状态是内存里的当前页签，**没有按页签寻址的深链接**，所以这次删页签不会让任何链接失效。
- **自动归档卡也有自己的「运行 / 设置」两段**（与自动做梦同一个形状）：运行段 = 它做什么 + 两档策略；设置段 = 三个闲置阈值 + 保存。没有「记录」段 —— 归档产物写进整理记录，那份列表在自动做梦 → 记录里，再开一段只是复制。错误与回执留在分段之外（在哪一段按的都得看得见）。
- **自动归档卡也有自己的「运行 / 设置」两段**（与自动做梦同一个形状）：运行段 = 它做什么 + 两档策略；设置段 = 三个闲置阈值 + 保存。没有「记录」段 —— 归档产物写进整理记录，那份列表在自动做梦 → 记录里，再开一段只是复制。错误与回执留在分段之外（在哪一段按的都得看得见）。
- **两张模块卡各自带边框，模块卡头（开关 + 标题 + 状态）在分段之外。** 修的是一个一眼就能看出来的毛病：自动做梦的开关与标题原先长在「运行」段**里面**（旧六页签时代就是这样，只是那时归档独占一屏、没人一眼看出来），切到「设置 / 记录」就一起消失，于是下面那张自动归档的卡被读成「当前这一段的内容」。现在每张卡自己带边框，卡头在下划线之上，分段只切换卡内内容。
- **编辑从页面内联表单搬进右侧抽屉。** 字段、校验、保存路径一个字没变；变的是它不再把列表顶下去。抽屉有「取消 / 点遮罩 / Esc」三条出口。
- **九处危险动作的就地确认条 → 统一模态框。** 归档、彻底删除（归档件）、删除记忆、回滚快照、归档候选（逐条 / 批量）、标失效、撤销失效、删除冲突记录。**两段式没变**：触发按钮是第一段，模态是第二段，永远不合并。
  - 「删除记忆」此前那条确认条**一句话解释都没有**，只有两个按钮；进模态时补了一句「删除是直接拿掉文件、不进档案馆、没有撤销」。
  - 「回滚」的确认按钮以前在确认期间会消失，现在一直在（不可逆动作不该让入口忽隐忽现）。
- **两个自动模块各有一个启停开关，开关是唯一的关闭入口。** 为此删掉自动归档三档里的「关闭」档（保留「只出报告」/「满足条件自动跑」）。
  - 开关关掉时手动入口一起置灰（「立即整理」、归档候选里的「执行归档」）—— ⚠️ 这是**界面决定，不是宿主限制**：`lib/autodream/gate.js` 的 `gate()` 只拦自动触发，手动 `run()` 从来不读 `enabled`。
  - 关掉只停运行，**不藏设置**：阈值、记录、保留名名单照常可见可改。
  - **零新增配置键**：开关的真身就是已有的 `enabled` 与 `autoArchive === 'off'`。
- **求 Star 从四个页签底部的一行正文 → 右下角可关角标。** 旧文案是「⭐ 顺手留颗 Star，作者能高兴一整天」+「行，给你一颗 Star」：占正文位置，而且是求人。现在恒显一个 `★ Star`，悬停才展开半句话，`×` 关掉。**关闭状态只存内存**（client 分片里的模块级变量），下次启动 DSH 再出现 —— 不进 localStorage（端口每次都变，存了也读不回来），也不进设置（不为一个装饰件改宿主半身）。
- **切页签播一次 220ms 进场动画**（`cubic-bezier(.2,0,0,1)`）。首次打开也播（在用户看来那就是切了一页）；同一页签内的任何刷新**不重播**（DOM 节点身份没变，CSS 动画自然不会重来）。
- 依赖动效的用户不受影响：`prefers-reduced-motion: reduce` 下全部关闭。

### 不变

- **记忆文件格式、frontmatter、`archive/` 布局、`MEMORY.md` 索引**：一个字节都没动。
- **wire 协议、typert 契约、39 条 remote 方法的名称与参数名**：一条都没动（`client-exec-test` 的两侧对表照旧全绿）。
- **注入行为**：2.4.2 的 `interpolate: false`、2.4.3 的短路闸门、2.4.1 的「时间线默认列表」全部保持；注入文本逐字节不变。
- **自动做梦 / 自动归档的判定逻辑与配置字段**：判定门控、阈值语义、降级规则都不变；配置键集合不变（所以老配置文件直接可用，不需要迁移）。
- **`feedback_*` 永不入选、锁定记忆不入选、归档只移不删**：这些安全约束一条没改。

### 新增测试

- `client-render-test` **479 → 514**：
  - 新增 2c 组（29 条）覆盖此前**从未被测过**的三条确认：归档带理由（理由随请求交回）、删除记忆、回滚 —— 连同「Esc 关框」「监听成对摘除」「点第一下零写盘」。
  - 新增 9d 组（6 条）：自动归档关掉时「归档这一条 / 执行归档」禁用，且带反向对照（策略换回只出报告后按钮恢复可用）。
  - 重新锚定：确认条 → 模态（取 `role="dialog"` 那张卡，而不是某个 class）、六页签 → 四页签（含英文 25 段）、`.smem-star` → `.smem-star-corner`、三档 → 两档（并新增「关闭」不在按钮里 + 卡头开关 `aria-checked`）、同屏两卡改为按卡取文本。
  - 测试基础设施两处修正：假 runtime 的 `createElement` 补齐 `props.children`（否则任何读 `children` 的组件在测试里渲染成空正文）；`makeMemoryRemote` 补 `deleteFile`（之前根本没有，所以「删除记忆」的确认从没被验过）。
- 三屏界面快照（`files-list` / `autodream-settings` / `audit`）全部重生成并复核 6/0。
- 11 张展示图重出（`audit.png` 现在出「库健康」两卡同屏，不再是单张体检卡）。

### 文档

- **默认 README 换成中文**（`README.md`），英文版搬到 `README.en.md` —— npm 页面与仓库首屏显示的都是中文那一份；两份顶部互相绝对链接（npm 页面上点得动）。
- **界面预览加两张图**：编辑抽屉、危险动作模态 —— 这两个界面此前在 README 里完全没有截图。现在 13 张展示图全部由真浏览器从仓库代码渲染。
- **致谢改成按代码进入仓库的顺序，把三位外部贡献者都写全**：LITMUS（最早的 Web 记忆管理界面）、mjztjzm（面板 i18n）、暮迟（打开记忆文件夹 / 注入短路闸门 / `interpolate: false`）。此前只写了第一位。

### 实测

- `npm test`：**4535 passed / 0 failed**（Windows，Node 24.22.1；基线 4490）。`client-render-test` 514/0、`client-exec-test` 57/0、`client-scope-test` 33/0、`doc-consistency-test` 55/0、界面快照 6/0、`build-fresh` 2/0。
- 界面预览十一张图全部由真浏览器渲染后出图（`scripts/make-readme-images.mjs`），脱敏核对通过：无本机路径、`.md` 名字全在允许清单内、都带「演示数据」标注。
- 未做的验证：**没在真实面板里手点过一遍**（本轮只跑渲染树与出图管线）。这一项留给发布前的真机检查。

---
## 2.4.3

**主题：注入链的短路闸门 —— 同一个问题、同一个目录，不再每一步都重算一遍。**

版本判定：2.4.3（PATCH）｜理由：**注入结果逐字节不变**，改的是「要不要算」和调试账多一个字段；协议、remote 方法集、记忆文件格式全部不变｜运行时源文件 4（`lib/recall/injector.js`、`lib/recall/state.js`、`lib/memory/conflicts.js`、`client/50-shared-ui.js`）+ 产物重建（`lib/client.js`）｜PATCH 一版一件事：「不做重复功」

### 行为变更

- **同一个问题、同一个目录、baseline 已发、冲突队列没动**的 step 直接返回，不再跑摘要打分与正文 BM25。可观察到的差别只有 CPU 时间，以及调试账里多出来的一个 `gated: true`（面板上那一步显示成「本步跳过：同题、同目录，未重算」）。
- 注入文本**逐字节不变**（`recall-golden-test` 的 12 个场景照旧全绿）。判重仍按原来的签名，闸门只是把判据**提前**到打分之前 —— 省掉的是「注定会被丢掉的那一遍」。一个带 10 次工具调用的回合里，旧实现在第 2 步起每步都空算一次。
- 调试账新增 `gated` 字段：`gated: true` = 这一步压根没算；`outcome: "empty"` 且没有 `gated` = 算了但没东西可给。这两件事在旧版长得一模一样。
- `conflictsFingerprint`（`lib/memory/conflicts.js`）参与闸门 —— 你在面板上裁决一条冲突，下一步就生效，不用等到下一次提问。

### 不变

- wire 协议、typert 契约、remote 方法集、记忆文件格式、设置项全部不变。
- 扫描仍然走原来的缓存（一次 `readdir` 比文件名集合，1000 份实测 0.7 ms）；省的是它后面的打分。
- **空手而归的轮次仍然不前进任何账**（闸门与签名同一条纪律）：没投递成功，就不会把下一步关在门外。
- 上下文压缩（消息条数下降）时强制重算，压缩后的同题恢复照旧。
- ⚠️ 闸门只在**上一步真的投递过内容**之后才可能命中（没投递就没有指纹可记）。首步零命中的回合照旧每步都算一遍 —— 省的是「同一份结果被反复算」，不是「扫描本身」。

### 新增测试

- `recall-gate-test.mjs` **22 条**：同题连跑只有第一步有产出、换问题重新注入、目录新增后重新注入、压缩归零后重新注入、跨会话隔离、空手而归不关闸门、调试账的 `gated` 标记。
- `watch-test.mjs` 修了一处**既有 flaky**（不是本版引入）：第 7 节直接断言「这次扫描零打开」，而上一节刚写过文件、watcher 事件可能还在路上 —— 事件晚到一步就红。**在未改动的树上**本机 6 次里红 2 次。现在等缓存重建成功再断言，判的仍然是「命中时不打开文件」。

### 文档

- **默认 README 换成中文**（`README.md`），英文版搬到 `README.en.md` —— npm 页面与仓库首屏显示的都是中文那一份；两份顶部互相绝对链接（npm 页面上点得动）。
- **界面预览加两张图**：编辑抽屉、危险动作模态 —— 这两个界面此前在 README 里完全没有截图。现在 13 张展示图全部由真浏览器从仓库代码渲染。
- **致谢改成按代码进入仓库的顺序，把三位外部贡献者都写全**：LITMUS（最早的 Web 记忆管理界面）、mjztjzm（面板 i18n）、暮迟（打开记忆文件夹 / 注入短路闸门 / `interpolate: false`）。此前只写了第一位。

### 实测

- `npm test`：**4490 passed / 0 failed**（Windows，Node 24.22.1；本版在 2.4.2 之上合入，基线 4467 + 22 + 契约 1）。CI 的 18 / 20 / 24 矩阵全绿。
- 单步耗时（300 份记忆、同一问题连问 12 步，`system-prompt/assemble` 每步一次）：第 2 步起均值 **6.4 ms → 1.2 ms**，12 步合计 244 ms → 196 ms。省下来的就是那几遍注定被去重丢掉的打分。
- 注入链 6 个相关套件单跑全绿：`recall-golden-test` 12、`recall-debug-test` 50、`recall-unit-test` 29、`inject-test` 62、`host-facts-test` 82、`conflict-inject-test` 38。

---

## 2.4.2

**主题：注入段声明自己「是数据、不是模板」—— 记忆正文里出现一双双大括号，不再让整轮对话在模型开跑前就失败。**

版本判定：2.4.2（PATCH）｜理由：修的是一个崩溃缺陷，注入文本、记忆文件格式、wire 协议、remote 方法集全部不变｜运行时源文件 1（`lib/recall/injector.js`，+1 个字段 +1 段注释）｜PATCH 一版一件事：「记忆正文按纯文本进入上下文」

### 行为变更

- 宿主组装 system prompt 时会**对每个 context 做提示词变量解析**（`{{变量}}`）。此前注入段没有声明豁免，于是记忆正文里只要出现过一双大括号 —— `{{ }}`（空名）、`{{foo_bar}}`（名字合法但宿主没注册）、`{{#if x}}`（带符号）都算 —— 解析就在**模型还没开跑**时抛 `malformed prompt variable reference … in context "sage-mem:recall"`，整轮对话直接失败。症状是「有时能聊、有时一提问就失败」，取决于这次召回到了哪几条记忆。
- 现在注入段显式带 `interpolate: false`：正文逐字进入上下文，不再经过模板解析。用户写什么是合法的 Markdown，插件把用户数据塞进 `contexts` 就自己负责声明这一点。
- **只对读这个字段的宿主有效**：`0.2.1-rc.1` 起的 context 渲染会读它（本机实测 `0.2.1-rc.3` 与 `0.2.2-rc.1` 都是 `context.interpolate === false ? context.text : interpolate(…)`）。`0.1.x` / `0.2.0` 只有 section 层支持，多一个未知属性不报错、行为与修复前一致 —— 也就是说**老宿主上这个崩溃仍在**，属于宿主侧能力缺失，因此没有抬 `engines.dsh`。

### 不变

- 注入文本逐字节不变：`recall-golden-test` 12 个场景照旧全绿；段落命中、行号、引用纪律全都仍按字面文本走。
- wire 协议、typert 契约、remote 方法集、记忆文件格式、设置项全部未动。
- 没有替用户扫描历史记忆里的同类写法，也没有在写入侧拦 `{{` —— 用户写什么都是合法的 Markdown（D37）。

### 新增测试

- `recall-context-literal-test.mjs` **13 条**：三种形态（空名 / 合法未注册 / 带符号）在注入文本里原样保留；`interpolate === false`、`order` 契约不变、第二轮注入同样带标记、sage-mem 产出的所有 context 都带标记。
- 其中一条是**反向对照**：同一段正文走宿主默认插值必须抛错。为此在测试里按宿主规则复刻了一个微型插值器，并先自检它「确实会红」—— 否则「正文被原样保留」可能只是因为夹具里根本没有危险形态。
- `contract-binding-test` 66 → **67**（契约新增 2.17）。
- `npm test` 断言数 4453 → **4467**。

### 文档

- **默认 README 换成中文**（`README.md`），英文版搬到 `README.en.md` —— npm 页面与仓库首屏显示的都是中文那一份；两份顶部互相绝对链接（npm 页面上点得动）。
- **界面预览加两张图**：编辑抽屉、危险动作模态 —— 这两个界面此前在 README 里完全没有截图。现在 13 张展示图全部由真浏览器从仓库代码渲染。
- **致谢改成按代码进入仓库的顺序，把三位外部贡献者都写全**：LITMUS（最早的 Web 记忆管理界面）、mjztjzm（面板 i18n）、暮迟（打开记忆文件夹 / 注入短路闸门 / `interpolate: false`）。此前只写了第一位。

### 实测

- `npm test`：**4467 passed / 0 failed**（Windows，Node 24.22.1）。CI 的 18 / 20 / 24 矩阵全绿。
- 宿主源码核对（不是文档、不是类型声明）：`@deepseek-ai/dsh-system-prompt` 的 `renderContextSections()` 就是 `text: context.interpolate === false ? context.text : interpolate(context, assembled.variables, "context")`。

---


## 2.4.1

**主题：导航改名 —— 「记忆星图」页签叫「时间线」，点开先看见按时间排的条目。**

版本判定：2.4.1（PATCH）｜理由：只有界面导航与默认视角变化；数据、协议、remote 方法集、宿主侧逻辑全部不变｜运行时源文件 2（`client/55-i18n-memory.js`、`client/13-starmap-panel.js`）+ 产物重建 + 3 屏界面快照重生成（2 屏哈希变，原因见下）｜PATCH 一版一件事：「名字与入口对上」

### 行为变更

- **页签「记忆星图」→「时间线」**（中英同步：`Star map` → `Timeline`）。
- **点开这个页签先看见列表**（按更新时间倒序的条目），不再是星空画布。
- **内部视角按钮改为「列表 | 星空」**：页签已经叫「时间线」，里面再放一个同名按钮就成了「时间线 ▸ 时间线 | 星空」，读起来像 bug；「列表」也更准 —— 它本来就是按更新时间排的条目列表。
- 星空视角、回放、暗星、显示档案馆开关、点击看详情全部照旧，只是入口从「默认」变成「右上角一键」。

### 不变

- wire 协议、typert 契约、remote 方法集、宿主侧行为全部不变（这一版没碰 `lib/` 下任何运行时逻辑，只有 `lib/client.js` 这个构建产物）。
- **三屏界面快照：`files-list` 与 `audit` 两屏哈希变了**，原因只有一个词 —— 页签文字（`记忆星图` → `时间线`）；`autodream-settings` 屏不含页签栏，哈希不变。这是**有意改界面**，已用 `--update` 重生成。
- 9 张 README / 市场展示图重出（页签栏出现在每一张里）。

### 新增测试

- `client-render-test` 465 → **469**：新增「默认是列表视角（没有画布）」、「列表 / 星空双向切换」、「内部按钮不复用「时间线」这个名字」、「页签里不再出现「记忆星图」」四条。
- **依赖画布的 5 组用例各加了一步「先点星空」**（group 5 / 7 / 7b / 13e 与预览出图）。这不是给测试开后门 —— 默认视角是产品决定，依赖它的前提就该在用例里写出来；靠「以前恰好默认是星空」的用例，改一次默认值会连片静默失败。
- `review-211-q15-test` 28 → **29**（+1：卡片上必须有「星空」按钮 —— 默认视角变了也不能把这个入口弄丢）。
- `npm test` 断言数 4442 → **4447**。

### 文档

- **默认 README 换成中文**（`README.md`），英文版搬到 `README.en.md` —— npm 页面与仓库首屏显示的都是中文那一份；两份顶部互相绝对链接（npm 页面上点得动）。
- **界面预览加两张图**：编辑抽屉、危险动作模态 —— 这两个界面此前在 README 里完全没有截图。现在 13 张展示图全部由真浏览器从仓库代码渲染。
- **致谢改成按代码进入仓库的顺序，把三位外部贡献者都写全**：LITMUS（最早的 Web 记忆管理界面）、mjztjzm（面板 i18n）、暮迟（打开记忆文件夹 / 注入短路闸门 / `interpolate: false`）。此前只写了第一位。

### 实测

- `npm test`：**4447 passed / 0 failed**。
- `client-render-test` 469/0；界面快照守卫 6/0。
- 离线评测：退出码 0，判定「无退化」。

---

## 2.4.0

**主题：整理声明逐条列出「被删掉的事实」—— 结构审计看不见的那类损失，现在有人看得见。**

版本判定：2.4.0（MINOR）｜理由：新增用户可感知能力（声明多一节、逐条列原文），不改 wire 协议、不破坏任何既有调用；`manifest.json` 只**增**可选字段｜运行时源文件 5（新增 `autodream/facts.js`、`autodream/fact-probe.js`；改 `autodream/tools.js` / `engine.js` / `report.js`）｜MINOR 一版一件事：「删了什么必须写清楚」

### 行为变更

- **自动做梦的整理声明多一节「被删掉的事实」**：每个 `update`（改写）与 `archive`（归档）都会逐条列出**不再存在于活动记忆里的原文**，带原文行号；改写还写明「事实行 58 → 51 · 删掉 2 条」。
- **自动归档策略收走的文件同样逐条列** —— 那条路径无人值守，正是「丢了东西没人看见」最容易发生的地方。
- 没有删除事实的运行**不出这一节**（不伪造空节）；**老运行记录照常渲染**。
- 由来（2026-11-05 09:15 实测）：那趟整理把 `reference_remote-servers.md` 的洛杉矶节降级为「历史留档」时，顺手删掉了「开通 2026-10-04 / **到期 2027-10-03、不自动续费**」这条仍在生效的账。跑完自报「审计 2 问题 → 0 问题」，每一张表都是绿的。结构审计能看见断链、格式、索引，**看不见事实**。

### 不变

- wire 协议、typert 契约（39 条 invocation）、remote 方法集、面板界面全部不变。
- `manifest.json` 的既有字段一个没改，只多 `removedKind` / `removedFacts` / `removedTotal` / `linesBefore` / `linesAfter` / `entryTitle` 这几个**可选**字段（`declarationSchema` 的 `manifest` 本来就是 `z.unknown()`，不做裁剪）。
- **模型可调用的工具参数一个没动** —— 没有新增强制自述字段。事实来自宿主 diff，不靠模型诚实（模型自述只解释「为什么」，不负责交代「删了什么」）。
- 声明与报告仍是同一份渲染源（`renderDeclaration`），两处不会各说一套。

### 审查（2026-11-05，只读分殿）

两个**必须修**的问题，都已在发布前修掉：

1. **归档失败的文件不许列。** 自动归档失败（最常见是 `archive/` 里已有同名文件）时文件仍在活动记忆里，却照样被挂上事实字段 —— 同一份声明会一边「列出删掉的事实」、一边紧跟「已移入 `archive/`：0 / 1 条」。修法：engine 只在 `res.ok` 时附带，渲染端对 `archived[].ok === false` 直接跳过。
2. **包含关系不许吞掉真删除**（这条更严重）。原先「删除行被 after 的某一行包含」就当作内容还在、不报，实测两个反例：before「到期 2027-10-03，不自动续费」被删、after 里有 `## 2027` → 一行 4 字标题吞掉整条账；before「自动续费」→ after「不自动续费」→ 否定翻转被当成「内容还在」。**这正是本功能要防的那类静默丢失。** 修法：取消这种降噪，删除照报，只在长度比例合理时附一条 `mergedInto` 线索（可能是被并进了哪一行），判断交给人。

另外三处顺手收紧：

- **读不到改动前正文时留痕**（`removedUnavailable`）：「我们不知道」和「这一趟什么都没删」在纸上不能长得一样。
- **行号语义写进声明**：`L12` 指**改动前**那份正文的行号（归档条目指 `archive/` 里那份），回滚点快照里对得上。
- **性能**：线索只给「会展示出来的前 40 条」算，不再对每个候选删除行扫一遍 after。审查实测原写法在 444 KB / 17.5k 短行时会同步阻塞 3.6 秒。

### 新增测试

- `autodream-facts-test.mjs`（**62 条**，新登记进 `run.mjs`）：把 11-05 那次事故本身做成夹具，钉住归一化 / 三条降噪规则 / 归档事实 / 机读记录的 64 KB 预算 / 声明端到端 / 真实工具链路两层。含反向对照：老 manifest 不伪造这一节、新建条目不许凭空报「删了东西」、一小份声明不许被无辜标成截断。
- `npm test` 断言数 4386 → **4448**。

### 文档

- **默认 README 换成中文**（`README.md`），英文版搬到 `README.en.md` —— npm 页面与仓库首屏显示的都是中文那一份；两份顶部互相绝对链接（npm 页面上点得动）。
- **界面预览加两张图**：编辑抽屉、危险动作模态 —— 这两个界面此前在 README 里完全没有截图。现在 13 张展示图全部由真浏览器从仓库代码渲染。
- **致谢改成按代码进入仓库的顺序，把三位外部贡献者都写全**：LITMUS（最早的 Web 记忆管理界面）、mjztjzm（面板 i18n）、暮迟（打开记忆文件夹 / 注入短路闸门 / `interpolate: false`）。此前只写了第一位。

### 实测

- `npm test`：**4448 passed / 0 failed**。
- 受影响的既有套件逐个复核：`ad-smoke` 53/0、`ad-fixes` 24/0、`ad-matrix` 37/0、`autodream-continuation-test` 68/0、`rollback-guard-test` 14/0、`autodream-config-test` 19/0。
- `structure-test` 24/0（新逻辑拆成 `facts.js` + `fact-probe.js` 两个文件，`tools.js` 1113 → **1071** 行，没有把 1100 行的体积护栏改松）。
- 离线评测：退出码 0，判定「无退化」。

---

## 2.3.1

**主题：记忆星图的视角按钮顺序 —— 时间线在前、「星空」在后（默认视角不变）。**

版本判定：2.3.1（PATCH）｜理由：唯一行为变更是界面上一对按钮的**顺序**；默认视角仍是「星空」，功能、数据、协议全部不变｜运行时源文件 1（`client/13-starmap-panel.js`）+ 产物重建｜护栏内

### 行为变更

- 星图右上角的视角切换从「星空 | 时间线」改为「**时间线 | 星空**」。点开的仍是同一个「星空」视角，只是按钮位置变了。
- **默认视角没有改**（仍是星空）：它是这个功能的招牌视觉（README 封面图），而且改成时间线会让 8 条「画布真的画出来了 / 点得中暗星」的渲染断言失去前提。要改默认值得先给那些测试一条切模式的入口，是另一件事。

### 不变

- 星图的数据、布局、点击、回放、档案馆开关全部不变；wire 协议、typert 契约、remote 方法集不变。
- 三屏界面快照（文件列表 / 自动做梦·设置 / 体检）哈希不变 —— 星图不在那三屏里。

### 新增测试

- `client-render-test` +1：视角按钮顺序钉成断言（`时间线` 在前、`星空` 在后）。**没有这条的话，有人换回去不会红。**
- `npm test` 断言数 4385 → 4386。

### 文档

- **默认 README 换成中文**（`README.md`），英文版搬到 `README.en.md` —— npm 页面与仓库首屏显示的都是中文那一份；两份顶部互相绝对链接（npm 页面上点得动）。
- **界面预览加两张图**：编辑抽屉、危险动作模态 —— 这两个界面此前在 README 里完全没有截图。现在 13 张展示图全部由真浏览器从仓库代码渲染。
- **致谢改成按代码进入仓库的顺序，把三位外部贡献者都写全**：LITMUS（最早的 Web 记忆管理界面）、mjztjzm（面板 i18n）、暮迟（打开记忆文件夹 / 注入短路闸门 / `interpolate: false`）。此前只写了第一位。

### 实测

- `npm test`：4386 passed / 0 failed。
- `client-render-test` 465/0；界面快照守卫 6/0。
- 离线评测：退出码 0，判定「无退化」。

---

## 2.3.0

**主题：插件自带使用指南（随包技能）+ 注入文本现读上限 —— 装上插件就等于装上了「怎么用」的说明书。**

版本判定：2.3.0（MINOR）｜理由：新增用户可感知能力（装包即得一份技能；每次注入多一行现读上限）；不改 wire 协议、不破坏任何既有调用｜运行时源文件 3（`lib/recall/text.js`、`lib/recall/injector.js`、`cordis.patch.yml`）+ 新增 `skills/`｜MINOR 一版一件事：「让插件自己会教」

### 新增

- **随包技能 `skills/sage-mem/`**（`SKILL.md` + 两个脚本）：插件自己的使用指南 —— 记忆长什么样、四类怎么分、什么不该存、frontmatter 硬格式与两个静默杀手、检索机制（词面重合而非语义）、索引与归档、体检与排错。`cordis.patch.yml` 用 `@deepseek-ai/dsh-skill-filesystem` 注册本包自己的 `skills/`（`providerName: sage-mem`、`includeDefaultRoots: false` —— 不碰宿主已有的技能根，避免同名来源歧义）。
- **注入文本带上限行**：每次注入记忆时，正文前多一行「本轮上限（插件现读）」—— 一次最多几条、每条多少字、单会话累计多少 KB、单文件上限。数字来自 `LIMIT_SPECS`，**技能里一个数字都不写**，避免「技能写死 → 插件改了它不跟」的第二份真相。
- **两个随包脚本**：`frontmatter-assert.cjs`（记忆 frontmatter 断言：真有块 / 真能 YAML 解析 / 必填非空 / 未加引号的 `#` 这个静默杀手）与 `memory-audit.cjs`（索引断链、分类配比、整理阈值）。默认目录改读 `$SAGE_MEM_DIR`，找不到时明确报错而不是猜一个本机路径。

### 不变

- wire 协议、typert 契约（39 条 invocation）、remote 方法集、界面全部不变。
- 注入的**检索结果**一个字节都没动 —— 变的只是正文前多一行限额；引用纪律段的位置与措辞不变。
- 11 份 golden 夹具已按新行为重新生成（这是**有意改行为**，不是夹具漂移 —— 夹具逐字节守的正是「注入文本长什么样」）。

### 新增测试

- `recall-unit-test` 第 6 组 +2：传 `limits` 时出现上限行、不传时不硬塞（兼容旧调用方）。
- `release-test` 第 4 组 +2：白名单放行 `skills/` 子树，但 `skills-vendor/`、`my-skills/` 这类近邻路径仍被拒。
- `npm test` 断言数 4383 → 4385。

### 文档

- **默认 README 换成中文**（`README.md`），英文版搬到 `README.en.md` —— npm 页面与仓库首屏显示的都是中文那一份；两份顶部互相绝对链接（npm 页面上点得动）。
- **界面预览加两张图**：编辑抽屉、危险动作模态 —— 这两个界面此前在 README 里完全没有截图。现在 13 张展示图全部由真浏览器从仓库代码渲染。
- **致谢改成按代码进入仓库的顺序，把三位外部贡献者都写全**：LITMUS（最早的 Web 记忆管理界面）、mjztjzm（面板 i18n）、暮迟（打开记忆文件夹 / 注入短路闸门 / `interpolate: false`）。此前只写了第一位。

### 实测

- `npm test`：4385 passed / 0 failed（本机）。
- `check-skill.js`：通过（177 行；提醒低于建议区间 300–500，是有意的 —— 内容完整，不为凑数字注水）。
- `npm pack --dry-run`：72 个文件，`skills/` 的 3 个文件都在包内。
- 脱敏扫描 `skills/`：干净，零命中。
- 离线评测：退出码 0，判定「无退化」。

---

## 2.2.2

**主题：文档补齐 —— 决策记录可导航、remote 清单落地、i18n 遗留清单纠错、历史文档标注冻结。**

版本判定：2.2.2（PATCH）｜理由：纯文档（零运行时源文件）；不改任何代码行为｜运行时源文件 0｜护栏内

### 行为变更

- **无。**

### 文档

- `docs/decisions.md`：加**目录**（31 条一句话索引，并注明「编号不等于顺序」）；给 D21 补「后续：见 D29」（它的「三个 Gateway」已被 D29 的第四个覆盖）；新增 **D32「加一条 remote 的清单」** —— 6 个文件 + 4 处硬编码条数 + 为什么 remote 面不在契约里 + 字段面守卫与错误形态的边界指路。
- **D31 的 i18n 遗留清单纠错**：原来只写「记忆星图仍是中文」，实测 `50-shared-ui.js`（体检 / 注入调试 / 归档候选 / 保留名编辑）也仍是中文 —— D26 的清单里有 `50`，D31 分批时漏掉了。现已补记。
- `docs/review-2026-10-31-response.md`：顶部加「本文数字冻结于 2.1.21」，避免被当现状引用。

### 未做（有意）

- **README 双语正文行数对拍**：现有 `doc-consistency-test` 只比 h2 / h3 / 表格行数 / 图片序列。试过加「正文非空行数」，但中英文天然有差（实测 4 节行数不同），整篇比较必误报；按节比较要引入新的节解析，收益不抵风险。维持结构级。

### 文档

- **默认 README 换成中文**（`README.md`），英文版搬到 `README.en.md` —— npm 页面与仓库首屏显示的都是中文那一份；两份顶部互相绝对链接（npm 页面上点得动）。
- **界面预览加两张图**：编辑抽屉、危险动作模态 —— 这两个界面此前在 README 里完全没有截图。现在 13 张展示图全部由真浏览器从仓库代码渲染。
- **致谢改成按代码进入仓库的顺序，把三位外部贡献者都写全**：LITMUS（最早的 Web 记忆管理界面）、mjztjzm（面板 i18n）、暮迟（打开记忆文件夹 / 注入短路闸门 / `interpolate: false`）。此前只写了第一位。

### 实测

- `npm test`：4381 passed / 0 failed（本机，与 2.2.1 相同 —— 纯文档）。
- 离线评测：退出码 0，判定「无退化」。

---

## 2.2.1

**主题：三处写路径收敛到同一个 `prepareWrite`，读方法拒绝统一带 `.code`，写方法拒绝统一回执，日志出口归一。**

版本判定：2.2.1（PATCH）｜理由：内部重构 + 错误形态统一（不新增 remote / 参数 / 设置项 / 界面元素）；唯一可见变化是「名字不合法」从抛异常变成回执、异常对象上多了 `code`｜运行时源文件 5（`lib/index.js`、`memory/write-protocol.js`、`memory/access.js`、`autodream/engine.js`、`client/05-shared.js` + 产物）｜略超 PATCH 护栏（≤3），但性质是重构 + 一致性，不是新能力

### 行为变更

- **写入口的「名字不合法」不再抛异常，改为回执** `{ok:false, code:'invalid_name'}`：`writeFile` / `writeArchived` / `deleteFile` 三处。原来同一方法里「保留名回执、非法名抛异常」两种机制并存，而 JSDoc 写着「拒绝一律返回 `{ ok: false }`」—— 那句话当时是假的。
- **读入口的异常现在带 `.code`**：`readFile` / `readRaw` / `readArchived` / `starmap/readFile` 的拒绝从裸 `Error` 变成 `Error & { code }`（`invalid_name` / `reserved` / `not_found` / `io_error` / 闸门码）。
- **客户端判「文件不存在」改为优先看结构化码**：`isNotFoundError` 先看 `.code`（`not_found` / `missing` / `ENOENT`），文案正则只留兜底；`probeRemoteExists` 同时认「信封外层的 code」与「reject 里的 code」。这条链控制一次**写决策**（`{create:true}` 是否降级成覆盖写），以前只能靠正则匹配英文文案 —— 改一句措辞就会走错边。
- **日志前缀归一**：`autodream/engine.js` 手搓的第二套 logger 删除，改走 `warnLog`（前缀统一 `sage-mem: `，子系统名进正文）；`access.js` 的 `[sage-mem][debug]` 改为 `sage-mem: `，且 `SAGE_MEM_DEBUG` 从模块级常量改成**每次现读**（常量在「运行中打开开关」时会停在旧值）。

### 不变

- wire 协议、typert 契约、remote 方法集、界面全部不变。
- 三段写路径的**拒绝矩阵没有变**：保留名、影子文件、内容类型、体积、磁盘探针仍然逐一拒；变的只是顺序统一与「失败用哪种形态表达」。
- `writeRaw` 仍然只服务保留名（名字判据用 `rawName`），`writeFile` / `writeArchived` 仍用 `safeName`。

### 修复

- **同一个坏输入从三个写入口进去会报三个不同的「第一个错」**：内容类型检查原来排在 第 3 / 第 6 / 第 3 位，`writeRaw` 用的上限常量也不同。现在统一为 `prepareWrite` 的固定顺序：保留名 → 名字合法 → 目录闸 → 影子文件 → 内容类型 → 体积 → 磁盘探针。
- `lib/index.js` 999 → **955 行**（三处各约 30 行收敛成各约 12 行），组合根重新有了余量。

### 新增测试

- 无新增套件；`archive-test.mjs` 的两条从「必须抛」改成「必须回执」（行为变更的同步）。
- `npm test` 断言数保持 4381（形态变了，断言数不变）。

### 文档

- **默认 README 换成中文**（`README.md`），英文版搬到 `README.en.md` —— npm 页面与仓库首屏显示的都是中文那一份；两份顶部互相绝对链接（npm 页面上点得动）。
- **界面预览加两张图**：编辑抽屉、危险动作模态 —— 这两个界面此前在 README 里完全没有截图。现在 13 张展示图全部由真浏览器从仓库代码渲染。
- **致谢改成按代码进入仓库的顺序，把三位外部贡献者都写全**：LITMUS（最早的 Web 记忆管理界面）、mjztjzm（面板 i18n）、暮迟（打开记忆文件夹 / 注入短路闸门 / `interpolate: false`）。此前只写了第一位。

### 实测

- `npm test`：4381 passed / 0 failed（本机）。
- `client-render-test` 464/0；界面快照守卫 6/0（客户端只改错误判据，不改渲染）。
- 离线评测：退出码 0，判定「无退化」。

---

## 2.2.0

**主题：业务错误码归一 —— 三套命名法收成一套 snake_case，并建唯一清单 + 守卫。**

版本判定：2.2.0（MINOR）｜理由：**破坏性**（对外可见的 `code` 值改名 15 个），且新增 `lib/shared/codes.js` 作为唯一清单｜运行时源文件 8（`shared/codes.js` 新建 + `autodream/tools.js`、`memory/{archive,lock,reader,scan,util,watch}.js`）｜超出 PATCH 护栏（≤3），但性质是 MINOR，故不按 patch 发

### 行为变更（**破坏性**）

- **15 个业务码改名**（kebab / UPPER → snake_case）：
  `not-found`→`not_found`、`move-failed`→`move_failed`、`not-archived`→`not_archived`、
  `target-exists`→`target_exists`、`delete-failed`→`delete_failed`、`stat-failed`→`stat_failed`、
  `invalid-name`→`invalid_name`、`lock-unknown`→`lock_unknown`、`restore-failed`→`restore_failed`、
  `lock-table-unknown`→`lock_table_unknown`、`not-file`→`not_file`、`too-big`→`too_big`、
  `not-dir`→`not_dir`、`UNVERIFIED_OVERWRITE`→`unverified_overwrite`、`FLOOD`→`flood`。
- **同一概念不再有两个值**：`not_found`（reader 侧）与 `not-found`（archive 侧）合并；`too_big` 与 `too-big` 合并。
- **谁受影响**：直接读 `result.code` 的消费方。remote 方法名与 code **不在契约承诺内**（`docs/1.0.0-contract.md` §7 把界面与接口方法名列为 UI 管道），但这是本插件第一次动 code 值，单列。
- **有意保留的三类码**（见 `lib/shared/codes.js` 头注释）：Node errno（`ENOENT` / `EEXIST` / `EIO` …）、宿主的码（`FS_SANDBOX_DENIED` / `FS_STALE_VERSION`）、`Error.code`（`SAGE_MEM_UNVERIFIED_OVERWRITE` / `LOCK_TABLE_UNKNOWN` —— 与 errno 区分而保留 UPPER；`error.code` 与 `result.code` 是两个命名空间，不合并）。

### 不变

- wire 协议、typert 契约（39 条 invocation）、remote 方法集、界面、typert 类型名全部不变。
- **客户端无需改动**：它消费的码本来就是 snake_case（`invalid` / `missing` / `io_error` / `stale_version` …），映射表覆盖的正是那一批。

### 新增

- `lib/shared/codes.js`：30 个业务码的唯一清单 + `isKnownCode()`。
- `test/code-registry-test.mjs`（16 条，已登记）：lib 里每个 `code:` 字面量必须在清单里、不许 kebab / 未登记 UPPER、清单键=值；白名单与清单不重叠；六条反向对照。
- `npm test` 断言数 4365 → 4381。

### 文档

- **默认 README 换成中文**（`README.md`），英文版搬到 `README.en.md` —— npm 页面与仓库首屏显示的都是中文那一份；两份顶部互相绝对链接（npm 页面上点得动）。
- **界面预览加两张图**：编辑抽屉、危险动作模态 —— 这两个界面此前在 README 里完全没有截图。现在 13 张展示图全部由真浏览器从仓库代码渲染。
- **致谢改成按代码进入仓库的顺序，把三位外部贡献者都写全**：LITMUS（最早的 Web 记忆管理界面）、mjztjzm（面板 i18n）、暮迟（打开记忆文件夹 / 注入短路闸门 / `interpolate: false`）。此前只写了第一位。

### 实测

- `npm test`：4381 passed / 0 failed（本机）。
- 归一扫描：43 处替换 / 10 个文件；复查 kebab 业务码零残留。
- 离线评测：退出码 0，判定「无退化」。

---

## 2.1.25

**主题：契约守卫补上「字段面」—— 客户端 strict codec 与宿主 schema 逐条对表，补掉 5 处已漂的字段（其中一处是真 bug）。**

版本判定：2.1.25（PATCH）｜理由：修客户端 strict codec 与宿主 manifest 的字段不一致；原有对表只比方法集 / name:wire / typeSymbol / mode，**不比字段面**，所以漂了也没人报｜运行时源文件 2（`client/05-shared.js` / `client/20-codecs.js`）+ 产物重建｜护栏内

### 行为变更

- **修复真 bug：`writeArchived` 失败分支会被判成坏结果。** 宿主归档结果除 `ok` 外**全部 optional**（失败时没有 `file`），客户端却把 `file` 声明成必填 —— 一次失败的归档会让客户端抛 `missing field file`，把「归档失败」显示成「结果不合法」。现在按宿主 `archiveResultSchema` 对齐。
- **客户端 strict codec 补上宿主已有的字段**：`fileSchema` 加 `tags` / `locked`（少了它们，列表页的「按标签筛」与锁定按钮永远拿到 `undefined`）；`archivedFileSchema` 加 `tags`；`starmapStarSchema` 加 `archived`（+ `archivedAt` / `archivedReason` 可选）；`writeSchema` 加 `error`；`deleteSchema` 加 `error`。
- 客户端在**字段面**上变严格了。宿主这侧这些字段本来就是必填（zod strict），所以正常响应不受影响；只有「宿主没发」时才会从「静默拿到 undefined」变成「明确报错」。

### 不变

- wire 协议、typert 契约（39 条 invocation）、remote 方法集、界面全部不变。
- 27 条**故意宽松**的 codec（`objCodec` / `arrCodec`）保持原样 —— 「host 加字段不该让旧界面对整条调用报错」这个取舍没有被推翻，只是让它们从「恰好没有 fields」变成「被识别为宽松」。

### 新增测试

- `test/client-exec-test.mjs` 第 3 组新增字段面对表（+4 条）：把客户端 codec 的 `fields` 与宿主 zod v4 的 `_def.shape` 逐条比较（含列表包装的元素面）；带反向对照；并断言场上的宽松 codec 被识别出来（不是蒙对）。
- `npm test` 断言数 4361 → 4365。

### 文档

- **默认 README 换成中文**（`README.md`），英文版搬到 `README.en.md` —— npm 页面与仓库首屏显示的都是中文那一份；两份顶部互相绝对链接（npm 页面上点得动）。
- **界面预览加两张图**：编辑抽屉、危险动作模态 —— 这两个界面此前在 README 里完全没有截图。现在 13 张展示图全部由真浏览器从仓库代码渲染。
- **致谢改成按代码进入仓库的顺序，把三位外部贡献者都写全**：LITMUS（最早的 Web 记忆管理界面）、mjztjzm（面板 i18n）、暮迟（打开记忆文件夹 / 注入短路闸门 / `interpolate: false`）。此前只写了第一位。

### 实测

- 对表首跑就抓到 **5 处漂移**（`writeArchived` / `deleteArchived` / `memory/listFiles` / `listArchived` / `starmap/listStars`），补完后 12 条 strict result 全覆盖、0 漂移。
- `client-render-test` 464/0；界面快照守卫 6/0（codec 改动不影响渲染）。
- 离线评测：退出码 0，判定「无退化」。

---

## 2.1.24

**主题：autodream 写路径的文件名判据收敛到唯一实现 —— `a:b.md` 这类 NTFS 交替数据流名字不再能写进记忆目录。**

版本判定：2.1.24（PATCH）｜理由：修 `safeMemoryPath` 自己抄了第 5 份文件名判据（只拒两种分隔符与上跳），收敛到 `shared/md-name.js`；不改 wire 协议、不新增 remote / 参数 / 设置项 / 界面元素｜运行时源文件 1（`lib/autodream/tools.js`）｜护栏内

### 行为变更

- **写路径现在拒绝 7 类以前能过的名字**：冒号（`a:b.md` / `MEMORY.md:evil.md` —— NTFS 交替数据流，会写到看不见的隐藏流）、`? * | < > "`、控制字符。这是**模型可达**的路径（`write_memory` / `report_contradiction`），以前它们能一路走到 `join`。崩溃形态不是报错，是「写进去了但资源管理器里看不见」。
- **写路径现在接受 `a..md` 这类名字**（以前被 `includes('..')` 误拒）。`..` 在文件名中间是合法的，且已无路径分隔符，不构成穿越。
- 名字首尾空白仍会被去掉后判断（语义不变）。

### 不变

- wire 协议、typert 契约、remote 方法集、界面全部不变。
- `session-log.md` / `MEMORY.md` 的放行行为不变（它们本来就是合法文件名）。
- 隐藏文件仍然不写（`isPlainMdName` 允许、但 `safeMemoryPath` 保留 `startsWith('.')` 拒绝，这是业务约束，不是文件名合法性）。

### 新增测试

- `test/shared-parity-test.mjs` 第 1 组（+7 条）：把 `safeMemoryPath` 作为**第 5 个消费者**纳入对拍 —— 断言「不比基准宽」（接受基准拒绝的名字就是漂移，正是本版之前的 bug 形状）、「比基准严的项只有隐藏文件」、以及报告里的两个具体形状；两组反向对照证明判据会红。
- `npm test` 断言数 4354 → 4361。

### 文档

- **默认 README 换成中文**（`README.md`），英文版搬到 `README.en.md` —— npm 页面与仓库首屏显示的都是中文那一份；两份顶部互相绝对链接（npm 页面上点得动）。
- **界面预览加两张图**：编辑抽屉、危险动作模态 —— 这两个界面此前在 README 里完全没有截图。现在 13 张展示图全部由真浏览器从仓库代码渲染。
- **致谢改成按代码进入仓库的顺序，把三位外部贡献者都写全**：LITMUS（最早的 Web 记忆管理界面）、mjztjzm（面板 i18n）、暮迟（打开记忆文件夹 / 注入短路闸门 / `interpolate: false`）。此前只写了第一位。

### 实测

- `npm test`：4361 passed / 0 failed（本机）。
- 手工探针：`a.md` 收；`a:b.md` / `MEMORY.md:evil.md` / `a?.md` / `a.pdf` / `.hidden.md` 拒；`a..md` / `session-log.md` 收。
- 离线评测：退出码 0，判定「无退化」。

---

## 2.1.23

**主题：界面快照守卫断链修复 + 客户端作用域重名全量判据 + 死代码清除（纯内部，界面零变化）。**

版本判定：2.1.23（PATCH）｜理由：修「快照守卫的入口文件不存在、基线停在 10-27、3 屏全红」并补两条守卫，删掉从 2026-10-08 起从未执行的 25+53 行死代码；不改 wire 协议、不新增 remote / 参数 / 设置项 / 界面元素｜运行时源文件 2（`client/10-starmap-head.js` / `client/13-starmap-panel.js`，均为删除）｜护栏内

### 行为变更

- **无。** 三屏界面哈希与删除前**逐字节相同**（`files-list` 5a394cbf… / `autodream-settings` 434aee1a… / `audit` ef752c4a…），证明删掉的 78 行从未参与渲染。

### 不变

- wire 协议、typert 契约（39 条 invocation）、remote 方法集、界面与文案全部不变。
- `StarMap` 的活渲染路径仍是 `client/70-memory-panel.js` 直接 `h(StarmapRuntime.StarMap, { ctx: props.ctx })`；被删的是 `client/13-starmap-panel.js` 里那个**从不被返回**的 `apply` —— 它注册的 `settings.memory.starmap` 槽因此从未被注入过（`70-memory-panel.js:173` 的注释早已承认「本插件改用并列 tab 渲染星图，不再调用它」）。

### 修复

- **快照守卫断链**：`test/_client-snapshot.mjs` 的文档注释指向不存在的 `test/client-snapshot-test.mjs`，且它因 `_` 前缀被 `suite-registry-test` 的登记检查排除 —— 于是「3 屏全红」没有任何守卫能发现。现在：入口名自洽、基线重建（承认 2.1.22 的界面状态）、并在 `docs/release-checklist.md` 新增第 2.5 步强制每次发版跑一次。
- **死代码**：删 `client/13-starmap-panel.js` 的 `const inject` + `async function apply`（25 行）与 `client/10-starmap-head.js` 的第二套 codec + `TYPERT_REMOTE`（53 行）。

### 新增测试

- `test/suite-registry-test.mjs` 第 4 组（+3 条）：**辅助脚本文档里点名的 `test/*.mjs` 必须存在**，带反向对照。防的是「注释指向一个不存在的入口」这类静默漂移。
- `test/client-scope-test.mjs` 第 5 组（+4 条）：**每个作用域内的顶层声明不许重名**。作用域按分片前缀划分（`10/11/12/13` = StarmapRuntime IIFE，其余 = factory），实测覆盖 161 个顶层声明（原 14 名单只覆盖 8.5%）。重点守 `function` 重名 —— 它不抛 SyntaxError，是**静默覆盖**。带同作用域 / 跨作用域两组反向对照。
- `npm test` 断言数 4347 → 4354。

### 文档

- **默认 README 换成中文**（`README.md`），英文版搬到 `README.en.md` —— npm 页面与仓库首屏显示的都是中文那一份；两份顶部互相绝对链接（npm 页面上点得动）。
- **界面预览加两张图**：编辑抽屉、危险动作模态 —— 这两个界面此前在 README 里完全没有截图。现在 13 张展示图全部由真浏览器从仓库代码渲染。
- **致谢改成按代码进入仓库的顺序，把三位外部贡献者都写全**：LITMUS（最早的 Web 记忆管理界面）、mjztjzm（面板 i18n）、暮迟（打开记忆文件夹 / 注入短路闸门 / `interpolate: false`）。此前只写了第一位。

### 实测

- `npm test`：4354 passed / 0 failed（本机）。
- 删代码前后三屏快照哈希逐字节相同 —— 这是「只删不改」的机器证明。
- 快照守卫重建后 6 passed / 0 failed。
- 离线评测：退出码 0，判定「无退化」（`docs/retrieval-diagnostics.md` 本次未变）。

---

## 2.1.22

**主题：宿主没真正重启时写操作全挂 —— 客户端识别「陈旧宿主」并按旧协议安全降级（issue #10）。**

版本判定：2.1.22（PATCH）｜理由：修「升级 sage-mem 后，只要 DSH 宿主进程没有真正退出，记忆面板里任何写入都报 `gateway/arguments-invalid: unexpected "opts"`」；不改 wire 协议、不新增 remote / 参数 / 设置项 / 界面元素｜运行时源文件 3（`client/05-shared.js` / `client/70-memory-panel.js` / `client/55-i18n-memory.js`）｜护栏内

### 行为变更

- **根因不是 DSH 版本，是宿主进程里的旧 descriptor**：`@deepseek-ai/dsh-typert-loader` 把每个包的 TYPERT manifest **按包名缓存、进程内不失效**。在 DSH 开着的时候装上新版 sage-mem 之后，宿主进程里仍然是旧版（2.1.1）的 strict descriptor（`writeFile` 只有 `name` / `content` 两个 wire 字段），而浏览器侧是从磁盘现取的新客户端分片 —— 第三参 `opts` 在**网关参数校验阶段**就被挡掉，落盘一次都没发生。彻底退出 DSH（**含托盘常驻进程**；只关窗口不够）后重开即恢复，本版同时让写入**不再被这个状态卡死**。
- **陈旧宿主降级**：客户端只在收到 `gateway/arguments-invalid` 且文案点名 `unexpected "opts"` 时，按旧协议（两参）重试一次，并在面板提示「本次未做版本校验；彻底退出 DSH 后重开即可恢复」。其它网关错误（内容不合法等）照旧原样抛出，绝不重试。
- **降级不扩大风险**：`{create:true}` 在旧宿主上没有 create 语义，重试前先用 `readFile` / `readRaw` 探一次存在性 —— 目标已存在就明确报「同名文件已经存在」，**不发生任何覆盖写**；没有探针的 create 写一律不降级；探针只认「明确的 not-found」（ENOENT 类文案），权限 / IO 读失败同样不降级 —— 读不到不能当成不存在。
- 覆盖四个写入口：活动记忆保存、新建记忆（含「建立索引骨架」）、归档件原样保存、保留名（MEMORY.md / session-log.md）原样保存；中英双语文案同步。

### 不变

- wire 协议、typert 契约（39 条 invocation）与宿主侧行为一字未改；新鲜宿主上仍然带 `expectedRevision` / `create` 走 2.1.2 以来的写协议。
- 冲突 / 自动归档 / 自动做梦 / 星图 / 体检等其它路径不变；`stale_revision` 的「不自动重试覆盖」原则不变 —— 降级只在「宿主根本不认识第三个参数」时发生，不碰真正的版本冲突。

### 新增测试

- `test/issue-10-stale-host-test.mjs`（66 条，已登记 `npm test`）：把 `client/05-shared.js` 跑进 VM，用假宿主逐条覆盖 —— 新宿主只调一次带 opts；陈旧宿主带 `expectedRevision` 降级成功（第二次第三参退成 `undefined`）；create 目标不存在 → 探针 → 旧协议写成功；create 目标已存在 → 只发生被拒的那一次、结果 `already_exists`、**零旧协议覆盖写**；没有探针的 create 直接抛原错误；探针只认明确的 ENOENT（权限 / IO / EACCES 一律不降级）；`input-invalid` 不重试；「返回值 `{ok:false,error}`」与「rejection」两种失败形态各覆盖一遍；四个入口接线 + 双语键位静态守卫。
- 修前红：同一套件在 2.1.21 上是 **7 passed / 30 failed**（helper 不存在）；实现后 66/66。

### 文档

- **默认 README 换成中文**（`README.md`），英文版搬到 `README.en.md` —— npm 页面与仓库首屏显示的都是中文那一份；两份顶部互相绝对链接（npm 页面上点得动）。
- **界面预览加两张图**：编辑抽屉、危险动作模态 —— 这两个界面此前在 README 里完全没有截图。现在 13 张展示图全部由真浏览器从仓库代码渲染。
- **致谢改成按代码进入仓库的顺序，把三位外部贡献者都写全**：LITMUS（最早的 Web 记忆管理界面）、mjztjzm（面板 i18n）、暮迟（打开记忆文件夹 / 注入短路闸门 / `interpolate: false`）。此前只写了第一位。

### 实测

- **真机复现**（隔离 home + DSH 0.2.1-rc.5 运行时 + sage-mem 2.1.21）：装 2.1.1 启动 → 运行中升级到 2.1.21 → 新页面点「+ 添加记忆」保存，稳定复现 `RemoteError: typert gateway: memory/writeFile: args fields do not match the descriptor: unexpected "opts"`；同一进程内重载页面依然失败；**彻底重启宿主进程**后同一步骤成功。
- **真机三轮才通过（两个只有 E2E 才抓得到的坑，已写进测试）**：
  1. 第一版只判 **rejection** → 真机上网关失败其实是 remote 的**返回值** `{ok:false, error}`（api-gateway 的 RemoteResult 语义），降级一次都没触发；
  2. 第二版识别对了，但降级调用只传两个位置参数 → 客户端 remote 代理当场报 `client api: memory/writeFile expected 3 argument(s), got 2`（它按**客户端描述符**校验位置参数个数）→ 旧协议调用必须保留第三参位置、显式传 `undefined`（JSON 里自然缺席）；
  3. 第三版真机通过：**陈旧宿主**下新建成功并显示降级提示；同名新建明确拒绝且文件 SHA-256 逐字节不变；**重启宿主**后正常路径只发一次带 `opts` 的写、提示「已保存」；编辑路径照旧带 `expectedRevision`。
- `npm test`：4280 → **4347 passed / 0 failed**；离线评测 `eval-retrieval --mode all --baseline` 退出 0（无退化，本版没动检索）。
- 证据：只改客户端三片，`lib/` 零改动 —— 宿主契约与其它套件不受影响。

## 2.1.21

**主题：文件列表的展开按钮接上业务回调 —— 点击不再抛 `ReferenceError: setExpanded is not defined`。**

版本判定：2.1.21（PATCH）｜理由：修「点活动卡片展开/收起直接报错」的界面缺陷；无新对外面、无契约变化｜运行时源文件 3（`client/72-files-view.js` / `client/70-memory-panel.js` / `client/50-shared-ui.js`）｜护栏内

### 行为变更

- `FilesView` 不再自己引用 `setExpanded`（那个名字在拆分后属于父组件的闭包，早就不可见），改为接收**业务回调** `onToggleExpanded(file)`；父组件用**函数式 setState** + 新的纯函数 `mergeExpanded`（`client/50-shared-ui.js`）合并展开状态，避免读到旧闭包里的过期 `expanded`。
- 结果：点击活动卡片能在展开 / 收起之间切换（`data-clamp` 1 → 0 → 1），不会再抛未定义标识符。

### 不变

- 归档卡片的编辑 / 恢复 / 删除、筛选条、四种空态、悬浮与点外部关闭等交互路径不变；三屏 DOM 快照未重生成（本次没有改变静态结构）。

### 新增测试

- `test/review-211-q16-test.mjs`（30 条，已登记 `npm test`）：用 VM 真渲染源组件后直接调 `Card.props.onToggle('a.md')` —— 修前抛 `ReferenceError: setExpanded is not defined`；修后断言展开状态真的翻转、再点一次收起、点 B 只展开 B；另加「快照式合并」的反向对照（旧写法会把另一条的展开状态丢掉）与一条定点 `no-undef` 判据（旧写法能被静态判据抓到）。

### 文档

- **默认 README 换成中文**（`README.md`），英文版搬到 `README.en.md` —— npm 页面与仓库首屏显示的都是中文那一份；两份顶部互相绝对链接（npm 页面上点得动）。
- **界面预览加两张图**：编辑抽屉、危险动作模态 —— 这两个界面此前在 README 里完全没有截图。现在 13 张展示图全部由真浏览器从仓库代码渲染。
- **致谢改成按代码进入仓库的顺序，把三位外部贡献者都写全**：LITMUS（最早的 Web 记忆管理界面）、mjztjzm（面板 i18n）、暮迟（打开记忆文件夹 / 注入短路闸门 / `interpolate: false`）。此前只写了第一位。

### 实测

- 修前红：11 passed / 16 failed（两条路径 —— 直调 `Card.props.onToggle` 与真渲染后点击 —— 都抛同一个 `ReferenceError`）。
- 修后：单跑 30/30；`npm test`：4250 → **4280 passed / 0 failed**。
- 边界：本次修的是**行为**（能展开）；没有做真实浏览器截图走查（客户端测试是源组件 VM 执行）。

## 2.1.20

**主题：星图按需绘制接上入场与回放调度 —— 时间基准统一、回放改状态就标脏、静止时不排帧。**

版本判定：2.1.20（PATCH）｜理由：修「入场动画只推进两帧、诞生回放一帧都不画」的显示缺陷；无新对外面、无契约变化｜运行时源文件 1（`client/13-starmap-panel.js`）｜护栏内

### 行为变更

- **入场动画真的推进**：入场起始时刻 `t0` 与 `requestAnimationFrame` 回调的 `ts` 原先来自两个时间原点（`Date.now` vs rAF 的单调时钟），相位算出来是 `-1699999998.983`，只画了两帧就停。现在统一用 `performance.now` 的单调时钟，入场按帧推进到结束。
- **诞生回放每改一次状态就画一帧**：回放循环只更新 reveal，而 renderer 的 setter 只改变量、不标脏，所以回放期间 `renderCalls=0`。现在 `startReplay` 先 `markDirty` 唤醒绘制循环，回放进度改用 rAF 的 `ts`。
- **没有常驻空转**：只有「入场未结束 / 回放激活 / 有脏标记」时才继续安排下一帧；静止时一帧都不排。
- **页面隐藏时暂停、可见时恢复**（`visibilitychange`）；回放停止后补一帧全亮，保证最终状态可见。

### 不变

- 星图的 DOM 结构与三屏快照不变（本次未重生成任何快照）；筛选、尺寸变化、hover 的原有唤醒路径不变；数据与布局计算未动。

### 新增测试

- `test/review-211-q15-test.mjs`（28 条，已登记 `npm test`）+ `test/_client-vm-harness.mjs`（伪时钟 / 假 WebGL 的客户端 VM 夹具）：入场帧推进、回放每次状态变更都触发绘制（`renderCalls > 0` 或 `markDirtyCalls > 0`）、停止后不再排帧；反向对照：静止 40 帧不画、hover 单独唤醒一帧、隐藏不空转 / 回来补帧。
- 修前红：18 passed / 10 failed（相位 `-1699999998.983`、入场只 2 帧、回放 `renderCalls=0`、无 `visibilitychange` 处理）。

### 文档

- **默认 README 换成中文**（`README.md`），英文版搬到 `README.en.md` —— npm 页面与仓库首屏显示的都是中文那一份；两份顶部互相绝对链接（npm 页面上点得动）。
- **界面预览加两张图**：编辑抽屉、危险动作模态 —— 这两个界面此前在 README 里完全没有截图。现在 13 张展示图全部由真浏览器从仓库代码渲染。
- **致谢改成按代码进入仓库的顺序，把三位外部贡献者都写全**：LITMUS（最早的 Web 记忆管理界面）、mjztjzm（面板 i18n）、暮迟（打开记忆文件夹 / 注入短路闸门 / `interpolate: false`）。此前只写了第一位。

### 实测

- 修后单跑 28/28；`npm test`：4222 → **4250 passed / 0 failed**。
- 边界：**没有做真实 GPU 截图验证**（本次是受控 VM 调度断言）。另外检查到一个相关但**未修、也未计入已验证缺陷**的问题：WebGL 的 `uTime` 用 epoch 毫秒喂 `float`，在 `1.7e12` 量级 ulp ≈ 131072 ms，900 ms 的渐亮窗口会整个落在 1 个 ulp 内 → WebGL 后端的渐亮实际是瞬亮。建议单独开一小版（改相对基准时间 + 同步改顶点断言）。

## 2.1.19

**主题：原子替换继承原文件权限 —— 面板保存不再把 `0600` 的记忆文件放宽成 `0644`。**

版本判定：2.1.19（PATCH）｜理由：修「替换原 inode 时丢掉权限位」的安全缺陷；不新增 remote / 设置项｜运行时源文件 1（`lib/memory/util.js`）｜护栏内

### 行为变更（POSIX 系统）

- **替换已有文件时继承它的权限**：`writeFileAtomic` 现在先按原文件的 mode 建目录里的临时文件、再 `rename` 替换（旧实现用默认 mode 建临时文件，`umask=022` 时 `0600` 的记忆保存一次就变成 `0644`）。
- **新建文件用保守模式 `0600`**：经 `writeFileAtomic` 新建的（记忆正文、`MEMORY.md` 索引、状态文件、台账、冲突记录、检查点、自动做梦配置）都只有本人可读写 —— 这些都属本人私有数据。
- **不跟随符号链接取 mode**（避免「读别人的 mode 来给自家文件」这类奇怪路径）。

### 不变

- 文件内容、原子替换语义、临时名 + rename 的可见性保证不变；替换后的 inode 身份语义照旧。
- **Windows 上 mode 位没有意义**，行为不变；ACL / owner / Windows 权限**不在**本版的保证范围（另行定义）。

### 新增测试

- `test/review-211-q18-test.mjs`（7 条常规 + 6 条 POSIX-only，已登记 `npm test`）：`0600` 保存后仍是 `0600`；错误路径不放宽权限；新建默认模式符合约定；已有硬链接备份不被写穿。
- 权限位断言按**运行时探测**决定是否执行（Windows 上 mode 位无意义 → 显式 SKIP 并计数，不静默跳过也不让 Windows 变红）；Windows 上用机制断言（注入 `lstat` 视图，断言临时文件按原 mode 建立、chmod 后 rename）给出同等覆盖。

### 文档

- **默认 README 换成中文**（`README.md`），英文版搬到 `README.en.md` —— npm 页面与仓库首屏显示的都是中文那一份；两份顶部互相绝对链接（npm 页面上点得动）。
- **界面预览加两张图**：编辑抽屉、危险动作模态 —— 这两个界面此前在 README 里完全没有截图。现在 13 张展示图全部由真浏览器从仓库代码渲染。
- **致谢改成按代码进入仓库的顺序，把三位外部贡献者都写全**：LITMUS（最早的 Web 记忆管理界面）、mjztjzm（面板 i18n）、暮迟（打开记忆文件夹 / 注入短路闸门 / `interpolate: false`）。此前只写了第一位。

### 实测

- 修前红（机制断言，Windows 可执行）：临时文件未按原 mode 建立 → 5 passed / 2 failed。
- `npm test`：4215 → **4222 passed / 0 failed**。
- 边界：`0600` 的**真实验证**在 Linux CI（本机 Windows 无法造出有意义 mode 位；本机也无 WSL / docker）。

## 2.1.18

**主题：体检复用「实际索引定位」规则 —— 索引文件叫 `memory.md` 时不再把它自己报成漏索引 / 无 frontmatter。**

版本判定：2.1.18（PATCH）｜理由：修「同一目录里两套索引判据互相矛盾」的体检误报缺陷；不新增 remote / 工具｜运行时源文件 2（`lib/autodream/audit.js` / `lib/memory/index-file.js`）｜护栏内

### 行为变更

- **索引识别收口到一处**：`lib/memory/index-file.js` 新增 `isIndexName()` / `resolveIndexNames()`（大小写归一、规范名优先；目录里同时存在多个大小写变体时**明确报冲突**，而不是随意挑一个）。体检（`auditMemoryDir`）改为用**真实索引名**读取、按名字归一排除索引 —— 不再硬编码 `MEMORY.md`、也不再拿精确字符串比较。
- 体检报告新增字段 `indexFile` / `indexConflicts`；冲突计入 `problems` 并出现在格式化输出里。
- 这样索引合法地叫 `memory.md` / `MEMORY.MD` 时，它不会被当成「普通记忆漏索引」+「无 frontmatter」报两遍。

### 不变

- 其它体检项（漏索引、type 与前缀不一致、CRLF、断链、hash 危险、strays、unreadable…）判据与文案不变；真实记忆漏索引仍照常报（反向对照）。
- 索引文件的内容格式、命名约定不变。

### 新增测试

- `test/review-211-q17-test.mjs`（41 条，已登记 `npm test`）：`memory.md` / `MEMORY.md` 两种索引名体检结果一致（问题数与非问题项相同）；真记忆漏索引、type 与前缀不一致仍报（反向对照）；`resolveIndexNames` 的纯函数判据覆盖规范化与冲突分支；大小写敏感性用运行时探测（`fsIsCaseInsensitive`），不靠 `process.platform` 猜。

### 文档

- **默认 README 换成中文**（`README.md`），英文版搬到 `README.en.md` —— npm 页面与仓库首屏显示的都是中文那一份；两份顶部互相绝对链接（npm 页面上点得动）。
- **界面预览加两张图**：编辑抽屉、危险动作模态 —— 这两个界面此前在 README 里完全没有截图。现在 13 张展示图全部由真浏览器从仓库代码渲染。
- **致谢改成按代码进入仓库的顺序，把三位外部贡献者都写全**：LITMUS（最早的 Web 记忆管理界面）、mjztjzm（面板 i18n）、暮迟（打开记忆文件夹 / 注入短路闸门 / `interpolate: false`）。此前只写了第一位。

### 实测

- 修前红：17 passed / 24 failed（`memory.md` 当索引时 `problems=2`、`unlisted` / `noFrontmatter` 里含索引本身、`indexFile` 为 `undefined`）。
- 修后：单跑 41/41；`npm test`：4174 → **4215 passed / 0 failed**。
- 边界：Windows 的 NTFS 不区分大小写，**物理「双索引共存」在本机造不出来** —— 测试**显式断言这一事实**（不静默跳过），冲突判定逻辑用纯函数在本地验过，物理执行分支留给 Linux CI。

## 2.1.17

**主题：扫描失败不再被渲染成「完整搜索、没有命中」—— 「检索不可用」与「记忆里没有」分开说。**

版本判定：2.1.17（PATCH）｜理由：修「目录级 I/O 失败被降级成空结果」的误导缺陷（模型会以为「记忆里没有匹配项」）；不新增工具 / 参数｜运行时源文件 2（`lib/memory/scan.js` / `lib/tools/memory-tools.js`）｜护栏内（非注释改动 115 行）

### 行为变更

- **扫描结果带「完整性」**：新增 `scanMemoryDirDetailed()` / `scanMemoryFilesDetailed()`，返回 `{ files, complete, errors, skipped, missing, namesKey }`；旧的数组签名保留为兼容包装（其它调用点不动）。
- **契约拍板**（写进测试）：目录**不存在** = 合法空库（`complete:true, missing:true`，行为与之前一致）；`ENOTDIR` / `EACCES` 等目录级失败 = **检索不可用**（`complete:false` + `errors`），**不落缓存**（避免把一次失败记成「目录是空的」）。
- **`search_memory` 如实转达**：目录级失败时返回 `{ ok:false, code:'memory_unavailable', error, coverage:{ complete:false, errors } }`，渲染文案改成「检索失败：记忆目录读不了……这是『检索不可用』，不代表记忆里没有匹配项」；单条目被策略跳过计入 `skippedFiles`，与目录级失败分开统计。

### 不变

- 空目录仍是「成功、零命中」；正常检索的候选、排序、分页、失效信息都不变。
- 注入链与星图扫描没有改动（仍走原签名）—— 本版只收口审查点名的 `scanMemoryDir` 与 `search_memory` 这一条工具面。

### 新增测试

- `test/review-211-q14-test.mjs`（38 条，已登记 `npm test`）：真实 `ENOTDIR`（路径被普通文件占住）→ 工具返回 `ok:false` + `complete:false` + `errors:[{code:'ENOTDIR'}]` 且渲染为「检索不可用」；目录不存在 → 成功零命中 + 说明；注入式 `EACCES` 失败后恢复能重新扫到并命中（证明失败没被缓存）；单条目跳过与目录失败分开计数（反向对照）。

### 文档

- **默认 README 换成中文**（`README.md`），英文版搬到 `README.en.md` —— npm 页面与仓库首屏显示的都是中文那一份；两份顶部互相绝对链接（npm 页面上点得动）。
- **界面预览加两张图**：编辑抽屉、危险动作模态 —— 这两个界面此前在 README 里完全没有截图。现在 13 张展示图全部由真浏览器从仓库代码渲染。
- **致谢改成按代码进入仓库的顺序，把三位外部贡献者都写全**：LITMUS（最早的 Web 记忆管理界面）、mjztjzm（面板 i18n）、暮迟（打开记忆文件夹 / 注入短路闸门 / `interpolate: false`）。此前只写了第一位。

### 实测

- 修前红（原始树副本）：`scanMemoryDirDetailed` 不存在；`ENOTDIR` 场景下工具仍 `ok:true, complete:true, searched:0, hits:[]`，渲染「检索面：all；扫了 0 份记忆」。
- 修后：同一场景 `ok:false`、`coverage.complete:false`、`errors` 带 `ENOTDIR`。
- `npm test`：4136 → **4174 passed / 0 failed**。

## 2.1.16

**主题：主动摘要检索不再被「自动注入名额」截断 —— 翻页能取全，注入侧的上限仍照旧。**

版本判定：2.1.16（PATCH）｜理由：修「主动检索与自动注入共用同一个上限函数，导致候选被截断且翻页取不回」的召回缺陷；不新增工具 / 参数 / 设置项｜运行时源文件 2（`lib/memory/search.js` / `lib/memory/retrieval.js`）｜护栏内

### 行为变更

- **摘要排序与「注入名额」解耦**：新增 `rankSummaries()`（只排序、不截断），`selectRelevant()` 改为「排序后取前 `MAX_RESULTS`」——**自动注入侧的条数语义一字未变**。
- 主动检索（`search_memory` / `retrieve`，`scope=summary`）现在在**完整合格候选**上应用工具自己的 `limit` / `cursor`：`SAGE_MEM_MAX_RESULTS=3` 而库中 7 份摘要全命中时，翻页能取到全部 7 条（旧实现只返 3 条、`nextCursor=null`、`complete=true`，丢掉的候选永远取不回）。

### 不变

- 排序函数本身的评分与排序规则不变；自动注入的条数、预算、去重语义不变（测试里同进程对照：`selectRelevant` 在 1 / 3 / 10 下仍只返回 1 / 3 / 7）。
- 检索结果字段、`coverage` 形状、cursor 语义不变；离线评测无退化。

### 新增测试

- `test/review-211-q13-test.mjs`（28 条，已登记 `npm test`）+ `test/_q13-child.mjs`（子进程夹具：在干净环境变量下验证注入侧，不被宿主进程的 `SAGE_MEM_MAX_RESULTS` 污染）：`MAX_RESULTS=1 / 3 / 10` 下主动检索完整翻页结果相同；每页不重复、不漏候选；与注入侧条数对照。
- 修前红：15 passed / 13 failed（`MAX_RESULTS=1` 与 `3` 时 `candidates=1 / 3`、`nextCursor=null`、翻页只拿到 `[1]` / `[3]`）。

### 文档

- **默认 README 换成中文**（`README.md`），英文版搬到 `README.en.md` —— npm 页面与仓库首屏显示的都是中文那一份；两份顶部互相绝对链接（npm 页面上点得动）。
- **界面预览加两张图**：编辑抽屉、危险动作模态 —— 这两个界面此前在 README 里完全没有截图。现在 13 张展示图全部由真浏览器从仓库代码渲染。
- **致谢改成按代码进入仓库的顺序，把三位外部贡献者都写全**：LITMUS（最早的 Web 记忆管理界面）、mjztjzm（面板 i18n）、暮迟（打开记忆文件夹 / 注入短路闸门 / `interpolate: false`）。此前只写了第一位。

### 实测

- 修后单跑 28/28；`npm test`：4108 → **4136 passed / 0 failed**；`eval-retrieval --mode all --baseline` **exit 0（无退化）**。

## 2.1.15

**主题：检查点句柄只表达一次身份 —— 句柄必须能定位到真实文件，不再给出不存在的 `tasks/WORKING.md`。**

版本判定：2.1.15（PATCH）｜理由：修「注入给模型的读取指令指向不存在的路径」（恢复路径等于失效）；无新对外面、无契约变化｜运行时源文件 1（`lib/memory/checkpoint.js`）｜护栏内

### 行为变更（**说法变更**）

- 注入文本里的检查点句柄从
  `检查点 <id>（revision N）：读 tasks/<id>/WORKING.md，续做前先读`
  改成
  `检查点 revision N：状态根下 tasks/<id>/WORKING.md，续做前先读`
  —— **id 只出现一次**（放在完整相对路径里），并显式标出相对路径的基准是「状态根下」。
- 预算（≤160 字节）不够时按优先级退化：先丢项目名，再丢「续做前先读」提示；**路径与 revision 永不截断**。旧实现在 64 字符 taskId 时把路径退成 `tasks/WORKING.md`（短、也含 id，但真实布局里没有这条路径）。
- 新增 `parseCheckpointHandle()`：把句柄解析回 `{ taskId, revision }`，与生成共用同一条规则，让「句柄能不能定位真实文件」这件事**可以被断言**（旧测试只断言「≤160 字节 + 包含 id」，正是这么放它过去的）。

### 不变

- 检查点文件布局（`<状态根>/tasks/<taskId>/WORKING.md`）、读写 API、注入位置与时机不变；只是句柄文案变了。
- `test/fixtures/recall-golden/checkpoint-handle.txt` 与 `test/inject-test.mjs` 里固定旧说法的断言已同步更新（**说法变更，不是行为退化**，断言名保留）。

### 新增测试

- `test/review-211-q12-test.mjs`（30 条，已登记 `npm test`）：**写检查点 → 取句柄 → `parseCheckpointHandle` 解析 → `checkpointPathFor` 定位 → 读回**，覆盖最大 64 字符 id / 中文项目名 / 长 revision 三种形状；断言句柄 ≤160 字节**且**能定位到刚写下的真实文件。旧退化句柄（`读 tasks/WORKING.md`）与缺基准标记的裸相对路径都必须解析失败（反向对照）。

### 文档

- **默认 README 换成中文**（`README.md`），英文版搬到 `README.en.md` —— npm 页面与仓库首屏显示的都是中文那一份；两份顶部互相绝对链接（npm 页面上点得动）。
- **界面预览加两张图**：编辑抽屉、危险动作模态 —— 这两个界面此前在 README 里完全没有截图。现在 13 张展示图全部由真浏览器从仓库代码渲染。
- **致谢改成按代码进入仓库的顺序，把三位外部贡献者都写全**：LITMUS（最早的 Web 记忆管理界面）、mjztjzm（面板 i18n）、暮迟（打开记忆文件夹 / 注入短路闸门 / `interpolate: false`）。此前只写了第一位。

### 实测

- 修前红：把 `checkpoint.js` 退回上一版跑同一套件 → 15 passed / 15 failed（失败项直接打出旧句柄 `…读 tasks/WORKING.md`）。
- 修后：单跑 30/30；`npm test`：4078 → **4108 passed / 0 failed**。

## 2.1.14

**主题：观测代次与投递账分开推进 —— 被去重的轮次也推进观测，消息缩短时能识别「上下文被压缩了」。**

版本判定：2.1.14（PATCH）｜理由：修「压缩漏判导致同一题不再注入」的召回缺陷，注入预算与去重语义不变｜运行时源文件 2（`lib/recall/state.js` / `lib/recall/injector.js`）｜护栏内

### 行为变更

- **每次 assemble 先推进「观测代次」**（`lastObservedMessageCount`），与「投递账」分开：以前 `messageCount` 记的是「上一次**见效**时」的消息数，只在有内容提交时更新 —— 于是「2 条时注入过 → 涨到 20 条（同题被去重、没有投递）→ 压缩回 10 条」这种路径比较的是 10 与 2，判不出「刚被压缩过」，同题再也不注入。
- 现在：观测到消息数**下降**就清掉签名与预算，同题可以重新注入；只有**成功投递**才推进 delivered 账（去重仍按它工作，不会因为观测推进就重复注入）。
- 未发生压缩时行为不变：同题仍被抑制。

### 不变

- 注入预算、候选选择、去重签名的语义不变；`SAGE_MEM_MAX_*` 配置不变。
- **「消息条数不下降的压缩」仍然不可识别**（作者既有的声明边界，本版没有扩大）；本版覆盖的是「条数确实下降了」这一类。

### 新增测试

- `test/review-211-q08-test.mjs`（19 条，已登记 `npm test`）：核心场景 2 → 20（被去重、无投递）→ 10 必须重新注入；预算被拒 / 零命中轮次之后发生压缩也要能识别；未缩短时同题仍被抑制、不串会话（反向对照）。

### 文档

- **默认 README 换成中文**（`README.md`），英文版搬到 `README.en.md` —— npm 页面与仓库首屏显示的都是中文那一份；两份顶部互相绝对链接（npm 页面上点得动）。
- **界面预览加两张图**：编辑抽屉、危险动作模态 —— 这两个界面此前在 README 里完全没有截图。现在 13 张展示图全部由真浏览器从仓库代码渲染。
- **致谢改成按代码进入仓库的顺序，把三位外部贡献者都写全**：LITMUS（最早的 Web 记忆管理界面）、mjztjzm（面板 i18n）、暮迟（打开记忆文件夹 / 注入短路闸门 / `interpolate: false`）。此前只写了第一位。

### 实测

- 修前红：13 passed / 6 failed（`firstInjected=true / at20Injected=false / after20to10Injected=false / storedMessageCount=2`）。
- 修后：同一段复现 → `after20to10Injected=true`。
- `npm test`：4059 → **4078 passed / 0 failed**。

## 2.1.13

**主题：状态根一次解析、显式传给所有子模块 —— 面板与引擎不再各读一套配置。**

版本判定：2.1.13（PATCH）｜理由：修「`SAGE_MEM_STATE_DIR` 只对部分模块生效」的配置一致性与数据保护缺陷；不新增设置项 / remote｜运行时源文件 4（`lib/memory/config.js` / `lib/memory/lock.js` / `lib/autodream/engine.js` / `lib/assembly/autodream-mount.js`）｜护栏说明：比 3 个上限多一个装配点（验收要求「装配时一次解析并显式传给子模块」，该文件只 +7 行）

### 行为变更

- **`SAGE_MEM_STATE_DIR` 现在真的对整个状态面生效**：装配期一次解析 `{memoryDir, stateRoot, sessionsRoot}` 并**显式传**给自动做梦引擎、锁表、台账、冲突队列、任务检查点与回滚快照 —— 不再出现「配置模块读自定义状态根、而引擎和锁表仍按记忆目录的父目录去拼默认 `.sage-mem`」这种两套配置并存。审查复现里的 `engineRoot/lockFile` 现在都指向自定义根，面板快照与引擎策略一致。
- **更改状态根不自动迁移旧数据**：新根优先，旧的 `.sage-mem` 原样保留但不再读取，启动时打印一行提示点名旧根里还有哪些数据（`autodream.json` / `locked.json` / `access.json` / `settings.json` / `autodream` / `tasks` / `conflicts` …）。要保留请手动移动。
- 默认布局下行为不变：默认根仍是 `<记忆目录的上一层>/.sage-mem`，**默认根里不会新增任何文件**。

### 不变

- 状态目录下的文件布局与格式、锁语义（2.1.12）、设置优先级（2.1.11）、自动做梦的策略与报告格式都不变。
- README 双语补了一段「状态根的范围与迁移」（原先只写了「状态目录（配置、台账、锁…）」这一句、没写清范围与迁移口径）。

### 新增测试

- `test/review-211-q09-test.mjs`（31 条，已登记 `npm test`）：自定义状态根下跑配置、锁、台账、冲突、检查点、快照**完整往返**；引擎与面板读到同一个 `autoArchive` 策略；默认根下不新增文件（反向对照）；旧根存在时报提示且旧文件逐字节不动。

### 文档

- **默认 README 换成中文**（`README.md`），英文版搬到 `README.en.md` —— npm 页面与仓库首屏显示的都是中文那一份；两份顶部互相绝对链接（npm 页面上点得动）。
- **界面预览加两张图**：编辑抽屉、危险动作模态 —— 这两个界面此前在 README 里完全没有截图。现在 13 张展示图全部由真浏览器从仓库代码渲染。
- **致谢改成按代码进入仓库的顺序，把三位外部贡献者都写全**：LITMUS（最早的 Web 记忆管理界面）、mjztjzm（面板 i18n）、暮迟（打开记忆文件夹 / 注入短路闸门 / `interpolate: false`）。此前只写了第一位。

### 实测

- 修前红（干净副本）：13 failed / 15 passed —— `engineRoot`/`lockFile` 指向默认 `.sage-mem`；面板快照 `autoArchive=report` 而引擎 `off`；默认根多出 `autodream.json` / `locked.json` / `autodream`；旧根无提示。
- 修后：审查报告附录的 Q09 段 → `engineRoot=lockFile=custom-state`、`engineAutoArchive=off`、`panelSnapshotAutoArchive=off`。
- `npm test`：4028 → **4059 passed / 0 failed**。
- 边界：迁移是「不自动搬」，不是「自动搬」——审查也只要求规则确定，这里选的是**最不冒险**的那条（不碰用户已有数据，只提示）。

## 2.1.12

**主题：锁表并发不再丢更新；锁表损坏返回「未知」并暂停自动归档 —— 不再把「不知道」当成「都没锁」。**

版本判定：2.1.12（PATCH）｜理由：修「并发上锁丢更新」与「坏表当成全解锁继续归档」的数据保护缺陷；锁文件格式不变、不新增 remote / 设置项｜运行时源文件 3（`lib/memory/lock.js` / `lib/memory/archive.js` / `lib/index.js`）｜护栏内（非注释改动 114 行）

### 行为变更

- **并发上锁不再丢**：锁表是整文件 read-modify-write，原先两个并发各自读到旧表、后写的盖掉先写的、两边都报成功（实测 12 次并发只剩 1 条）。现在按锁表路径分键串行（复用 `lib/memory/util.js` 的 `createWriteQueue`），**12 次并发成功就有 12 条**；不同记忆目录互不阻塞。
- **「保护状态未知」与「确实没有锁」分开**：新增 `readLockState()` —— `ok` / `missing`（仅 `ENOENT`，确实没有锁）/ `unknown`（坏 JSON、权限失败、路径被占成目录……）。锁表 `unknown` 时：
  - **自动 / 手动归档一律拒绝**并返回 `lock-unknown`（不再把保护状态当空集合继续删）；
  - `setLocked` 拒绝写入（`lock-table-unknown`），**坏文件逐字节不动**，不会被静默重置成一条；
  - 面板仍可读：`listFiles` / `archiveCandidates` 照常返回，并带出 `lockedUnknown` / `lockedError` + 一条日志说明。

### 不变

- 锁文件的位置与格式（`<状态根>/locked.json`）、`nameKey` 归一、`setLocked` 的返回形状、候选计算逻辑都不变；锁仍然表示「拒绝归档」。

### 新增测试

- `test/review-211-q05-test.mjs`（27 条，已登记 `npm test`）：12 个并发不同文件上锁 → 12 条全在；坏表 → `readLockState.status='unknown'`、`readLockSet` 抛 `LOCK_TABLE_UNKNOWN`、`setLocked` 拒绝且坏文件逐字节不变、归档返回 `lock-unknown`；正常表路径反向对照。
- **一条旧断言被点名翻转**：`test/race-guards-test.mjs` 的 R08 原本写 `locked.length >= 1` 并注明「丢一条是已声明的取舍」—— 那等于把本缺陷钉成正确行为，现改为「3 并发必须 3/3 全在」。

### 文档

- **默认 README 换成中文**（`README.md`），英文版搬到 `README.en.md` —— npm 页面与仓库首屏显示的都是中文那一份；两份顶部互相绝对链接（npm 页面上点得动）。
- **界面预览加两张图**：编辑抽屉、危险动作模态 —— 这两个界面此前在 README 里完全没有截图。现在 13 张展示图全部由真浏览器从仓库代码渲染。
- **致谢改成按代码进入仓库的顺序，把三位外部贡献者都写全**：LITMUS（最早的 Web 记忆管理界面）、mjztjzm（面板 i18n）、暮迟（打开记忆文件夹 / 注入短路闸门 / `interpolate: false`）。此前只写了第一位。

### 实测

- 修前红：新套件因 `readLockState` 不存在直接崩；并发段 12 次全报成功而盘上只有 1 条。修后：并发 `persisted=12`。
- `npm test`：4002 → **4028 passed / 0 failed**。
- 边界：面板**还没有**展示「锁状态异常」的位置（客户端未动，本次只保证宿主侧语义正确 + 日志出声）；跨进程并发仍不在支持范围。

## 2.1.11

**主题：面板注入上限「保存 → 重启」后真的生效 —— 启动解析与面板 pending 共用同一份判据。**

版本判定：2.1.11（PATCH）｜理由：修「设置写进去了、重启也永远不加载」的功能缺陷；不新增 remote / 设置项（面板字段与 2.0.x 相同）｜运行时源文件 3（`lib/memory/config.js` / `lib/settings.js` / `lib/index.js`）｜护栏内（非注释改动 139 行）

### 行为变更

- **持久设置现在真的进入启动解析**：`resolveLimits()` 把「持久设置（`settings.json`）> 环境变量 > 默认值」合成一份判据；`getSettings` 的 `pendingLimits` 与启动时的生效常量用**同一份**函数。面板保存 `maxResults=3` 后重启，`getSettings` 与注入链看到的都是 3 —— 不再是「UI 永久显示『待重启』、而重启永远不会加载它」。
- **坏设置给明确诊断、不静默回默认**：启动期的问题 + 读 `settings.json` 的错误 + 逐项非法/越界说明，去重后经 `limitDiagnostics` 一起给出（宿主侧）。

### 不变

- 五个上限仍然是**模块加载时**读、改完要重启 DSH 才生效（这个语义没变，变的是「重启确实会加载」）。
- 环境变量仍可单独使用；面板字段、remote 方法、`restartRequired` 的含义都不变。

### 新增测试

- `test/review-211-q04-test.mjs`（40 条，已登记 `npm test`）：五个字段分别做「保存 → **另起新 Node 进程**读取」；无设置文件、非法 JSON、环境变量与持久值同时存在时的优先级；坏值诊断文本能被读到；`restartRequired` 在保存后为 false（反向对照：现值 = 待生效值）。
- `test/env-contract-test.mjs` 补了 home 隔离：否则开发机 `~/.sage-mem/settings.json` 会污染「默认值」断言（这不是改判据，是把夹具关进沙箱）。

### 文档

- **默认 README 换成中文**（`README.md`），英文版搬到 `README.en.md` —— npm 页面与仓库首屏显示的都是中文那一份；两份顶部互相绝对链接（npm 页面上点得动）。
- **界面预览加两张图**：编辑抽屉、危险动作模态 —— 这两个界面此前在 README 里完全没有截图。现在 13 张展示图全部由真浏览器从仓库代码渲染。
- **致谢改成按代码进入仓库的顺序，把三位外部贡献者都写全**：LITMUS（最早的 Web 记忆管理界面）、mjztjzm（面板 i18n）、暮迟（打开记忆文件夹 / 注入短路闸门 / `interpolate: false`）。此前只写了第一位。

### 实测

- 修前红：19 passed / 21 failed（子进程读到 `current=10 / pending=3 / restartRequired=true`）。
- 修后：审查报告附录 `current-repro.mjs` 的 Q04 段 → `current=3 / pending=3 / restartRequired=false`。
- `npm test`：3962 → **4002 passed / 0 failed**。
- 边界：`limitDiagnostics` 目前**只在宿主 API 与日志可见**，面板还没有展示它的位置（客户端文案留待下一批界面工作）；问题本身（值不生效）已修完。

## 2.1.10

**主题：建立索引骨架改为一次意图调用 —— 缺目录能建、已有索引一字不动、读失败不再被当成「可以覆盖」。**

版本判定：2.1.10（PATCH）｜理由：修「前端把任意读取失败当作不存在，再去调用可覆盖的写」的边界缺陷；不新增 remote 方法、不新增对外面（复用 2.1.2 的 `writeRaw(…, {create:true})`）｜运行时源文件 2（`lib/memory/write-protocol.js` / `client/70-memory-panel.js`）｜护栏内

### 行为变更

- **「建立索引骨架」变成服务端一次意图调用**：`writeRaw(name, content, { create: true })` 在创建分支里先 `mkdir -p` 记忆目录再走 `createIfAbsent`；缺目录不再抛 `ENOENT`，**已有索引读不到内容却照旧报错**。
- 前端不再用「先读一次、失败就当成不存在、于是可以写」这条判断 —— 它只调用上面这一个意图接口：撞名得到明确的 `already_exists`（不覆盖），其它读取错误原样报出。
- 索引已存在时**逐字节不变**（含大小写变体），创建竞争只有一个胜者。

### 不变

- 不新增 remote 方法、不动 typert 契约条目总数（仍 39 条）与既有计数测试——审查建议的 `ensureIndexSkeleton` 语义被复用到既有的 `writeRaw` 创建分支上，对外面一个都没多。
- 面板按钮位置与文案不变；非索引文件不受影响。

### 新增测试

- `test/review-211-q10-test.mjs`（29 条，已登记 `npm test`）：全新安装（memory 目录不存在）能初始化；已有索引逐字节不变；读取权限失败**不触发覆盖**；创建竞争唯一胜者 + 另一方得到「已存在」；`create:false` 的旧路径行为不变（反向对照）。
- `test/client-render-test.mjs` 的假宿主 `writeRaw` 补上 `createIfAbsent` 语义（旧 mock 忽略第三参、一律覆盖；改的是 mock 与真宿主对齐，断言意图不变）。
- 修前红：9 passed / 20 failed（复现审查 Q10：`writeRaw('MEMORY.md')` 在目录不存在时抛 `ENOENT`）。

### 文档

- **默认 README 换成中文**（`README.md`），英文版搬到 `README.en.md` —— npm 页面与仓库首屏显示的都是中文那一份；两份顶部互相绝对链接（npm 页面上点得动）。
- **界面预览加两张图**：编辑抽屉、危险动作模态 —— 这两个界面此前在 README 里完全没有截图。现在 13 张展示图全部由真浏览器从仓库代码渲染。
- **致谢改成按代码进入仓库的顺序，把三位外部贡献者都写全**：LITMUS（最早的 Web 记忆管理界面）、mjztjzm（面板 i18n）、暮迟（打开记忆文件夹 / 注入短路闸门 / `interpolate: false`）。此前只写了第一位。

### 实测

- `npm test`：3933 → **3962 passed / 0 failed**。
- 边界：本版只覆盖「建立索引骨架」这一条路径；文件列表里其它「先读后写」的调用点没有同类问题（它们都需要先读到内容才能编辑，读失败本来就是错误）。

## 2.1.9

**主题：撤销绑定「原裁决标记」—— 后来有人改过那份标记时，撤销返回 `stale_decision`，不再删掉别人的判断。**

版本判定：2.1.9（PATCH）｜理由：修数据完整性缺陷（撤销会把后来写入的有效性标记一起删掉，让本应失效的记忆重新取得注入资格）；契约 additive（记录多一个可选的标记快照字段），无删除字段｜运行时源文件 4（`lib/index.js` / `lib/memory/arbitrate.js` + `client/50-shared-ui.js` / `client/55-i18n-memory.js` 的提示文案）｜护栏内

### 行为变更

- **撤销前先确认「当前标记仍属于我当时那次裁决」**：裁决时记录下文件版本与标记前后快照；撤销时比对 —— 只有正文变化（别人改了别处）时照常撤销、**不丢正文**；标记被重写（`invalid_at` / `superseded_by` 变了）时**拒绝撤销**并返回 `stale_decision`，把「后来的那份判断」原样留下，交给用户比较。
- 老记录（没有 `decidedAt`、没有快照）保持旧行为：仍可撤销 —— 宁可保留一个宽口径的撤销，也不把历史数据变成永远撤不掉。

### 不变

- 正常撤销（标记未被改动）的行为、返回形状不变；冲突记录仍只增字段、版本号仍为 1；裁决串行化（2.1.8）与「先写文件、后改记录」的顺序不变。

### 新增测试

- `test/review-211-n01-test.mjs`（38 条，已登记 `npm test`）：原标记未变可撤销；仅正文变化不丢正文；`invalid_at` 被改 / `superseded_by` 被改时撤销被拒（`stale_decision`）且后来的标记逐字节保留；老记录（无快照）仍可撤销（反向对照）。
- 修前红：19 passed / 14 failed（复现审查 N01：真实 Gateway 裁决成功 → 手工把标记改成 `invalid_at: 2026-10-30…` + `superseded_by: c.md` → 撤销返回 ok，后来写入的标记被删）。

### 文档

- **默认 README 换成中文**（`README.md`），英文版搬到 `README.en.md` —— npm 页面与仓库首屏显示的都是中文那一份；两份顶部互相绝对链接（npm 页面上点得动）。
- **界面预览加两张图**：编辑抽屉、危险动作模态 —— 这两个界面此前在 README 里完全没有截图。现在 13 张展示图全部由真浏览器从仓库代码渲染。
- **致谢改成按代码进入仓库的顺序，把三位外部贡献者都写全**：LITMUS（最早的 Web 记忆管理界面）、mjztjzm（面板 i18n）、暮迟（打开记忆文件夹 / 注入短路闸门 / `interpolate: false`）。此前只写了第一位。

### 实测

- `npm test`：3895 → **3933 passed / 0 failed**。
- 边界：本版保证「不删别人的标记」；两份冲突都落在同一个文件上的**撤销所有权**由 2.1.8 的串行化 + 本版的操作身份共同覆盖，跨进程仍不在支持范围。

## 2.1.8

**主题：同一矛盾的裁决按冲突 id 串行 —— 两个相反裁决不再「都成功、两方同时失效」。**

版本判定：2.1.8（PATCH）｜理由：修「同一条记录被两个并发请求各写一次、只有最后一份收据留下」的数据一致性缺陷；无新对外面、无契约变化｜运行时源文件 3（`lib/index.js` / `lib/memory/arbitrate.js` / `lib/memory/util.js`）｜护栏内

### 行为变更

- **同一冲突的裁决全程串行**：`invalidate` / `undo` / `dismiss` / `remove` 以 conflict id 为键排队，「读记录 → 写记忆 → 写收据」在队列内一次做完，队列内**重新读状态**。并发的相反裁决（一方标 `a.md`、另一方标 `b.md`）现在只有一方提交成功，另一方返回明确的 `invalid_transition`，不再出现「两边都 `ok:true`、两份正文都带 `invalid_at`、记录只记得最后一个」。
- **两条拒绝语义**（防止标记失去撤销入口）：已标失效的记录不能再被 `dismiss` 覆盖，也不能直接 `removeRecord`（坏记录仍可清理）。
- 涉及**相同记忆文件**的不同冲突之间也做了文件级协调：两个都合法的裁决不会因文件级 CAS 互相误拒。

### 不变

- 单请求裁决的行为、返回形状、冲突记录字段与版本号（v=1）全部不变；typert 契约没有新增字段或入参。
- 「先写文件、后改记录」的顺序不变；写失败仍返回对象、不抛。

### 新增测试

- `test/review-211-n02-test.mjs`（58 条，已登记 `npm test`）：相反并发只一方成功、败方记忆**不被标失效**、只发生一次有效写入、**写入最大并发 = 1**（「确实串行」的实质证据）；两个不同文件的两个合法裁决都能提交（反向对照，不因 CAS 互相拒）；已标失效记录不能被 dismiss / remove；单请求正常路径。
- 修前红：36 passed / 22 failed（`[{"ok":true},{"ok":true}]`、`writes=2`、`maxActive=2`、记录只留最后一份）。

### 文档

- **默认 README 换成中文**（`README.md`），英文版搬到 `README.en.md` —— npm 页面与仓库首屏显示的都是中文那一份；两份顶部互相绝对链接（npm 页面上点得动）。
- **界面预览加两张图**：编辑抽屉、危险动作模态 —— 这两个界面此前在 README 里完全没有截图。现在 13 张展示图全部由真浏览器从仓库代码渲染。
- **致谢改成按代码进入仓库的顺序，把三位外部贡献者都写全**：LITMUS（最早的 Web 记忆管理界面）、mjztjzm（面板 i18n）、暮迟（打开记忆文件夹 / 注入短路闸门 / `interpolate: false`）。此前只写了第一位。

### 实测

- 审查报告 `new-repro.mjs` 的 N02 段用「等两个写入都到达」的 barrier 来构造并发 —— 串行修复后该 barrier 会**永久等待**（第二个写入根本不会发生），这是修复生效的直接后果。因此本版没有复跑那个脚本，改用等价但无 barrier 的断言，并额外统计写入次数与最大并发。
- `npm test`：3837 → **3895 passed / 0 failed**。
- 边界：**跨进程**并发仍不在支持范围（沿用仓库既有声明），由宿主的 `replaceIfVersion` 兜底；本版保证的是同一进程内多个客户端 / 多个 RPC 的竞争。

## 2.1.7

**主题：回滚的「不支持硬链接」降级不再退成 `rename` 覆盖 —— 排他移动只剩一份实现。**

版本判定：2.1.7（PATCH）｜理由：修内容覆盖缺陷（整目录回滚时可能把已有的旧归档覆盖掉），内部原语合并，无新对外面、无契约变化｜运行时源文件 2（`lib/autodream/rollback.js` / `lib/memory/util.js`）｜护栏内

### 行为变更

- **回滚把快照后新增的文件「停进档案馆」时，目标已存在不再被覆盖**：`link` 返回 EPERM / ENOTSUP / EXDEV 等「不支持硬链接」的错误时，旧实现直接 `rename(from,to)` —— POSIX rename 会盖掉已有目标。现在统一走 `moveFileExclusive`：`link` 不可用就退到 `COPYFILE_EXCL` / `wx` 排他复制，校验完成后才删源；**无法识别的错误直接失败，不默认 rename**。
- 撞名时换退役名保留两份（旧归档逐字节保住），复制失败保留源。

### 不变

- 回滚的目录范围、快照格式、保护快照生成时机、成功返回形状不变；正常的 `rename` 快路径仍在（同卷、无撞名时行为与之前一致）。
- 归档 / 恢复的排他落位（2.1.5 的 `takeOverSource`）不受影响 —— 本版把两者的「排他移动」收敛成同一份实现，删掉了 rollback 的私有副本（注释「与 util 一致」不再失实）。

### 新增测试

- `test/review-211-q11-test.mjs`（39 条，已登记 `npm test`）：对 EEXIST / EPERM / ENOTSUP / EXDEV / EIO 分支逐一注入；断言**已有归档逐字节保持**、撞名换退役名、复制失败保留源、未知错误不落到覆盖路径。含正常回滚路径反向对照。

### 文档

- **默认 README 换成中文**（`README.md`），英文版搬到 `README.en.md` —— npm 页面与仓库首屏显示的都是中文那一份；两份顶部互相绝对链接（npm 页面上点得动）。
- **界面预览加两张图**：编辑抽屉、危险动作模态 —— 这两个界面此前在 README 里完全没有截图。现在 13 张展示图全部由真浏览器从仓库代码渲染。
- **致谢改成按代码进入仓库的顺序，把三位外部贡献者都写全**：LITMUS（最早的 Web 记忆管理界面）、mjztjzm（面板 i18n）、暮迟（打开记忆文件夹 / 注入短路闸门 / `interpolate: false`）。此前只写了第一位。

### 实测

- 修前红：同一套件在上一版树上 **19 failed**（复现审查 Q11：只对待停文件的 `link` 注入 EPERM，其余读写真实执行 → 返回 `ok:true`、`parked=1`、`skipped=0`，而 `archiveContent` 从 B（旧归档）变成 A（当前 extra））。
- `npm test`：3798 → **3837 passed / 0 failed**。
- 边界：EPERM / ENOTSUP / EXDEV 是故障注入，未做真实网络盘 / 跨卷兼容测试（与审查报告的边界一致）。

## 2.1.6

**主题：归档的「彻底删除」改用内容身份（归档代次 @ 正文 revision）—— 展示时间不再当版本。**

版本判定：2.1.6（PATCH）｜理由：修「旧确认删掉新内容」的数据丢失缺陷；契约 additive（列表每条多一个必填 `revision`、删除多一个入参），无删除字段、无改名｜运行时源文件 7（`lib/memory/archive.js` / `lib/memory/scan.js` / `lib/index.js` / `lib/typert.host.js` + `client/20-codecs.js` / `client/30-descriptors.js` / `client/70-memory-panel.js`）｜护栏外说明：一条 wire 契约变更必须同时覆盖 host manifest + handler + 存储层 + 客户端镜像，压不到 3 个；非注释新增 100 行 / 删除 44 行

### 行为变更

- **归档列表每条带 `revision`**：内容身份 = 归档代次 + 正文字节 SHA-256（去留痕后）。「彻底删除」必须把它原样交回宿主 —— 只带展示时间（`archivedAt`）的旧确认会被拒绝并返回 `stale-confirm`，不再可能删掉「同时间戳的另一版」或「同一分钟内重新归档的新版」。
- **删除前再核对一次内容身份**：接管实物之后复核内容仍对应用户确认过的那一版（关掉 check-then-delete 窗口）；被替换过就拒绝，并保住新版本。
- **面板确认条改为带内容身份提交**：二次确认仍保留，但交互确认不再替代服务端版本验证。

### 不变

- 归档 / 恢复 / 文件名 / `archived_at` 元数据 / 归档目录结构不变；老归档件（没有留痕的）的 `revision` 按当前内容派生，仍可正常列出与删除。
- 旧字段全部保留：旧客户端只传两个参数会收到明确的 `stale-confirm` 拒绝，**不会静默删错**。

### 新增测试

- `test/review-211-q07-test.mjs`（46 条，已登记 `npm test`）：同时间戳不同正文必须拒绝；同分钟重新归档必须拒绝旧确认；校验后被替换也要保住新版本；当前未变化版本可正常删除（反向对照）；老数据（无留痕）仍可删。
- **两条旧断言被点名修改**：`test/archive-test.mjs` 10b 原本把「只带 `archived_at` 就能删」钉成正确行为（正是本缺陷），改为带 revision 并新增「缺 revision 被拒」；`test/client-render-test.mjs` 2b 的 fixture / fake remote 补上 revision 并断言请求确实带内容身份。

### 文档

- **默认 README 换成中文**（`README.md`），英文版搬到 `README.en.md` —— npm 页面与仓库首屏显示的都是中文那一份；两份顶部互相绝对链接（npm 页面上点得动）。
- **界面预览加两张图**：编辑抽屉、危险动作模态 —— 这两个界面此前在 README 里完全没有截图。现在 13 张展示图全部由真浏览器从仓库代码渲染。
- **致谢改成按代码进入仓库的顺序，把三位外部贡献者都写全**：LITMUS（最早的 Web 记忆管理界面）、mjztjzm（面板 i18n）、暮迟（打开记忆文件夹 / 注入短路闸门 / `interpolate: false`）。此前只写了第一位。

### 实测

- 修前红：同一套件跑在上一版树上 = 20 passed / 26 failed（复现审查 Q07：A 改成相同 `archived_at` 的 B 后提交旧时间戳 → 返回 ok、B 消失）。
- `npm test`：3747 → **3798 passed / 0 failed**。
- 边界：本版只做「删除」的内容身份；归档侧的排他落位与恢复的事务移动在 2.1.5 已发。跨进程锁仍不在支持范围（沿用仓库既有声明）。

## 2.1.5

**主题：恢复归档改成事务移动 —— 先接管源并逐字节核对，再排他落位；绝不「按名字」删源。**

版本判定：2.1.5（PATCH）｜理由：修内容丢失缺陷（恢复过程中源被改写时，新版本两个位置一起消失），无新对外面、无契约变化｜运行时源文件 3（`lib/memory/archive.js` / `lib/memory/util.js` / `lib/autodream/audit.js`）｜护栏内（非注释改动 +81/−30）

### 行为变更

- **恢复成功时退役的是「本次接管的那份私有副本」，不再是「此刻叫 `archive/a.md` 的那个文件」**：落位之后被别的操作写进归档区的新版本会留在归档区（旧实现会把它删掉）。
- 恢复失败新增两个返回码：`changed`（源在读取后被改写 —— 回滚本次恢复，不删别人内容）与 `restore-failed`（落位失败且归还失败 —— 内容留在私有名上，错误里点名路径）。两者都保证**至少一份原文可定位**。
- 落位目标被新建占住（EEXIST）时：拒绝覆盖，归档源原样退回原名。

### 不变

- 归档侧行为不变（与恢复共用同一个事务原语，既有 R06 保证照旧，测试里有反向对照）。
- 归档 / 恢复的成功返回形状、文件名、`archived_at` 元数据、面板交互不变。

### 新增测试

- `test/review-211-q06-test.mjs`（43 条，已登记 `npm test`）：在**四个交错点**注入「源被改成 B」——读源后 / 接管前 / 接管后 / 目标落位后，断言最终留下的字节（任何路径都不丢 B）；EEXIST / EIO / 归还失败 / 崩溃残留各验一份可定位原文；含正常路径与归档侧反向对照。
- 体检把 `.restoring-` 私有名残留与既有的 `.archiving-` 一并报出（只报不删），新增一条断言。

### 文档

- **默认 README 换成中文**（`README.md`），英文版搬到 `README.en.md` —— npm 页面与仓库首屏显示的都是中文那一份；两份顶部互相绝对链接（npm 页面上点得动）。
- **界面预览加两张图**：编辑抽屉、危险动作模态 —— 这两个界面此前在 README 里完全没有截图。现在 13 张展示图全部由真浏览器从仓库代码渲染。
- **致谢改成按代码进入仓库的顺序，把三位外部贡献者都写全**：LITMUS（最早的 Web 记忆管理界面）、mjztjzm（面板 i18n）、暮迟（打开记忆文件夹 / 注入短路闸门 / `interpolate: false`）。此前只写了第一位。

### 实测

- 修前红：同一套件在 base 上 **16 failed**（复现审查 Q06 的 `restore` 返回 `ok:true`、活动文件是 A、归档源已不存在）。
- `npm test`：3704 → **3747 passed / 0 failed**。
- 边界：本版不引入跨进程锁，也不把进程内队列当作外部编辑器的全局锁 —— 只靠「rename 接管 + 内容核对」这条文件系统级做法；恢复与外部编辑器的竞争仍可能发生，但任何路径都不会再静默丢掉唯一一份内容。

## 2.1.4

**主题：自动整理里所有「模型可调用」的读取分支统一走句柄读取闸门 —— 检查与读取之间被换成链接或别的文件时一律拒绝。**

版本判定：2.1.4（PATCH）｜理由：修读取边界缺陷（返回值可能含记忆目录外内容），无新对外面｜运行时源文件 1（`lib/autodream/tools.js`）｜护栏内

### 行为变更

- **自动整理的三个读取分支**（`read_memory`、`list_memory`、`report_contradiction` 取两份正文）与注入链、面板**同一条句柄闸门**：先过 `inspectMemoryEntry`（lstat + 体积 + 保留名身份），再用 `readVerified` 在**同一个句柄**上 `fstat` 核对身份与大小后读取。
- 检查与读取之间被换成符号链接 / 目录联接 / 另一个文件时，**拒绝读取**并给出明确错误；返回值不再可能包含记忆目录外的内容。
- 合法读取（含分页、清单、矛盾记录）行为不变。

### 不变

- 工具名 / 参数 / 返回格式不变；注入链与面板原本就走着同一闸门（1.6.3 的 `readVerified`），本版只是把**自动整理这条腿**接上。
- 硬链接仍不拦（与 `inspectMemoryEntry` 的既有取舍一致），只在日志里提示内容可能被外部改到。

### 新增测试

- `test/review-211-n03-test.mjs`（26 条 + 1 条 Windows 运行时探测跳过，已登记 `npm test`）：对三个读取分支逐一做故障注入 —— 同尺寸替换、更大文件替换、检查后删除；断言返回值**绝不含**目录外合成哨兵。Windows 无符号链接权限，用 `rename` 换文件的等价手法覆盖身份不变式；真符号链接分支运行时探测、Linux CI 真跑。
- 反向对照：三个分支的合法读取全部正常；不换文件时矛盾记录照常落盘。

### 文档

- **默认 README 换成中文**（`README.md`），英文版搬到 `README.en.md` —— npm 页面与仓库首屏显示的都是中文那一份；两份顶部互相绝对链接（npm 页面上点得动）。
- **界面预览加两张图**：编辑抽屉、危险动作模态 —— 这两个界面此前在 README 里完全没有截图。现在 13 张展示图全部由真浏览器从仓库代码渲染。
- **致谢改成按代码进入仓库的顺序，把三位外部贡献者都写全**：LITMUS（最早的 Web 记忆管理界面）、mjztjzm（面板 i18n）、暮迟（打开记忆文件夹 / 注入短路闸门 / `interpolate: false`）。此前只写了第一位。

### 实测

- 修前红（同一矩阵 7 条）：`read_memory` 同尺寸替换返回 `OUTSIDE_…`、大文件替换返回 20041 字符且含哨兵、`list_memory` 出现 `OUTSIDE_LIST_TITLE`、`report_contradiction` 记录里存进 `OUTSIDE_REPORT_SENTINEL`。
- `npm test`：3678 → **3704 passed / 0 failed**。
- 边界：本版覆盖「自动整理工具」这条读取面；`readStarDir` / 星图扫描不在本版（它们已由 1.6.3 的星图闸门覆盖）。

## 2.1.3

**主题：自动整理的「读到哪一版」与「读到哪份正文」收成同一个入口 —— 不再把 A 的正文绑到 B 的版本上。**

版本判定：2.1.3（PATCH）｜理由：修数据丢失缺陷，无新对外面、无契约变化｜运行时源文件 1（`lib/autodream/tools.js`）｜护栏内

### 行为变更

- **读取期间文件版本变过时，读到的正文不再被当作可覆盖依据**：`read_memory` 仍返回正文，但随后的 `write_memory` 会拒绝写回并留一条待人工判定的冲突记录 —— 不再出现「读到 A、按 B 的版本写回去、把 B 静默覆盖」。
- 未发生修改时行为不变：正常读 → 正常写回，守卫用的就是读到内容的版本。

### 不变

- 工具名、参数、返回格式、注入行为、记忆文件格式全部不变。
- 宿主 `fs` 契约目前**没有**「原子 read-with-version」原语（`readText` 只回正文），本版按审查给的兜底路径实现：`stat → read → stat` 夹住实际读取，两次版本相同才认「内容 = 那个版本」；将来宿主提供该原语应优先使用。

### 新增测试

- `test/review-211-q01-test.mjs`（25 条，已登记 `npm test`）：受控宿主 fs（版本 = 正文字节 SHA-256、条件写校验真实内容），分别控制 `before-stat→read`、`read→after-stat`、`after-stat→write` 三个窗口；判据是**盘上最后留下的是哪份字节**，发生修改时 B 必须保留。
- 反向对照：全程无人改盘时可正常写入，且守卫版本 = 读到内容的 SHA；`stat` 不返回版本时拒绝覆盖（不拿当前版本补票）。

### 文档

- **默认 README 换成中文**（`README.md`），英文版搬到 `README.en.md` —— npm 页面与仓库首屏显示的都是中文那一份；两份顶部互相绝对链接（npm 页面上点得动）。
- **界面预览加两张图**：编辑抽屉、危险动作模态 —— 这两个界面此前在 README 里完全没有截图。现在 13 张展示图全部由真浏览器从仓库代码渲染。
- **致谢改成按代码进入仓库的顺序，把三位外部贡献者都写全**：LITMUS（最早的 Web 记忆管理界面）、mjztjzm（面板 i18n）、暮迟（打开记忆文件夹 / 注入短路闸门 / `interpolate: false`）。此前只写了第一位。

### 实测

- 修前红（真实复现形态）：`read=A old`、`write=已写入`、`humanBPreserved=false`（审查报告 Q01 的 `readA=true / guardEqualsB=true / humanBPreserved=false`）。
- `npm test`：3653 → **3678 passed / 0 failed**。
- 边界：窗口内恰逢外部修改时，写回会变成人工冲突（这是预期语义，不是退化）；无宿主 `fs` 服务时仍然没有守卫（未扩大本版范围）。

## 2.1.2

**主题：面板保存改为「读时版本」乐观锁 —— 内容在别处被改过时保存被拒绝，不再静默覆盖。**

版本判定：2.1.2（PATCH）｜理由：修数据丢失缺陷；契约只做 **additive**（新增可选入参 `WriteOpts`、读结果 `revision`、结构化冲突码），无新对外面、无删除字段｜运行时源文件 7：实现 3（`lib/memory/write-protocol.js` 新增 / `lib/index.js` / `client/70-memory-panel.js`）+ strict 契约声明镜像 4（`lib/typert.host.js`、`client/20-codecs.js`、`client/30-descriptors.js`、`lib/autodream.js` 再导出层）｜护栏外说明：strict schema 不声明的新字段在传输层会被剥掉/拒收，声明与实现是同一件事，不可拆

### 行为变更

- **面板保存不再静默覆盖**：编辑器打开时记住「这份正文是哪一版」（正文字节 SHA-256），保存时带回；这期间文件被别处改过时返回 `stale_revision`，**当前内容逐字节不变**，编辑框与草稿原地保留并提示查看当前版本，**不自动重试覆盖**。活动记忆、归档文件、`MEMORY.md` 三个入口一致。
- **新建同名不再覆盖**：新建走 `createIfAbsent`，撞名返回 `already_exists`。
- **旧调用方不受影响**（additive）：不传期望版本的调用仍按旧行为写入，但宿主落一条 warn —— 不再存在「静默无守卫覆盖」这条路而不出声。

### 不变

- 活动记忆 / 归档 / `MEMORY.md` 的文件格式不变；remote 方法名与必填入参不变；写入仍是原子替换（临时名 + rename）。
- 注入、检索、工具面、配置项零改动。

### 新增测试

- `test/review-211-q02-test.mjs`（39 条，已登记 `npm test`）：活动文件 / 归档文件 / `MEMORY.md` 三组「旧读后新写」都被拒绝且当前内容逐字节不变；`createIfAbsent` 撞名明确失败；无并发保存成功并回新 revision（反向对照）；缺文件时 `createIfAbsent` 成功、二次撞名失败。
- 契约对拍：三个写方法都声明了 `WriteOpts` 入参、三个读结果都带 `revision`（`client-exec-test` / `contract-binding-test` 覆盖）。
- 修前红：8 passed / 31 failed（`readFile` 无 revision、旧快照保存 `ok:true`、`B` 被覆盖、`MEMORY.md` 可被覆盖、描述符无 `WriteOpts`）。

### 文档

- **默认 README 换成中文**（`README.md`），英文版搬到 `README.en.md` —— npm 页面与仓库首屏显示的都是中文那一份；两份顶部互相绝对链接（npm 页面上点得动）。
- **界面预览加两张图**：编辑抽屉、危险动作模态 —— 这两个界面此前在 README 里完全没有截图。现在 13 张展示图全部由真浏览器从仓库代码渲染。
- **致谢改成按代码进入仓库的顺序，把三位外部贡献者都写全**：LITMUS（最早的 Web 记忆管理界面）、mjztjzm（面板 i18n）、暮迟（打开记忆文件夹 / 注入短路闸门 / `interpolate: false`）。此前只写了第一位。

### 实测

- 审查报告附录 `current-repro.mjs` 的 Q02 段调用的是**旧协议**（不传 revision），因此仍打印 `ok:true` —— 这正是 additive 契约的预期（旧调用方兼容 + warn）；面板路径（新协议）由新测试覆盖。
- `npm test`：3614 → **3653 passed / 0 failed**。
- 边界：本版只做面板路径的乐观锁；跨进程文件锁不在本版（与 Q06 / N02 的队列问题分开处理）。

## 2.1.1

**主题：DSH Go 手机端两处硬伤 —— 主按钮文字在手机宿主上不可见；兼容表补到 0.2.1-rc.4/rc.5。**

版本判定：2.1.1（PATCH）｜理由：只改样式兜底色与声明表，无行为/契约/注入变化｜运行时源文件 **1**（`client/40-styles.js`）+ 构建产物 `lib/client.js` + `package.json` 的 `dsh.compatibility.dshReleases`

### 行为变更

- **`.smem-btn-primary` 的文字色改成前景令牌链** `var(--dsw-alias-label-primary-foreground, var(--dsw-alias-bg-base, #10131a))`。原来写 `color: var(--dsw-alias-bg-base, #fff)` —— **借的是页面底色变量当文字色**，只是桌面宿主的配对碰巧成立；**DSH Go 的网页岛屿没按桌面那套注入 `--dsw-alias-bg-base`**，兜底 `#fff` 生效，白字压在浅蓝品牌色上，整颗按钮看起来是**一块空白蓝色方块**（「+ 添加记忆」在标题栏与空态各出现一次，正好两处；旁边的「刷新」是普通按钮，用 `--dsw-alias-label-primary`，所以正常）。
- 新的三级链：宿主有前景色就用它；没有就退回旧的 `bg-base`（桌面观感不变）；两者都没有才用深色兜底 `#10131a`（压在浅色品牌底上可读）。

### 不变

- 注入行为、工具面、remote 契约、配置项、记忆文件格式全部未变。
- 普通按钮（`.smem-btn`）用 `--dsw-alias-label-primary`，未受影响。

### 新增测试

- `release-test`：兼容表 ↔ `package.json.dshReleases` 两行新增后仍逐行相等（en/zh 两张表）。
- 无新增运行时测试：这次只动 CSS 兜底色，`client-render-test` 的断言不需要改；样式由手机端实机截图走查确认。

### 文档

- **默认 README 换成中文**（`README.md`），英文版搬到 `README.en.md` —— npm 页面与仓库首屏显示的都是中文那一份；两份顶部互相绝对链接（npm 页面上点得动）。
- **界面预览加两张图**：编辑抽屉、危险动作模态 —— 这两个界面此前在 README 里完全没有截图。现在 13 张展示图全部由真浏览器从仓库代码渲染。
- **致谢改成按代码进入仓库的顺序，把三位外部贡献者都写全**：LITMUS（最早的 Web 记忆管理界面）、mjztjzm（面板 i18n）、暮迟（打开记忆文件夹 / 注入短路闸门 / `interpolate: false`）。此前只写了第一位。

### 实测

- **DSH Go 1.0.2 / DSH 0.2.1-rc.4（Android 12 手机）**：市场安装 sage-mem 后，设置分区与侧栏面板正常；补上兜底色后主按钮文字可见（实机走查）。
- **0.2.1-rc.5（本地 web 实例，systemd）**：升级后 dump-config、启动、面板走查通过。
- 兼容表声明口径与 2.0.0 相同：`compatible` = 契约层核对过，不等于每个构建都跑过端到端探针。

---

## 2.1.0

**主题：i18n 第三批 —— 「自动做梦」与「自动归档」两屏跟随宿主语言；切到英文不再是一半中文一半英文。**

版本判定：2.1.0（MINOR）｜理由：新增用户可感知能力（英文界面覆盖两整屏），无破坏性改动、无契约面变化、注入行为零变化｜运行时源文件 **3**（`client/60-autodream-panel.js` / `client/62-archive-settings.js` / `client/55-i18n-memory.js`）+ 构建产物 `lib/client.js`｜添加 **210** 个字典键（`ad.*` 与 `archive.*`），zh 值逐字照抄原字符串、en 为完整对译

### 行为变更

- **「自动做梦」页的三段（运行 / 设置 / 记录）在英文宿主下是英文**：标题、开关、三组策略与代价说明、模型跟随与手填、立即整理与进度 / 上次结果行（含残篇 / 重试 / 续写标注）、注入参数五行（当前生效 ↔ 重启后）、保留名保护名单、高级设置，以及回滚点 / 整理记录 / 历史报告三块列表。
- **「自动归档」页在英文宿主下是英文**：三档策略（关闭 / 只出报告 / 满足条件自动跑）与各自代价、三个闲置天数阈值与提示、保存后的回读错误（「保存没生效」）、降级提示。
- 两屏的**中文输出与 2.0.1 逐字节相同**（zh 字典值照抄；`client-render-test` 的原断言未改即证明这一点）。
- 该机器没有 `locale` 服务（旧宿主 / 测试环境）时，`t` 回落到 zh 字典 —— 与 1.9.0 的降级路径一致，不因新增两屏而要求宿主升级。

### 不变

- **注入行为、工具面、remote 契约、配置项全部未变**：这一版只改界面文案的取法（硬编码 → 字典），`lib/` 一行未改。
- 记忆内容、整理报告、体检结论、模型侧提示词仍是它们自己的语言 / 中文 —— i18n 只覆盖界面 chrome。
- 记忆星图仍是中文（下一批）；`SAGE_MEM_*` 环境变量、版本号相关的发布门禁不变。
- 外部 PR #5 建立的约定继续沿用：字典按命名空间注册（`settings.memory`），键集 zh/en 严格一致，en 不含任何中日韩字符。

### 新增测试

- `client-render-test` **+12（451 → 463）**：新增第 25 组，用假 locale 服务把 `bind` 指向 **en** 渲染整棵界面 ——
  - 六页签全英文；自动做梦运行段 / 设置段 / 记录段 / 自动归档页分别断言「该出现的英文出现」+「不该出现的中文短语不出现」；
  - 自动归档页做「整页无中日韩字符」的硬断言（内容区不渲染记忆正文，所以这条成立）。
- `client-exec-test` 维持 53：键集一致 / en 无 CJK / 无死键 / 无缺失键四条守卫继续生效（新键全部通过；`archive.mode.*` / `archive.cost.*` 因此改成字面量键表，不再用字符串拼接 —— 拼接既躲开死键守卫，也会把前缀当成一个缺失的键）。
- `npm test` **3602 → 3614** 断言 / 0；干净副本同数。

### 文档

- **默认 README 换成中文**（`README.md`），英文版搬到 `README.en.md` —— npm 页面与仓库首屏显示的都是中文那一份；两份顶部互相绝对链接（npm 页面上点得动）。
- **界面预览加两张图**：编辑抽屉、危险动作模态 —— 这两个界面此前在 README 里完全没有截图。现在 13 张展示图全部由真浏览器从仓库代码渲染。
- **致谢改成按代码进入仓库的顺序，把三位外部贡献者都写全**：LITMUS（最早的 Web 记忆管理界面）、mjztjzm（面板 i18n）、暮迟（打开记忆文件夹 / 注入短路闸门 / `interpolate: false`）。此前只写了第一位。

### 实测

- zh 逐字节不变由 `client-render-test` 的全部既有断言（含三屏快照哈希）覆盖；`build-fresh` 证明 `lib/client.js` 与 18 个分片逐字节一致。
- en 渲染由第 25 组在 VM 里真渲染验证，不是「字典看着对」——这是 1.9.0 留下的教训的直接应用。
- 真机切语言（web profile + Playwright）留待发布后按历史流程补一次；本版没有改宿主交互，只有文案取法，风险集中在漏翻 / 错译，已被第 25 组的中文残留断言拦住。

## 2.0.1

**主题：让 2.0.0 的「这条记忆为什么没进正文」在注入调试面板里看得见 —— 从「只显示被挡了几条预算」到「逐条给出文件名、理由与冲突 id」。**

版本判定：2.0.1（PATCH）｜理由：只补既有调试视图对 2.0.0 新行为的解释，无新入口 / 无新 remote / 无新设置项 / 注入行为零变化；新增的只有调试账 payload 里的一个只读字段与既有面板里的一行｜运行时源文件 **2**（`lib/recall/injector.js`、`client/50-shared-ui.js`）+ 构建产物 `lib/client.js`｜护栏内

### 行为变更

- **注入调试面板多一行「有效性抑制」**（`SAGE_MEM_DEBUG=1` 时才有）：列出这一步被 2.0.0 有效性规则挡在正文外的记忆，逐条给出文件名、理由（`已失效` / `待裁决矛盾`）与（矛盾时）冲突记录 id。此前面板只能看到「预算挡掉 N 条」与「实际注入」，**分不清「这条记忆没被检索到」和「被新规则挡住了」**——而 2.0.0 之后后者会让记忆静默消失。
- 有抑制时多一句解释：「这不是检索没命中，是 2.0.0 的有效性规则生效；去「冲突」页签可裁决」。没有抑制时该行显示「无」，不出现这句解释。
- **调试账新字段 `validitySuppressed`**（`readRecallDebug` 返回值，数组，元素 `{file, reason, label, conflictId?}`）。旧记录缺这个字段时面板显示「无」并跳过解释，不崩。

### 不变

- **注入行为一字未改**：不新增/删除任何注入内容，不新增 suppression 规则，`SAGE_MEM_VALIDITY` 语义不变。`recall-golden` 11/11、离线评测基线不变。
- **不开调试开关时零开销**：payload 仍然只在 `debugEnabled()` 成立时构造，开关关着时这个数组也不会被建出来。
- **调试账仍然只在进程内存**（环形缓冲 8 条、最新在前），不落盘、不进记忆目录或状态目录。
- 只收 `expired_source` / `conflict_pending` 两类理由：`below_floor` / `budget_omitted` / `evidence_missing` 等老理由的解释已经在得分列表与「预算挡掉」里，不重复进这一行。

### 新增测试

- `recall-debug-test` **+10**（第 9 组）：真 frontmatter（`invalid_at` 已到点）与真冲突记录（`buildConflict` → `writeConflict`）走完整注入链；已失效与矛盾两方都进账、矛盾带冲突 id、只收有效性两类、`SAGE_MEM_VALIDITY=0` 时为空数组。
- `client-render-test` **+6**（19b 扩展 + 19e）：面板显示文件名、理由与冲突 id，有抑制时给解释；旧账缺字段显示「无」且不显示解释。
- `npm test` **3586 → 3602** 断言 / 0。

### 文档

- **默认 README 换成中文**（`README.md`），英文版搬到 `README.en.md` —— npm 页面与仓库首屏显示的都是中文那一份；两份顶部互相绝对链接（npm 页面上点得动）。
- **界面预览加两张图**：编辑抽屉、危险动作模态 —— 这两个界面此前在 README 里完全没有截图。现在 13 张展示图全部由真浏览器从仓库代码渲染。
- **致谢改成按代码进入仓库的顺序，把三位外部贡献者都写全**：LITMUS（最早的 Web 记忆管理界面）、mjztjzm（面板 i18n）、暮迟（打开记忆文件夹 / 注入短路闸门 / `interpolate: false`）。此前只写了第一位。

### 实测

- 测试夹具走真实链路：scan 读到 `invalidAt` 后由 `buildExpirySet` / `decideDelivery` 抑制，不是手搓账。
- 夹具格式坑（记下来）：`invalid_at: 2020-01-01` 会被 `parseValidityTime` 按「坏格式」拒绝（必须带 `T` 与时区），于是这条记忆照常注入 —— 写测试时先踩了一次，改为 `2020-01-01T00:00:00Z`。
- 待补：web profile 真机看一眼新行排版（复用既有 `smem-dbg-row` 结构，未新增 CSS）。

## 2.0.0

**主题：矛盾检测 —— 让「这条记忆已经不作数了」成为文件里可核对的事实，并让注入链真的按它办事；抑制绝不静默。**

版本判定：2.0.0（MAJOR）｜理由：**翻转一条已写进 README 的行为承诺**（注入侧从「不读冲突队列」变成读它）、**默认行为变了**（升级后同一问题的答案依据可能变少：被标失效的那条不再出现）、**往用户的记忆文件里写入新字段**（`invalid_at`），并按 D12 / D19 先例重立离线评测基线｜运行时源文件 **15**（`lib/`，含新增的 `memory/validity.js` 与 `memory/arbitrate.js`）+ 构建产物 `lib/client.js`（18 分片重新生成，其中 6 个分片有改动）｜**发布切片合并**：设计稿原分 `alpha.1 数据模型` / `alpha.2 remote + 面板只读` / `2.0.0 完整裁决` 三片，本版**合成一次发** —— 数据模型、面板、注入三块是同一笔交付，前两片存在的意义是「不改注入行为时可单独回滚」，而负责人要求能发就发；回滚点改为**降级 1.9.2**（功能消失、数据不损坏），理由见 `docs/decisions.md` D29。

### 新增能力

- **frontmatter 认三个新字段**：`valid_at`（说法从什么时候成立）、`invalid_at`（从什么时候起不再作数）、`superseded_by`（现行口径在哪条记忆里）。三者都**可选、顶层、字符串**；缺失 = 时间未知（与 1.9.x 逐字相同），坏格式 = 按未标注，审计单列**提示**而不进 `problems`。
- **冲突队列从「只写不读」变成能读、能裁**：新增 `kind: contradiction`（两条记忆的说法互斥），记录尾部追加 `otherFile` / `decision` / `decidedAt` / `appliedVersion` / `invalidatedFile` 五个字段（`v` 仍是 1，只增不改）。裁决只写**记忆文件自己的 frontmatter** —— 记忆目录自包含、可 `git diff`，状态根丢了标记也还在。
- **面板第 6 个页签「冲突」+ 头部常显徽标**：逐条展开两份正文，动作是「标此条失效」「撤销失效」「删除记录」，危险动作两段式确认；按能力降级（宿主没有对应 remote 时按钮禁用并说明，而不是点了没反应）。
- **自动做梦新增内部工具 `report_contradiction`**：只在整理进程里注册（不进主会话工具面、不碰契约 3.1 / 3.2）。模型在整理时读到两条互斥说法就报告，引擎立刻落一条矛盾记录，两份正文都存进记录（`incoming` = 新说法、`onDisk` = 旧说法）。
- **审计新增「有效性标注提示」一节**：坏格式、未来 `invalid_at`、`superseded_by` 指向疑似不存在的文件 —— 单列提示、写明「不影响 `problems`」，因为 `problems` 是唯一健康数字，不能变噪音。

### 行为变更

- **注入侧开始读失效与未裁决矛盾**：`invalid_at` 已到点的记忆不进正文（理由 `expired_source`）；**未裁决矛盾的两方**（`file` 与 `otherFile`）都不进正文（理由 `conflict_pending`），直到裁决。**只对 `contradiction` 抑制** —— 三种写失败型（`stale_version` / `external_change` / `unresolved_merge`）照常注入，盘上那份仍是现行内容，一起抑制等于把「这次没写进去」误报成「记忆不可信」（D27）。`deliver.js` 的两条规则一行未改，2.0.0 只是把两个硬编码空集换成真数据。
- **抑制绝不静默**：状态卡多一句「另有 N 条矛盾待裁决，相关记忆本轮未注入正文」（带具体条数，卡按内容签名去重，条数变了才可能再发）；没有缺口但有矛盾时**也发卡**；512 字节放不下时先丢「最佳线索」、不丢这句话。面板头部同步常显徽标。
- **工具仍能读到失效记忆，但带标记**：`search_memory` 的每条命中、`read_memory` 的页头会带 `invalidAt` / `supersededBy`，已到点的写「已失效，不是现行口径」。问历史时旧口径是证据，不是噪音；工具参数面没变（只是结果追加可选字段）。
- **裁决写盘的可预测行为**：只加/删 `invalid_at`（+ 可选 `superseded_by`）那几行 —— **文件留在原位、正文一个字节不变、不改 `updated`**；走版本守卫（拿不到版本就不写）、逐次沙箱策略照旧；同一条记录重复裁决**幂等**（不重写文件），状态机**不许回 `open`**；失败明确返回错误、记录保持 `open`，不会「报成功其实没写」。
- **新环境变量 `SAGE_MEM_VALIDITY`**（默认开）：只认 `0` / `false` / `off` 为关闭，空值 / 拼错一律按开启（不静默改行为）。关掉后回到 1.9.x 的注入行为，面板与写入侧不受影响 —— 这是本版唯一会让注入变少的行为变更，出了问题的处置应该是关开关，而不是降级整包。

### 不变

- **两条既有抑制规则的顺序与理由枚举不变**：过期优先于冲突（`deliver.js` 原有规则，`deliver-test` 一字未动）；`totals` 与状态卡的既有口径不变。
- **没有标注的旧记忆零迁移**：三字段全缺时行为与 1.9.x 逐字相同（`recall-golden` 11/11 → 11/11）。不批量回填 `valid_at`（回填就是编时间），不写迁移脚本，不改状态目录布局，不动文件名与 id 规则。
- **不自动裁决、不做常驻扫描、不引入向量/数据库/worker**：检测只在自动做梦这条已有路径上发生；冲突「保留哪边」仍由人决定。
- **双向读兼容**：1.9.x 能读 2.0.0 写的记录（字段只增不改）；2.0.0 能读所有 1.9.x 记录（新字段缺省为空串）。

### 评测口径重立（照 D12 / D19 先例）

- 语料里 `l*`（相同实体不同时间）与 `m*`（已失效内容）的 8 份文件**原地加标记**：旧条目写 `invalid_at`（+ `superseded_by`），新条目写 `valid_at`；`questions.jsonl` 的 `span` 因 frontmatter 多出行而同步平移。
- 语料指纹因此变化，旧基线判「不可比」—— 按先例**重立基线**：`--json` 出新基线归档进 `test/eval/baselines/`，`test/eval/baseline.json` 换成新口径，复跑退出码 0。
- 评测脚本跟着补三件事：① 标注自检校验 `valid_at` / `invalid_at` 可解析、`superseded_by` 指向存在的文件、`stale-content` 的黑名单真的带已到点标记、needed 没被自己标失效（**坏标注非零退出**，否则分母会悄悄变小）；② 命中按注入侧的真实语义先过一遍抑制集合（失效 / 未裁决矛盾），**抑制条数单独报**，避免「数字变好看了但没告诉你为什么」；③ 评测时钟固定为常量（不读 `Date.now()`），基线因此可重放。
- **前后对照（`--mode all`，limit 5 / per-file 2，同一批 103 题）**：

| 指标 | 1.9.2（旧语料） | 2.0.0（加标记 + 注入侧抑制） |
|---|---|---|
| `stale-content` 误注入 | 4/6 | **0/6**（作废件被抑制 4/6；另 2 题本来就没检索到它） |
| 旧版压新版 | 4/4 | **0/4**（旧版被抑制 4/4） |
| 新版召回 | 4/4 | 4/4（不变） |
| 原有题 Recall@5 | 60/69 = 87.0% | 60/69 = 87.0%（不变） |
| 原有题误注入 | 4/71 = 5.6% | 4/71 = 5.6%（不变） |
| MRR（总表 / 原有题） | 0.7612 / 0.7597 | 0.8059 / 0.7693 |
| 注入字节 | 15418 | 14057（被抑制的 1361 字节不进正文） |

- **这些 0 不是「检索变好了」，是注入侧把已失效的挡住了。** 归因字段同时在基线里：`hardStaleSuppressedRate` 与 `hardOlderSuppressedRate`（以及 JSON 里的 `validity.suppressedHits = 33 条 / 23 题`）。MRR 上升是同一个机制：被抑制的旧条目不再占注入位次，后面的命中整体前移。共享常用词、同名不同项目两类**不变**（7/8、6/6），因为它们没有失效标记可用 —— 这符合预期，也说明数字不是被整体改口径改出来的。

### 迁移与回退

- **升级**：无脚本、无字段回填。旧记忆照旧生效；只有当记忆里出现 `invalid_at` 或整理时发现矛盾，行为才会变。
- **回退到 1.9.x**：记忆里的 `invalid_at` 被旧版本忽略 → 失效记忆重新注入；冲突记录留着无害；数据**不会损坏**（回退不写任何文件）。这是**功能消失，不是数据损坏**。
- **只关这一层**：`SAGE_MEM_VALIDITY=0`（或 `false` / `off`）回到旧注入行为，不必降级整包。

### 新增测试

- 新增 `test/validity-test.mjs`（**79 条**：三字段解析 / 坏格式 / 未来时间 / CRLF / `nowMs` 边界 / 冲突→集合映射，每条带反向对照）。
- 新增 `test/conflict-decision-test.mjs`（**83 条**：种类冻结、18 字段尾部追加、id 指纹不变量、`sameConflict` 去重、`patchConflict` 状态机与幂等、`summarizeConflict` 不夹带正文）。
- 新增 `test/conflict-inject-test.mjs`（**38 条**：端到端——矛盾两方不进正文、失效不进正文、写失败型照常注入、状态卡条数、总开关 A/B、工具仍可读带标记）。
- 新增 `test/conflict-arbitration-test.mjs`（**74 条**：纯函数改写 + 假 ctx `fs`：版本守卫、沙箱拒绝、幂等、撤销、CRLF 与字节级不变）。
- 扩展 `conflicts-test` / `status-card-test` / `client-exec-test` / `client-render-test` / `panel-api-test` / `structure-test` / `release-test`（新种类、18 字段、六页签、徽标、动作渲染、i18n 键、版本四地一致）。
- 断言总数 **3217 → 3586**；套件 59 个全部登记、全部 `exit 0`。

### 文档

- **默认 README 换成中文**（`README.md`），英文版搬到 `README.en.md` —— npm 页面与仓库首屏显示的都是中文那一份；两份顶部互相绝对链接（npm 页面上点得动）。
- **界面预览加两张图**：编辑抽屉、危险动作模态 —— 这两个界面此前在 README 里完全没有截图。现在 13 张展示图全部由真浏览器从仓库代码渲染。
- **致谢改成按代码进入仓库的顺序，把三位外部贡献者都写全**：LITMUS（最早的 Web 记忆管理界面）、mjztjzm（面板 i18n）、暮迟（打开记忆文件夹 / 注入短路闸门 / `interpolate: false`）。此前只写了第一位。

### 实测

- **本机 `node test/run.mjs`：3586 passed / 0 failed，59 个套件全部 `exit 0`**（含契约绑定 66、双语文档对拍 55、套件登记 12 三道守卫）。
- **离线评测**：`node scripts/eval-retrieval.mjs --mode all --json test/eval/baselines/all-2.0.0-20261027.json` 退出 0 → 复制为 `test/eval/baseline.json` → 复跑 `--mode all --baseline test/eval/baseline.json --report docs/retrieval-diagnostics.md` **退出码 0、判定无退化**；`retrieval-report-test` 17/17。旧基线与新基线的 `--diff` 只作考古（题集/语料指纹都变了），方向与量级见上一节的对照表。
- **标注自检的反向对照（实测）**：把语料里一条 `invalid_at` 改成「下周三」→ 退出码 1，同时报「有效性标注坏格式」与 3 条「stale-content 未标失效」；把 `superseded_by` 指向不存在的文件 → 退出码 1 并点名悬空目标。坏标注不会让分母悄悄变小。
- **界面快照**：`files-list` 与 `audit` 是 **DOM 真变**（新页签/徽标进了共享面板结构）；`autodream-settings` 只有**内联 CSS** 变（哈希变、结构没变）——有意为之，不是「顺手改了不该动的屏」。
- **README 展示图已重出**：`docs/images/` 9 张 + `docs/starmap.png` 全部更新（脱敏核对通过）；`conflict` 预览屏只出 HTML 不入图（`out=null`），README 未引用它，所以没有新增图片。
- **真机验收（隔离 `DSH_HOME` + 独立 web profile + 本仓 tgz，宿主 0.2.1-rc.3，Playwright/Edge 无头）**：**23/23 步全过**。造一对互斥记忆（旧说法 `project_alpha.md` / 新说法 `project_beta.md`）后：面板头部徽标「冲突 2 待裁决」、第 6 个页签列出 2 条 → 「标此条失效」两段式确认（写明只写 `invalid_at`、可撤销、不动正文）→ **文件仍在原路径，只多 `invalid_at` + `superseded_by` 两行，正文逐字节不变、`updated` 未改**，记录转 `resolved/decision=invalidate/invalidatedFile` → 提问后**注入正文里只有新说法、没有旧说法**，状态卡原文出现「sage-mem：另有 1 条矛盾待裁决，相关记忆本轮未注入正文。」→ 「撤销失效」两段式确认后**文件逐字节回到原样**、记录转 `dismissed` → 再提问**旧说法重新注入** → 「删除记录」两段式确认走真实 `removeRecord`，两条记录删完后队列「0 条待裁决 / 共 0 条记录」、徽标变「冲突 · 无」、空态出现。证据截图与步骤结果在本地验收产物里（`acceptance-report.json` + `10-queue-two` / `11-bodies` / `12-confirm-invalidate` / `13-after-invalidate` / `14-question-1` / `15-debug-after-invalidate` / `16-after-undo` / `17-debug-after-undo` / `18-empty` 等截图，不入库）。
- **真机验收抓出两个只在真实宿主里复现的客户端缺陷，已在发布前修掉并加守卫**：① 远程方法名 `remove` 撞上宿主 `RemoteNamespaceService` 的 Cordis Service 保留名 → 整个 client 插件激活失败（改名为 `removeRecord`，`test/structure-test.mjs` 加保留名断言）；② 冲突面三处消费点漏了通用 remote 的 `{ok,value}` 信封 `unwrap` → 队列永远显示 0 条（修好并把渲染测试的假 remote 改成照真实信封返回）。两处都由「1.9.2 正常、2.0.0 失败」的对照实验定位 —— 单元测试与渲染测试都绕过了这两层，只有真机才看得见。
- **回退也真机验过**：把同一个 profile 换回 `sage-mem@1.9.2` 后，客户端正常激活、面板回到 5 个页签（没有「冲突」），记忆里的 `invalid_at` 被旧版本忽略 —— 提问时**旧说法正文重新出现**；冲突记录文件留着无害（旧版本不读队列），**没有任何数据被损坏**。这就是「功能消失，不是数据损坏」的实测版本。
- **桌面 profile：未验证**（CLI 进不去，见 `docs/release-checklist.md` §4b）。

## 1.9.2

**主题：自动做梦的报告不再静默残篇 —— 单次输出上限可配、零正文先重试、残篇在界面上看得见。**（2026-10-26 发布）

版本判定：1.9.2（PATCH，**项目负责人指定号**）｜理由：修同一件事的四处缺陷（残篇来自「上限写死 + 零正文直接判死 + 界面只报成功 + 收尾旁白冒充收尾」），一件事按 PATCH 走｜运行时源文件 **7**（`lib/autodream/{config,settings,llm-loop,engine,report}.js`、`lib/typert.host.js`、`client/60-autodream-panel.js`）+ 构建产物 `lib/client.js`；有效改动约 150 行｜⚠️ **文件数超 3 的护栏**：这四处同属「让报告不再残篇」，拆开会让中间版本出现「上限改了但重试没加」这类前后不一致的状态，所以按一件事发；新增一个设置项严格说接近 MINOR，与 1.8.2 同为「按指定号发、在此写明判断」。

### 行为变更

- **单次输出上限从写死的 4096 改为可配**：设置页「自动做梦 → 设置 → 高级设置 → 单次输出上限」，范围 1024–131072，**默认 32768**。背景：思考型模型（deepseek-flash 默认 `thinking=high`）的思考与正文**共用**这一份额度 —— 2026-10-25 两趟手动整理都在最后一步 `finish=max-tokens` 且**正文零字**，报告只剩复述体检的半篇。老配置里没有这个字段时自动用新默认值（读配置时与 `DEFAULT_CONFIG` 合并）。
- **零正文截断先重试，不再直接判残篇**：一轮输出额度用尽却**没有任何正文**（只剩思考）时，先回灌这一轮并要求「**直接输出正文**、不要重新分析」；最多重试 2 次，仍为零才标 `truncated`。撞上限但**有正文**的仍走原来的「从中断处继续写」（最多 3 轮）—— 两本账分开记：`continuations` 是「接着写过几轮」，`retries` 是「上一段根本没写出来」。
- **残篇在设置页「上次运行」那一行就能看见**：`truncated` 时追加「⚠ 报告被截断（残篇）」，零正文重试补齐时追加「零正文重试 N 次后补齐」—— 不再出现「报告是半篇、界面写成功」。
- **收尾那一步零文字时，收尾说明留空**：报告写「（模型没有给出文字说明）」，**不拿中途某轮的旁白顶替**（那是残篇报告的伴随症状：中途一句「我先看一眼清单」被当成模型的收尾）。
- **机读记录新增 `retries`**：`manifest.json` 与报告首屏都会写零正文重试次数；`truncated` 警告里同时给出「续写 N 轮、零正文重试 M 次」。
- **说法更正（规划版本号）**：路线图里原来的「1.10.0 = 矛盾检测」改为 **2.0.0**（2026-10-26 定）；README / decisions / 路线图的引用已同步。那是一个**从未发布过**的号，可以重排，不涉及任何已发布版本的兼容性。

### 不变

- 续写逻辑本身（3 轮上限、回灌已写内容、续写指令）与 1.0.1 逐字一致；「残篇不是运行失败」这条也不变（`ok` 仍为 true，靠 `truncated` 标记）。
- 「只出报告 / 直接改写」两种模式、回滚点、整理声明、归档策略、审计、检索与注入链全部零改动。
- 客户端只多了**一行设置项**与状态行后缀，没有新 remote / 新页面 / 新契约字段；`getConfig`/`setConfig` 只是多了 `maxOutputTokens` 一个可读可写的数字字段（与 `maxSteps` 同形）。
- 界面快照：**只有 `autodream-settings` 一屏哈希变化**（DOM 真变：多一行输入 + 状态行文案），`files-list` / `audit` 不变 —— 这是「只动了该动的那一屏」的机器证据。

### 新增测试

- `autodream-continuation-test.mjs` **42 → 68 条**：
  - 1b 组：`maxOutputTokens` 真的被用上（配置 8192 → 调用参数 8192）、默认 32768、越界夹取（999999 → 131072；1 → 1024）。
  - 3 组：零正文 → **重试一次**「直接输出正文」→ 拿到正文则 `truncated=false`、`retries=1`、`continuations=0`，收尾说明取重试那段；3b 组：重试用尽 → 才 `truncated=true`，且 `finalText` 空、报告写「零正文重试 2 次」。
  - 4b 组：中途旁白 + 收尾零文字 → `manifest.finalText` 为空、报告写「模型没有给出文字说明」、旁白仍在「过程」里。
- `autodream-config-test.mjs` **17 → 19 条**：`maxOutputTokens` 能穿过 strict patch schema，并走「codec → setConfig → 落盘」的真实路径。
- `client-render-test.mjs` **361 → 366 条**：新输入框在（值/范围）、改它真的调 `setConfig({ maxOutputTokens })`；状态行分别显示「报告被截断（残篇）」与「零正文重试 1 次后补齐」。
- 断言总数 **3184 → 3217**。

### 文档

- **默认 README 换成中文**（`README.md`），英文版搬到 `README.en.md` —— npm 页面与仓库首屏显示的都是中文那一份；两份顶部互相绝对链接（npm 页面上点得动）。
- **界面预览加两张图**：编辑抽屉、危险动作模态 —— 这两个界面此前在 README 里完全没有截图。现在 13 张展示图全部由真浏览器从仓库代码渲染。
- **致谢改成按代码进入仓库的顺序，把三位外部贡献者都写全**：LITMUS（最早的 Web 记忆管理界面）、mjztjzm（面板 i18n）、暮迟（打开记忆文件夹 / 注入短路闸门 / `interpolate: false`）。此前只写了第一位。

### 实测

- 本机 `node test/run.mjs`：**3217 passed / 0 failed**。
- 界面快照 3 屏：`autodream-settings` 哈希更新（有意改界面），另两屏不变；`build:client` 产出 18 分片 / 308,285 字节、工作区干净。
- 这一版**没有在真机上点过新输入框**（改动是设置页一行 + 状态行文案，渲染断言与快照覆盖了结构与交互）；安装 1.9.2 后可在「自动做梦 → 设置 → 高级设置」看到「单次输出上限」，并在「上次运行」那行看到残篇/重试提示。

## 1.9.1

**主题：三份外部报告（issue #6 / #7 / #8）的处理 —— 沙箱宿主上写入不再必然失败、索引体检不再常驻一条假问题、冲突队列不再重复堆积。**（2026-10-26 发布；三份报告均由 @AiranFS 提交，含 AI 生成声明）

版本判定：1.9.1（PATCH）｜理由：修三处缺陷，无新对外面（无新工具 / remote / 设置项 / 界面元素）｜运行时源文件 **3**（`lib/autodream/{audit,tools,engine}.js`）｜有效改动 191 行，**超 150 行护栏**：其中约 130 行是解释宿主沙箱语义与「为什么不接上注入侧抑制」的注释，纯逻辑约 60 行；拆成三版会让用户为同一批缺陷装三次、且三次都要走同一套发布检查，故合为一次 PATCH 并在此写明理由。

### 行为变更

- **`workspace-write` 宿主上 autodream 的写入不再必然被拒**（issue #6）。自动做梦刻意在会话外运行、拿不到会话工作区，而宿主的 `sandboxPolicy.resolve()` 在没有 session 时退到部署回退根（缺省 `process.cwd()`）—— 默认记忆目录 `~/.sage-mem/memory` 必然在根外，于是每一次 `write_memory` 都被宿主围栏拒绝。现在写入时显式传**逐次沙箱策略** `{ mode: 'workspace-write', workspaceRoot: <记忆目录> }`，把可写根收窄到记忆目录本身。`read-only` 宿主**不被绕过**（不传策略、照旧拒绝）；没有 `sandboxPolicy` 服务的老宿主/测试假 ctx 不传，行为与 1.9.0 逐字一致。
- **「零改动的空转」不再报成功**（issue #6）。被沙箱拒绝的写入会记进 `denials()` 与整理声明的 warnings；当 `apply` 为真、**一次改动都没有、且有拒绝**时，`lastResult` 记为 `ok: false` 并写明「N 次写入全部被宿主文件沙箱拒绝」，而不是「成功，没改什么」。部分成功仍算成功（其余改动确实落地了）。
- **索引 `MEMORY.md` 不再被体检报「type 与前缀不一致」**（issue #8）。`f.split('_')[0]` 对 `MEMORY.md` 得到的就是整个文件名，而历史版 `write_memory` 硬要求 frontmatter，模型只好给索引补 `type: reference` → 每个健康记忆库常驻一条假问题，把 `problems` 这个唯一健康数字变成噪音。索引本来就在「无 frontmatter」这项豁免，现在与它一致。普通记忆文件的前缀检查**不受影响**（有反向对照断言）。
- **`write_memory` 对索引免除 frontmatter 要求**（issue #8）。索引是清单、不是一条记忆，没有 type / 前缀；面板「建立索引骨架」写出来的骨架本来就没有 frontmatter，两条写入路径不该对同一个文件给两套规矩。普通记忆仍必须以 `---` 开头。
- **同一件冲突不再重复堆盘**（issue #7）。冲突记录的 id 带着时间戳前缀，而「模型每趟都试图覆盖一份它没读过的记忆」是结构性的 —— 原先每一趟都追加一份完全相同的副本。现在落盘前查一次未裁决队列，**逐字段相同**（同一文件、两份正文、两个版本）就不再追加；任何一处不同仍然是两条独立记录（不合并、不裁决）。
- **说法更正**：README 的写入安全一节原来只写「落一条待处理记录」，读者会以为有界面入口。现在写明**当前注入侧不读这个队列**（`conflict_pending` 抑制规则随 2.0.0 的矛盾检测一起做，因为只接抑制、不做裁决入口会让一条记忆永久不再被注入），并给出现阶段的手工处理方式；同时写明宿主沙箱下的写入语义与「同一件事不重复记录」。

### 不变

- **冲突队列的格式、状态机、上限与「不做自动裁决」**：id / 状态 / 字段全部未变（`conflicts-test` 的冻结断言逐条原样通过）。
- **注入链、检索、客户端与设置面零改动**：`lib/client.js` 未重新生成，界面与 1.9.0 逐字节相同；无新 remote / 工具 / 参数 / 设置项。
- `danger-full-access` 宿主与「没有 `fs` 服务」的回落路径行为不变；`archive_memory` 的门槛不变。
- 走宿主的 `writeText` 仍带**读到内容那一刻的版本**（R01），本次只在它后面补了第 5 个参数。

### 新增测试

- 新增 `test/issue-fixes-191.mjs`（27 条，登记进 `test/run.mjs`），按三份报告分组，每处修复都配一条**反向对照**：
  - 索引带/不带 frontmatter 都不报「type 与前缀」或「无 frontmatter」，而 `user_beta.md` 的 type 写错仍会被报；写入后的体检只剩那条真实问题。
  - workspace-write 下第 5 个参数确实是 `{ mode, workspaceRoot: 记忆目录 }`；read-only 下不传、错误带可诊断出路、`denials()`/`warnings()` 都有记录、`judgeWriteOutcome` 判失败；danger-full-access 与无服务时不传；部分成功与「只出报告」不误判。
  - 同一件事重复失败只落一条记录、记录本身仍是完整待裁决状态，内容不同仍落第二条。
- 断言总数 **3157 → 3184**。

### 文档

- **默认 README 换成中文**（`README.md`），英文版搬到 `README.en.md` —— npm 页面与仓库首屏显示的都是中文那一份；两份顶部互相绝对链接（npm 页面上点得动）。
- **界面预览加两张图**：编辑抽屉、危险动作模态 —— 这两个界面此前在 README 里完全没有截图。现在 13 张展示图全部由真浏览器从仓库代码渲染。
- **致谢改成按代码进入仓库的顺序，把三位外部贡献者都写全**：LITMUS（最早的 Web 记忆管理界面）、mjztjzm（面板 i18n）、暮迟（打开记忆文件夹 / 注入短路闸门 / `interpolate: false`）。此前只写了第一位。

### 实测

- 本机 `node test/run.mjs`：**3184 passed / 0 failed**（含契约绑定与双语文档对拍）。
- 宿主侧签名按本机 `@deepseek-ai/dsh-fs-sandbox` 0.2.1-rc.3 源码核对：`writeText(target, content, expected, signal, sandboxPolicy)`；`checkedTarget` 在省略第 5 参时走 `ctx.sandboxPolicy.resolve()`，`read-only` 直接拒绝、`workspace-write` 只认可写根。
- **真宿主探针已跑（headless profile，DSH 0.2.1-rc.3，一次性插件探针，未入库）**，复现的正是 issue #6 的场景：部署策略 `resolve()` 返回 `workspace-write`、回退根 = 宿主 cwd；对一个位于用户主目录下的临时目录写入 ——
  - 省略第 5 参：`FS_SANDBOX_DENIED`（**修复前 autodream 的每一次写入就是这个结果**）；
  - 传 `{ mode: 'workspace-write', workspaceRoot: <该目录> }`：写入成功，返回 `operation: create` 与字符串版本；
  - 传 `{ mode: 'read-only', … }`：仍被拒（`read-only mode`）—— 宿主侧对 read-only 的强制没有被绕过。
  结论：第 5 个参数在真实宿主里确实生效，且收窄策略不等于放宽权限。LLM 调用因本机凭据被环境清理剥掉而未跑起来（`MISSING_CREDENTIAL`），但探针在 apply 阶段就完成了全部三次写入，取证不依赖模型调用。
- 本版未做真机安装验收：改动全在宿主侧，且新增断言覆盖了三条宿主分支；安装后可在「自动做梦」面板的「上次运行」一行确认成功/失败文案。

## 1.9.0

**主题：英文界面（i18n）开始落地 —— 记忆管理四屏跟随宿主的「设置 → 通用 → 语言」切换。**（2026-10-26 发布；首个 pilot 由 @miztizm 贡献，PR #5）

版本判定：1.9.0（MINOR）｜理由：新增用户可感知能力（英文界面）｜运行时源文件：`client/` 5 个改动 + 1 个新字典分片 + 构建脚本；宿主 `lib/` 零改动（除生成物 `lib/client.js`）｜护栏内。

### 行为变更

- **界面语言跟着宿主走**：新增 `client/55-i18n-memory.js`（`NS = "settings.memory"`，167 键 zh/en），记忆管理四屏（`70-memory-panel` / `72-files-view` / `74-filter-bar` / `76-sidebar-entry`）与 `apply` 接线。在「设置 → 通用 → 语言」切 English 后：侧栏入口、面板标题 / 标签页 / 筛选 / 按钮 / 空态、卡片徽章与动作、设置页签**全部变英文**；切回中文即时复原，不用刷新。
- **旧宿主不受影响**：locale 是**可选取服务**（`ctx.get("locale")` + `ctx.locale` 双兜底，不写进 `inject`），缺它时静默回退内联中文，界面与 1.8.2 一致。设置页签与侧栏入口的 label 改成 thunk（槽位契约 `string | (() => string)`），投影时重读。
- **故意不跟语言走的**：记忆正文与 frontmatter（`en` 下记忆内容仍是中文，那是数据）、模型面文案（工具描述 / 做梦提示词 / 注入状态行）、做梦报告与体检结论、`MEMORY.md` 索引骨架 —— 翻这些会改模型行为或落盘字节。
- **还没覆盖**（下一批）：`60-autodream-panel`（最大头，189 条中文文案）/ `62-archive-settings` / `50-shared-ui` 剩余面板（体检、候选、注入调试、原样编辑）/ 记忆星图。

### 不变

- **中文文案与 1.8.2 逐字节相同**：三屏界面快照（文件列表 / 自动做梦·设置 / 体检）哈希全部不变 —— 老用户看到的中文界面一个字节没动。
- 宿主侧零改动；无新 remote、无设置字段、无契约变化。
- 包内容不变：`files` 白名单没动（`client/` 不发包），字典作为分片随 `lib/client.js` 走。

### 新增测试

- `client-exec-test`：测试上下文加 `locale` 桩，新增 5 条断言 —— 注册到 `settings.memory` / zh·en 键集一致 / `en` 无中日韩字符（含全角标点）/ 没有死键（判据改成在 55 之外的分片里找键串，含三元与参数位，并带一条反向对照）/ `t()` 用到的键都在字典里；侧栏 label 断言改成「thunk 且取值不变」。断言总数 **3150 → 3157**。

### 文档

- **默认 README 换成中文**（`README.md`），英文版搬到 `README.en.md` —— npm 页面与仓库首屏显示的都是中文那一份；两份顶部互相绝对链接（npm 页面上点得动）。
- **界面预览加两张图**：编辑抽屉、危险动作模态 —— 这两个界面此前在 README 里完全没有截图。现在 13 张展示图全部由真浏览器从仓库代码渲染。
- **致谢改成按代码进入仓库的顺序，把三位外部贡献者都写全**：LITMUS（最早的 Web 记忆管理界面）、mjztjzm（面板 i18n）、暮迟（打开记忆文件夹 / 注入短路闸门 / `interpolate: false`）。此前只写了第一位。

### 实测

- 本机 `npm test`：**3157 passed / 0 failed**。
- 三屏界面快照 **6/6 通过**（哈希不变）；`npm pack` 65 文件。
- **真机验证（隔离 web profile + Playwright 无头浏览器，未碰生产）**：装本地 tgz → 独立端口 → 在「设置 → 通用 → 语言」切 English / 中文，侧栏、面板、卡片、设置页签全部跟随；`en` 下记忆正文仍中文（数据，设计如此）。
- CI Node 18 / 20 / 24 全绿。
- 已知限制：英文单复数未处理（n=1 会显示 "1 items"）；页面刚启动、面板尚未挂载时第一次切语言可能不更新（细节见 `docs/decisions.md` D26）。

## 1.8.2

**主题：插件详情页的「侧栏入口」开关 + 品牌图标（按维护者指定发 1.8.2）。**

版本判定：1.8.2｜理由：按维护者的明确指定发 patch。**说清楚一处偏差**：本版新增了一个界面元素（插件页卡片），严格按 `release-standards` 的规则更接近 MINOR；维护者是这一版的决策者，按要求的版本号发。改动量在 patch 护栏内（client 源文件 3 个、有效改动约 136 行；宿主 `lib/` 零改动）。

### 行为变更

- **插件详情页多一张「侧栏入口」卡片**（「插件」页 → 点 `sage-mem`，位置在 description 与「包含的组件」之间）：显示当前状态 + checkbox「在侧栏显示「记忆管理」入口」+ 说明。切换后**立即**增删侧栏图标，不刷新、不重启；失败会显示错误并保持原值。数据与设置页开关是**同一份设置**（`settings.ui.sidebarEntry`），不存在两边打架。
- **sage-mem 有了自己的插件图标**：金色记忆卡片叠层（深色圆角底，`icon.png`，256×256），声明在 `package.json` 的 `icon` 与 `files` 里。插件列表里不再是默认的通用蓝色方图标。
- **侧栏那个小图标换成同源字形**：两张错开的圆角记忆卡片（单色 `currentColor`，跟随宿主明暗主题与选中态），替代原来的「文档三行」。

### 不变

- **宿主侧零改动**（`lib/` 除生成物 `lib/client.js` 外一行未动）；无新 remote、无契约变化、无设置字段变化。
- 设置页里原来那个开关照旧在；关掉侧栏入口仍不影响「设置 → 记忆管理」。
- 旧宿主没有 `plugins.bundle.config` 槽位时（0.1.7 之前的壳）：注入在 try/catch 里静默跳过，**设置页与侧栏入口照常工作**，不会因为一张可选的卡片拖垮整个 client 插件。

### 新增测试

- `client-exec-test` 30→**40**：插件页槽位注册（key=`sage-mem`）、summary 视图返回 null、page 视图卡片渲染、叠层图标仍是内联 SVG + 全 `currentColor`、**旧宿主 inject 抛错时 apply 不抛且设置页/侧栏槽位仍在**。
- `client-render-test` 343→**361**：卡片渲染、真实 toggle handler 走 `getSettings → setSettings → 侧栏注册表即时 0↔1`、`setSettings` 失败时勾选态回原值且错误可见。
- `release-test` 白名单与必需文件清单放行 `icon.png`。

### 文档

- **默认 README 换成中文**（`README.md`），英文版搬到 `README.en.md` —— npm 页面与仓库首屏显示的都是中文那一份；两份顶部互相绝对链接（npm 页面上点得动）。
- **界面预览加两张图**：编辑抽屉、危险动作模态 —— 这两个界面此前在 README 里完全没有截图。现在 13 张展示图全部由真浏览器从仓库代码渲染。
- **致谢改成按代码进入仓库的顺序，把三位外部贡献者都写全**：LITMUS（最早的 Web 记忆管理界面）、mjztjzm（面板 i18n）、暮迟（打开记忆文件夹 / 注入短路闸门 / `interpolate: false`）。此前只写了第一位。

### 实测

- 本机 `npm test`：**3150 passed, 0 failed**（基线 3122，+28）。
- `npm pack --dry-run`：**65 个条目**（+`icon.png`），包大小 390.5 kB。
- 界面快照 3 屏重生成；对照实验证明**只是内联 CSS 变化**：用 `git show HEAD:lib/client.js` 跑旧预览、当前代码跑新预览，三屏 `<body>` 段逐字节 SHA256 相同（8138 / 4766 / 3326 字符），差异全在预览页头部内联的 `.smem-plugin-card*` 样式。
- **插件页卡片还没在真实桌面宿主里目视验收**（装 1.8.2 后需要重载插件）；槽位契约已从宿主源码确认（`renderSlot("plugins.bundle.config", { view: "page" }, { entryKey: pkg.name })`）。

---

## 1.8.0

**主题：侧栏「记忆管理」入口（minor —— 一件用户可感知的事：加一个入口，additive，旧入口保留）。**

版本判定：1.8.0（MINOR）｜理由：新增用户可感知能力（侧栏入口 + 一个设置项）｜运行时源文件 **8 个**（lib 3 + client 5）、有效改动 **262 行**（不含生成物 `lib/client.js` 的 +200 行）。
⚠️ **文件数超出 minor 的「≤5 个」护栏，不拆版**：槽位注册 / 即时开关 / 设置持久化 / 页内样式是同一个能力的四半，拆开任何一半都会发出半成品（例如只发设置字段而没有入口，或只发入口而关不掉）。

### 行为变更

- **侧栏多一个「记忆管理」图标**（`sidebar.panellist`，order 20）：点它把中央主区切到记忆管理页，页顶「返回会话」回到进来之前那个会话（不改当前选中的会话）。**「设置 → 记忆管理」原入口完全保留**。
- **设置页新增开关**：在「记忆管理 → 自动做梦 → 设置」里，「在侧栏显示「记忆管理」入口」，**默认开**。关闭后侧栏图标**立即**消失（不用刷新/重启），刷新或重启后保持关闭；**设置页入口永远保留**。
- **契约（additive）**：`memory/getSettings` 返回值新增 `ui: { sidebarEntry: boolean }`；`memory/setSettings` 接受可选 `{ ui: { sidebarEntry: boolean } }`，非布尔 / 未知 ui 键 / 空对象一律 `{ok:false}` 且**整份 patch 不落盘**（与 limits 同一套「先全验后写」）。**不新增 remote、不改方法名与签名。**
- `setSettings` 的 `restartRequired` 语义更诚实：只有 limits / 保留名单补丁才强制 `true`；纯 `ui` 补丁照实回传（通常 `false`），因为侧栏入口是客户端行为、改完立刻生效。
- 「返回会话」优先用宿主注入的 `props.backToConversation`；`layout` 作为**可选**依赖用 `ctx.get("layout")` 兜底，**不写进 `inject`** —— 写进去会让缺该服务的旧外壳整个 client 插件不 apply、连设置页一起丢。

### 不变

- 检索、注入、预算、自动做梦、归档、四个字段的 limits 语义（仍要重启）一行未动。
- `settings.json` 旧文件无需迁移：缺 `ui` 按默认「开」；坏值同样回落「开」。
- 客户端 codec 仍是「顶层严格、内部宽松」的 `objCodec`，host 的 zod schema 是字段级权威（与 audit / autodream 同一策略，避免旧客户端因新字段整体报错）。

### 新增测试

- `panel-api-test` 50→**69**：`ui` 默认 `true`、坏值 / 坏对象回落 `true`；非对象 / 非布尔 / 未知键 / 空对象全部 `{ok:false}` 且 `settings.json` 逐字节未变；纯 ui 补丁 `restartRequired=false`；limits+ui 同补丁一起写、limits 仍提示重启；`MemorySettings` / `MemorySettingsPatch` 两份 typert schema 往返。
- `client-exec-test` 18→**30**：真实 `lib/client.js` 在 VM 里执行后，两个槽位都注册（id/key 均为 `sage-mem`）、order/label 正确、图标是内联 SVG 且全 `currentColor`、尺寸跟随 `size`；主区页「返回会话」点击真的调 `layout.selectPanel(null)`；**`inject` 不把可选的 `layout` 写成硬依赖**。
- `client-render-test` 321→**343**：默认开 → 侧栏两槽位注册 + main 页渲染；关闭启动 → 侧栏 0 条、`settings.section` **仍在**；真实 checkbox handler 切换 0→1→0→1 且不重复；旧宿主无 `ui` 字段按开。

### 文档

- **默认 README 换成中文**（`README.md`），英文版搬到 `README.en.md` —— npm 页面与仓库首屏显示的都是中文那一份；两份顶部互相绝对链接（npm 页面上点得动）。
- **界面预览加两张图**：编辑抽屉、危险动作模态 —— 这两个界面此前在 README 里完全没有截图。现在 13 张展示图全部由真浏览器从仓库代码渲染。
- **致谢改成按代码进入仓库的顺序，把三位外部贡献者都写全**：LITMUS（最早的 Web 记忆管理界面）、mjztjzm（面板 i18n）、暮迟（打开记忆文件夹 / 注入短路闸门 / `interpolate: false`）。此前只写了第一位。

### 实测

- 本机 `npm test`：**3122 passed, 0 failed**（基线 3069，+53 全是新增断言）。
- 界面快照 3 屏**重生成**：`autodream-settings` 的 DOM 真变了（多了侧栏入口卡片），`files-list` / `audit` 的 DOM 未变、变的是内联 CSS（快照序列化含整段插件 CSS）。
  **顺带还了一笔欠账**：快照基线停在 1.7.0，1.7.1 改过 CSS 却没重生成 —— 这次一并更新，之后 `_client-snapshot.mjs` 6/6 通过。
- **没有在真实 GUI 里点过**（重启会打断正在用的会话）。当前证据是三层：VM 执行真实 `lib/client.js` + 宿主源码契约（`sidebar.panellist` 行由槽位清单订阅推导、`slots.inject` 返回幂等清理器）+ 独立脚本直调 Gateway 复核读写与 `restartRequired`。
  **首次真机验收由下一轮安装后补**：设置开关 → 侧栏即时增删 → 主区页与返回会话。

---

## 1.7.2

**主题：评测基线 —— 把四类难负例做成可测的分母，基线带版本、可跨版本对比（patch；插件运行时零变更）。**

版本判定：1.7.2（PATCH）｜理由：评测基座 + 文档 + 测试，无新对外面、`lib/` 与 `client/` 零改动｜护栏内。

### 行为变更

- **无。** 插件运行时、注入链、检索算法、remote 契约、界面一行未动 —— 装到这一版不会观察到任何行为差异。

### 评测（给维护者与审查者的新量具）

- **语料 30 → 38 份、题集 79 → 103 题**，新增 24 道难负例，四类按「为什么难」分开：
  `j*` 共享常用词 8 题、`k*` 同名不同项目 6 题、`l*` 相同实体不同时间 4 题、`m*` 已失效内容 6 题。
  新语料是两对「同代号不同项目」（Atlas 摄取 / 网关）、两对「旧版 + 修订版」（Cobalt 配额 / 保留）、
  两份「⚠️ 已作废」旧口径（果园超时 / 港口积压）。
- **题集 schema 新增 `hardNegative` 与 `preferNewer` 字段**，合法性进「标注自检」（写错即退出码 1，
  不让分类分母悄悄变空）。`--json` 多出 `hardNegatives` 四类原始计数。
- **新增 `== 难负例（按为什么难单列）==` 看板**与五个比率（`hardSharedWordInjectRate` /
  `hardSameNameInjectRate` / `hardNewerRecallRate` / `hardOlderOverNewerRate` / `hardStaleInjectRate`），
  全部进 `metrics.rates` 并参与 `--baseline` 对比。
- **`== 分组 ==` 拆出「原有题」与「难负例题」两组**：题集扩容会改变总表分母，只有这两组分着看才知道
  原来那批题有没有被影响。
- **基线自述身份**：`--json` 产物顶层新增 `version`（生成时的包版本），与既有 `generatedAt` 一起写进
  `test/eval/baseline.json`。历史基线归档到 `test/eval/baselines/`（本版多存
  `all-20261015.json` 与 `all-1.7.2-20261024.json`）。
- **新增 `--diff <a.json> <b.json>`**：只比较两份历史基线、不跑检索。与 `--baseline` 的分工是
  「考古 vs 门禁」——口径不同也能比，但会打印「不可当回归判定」；老基线缺的新指标标 `⊘ 无此项`
  （**绝不当 0**）；变差不影响退出码。

### 口径更正（说清楚，别让看板读反）

- 主指标「误注入率」的分母从 **71 题 / 229 项**扩到 **91 题 / 268 项**，所以绝对值会从 5.6% 跳到 23.1%。
  **这不是行为回归，是分母扩容**：老题（`a*`–`i*`）单独成组，本版仍是 **4/71 = 5.6%**，与扩容前一致。
  以后跨版本看误注入，先看「原有题」与「难负例」两组，再看总表。
- `test/eval/README.md` 里「难负例该怎么单列（提案，尚未落地）」一节改写为**已落地 + 当轮实测**，
  并明确：这四类的修复属于 1.9.0 的矛盾检测（`valid_at` / `invalid_at`），不是调 BM25 参数。

### 文档

- **默认 README 换成中文**（`README.md`），英文版搬到 `README.en.md` —— npm 页面与仓库首屏显示的都是中文那一份；两份顶部互相绝对链接（npm 页面上点得动）。
- **界面预览加两张图**：编辑抽屉、危险动作模态 —— 这两个界面此前在 README 里完全没有截图。现在 13 张展示图全部由真浏览器从仓库代码渲染。
- **致谢改成按代码进入仓库的顺序，把三位外部贡献者都写全**：LITMUS（最早的 Web 记忆管理界面）、mjztjzm（面板 i18n）、暮迟（打开记忆文件夹 / 注入短路闸门 / `interpolate: false`）。此前只写了第一位。

### 实测（本机 `npm test` + 离线评测）

- `npm test`：**3069 passed, 0 failed**。
- `--mode all`：**103 题 / 82 题有 needed / 60 条 span / 268 条黑名单检查项**；退出码 0；
  `--baseline test/eval/baseline.json` → `compared`，**无退化**；`--diff` 归档旧基线 → 口径不同的告警正确。
- 老题组（`a*`–`i*`）：Recall@5 **60/69（87.0%，不变）**、误注入 **4/71（5.6%，不变）**；
  代价如实记录：MRR 0.7693 → **0.7597**（`b05` 1→2、`d05` 2→3 等名次后移）、
  `g01`（「明天会不会下雨」）从 EMPTY 变 INJ（新作废件里的「不会」与问句共享词元）。
- 难负例四类：共享常用词 **7/8 误注入**、同名不同项目 **6/6**、相同实体不同时间 **旧版压新版 4/4**、
  已失效内容 **4/6**。数字很高且是真实的 —— 过去没有正面测，不是新退化。

### 新增测试

- `retrieval-report-test` +6（16）：报告含难负例四类看板；`--diff` 归档旧基线 vs 当前基线退出 0、
  标出口径不同、对老基线缺的 `hard*` 指标标「无此项」（不填 0）、老基线无 `version` 时显示「未记录」、
  打印两侧自述。

---

## 1.7.1

**主题：注入调试面板的排版修复 + 测试环境隔离（patch；注入行为零变更）。**

### 修复

- **面板「注入调试」的行首标签被挤成竖排**（1.7.0 真机截图里「摘要得分」变成了一行一个字）：那一行是 flex，标签作为子项默认允许收缩。给标签加 `flex:none; white-space:nowrap`，不再被右侧得分挤扁。
- **会话列只显示 `session-`**：会话 id 若以 `session-` 开头，截前 8 位等于只剩前缀。现在先剥前缀再截 8 位，能看出是哪场会话。

### 内部（测试）

- `test/run.mjs` 给每个子套件**显式剔除**开发机上的调试开关：`SAGE_MEM_DEBUG` / `SAGE_MEM_TASK_ID` / `SAGE_MEM_PROBE_AFTER_MS`。
  起因：把 `SAGE_MEM_DEBUG=1` 设进用户级环境变量（为了看面板的注入调试）之后，宿主进程继承它 → 测试子进程也继承它 →
  `access-test` 里「不开 DEBUG 时零输出 / 恰好一行」两条当场变红。**那不是产品回归，是测试被环境污染** —— 套件必须在干净环境里跑。

### 不变

- 注入链、检索、预算、remote 契约一行未动；`recall-debug-test` 40 条与 `recall-golden-test` 11 场景照旧全绿。

### 文档

- **默认 README 换成中文**（`README.md`），英文版搬到 `README.en.md` —— npm 页面与仓库首屏显示的都是中文那一份；两份顶部互相绝对链接（npm 页面上点得动）。
- **界面预览加两张图**：编辑抽屉、危险动作模态 —— 这两个界面此前在 README 里完全没有截图。现在 13 张展示图全部由真浏览器从仓库代码渲染。
- **致谢改成按代码进入仓库的顺序，把三位外部贡献者都写全**：LITMUS（最早的 Web 记忆管理界面）、mjztjzm（面板 i18n）、暮迟（打开记忆文件夹 / 注入短路闸门 / `interpolate: false`）。此前只写了第一位。

### 实测

- 本机 `npm test`：**3063 passed, 0 failed**（且是在 `SAGE_MEM_DEBUG=1` 已被设进环境的机器上跑的 —— 新加的隔离生效）。

---

## 1.7.0

**主题：注入调试视图（minor）—— 顺手修掉两个「点了没反应」的真机 bug。**

### 行为变更

- **新：面板「工具 ▾ → 注入调试」**（仅 `SAGE_MEM_DEBUG=1` 时出现）。显示最近 8 次注入尝试的账：当时的问题原文（截断 160 字）、扫了几条记忆、摘要逐条得分、正文命中、真正注入的文件、本步正文字节与「本代累计」字节、状态卡字节、被会话预算挡掉几条，以及这一步是「真注入 / 只发卡 / 空」——空的还会标出「同题已注入过，本步去重」。开关关着时入口不出现、记录为零、注入链连 payload 都不构造。
- **账只在进程内存里**：最多 8 条，重启即空；不改记忆目录、不生成任何调试文件。
- **修：工具抽屉点不开**（1.5.0 起就存在）。开抽屉的那一次点击会继续冒泡到 document，被「点外部关闭」当成外部点击，弹层 2 毫秒后自己关掉 —— 用户看到的是「点了完全没反应」。现在抽屉内部（带 `data-smem-drawer` 的容器）的点击不触发外部关闭。
- **修：设置页「打开记忆文件夹」点了没反应**（1.6.0 起就存在）。`spawn('explorer.exe', …, { windowsHide: true })` 会让文件夹窗口被藏起来；Windows 分支不再传 `windowsHide`。

### 不变

- 注入文本零变化：`recall-golden-test` 的 11 个场景仍逐字节相同；检索算法、评分、预算一行没动。
- 开关关着时，**渲染出来的 DOM 与 1.6.5 逐字节一致**（3 屏渲染树剥掉内联 `<style>` 后哈希相同：`f041890e…` / `568a43f1…` / `e8f67224…`）。但**界面快照文件哈希变了** —— 预览页把插件 CSS 内联在同一份 HTML 里，1.7.0 多了约 1.3 KB 调试面板样式（+1276 B/屏）。基线已 `--update`，这条差异记在这里，别当成「偷偷改了界面」。注入链开关关着时零开销、零日志。

### 新增测试

- `test/recall-debug-test.mjs`（40 条）：开关语义 / 环形缓冲上限 8 与顺序 / 返回值是深拷贝副本 / 记忆目录逐字节不变 / 状态目录不出现问题原文 / 零命中也记一条账 / typert strict schema 对拍。
- `client-render-test` +17（321）：抽屉第三项只在开关打开时出现、完整账渲染（问题原文 / 文件名 / 得分 / 字节 / 预算挡掉数）、历史里的去重步骤翻译成人话、空态、旧宿主无该 remote 时降级不报错、「刷新」再拉一次、**同一次点击冒泡到 document 不关闭抽屉**（真机 bug 回归）。
- `open-folder-test`：断言从「`windowsHide` 必须是 true」改成「不许是 true」—— 旧断言把这个 bug 钉成了正确行为。
- 计数守卫同步到 33 条 invocation / 描述符（`structure-test`、`client-exec-test`），memory 面 20 个方法（`archive-test`）。

### 文档

- **默认 README 换成中文**（`README.md`），英文版搬到 `README.en.md` —— npm 页面与仓库首屏显示的都是中文那一份；两份顶部互相绝对链接（npm 页面上点得动）。
- **界面预览加两张图**：编辑抽屉、危险动作模态 —— 这两个界面此前在 README 里完全没有截图。现在 13 张展示图全部由真浏览器从仓库代码渲染。
- **致谢改成按代码进入仓库的顺序，把三位外部贡献者都写全**：LITMUS（最早的 Web 记忆管理界面）、mjztjzm（面板 i18n）、暮迟（打开记忆文件夹 / 注入短路闸门 / `interpolate: false`）。此前只写了第一位。

### 实测

- 本机 `npm test`：**3063 passed, 0 failed**。
- 离线评测 `eval-retrieval --mode all --baseline test/eval/baseline.json`：**退出码 0**，11 项指标**全部持平**（recallAny 0.8696 / recallAll 0.8406 / MRR 0.7693 / 误注入 0.0563），判定无退化。
- 界面快照：3 屏 DOM 剥掉内联样式后与 1.6.5 逐字节相同（见上面「不变」）；快照文件已重生成。
- 真机取证（修复前）：DevTools 控制台抓到 `DOC:工具 ▾@911408 → ADD@911410 → REMOVE@911412` —— 弹层 ADD 后 2 ms 被 REMOVE，坐实「同一次点击自己关掉自己」；「打开记忆文件夹」的 `windowsHide` 用 A/B 对照实测（带它 0 个窗口 / 去掉 1 个窗口）。

---

## 1.6.5

**主题：审查响应 IV —— Node 版本矩阵对齐（零运行时改动）。**

### 行为变更

- **无。** `lib/` 一行未改。

### 工程口径

- **CI 矩阵扩到 Node 18.x / 20.x / 24.x**（Ubuntu），每个版本都跑两遍（第二遍 `TZ=UTC`）。`engines.node >=18` 这个声明现在有 CI 证据，不再是「只写了没验」。
- `q-fixes-095` 对 Node 版本容错：Node < 22.15 没有 `zlib.zstdCompressSync`，Q07（zstd 多帧）改为 **SKIP** 而不是模块实例化阶段 SyntaxError；Q08 的锁所有权断言照常跑。运行时本来就优雅降级 —— `search_sessions` 会明确返回「当前 Node 不支持 zstd 解压，无法读取会话记录」。
- README 兼容性口径同步：CI 覆盖 Node 18/20/24（Ubuntu）；macOS / Windows 没有 CI 覆盖，desktop 宿主探针仍未做。

### 文档

- **默认 README 换成中文**（`README.md`），英文版搬到 `README.en.md` —— npm 页面与仓库首屏显示的都是中文那一份；两份顶部互相绝对链接（npm 页面上点得动）。
- **界面预览加两张图**：编辑抽屉、危险动作模态 —— 这两个界面此前在 README 里完全没有截图。现在 13 张展示图全部由真浏览器从仓库代码渲染。
- **致谢改成按代码进入仓库的顺序，把三位外部贡献者都写全**：LITMUS（最早的 Web 记忆管理界面）、mjztjzm（面板 i18n）、暮迟（打开记忆文件夹 / 注入短路闸门 / `interpolate: false`）。此前只写了第一位。

### 实测

- 本机 `npm test`：**3005 passed, 0 failed**。
- CI 矩阵（Node 18 / 20 / 24）：全绿（run `39985251246`）。

---

## 1.6.4

**主题：审查响应 III —— 检索诊断与指标补齐（零检索算法改动）。**

### 行为变更

- **无。** 检索排序、注入选择、工具与 remote 面一字未改。
- `scripts/eval-retrieval.mjs` 新增 `--report <path>`：生成可读的逐案例诊断报告。
- 评测新增三项**诊断**指标（不进退化门禁，旧 baseline 仍可比）：`Precision@k`（标注相关集·下界）、`noAnswerRefusalRate`、`injectedBytesAvg`（候选片段代理）。

### 新增

- `scoreDocBreakdown()`（`lib/memory/bm25.js`）：逐词元贡献，各项之和严格等于 `scoreDoc()`；`scoreDoc` 改为它的求和，不存在第二份打分实现。
- `docs/retrieval-diagnostics.md`：随版本生成的样本报告，覆盖 4 个已知误注入（a08 / b12 / b14 / b15）、白名单外、无答案注入、已知词法边界与 MISS。每个案例给命中层、evidence 门槛现场值（ratio / sum / rarestDf / run）、逐词元贡献与「为什么」。
- `test/retrieval-report-test.mjs`（11 条）：报告能生成、仍在跑 baseline 比较、包含已知案例与三项新指标。
- `test/eval/README.md` 与发布清单第 3 条同步：发版时用 `--report` 重新生成报告并提交。

### 新增测试（2988 → 3005）

- `bm25-test` 71 → 77（逐词元贡献 6 条，含「和严格等于 scoreDoc」）。
- 新增 `retrieval-report-test.mjs` 11 条。

### 文档

- **默认 README 换成中文**（`README.md`），英文版搬到 `README.en.md` —— npm 页面与仓库首屏显示的都是中文那一份；两份顶部互相绝对链接（npm 页面上点得动）。
- **界面预览加两张图**：编辑抽屉、危险动作模态 —— 这两个界面此前在 README 里完全没有截图。现在 13 张展示图全部由真浏览器从仓库代码渲染。
- **致谢改成按代码进入仓库的顺序，把三位外部贡献者都写全**：LITMUS（最早的 Web 记忆管理界面）、mjztjzm（面板 i18n）、暮迟（打开记忆文件夹 / 注入短路闸门 / `interpolate: false`）。此前只写了第一位。

### 实测

- `npm test`：**3005 passed, 0 failed**。
- 离线评测：`compared`、判定无退化、退出码 0；报告覆盖 17 个触发诊断的案例。

---

## 1.6.3

**主题：审查响应 II —— 读路径一致性、快照压力回归、npm 口径统一（零用户可见新能力）。**

### 行为变更

- **没有新增功能。** 两处内部行为收紧：
  - 记忆 / 归档 / 索引的读取改为 `open` 后**对同一个句柄** `fstat` 复核身份与大小，再从该句柄读。检查之后被换掉的路径会被拒绝（`code=changed`），而不是把没检查过的内容交出去 —— 外部审查 SEC-01 的确定性复现见 `test/safe-read-test.mjs`。
  - 星图面板的单条读取补上 `shadowsReserved` + `inspectMemoryEntry`：超过 512 KB 的普通记忆、符号链接 / 目录联接、保留名别名不再从面板这条路径被读出（R19）。
- 若你在面板里打开过超过 512 KB 的普通记忆，现在会看到拒绝提示 —— 与注入链 / 工具读同一把尺子。

### 不变

- 工具名、参数、remote 名、注入逻辑、设置项不变；归档 / 删除 / 回滚语义不变。

### 新增测试（2971 → 2988）

- `safe-read-test.mjs` 11 条：正常读、闸门后换更大的文件 / 同尺寸另一个文件（确定性，不靠赛跑）、无 inode 平台退化、闸门后删除、星图读闸门。
- `snapshot-stress-test.mjs` 6 条：8 × 20 MB 快照、MANIFEST 逐文件 sha256、峰值 RSS < 256 MB（本机实测约 166 MB）。

### 工程口径

- **仓库统一用 npm**：移除失效的 `pnpm-lock.yaml`（fresh clone 下 `--frozen-lockfile` 因 `pnpm-workspace.yaml` 未入库而失败）；README「参与开发」写明。`pnpm test` 仍可用，但它只是 npm script 的别名。
- README「权限与隐私」补「记忆目录的信任边界」：能写记忆目录的人本就能改变注入内容，这不是插件漏洞；能防的是检查之后被掉包，防不了已被授权写目录的人。

### 文档

- **默认 README 换成中文**（`README.md`），英文版搬到 `README.en.md` —— npm 页面与仓库首屏显示的都是中文那一份；两份顶部互相绝对链接（npm 页面上点得动）。
- **界面预览加两张图**：编辑抽屉、危险动作模态 —— 这两个界面此前在 README 里完全没有截图。现在 13 张展示图全部由真浏览器从仓库代码渲染。
- **致谢改成按代码进入仓库的顺序，把三位外部贡献者都写全**：LITMUS（最早的 Web 记忆管理界面）、mjztjzm（面板 i18n）、暮迟（打开记忆文件夹 / 注入短路闸门 / `interpolate: false`）。此前只写了第一位。

### 实测

- `npm test`：**2988 passed, 0 failed**。
- 离线评测：与 `test/eval/baseline.json` 对比 `compared`、判定无退化、退出码 0。

---

## 1.6.2

**主题：外部代码审查响应 I —— 发布元信息一致性与可验证性（零运行时改动）。**

### 行为变更

- **无。** 运行时行为、工具名、参数、remote 面、注入逻辑一字未改。
- 文档口径更正：根 README 曾把 **`1.0.0`（契约基线）** 标成「当前版本」，而包版本已是 1.6.1。现在双语 README 分开写「当前发布版本」与「契约基线」，并由 `release-test` 钉住，下个版本忘记同步会直接变红。
- 兼容性口径更正：`compatible` 明确表示「该宿主代的 codec / manifest 契约核对过」，**不表示**在那个确切宿主构建上跑过端到端探针；补记本机实跑所用的 DSH `0.2.1-rc.1`，并把 CI 覆盖（Ubuntu + Node 24 + `0.2.0-rc.1` 一代 peer）与声明范围（Node ≥18 / DSH 单边开区间）之间的差距写清。

### 新增门禁

- `release-test.mjs` 新增 22 条：`npm pack --dry-run` 白名单（只允许 `lib/**` 与根文件；`lib/` 每个 `.js` 都必须在包里；`test/`、`docs/`、`scripts/`、`*.tgz` 一律不许出现）；双语 README 的当前发布版本 == `package.json.version`；`CHANGELOG` 首个版本标题 == 同一数字；双语 README 兼容表 == `package.json.dsh.compatibility.dshReleases`（均含反向对照）。
- `docs/review-findings.md` 增记 2026-10-23 外部审查的 10 条发现与处置（R10–R19）。

### 新增测试（2949 → 2971）

- 新增 `release-test.mjs` 22 条（打包 11 + 版本一致性 7 + 兼容表对拍 4）。
- `doc-consistency-test` 保持 55 条不变（版本/兼容表职责移到 `release-test`，避免自引用台账）。

### 文档

- **默认 README 换成中文**（`README.md`），英文版搬到 `README.en.md` —— npm 页面与仓库首屏显示的都是中文那一份；两份顶部互相绝对链接（npm 页面上点得动）。
- **界面预览加两张图**：编辑抽屉、危险动作模态 —— 这两个界面此前在 README 里完全没有截图。现在 13 张展示图全部由真浏览器从仓库代码渲染。
- **致谢改成按代码进入仓库的顺序，把三位外部贡献者都写全**：LITMUS（最早的 Web 记忆管理界面）、mjztjzm（面板 i18n）、暮迟（打开记忆文件夹 / 注入短路闸门 / `interpolate: false`）。此前只写了第一位。

### 实测

- `npm test`：**2971 passed, 0 failed**。
- `pnpm test`：同样 **2971 passed, 0 failed**（`release-test` 兼容 pnpm 的 `pack --json` 对象形态；两种入口都实测过）。
- `npm pack --dry-run`：64 个条目（`lib/` 58 + 根文件 6），无 test / docs / scripts / tgz。
- 离线评测：与 `test/eval/baseline.json` 对比 `compared`、判定无退化、退出码 0（11 项持平）。

### 审查响应

- 外部审查报告（2026-10-23，基于 1.6.1）的逐条核验与处置见 `docs/review-2026-10-23-response.md`：确认项 1 条（本版修）；潜在风险 / 基准观察 3 条（SEC-01 窗口真实但威胁模型不成立、PERF-01 真实规模不构成问题、RET-01 数字全对但口径需纠正）；打包 1 条（未发现缺陷，加门禁）；兼容性 1 条（口径修正）；证据阻塞 1 条（环境问题，非仓库缺陷）；可观测性建议 1 条（排 1.6.4）。
- 需要压力测试、读路径加固、检索诊断的项**没有**塞进本版 —— 按「一版一件事」排入 1.6.3 / 1.6.4，验收判据见该响应文档的「后续」一节。

---

## 1.6.1

**主题：空记忆库一键建立 `MEMORY.md` 索引骨架。**

### 行为变更

- 「记忆管理 → 文件列表」的空态（一条记忆都没有时）新增「建立索引骨架」：写入一份
  `MEMORY.md` 引导文件 —— 索引写法（一条记忆一行）加四类记忆（user / feedback / project / reference）的说明。
- **已有 `MEMORY.md` 时只提示「已经存在」，一个字都不改**；先读再写，读得到就停。
- 走的是既有的 `readRaw` / `writeRaw` 保留名接口，**没有新增 remote、没有改契约面**。

### 为什么不做成启动时自动建

插件加载时静默往记忆目录写文件，会同时污染用户目录和测试用的临时目录；把它做成一个
**显式动作**（用户看见空态、自己点），既保守又能解释。想要全自动的话是另一个决定，先不做。

### 新增测试（2944 → 2949）

- `client-render-test` 新增第 18 组（5 条）：空态有按钮、点击写入骨架、成功提示、
  已有索引不覆盖、提示「已经存在」。

### 文档

- **默认 README 换成中文**（`README.md`），英文版搬到 `README.en.md` —— npm 页面与仓库首屏显示的都是中文那一份；两份顶部互相绝对链接（npm 页面上点得动）。
- **界面预览加两张图**：编辑抽屉、危险动作模态 —— 这两个界面此前在 README 里完全没有截图。现在 13 张展示图全部由真浏览器从仓库代码渲染。
- **致谢改成按代码进入仓库的顺序，把三位外部贡献者都写全**：LITMUS（最早的 Web 记忆管理界面）、mjztjzm（面板 i18n）、暮迟（打开记忆文件夹 / 注入短路闸门 / `interpolate: false`）。此前只写了第一位。

### 实测

- `npm test`：**2949 passed, 0 failed**（client-render 299 → 304）。

---

## 1.6.0

**主题：记忆管理页直接打开记忆文件夹（社区贡献）。**

### 行为变更

- 「记忆管理 → 文件列表」头部新增「打开记忆文件夹」：host 侧用系统文件管理器打开当前记忆目录
  （Windows `explorer.exe` / macOS `open` / 其它 `xdg-open`），进程 detached、不等待窗口。
  路径固定为插件的记忆目录，不接受界面传入 —— 「打开任意路径」不是一个能力。
- 窄窗口（≤420px）下头部动作区允许换行，多一个按钮不会把标题挤掉。

### 不变

- 其余界面与 remote 面不变；原有入口一个没动，按钮是加法。

### 新增测试（2926 → 2944）

- `test/open-folder-test.mjs`（15 条）：平台映射、spawn 接线（detached / ignore stdio / 不经过 shell /
  unref）、失败路径；注入 `platform` / `spawn`，Linux CI 上不会真的去开窗口。
- `client-render-test` 新增第 17 组（3 条）：按钮只在文件列表出现、目录已知时可用、切到星图页不出现。
- 界面快照因窄窗 CSS 多一条规则而重生成（三屏哈希更新，见 `test/fixtures/client-snapshots.json`）。

### 文档

- **默认 README 换成中文**（`README.md`），英文版搬到 `README.en.md` —— npm 页面与仓库首屏显示的都是中文那一份；两份顶部互相绝对链接（npm 页面上点得动）。
- **界面预览加两张图**：编辑抽屉、危险动作模态 —— 这两个界面此前在 README 里完全没有截图。现在 13 张展示图全部由真浏览器从仓库代码渲染。
- **致谢改成按代码进入仓库的顺序，把三位外部贡献者都写全**：LITMUS（最早的 Web 记忆管理界面）、mjztjzm（面板 i18n）、暮迟（打开记忆文件夹 / 注入短路闸门 / `interpolate: false`）。此前只写了第一位。

### 实测

- `npm test`：**2944 passed, 0 failed**。
- 贡献：[@DDDMUC](https://github.com/DDDMUC)（暮迟）实现 host 侧与初版测试（PR #4）；
  维护侧补了渲染断言、窄窗换行与这次发布。

---

## 1.5.3

**主题：继续拆 Section —— 文件列表这一屏独立成件。** 界面零变化，快照哈希为证。

### 行为变更

- 无。

### 内部结构

- 新增 `client/72-files-view.js`：文件列表这一屏（四种空态 + 卡片列表 + 归档 banner）成为只吃 props 的
  `FilesView` 组件；状态、筛选语义、动作回调仍全部由 Section 传入。
  `70-memory-panel.js` 933 → **868 行**，构建分片 15 → **16**。
- `FilesView` 与 1.5.2 的 `FilterBar` 同规则：**只渲染**，不藏状态、不发请求。

### 验证

- `npm test`：**2926 passed, 0 failed**（client-render 296 条 DOM/文案断言全绿）。
- **界面快照 3/3 与 1.5.2 基线完全一致** —— 这是「纯搬移、零视觉变化」的机器证据；
  如果快照变了，就说明这版不是纯搬移。

### 没做的

- 每屏 IIFE / 显式 public surface 仍没做：现在所有分片共用一个 factory scope，`client-scope` 守卫
  （29 条）已经管住了「同一名字声明两次」这类真问题；IIFE 只是把作用域再收紧一层，
  对用户、对契约都没有可见收益，等真有名字冲突再加。

## 1.5.2

**主题：Section 减负（筛选条抽成独立组件）+ 界面快照守卫。** 界面一个像素都没变。

### 行为变更

- 无。

### 内部结构

- 新增 `client/74-filter-bar.js`：筛选条成为只吃 props、只渲染的组件；筛选语义（组内 OR / 组间 AND）
  仍在 Section 里算好再传进去。`70-memory-panel.js` 从 998 行降到 **933 行**，构建分片 14 → 15。
- 新增 `test/_client-snapshot.mjs`：把 3 屏（文件列表 / 自动做梦·设置 / 体检）的真渲染树
  sha256 存进 `test/fixtures/client-snapshots.json`。纯结构搬移必须哈希不变；有意改界面时用
  `node test/_client-snapshot.mjs --update` 重生成，并在 CHANGELOG 说明。
  **它不挂进 `npm test`**（要再起一遍渲染套件，且正常状态是「等一次有意改界面才变」）。

### 不变

- `client-render-test` 296 条全绿（DOM 结构与文案完全一致）；其余全部断言不变。
- remote / 描述符 / 构建方式 / 环境变量 / 状态文件均未动。

### 文档

- **默认 README 换成中文**（`README.md`），英文版搬到 `README.en.md` —— npm 页面与仓库首屏显示的都是中文那一份；两份顶部互相绝对链接（npm 页面上点得动）。
- **界面预览加两张图**：编辑抽屉、危险动作模态 —— 这两个界面此前在 README 里完全没有截图。现在 13 张展示图全部由真浏览器从仓库代码渲染。
- **致谢改成按代码进入仓库的顺序，把三位外部贡献者都写全**：LITMUS（最早的 Web 记忆管理界面）、mjztjzm（面板 i18n）、暮迟（打开记忆文件夹 / 注入短路闸门 / `interpolate: false`）。此前只写了第一位。

### 实测

- `npm test`：**2926 passed, 0 failed**（总数不变 —— 快照守卫是手动套件）。
- `node test/_client-snapshot.mjs`：3/3 屏哈希与基线一致；反向对照（不同内容哈希不同）通过。
- `lib/client.js`：15 个分片。

### 还在队列里的

- Section 剩下的 933 行（文件列表 / 表单 / 归档动作）还没拆成独立视图，每屏 IIFE 也还没做 ——
  下一步按「FilesView 拆出 + 快照哈希守零变化」继续。

## 1.5.1

**主题：筛选条密度（原 1.6.0 清单里的一件，按小版本先落）。** 行为只有「筛选条怎么摆」这一块。

### 行为变更

- **标签筛选默认只平铺出现次数最多的 6 个**；还有更多时右侧给一个 `更多标签 (N)`，
  点开在筛选条内展开全部（再点变 `收起标签`）。标签数量少的时候完全看不出差别（仍然全平铺）。
- **有筛选时多一条「活动筛选汇总」**：`状态：已归档 ×`、`类型：项目 ×`、`标签：#dsh ×`、
  `搜索：… ×` 各占一项，点 `×` **只撤掉那一项**；末尾的「清除全部」才是一次全撤。
  原筛选条右侧的「清除筛选」按钮保留（两条路都通）。

### 不变

- 筛选语义没变：组内 OR、组间 AND、再与搜索 AND；计数、排序、归档灰卡、星图都不受影响。
- remote / 描述符 / 构建方式 / 环境变量 / 状态文件全部未动。

### 新增测试（+8 条，2918 → 2926）

- `client-render-test` 新增第 16 组：8 个标签时只平铺 6 个、`更多标签 (2)` 可展开/收起、
  汇总行写清「类型：项目 ×」且点 `×` 只撤该项、没有筛选时汇总行不出现。

### 文档

- **默认 README 换成中文**（`README.md`），英文版搬到 `README.en.md` —— npm 页面与仓库首屏显示的都是中文那一份；两份顶部互相绝对链接（npm 页面上点得动）。
- **界面预览加两张图**：编辑抽屉、危险动作模态 —— 这两个界面此前在 README 里完全没有截图。现在 13 张展示图全部由真浏览器从仓库代码渲染。
- **致谢改成按代码进入仓库的顺序，把三位外部贡献者都写全**：LITMUS（最早的 Web 记忆管理界面）、mjztjzm（面板 i18n）、暮迟（打开记忆文件夹 / 注入短路闸门 / `interpolate: false`）。此前只写了第一位。

### 实测

- `npm test`：**2926 passed, 0 failed**（client-render 288 → 296）。
- 演示数据的标签只有 4 个，因此展示图不需要重出（6 ✓ 上限内没有可见变化）。

### 还在队列里的

- `70-memory-panel` 946 行 Section 拆三片 / 每屏 IIFE / 3 屏快照哈希 —— 内部结构，不影响用户；
  按你说的「小版本号」节奏，下一版单独做。

## 1.5.0

**主题：界面优化（信息层级 / 密度 / 空态 / 长文 / 动作分组 / 窄窗）。** 功能与契约面不变，
所有 remote、描述符、环境变量都没动。

### 界面变化（用户可见）

1. **头部带精简**：去掉「当前 tab 名」（tab 高亮已经说明）与「目录可读」文字（收进状态点 `title`），
   直接子节点 8 → 6；计数徽标保留（筛选后仍有信息量）。
2. **tab 栏分组**：`文件列表 · 记忆星图 ｜ 自动归档 · 自动做梦 · 体检` —— 用一条细分隔表示
   「看」与「设置 · 自动化」两组；形状仍是下划线 tab。
3. **动作按语义分组**：卡片动作变成 `编辑 ｜ 锁定 / 归档 / 删除`，归档卡 `编辑 ｜ 恢复 / 彻底删除`；
   危险动作仍是组内最后一个、仍是 danger 色。
4. **空态统一成「一句现状 + 一个动作」**：空库 → `+ 添加记忆`；归档区空 → `回文件列表`；
   活动为空 → `切到已归档`；筛选无结果 → `清除筛选`；加载中改成三行骨架（不再是一行「加载中…」）。
5. **长文本**：归档卡描述与活动卡同一套 clamp + 点击展开；归档理由 clamp 2 行（内容不截断，
   全文在 `title` 里）。
6. **窄窗口（≤420px）**：头部带与筛选条可换行、卡片动作允许换行且隐藏分隔符、搜索框收窄；
   星图高度改 `clamp(320px,55vh,620px)`（矮窗口不再把设置弹窗撑出去）；两列网格
   `minmax(330px→260px)`；抽屉加 `max-width` 不贴边溢出。
7. **可访问性**：tab 栏 `role=tablist` / 每个 tab `role=tab` + `aria-selected`；通知条
   `role=status` / `role=alert`；工具抽屉补 `aria-haspopup="menu"`。

### 不变

- remote 面、31 条描述符、`lib/client.js` 的加载方式、环境变量与状态文件格式全部未动。
- 所有按钮顺序、危险动作位置、tab 文案、筛选逻辑都没改。

### 新增测试（+22 条，2896 → 2918）

- `client-render-test` 新增第 15 组：头部带 ≤6 节点、无「目录可读」文字、tab role 与分隔、
  卡片的动作分隔与顺序、归档卡 clamp 展开、四种空态动作、媒体查询与 clamp/clamp-2 规则、
  抽屉 `aria-haspopup`。
- 一条旧断言随之更新：「星图页也有同一条头部带」从「文字里有目录可读」改成
  「状态点 `title` 里带目录可读」——这是本次**有意**改掉的呈现，不是放宽。

### 没做的（记入 D24，留 1.6.0）

- **标签 chip 封顶 top6 + 更多**（5.2）与「活动筛选汇总」：需要新 popover 状态，单独一版。
- **`70-memory-panel` 946 行 Section 拆三片、每屏 IIFE、3 屏快照哈希**：属内部结构，
  等界面稳定后单独做，届时用快照哈希证明零变化。

### 文档

- **默认 README 换成中文**（`README.md`），英文版搬到 `README.en.md` —— npm 页面与仓库首屏显示的都是中文那一份；两份顶部互相绝对链接（npm 页面上点得动）。
- **界面预览加两张图**：编辑抽屉、危险动作模态 —— 这两个界面此前在 README 里完全没有截图。现在 13 张展示图全部由真浏览器从仓库代码渲染。
- **致谢改成按代码进入仓库的顺序，把三位外部贡献者都写全**：LITMUS（最早的 Web 记忆管理界面）、mjztjzm（面板 i18n）、暮迟（打开记忆文件夹 / 注入短路闸门 / `interpolate: false`）。此前只写了第一位。

### 实测

- `npm test`：**2918 passed, 0 failed**（client-render 266 → 288）。
- 展示图重出 10 张（头部带、动作分隔、空态都变了）；照片里能看到 `编辑 ｜ 锁定 归档 删除` 的分组。
- 窄窗自动判据只到「规则进了产物」；人工走查 560px HTML 仍待做（记在测试注释里）。

## 1.4.0

**主题：客户端共享基元收敛 + 死代码清理。** 界面一个像素都没有变（266 条渲染断言全绿）。

### 行为变更

- 无。两处 DOM 里少了无样式类名（`smem-seg` / `smem-audit-secs`，全仓库 CSS 都没有它们），
  以及字节格式化并入 `fmtSize`（星图文件都 < 512 KB，显示完全一致）。

### 不变

- 界面：`client-render-test` 266 条断言（含文案、按钮顺序、空态、星图几何）全绿，一条文案没改。
- 契约：`client/30-descriptors.js` 零 diff，`client-exec-test` 的 31 条描述符对表不变。
- 构建产物仍由 `npm run build:client` 从分片拼接；`build-fresh` 照常盯着漂移。

### 内部结构

| 变化 | 内容 |
|---|---|
| 新增 `client/05-shared.js` | 基础类型检查 / `parseSchema` / `strSchema` / `unwrap` / `fmtSize` / `hexA` / 类型词表（排序·标签·emoji）与两套星图配色 |
| `10` / `20` / `50` | 删掉各自的 `isStr/isNum/strSchema/unwrap/fmtSize/fmtBytes` 与 3 份类型词表副本，改用共享那份 |
| 死代码（7 项） | `StarmapOverlay` / `StarmapEdgeTab` / `uiStore` / `setOpen` / `useOpen` / 未用的 `renderSlot` 局部变量 / 4 条无主 CSS 规则 + 2 个无样式类名 |
| 构建顺序 | `CLIENT_PARTS` 在 00 与 10 之间插入 `05-shared.js`（14 个分片） |

### 新增测试（+29 条，2867 → 2896）

- `test/client-scope-test.mjs`（29 条）：14 个共享名字**只许在 05 声明一次**、05 的拼接顺序在
  引用它的分片之前（否则 TDZ）、构建产物里该段只出现一次；7 项死代码确实消失；
  3 条反向对照（合成源码里声明两份必须报、只有 05 一份必须过、注释里提到不算）。
- `test/run.mjs` 登记该套件（放在 `client-exec` 之后）。

### 没做的（诚实清单，理由见 D23）

- `70-memory-panel`（946 行的 Section）拆分、每屏一个 IIFE、3 屏快照哈希 —— 与 1.5.0 的
  UI 改动是**同一片区域**，拆两次等于把同一个风险付两遍。1.5.0 一起做，并用快照哈希钉「界面不变」。

### 文档

- **默认 README 换成中文**（`README.md`），英文版搬到 `README.en.md` —— npm 页面与仓库首屏显示的都是中文那一份；两份顶部互相绝对链接（npm 页面上点得动）。
- **界面预览加两张图**：编辑抽屉、危险动作模态 —— 这两个界面此前在 README 里完全没有截图。现在 13 张展示图全部由真浏览器从仓库代码渲染。
- **致谢改成按代码进入仓库的顺序，把三位外部贡献者都写全**：LITMUS（最早的 Web 记忆管理界面）、mjztjzm（面板 i18n）、暮迟（打开记忆文件夹 / 注入短路闸门 / `interpolate: false`）。此前只写了第一位。

### 实测

- `npm test`：**2896 passed, 0 failed**。
- `lib/client.js`：14 个分片，242.6 KB（1.3.0 是 13 个分片）。

## 1.3.0

**主题：单一事实来源。** 把「同一件事的第二份实现」收敛成一份，并给「只许有一份」加守卫。
不改功能；可见变化只有保留名校验收紧（见下）。

### 行为变更

- **保留名（`reserved.json` / 设置页填的名字）校验收紧**：统一走与文件系统同宽的规则，
  `? * " < > |` 与控制字符也会被拒。这些名字在 Windows 上本来就建不出来；
  此前是「Linux 认、Windows 崩」，现在两端一致拒绝。合法名字的行为一个字没变。

### 不变

- 注入输出逐字节一致（`recall-golden` 11/11）。
- typert 契约零 diff：与 `v1.2.1` 的 31 条 invocation 逐字段（id / 参数 / typeSymbol /
  sourceLocation）比较，可序列化字段**全等**；`lib/typert.host.js` 只换了三处常量的来源。
- 面板、remote 方法、环境变量语义、状态文件格式均未动。
- 审计输出未变：`parseFrontmatterLite` 改成正典解析的薄包装后，14 组边界 + 30 份语料逐份对拍一致。

### 内部结构

| 新增 / 修改 | 内容 |
|---|---|
| `lib/shared/md-name.js` | 合法 .md 名的**唯一**判据（单段 / 无分隔符 / 无冒号 / 大小写不敏感）+ 索引与流水规范名 |
| `lib/shared/stamp.js` | `stampDate` / `stampHuman` / `stampCompact`（三份时间戳实现合成一份） |
| `lib/shared/limits.js` | 512 KB 与 4 MB 两个上限（config 与 typert 共用） |
| `memory/config.js` | 成为 `LIMIT_SPECS` 唯一定义；五个上限从它派生 |
| `audit.js` / `frontmatter.js` | `parseFrontmatterLite` 改为薄包装；新增 `hasFrontmatter` |
| `prompt.js` / `index-file.js` / `tools.js` | 各自的日期、索引名、非条目名副本改为引用共享定义 |

### 新增测试（+65 条，2802 → 2867）

- `test/shared-parity-test.mjs`（44 条）：33 个文件名输入在 isPlainMdName / rawName /
  fileNameSchema / safeName 四处的接受集合；5 个时刻的三种时间戳与 1.2.x 实现逐字相同；
  14 组 frontmatter 边界 + 30 份评测语料两份解析器逐字段一致。
- `test/duplication-test.mjs`（21 条）：7 条「只许一处」的字面量规则（先剥注释）、
  共享模块零依赖、`lib/` 根目录清单，外加 3 条反向对照（多写一份副本会红、只有白名单不报、
  注释里提到不算）。**守卫自己证明自己不是空转。**
- `test/structure-test.mjs`：单文件上限从 1100 收到 **900** 行（实际最大 861）。

### 文档

- **默认 README 换成中文**（`README.md`），英文版搬到 `README.en.md` —— npm 页面与仓库首屏显示的都是中文那一份；两份顶部互相绝对链接（npm 页面上点得动）。
- **界面预览加两张图**：编辑抽屉、危险动作模态 —— 这两个界面此前在 README 里完全没有截图。现在 13 张展示图全部由真浏览器从仓库代码渲染。
- **致谢改成按代码进入仓库的顺序，把三位外部贡献者都写全**：LITMUS（最早的 Web 记忆管理界面）、mjztjzm（面板 i18n）、暮迟（打开记忆文件夹 / 注入短路闸门 / `interpolate: false`）。此前只写了第一位。

### 实测

- `npm test`：**2867 passed, 0 failed**。
- `node scripts/structure-report.mjs`：`lib/index.js` 740 行 / 构造函数 26 行；
  最大单文件 `typert.host.js` 861 行（方案目标 800 未达，理由见 `docs/decisions.md` D22）。
- 与 `v1.2.1` 的 typert manifest 对拍：31/31 条可序列化字段全等。

## 1.2.1

**主题：修掉 1.2.0 的 CI 红。** 产品代码一行没动 —— 红的是新加的 golden 夹具在 Linux 上差 6 个字符。

### 行为变更

- 无。

### 修复

- **1.2.0 的 Linux CI 失败是夹具的路径占位符不一致**：注入头部的目录被整串替换成
  `<MEMORY_DIR>`（12 字符），而状态卡里被截断的半截路径走形状归一变成 `<PATH>`（6 字符）。
  Windows 上目录长、状态卡只截到半截，两种占位符各归各的；Linux 的 `/tmp/...` 短到整段塞得下，
  同一段路径走了第一条规则 → 实际文本比夹具长 6 字符（`budget-exhausted` 1603→1609、
  `card-over-budget` 92→98）。
  修法：`test/_recall-scenarios.mjs` 统一用 `<PATH>` 一个占位符（头部与状态卡同一个），
  夹具重新生成。**判据没有放宽**：仍是逐字节相等。

### 不变

- npm 包内容与 1.2.0 相同（`files` 白名单里没有 `test/`，夹具与生成脚本不随包发布）。
- 契约、31 条 remote、面板、环境变量、状态文件格式全部未动。

### 文档

- **默认 README 换成中文**（`README.md`），英文版搬到 `README.en.md` —— npm 页面与仓库首屏显示的都是中文那一份；两份顶部互相绝对链接（npm 页面上点得动）。
- **界面预览加两张图**：编辑抽屉、危险动作模态 —— 这两个界面此前在 README 里完全没有截图。现在 13 张展示图全部由真浏览器从仓库代码渲染。
- **致谢改成按代码进入仓库的顺序，把三位外部贡献者都写全**：LITMUS（最早的 Web 记忆管理界面）、mjztjzm（面板 i18n）、暮迟（打开记忆文件夹 / 注入短路闸门 / `interpolate: false`）。此前只写了第一位。

### 实测

- 本机 `npm test`：**2802 passed, 0 failed**。
- Linux CI：绿（这次先等 CI 绿再发 npm —— 1.2.0 是发完才发现 CI 红，顺序反了）。

## 1.2.0

**主题：组合根瘦身。** 把注入链从 `MemoryGateway` 构造函数里搬出来，让它能**不搭宿主就被单测**；
行为一个字都不改（11 份 golden 逐字节证明），typert 契约与客户端零 diff。

### 行为变更

- **`SAGE_MEM_DEBUG` 现在可以运行时打开**：原来它只在模块加载时读一次，测试靠「用 query 重载
  `lib/index.js`」切换；拆成独立模块后那条路失效了。改成每次调用现读环境变量 —— 成本可忽略，
  换来的是不必重启就能打开调试（行为变化仅此一条）。

### 不变

- **注入输出逐字节一致**：10 个有注入的场景 + 1 个空场景，`test/recall-golden-test.mjs` 与
  v1.1.0 生成的夹具逐字节相同。
- **typert 契约零 diff**：31 条 invocation、31 条 `markRemote`、三个 Gateway 类仍在 `lib/index.js`
  （`sourceLocation` 全钉在 `lib/index.js:1:1`）；`lib/typert.host.js` 与 `client/`、`lib/client.js` 未改。
- 所有面板行为、remote 方法、环境变量语义、状态文件格式均未变。

### 内部结构（给维护者）

| 位置 | 变化 |
|---|---|
| `lib/index.js` | 1431 → **739 行**；`MemoryGateway` 构造函数 540 → **26 行**（只剩四块挂载 + 两行接线）；本地 import 16 条 |
| `lib/recall/` | 新增：`state`（会话状态）/ `select`（选材）/ `compose`（渲染与预算）/ `text`（文本）/ `injector`（编排）/ `debug` + barrel |
| `lib/assembly/` | 新增：autodream / 检索工具 / 观测 / 写入门 四块挂载，各一个 `mountXxx` |
| `lib/settings.js` | 新增：`LIMIT_SPECS` / 设置文件 / 保留名名单 / 原样读写名字校验 |
| `lib/autodream/{audit,tools,prompt}.js` | 从 `lib/` 根移入子目录（纯搬移；`lib/autodream.js` 的再导出面不变） |

### 新增测试（+60 条，2742 → 2802）

- `test/recall-golden-test.mjs`（12 条）：11 个场景逐字节比对（夹具由 `scripts/gen-recall-golden.mjs`
  从 1.1.0 生成后入库）。
- `test/recall-unit-test.mjs`（27 条）：**没有一条需要 `new MemoryGateway`** —— 代次归零、baseline
  只来一次、摘要/正文并集、签名去重、意图放宽、截断、两本账、卡去重、纯卡输出。
- `test/structure-test.mjs`（19 条）：体积（index ≤800 行 / 构造函数 ≤60 行 / 单文件 ≤1100 行）、
  依赖方向（memory 不认识 autodream；recall 只依赖 memory；assembly 不反向依赖组合根）、
  typert 契约位置、barrel 接线。
- `test/write-gate-wiring-test.mjs`（+2）：迁移目标文件到 `lib/assembly/write-gate-mount.js`，
  并新增「组合根真的调了 `mountWriteGate`」与「组合根里没有 `ctx.inject`」。
- `test/env-contract-test.mjs`：`SAGE_MEM_TASK_ID` 的源码断言迁移到 `lib/recall/injector.js`
  （判据从 200 字符窗口收窄到**取值那一行**，避免误伤注释）。

### 文档

- **默认 README 换成中文**（`README.md`），英文版搬到 `README.en.md` —— npm 页面与仓库首屏显示的都是中文那一份；两份顶部互相绝对链接（npm 页面上点得动）。
- **界面预览加两张图**：编辑抽屉、危险动作模态 —— 这两个界面此前在 README 里完全没有截图。现在 13 张展示图全部由真浏览器从仓库代码渲染。
- **致谢改成按代码进入仓库的顺序，把三位外部贡献者都写全**：LITMUS（最早的 Web 记忆管理界面）、mjztjzm（面板 i18n）、暮迟（打开记忆文件夹 / 注入短路闸门 / `interpolate: false`）。此前只写了第一位。

### 实测

- `npm test`：**2802 passed, 0 failed**。
- 反向对照（一次性，手工跑）：把 golden 夹具改一个词 → `recall-golden` 变红；
  把 `mountWriteGate` 挪进 `ctx.inject` → `write-gate-wiring` 变红（并因监听器没注册而崩溃）。
  **两条守卫都不是空转。**
- `node scripts/structure-report.mjs`：见上表数字，`sourceLocation` 全部 `lib/index.js:1:1 = true`。

## 1.1.0

**主题：档案馆终于有了「彻底删除」。** 一个新入口 + 它的两道闸门；归档本身仍然只移不删。

### 行为变更

- **档案馆里的条目多了「彻底删除」**：归档区里每一条的动作从「编辑 / 恢复」变成「编辑 / 恢复 / 彻底删除」。
  - 点「彻底删除」**不会当场删**：先展开一条确认，写清「会从 `archive/` 里真的删掉、不能恢复」，
    再点「确认彻底删除」才动手。要留它就点「恢复」，先放回活动记忆。
  - 删除只碰 `archive/` 里那一份：根目录的同名活记忆一个字节不动（归档件与活记忆是两回事）。
  - **代次判据**：确认框带着列表里那条的 `archived_at`，宿主拿它核对盘上那份。若这期间它被恢复、
    又被另一版同名记忆归档进来，删除请求会被拒绝（`changed`），提示刷新后再看 —— **名字不是身份**。
    老归档件没有留痕时两边都是空串，仍然可删。

### 不变

- **归档动作仍然只移不删**：手动归档、自动归档、autodream 的 `archive_memory` 三条入口都不删文件。
- 自动做梦的工具集里仍然没有「删除」这个能力；回滚仍然把「不该存在」的文件移进 `archive/`。
- 契约面没有变（面板与接口方法名本来就不在 `docs/1.0.0-contract.md` 的承诺里）。

### 新增测试

- `test/archive-test.mjs` 新增第 10b 组（**+19 条**，128 → 147）：成功 / 失败分支都过 manifest schema、
  代次不符拒绝且文件还在、活动记忆 / 不存在 / 保留名 / 带路径 / 非 `.md` 的拒绝矩阵、
  归档区被换成目录联接时拒绝（外部文件仍在）、重复删除被拒绝、**同名活记忆一个字节没动**。
- `test/client-render-test.mjs` 新增第 2b 组并改写第 2 组（**+18 条**，248 → 266）：
  点「彻底删除」只展开确认条、不发请求；确认条写明「不能恢复 / 要留就先恢复」；
  确认后请求带上归档代次；宿主拒绝时理由原样显示、卡片仍留在列表里。
- `test/client-exec-test.mjs` 描述符对表从 30 条改成 31 条（两侧逐条严格比对的判据不变）。
- README 双语与展示图同步：文件列表那张现在带「彻底删除」，归档候选那张写明「归档 ≠ 删除，
  真要删得去档案馆」。

### 文档

- **默认 README 换成中文**（`README.md`），英文版搬到 `README.en.md` —— npm 页面与仓库首屏显示的都是中文那一份；两份顶部互相绝对链接（npm 页面上点得动）。
- **界面预览加两张图**：编辑抽屉、危险动作模态 —— 这两个界面此前在 README 里完全没有截图。现在 13 张展示图全部由真浏览器从仓库代码渲染。
- **致谢改成按代码进入仓库的顺序，把三位外部贡献者都写全**：LITMUS（最早的 Web 记忆管理界面）、mjztjzm（面板 i18n）、暮迟（打开记忆文件夹 / 注入短路闸门 / `interpolate: false`）。此前只写了第一位。

### 实测

- `npm test`：**2742 passed, 0 failed**（1.0.2 是 2705，差额正好是新加的 19 + 18 条）。

## 1.0.2

**主题：报告「过程」里不再漏出模型自己的标题。** 一行渲染修复 + 它的断言。

### 行为变更

- **「过程」每一步取模型文字的前 120 字，现在先压平空白再截断。**

  1.0.1 之前直接 `slice(0, 120)`。而模型那一步的文字里常带换行与 `## 标题` ——
  换行会把一条列表项撑成好几行，标题会被当成**真标题**渲染出来，于是整份报告读起来
  像「内容重复了一遍」。真实现象（2026-10-17 10:42 那份报告）：「过程」最后一条是
  「…下面逐条列出建议的改动」，紧接着就是下一节的 `## 一、必须修改的…`，
  报告里那个标题看起来出现了两次，其实是同一条过程记录的尾巴。

  现在压平空白（`\s+` → 一个空格）后再按 120 字截断。**`模型的收尾说明` 里仍是模型原文，
  一个字不动** —— 那是它自己写的东西，不该为了排版去改它。

### 不变

- 报告与声明的字段、文件名、审计、归档，以及 1.0.1 的续写与残篇标注，全部未动。

### 新增测试

- `test/autodream-continuation-test.mjs` 第 5 组（**+4 条**，38 → 42）：模型文字里带
  `## 一、…` 时，「过程」里除标题外必须全是 `- 第 N 轮` 行；`## 标题` 不许漏成报告的真标题；
  但它在「模型的收尾说明」里必须原样保留。

### 文档

- **默认 README 换成中文**（`README.md`），英文版搬到 `README.en.md` —— npm 页面与仓库首屏显示的都是中文那一份；两份顶部互相绝对链接（npm 页面上点得动）。
- **界面预览加两张图**：编辑抽屉、危险动作模态 —— 这两个界面此前在 README 里完全没有截图。现在 13 张展示图全部由真浏览器从仓库代码渲染。
- **致谢改成按代码进入仓库的顺序，把三位外部贡献者都写全**：LITMUS（最早的 Web 记忆管理界面）、mjztjzm（面板 i18n）、暮迟（打开记忆文件夹 / 注入短路闸门 / `interpolate: false`）。此前只写了第一位。

### 实测

- `npm test`：**2705 passed, 0 failed**（1.0.1 是 2701，差额正好是新加的 4 条）。

---

## 1.0.1

**主题：报告撞上输出上限时，不再交半篇出去。** 一条行为变更 + 它的断言。

### 行为变更

- **自动做梦的模型输出撞上单次上限（`maxTokens: 4096`）时，会自动接着写，而不是把半篇当成品。**

  真实事故（2026-10-17 凌晨那次手动整理）：报告**断在半个句子里**（`finalText` 8553 字符，比前两次长四成），
  而运行状态报的是「成功」—— 界面上看不出任何异常。对照同目录前两次运行：5532 / 5957 字符，
  都完整收尾，所以这不是「模型话说一半」，是撞墙。根因：每步硬编码 `maxTokens: 4096`，
  而外层循环只检查 `finish.kind === 'error'`，撞上 `max-tokens` 就等于「模型说完了」。

  现在的行为（都是 `lib/autodream/` 里的）：

  1. **续写**：撞上限时把已写内容回灌进历史 + 一句「从中断处继续写，不要重复、不要重新开头」，
     最多 **3 轮**。续写的每一段在报告「过程」里标成 `（截断续写）`，`stepLog` 同步带 `continuation` 标记。
  2. **残篇标注**：续写用尽仍没写完时，报告第一屏（就在 token 数那一行下面）写
     `⚠️ 本次输出被单次长度上限截断…下面「模型的收尾说明」是残篇，后文缺失`；
     整理声明与 `manifest.json` 同步记下 `truncated` / `continuations`。**不再静默。**
     补齐成功时也留一句「输出曾撞上单次上限，已自动续写 N 轮补齐」—— 机制在工作是可见的。
  3. **空回复的截断段不续写**（没有内容可接，续写只会空转），直接记 `truncated`。

  ⚠️ **单次上限 `4096` 故意没改大**：报告长度没有上界，调大只是把墙往后挪一格 —— 那次事故正是
  「报告比前两次长 40%」撞上去的。已知边界：续写 3 轮仍可能不够，那种情况下报告会明说是残篇。

### 不变

- 报告与声明的既有字段、文件名、回滚点、审计、归档策略一律未动。
  `manifest.json` 只**新增**两个字段（`truncated` / `continuations`），`schema` 仍是 1。
- 只出报告 / 直接改写两种模式的差别不变；正常（没截断）路径的调用次数与文本一字不变。

### 新增测试

- `test/autodream-continuation-test.mjs`（**38 条**）：
  ①续写把三段接成一份完整报告（含「回灌了历史」「带着续写指令」「上限没被偷偷改大」）；
  ②续写用尽 → 报告/声明/机读三处都标残篇，且调用次数卡在 1+3；
  ③空段不空转；④回归：没截断时只调一次、工具路径仍通（第二步历史里有 `tool` 消息）。
  已登记进 `test/run.mjs` 的 `SUITES`（`suite-registry-test.mjs` 看着这件事）。
  **变异验证**：把续写关掉（`MAX_CONTINUATIONS = -1`）→ **16 条变红**，恢复即全绿。

### 文档

- **默认 README 换成中文**（`README.md`），英文版搬到 `README.en.md` —— npm 页面与仓库首屏显示的都是中文那一份；两份顶部互相绝对链接（npm 页面上点得动）。
- **界面预览加两张图**：编辑抽屉、危险动作模态 —— 这两个界面此前在 README 里完全没有截图。现在 13 张展示图全部由真浏览器从仓库代码渲染。
- **致谢改成按代码进入仓库的顺序，把三位外部贡献者都写全**：LITMUS（最早的 Web 记忆管理界面）、mjztjzm（面板 i18n）、暮迟（打开记忆文件夹 / 注入短路闸门 / `interpolate: false`）。此前只写了第一位。

### 实测

- `npm test`：**2701 passed, 0 failed**（1.0.0 是 2663，差额正好是新套件的 38 条）。
- 真机观察点：下次手动整理后看 `manifest.json` 的 `truncated` / `continuations`，
  以及报告第一屏有没有那行提示。

---

## 1.0.0

**主题：把已有能力钉死。1.0.0 不加功能。**

它的定义来自 2026-10-15 那次外部复审的结论：原计划（契约冻结 + 边界表 + 评测报告 + 逐条复核）
的前提被推翻了 —— 报告列的 9 条问题里至少 5 条是**「承诺与事实对不上」**：代码在那些点上
压根没被断言碰过，而契约、README、CHANGELOG 三处都写着承诺，当时 `npm test` 2508 条全绿。
所以这一版的核心是一句话：**每条「保证」都咬在一条会因它破损而变红的断言上。**

### 行为变更

只有一条，很小，但是真的：

- **`SAGE_MEM_*` 整数环境变量：纯空格现在回落默认值，不再被静默夹到下限。**
  根因是 `Number('   ')` 等于 **0** 而不是 `NaN`，于是 `SAGE_MEM_MAX_RESULTS="   "` 被当成
  「用户填了 0」→ 低于下限 → 夹成 **1**（注入名额从 10 掉到 1，而且悄无声息）。
  现在取值前先 `trim()`，与 `envInt()` 自己那句「取不到或非法就用默认值」一致。
  由 `test/env-contract-test.mjs` 钉住。

### 新增（机制，不是功能）

- **`test/contract-binding-test.mjs`（60 条）—— 「保证 ↔ 断言」的机器核对。**
  契约里每条标「保证」的行都带一个断言标识（`套件::断言名子串`）。守卫检查：
  ①每条保证都有标识 ②标识格式合法 ③套件已登记 ④**标识指向的断言在本次 `npm test` 里
  真的打出过 PASS**（判据是本次运行的实况台账，不是去源码 grep 一个字符串 —— 那个字符串
  可能落在注释里、或在一条永远不走的 `if` 分支里）⑤「明确做不到」不许挂标识。
  另带两条反向对照（抹掉一条绑定、造一个不存在的断言，判据必须报出来）。
  它是 `suite-registry-test.mjs`（盯「有没有写了不跑的套件」）的**对偶面**。
- **`test/doc-consistency-test.mjs`（32 条）—— 两份文档的定性逐行一致。**
  边界表新增 `契约` 对照列（指向契约行号，没有就写 `—`），守卫核对「引用的契约行存在」
  且「两边定性相同」；另外核对边界表自报的定性统计与逐行实际一致，
  以及外部发现永久账里「没绑断言的行必须写明谁看着」。
- **同一条守卫新增第 5 组：README 的双语一致性 + 「手写徽章」↔ `package.json` 的 `engines`。**
  静态徽章（`DSH ≥ x` / `node ≥ y`）是**手打的字符串**——改 `engines` 而忘了改徽章，
  图会静静地继续撒谎，没有任何东西会红。现在两处不一致就报红并打印两边的值。
  另核对三条**动态**徽章（版本 / 测试 / 许可证）没被删掉。
  双语那半则盯「这一版只改了英文」：两份 README 的章节数、表格行数、图片地址列表必须逐条一致，
  且两边顶部都要有语言切换（用绝对地址 —— 相对链接在 npm 的包页面上点不动）。
- **`test/env-contract-test.mjs`（40 条）—— 契约 §5 环境变量的默认值与越界夹取。**
  以前这半边**一条断言都没有**：默认值只有零星几条，而「夹在 lo–hi」全无人看着
  （面板上那两条「范围是 1–30 / 0–365」测的是**控件属性**，不是 host 侧的收敛）。
  所有取值都在**清空 `SAGE_MEM_*` 的子进程**里读 —— 否则会把「沙箱值」测成「默认值」。
- **`test/run.mjs` 落「断言台账」**（读侧在 `test/_passlog.mjs`）：每个套件跑完把它**实际打出**
  的 PASS 名追加一行 JSON，两条文档守卫直接读，不必把 `npm test` 跑两遍。
- `scripts/host-facts-probe.mjs` 新增 `SAGE_MEM_PROBE_AFTER_MS`（默认 20000）：
  长驻 profile（web / desktop）里插件**先于回合**挂载，20 秒常常在真实工具调用**之前**就拍完，
  读起来像「事件没到达」。

### 更正（说法，不是行为）

按「指不出断言就降级」这条规矩，契约里这些行改了定性。**行为一个都没动：**

| 行 | 原来 | 现在 | 为什么 |
|---|---|---|---|
| 1.4 未知 frontmatter 字段被忽略 | 保证 | **尽力** | 39 个套件的夹具里**没有塞过任何真正的未知顶层键**（只有插件认识的 `metadata:` 与归档留痕） |
| 2.6 上限是软的（109.6%） | 保证 | 保证（改写） | 能保证的是**机制**；**109.6% 是测量不是承诺** → 挪进 §7 |
| 2.7 状态卡池是硬上限（99.7%） | 保证 | 保证（改写） | 同上。现在只承诺拆分公式与两个方向的夹逼 |
| 2.11 baseline 第一步 + 不吃段落替换 | 保证 | 保证 **+ 拆出 2.12** | 「同样受 1500 字符截断」那半（正是 R07 抓的点）**没有断言** → 2.12 = 尽力 |
| 3.9 返回条数的排序细节 | 尽力 | **3.9 四条不变量（保证）+ 3.10 排序细节（尽力）** | 边界表 B1 说的「排序」是那四条不变量（有断言），不是分数。原先两份文档一处保证一处尽力 |
| 6.1 无 `tools` 服务 | 保证 | 保证 **+ 拆出 6.2 降级文案** | 文案那半在台账里搜不到任何断言；一行里两种证据强度会让人把文案也读成保证 |
| 6.4 无 `tools/result` 事件 | 保证 | **尽力** | 台账里只有**探针检查器**对合成观测的判定，没有「读事件缺失时 `read` / `use` 保持 0」的断言 |
| 6.5 写门只对工具写入生效 | 保证 | 重分类成 **6.6 判定语义（保证）/ 6.7 真实宿主到达性（尽力）/ 6.8 覆盖不到插件写入（明确做不到）** | 一行里塞了三件证据强度完全不同的事，也是两份文档互相矛盾的根源 |
| 6.9 web / desktop profile | 未验证 | **6.9 web（尽力，已实测）+ 6.10 desktop（未验证）** | 网页版探针跑通了（见下） |

### 公开文档：README 按 1.0.0 重写（并修正 **11 处说错的话**）

大版本配得上一次正式重写。参考 [standard-readme 规范](https://github.com/RichardLitt/standard-readme)
与 [awesome-readme](https://github.com/matiassingers/awesome-readme) 的通行做法重排结构：
**加目录**（规范：超过 100 行必须有）、**全部改绝对链接**（相对链接在 npm 的包页面上 404，
而 `docs/` 不在 npm 包里）、补上规范要求的**参与开发**与**维护者 / 致谢**，并新增
**配置参考**（9 个环境变量 + 设置页可改项 + 状态目录文件一览）、**稳定性与版本策略**
（四档定性、SemVer 表、0.9.x→1.0.0 无破坏性变更）、**常见问题**、**权限与隐私**改成逐条列出
两处出网 / 越界读。**英文版成为 `README.md`，中文版移到 `README.zh.md`**（规范：多语言时
`README.md` 归英文），两版结构逐节对齐（24 节 ↔ 24 节、92 行表格 ↔ 92 行）。
徽章从 4 条扩到 7 条，其中两条静态徽章由上面那条新守卫看着。

**顺手查出并修掉 11 处「文档承诺与代码不符」** —— 一条都不是猜的，全部去代码里找了落点：

| # | 原文说的是 | 代码实际是 | 处置 |
|---|---|---|---|
| 1 | 隐私总述「**它不做什么**：**不联网**」 | `lib/update.js` 会请求 `api.github.com/.../releases/latest`（打开记忆管理页时静默跑一次） | 改为逐条列清：唯一的出网请求是什么、发什么、**不含**记忆内容 / 路径 / 统计；环境里有 `GITHUB_TOKEN` 时会带上 |
| 2 | 评测数字「Recall@5 84%→87%、误注入 14%→5.6%」 | **数字本身没错**（`decisions.md:449,451`；按 1.0.0 工作树实跑复核：87.0% / 5.6% / 判定无退化）。错的是原文没有限定，读者会当成承诺 | 保留数字 + 补「**是测量不是承诺**：相对改进可信，绝对值不可外推」 |
| 3 | 「从 Claude Code **无损迁移** / **拷进去即可**」 | 全仓找不到「CC 记忆格式 ↔ 四类 frontmatter」的映射、转换或测试。它对我们成立，是因为**我们的记忆本来就是「一条一个 Markdown + frontmatter」** | 改成如实陈述：人格照搬；记忆**前提是形状对得上**，不是的话需要整理一遍 |
| 4 | 意图识别「绝不在**四类**显式请求上抑制重复」 | `intent.js:28` 是**三类**（`continue` 只算「历史依赖」） | 改为三类 |
| 5 | 「被拒的那次会落成 `conflicts/<id>.json`」（紧跟在内置 `write` / `edit` 之后） | **两条路混成了一条**：内置工具那条路只**提供版本守卫**、由宿主拒绝（`index.js:338`：这个事件**没有拒绝动作**），**不留冲突记录**；冲突记录只由**插件自己**的写入路径产生 | 拆成一张两行表：谁写、怎么保护、被拒时留什么 |
| 6 | 单场会话累计「**上限** 60 KB」 | 自家评测报告点了名：「『60 KB 到顶就不再注入』这句话对 baseline 不成立，**1.0.0 的文档该说清**」（实测超支 9.6%） | 补上「这个上限是**软的**」以及原因 |
| 7 | 「frontmatter 格式坏 → 降级为不注入并写日志」 | 没有这个分支：`frontmatter.js:39` 是**宽容解析**，字段缺失回落默认、文件照样注入（契约里那条本就标「尽力」） | 改为「目录 / 权限错才降级；坏 frontmatter 宽容处理」 |
| 8 | 状态卡「一条都没命中时**只在你问历史时**才说」 | `index.js:672` 还有第三种触发：**这条任务有检查点**时也发 | 补上第三种 |
| 9 | 自动审计列了 7 查 + 「读不动」 | 漏第 9 类：**归档中途残留的临时文件**，且它计入 `problems` | 补上 |
| 10 | 「同一条冲突重复上报时 id 相同」（所以队列不长重复项） | id 是**秒级**时间戳 + 内容指纹，跨秒重复上报会各写一份 | 删掉这条 |
| 11 | 「**没有**接进设置页那个『自动化任务』面板」 | 全仓搜「自动化」零命中 —— 对宿主的**否定式声明**，仓库内无法核实 | 去掉否定句，只留可证的部分（走自己的定时器、刻意不走会话） |

其余动作：功能表里的 `（v0.4）`/`（v0.6）` 版本戳、「到 0.9.17 为止…」、内部测量数字
（「七分之一」之外的绝对条数、「上千 token」、「CC A/B 0/3 vs 3/3」）一并清掉 —— 那些属于
CHANGELOG 与内部测量，不是用户需要读的。**10 张发布图重渲染后逐张比对**：8 张与提交版
**逐字节相同**（说明仍然对得上当前界面），2 张星图有变化，采用新渲染版。
`package.json` 的 `description` 从 570 字符压到 90 字符（规范要求 <120，且 npm 搜索结果里
显示的就是它）。`test/eval/README.md` 的参考结果表补上「**只能当历史对照，不能当当前读数引用**」
并指向 1.0.0 评测报告（那张表原先只指向 CHANGELOG，而 1.0.0 的当前值以评测报告为准）。

### 文档

- **默认 README 换成中文**（`README.md`），英文版搬到 `README.en.md` —— npm 页面与仓库首屏显示的都是中文那一份；两份顶部互相绝对链接（npm 页面上点得动）。
- **界面预览加两张图**：编辑抽屉、危险动作模态 —— 这两个界面此前在 README 里完全没有截图。现在 13 张展示图全部由真浏览器从仓库代码渲染。
- **致谢改成按代码进入仓库的顺序，把三位外部贡献者都写全**：LITMUS（最早的 Web 记忆管理界面）、mjztjzm（面板 i18n）、暮迟（打开记忆文件夹 / 注入短路闸门 / `interpolate: false`）。此前只写了第一位。

### 实测

- `npm test` **2663 条**全绿（0.9.21 时 2508；新增 `env-contract-test` 40 条 + 两条文档守卫 115 条）。
  ⚠️ 顺带更正：0.9.21 的 CHANGELOG 写「2505 条」，与实跑不符（当时是 2508）。
- **网页版 profile 第一次真跑探针**（`dsh --profile web --patch $yml --port 0 --no-open`
  ＋浏览器真发起一轮对话）：不声明 `inject` 的早注册监听器**收得到 `fs/write-intent`（2 次）**；
  `system-prompt/assemble` observed 6、`tools/*` 链 observed 5（`toolNames = pwsh, write, read`）；
  `checksSummary` **pass 7 · fail 0 · inconclusive 1**。这是写门依赖的那条事实在**第二个 profile**
  上的复现。详见 `docs/host-facts.md` 3.5。
- **桌面版确认进不去，而且比原先记的更彻底**：`dsh --profile desktop --dump-config` 与
  `--dump-default-profile` **都被拒绝** —— `error: profile "desktop" is managed exclusively
  by the Electron application`。连只读的配置合成都做不到，不只是「加不了 `--patch`」。
  契约 6.10 因此保持**未验证**。

### 新增文档

- **`docs/review-findings.md`** —— 外部复审发现的**永久账**：每条发现、处置、**由哪条断言看着**。
  下一轮复审从这张表开始抽验：挑三条绑了断言的，把断言改坏，看 `npm test` 是否变红。
- **`docs/release-checklist.md`** —— 发版纪律（脱敏四查 / 评测退出码 / 探针 / 四锚点 / 推送顺序）。
  边界表 §三 原先点名的「发布清单」以前**全仓库不存在**，现在有了。
- `docs/1.0.0-boundaries.md` 刷新到 1.0.0 口径：新增 `契约` 对照列；**D2 从「尽力」改回「保证」**
  （套件登记守卫在 0.9.20 就落地了 —— 旧文那句「没有任何自动化守卫」从写下那一刻起就是错的）；
  A7 那句「没有 CI 断言…不会有任何测试变红」更正为「CI 有 7 条源码级断言钉住注册**写法**，
  **真实宿主到达性**仍无断言」；B3 重立基线「一次」→「两次」（D12 + D19）；B4 行号 191–195 → 233–236；
  B6 措辞更正（模块**已接**，未启用的是抑制）；C2 接线断言 18 → **25** 条；C6 stale-conflict 20 → **32** 条；
  **新增 C10**（目录监视失效与洪流哨兵，含已用断言显式记录的残余风险）；
  另更正 `host-facts.md` 里「sage-mem 没有任何 `inject` 声明」那句与代码矛盾的话。

### 不变

- 公开 API：工具名、参数 schema、`sage-mem:recall` 段名、环境变量名与默认值、`access.json` v2 格式 —— 一个都没改。
- 「明确做不到」那 9 条一条没变。

---

## 0.9.21

**主题：按外部复审报告逐条修复。** 1.0.0 材料交给外部复审后，报告列出 **9 条问题（3 条 P1）**，
并附了最小反例脚本。**六条反例在本机全部复现** —— 报告没有一条是猜的。这一版按它建议的顺序修完 8 条
（R05 已在 0.9.20 之后本地实现，见下）。

### Fixed（行为）

**R01 · 版本守卫取样过晚 → 人工内容被静默覆盖（P1，数据丢失）**
危险窗口是 **`读 → 生成 → 写`** 整个周期，而原来的守卫只保护 `stat → writeText` 这一小段。
反例：读 A → 人工改成 B → 基于 A 生成 C → 写时 `stat` 拿到 B 的版本 → 守卫通过 → **B 没了**。
单进程顺序交错就能发生，不需要多进程竞争。
现在：runner 按规范化路径记住「这份内容**读到时**是哪个版本」（`stat → 读 → stat`，两次版本相同
才算可信快照），写入时用**那个**版本当守卫。文件不存在 → `createIfAbsent`；记过版本 →
`replaceIfVersion(读时版本)`；**没读过 / 版本取不到 / `stat` 抛错 → 拒绝并落一条 `external_change` 冲突**，
不再退化成「拿当前版本当守卫」（那等于替调用方担保一份它没读过的内容）。截断的读也会标出来。

**R02 · 零候选提前返回 → 检查点与未命中提示不可达（P1）**
活动目录为空但存在有效检查点、或目录非空但检索零命中且用户在问历史时，注入文本**整个不产生**。
现在：正文与控制提示**独立计算**，只有「正文为空**且**控制提示为空」才返回。没有为了绕过返回而制造伪候选。

**R03 · 压缩重置晚于去重 → 同题在压缩后仍被挡住（P1）**
消息条数下降时，`baseline` 标记、检索签名、卡签名与两本账**没有**一起重置，而重置代码本身
还被 R02 的提前返回挡在后面。现在：**处理上下文代次变化 → 再算正文与控制提示 → 最后提交状态**。
⚠️ 诚实边界：条数启发式**覆盖不了「条数不降的压缩」**，这一点写在注释里，不假装它是完整的压缩信号。

**R04 · 评测门禁不可比时放行（P2）**
显式传了 `--baseline` 但比较没完成时，脚本**退出 0** —— CI 会把「未比较」当成「比较通过」。
现在：不可比 → 退出 1；确需探索模式要显式加 `--allow-baseline-skip`（它**只放行「没比成」，不豁免真退化**）。
另补基线 schema 校验，去掉了所有 `?? 0` 兜底（缺指标曾被默认填 0，制造出假的「改善」）。

### 更正（说法，不是行为）

三处**过度承诺**，由复审报告指出。**行为没改，改的是说法** —— 但说法错了同样是缺陷：

- **R06**：契约写「同一场会话里同一个问题不重复注入」，实际是**相邻相同才不重复**
  （按会话只留一个签名）。问 A → 问 B → 再问 A，第三次会重新注入。
  永久去重被明确列为**做不到（有意）**：仅按问题字符串永久去重会隐藏新内容。
- **R07**：契约写 `baseline`「整份注入 / 完整在场」，实际它**同样受单文件长度上限截断**
  （默认 1500 字符），关键内容落在尾部会看不到。截断处会标 `…（截断）`，但那不是「完整在场」。
- **R08**：误注入的「安全子集 0/68」被当成有利读数 —— 那是**先把证据扔掉**：该切片排除了 49 项，
  而**4 次真实命中全部落在这 49 项里**。现在主指标是「全部检查项 4/71」，切片改名为
  「无共享词元子集」并标注「只是诊断，不能由它推出真实误注入为零」。

### 新增测试

- `test/stale-conflict-test.mjs` 增到 **32 条**：R01 的四种情形（读过被改 → 拒绝且人工内容保住 /
  没读过 → 不许覆盖 / 读过没改 → 正常更新 / 新建 → 不受影响）转成永久断言。
- `test/inject-test.mjs` 增补 R02/R03 的场景断言。
- **替换**掉三条**编码了旧缺陷**的断言（它们断言的是「文件存在 → 传当前版本」，正是 R01 指出的行为）
  —— 这是纠正，不是放宽。
- **R05**（复审者没看到的那条）：`test/suite-registry-test.mjs` 守卫「`npm test` 全绿」这句话本身 ——
  0.9.17/0.9.18 曾有 126 条断言从没被运行过。它已在 0.9.20 之后的本地提交里实现。

### 性能：scan 不再每步重开整个记忆库

复审报告要求「先测热点再选方案」。实测把热点定到了一步上：

| 阶段（1000 份，平均每份 680 字节） | 耗时 |
|---|---|
| `readdir` 列目录 | 1.2 ms |
| `lstat` 每份（**不开文件**） | 83 ms |
| **`open` + `close` 每份（只开不读）** | **614 ms** |
| `readFile` 全文每份 | 719 ms |
| `parseFrontmatter` 每份 | 4 ms |

**成本是 `open` 这个系统调用，不是字节数。** 所以「只读文件头」只省 6%（实测过，被否掉）；
要真省只能**不去打开没变过的文件**。

现在：进程内按目录缓存扫描结果，主判据是**目录监视**（`fs.watch`，去抖），
兜底判据是每次仍做一次 `readdir`（0.7 ms）比对文件名集合。
**watcher 不可用 / 报错 → 一律退回全扫**，行为与改动前逐字一致。

| 规模 | 全链 p50（前 → 后） | 全链 p95（前 → 后） |
|---|---|---|
| 30 | 12.28 → **1.09 ms** | 15.89 → **4.38 ms** |
| 100 | 42.37 → **1.77 ms** | 50.60 → **5.66 ms** |
| 300 | 105.14 → **4.15 ms** | 127.42 → **14.45 ms** |
| 1000 | 361.25 → **12.16 ms** | 415.41 → **18.49 ms** |

**残余风险（有意取舍，写在代码注释里）**：watcher 若漏掉「只改内容、不改文件名」的事件，
本进程会继续供旧内容，直到下一次任何失效。所以这不是「绝对不旧」，是「几乎不会旧」。
新增 `test/watch-test.mjs`（48 条）钉住：**缓存命中时打开文件的次数必须为 0**
（把读函数包一层计数来证，不是靠「看起来快了」）、改内容/加文件/删文件三个方向都要失效、
watcher 报错时退回全扫且不抛。

### 文档

- **默认 README 换成中文**（`README.md`），英文版搬到 `README.en.md` —— npm 页面与仓库首屏显示的都是中文那一份；两份顶部互相绝对链接（npm 页面上点得动）。
- **界面预览加两张图**：编辑抽屉、危险动作模态 —— 这两个界面此前在 README 里完全没有截图。现在 13 张展示图全部由真浏览器从仓库代码渲染。
- **致谢改成按代码进入仓库的顺序，把三位外部贡献者都写全**：LITMUS（最早的 Web 记忆管理界面）、mjztjzm（面板 i18n）、暮迟（打开记忆文件夹 / 注入短路闸门 / `interpolate: false`）。此前只写了第一位。

### 实测

- `npm test` **2505 条**全绿（本版起始 2427）
- 复审者的 `repro.mjs`：**F01 / F02 / F03 / F04 四条从复现转为通过**（三条 P1 全清）
- F05 / F06 两条**按上面的更正处理**：它们是契约问题，复审报告本身也建议「优先修订契约」

### 已知仍未做

- **R09**：材料与候选版本没绑定同一 SHA。本版发布后会重出一份**绑定单一提交**的材料，
  并附构建产物哈希、语料与问题集哈希、执行环境。
- 目标机全链性能测量（`scan → rank → render → append`）尚未在声明支持的宿主上做。
- 难负例四类（同名不同项目 / 相同实体不同时间 / 已失效内容）需要**语料扩容**，不是调参能解决的。

---

## 0.9.20

**补丁版：修掉 0.9.19 里一句不成立的声明。**

0.9.19 的发布说明写着「autodream 的写入改走宿主，于是它**同时吃到写入门**」。
写入确实改走了宿主，但**没有带版本守卫** —— 实现里调的是 `writeText(target, content)`，
`expected` 是空的。而 `fs/write-intent` 只为「工具发起」的写入派发（插件自己写时一次都不发），
于是 autodream 那条路**完全不设防**，冲突记录在生产里根本不可达。

### Fixed

- **autodream 的写入现在自己带上版本守卫**：写前 `stat` 出当前版本，用与写门**同一张判定表**
  （`write-gate.js`）算出意图（存在 → `replaceIfVersion`、不存在 → `createIfAbsent`），
  作为 `expected` 传下去。两条路的语义因此不会漂。
- **探不到版本时不猜**：`stat` 失败就不传守卫（宿主按默认语义走），
  **绝不**退化成 `createIfAbsent` —— 那对**其实存在**的文件是一次误拦。

### 为什么套件没抓到（这段比修复本身更该记）

当时的假 `writeText` **无条件抛错**，**从不检查 `expected` 传没传** —— 于是套件全绿，
缺陷安安静静地待在一个「绿」里。这与 0.9.17 / 0.9.18 漏登记两个套件是同一类病：
**「测试通过」被当成了「功能成立」**。

补法与 0.9.19 里那次一致：让假 fs **记录**它收到的 `expected`，然后断言它必须是什么。
新增三条：

| 情形 | 断言 |
|---|---|
| 文件存在 | 传 `{kind:'replaceIfVersion', version: <当前版本>}` |
| 文件不存在 | 传 `{kind:'createIfAbsent'}` |
| `stat` 抛错 | **不传**（`undefined`），不许退化 |

**变异验证**：把守卫从实现里去掉 → **2 条断言变红**（18 passed, 2 failed）；
还原后文件哈希与变异前**逐字节一致**，复跑 20/0。

### 文档

- **默认 README 换成中文**（`README.md`），英文版搬到 `README.en.md` —— npm 页面与仓库首屏显示的都是中文那一份；两份顶部互相绝对链接（npm 页面上点得动）。
- **界面预览加两张图**：编辑抽屉、危险动作模态 —— 这两个界面此前在 README 里完全没有截图。现在 13 张展示图全部由真浏览器从仓库代码渲染。
- **致谢改成按代码进入仓库的顺序，把三位外部贡献者都写全**：LITMUS（最早的 Web 记忆管理界面）、mjztjzm（面板 i18n）、暮迟（打开记忆文件夹 / 注入短路闸门 / `interpolate: false`）。此前只写了第一位。

### 实测

- `npm test` **2408 条**全绿（`test/stale-conflict-test.mjs` 从 16 条增到 20 条）

---

## 0.9.19

**主题：写入这一侧也守起来了。** 前几版管的是「读」（检索、注入、观测），这一版管「写」：
**让并发覆盖变成显式失败**，并把那次失败落成一条待人工判定的记录。

### 行为变更

1. **写入门：给记忆目录的写入补上版本守卫。**
   模型用内置 `write` / `edit` 改一份记忆时，我们会先取到它的当前版本，把这次写入变成
   「版本没变才写」。**两份写入者撞车时不再静默互踩** —— 后写的那次会被宿主的版本守卫明确拒绝
   （`FS_STALE_VERSION`），而不是把先写的内容悄悄盖掉。

   ⚠️ **这件事的边界是实测出来的，不是推的**：`fs/write-intent` 只为**工具发起**的写入派发；
   插件**自己**调 `ctx.fs.writeText` 时一次都不发（实测 0 次）。所以这条门守的是
   **模型的 `write` / `edit`**；autodream 那条路由它自己传 `expected`（见下）。

   两个纪律值得单说，它们都是踩出来的：
   - **目录外连 `next()` 都不调**：宿主对**任何**工具写入都派发这个事件。
     不早退，等于给整个系统的每次写文件都加一次 `stat`。
   - **调了 `next()` 就必须把它给的东西交回去**：`next()` 返回的是下游（或调用方自己）已经做出的
     决定，此时再 `return undefined` 会把这个决定**丢掉** —— 本想「不干涉」，实际比干涉还糟。
   - **探不到版本就不碰**：把「拿不到 fs 服务」当成「文件不存在」，会给已存在的文件一个
     `createIfAbsent` —— 那是一次**误拦**（写入必然失败，模型拿到一个它无从理解的错误）。
     记忆系统里最贵的失败不是「这次没写成」，是**让模型被一个假事实带着走**。

2. **冲突队列：`state/conflicts/<id>.json`。**
   一次「版本过期」不再只是一个报错，而是**一条可查询、待人工判定的记录** ——
   盘上那一版、我们想写的那一版、谁在写，都留下来。
   **不做自动裁决**：保留哪边由人决定，插件不猜（静默重试与静默放弃都是在替用户做决定）。
   记录 id 用**内容指纹**而不是随机数：同一条冲突重复上报时 id 相同，队列里不会长重复项。
   非 `.json` 文件与坏文件分开报告（前者是编辑器临时文件，不是坏冲突）。

3. **autodream 的写入改走宿主**，于是它**同时吃到写入门**；收据改用宿主返回的
   `FsWriteOutcome`（`operation` / `version` / `before` / `after`），声明里因此能写出
   「这一笔是新建还是更新、产生了哪个版本」，而不是靠我们自己写前写后各 stat 一次去推。
   ⚠️ **宿主写入失败时绝不回落到本地原子写** —— 那等于「守卫拒绝之后我们照样写进去」，
   把整个守卫作废，还更糟：它会让失败看起来像成功。回落**只**发生在宿主没有 `fs` 服务时。

### 更正

- **0.9.19 发布时声称「autodream 的写入改走宿主，于是它同时吃到写入门」—— 这句话在该版本里不成立。**
  详见 **0.9.20**（补丁版）的修正说明。
- **0.9.17 与 0.9.18 的测试总数少算了 126 条。** `deliver-test.mjs`（75）与
  `status-card-test.mjs`（51）当时**没有登记进 `test/run.mjs`** —— 两个 CHANGELOG 的表格里列了它们，
  但 `npm test` 从来没跑过。已登记，总数由此校正。发布过的版本不去改历史数字，记在这里。

### 新增测试

`npm test` 从 **2400 条**（校正后）全绿；本次新增 8 个套件中的 4 个：

| 套件 | 断言数 | 内容 |
|---|---|---|
| `test/write-gate-test.mjs` | 64 | 判定表：目录外一律不管（七种目录外形状）、尊重调用方、版本原样透传、拿不准不退化 |
| `test/write-gate-wiring-test.mjs` | 18 | **接线**：目录外不 stat / 不吞 `next()`、探不到就不碰、异常一律退化成不管 |
| `test/conflicts-test.mjs` | 158 | id 防穿越（含 Windows 保留设备名）、状态机 3×3、按字节+码点截断、坏文件不拖垮列表、**正文零日志** |
| `test/stale-conflict-test.mjs` | 16 | **那一跳**：版本过期落成 open 记录且不谎报成功；磁盘满不算冲突；成功路径无副作用；无 fs 时回落 |

### 文档

- **默认 README 换成中文**（`README.md`），英文版搬到 `README.en.md` —— npm 页面与仓库首屏显示的都是中文那一份；两份顶部互相绝对链接（npm 页面上点得动）。
- **界面预览加两张图**：编辑抽屉、危险动作模态 —— 这两个界面此前在 README 里完全没有截图。现在 13 张展示图全部由真浏览器从仓库代码渲染。
- **致谢改成按代码进入仓库的顺序，把三位外部贡献者都写全**：LITMUS（最早的 Web 记忆管理界面）、mjztjzm（面板 i18n）、暮迟（打开记忆文件夹 / 注入短路闸门 / `interpolate: false`）。此前只写了第一位。

### 实测（真实宿主，不是 mock）

新增两个探针，把「签名」与「到达性」分开验：

| 事实 | 值 |
|---|---|
| `tools/result` 到达（write + read） | 2 次 ✅ —— **0.9.18 的观测功能在生产里是真的** |
| `fs/write-intent`（工具写入） | 1 次 ✅ |
| `fs/write-intent`（插件自己 `writeText`） | **0 次** —— 门守不住插件自己的写入 |
| 不声明 `inject` 时，处理器里 `ctx.get('fs')` | `{hasFs: true, hasStat: true}` ✅ |
| 过期版本守卫 | 真的被拒：`FS_STALE_VERSION` ✅ |
| `FsWriteOutcome` 形状 | `{operation, version, before, after}` ✅ |

还有一条**最要紧的**：`fs/write-intent` 有**注册窗口** —— 窗口在 fs 服务就绪**之前**就关了。

| 挂法 | 收到次数 |
|---|---|
| 不声明 inject、`apply()` 里直接挂 | **1** ✅ |
| 顶层 `inject:['fs']` | **0** |
| 顶层 `inject:['tokenMeter']` | **0**（与 fs 无关，是时机） |
| `ctx.inject(['fs'], sub)` 子 fiber | **0** |
| 不 inject、但 apply 之后 2.5 秒再挂 | **0** |

⚠️ **这条特别值得记**：按 D5 的规范直觉（「可选服务用 `ctx.inject` 挂子 fiber，别加硬依赖」）去
**顺手规范一下**写门门的注册，会让它**静默失效** —— 编译得过、测试可能也过，只是永远不触发。
所以代码里那段注册被特别标注了，并指明「我们**不需要** inject：处理器内部 `ctx.get('fs')`
照样拿得到服务」。七组对照见 `scripts/host-facts-probe.mjs` 与 `docs/host-facts.md` 3.3 节。

探针本身踩到的两个坑也记进了 `docs/host-facts.md`：**`apply` 不许 `return` 函数**、
**只为计数而监听 waterfall 事件会掐断事件链**（宿主拿到 `undefined` 后读它的 `.contexts`，整轮崩）。

---

## 0.9.18

**主题：台账升级 + 观测补全 + 任务接力。** 0.9.17 让模型能自己翻记忆了，但**翻过什么没人记**；
长任务压缩之后也没有接力棒。这一版补这两件事，并修掉一个会误写真实台账的缺陷。

### 行为变更

1. **访问台账升级到 v2**（`state/access.json`）：`{"文件.md": 时间戳}` → `{"v":2,"files":{"文件.md":{injected,read,use,readRev}}}`。
   - **老格式照样能读**（v1 的裸数字升格成 v2 条目），写端一律写 v2 —— 升级不会丢掉既有台账。
   - 三个新字段各有各的合并语义，都不是随便写的：`injected`/`read` 取**较晚**的、
     `use` **累加**（它是次数不是时间戳）、`readRev` 跟着 `read` 走。
   - **`read` 与 `injected` 分开记是有意的**：主动读取只说明模型**选了**它，
     不等于内容有用、更不等于内容正确。混成一个「热度」就再也分不开了。
   - ⚠️ **排序仍然不用它**（决定 D3）：这一版只记台账与诊断。

2. **补上「模型自己翻了什么」：监听宿主的 `tools/result`。**
   模型用内置 `read` / `grep` / `glob` 读记忆目录时会记进台账的 `read` 字段。
   三条纪律：只记**能可靠判定**的（`pwsh` 里 `cat 某记忆` 认不出，一律不认 —— 那是**已知观测盲区**，
   不许把「看不到」说成「没读」）；按 `session × 文件` 去重（翻页不刷计数）；失败静默。

3. **任务检查点：压缩后的恢复入口。**
   如果存在 `state/tasks/<任务 id>/WORKING.md`，注入文本末尾会给一条短句柄
   （说清任务、revision、去哪读）。**不承诺「压缩前保存」**—— 宿主什么时候压缩控制不了；
   保证的是「存在就给入口」，而压缩后账本归零会连卡的去重一起清掉，句柄因此重新出现。
   任务 id 取 `SAGE_MEM_TASK_ID`，否则用 session id；**绝不用查询文本自定作用域**。

4. **无关问题零误召与「问历史时放宽」不再冲突。**
   0.9.17 为压噪音加了「连续命中 ≥ 2 个词元」的门槛，代价是**整句只对上一个两字专名时被拦下**。
   现在按意图分档：用户**明确在问自己的历史**（上次 / 之前 / 更正 / 问依据）时放宽到 1 个。
   这类问题的代价不对称 —— 少给一条 = 可能答错，多给一条 = 多花一点上下文。

### Fixed

- **`flushAccess(memoryDir)` 不再写错台账**（这个缺陷会误伤真实数据）。
  它原本「按传入的记忆目录回收死键，却把结果写进固定的那份台账」—— 扫描 A 目录、写进 B 台账，
  于是 A 里不存在的名字在 B 台账里全被判成死键删掉。
  修法：台账路径跟着**它所依据的那个记忆目录**走（`ledgerFileFor`），读端与写端对称。
  另外 `test/run.mjs` 现在给**每个**子套件一套沙箱环境 —— 任何套件（含将来新加的）都不可能再碰到
  真实记忆目录与真实状态根。

### 不变

- 记忆文件格式、目录结构、设置页与 remote 接口。
- 60 KB 两本账、单条 1500 字符截断、baseline 每场会话整份注入、同问题签名去重。
- **热度不参与排序**（决定 D3）：`read` / `use` 只记不排。

### 新增测试

`npm test` 从 **1712 条**增至 **1989 条**（全绿）。

| 套件 | 断言数 | 内容 |
|---|---|---|
| `test/checkpoint-test.mjs` | 147 | taskId 防穿越（含跨平台：`\`、尾随点、Windows 保留设备名）、六节缺失检测、**「声称完成但没有证据」被抓出来**、坏文件不抛、字节上限 |
| `test/observe-test.mjs` | 98 | 记忆目录内/外判定、**前缀陷阱**、段边界比较、翻页去重键相同、`pwsh` 走观测盲区、变体验证 |
| `test/access-v2-test.mjs` | 28 | v1→v2 读兼容、写端只写 v2、**字段级合并**（同一批/跨批）、写失败逐字段放回、台账路径与目录配套 |
| `test/inject-test.mjs` | 44（+2） | 增补：历史意图放宽门槛的双面（普通问题仍不误召） |

### 文档

- **默认 README 换成中文**（`README.md`），英文版搬到 `README.en.md` —— npm 页面与仓库首屏显示的都是中文那一份；两份顶部互相绝对链接（npm 页面上点得动）。
- **界面预览加两张图**：编辑抽屉、危险动作模态 —— 这两个界面此前在 README 里完全没有截图。现在 13 张展示图全部由真浏览器从仓库代码渲染。
- **致谢改成按代码进入仓库的顺序，把三位外部贡献者都写全**：LITMUS（最早的 Web 记忆管理界面）、mjztjzm（面板 i18n）、暮迟（打开记忆文件夹 / 注入短路闸门 / `interpolate: false`）。此前只写了第一位。

### 实测

- 真实宿主里 `tools/result` 观测端到端跑通：`read` 字段落进台账，**翻页没重复计**、
  目录外的读没认、`pwsh` 没认。
- 检查点句柄端到端出现：
  `检查点 s-0918-e2e（revision 4）：项目 甲项目，读 tasks/s-0918-e2e/WORKING.md，续做前先读`
- 检索回归门 **无退化**；真实注入链仍是「无关题 0/10 误召、相关题 58/69 = 84.1%」。

---

## 0.9.17

**主题：从「插件猜」到「模型能自己翻」。** 0.9.16 让检索找得到正文，但模型仍然只能等插件端上来。
这一版把**触发权分一半给模型**：给它两个检索工具、给它一句「你漏了什么」的缺口提示，
并把 60 KB 预算拆成两本账，让「到顶之后一个字都不说」这件事不再发生。

### 行为变更

1. **两个新工具：`search_memory` 与 `read_memory`。**
   - `search_memory(query, scope?, limit?, cursor?)`：先比摘要、再按段落查正文，返回候选、
     命中片段、行号与**覆盖情况**（扫了几份、有几段因相关性不够被滤掉、有没有下一页）。
   - `read_memory(name, startLine?, startByte?, maxBytes?, revision?)`：按行分页读正文。
     带上你上次读到的 `revision`，内容被人改过时会告诉你 `revision_changed`，
     **并且不返回内容** —— 否则你会拿着过期行号读错东西。
   - 两者都走**同一条**安全读路径（`safeName` → `shadowsReserved` → `inspectMemoryEntry`），
     没有为工具另开绕过闸门的入口。

2. **工具用 `ctx.inject(['tools'], …)` 挂子 fiber 注册，不是 `static inject`。**
   后者是硬依赖：声明了它的插件在缺 `tools` 服务的宿主上会一直待机，**记忆注入跟着一起消失**。
   拿不到工具服务时，插件照常工作，只是状态卡换一套「直接读记忆目录」的文案。

3. **缺口状态卡替换了原来那行状态文字**（同一位置，不再说两遍）。
   它只在**真有缺口**时说话：
   - 有候选没读、或有候选被预算省略 → 说清范围、条数、最佳线索，以及**一个可做的动作**；
   - 一条都没命中 → **只在你在问自己的历史时**才说（没有历史依赖时插一句「你可能遗漏记忆」
     会让提示被当噪音忽略）。
   - 单张卡上限 512 字节，且按内容签名去重 —— 同一张卡不会每一步都追加一遍。

4. **单会话 60 KB 拆成两本账：正文池 + 状态卡预留（5%，夹在 1–4 KB）。**
   **总上限数字不变**（面板滑杆、既有文档、你对「60 KB」的直觉都不用改）。
   变的是到顶之后的行为：旧行为是「正文装不下就一个字都不注，连为什么都没有」；
   现在是「正文照旧不注，但状态卡发得出来」。
   压缩 / 清空时**两本账与卡的签名一起去重归零** —— 不然恢复入口会在压缩后永久失效。

5. **摘要侧加了相关性门槛。**
   中文里「怎么」「什么」这类词元在大量 `description` 里都有，一句无关的「今天天气怎么样」
   曾靠一个「怎么」命中 14 份记忆、一次注入近 30 KB。门槛按**语料自身的 IDF 尺度**归一
   （绝对阈值在百份量级的语料上等于没有，在小语料上又会把真命中全杀掉）。
   实测：真实目录里无关问题的候选数 **46 → 7**；而离线评测集上不只是没退化、还更好了 ——
   Recall@5 **58/69 → 60/69**、段落严格命中 **29/47 → 30/47**、误注入 **10/71 → 4/71**。
   原因不难懂：被门槛清掉的那些弱摘要候选，原先在**挤占前 5 名的名额**，把更好的正文命中挡在外面。

6. **意图识别：四类显式意图绝不抑制重复正文。**
   「上次决定用 A 对吧」（核实）、「不用 A 了」（更正）、「之前为什么没选 A」（问依据）
   三类必须给原文；判不出来就返回 `none`，不猜。

### Fixed

- **文件名里的反斜杠现在无条件拒绝**（Linux CI 抓出来的跨平台缺陷）。
  `safeName` 原本用 `basename(raw) !== raw` 判「含不含目录成分」，而 `\` 是 Windows 的
  路径分隔符、**在 Linux 上却只是普通字符** —— 于是 `..\a.md` 在 Windows 上被拒、在 Linux 上
  放行。记忆目录是会被同步 / 拷贝 / 备份还原的：**在 Linux 上合法落盘的名字，同步到 Windows
  就是一个目录穿越**。这条与已有的 `:`（NTFS 交替数据流）是同一条理由，现在两者都无条件拒。
  本机是 Windows，所以这条测试一直绿着 —— 它是 Linux CI 存在的全部意义。

### 不变

- 记忆文件格式、目录结构、设置页与 remote 接口。
- 单条正文 1500 字符截断、baseline 每场会话整份注入、同问题签名去重。
- 零新依赖、无常驻服务、无索引文件：段落与词频表只存在内存里。

### 新增测试

`npm test` 从 1389 条增至 **1712 条**（全绿）。

| 套件 | 断言数 | 内容 |
|---|---|---|
| `test/intent-test.mjs` | 141 | 四类意图正例 + 16 条负例 + 优先级冲突 + 退化解自证（恒 none / 恒 correction 等六种分别错 20–31 条） |
| `test/reader-test.mjs` | 128 | 字节不是字符、多行分页、**单行超长用 startByte 分页读完且步数有界**、revision_changed 不带内容、三闸同序 |
| `test/deliver-test.mjs` | 75 | 预算守恒、显式意图不抑制、pointer 不静默丢弃、冲突/失效走 unresolved |
| `test/status-card-test.mjs` | 51 | 无缺口返回空串、512 字节硬上限、每行以句号收尾（不截半句）、工具可用/不可用两条文案 |
| `test/memory-tools-test.mjs` | 49 | 工具定义形状、注册路径、搜索/读取行为、**老宿主与 inject 抛错时注入链不受影响** |
| `test/inject-test.mjs` | 42（+4） | 增补：预算到顶时发状态卡而不是静默、两本账语义 |

### 真实宿主验证（不是 mock）

`scripts/tools-probe.mjs` 在本机 headless profile 里跑通：

```
registerOk: true          registerReturnsDisposer: true
registered:        ["search_memory","read_memory"]
visibleInSchemas:  ["search_memory","read_memory"]      ← 宿主眼里真的有这两个工具
execute: { isError:false, hasValue:true,
           valueKeys:["ok","scope","cursor","coverage","hits","nextCursor"],
           contentBlocks:1 }                            ← 走宿主自己的 dispatch，不是只看 schema
```

**schema 对不代表 dispatch 对** —— 参数 schema 与 `execute` 的期望不一致时只有真调一次才露得出来。

---

## 0.9.16

**主题：正文段落检索。** 从「只比 frontmatter 摘要」扩到「摘要 + 正文段落」，让摘要没写到的正文事实也能被找回来。

背景：摘要是精准的一句话（`description`），它换来的是噪音大幅下降，代价是**正文里的东西天生检索不到**。
这个版本补的就是那个漏，同时**不许**把当初退掉的那个病（长文件靠词数多蒙中）带回来。

### 行为变更

1. **注入的是命中段落，不再是文件开头。**
   旧行为对任何问题都端「文件开头 1500 字符」——等于把「命中在哪」这个信息扔掉了。
   现在先用 `description` + 文件名 + `aliases` 选出候选，再对候选做正文**段落**检索
   （BM25 + 中文双字词元），把最相关的那一段注入。
   注入标记形如：

   ```
   ### project_deploy.md:13-19（保存于 5 天前） · 上线流程与回滚预案
   ```

   行号是 1-based、相对整份文件，agent 据此能直接跳到那几行核对来源。
   段落后面的 `· 描述` 是该记忆的 `description`——段落本身不含 frontmatter，
   补回「这一段是从哪条记忆里切出来的」。

2. **摘要一条都没命中时，改由正文检索兜底。**
   此前这种情况直接等于「没有记忆可用」（只剩 baseline）。

3. **摘要命中与正文命中取并集，不再二选一。**
   摘要（人工写的 `description`）在前，正文独有的按 BM25 + 证据强度排在后，按文件去重。
   中间版本试过「摘要命中就只用摘要、一条都没有才轮到正文」，**被评测数据推翻**：
   摘要只要命中任何一条（哪怕很弱、甚至命中错的文件），正文里那份真正相关的就再没机会 ——
   应注入的文件级召回从 87.0% 掉到 60.9%，而噪音并没有更低。

4. **正文检索带相关性门槛，无关问题不会被强行召回。**
   BM25 对任何问题都能给出非零分（中文语料里「怎么」「什么」这类词元到处都是），
   所以「分数 > 0」不是可用的判据。四条同时满足才算过门槛：

   | 条件 | 默认值 | 治什么 |
   |---|---|---|
   | 权重覆盖率 | ≥ 0.35 | 命中的词元要在「语料里存在过的 query 词元」上占够份额 |
   | 绝对信息量 | ≥ 1.5 | 不能靠一堆到处都有的词把比值堆出来 |
   | 至少一个冷门词元 | `df ≤ 1` **或** `df/N ≤ 0.10` | 命中的不能全是虚词 |
   | 连续命中词元数 | ≥ 2 | 治中文双字词元的**跨词边界假词元** |

   第三条是**析取**的——只用比值会在小语料上把真命中全滤掉（5 份记忆的目录里，
   独一份的词元比值也是 0.2）。第四条治的是「明天会不会下雨」这类：`天会` 来自
   「那一天**会**缩短」的边界巧合，df=1 所以 IDF 最大，单看「有冷门词元命中」它反而最强。

   四个常量都是起始参数，由 `scripts/eval-retrieval.mjs` 的对照结果定稿。
   要放宽用 `rankChunks(..., { minEvidence: { ... } })` 或 `{ minEvidence: false }`，别改常量。

5. **`baseline: true` 的记忆不受上述改动影响。**
   它仍然整份（开头）注入，不被替换成单个段落——「每场会话都该完整在场」是它的语义，
   换成「命中在场」等于偷偷降级。

6. **正文检索只在问题至少 4 个字符时跑。**
   `继续` 这种两个字的问题拿去做正文匹配，命中的全是「继续」这个词本身。

### 不变

- 单会话累计注入上限 **60 KB**、单条 **1500 字符**截断、会话级签名去重、
  baseline 条数与优先级、注入文本开头的引用纪律——全部不变。
- **不引入任何新依赖、常驻服务、索引文件或向量库**：段落与词频表只存在内存里，
  进程退出即消失，记忆目录里不会多出任何派生文件。
- 记忆文件的格式、目录结构、设置页与 remote 接口全部不变。

### 新增模块

| 模块 | 职责 |
|---|---|
| `lib/memory/chunks.js` | Markdown 段落切分：标题路径、起止行号、内容 revision（`sha256:前12位`） |
| `lib/memory/bm25.js` | 中文双字 + 标识符词元化、BM25、证据强度判据 |
| `lib/memory/search.js` | 段落排序、摘要/正文归并、相关性门槛、进程内缓存 |

### 新增测试

`npm test` 从 0.9.14 的 **1046 条**增至 **1389 条**（全绿）。

| 套件 | 断言数 | 内容 |
|---|---|---|
| `test/chunks-test.mjs` | 58 | 行号是 1-based、CRLF≡LF、围栏代码块、短段合并、单行超长、id 唯一 |
| `test/bm25-test.mjs` | 71 | 双字词元化、不跨标点、词频饱和、长度归一、IDF、`evidence`、`maxMatchedRun` |
| `test/search-test.mjs` | 147 | 长文不垄断、摘要漏正文、每文件限量、scope 三态、翻页、缓存、门槛漏网构造 |
| `test/host-facts-test.mjs` | 53 | 可选宿主服务的降级契约（含量具自检与变异验证） |
| `test/inject-test.mjs` | 38（+6） | 增补：命中段落替换文件开头 / baseline 不吃段落替换 |
| `test/eval/` + `scripts/eval-retrieval.mjs` | 79 题 | 离线评测，**独立于 `npm test`**（无「结果：N passed」汇总行，不能登记进 SUITES） |

### 注入体积：改动前后实测（真实记忆目录）

「会不会注太多、挤压上下文」是升级前最该问的问题。实测（10 个问题，旧行为按 `content.slice(0, 1500)` 精确模拟）：

| | 旧行为 | 本版 |
|---|---|---|
| 单条体积 | 前 1500 **字符**（多数文件会被截断） | **命中段落**：中位约 400 B / p90 约 880 B |
| 单步合计（10 题） | 233,698 B | 233,780 B（**+0.0%**） |

**结论：单条更小，条数略增（摘要 ∪ 正文），总量持平。**

同时实测暴露了一个**既有**问题（不是本版引入）：旧行为在真实语料上单步就注 20–32 KB
（一个真实问题就注了近 30 KB），60 KB 的会话额度大约只够**两步**；且「今天天气怎么样」这类
无关问题在**旧行为下**也已注入十几条 —— 因为 `selectRelevant` 的判据只有
`score > 0`，**摘要侧没有相关性下限**。本版只对它多了 2 条正文命中，没有改变性质。
摘要侧的下限与预算池分配一并留给 0.9.16（缺口状态卡 + 预算分池）。

### 文档

- **默认 README 换成中文**（`README.md`），英文版搬到 `README.en.md` —— npm 页面与仓库首屏显示的都是中文那一份；两份顶部互相绝对链接（npm 页面上点得动）。
- **界面预览加两张图**：编辑抽屉、危险动作模态 —— 这两个界面此前在 README 里完全没有截图。现在 13 张展示图全部由真浏览器从仓库代码渲染。
- **致谢改成按代码进入仓库的顺序，把三位外部贡献者都写全**：LITMUS（最早的 Web 记忆管理界面）、mjztjzm（面板 i18n）、暮迟（打开记忆文件夹 / 注入短路闸门 / `interpolate: false`）。此前只写了第一位。

### 实测（真实记忆目录）

| 指标 | 值 |
|---|---|
| 切出的段落数 | 千级 |
| 冷启动（切段 + 词元化，进程内一次） | 约 80 ms |
| 热路径（重算 revision + 语料统计） | 约 2 ms |
| 单次正文检索（中位） | 约 4 ms |
| 堆占用 | 数十 MB |

结论：远低于「P95 > 50 ms 才需要持久倒排索引」的门槛，**持久索引不做**。

### 文档

- **默认 README 换成中文**（`README.md`），英文版搬到 `README.en.md` —— npm 页面与仓库首屏显示的都是中文那一份；两份顶部互相绝对链接（npm 页面上点得动）。
- **界面预览加两张图**：编辑抽屉、危险动作模态 —— 这两个界面此前在 README 里完全没有截图。现在 13 张展示图全部由真浏览器从仓库代码渲染。
- **致谢改成按代码进入仓库的顺序，把三位外部贡献者都写全**：LITMUS（最早的 Web 记忆管理界面）、mjztjzm（面板 i18n）、暮迟（打开记忆文件夹 / 注入短路闸门 / `interpolate: false`）。此前只写了第一位。

### 实测（离线评测集：30 份合成语料 / 79 题）

`node scripts/eval-retrieval.mjs --mode summary|all`，两模式只差「要不要扫正文」：

| 指标 | summary（旧行为） | all（本版） |
|---|---|---|
| Recall@5 | 35/69 = 50.7% | **60/69 = 87.0%** |
| 段落命中（严格） | 0/47 = 0.0% | **32/47 = 68.1%** |
| MRR | 0.4389 | 0.7469 |
| 误注入率（黑名单） | 6/71 = 8.5% | 9/71 = 12.7% |

上表是**检索层**。真实**注入链**另有四道闸（≥4 字符、摘要/正文并集、四项相关性门槛、
baseline 例外），在同一套 79 题上的实测：

| 指标 | 注入链实测 |
|---|---|
| 「不该注入」的 10 题里被注入 | **0/10** |
| 「应注入」的 69 题文件级召回 | 58/69 = 84.1% |

### 已知边界（不掩盖）

- **同义改写救不回来**：query 与正文零词元重合时，纯词法方案结构性失败（评测集 4 题全 MISS）。
- **段落级低于文件级**：每文件只出口最佳 1–2 段，所以「文件找到了、同一文件里正确那段被挤掉」是常态。
- **单个孤立双字命中被拦**：整句只对上一个两字专名时会因「连续命中 < 2」被拦。
  这是为「无关问题零误召」付的代价，0.9.16 的意图识别会在用户明确在问历史时放宽。
- 精确标识符不总是安全：`--max-retries 5`、`tenant_id` 这类在评测集中仍 MISS。
