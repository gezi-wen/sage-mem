#!/usr/bin/env node
/**
 * sage-mem 测试总入口（仓库内，随 npm test 一起跑）。
 *
 * 逐个跑本目录下的断言脚本，汇总每个脚本自报的断言数；任一脚本非零退出、
 * 有失败断言、或压根没打出汇总行（多半是 import 就炸了），整体即 exit 1。
 *
 * 为什么用子进程而不是 import 进同一个进程：inject-test 会在**模块顶层**读环境变量
 * （SAGE_MEM_DIR / SAGE_MEM_MAX_SESSION_BYTES …），而且它自己还要另起子进程验默认值；
 * 同进程复用会让这些顶层状态互相污染。一脚本一进程最省心，也最接近各自单跑的结果。
 *
 * 只依赖 node: 内置模块 —— 不引入任何测试框架，与各脚本手写 ok() 的风格保持一致。
 */
import { spawnSync } from 'node:child_process'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

/** 固定顺序：先纯函数与引擎层，再产物对表，最后客户端真执行。 */
const SUITES = [
  'ad-smoke.mjs',
  // 3.6.1：0.4.1 严格 inject 下 ctx 属性回落抛错时，autodream 服务解析/定时器退回全局实现。
  'autodream-service-test.mjs',
  // 2.4.0：整理声明必须逐条列出「被删掉的事实」（2026-11-05 实测：压缩时删掉仍然生效的
  // 「到期 2027-10-03」账，审计全绿却漏）。纯函数 + 真实工具链路两层都钉住。
  'autodream-facts-test.mjs',
  'ad-fixes.mjs',
  'ad-matrix.mjs',
  // 1.0.1：报告撞上单次输出上限时的「接着写」与残篇标注（真实事故：10-17 凌晨那份报告断在半句）。
  'autodream-continuation-test.mjs',
  // 2.18.0：做梦会「对账」——挑几条「还在被注入、内容却很久没改」的记忆，拿会话去核对。
  // 护栏：两个判据同时成立才算候选 / 非会话源一次都不扫 / 出错降级成空名单（不拖垮整趟）。
  'autodream-reconcile-test.mjs',
  'rollback-guard-test.mjs',
  // 1.6.3：快照在多文件 / 大文件下的正确性与内存峰值回归（外部审查 PERF-01）。
  'snapshot-stress-test.mjs',
  'race-guards-test.mjs',
  // 2.20.0：真实双进程写同一状态根。进程内队列测不出这一类覆盖。
  'race-crossproc-test.mjs',
  // 2.1.3：自动整理的读时版本必须与读到的那份正文同源（外部审查 2026-10-31，Q01）。
  'review-211-q01-test.mjs',
  // 2.1.4：自动整理的三个模型可调用读取分支统一走 readVerified（外部审查 N03）。
  'review-211-n03-test.mjs',
  // 2.1.17：扫描失败不能被渲染成「完整搜索且没有命中」（外部审查 Q14）。
  'review-211-q14-test.mjs',
  'q-fixes-093.mjs',
  'q-fixes-094.mjs',
  'q-fixes-095.mjs',
  'delete-guard-test.mjs',
  // 2.33.4：两个 revision 值域的**接缝**。`revisionOfText`（sha256:12，展示 / 缓存）与
  // `revisionOfBytes`（64 hex，写守卫）同源但不可互换 —— 同源所以搬错不抛异常，
  // 所以这条不测功能、只测「同源 / 同宽 / 失配必须关闭」这三条关系。
  // 紧跟在 delete-guard-test 之后：它钉的是 W 域的用法，本份钉的是两个域的交界。
  'revision-domain-test.mjs',
  // 2.19.0：搜索覆盖度 —— `search_sessions` 的「没找到」必须分清「看完了没有」与「没看全」。
  // 纯策略（Selection / 窗口 / 文件桶 / coverage 派生 / 首行渲染）与 IO 适配分两层钉住；
  // 放在 q-fixes-095 之后：那一份钉的是 zstd 多帧与 limit 的老行为，本份钉的是覆盖率与新窗口。
  'session-search-test.mjs',
  'q-fixes-098.mjs',
  'archive-index-test.mjs',
  'autodream-config-test.mjs',
  'open-folder-test.mjs',
  'update-test.mjs',
  'retrieval-test.mjs',
  // 2.9.0：MMR 去重重排（护栏：λ=0 等价关闭 / 候选 ≤ 名额原样 / 只挑不改）。
  'mmr-test.mjs',
  // 2.17.0：压缩前记忆提醒（护栏：触发线与宿主引擎同一条公式 / 开关关=零测压 /
  // 子代理不提醒 / 同档只发一次 / 压缩后复位）。
  'precompact-test.mjs',
  // 3.5.2：时间线阶段完成后的记忆自检（护栏：只认叶子完成 / 一次调用一张纸条 /
  // 关着不注入 / 子代理不注入 / 注入失败不冒泡）。
  'timeline-nudge-test.mjs',
  // 1.6.4：检索诊断报告的可回归守卫（外部审查 RET-01 / OBS-01）。
  'retrieval-report-test.mjs',
  // 1.2.0：注入链拆成纯函数后的直接单测（不需要 new MemoryGateway）。
  'recall-unit-test.mjs',
  // 1.7.0：注入调试账（开关语义 / 环形缓冲 / 不落盘 / typert 对拍）。
  'recall-debug-test.mjs',
  // 2.4.2：注入链的短路闸门（同题同目录不重算，换题 / 变目录 / 压缩后必须重算）。
  'recall-gate-test.mjs',
  'chunks-test.mjs',
  'bm25-test.mjs',
  'search-test.mjs',
  'intent-test.mjs',
  'reader-test.mjs',
  // 2.10.1 体积治理（四条线 + 两条处置路径）：
  //   size-policy 纯判据 → trim-plan 纯切分 → trim-archive 唯一写盘 → 做梦侧挂点。
  // 顺序即依赖顺序：后面几条会 import 前面的模块，坏了能一眼定位到第一层。
  'size-policy-test.mjs',
  'trim-plan-test.mjs',
  'trim-archive-test.mjs',
  'autodream-size-test.mjs',
  // 1.6.3：检查与读取之间换文件的确定性复现 + 星图读收口（外部审查 SEC-01 / R19）。
  'safe-read-test.mjs',
  'memory-tools-test.mjs',
  'observe-test.mjs',
  // P0-B：写后体检。纯判据（lint / 去重键 / 近似重复 / 文案）与接线层（读盘复核 /
  // 幂等补索引 / 有界台账 / 签名去重上下文 / access 台账逐字节不变）分两层钉住。
  'hygiene-test.mjs',
  'hygiene-mount-test.mjs',
  'write-gate-test.mjs',
  'write-gate-wiring-test.mjs',
  'deliver-test.mjs',
  'status-card-test.mjs',
  'conflicts-test.mjs',
  'stale-conflict-test.mjs',
  // 1.9.1：三份外部报告（issue #6 沙箱 / #7 队列膨胀 / #8 索引假阳性）各一条会红的断言。
  'issue-fixes-191.mjs',
  'watch-test.mjs',
  // 2.25.0 外部访问（读侧）—— 纯判据 → 唯一写盘点 → 真 HTTP 端点，三层各一份套件。
  // 顺序即依赖顺序：policy 是唯一判据，export 只写它，mcp 只读 export。
  'mirror-policy-test.mjs',
  'mirror-export-test.mjs',
  'mirror-mcp-test.mjs',
  // 3.6.3：mirror 卸载与 refresh 的竞态（读设置 await 期间 dispose）。
  'mirror-mount-test.mjs',
  // 2.26.0 写侧 —— 提交校验（纯）→ intake 落盘（唯一写盘点）→ 归并器（唯一写主库的新入口）。
  'intake-policy-test.mjs',
  'intake-store-test.mjs',
  'intake-merge-test.mjs',
  // 2.27.0 跨设备只读检查 —— 三方比对（纯）→ 本地清单/基线（IO）→ 串起来的 wiring，三层各一份。
  'sync-policy-test.mjs',
  'sync-check-test.mjs',
  // 2.28.0 跨设备拉取 —— 计划（纯）→ 远端正文（IO）→ 搬入/覆盖/留两份/基线（wiring）。
  'sync-pull-test.mjs',
  // 3.0.0 推送的前置件 —— ssh 的 stdin 通道：字节往返 / 早退 EPIPE 存活 / 超时 / stdout 封顶。
  'remote-input-test.mjs',
  // 3.0.0 推送 —— 写入门（纯：五种结论）→ 上行线格式（纯：逐字节）→ 上行与基线（wiring）。
  'sync-gate-test.mjs',
  'sync-upload-test.mjs',
  'sync-push-test.mjs',
  // 3.0.0 第 4 步「冲突裁决」的后端 —— 三个动作各写什么、基线推进到哪一版、失败时记录是否还 open；
  // 末组的 U9 是反向对照（不推基线 → 冲突复活），删掉 `advanceBase` 就会红。
  'sync-arbitration-test.mjs',
  // 设备身份（instance.json：幂等建 / 坏文件不覆盖 / 远端探门抛错不降级）与推送信任基线（push-baseline.json：归一 / 幂等 / 稳定排序）。
  'sync-instance-test.mjs',
  // P0-A：跨设备推送暂存区按 runId 隔离（白名单 / 排他 mkdir / 两 run 交错 / 父提交反证）
  // 与独立残骸维护入口（默认 dry-run、deviceId 复核、只清 *.tmp/.plan）。
  'sync-staging-isolation-test.mjs',
  'sync-staging-gc-test.mjs',
  // 3.1.0 面板的后端两件 —— Tailscale 候选（纯解析：只收在线且带 HostName 的 peer，Self 不算）与一次调用的三种动作（纯分派，全注入，不碰真 ssh / tailscale）。
  'sync-devices-test.mjs',
  // 2026-12-05：行尾漂移守卫 —— `git status` 会因为 stat 缓存 / autocrlf 把「磁盘 CRLF、blob LF」
  // 显示成干净，而 `npm pack` 打的是磁盘字节，于是本机打的 tgz 与 tag 里那份不同（2.33.0 实测
  // 785,660 B vs 785,415 B，唯一差异是 lib/memory/scan.js 的 775 个 CR）。判据是「文本文件的
  // 磁盘字节 == blob 字节」，只在没有真实内容改动时才比（脏了就 SKIP），代价是扫一遍索引。
  'eol-test.mjs',
  // 守卫放最后：它检查的是「上面这份名单完不完整」。
  'suite-registry-test.mjs',
  'checkpoint-test.mjs',
  // 2.1.15：Q12 —— 长任务 ID 的检查点句柄必须能按同一解析规则定位到真实文件。
  'review-211-q12-test.mjs',
  // 2.1.16：Q13 —— 主动摘要检索在完整候选上分页，自动注入名额仍守自己的配置。
  'review-211-q13-test.mjs',
  // 2.1.18：Q17 —— 体检的索引识别走实际索引名（大小写归一），双变体报冲突。
  'review-211-q17-test.mjs',
  'typert-test.mjs',
  'inject-test.mjs',
  // 1.2.0：注入链从组合根搬出前先建的 golden —— 11 个场景逐字节比对，
  // 证明「纯搬移」不是一句自述（fixtures 由 scripts/gen-recall-golden.mjs 生成）。
  'recall-golden-test.mjs',
  // 2026-11-07：注入段必须声明 `interpolate: false`。记忆正文里出现过一双大括号
  // （`{{ }}` 这种写法）时，宿主会把注入段当提示词模板解析，**模型还没开跑**就抛
  // `malformed prompt variable reference`，整轮对话失败。
  'recall-context-literal-test.mjs',
  'host-facts-test.mjs',
  // 3.6.3：warnLog 在 0.4.1 严格 inject / logger.warn 抛错时回落 console.warn，不冒泡。
  'warn-log-test.mjs',
  'archive-test.mjs',
  // 2.14.0 记忆治理：孤儿归档件（②）与索引瘦身提案（③）—— 两项都**不进 problems**，
  // 所以它们坏掉的方式是「悄悄什么都不报」，只有专门的套件盯得住。
  'governance-test.mjs',
  // 2.1.5（外部审查 Q06）：恢复归档改成「接管源 → 核对 → 排他落位 → 退役私有副本」的事务移动，
  // 读源后 / 接管前后 / 目标落位后插入源改写都不许丢新版本；EEXIST / EIO / 崩溃残留各留一份可捞回的原文。
  'review-211-q06-test.mjs',
  // 2.1.6（外部审查 Q07）：归档删除的内容身份 = 归档代次 + 正文 revision；分钟时间戳只是展示值。
  // 同一时间戳不同正文 / 同分钟重新归档 / 校验后被替换都拒绝，老确认（缺 revision）一律拒绝。
  'review-211-q07-test.mjs',
  // 2.1.7（外部审查 Q11）：回滚的「不支持硬链接」降级改为 COPYFILE_EXCL 排他复制，绝不默认
  // rename 覆盖已有归档；EEXIST / EPERM / ENOTSUP / EXDEV / EIO 逐分支验证，失败保留源。
  'review-211-q11-test.mjs',
  // 2.1.19（外部审查 Q18）：原子替换继承已有普通文件的 POSIX 权限、新建文件用保守 0600；
  // 权限位只在 POSIX 有意义 → 运行时探测，Windows 上跳过行为断言（机制/内容断言照跑）。
  'review-211-q18-test.mjs',
  'access-test.mjs',
  'access-v2-test.mjs',
  // 2.23.0：同步冲突副本不是记忆条目。旧判据只看 `.md` 后缀，会把
  // `x.sync-conflict-….md` 当正常记忆读进去（3.0 调研 §2.1 源码+实测双证）。
  'naming-conflict-test.mjs',
  // 2.33.4：「名字比较只有一份基准」—— `nameKey`（naming.js）之外还有一批 `.toLowerCase()`
  // 在比记忆条目名。两者的差别只在带路径成分的输入上露出来，而后果是**判据静默失配**
  // （写侧存原文、读侧按小写查 → 名字带大写的记忆永远「没被用过」）。紧跟 naming-conflict
  // 之后：那一份钉「什么算条目」，本份钉「名字怎么比」。
  'name-basename-test.mjs',
  'panel-api-test.mjs',
  // 1.3.0：单一事实来源的对拍与「只许一处」守卫（放 build-fresh 之前：都是静态/纯函数）。
  'shared-parity-test.mjs',
  'duplication-test.mjs',
  'build-fresh.mjs',
  'client-exec-test.mjs',
  // 1.4.0：客户端共享基元的「只许一处」与拼接顺序守卫。
  'client-scope-test.mjs',
  'client-render-test.mjs',
  // 2.17.1：界面快照守卫**从「发布清单里的手动一步」改成正式套件**。
  // 为什么改：它靠人记得跑，已经静默红过两次 —— 2026-11-03 那次（文档点名了一个不存在的
  // 文件，3 屏红约一周）与 2.16.0 那次（星标入口改了三个屏的渲染树，发布时跳过第 2.5 步，
  // 基线停了两版）。两次的机制完全相同：**闸不在自动检查里，就等于没有**。
  // 代价是每次 `npm test` 多起一遍 client-render-test 的 --preview（几秒）。
  'client-snapshot-test.mjs',
  // 2.6.0：库健康「复制修复提示词」—— 提示词是拿去指挥智能体的，坏法不是崩溃而是
  // 「少一类 / 悄悄截断 / 把提示写成硬问题」，所以每条判据都盯具体文本。
  'health-prompt-test.mjs',
  // 2.1.20：外部审查 Q15 —— 星图按需绘制的入场 / 回放 / 页面隐藏调度
  // （伪时钟 + 假 WebGL 直接读 render 写进去的 uTime / uRevealT）。
  'review-211-q15-test.mjs',
  // 2.1.21：外部审查 Q16 —— 文件列表展开按钮引用未定义的 setExpanded
  // （真源组件渲染 + 直接调 Card.props.onToggle + 定点 no-undef 接线守卫）。
  'review-211-q16-test.mjs',
  // 2026-12-06：文件列表的卡片 key 必须唯一 —— 活动项与归档项的 `file` 都是 basename，
  // 同名时会撞出同一个 React key，于是切换筛选后「已经被筛掉的卡片」残留在屏幕上、
  // 每切一次多留一张。数据、筛选判据、渲染路径三处都正确，只有 key 不唯一。
  'file-list-key-test.mjs',
  // 2.1.22（issue #10）：宿主没真正重启时 typert manifest 仍是升级前那份（按包名缓存、进程内
  // 不失效），新客户端第三参会先被网关挡掉。盯降级 helper 的识别 / 重试 / create 探针安全边界，
  // 以及面板四个写入口的接线与双语提示。
  'issue-10-stale-host-test.mjs',
  // 契约 §5（环境变量）的默认值 / 越界夹取 —— 以前这半边一条断言都没有。
  'env-contract-test.mjs',
  // 1.2.0：结构守卫 —— 组合根体积 / 依赖方向 / typert 契约位置。
  'structure-test.mjs',
  // 2.2.0：错误码登记 —— 业务码必须在 lib/shared/codes.js 里，且一律 snake_case。
  'code-registry-test.mjs',
  // 1.6.2：发布物一致性 —— 打包白名单 / 版本三处一致 / 兼容表对拍（本地操作，不联网）。
  'release-test.mjs',
  // 2.0.0：有效性标注（三字段解析 / 失效判定 / 冲突→集合映射），每条都带反向对照。
  'validity-test.mjs',
  // 2.0.0：冲突记录模型 / 裁决状态机 / 写路径（版本守卫 + 沙箱 + CRLF 保真）/ 注入侧端到端。
  'conflict-decision-test.mjs',
  'conflict-arbitration-test.mjs',
  'conflict-inject-test.mjs',
  // 3.0.0 第 4 步（裁决 UI）的地基 —— 冲突记录的**来源**三字段（origin / host / remotePath）：
  // 增量契约（老记录没有它们必须照读、按 manual 处理），以及「谁造的」在 pull / push / autodream
  // 三处标对。紧跟冲突那一组 —— 它守的是这份记录模型的又一次只增不改的扩字段（13 → 18 → 21）。
  'conflict-origin-test.mjs',
  // 2.1.2：外部审查 Q02 —— 读快照带 revision、写带 expectedRevision 的守卫、createIfAbsent。
  'review-211-q02-test.mjs',
  // 2.1.8：外部审查 N02 —— 相反并发裁决按冲突 id 串行、文件级协调、交错与重试一致性。
  'review-211-n02-test.mjs',
  // 2.1.9：外部审查 N01 —— 撤销绑定原裁决标记（标记被重写 → stale_decision，不删别人的判断）。
  'review-211-n01-test.mjs',
  // 2.1.10：外部审查 Q10 —— 建立索引骨架：缺目录先建、已有索引明确已存在、创建排他。
  'review-211-q10-test.mjs',
  // 2.1.11：Q04 —— 面板上限设置「保存 → 重启」后真的生效（启动解析与面板 pending 共用一份）。
  'review-211-q04-test.mjs',
  // 2.1.12：Q05 —— 锁表并发丢更新 + 坏表当全解锁（按锁表路径串行 RMW / unknown 暂停归档）。
  'review-211-q05-test.mjs',
  // 2.1.13：Q09 —— 状态根覆写对全部模块生效（装配期一次解析，旧目录不迁移但提示）。
  'review-211-q09-test.mjs',
  // 2.1.14：Q08 —— 被去重的轮次也推进观测计数（压缩判据对着观测账，不是投递账）。
  'review-211-q08-test.mjs',
  // 2.11.0：实验性「待办清单」看板的纯逻辑 —— 解析与行级手术（只动该动的那一行）。
  'todo-board-test.mjs',
  // 2.15.0：看板的**渲染层** —— 筛选、撤销步数、组展开记忆、搬进流水那颗按钮（读真渲染树）。
  'todo-board-render-test.mjs',
  // 3.0.0 第 4 步：跨设备差异卡的**纯函数**侧 —— 行级 diff 的三种特殊返回（tooBig / same /
  // 折叠）与行号对齐，全靠它；渲染层在 client-render-test 的第 31 组。
  'sync-diff-test.mjs',
  // 2.17.0：压缩前提醒那张卡的渲染层 —— 开关写没写对设置、越界有没有先拦住、重挂载读不读回。
  'precompact-render-test.mjs',
  // 3.5.2：时间线阶段提醒卡的渲染层 —— 依赖说明、只写这一项、拒绝不假装成功、重挂载读回。
  'timeline-nudge-render-test.mjs',
  // 3.2.x：写后体检面板开关卡的渲染层 —— 只写这一项、重挂载读回、宿主拒绝不假装成功。
  'write-hygiene-render-test.mjs',
  // 2.15.6 起：宿主真实返回值（含失败分支）逐条过 manifest schema —— 六处「代码在、话说不出口」。
  'schema-surface-test.mjs',
  // 2026-12-04：`settings.sync` 的 patch / result 两侧声明（不声明就被 zod 剥掉 → 写不进也读不出），
  // 以及 `intakeReject` 的 reason 上限（挂错 schema，100 字理由在传输层就被拒）。
  // 与上一份同一族，但**拿真实 applySettingsPatch 落盘**当证据，不手写夹具。
  'settings-sync-schema-test.mjs',
  // 2.12.0：初始记忆**提示词**的正文判据（必写要点在场 / 不许出现个人信息与机制细节 /
  // 反向对照改一句必红）。这一版没有 host 侧代码，交付物就是这段文本本身。
  'initial-guide-test.mjs',
  // ⚠️ 下面两个必须排在最后：它们读的是**前面套件跑完落的断言台账**（见 `_passlog.mjs`），
  // 排在前面就会读到残缺的账。它们盯的是「契约里说了不验的承诺」与「两份文档说法不一致」。
  'contract-binding-test.mjs',
  'doc-consistency-test.mjs',
]

/** 各脚本收尾那行：`结果：53 passed, 0 failed`。 */
const SUMMARY = /结果：(\d+)\s*passed,\s*(\d+)\s*failed/

/**
 * **单套件超时（哨兵）**。为什么必须有一个：本运行器是串行 + `spawnSync` 的，
 * 一个子进程不退出就等于整份 `npm test` **无限静默** —— 2026-12-05 那次就是这样
 * 静默了 20 分钟，谁也不知道卡在哪，只能 kill 掉重跑。
 *
 * 为什么是 120 秒：本机全量实测最慢的套件是 `client-snapshot-test`（24.8 s），
 * CI 的 ubuntu 慢机器按 3× 估约 75 s；120 s 留 1.6 倍余量，同时把「真挂住」的
 * 等待压到两分钟以内。
 *
 * 超时不是「失败的同义词」，它是一条**取证结论**。2026-12-05 与 12-06 两次留存的
 * 现场把范围压到了这里：`snapshot-stress-test` 的 mkdtemp 目录**建好 1 ms 后就不再
 * 变动、里面零文件**（说明连第一个 20 MB 文件都没写出），而同一次运行的
 * `pass-log.jsonl` 恰好停在第 8 个套件之前。那段代码（`import` → 构造 →
 * `engine.load()` → 两次小 JSON 读 + 8 次 stat）里**没有任何等待、循环或锁**，
 * 靠它自己不可能停 20 分钟 —— 所以阻塞来自进程外部（磁盘 I/O 被环境卡住）。
 * 外部阻塞改代码消除不了，只能靠这里把「哪个套件、跑了多久、最后输出了什么」问出来。
 */
const SUITE_TIMEOUT_MS = 120000

const HERE = fileURLToPath(new URL('.', import.meta.url))
const rows = []
let passed = 0
let failed = 0
const broken = []
const tStart = Date.now()

/**
 * **沙箱环境**：给每个子套件一套临时目录，任何套件都不许碰真实记忆目录与真实状态根。
 *
 * 为什么需要它（2026-10-15 实测的事故）：DSH 进程本身带着 `SAGE_MEM_DIR`，于是
 * **静态 `import` 的套件会在它覆盖环境变量之前就把 `lib/memory/config.js` 加载完** ——
 * 模块常量指向真实目录。其中 `ad-smoke.mjs` 会跑 autodream，而 autodream 跑前强制 flush
 * 访问台账，于是把用户**真实**的 `.sage-mem/access.json` 冲成了它的夹具名。
 *
 * 子进程从父进程继承环境，所以在这里设一次就覆盖全部套件（含将来新加的）。
 * 各套件自己设的临时目录优先级更高，不受影响。
 */
const sandboxRoot = mkdtempSync(join(tmpdir(), 'sage-mem-suites-'))

/**
 * **断言台账**：本次运行里每个套件**实际打出过**的 PASS 断言名，一行一个套件。
 *
 * 为什么要有它：`1.0.0-contract.md` 里每条「保证」都必须指向一条**真的存在**的断言
 * （见 `contract-binding-test.mjs`）。守卫要核对这件事，最可靠的办法是看**本次运行的实况**，
 * 而不是去 grep 源码 —— 源码里的字符串可能落在注释里、或在一条永远不走的 `if` 分支里。
 * 让守卫自己再跑一遍那些套件，等于把 `npm test` 跑两遍；所以在运行器里顺手落账。
 *
 * 消费方：`SAGE_MEM_PASSLOG` 指向的那个文件。守卫单独跑（没这个变量）时自己起子进程补。
 * ⚠️ 契约绑定守卫必须排在 `SUITES` **最后** —— 它要读的账在它之前才写完。
 */
const PASSLOG = join(sandboxRoot, 'pass-log.jsonl')
const PASS_LINE = /^ {2}PASS (.*)$/gm

const SANDBOX_ENV = {
  SAGE_MEM_DIR: join(sandboxRoot, 'memory'),
  SAGE_MEM_STATE_DIR: join(sandboxRoot, '.sage-mem'),
  DSH_HOME: join(sandboxRoot, 'dsh-home'),
  SAGE_MEM_PASSLOG: PASSLOG,
}
mkdirSync(SANDBOX_ENV.SAGE_MEM_DIR, { recursive: true })
mkdirSync(SANDBOX_ENV.SAGE_MEM_STATE_DIR, { recursive: true })

/**
 * **环境隔离**：套件必须跑在「干净环境」里，绝不继承开发机上的调参。
 *
 * 2026-10-24 实测：把 `SAGE_MEM_DEBUG=1` 设进用户级环境变量之后（为了看面板的注入调试），
 * 宿主进程继承它 → 本运行器的子进程也继承它 → `access-test` 里「不开 DEBUG 时零日志 /
 * 恰好一行」两条当场红。那不是产品回归，是**测试被环境污染**。
 *
 * 所以这里显式删掉一批「只在开发时才会设」的变量；将来再加同类开关（前缀 `SAGE_MEM_` 的
 * 调试 / 探针变量）也放这个名单。注意**不能**把 DIR / STATE / MAX_* 也删 —— 下面
 * SANDBOX_ENV 会给它们统一覆盖，删掉反而让个别套件读到默认值。
 */
const SCRUBBED = ['SAGE_MEM_DEBUG', 'SAGE_MEM_TASK_ID', 'SAGE_MEM_PROBE_AFTER_MS']
const childEnv = { ...process.env, ...SANDBOX_ENV }
for (const k of SCRUBBED) delete childEnv[k]

for (const name of SUITES) {
  /**
   * **块头先打，正文后打。** 这一行是为了回答「卡在谁身上」——原来的顺序是
   * 「先跑完、再打块头和正文」，于是任何挂起都表现为「上一段输出之后什么都没有」：
   * 分辨不出是它前面那个套件还没退出，还是它自己卡住了。2026-12-05 我就是据此
   * 误判成 snapshot-stress 慢，而真正的形状要看「块头之后没有正文」才能读出来。
   */
  console.log(`\n──── ${name} ────`)
  const t0 = Date.now()
  const r = spawnSync(process.execPath, [join(HERE, name)], {
    encoding: 'utf8',
    env: childEnv,
    timeout: SUITE_TIMEOUT_MS,
    // Windows 上 SIGTERM 不可靠：用一个忙等的句柄能把它忽略掉。SIGKILL 一定会落。
    killSignal: 'SIGKILL',
  })
  const ms = Date.now() - t0
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`
  const m = out.match(SUMMARY)
  const p = m ? Number(m[1]) : 0
  const f = m ? Number(m[2]) : 0
  const code = r.status === null ? 1 : r.status
  const timedOut = r.error?.code === 'ETIMEDOUT'
  passed += p
  failed += f
  const bad = !m || f > 0 || code !== 0 || r.error !== undefined
  if (bad) broken.push(name)

  // 断言台账：供契约绑定守卫核对「这片保证指向的断言真的跑过」。
  appendFileSync(PASSLOG, `${JSON.stringify({
    name,
    bad,
    pass: [...out.matchAll(PASS_LINE)].map((x) => x[1]),
  })}\n`)

  /**
   * 超时 / 起不来时的取证。只报「超时」是不够的 —— 真正的答案是**它停在哪一步**，
   * 而断言是逐条打印的，所以最后几行输出就是它死前的位置。
   * 「零输出」本身也是结论：说明它连第一条 `PASS` 都没走到（本次事故正是这个形状）。
   */
  if (timedOut) {
    console.log(`  ⏱ 超时：跑了 ${(ms / 1000).toFixed(1)} s（上限 ${SUITE_TIMEOUT_MS / 1000} s），已强杀`)
    const tail = out.trimEnd().split('\n').map((l) => l.trimEnd()).filter((l) => l !== '').slice(-8)
    if (tail.length === 0) {
      console.log('  它一个字都没输出 —— 卡在第一条 console.log 之前（模块加载 / 构造 / load 阶段）')
    } else {
      console.log(`  最后 ${tail.length} 行输出（它死前走到这里）：`)
      for (const line of tail) console.log(`    ${line}`)
      // 上面是摘要，下面正文还会原样再打一遍（几百行时那份原文仍有价值，比如夹着 FAIL 行）。
      console.log('  ── 该套件的完整输出如下 ──')
    }
  } else if (r.error) {
    console.log(`  子进程起不来或异常：${r.error.code ?? '(无 code)'} ${r.error.message ?? ''}`)
  }

  process.stdout.write(out.endsWith('\n') || !out ? out : `${out}\n`)
  if (!m) console.log('  （没有读到汇总行，按失败计）')

  rows.push({ name, p, f, code, bad, ms, timedOut })
}

// 沙箱用完就删。放在汇总之前也没关系 —— 断言早就跑完了。
rmSync(sandboxRoot, { recursive: true, force: true })

console.log('\n════ 汇总 ════')
for (const r of rows) {
  const flag = r.timedOut ? '  ⏱ 超时强杀' : ''
  console.log(`  ${r.bad ? 'FAIL' : 'ok  '}  ${r.name.padEnd(20)} ${r.p} passed, ${r.f} failed  (exit ${r.code}, ${(r.ms / 1000).toFixed(1)}s)${flag}`)
}
console.log(`  合计：${passed} passed, ${failed} failed，总耗时 ${((Date.now() - tStart) / 1000).toFixed(1)} s`)
if (broken.length) console.log(`  未通过：${broken.join(', ')}`)

process.exit(failed > 0 || broken.length ? 1 : 0)
