		const CSS = [
			// ── 动效基线（2.29.0）──
			// 时长与缓动只在这里定一次：交互反馈 120–160ms、只动颜色/transform/opacity。
			// 不做自动播放入场（那是「AI 做的页面」最强的信号），也不动 width/height/top/left。
			".smem-root{display:flex;flex-direction:column;gap:12px;font-size:13px;line-height:1.55;color:var(--dsw-alias-label-primary);max-width:760px;--smem-dur-fast:120ms;--smem-dur:160ms;--smem-dur-slow:220ms;--smem-ease:cubic-bezier(.2,0,0,1);}",
			// 2.5.0：一屏两张卡（自动整理 = 做梦 + 归档；库健康 = 冲突 + 体检）。
			// `.smem-root` 本身是 gap 12 的列，但这两张卡中间有标题层级差，间距给大一点。
			".smem-stack{display:flex;flex-direction:column;gap:18px;}",
			".smem-stack > .smem-stack-sep{height:1px;background:var(--dsw-alias-border-l2);}",
			".smem-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;}",
			/**
			 * 头部带里的「弹簧」：吃掉本行的剩余空间，把后面的主操作顶到右边。
			 *
			 * 为什么不用 `margin-left:auto`：那个写法在**换行之后依然把它推到最右**，
			 * 于是窗口一窄（或状态徽标一多）主操作就被挤到下一行的右端，看着像跑出了格子。
			 * 弹簧换成 `flex:1 1 auto` 之后 —— 放得下时它撑开（主操作靠右），
			 * 放不下时主操作换行、而弹簧留在上一行，**下一行就是左顶格**。
			 */
			".smem-head-spacer{flex:1 1 auto;min-width:0;}",
			".smem-title{font-size:15px;font-weight:600;}",
			".smem-dot{width:8px;height:8px;border-radius:50%;background:var(--dsw-alias-state-success-primary);flex:none;}",
			".smem-dot--bad{background:var(--dsw-alias-state-error-primary);}",
			".smem-muted{color:var(--dsw-alias-label-secondary);font-size:12px;}",
			".smem-toolbar{display:flex;align-items:center;gap:8px;flex-wrap:wrap;}",
			// 筛选条：类型 + 自定义标签两组 chip，与搜索框是 AND 关系。
			// 只消费宿主 CSS 变量，不另造配色 —— 浅色深色共用同一套语言。
			".smem-filters{display:flex;align-items:center;gap:6px;flex-wrap:wrap;}",
			".smem-filters-label{font-size:11.5px;color:var(--dsw-alias-label-secondary);flex:none;}",
			".smem-sep{width:1px;height:15px;background:var(--dsw-alias-border-l2);flex:none;margin:0 3px;}",
			".smem-chip-n{opacity:.62;margin-left:5px;font-variant-numeric:tabular-nums;}",
			".smem-taglist{display:flex;gap:4px;flex-wrap:wrap;}",
			".smem-tag{font-size:11px;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-layer-3,var(--dsw-alias-bg-layer-2));border-radius:5px;padding:1px 6px;white-space:nowrap;}",
			".smem-search{flex:1;min-width:160px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-layer-2);color:inherit;padding:5px 10px;font-size:12px;outline:none;font-family:inherit;}",
			".smem-search:focus{border-color:var(--dsw-alias-brand-primary);}",
			// ── 按钮三态（2.29.0 重做）──
			// 旧版 hover 改的是 `color: brand-primary` —— 而深色主题下 brand 就是近白，
			// 与默认文字色几乎相同，于是「hover 一点反应都没有」（审计 P0-3 / P2-2）。
			// 现在 hover 动**背景**（宿主的 interactive-bg-hover 自带浅/深两版），按下给 1px 下沉。
			".smem-btn{border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-primary);border-radius:8px;padding:4px 12px;font-size:12px;cursor:pointer;font-family:inherit;white-space:nowrap;transition:background-color var(--smem-dur-fast) var(--smem-ease),border-color var(--smem-dur-fast) var(--smem-ease),color var(--smem-dur-fast) var(--smem-ease),transform var(--smem-dur-fast) var(--smem-ease);}",
			".smem-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);border-color:var(--dsw-alias-border-l3);}",
			".smem-btn:active:not(:disabled){transform:translateY(.5px);}",
			".smem-btn:focus-visible{outline:2px solid var(--dsw-alias-border-selected);outline-offset:2px;}",
			".smem-btn:disabled{opacity:.45;cursor:not-allowed;}",
			// 紧凑尺寸 + 无框变体（2.29.0）：卡片里四个操作如果都给边框，一行会冒出四个方框，
			// 层级全平。现在「编辑」保留边框，锁定/归档/删除用无框变体，只靠文字与 hover 提示。
			".smem-btn-xs{padding:2px 8px;font-size:11.5px;border-radius:6px;}",
			".smem-btn.smem-btn-plain{border-color:transparent;background:transparent;}",
			".smem-btn-primary{background:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-label-primary-foreground,var(--dsw-alias-bg-base));}",
			".smem-btn-primary:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover,var(--dsw-alias-brand-primary));border-color:var(--dsw-alias-button-primary-hover,var(--dsw-alias-brand-primary));}",
			".smem-btn-danger-ghost{color:var(--dsw-alias-state-error-primary);border-color:var(--dsw-alias-border-l2);}",
			".smem-btn-danger-ghost:hover:not(:disabled){background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 12%,transparent);border-color:var(--dsw-alias-state-error-primary);}",
			".smem-btn-danger{background:var(--dsw-alias-state-error-primary);border-color:var(--dsw-alias-state-error-primary);color:var(--dsw-static-neutral-bluish-00);}",
			".smem-btn-danger:hover:not(:disabled){background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 86%,#000);}",
			".smem-list{display:flex;flex-direction:column;gap:10px;}",
			".smem-card{border:1px solid var(--dsw-alias-border-l2);border-radius:10px;background:var(--dsw-alias-bg-layer-1);padding:10px 12px;display:flex;flex-direction:column;gap:6px;transition:border-color var(--smem-dur-fast) var(--smem-ease),background-color var(--smem-dur-fast) var(--smem-ease);}",
			// 卡片要有 hover 反馈：旧版边框 1.19:1，鼠标扫过去完全看不出「这是可以操作的区域」（审计 P2-2）。
			".smem-card:hover{border-color:var(--dsw-alias-border-l3);}",
			".smem-card-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;}",
			".smem-card-title{font-weight:600;flex:1;min-width:120px;overflow-wrap:anywhere;text-align:left;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;}",
			// 状态徽标**只有一种外观**（2026-12-10 统一）：1px 线 + 6px 圆角 + 11px 字 + 0/6 内距。
			// 头部那一行原来混着「无框灰字计数」与「灰框 / 红框徽标」两种，读起来像两种东西；
			// 现在 `.smem-badge` 与 `.smem-tool-badge` 同款，红只留在 `--bad` 的文字与边框上。
			".smem-badge{display:inline-flex;align-items:center;gap:4px;font-size:11px;color:var(--dsw-alias-label-secondary);border:1px solid var(--dsw-alias-border-l1);border-radius:6px;padding:0 6px;white-space:nowrap;}",
			".smem-narrative{color:var(--dsw-alias-label-secondary);font-size:12.5px;white-space:pre-wrap;overflow-wrap:anywhere;}",
			'.smem-narrative[data-clamp="1"]{display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden;cursor:pointer;}',
			".smem-card-foot{display:flex;justify-content:flex-end;}",
			// ── 档案馆（文件列表）──
			// 归档条目整体「退役」：灰底 + 内容压灰（2026-12-10 起边框回到实线，见下面那条）。
			// ⚠️ 灰的只许是**内容**（下面这几条只点标题/类型章/标签/正文的字色）。
			// 绝不给整张卡片加 opacity / filter —— 那会把里面的「编辑 / 恢复」按钮一起灰掉，
			// 用户会以为按钮不可按（同类误读已经栽过一次）。
			// 2026-12-10：**虚线改实线**。虚线在工具界面里显旧（像草稿 / 像占位），而「这条已归档」
			// 已经由底色差（bg-layer-2）+ 下面两条压灰规则说清楚了，不需要再用线型重复一遍。
			".smem-card--archived{background:var(--dsw-alias-bg-layer-2);}",
			".smem-card--archived .smem-card-title,.smem-card--archived .smem-badge,.smem-card--archived .smem-tag,.smem-card--archived .smem-narrative{color:var(--dsw-alias-label-secondary);}",
			".smem-card--archived .smem-badge,.smem-card--archived .smem-tag{opacity:.78;}",
			// 归档文件的「原样文本」编辑器：等宽字体，正文一字不改。
			// 选择器写两个类是为了压过后面那条 .smem-textarea{min-height:72px}——
			// 同一个权重时后定义的赢，单类写法会被它盖掉（截图走查时发现的）。
			".smem-ar-edit{border-top:1px dashed var(--dsw-alias-border-l2);padding-top:8px;display:flex;flex-direction:column;gap:6px;}",
			".smem-textarea.smem-ar-editor{min-height:220px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;line-height:1.6;}",
			".smem-ar-hint{font-size:11.5px;color:var(--dsw-alias-label-secondary);}",
			".smem-ar-meta{font-size:11.5px;color:var(--dsw-alias-label-secondary);white-space:nowrap;}",
			".smem-ar-reason{font-size:12px;color:var(--dsw-alias-label-secondary);border-left:2px solid var(--dsw-alias-border-l2);padding-left:8px;white-space:pre-wrap;overflow-wrap:anywhere;}",
			".smem-ar-banner{font-size:12px;color:var(--dsw-alias-label-secondary);border:1px solid var(--dsw-alias-border-l1);border-radius:8px;padding:6px 10px;}",
			// ── 工具行 + 工具面板（体检 / 归档候选 / 保留名原样编辑）──
			// 三个新入口收在一行**轻量**文字按钮里：不跟主工具栏抢重量级，也不各占一块版面。
			// 面板一次只开一个（Section 里一个 tool 状态），否则文件列表会被顶到屏幕外。
			// 工具抽屉：关着时**零占位**（工具栏里只有一个「工具 ▾」），点开才占版面。
			// ⚠️ 可发现性不靠抽屉本身，靠头部带常显的「体检 N 个问题」徽标 —— 那是整个
			// 抽屉方案能成立的前提（否则三个能力就退回「藏起来」了）。
			".smem-drawer{position:relative;flex:none;}",
			".smem-drawer-pop{position:absolute;right:0;top:calc(100% + 6px);z-index:6;min-width:236px;max-width:min(320px,calc(100vw - 24px));background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l2);border-radius:10px;box-shadow:0 8px 24px rgba(0,0,0,.10);padding:6px;display:flex;flex-direction:column;gap:2px;}",
			".smem-drawer-item{display:flex;align-items:center;gap:8px;border:0;background:transparent;transition:background-color 120ms cubic-bezier(.2,0,0,1);font-family:inherit;font-size:12.5px;color:var(--dsw-alias-label-primary);text-align:left;padding:6px 8px;border-radius:8px;cursor:pointer;}",
			".smem-drawer-item:hover{background:var(--dsw-alias-bg-layer-2);}",
			'.smem-drawer-item[data-on="1"]{background:var(--dsw-alias-bg-layer-2);font-weight:600;}',
			".smem-drawer-item .smem-status{margin-left:auto;}",
			// ── 注入调试面板（1.7.0）──
			// 只读账目：时间/会话/结论一行，问题一行，两组得分表，字节与预算一行。
			// 颜色**只用宿主变量**（主题两档都要能读）；没有一处在硬编码背景上反色。
			".smem-dbg-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;}",
			".smem-dbg-time{font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-secondary);font-size:12px;}",
			".smem-dbg-sess{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11.5px;color:var(--dsw-alias-label-secondary);}",
			".smem-dbg-out{font-size:12px;font-weight:600;}",
			".smem-dbg-ok{color:var(--dsw-alias-brand-primary);}",
			".smem-dbg-warn{color:var(--dsw-alias-state-warn-primary);}",
			".smem-dbg-dim{color:var(--dsw-alias-label-secondary);}",
			".smem-dbg-query{font-size:12.5px;color:var(--dsw-alias-label-primary);white-space:pre-wrap;overflow-wrap:anywhere;}",
			".smem-dbg-row{display:flex;gap:8px;align-items:flex-start;font-size:12px;}",
			// 行首标签**不许被挤压**：flex 子项默认会收缩，「摘要得分」四个中文字会被挤成
			// 一字一行（1.7.0 真机截图里就是这样）。标签固定不缩、不换行。
			".smem-dbg-row>.smem-label{flex:none;white-space:nowrap;}",
			".smem-dbg-scores{display:flex;flex-wrap:wrap;gap:4px 10px;}",
			".smem-dbg-score{display:inline-flex;gap:4px;align-items:baseline;}",
			".smem-dbg-file{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11.5px;overflow-wrap:anywhere;}",
			".smem-dbg-num{font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-secondary);font-size:11.5px;}",
			".smem-dbg-hist{display:flex;flex-direction:column;gap:2px;border-top:1px solid var(--dsw-alias-border-l2);padding-top:6px;}",
			".smem-dbg-hist-row{display:flex;gap:8px;align-items:baseline;font-size:11.5px;}",
			".smem-status--bad{color:var(--dsw-alias-state-error-primary);font-weight:600;}",
			// 头部带：三个 tab 共用的一条「我在哪 + 现在什么状态 + 主操作」。
			".smem-head-job{font-size:12.5px;font-weight:600;}",
			// 头部带主操作：**不用 margin-left:auto**（见 .smem-head-spacer 的注释）
			".smem-head-actions{display:flex;align-items:center;gap:6px;}",
			".smem-tool-panel{border:1px solid var(--dsw-alias-border-l2);border-radius:10px;background:var(--dsw-alias-bg-layer-1);padding:10px 12px;display:flex;flex-direction:column;gap:8px;}",
			// 独立成屏的工具面板（现在的「体检」）：显式占满**可用宽度**。
			// 整个面板的宽度上限在 `.smem-root`（760px）上，这里只要确保它在任何父容器里
			// 都吃满那个上限 —— 抽屉里的小面板没有这个问题（它外面还套着一层），
			// 而独立成屏后如果父容器不是 column flex，`align-items:stretch` 就不会发生。
			".smem-tool-panel--full{width:100%;align-self:stretch;box-sizing:border-box;}",
			// 已锁定的记忆：卡片上那个按钮要一眼看出「这条现在拒绝归档」，用警示色
			".smem-btn-locked{border-color:var(--dsw-alias-state-warn-primary);color:var(--dsw-alias-state-warn-primary);}",
			// 「自动归档」页签里的天数输入框：窄一点，别让三个数字各占一整行。
			// ⚠️ 完整皮肤在下面 `.smem-num`（width:66px）—— 这里原先还有一条 `width:88px`，
			// 被后者整条覆盖，是死规则；删掉它，只留下面那处唯一真相（2.33.1 清理）。
			// 体检 / 候选是「翻清单」的面板：定高 + 内部滚动，列表不被顶出首屏。
			// 原样编辑器（.smem-ar-editor）不设上限 —— 那是专心改一份文件的界面，给它完整高度。
			".smem-tool-panel--cap{max-height:320px;overflow-y:auto;}",
			".smem-tool-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;}",
			".smem-tool-title{font-weight:600;font-size:13px;}",
			".smem-tool-badge{display:inline-flex;align-items:center;font-size:11px;color:var(--dsw-alias-label-secondary);border:1px solid var(--dsw-alias-border-l1);border-radius:6px;padding:0 6px;white-space:nowrap;}",
			".smem-tool-badge--bad{color:var(--dsw-alias-state-error-primary);border-color:var(--dsw-alias-state-error-primary);}",
			".smem-tool-foot{display:flex;align-items:center;gap:8px;flex-wrap:wrap;}",
			// 体检：硬问题用红标题分节；提示区单独一块虚线框（**不染红**）。
			".smem-audit-sec{display:flex;flex-direction:column;gap:3px;}",
			".smem-audit-h{font-size:12px;font-weight:600;color:var(--dsw-alias-label-primary);}",
			// 数字单独上色（2.32.0）：红色只在「（3）」这一小块出现，标题保持正文色。
			".smem-audit-n{color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums;}",
			".smem-audit-n--hard{color:var(--dsw-alias-state-error-primary);}",
			".smem-audit-row{font-size:12px;color:var(--dsw-alias-label-secondary);padding-left:10px;overflow-wrap:anywhere;}",
			".smem-audit-hint{border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);border-radius:8px;padding:7px 9px;display:flex;flex-direction:column;gap:3px;}",
			".smem-empty--ok{color:var(--dsw-alias-state-success-primary);border-color:var(--dsw-alias-state-success-primary);}",
			// 归档候选：每一条都把「为什么建议归档」写出来。
			".smem-cand-list{display:flex;flex-direction:column;gap:6px;}",
			".smem-cand-note{font-size:11.5px;color:var(--dsw-alias-label-secondary);line-height:1.5;}",
			".smem-cand{border:1px solid var(--dsw-alias-border-l1);border-radius:8px;padding:7px 9px;display:flex;flex-direction:column;gap:5px;}",
			".smem-cand-main{display:flex;align-items:center;gap:8px;flex-wrap:wrap;cursor:pointer;}",
			".smem-cand-reason{font-size:12px;color:var(--dsw-alias-label-secondary);border-left:2px solid var(--dsw-alias-border-l2);padding-left:8px;overflow-wrap:anywhere;}",
			".smem-cand-act{display:flex;justify-content:flex-end;}",
			".smem-raw-names{display:flex;gap:6px;flex-wrap:wrap;}",
			// 保留名名单块（65-tidy-scope）：chips / 输入行 / 小标题 / 搜索 / 列表 / 保存都直接收在
			// 根节点里，根节点必须是列向 flex 并给出间隔，否则它们零间距贴在一起。
			".smem-tidy-scope{display:flex;flex-direction:column;gap:8px;min-width:0;}",
			// 自动做梦的二级分组：导航用**下划线**（跟筛选 chip、动作按钮区分开，三种层级三种形状）。
			".smem-subtabs{display:flex;gap:16px;border-bottom:1px solid var(--dsw-alias-border-l2);margin:2px 0 8px;}",
			".smem-subtab{background:none;border:0;padding:5px 1px 7px;font-size:12.5px;font-family:inherit;color:var(--dsw-alias-label-secondary);cursor:pointer;position:relative;}",
			".smem-subtab--on{color:var(--dsw-alias-label-primary);font-weight:600;}",
			'.smem-subtab--on:after{content:"";position:absolute;left:0;right:0;bottom:-1px;height:2px;border-radius:2px 2px 0 0;background:var(--dsw-alias-label-primary);}',
			".smem-subtab-n{opacity:.6;margin-left:5px;font-variant-numeric:tabular-nums;}",
			// 五个注入参数排两列：一行放两个，扫读反而更清楚（吸收方案 A 的做法）。
			// **3.1.7 列宽回调到 280px**：3.1.6 拍平卡套卡后卡内少了一层内距，面板内容变宽，
			// 260px 的 auto-fit 在 1240px 下从 3 列挤成 4 列，而 `.smem-ad-field` 的内容实宽 307px
			// > 列宽 265px —— 「当前 10 → 重启后 12」直接压到右邻的「单条字符上限」上。
			// 280px 让 1240px 下稳定回到 3 列；`flex-wrap` 是保险：再窄也不会横向溢出，只会折行。
			".smem-ad-grid2{display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:4px 18px;}",
			".smem-ad-field{display:flex;align-items:center;gap:8px;min-width:0;flex-wrap:wrap;}",
			".smem-ad-field .smem-autodream-key{min-width:96px;}",
			".smem-actions{display:flex;gap:6px;}",
			// ── 模态确认框（2.5.0，D39）：替掉全部就地确认条 ──
			// 遮罩压暗全屏并**吃掉**背景的点击；卡片居中，键盘焦点被 Tab 圈不住时
			// 至少还有 Esc / 点遮罩 / 取消三条出口（Esc 由调用方的 effect 挂）。
			".smem-modal-host{position:fixed;inset:0;z-index:50;display:flex;align-items:center;justify-content:center;padding:16px;}",
			".smem-modal-scrim{position:absolute;inset:0;background:rgba(0,0,0,.5);animation:smem-fade 160ms cubic-bezier(.2,0,0,1);}",
			".smem-modal{position:relative;width:min(460px,92vw);max-height:calc(100vh - 48px);overflow:auto;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l2);border-radius:12px;padding:16px;box-shadow:0 24px 60px rgba(0,0,0,.34);animation:smem-pop 160ms cubic-bezier(.2,0,0,1);}",
			"@keyframes smem-pop{from{opacity:0;transform:translateY(6px) scale(.985);}to{opacity:1;transform:none;}}",
			".smem-modal-title{font-weight:600;font-size:13.5px;margin-bottom:8px;}",
			".smem-modal-body{font-size:12.5px;line-height:1.65;color:var(--dsw-alias-label-secondary);display:flex;flex-direction:column;gap:8px;}",
			".smem-modal-foot{display:flex;gap:8px;justify-content:flex-end;margin-top:14px;}",
			"@media (prefers-reduced-motion:reduce){.smem-modal,.smem-modal-scrim{animation:none;}}",
			// ── 提示条（2.6.0）：复制成功的回执，铺在视口下方中央 ──
			// **容器不吃点击**（pointer-events:none）：回执不该拦住下一次操作；只有 × 收回
			// 点击，让用户能手动关掉。z-index 压在模态（50）之下、抽屉（40）同层之上。
			".smem-toast{position:fixed;left:50%;bottom:28px;transform:translateX(-50%);z-index:41;pointer-events:none;display:flex;align-items:center;gap:10px;max-width:min(560px,92vw);padding:10px 10px 10px 16px;border:1px solid var(--dsw-alias-border-l2);border-radius:10px;background:var(--dsw-alias-bg-layer-2);box-shadow:0 12px 32px rgba(0,0,0,.38);font-size:13px;line-height:1.5;color:var(--dsw-alias-label-primary);animation:smem-pop 200ms cubic-bezier(.2,0,0,1);}",
			".smem-toast-check{flex:none;color:var(--dsw-alias-state-success-primary);font-weight:700;}",
			".smem-toast-text{min-width:0;overflow-wrap:anywhere;}",
			".smem-toast-x{pointer-events:auto;flex:none;width:22px;height:22px;padding:0;border-radius:6px;border:1px solid var(--dsw-alias-border-l1);background:transparent;color:var(--dsw-alias-label-secondary);font-size:13px;line-height:1;font-family:inherit;cursor:pointer;}",
			".smem-toast-x:hover{color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-border-l2);}",
			"@media (prefers-reduced-motion:reduce){.smem-toast{animation:none;}}",
			// 兜底模态里的提示词：等宽、尽量多显示几行。
			".smem-prompt-ta{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:11.5px;line-height:1.5;height:38vh;min-height:160px;white-space:pre;resize:vertical;}",
			// ── 编辑抽屉（2.5.0，D39）：替掉 1.0 起的页面内联表单 `.smem-form` ──
			// 抽屉从右侧滑入，遮罩自带淡入。两处都用 `animation` 而不是 transition：mount 即播，
			// 不依赖二次渲染（页面不可见时 rAF 不触发）。
			".smem-drawer-host{position:fixed;inset:0;z-index:40;display:flex;justify-content:flex-end;}",
			".smem-drawer-scrim{position:absolute;inset:0;background:rgba(0,0,0,.42);animation:smem-fade 160ms cubic-bezier(.2,0,0,1);}",
			"@keyframes smem-fade{from{opacity:0;}to{opacity:1;}}",
			"@keyframes smem-slide{from{transform:translateX(100%);}to{transform:none;}}",
			".smem-drawer-panel{position:relative;display:flex;flex-direction:column;width:min(560px,94vw);height:100%;background:var(--dsw-alias-bg-layer-1);border-left:1px solid var(--dsw-alias-border-l2);box-shadow:-18px 0 42px rgba(0,0,0,.28);animation:smem-slide 160ms cubic-bezier(.2,0,0,1);}",
			".smem-drawer-head{display:flex;align-items:flex-start;gap:10px;padding:14px 16px;border-bottom:1px solid var(--dsw-alias-border-l2);}",
			".smem-drawer-title{font-weight:600;font-size:13.5px;}",
			".smem-drawer-x{margin-left:auto;flex:none;width:26px;height:26px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1);background:transparent;color:var(--dsw-alias-label-secondary);font-size:15px;line-height:1;font-family:inherit;cursor:pointer;}",
			".smem-drawer-body{flex:1;overflow:auto;padding:14px 16px;display:flex;flex-direction:column;gap:8px;}",
			".smem-drawer-foot{display:flex;gap:8px;justify-content:flex-end;padding:12px 16px;border-top:1px solid var(--dsw-alias-border-l2);}",
			".smem-drawer-ta{font-family:inherit;min-height:220px;resize:vertical;}",
			"@media (prefers-reduced-motion:reduce){.smem-drawer-scrim,.smem-drawer-panel{animation:none;}}",
			".smem-label{font-size:12px;color:var(--dsw-alias-label-secondary);}",
			".smem-input,.smem-textarea{width:100%;box-sizing:border-box;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-base);color:inherit;padding:6px 10px;font-size:13px;outline:none;font-family:inherit;}",
			".smem-input:focus,.smem-textarea:focus{border-color:var(--dsw-alias-border-l4);outline:none;}",
			// 原生 <select>（2.32.0）：两处下拉框（模型选择、待办看板的排序）一直用浏览器默认皮肤，
			// 深色下边框与字号都跟面板不搭。不改 appearance（保留系统箭头，免得各平台各画一套），
			// 只统一边框 / 底色 / 字号；color-scheme 继承宿主，展开的 option 列表才跟着主题走。
			".smem-select{box-sizing:border-box;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);padding:4px 8px;font:inherit;font-size:12.5px;cursor:pointer;transition:border-color var(--smem-dur-fast) var(--smem-ease);}",
			".smem-select:hover{border-color:var(--dsw-alias-border-l3);}",
			".smem-select:focus{border-color:var(--dsw-alias-border-l4);outline:none;}",
			".smem-textarea{resize:vertical;min-height:72px;}",
			".smem-row{display:flex;gap:8px;align-items:center;flex-wrap:wrap;}",
			".smem-chip{border:1px solid var(--dsw-alias-border-l1);background:transparent;color:var(--dsw-alias-label-secondary);border-radius:999px;padding:3px 12px;font-size:12px;cursor:pointer;font-family:inherit;transition:background .16s ease-out,border-color .16s ease-out,color .16s ease-out;}",
			".smem-chip:hover{border-color:var(--dsw-alias-border-l3);background:var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.04));}",
			// 选中态（2.29.0）：从「只改边框与文字色」改成**淡蓝填充 + 蓝边 + 主文字**。
			// 旧写法在深色主题下几乎看不出差别 —— 用户点了 chip 以为没生效（2026-12-04）。
			'.smem-chip[data-on="1"]{border-color:var(--dsw-static-blue-450);background:color-mix(in srgb,var(--dsw-static-blue-450) 18%,transparent);color:var(--dsw-alias-label-primary);font-weight:510;}',
			'.smem-chip[data-on="1"]:hover{background:color-mix(in srgb,var(--dsw-static-blue-450) 26%,transparent);}',
			".smem-chips{display:flex;gap:6px;flex-wrap:wrap;}",
			// ── 模块卡头（2.5.0，D39）────────────────────────────────────────────
			// 一屏两张模块卡，就必须看得出「这张卡到哪儿为止」——
			// 否则下面那张会被读成「当前这一段的内容」（2026-11-08 维护时一眼看到的正是这个）。
			// 所以每张卡自己带边框；卡头（开关 + 标题 + 状态）在分段之外，底下一条线把它和内容分开。
			// **2026-12-10 拍平「卡套卡」**：卡**里面**不再套框。原来每个 `.smem-autodream-sec`
			// 也带边框 + 圆角 + 同一层底色，于是一屏叠出好几层「同底色 + 各画一圈线」的盒子 ——
			// 那些线不提供任何信息，只提供噪音。现在卡内只有间距（gap 16px）分组，
			// 卡头的 border-bottom 是这张卡里唯一的线。
			".smem-module-card{border:1px solid var(--dsw-alias-border-l2);border-radius:12px;background:var(--dsw-alias-bg-layer-1);padding:14px 16px;display:flex;flex-direction:column;gap:16px;}",
			// 分段容器（60/62 里那三个 `key:"seg-*"` 的无类名 div）里的节也一样靠间距分组 ——
			// 它们不是卡的直接子节点，吃不到上面那条 gap，所以在这一层补一份。
			// 用「无类名」选中它们是为了不动 60/62 的渲染结构（本轮只改样式层）。
			".smem-module-card > div:not([class]){display:flex;flex-direction:column;gap:16px;}",
			".smem-module-head{padding-bottom:10px;border-bottom:1px solid var(--dsw-alias-border-l1);margin-bottom:12px;}",
			// 卡头 / 分段条的下边距交给 gap —— 两条线之间只该有一种间距来源。
			".smem-module-card .smem-module-head{padding-bottom:10px;border-bottom:1px solid var(--dsw-alias-border-l1);margin-bottom:0;}",
			".smem-module-card .smem-modcard-head{padding-bottom:10px;border-bottom:1px solid var(--dsw-alias-border-l1);margin-bottom:0;}",
			".smem-module-card .smem-subtabs{margin-bottom:0;}",
			".smem-modcard-head{display:flex;align-items:center;gap:8px;margin-bottom:8px;}",
			".smem-modcard-title{font-weight:600;font-size:13px;}",
			".smem-modcard-head .smem-modcard-status{margin-left:auto;color:var(--dsw-alias-label-tertiary);font-size:12px;}",
			// 2.12.0 初始记忆卡片：卡头之后是一段可滚动的提示词正文（等宽、只读、可选中）。
			// 高度取 24vh 而不是撑满：面板是设置弹窗里的一屏，正文有五十来行，摊开会把
			// 文件列表挤到看不见 —— 需要看全文的人点「展开」或直接滚这一块。
			".smem-guide{margin:0 0 12px;}",
			".smem-guide-body{display:flex;flex-direction:column;gap:8px;}",
			".smem-guide-preview{margin:0;padding:8px 10px;font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:11.5px;line-height:1.5;white-space:pre-wrap;overflow-wrap:anywhere;overflow-y:auto;overflow-x:hidden;height:24vh;min-height:150px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);}",
			".smem-guide-actions{display:flex;gap:8px;align-items:center;flex-wrap:wrap;}",
			// 关掉时的说明条：只解释「运行被停了」，不暗示设置被锁。
			".smem-modcard-off{margin:6px 0 10px;padding:7px 10px;border-radius:8px;font-size:12px;line-height:1.6;color:var(--dsw-alias-state-warn-primary);background:var(--dsw-alias-bg-layer-2);}",
			".smem-err{border:1px solid var(--dsw-alias-state-error-primary);color:var(--dsw-alias-state-error-primary);border-radius:8px;padding:6px 10px;font-size:12px;white-space:pre-wrap;overflow-wrap:anywhere;}",
			".smem-ok{color:var(--dsw-alias-state-success-primary);font-size:12px;}",
			// 空态：**唯一定义处**（2.33.1 合并）。原来有两条同名单类规则 —— 1.5.0 那条写
			// `display:flex;align-items:flex-start`，2.32.0 那条写 `text-align:center`，后者在文件里更早、
			// 单类同权重被前一条覆盖 → 实际渲染是靠左的，`text-align:center` 从来没生效过（flex 子项不吃它）。
			// 现在合成一条：多行空态（标题 + 引导按钮）竖排居中，与「空仓库引导页」的惯例一致。
			".smem-empty{border:1px solid var(--dsw-alias-border-l2);border-radius:10px;background:var(--dsw-alias-bg-layer-2);padding:22px 14px;color:var(--dsw-alias-label-secondary);font-size:12.5px;display:flex;flex-direction:column;align-items:center;gap:8px;text-align:center;}",
			".smem-tabs{display:flex;gap:20px;border-bottom:1px solid var(--dsw-alias-border-l2);margin-bottom:4px;}",
			".smem-tab{background:none;border:0;padding:8px 2px 10px;font-size:13px;font-family:inherit;color:var(--dsw-alias-label-secondary);cursor:pointer;position:relative;}",
			'.smem-tab--on{color:var(--dsw-alias-label-primary);}',
			'.smem-tab--on:after{content:"";position:absolute;left:0;right:0;bottom:-1px;height:2px;border-radius:2px 2px 0 0;background:var(--dsw-alias-label-primary);}',
			// 高度预算压到 62vh（原 70vh）：设置弹窗本身高度有限，
			// 70vh 在较矮的设置弹窗视口下会把星图底部的图例和计数挤出面板之外。
			".smem-starmap{display:flex;flex-direction:column;height:clamp(320px,55vh,620px);min-height:280px;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;overflow:hidden;}",
			// ── 「列表」视角按内容收缩（2026-12-10）──
			// 上面那条定高是给**星空**视角的：画布按容器尺寸算像素，动它等于动绘制参数，不许动。
			// 列表视角没有画布，定高只会在数据少时留一大片空白（3 条数据 → 空白占八成）。
			// 判据是 `.smap-timeline` 在不在（`13-starmap-panel.js` 只在列表视角渲染它），
			// 所以不必把视角状态往上抬一层；浏览器不支持 `:has()` 时退回原来的定高，不会坏。
			// 列表本身是 `position:absolute;inset:0`（为了在定高里自己滚），高度改 auto 之后必须
			// 回到文档流，否则父容器量不到内容高度；同时把卡的 flex 骨架松掉，高度才真的由内容决定。
			// `min-height` 留 200px 是给详情浮层用的（它 absolute 在 `.smap-wrap` 里，太矮会挤成一条）。
			// **3.1.7 加回上限**：上一轮为了「3 条也别留一大片空白」把高度改成 auto，方向对，但漏了
			// 另一半 —— 列表没有上限。500 条时页面约 20,967px，`.smap-panel`（absolute top:10/bottom:10）
			// 跟着被拉成整条列表高，点开详情几乎看不到（它铺满整页）。
			// 现在两头都管住：外框 `max-height` 封顶 55vh/620，时间线自己滚；详情浮层钉在顶部、
			// 最高只到外框内部，于是「3 条塌下去」和「80 条不炸开」同时成立。
			// `- 96px` 是给卡头与列表头留的固定高（搜索条 + 排序行），不随内容变。
			".smem-starmap:has(.smap-timeline){height:auto;max-height:clamp(320px,55vh,620px);}",
			".smem-starmap:has(.smap-timeline) .smap-card{flex:none;min-height:0;}",
			".smem-starmap:has(.smap-timeline) .smap-wrap{flex:none;min-height:200px;}",
			".smem-starmap:has(.smap-timeline) .smap-timeline{position:static;overflow-y:auto;max-height:calc(clamp(320px,55vh,620px) - 96px);}",
			".smem-starmap:has(.smap-timeline) .smap-panel{top:10px;bottom:auto;max-height:calc(100% - 36px);}",
			// ── 「自动做梦」面板 ──
			// 融入型：全部走宿主变量，控件复用已有的 chip / input / btn 语言，不另造一套。
			// **3.1.7：gap 12 → 16**。这一条在文件里**晚于** `.smem-module-card{gap:16px}`，同权重
			// 会把它覆盖掉 —— 于是「卡内节间距」出现两种值（模块卡 16、自动做梦 12），
			// 「卡套卡拍平后靠间距分组」这件事就打了折。统一到 16。
			".smem-autodream{display:flex;flex-direction:column;gap:16px;}",
			// **2026-12-10 拍平**：这一层原先自带边框 + 圆角 + 底色，而它总是长在 `.smem-module-card`
			// （同底色）里面 —— 内外两层同色、各画一圈线，屏上只剩「框套框」（外部访问一屏曾有 6 层）。
			// 现在它只是一个分组：无框、无底、无内距，节与节之间靠外层卡的 gap 分开。
			".smem-autodream-sec{display:flex;flex-direction:column;gap:9px;}",
			".smem-autodream-row{display:flex;align-items:center;gap:9px;flex-wrap:wrap;}",
			".smem-autodream-key{font-size:12px;color:var(--dsw-alias-label-secondary);flex:none;min-width:78px;}",
			/**
			 * 开关（2.29.0 重做）。
			 *
			 * ⚠️ 滑块**不许写死 `#fff`**：宿主 `--dsw-alias-brand-primary` 在深色主题下是近白
			 * `rgb(249,250,251)`，白底加白滑块 = 滑块消失，开关看起来「没打开」（2026-12-04 用户实测）。
			 *
			 * 现在轨道用宿主蓝（全页唯一彩色），滑块分两态：
			 *   关闭 = 中灰（在深轨道上看得见）
			 *   开启 = `--dsw-alias-bg-base`（深色下是深色、浅色下是白色，自动与轨道反色）
			 */
			".smem-switch{border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-3,var(--dsw-alias-bg-layer-2));border-radius:999px;width:38px;height:21px;position:relative;cursor:pointer;flex:none;padding:0;transition:background .16s ease-out,border-color .16s ease-out;}",
			'.smem-switch::after{content:"";position:absolute;top:3px;left:3px;width:13px;height:13px;border-radius:50%;background:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary));transition:left .16s ease-out,background .16s ease-out;}',
			".smem-switch:hover:not(:disabled){border-color:var(--dsw-alias-border-l3);}",
			'.smem-switch[data-on="1"]{border-color:var(--dsw-static-blue-450);background:var(--dsw-static-blue-450);}',
			'.smem-switch[data-on="1"]::after{left:calc(100% - 16px);background:var(--dsw-alias-bg-base);}',
			".smem-switch:disabled{opacity:.45;cursor:not-allowed;}",
			".smem-num{width:66px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-base);color:inherit;padding:4px 8px;font-size:12px;font-family:inherit;outline:none;}",
			".smem-num:focus{border-color:var(--dsw-alias-brand-primary);}",
			".smem-status{font-size:12px;color:var(--dsw-alias-label-secondary);}",
			".smem-autodream-note{font-size:11.5px;color:var(--dsw-alias-label-secondary);line-height:1.5;}",
			// 2.7.1（Q04）：上限设置的诊断清单 —— 逐条列宿主的原话，缩进浅一点、行距紧一点。
			".smem-diag-list{margin:4px 0 4px 16px;padding:0;font-size:11.5px;line-height:1.6;color:var(--dsw-alias-label-secondary);}",
			// 2.8.0（子槽）：第三方向 settings.memory.starmap 注入的视图挂在这里，空的时候不占位置。
			".smem-extra-slot{margin-top:14px;padding-top:12px;border-top:0.5px solid var(--dsw-alias-border-l2);}",
			".smem-autodream-list{display:flex;flex-direction:column;gap:6px;}",
			".smem-report{border:1px solid var(--dsw-alias-border-l1);border-radius:8px;padding:6px 9px;font-size:12px;cursor:pointer;background:transparent;color:inherit;text-align:left;font-family:inherit;}",
			".smem-report:hover{border-color:var(--dsw-alias-border-l2);}",
			'.smem-report[data-on="1"]{border-color:var(--dsw-alias-brand-primary);}',
			".smem-report-pre{max-height:320px;overflow:auto;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;padding:10px 12px;background:var(--dsw-alias-bg-layer-2);font-size:12px;white-space:pre-wrap;overflow-wrap:anywhere;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;line-height:1.6;}",
			".smem-autodream-adv>summary{cursor:pointer;font-size:12px;color:var(--dsw-alias-label-secondary);}",
			".smem-autodream-adv>div{display:flex;flex-direction:column;gap:8px;padding-top:9px;}",
			// ── 回滚点区 / 整理声明区 ──
			// 新元素一律 .smem-ad-* 前缀，不动主题外的全局样式（契约第六节第 6 条）。
			".smem-ad-select{flex:1;min-width:190px;}",
			".smem-ad-err{color:var(--dsw-alias-state-error-primary);}",
			".smem-ad-wrap{display:flex;flex-direction:column;gap:6px;}",
			".smem-ad-snap{display:flex;align-items:center;gap:8px;flex-wrap:wrap;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;padding:6px 9px;font-size:12px;}",
			".smem-ad-main{flex:1;min-width:140px;overflow-wrap:anywhere;}",
			".smem-ad-sub{color:var(--dsw-alias-label-secondary);font-size:11.5px;overflow-wrap:anywhere;}",
			".smem-ad-badge{display:inline-flex;align-items:center;font-size:11px;color:var(--dsw-alias-label-secondary);border:1px solid var(--dsw-alias-border-l1);border-radius:6px;padding:0 5px;white-space:nowrap;}",
			".smem-ad-badge--warn{color:var(--dsw-alias-state-warn-primary);border-color:var(--dsw-alias-state-warn-primary);}",
			".smem-ad-badge--legacy{opacity:.78;}",
			".smem-ad-rb{font-size:12px;line-height:1.5;overflow-wrap:anywhere;}",
			".smem-ad-run{display:flex;align-items:center;gap:8px;flex-wrap:wrap;width:100%;box-sizing:border-box;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;padding:6px 9px;background:transparent;color:inherit;text-align:left;font-family:inherit;font-size:12px;cursor:pointer;}",
			".smem-ad-run:hover{border-color:var(--dsw-alias-border-l2);}",
			'.smem-ad-run[data-on="1"]{border-color:var(--dsw-alias-brand-primary);}',
			".smem-ad-md{max-height:360px;overflow:auto;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;padding:10px 12px;background:var(--dsw-alias-bg-layer-2);font-size:12px;white-space:pre-wrap;overflow-wrap:anywhere;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;line-height:1.6;}",
			// ── 注入参数 / 保留名名单（自动做梦 tab）──
			".smem-ad-warn{color:var(--dsw-alias-state-warn-primary);}",
			".smem-chip--fixed{opacity:.72;cursor:default;}",
			".smem-chip-x{border:0;background:transparent;color:inherit;cursor:pointer;font-size:11px;font-family:inherit;padding:0 0 0 5px;}",
			// ── 更新提示（有新版本才出现的一条窄横幅）──
			".smem-update{display:flex;align-items:center;gap:10px;flex-wrap:wrap;border:1px solid var(--dsw-alias-brand-primary);border-radius:8px;padding:6px 10px;font-size:12px;background:var(--dsw-alias-bg-layer-1);}",
			".smem-update-link{color:var(--dsw-alias-brand-primary);text-decoration:underline;}",
			".smem-update-x{margin-left:auto;border:0;background:transparent;color:inherit;cursor:pointer;font-size:14px;line-height:1;padding:0 2px;}",
			// ── 1.5.1：筛选汇总行（有筛选才出现）──
			".smem-filter-summary{width:100%;display:flex;align-items:center;flex-wrap:wrap;gap:6px;font-size:12px;color:var(--dsw-alias-label-secondary);}",
			".smem-sum-item{display:inline-flex;align-items:center;gap:2px;border:1px solid var(--dsw-alias-border-l1);border-radius:999px;padding:1px 8px;}",
			".smem-sum-x{border:0;background:transparent;color:inherit;cursor:pointer;font-size:12px;line-height:1;padding:0 0 0 2px;}",
			".smem-sum-clear{border:0;background:transparent;color:var(--dsw-alias-brand-primary);font-size:12px;font-family:inherit;cursor:pointer;padding:2px 4px;}",
			// ── 1.5.0：动作分组 / 长文 clamp / 空态骨架 / 窄窗口 ──
			".smem-actions-sep{width:1px;height:16px;background:var(--dsw-alias-border-l2);margin:0 2px;align-self:center;}",
			".smem-clamp-2{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;cursor:pointer;}",
			".smem-clamp-2--open{-webkit-line-clamp:unset;display:block;}",
			".smem-skeleton{display:flex;flex-direction:column;gap:10px;padding:6px 0;}",
			".smem-skeleton-row{height:44px;border-radius:8px;background:var(--dsw-alias-bg-layer-2);opacity:.55;}",
			// （`.smem-empty` 的定义在上面 1.5.0 那一组里，2.33.1 已合并为唯一一条，此处不再重复声明。）
			".smem-tabs-sep{width:1px;align-self:stretch;margin:6px 2px;background:var(--dsw-alias-border-l2);}",
			// ── 切页签的进场动画（2.5.0，D39）──────────────────────────────────────
			// 只在**换页签**时播一次：`.smem-view` 带 key={tab}，换页签＝换 key＝换 DOM 节点，
			// CSS 动画自然重播；同一页签内的任何 setState 都复用同一个节点，不会重播。
			// 所以这里不需要「记住上一个 tab」的 JS 状态 —— 让 DOM 节点身份来回答这个问题。
			// 首次打开也播一次：在用户看来那就是切了一页（D39）。
			"@keyframes smem-enter{from{opacity:0;transform:translateY(4px);}to{opacity:1;transform:none;}}",
			"@keyframes smem-under{from{transform:scaleX(.35);opacity:0;}to{transform:scaleX(1);opacity:1;}}",
			".smem-view{animation:smem-enter 160ms cubic-bezier(.2,0,0,1);}",
			".smem-tab--on:after{animation:smem-under 160ms cubic-bezier(.2,0,0,1);}",
			"@media (prefers-reduced-motion:reduce){.smem-view{animation:none;}.smem-tab--on:after{animation:none;}}",
			// 窄窗口（≤420px）：头部带与筛选条各让一行，卡片动作允许换行、分隔符隐藏。
			"@media (max-width:420px){.smem-root{gap:10px;}.smem-head{gap:6px;}.smem-head-actions{flex-wrap:wrap;}.smem-card-title{min-width:0;word-break:break-word;}.smem-actions{flex-wrap:wrap;}.smem-actions-sep{display:none;}.smem-num{width:56px;}.smem-search{min-width:100px;}}",
			// ── 1.8.0：侧栏入口（设置开关 + 中央主区整页）──
			".smem-check{display:flex;align-items:center;gap:7px;font-size:12.5px;cursor:pointer;user-select:none;}",
			".smem-check input{margin:0;cursor:pointer;accent-color:var(--dsw-alias-brand-primary);}",
			".smem-page{display:flex;flex-direction:column;gap:10px;padding:14px 16px 18px;box-sizing:border-box;min-height:0;overflow:auto;}",
			".smem-page-top{display:flex;align-items:center;}",
			".smem-page-back{display:inline-flex;align-items:center;gap:5px;border:0;background:transparent;color:var(--dsw-alias-label-secondary);font-family:inherit;font-size:12.5px;line-height:1.4;padding:3px 6px 3px 2px;border-radius:6px;cursor:pointer;}",
			".smem-page-back:hover{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-2);}",
			// ── 1.8.2 / 2.7.0：插件详情页的「界面入口」折叠行 ──
			// 融入宿主插件页：标题 13px/600、说明 12px 次要色，圆角与分隔线只用宿主 token。
			// 2.7.0 起默认收起：收起时只露标题 + 当前状态，展开才是三选一。
			".smem-plugin-card{display:flex;flex-direction:column;gap:8px;border:1px solid var(--dsw-alias-border-l2);border-radius:10px;padding:12px 14px;background:var(--dsw-alias-bg-layer-1);box-sizing:border-box;}",
			".smem-entry-summary{display:flex;align-items:center;gap:8px;width:100%;border:0;background:transparent;padding:0;margin:0;font-family:inherit;text-align:left;cursor:pointer;color:inherit;}",
			".smem-entry-summary:hover .smem-plugin-card-title{color:var(--dsw-alias-brand-primary);}",
			".smem-entry-summary:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:3px;border-radius:6px;}",
			".smem-entry-chevron{flex:none;margin-left:auto;color:var(--dsw-alias-label-tertiary);transition:transform 180ms cubic-bezier(.2,0,0,1);}",
			".smem-entry-body{display:flex;flex-direction:column;gap:8px;padding-top:2px;}",
			".smem-entry-opts{display:flex;flex-direction:column;gap:6px;}",
			".smem-entry-opt{font-size:12.5px;line-height:1.5;padding:1px 0;}",
			".smem-entry-opt input:disabled{cursor:not-allowed;opacity:.55;}",
			".smem-plugin-card-title{font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary);line-height:1.4;}",
			".smem-plugin-card-status{font-size:12px;color:var(--dsw-alias-label-secondary);line-height:1.4;}",
			".smem-plugin-card-note{font-size:12px;line-height:1.55;color:var(--dsw-alias-label-secondary);}",
			".smem-plugin-card-err{font-size:12px;line-height:1.5;color:var(--dsw-alias-state-error-primary);overflow-wrap:anywhere;}",
			// ── 底部一行仓库链接（引流，不抢视线）──
			// ── 「点个★star」（2.16.0）：一枚灰字链接，hover 才展开那句实话 ──
			// 位置从「右下角常驻角标」搬到「头部状态徽标之后」（2026-11-22）。挪的理由不是
			// 「太不显眼」——2.5.0 已经按那句话抬过一轮透明度与底色，再抬就是贴脸了。
			// 真正的问题是**它不在用户做决定的位置上**：记忆面板是来干活的地方，
			// 角落那枚小字得靠运气才被看见。现在它跟体检/冲突徽标排在同一行 —— 一开面板就在。
			// **2026-12-10 降级成纯文字链接**：去掉了 1px 边框与内距（`padding:0`）。
			// 上一轮为了「跟徽标排在一起要规整」把它做成了徽标同款几何，结果头部一行里出现了
			// 四种形状混读（无框计数 / 灰框徽标 / 红框徽标 / 带框的链接），最像徽标的那枚反而是动作。
			// 现在它只靠 ★ 那点琥珀色被看见 —— 状态是框、动作是按钮、这枚是字。
			// **3.1.7 又把细边框还回来**（用户拍板，2026-12-10）：无框版本在一行徽标里显得「飘」，
			// 像漏了样式的一串裸字。所以恢复 `1px + radius 6 + padding 0 6px`，但**不加底色** ——
			// 它跟徽标的区别靠「没有填充」维持，形状上不再无依无据。hover / 焦点时边框转琥珀，
			// 与 ★ 同色，于是「变热」这件事是整枚一起发生的。
			".smem-star-cta{display:inline-flex;align-items:center;gap:2px;position:relative;color:var(--dsw-alias-label-secondary);font-size:11px;line-height:18px;text-decoration:none;white-space:nowrap;border:1px solid var(--dsw-alias-border-l1);border-radius:6px;padding:0 6px;transition:color .16s,border-color .16s;}",
			// **3.1.7：hover 与 focus-visible 拆成两条**。上一轮同一条里写了 `outline:none`，
			// 键盘焦点于是只剩颜色变化（灰 → 琥珀），在浅色主题下几乎看不出「现在焦点在哪」。
			// hover 仍然不要 outline（鼠标用户不需要额外的环）；focus-visible 补一个宿主蓝的实心环，
			// 叠在细边框之外（outline-offset:2px），两种提示互不抹掉。
			".smem-star-cta:hover{color:var(--dsw-alias-state-warn-primary);border-color:var(--dsw-alias-state-warn-primary);outline:none;}",
			".smem-star-cta:focus-visible{color:var(--dsw-alias-state-warn-primary);border-color:var(--dsw-alias-state-warn-primary);outline:2px solid var(--dsw-alias-border-selected);outline-offset:2px;}",
			// ★ 常驻琥珀色：整串灰字里唯一的颜色。**这就是「存在感」的来源** ——
			// 就这一枚字靠颜色（链接那圈细边框只负责「别飘」，不承担存在感）。
			".smem-star-glyph{color:var(--dsw-alias-state-warn-primary);font-size:13px;line-height:1;}",
			// 浮窗朝**下**展开：链接在面板最上面一行，朝上会被面板边缘裁掉。
			// z-index 要高过列表（列表里有自己的 sticky 头）。
			// **3.1.7：不再 nowrap**。这句实话是整串中文里最长的一条，`white-space:nowrap` +
			// `left:0` 的绝对定位在 320/420px 下会越界 29–34px（把整个文档横向撑出滚动条）。
			// 改成限宽 + 允许折行：宽屏照样一行，窄屏在自己的宽度内换行。
			// ⚠️ 只写 `max-width` + `white-space:normal` **不够**：这个浮层的包含块是
			// `.smem-star-cta`（position:relative，宽仅 68px），绝对定位盒子的 shrink-to-fit
			// 可用宽度就是那 68px —— 一旦允许折行，它会缩成「4 字一列」（2026-12-10 截图实测）。
			// `width:max-content` 把宽度钉回内容宽（实测 150px），于是 normal 只在内容真超过
			// `max-width` 时才起作用，与「限宽防溢出」的原意一致。
			".smem-star-tip{position:absolute;top:calc(100% + 6px);left:0;z-index:30;padding:5px 9px;border:.5px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-3);color:var(--dsw-alias-label-primary);font-size:12px;line-height:17px;width:max-content;max-width:min(320px,calc(100vw - 24px));white-space:normal;box-shadow:0 6px 18px rgba(0,0,0,.22);opacity:0;pointer-events:none;transition:opacity .16s;}",
			".smem-star-cta:hover .smem-star-tip,.smem-star-cta:focus-visible .smem-star-tip{opacity:1;}",
			// **3.1.7：≤480px 干脆不显示浮层**。限宽 + 折行已经能不出横向滚动条，
			// 但窄屏上这枚浮层会盖住头部整行 —— 一句话的收益不值这个代价。
			// 链接本身照常可点、`aria-label` 仍在（读屏用户照样知道它指向哪），只是不再弹视觉提示。
			"@media (max-width:480px){.smem-star-tip{display:none;}}",
			"@media (prefers-reduced-motion:reduce){.smem-star-cta,.smem-star-tip{transition:none;}}",
			// 插件详情页那枚（2.16.0）：整张卡底部靠右，和折叠行一起常显。
			".smem-plugin-card-star{margin:2px 0 0;display:flex;justify-content:flex-end;}",
			// ── 冲突页签（2.0.0 矛盾检测）──
			// 一屏里要同时看「两份正文对照 + 动作 + 后果」，所以独立成套类名，不复用文件卡片：
			// 文件卡片的灰系 / 动作语义是「这条记忆怎么处置」，裁决是另一件事，混用会让
			// 「标失效」看起来像在编辑记忆本身。
			".smem-conf{display:flex;flex-direction:column;gap:8px;}",
			".smem-conf-list{display:flex;flex-direction:column;gap:10px;}",
			".smem-conf-item{border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-1);padding:9px 11px;display:flex;flex-direction:column;gap:6px;}",
			".smem-conf-head{display:flex;align-items:center;gap:6px;flex-wrap:wrap;}",
			".smem-conf-id{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11.5px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere;}",
			".smem-conf-files{display:flex;align-items:center;gap:6px;flex-wrap:wrap;}",
			".smem-conf-file{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;max-width:100%;overflow-wrap:anywhere;white-space:normal;text-align:left;}",
			".smem-conf-arrow{color:var(--dsw-alias-label-secondary);}",
			".smem-conf-acts{display:flex;gap:6px;flex-wrap:wrap;align-items:center;}",
			// 两份正文并排对照：窄窗口自动堆成一列（grid auto-fit，不用媒体查询）。
			".smem-conf-bodies{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:8px;}",
			".smem-conf-body{border:1px solid var(--dsw-alias-border-l1);border-radius:8px;padding:7px 9px;display:flex;flex-direction:column;gap:4px;min-width:0;}",
			".smem-conf-label{font-size:11.5px;font-weight:600;color:var(--dsw-alias-label-secondary);}",
			".smem-conf-pre{margin:0;max-height:220px;overflow:auto;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11.5px;line-height:1.55;white-space:pre-wrap;overflow-wrap:anywhere;color:var(--dsw-alias-label-primary);}",
			".smem-conf-warn{font-size:11.5px;color:var(--dsw-alias-state-warn-primary);}",

			// ── 2.11.0 待办清单看板（右侧栏页签）──────────────────────────
			// 宿主把页签正文放进一个 `overflow:hidden` 的固定高度盒子里（实测 797px），
			// 正文自己不设高度就会长到内容高（1924px）然后被裁掉 —— 手指够不到下面。
			// 所以根节点必须**自己吃满高度并滚**，不能指望宿主代滚。
			".smem-todo{height:100%;max-height:100%;min-height:0;flex:1 1 auto;box-sizing:border-box;overflow-y:auto;overflow-x:hidden;display:flex;flex-direction:column;gap:8px;padding:0 10px 12px;font-size:12.5px;line-height:1.55;color:var(--dsw-alias-label-primary);}",
			// 顶部统计条吸顶：滚到第 20 条时仍然知道总数。
			// ⚠️ 吸顶底色用 `--dsw-alias-bg-layer-1`，**不是** `--dsw-alias-bg-l1`：后者宿主从未定义过
			// （宿主的 bg 族只有 base / layer-1..3 / mask-* / overlay / skeleton 等）。写错的声明会
			// 静默失效 → 计算值回落 transparent + backdrop-filter 模糊 → 正文从吸顶条后面穿过去（2.33.1 修）。
			".smem-todo-head{position:sticky;top:0;z-index:2;display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:11.5px;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-layer-1);backdrop-filter:blur(8px);padding:10px 0 8px;border-bottom:1px solid var(--dsw-alias-border-l1);}",
			".smem-todo-stat{font-variant-numeric:tabular-nums;}",
			".smem-todo-head > span[data-spring]{flex:1;}",
			// `.smem-todo-mini` 只负责**字号与手型**，不负责「去掉按钮外观」。
			// 原来它自带 `background:none;border:0;padding:0`，而它在文件里的位置**晚于** `.smem-btn-primary`
			// 且同为单类权重 → 待办卡里的「保存」主按钮背景/边框/内距被整条抹掉，退化成一行文字（2.33.1 修）。
			// 「无框文字按钮」的语义收进 `.smem-link`（下面那条），有框的按钮继续由 `.smem-btn*` 管。
			".smem-todo-mini{font-size:11.5px;cursor:pointer;}",
			".smem-todo-mini:disabled{opacity:.45;cursor:default;}",
			// `.smem-link`：无框文字按钮（4 处引用：更多/收起、编辑、删除）。**之前根本没有定义**，
			// 全靠 `.smem-todo-mini` 里那串 reset 撑着；reset 一收窄就必须把它补上，否则那些按钮会变回带框的默认按钮。
			".smem-link{background:none;border:0;padding:0;color:var(--dsw-alias-brand-primary);font-family:inherit;cursor:pointer;text-align:left;}",
			".smem-link:hover:not(:disabled){text-decoration:underline;}",
			".smem-link:disabled{opacity:.45;cursor:default;text-decoration:none;}",
			".smem-todo-groups{display:flex;flex-direction:column;gap:10px;}",
			".smem-todo-search-row{display:flex;align-items:center;gap:8px;padding:0 0 2px;}",
			".smem-todo-search{flex:1;min-width:0;font-size:12px;}",
			".smem-todo-group{border:1px solid var(--dsw-alias-border-l1);border-radius:10px;padding:8px 9px;display:flex;flex-direction:column;gap:6px;flex:0 0 auto;}",
			// 待删除块整块走红色系：它是**队列**不是结论，看得见的红提醒「这些该搬走了」。
			// ⚠️ 宿主的危险色叫 `--dsw-alias-state-**error**-primary`，没有 `state-danger-primary`
			// （宿主 state 族：business / done / error / idle / success / warn，无 danger）。
			// 写错的名字不会报错，只会让整条声明失效 → 「待删除块」的红边框 / 红标题 / 红按钮静默全灰（2.33.1 修）。
			".smem-todo-group-done{border-color:var(--dsw-alias-state-error-primary);}",
			".smem-todo-group-done .smem-todo-group-title{color:var(--dsw-alias-state-error-primary);}",
			// 2.11.1：标题行改成「行」—— 右侧要放「清空全部」，按钮不能套按钮。
			".smem-todo-group-head{display:flex;align-items:center;gap:6px;width:100%;min-width:0;}",
			".smem-todo-group-toggle{flex:1;min-width:0;display:flex;align-items:center;gap:6px;background:none;border:0;padding:0;cursor:pointer;color:inherit;text-align:left;}",
			".smem-todo-del{color:var(--dsw-alias-state-error-primary);}",
			".smem-todo-chev{color:var(--dsw-alias-label-secondary);font-size:10px;width:10px;}",
			".smem-todo-group-title{font-weight:600;flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}",
			".smem-todo-count{font-size:11px;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-secondary);}",
			// 顶部统计条右侧的图标按钮（撤销 / 重做）：无边框、跟文字同色、栈空时半透明。
			".smem-todo-icon-btn{display:inline-flex;align-items:center;justify-content:center;width:22px;height:20px;padding:0;border:0;border-radius:6px;background:none;color:currentColor;cursor:pointer;}",
			".smem-todo-icon-btn:hover:not(:disabled){background:var(--dsw-alias-bg-layer-2);}",
			".smem-todo-icon-btn:disabled{opacity:.35;cursor:default;}",
			".smem-todo-list{display:flex;flex-direction:column;gap:6px;}",
			".smem-todo-item{display:flex;gap:8px;align-items:flex-start;border-radius:8px;padding:4px 2px;}",
			".smem-todo-item:hover{background:var(--dsw-alias-bg-layer-2);}",
			".smem-todo-box{flex:0 0 auto;width:16px;height:16px;margin-top:1px;border-radius:5px;border:1px solid var(--dsw-alias-border-l2);background:transparent;color:transparent;font-size:11px;line-height:1;display:flex;align-items:center;justify-content:center;cursor:pointer;padding:0;}",
			// ⚠️ 勾选态的字色必须走 `--dsw-alias-label-primary-foreground`，**不许写死 `#fff`**。
			// `--dsw-alias-brand-primary` 是**反色语义**：浅色主题 = 近黑 rgb(15,17,21)，深色主题 = 近白
			// rgb(249,250,251)。写死白字 → 深色下白底白勾，对比 1.02:1，`✓` 完全消失，勾选框看起来
			// 永远未勾选。这与 2.29.0 修的 `.smem-switch` 白底白滑块是同一个根因（那次只清了开关）。
			// `label-primary-foreground` 在深色下是近黑、浅色下是白，自动与 brand 反色 —— 就是为这个场景定义的。
			".smem-todo-box-on{background:var(--dsw-alias-brand-primary);border-color:transparent;color:var(--dsw-alias-label-primary-foreground);}",
			".smem-todo-body{min-width:0;flex:1;display:flex;flex-direction:column;gap:2px;}",
			".smem-todo-title{font-weight:600;overflow-wrap:anywhere;}",
			".smem-todo-text{color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere;white-space:pre-wrap;}",
			".smem-todo-ref{border-radius:4px;padding:0 3px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);font-size:11.5px;}",
			".smem-todo-code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11.5px;border-radius:4px;padding:0 3px;background:var(--dsw-alias-bg-layer-2);}",
			".smem-todo-item-done .smem-todo-title{text-decoration:line-through;opacity:.6;}",
			".smem-todo-item-done .smem-todo-text{opacity:.6;}",
			".smem-todo-actions{display:flex;gap:10px;align-items:center;flex-wrap:wrap;}",
			".smem-todo-edit{width:100%;resize:vertical;font-size:12px;}",
			".smem-todo-add{padding-top:2px;}",
			".smem-todo-add-input{width:100%;font-size:12px;}",
			".smem-todo-empty{font-size:11.5px;color:var(--dsw-alias-label-secondary);padding:4px 0;}",
			// 2.15.0：筛选 + 撤销步数那一行；步数选择器要窄，别把右栏撑开。
			".smem-todo-tools{display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding:0 0 2px;}",
			".smem-todo-tools > span[data-spring]{flex:1;}",
			".smem-todo-filter{border:1px solid transparent;border-radius:6px;padding:1px 6px;}",
			".smem-todo-filter-on{border-color:var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);}",
			".smem-todo-depth{display:inline-flex;align-items:center;gap:4px;font-size:11.5px;color:var(--dsw-alias-label-secondary);}",
			".smem-todo-depth-select{width:auto;padding:0 2px;font-size:11.5px;}",
			// 「搬进流水」是待删除块的主动作（清空是丢弃、这条是留档），给品牌色。
			".smem-todo-archive{font-weight:600;}",
			// 2.15.10：页签标题里的图标与文字垂直对齐。
			".smem-todo-tab-title{display:inline-flex;align-items:center;gap:5px;}",
			// 2.15.5：确认条独占一行，与「搬进流水」那颗按钮不在同一位置（双击打不到它）。
			".smem-todo-confirm{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:6px 0 2px;border-top:1px dashed var(--dsw-alias-border-l1);}",
			".smem-todo-confirm .smem-todo-archive{color:var(--dsw-alias-state-error-primary);}",
			// 检查点聚合块：只读、来源是别的文件 —— 用虚线边框和正文色区分开。
			".smem-todo-group-cp{border-style:dashed;}",
			".smem-todo-cp-task{display:flex;flex-direction:column;gap:2px;padding:2px 0;}",
			".smem-todo-cp-head{font-size:11.5px;font-weight:600;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere;}",
			".smem-todo-cp-items{display:flex;flex-direction:column;gap:2px;}",
			".smem-todo-cp-item{font-size:12px;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere;padding-left:8px;border-left:2px solid var(--dsw-alias-border-l2);}",
			".smem-todo-cp-note{font-size:11px;color:var(--dsw-alias-label-secondary);}",
			".smem-todo-done-state{display:flex;flex-direction:column;gap:6px;padding:16px 12px;}",
			".smem-todo-done-title{font-weight:600;}",
			// 2.25.0：「外部访问」逐条勾选清单 —— 只是一个带边框的滚动列表，
			// 勾上的行用左侧强调条区分（不整行换底色，长列表里那样太吵）。
			".smem-ext-list{display:flex;flex-direction:column;gap:2px;max-height:260px;overflow:auto;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;padding:6px 8px;}",
			".smem-ext-row{display:flex;align-items:center;gap:8px;padding:5px 6px;border-radius:6px;border-left:2px solid transparent;cursor:pointer;font-size:12.5px;transition:background-color var(--smem-dur-fast) var(--smem-ease),border-color var(--smem-dur-fast) var(--smem-ease);}",
			".smem-ext-row:hover{background:var(--dsw-alias-interactive-bg-hover,var(--dsw-alias-bg-layer-2));}",
			'.smem-ext-row--on{border-left-color:var(--dsw-alias-brand-primary);}',
			".smem-ext-name{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere;}",
			// 2.26.0「外部来件」：一条提交一块，动作按钮靠右；徽标用颜色区分「可批准 / 需人工 / 冲突」。
			'.smem-intake-list{display:flex;flex-direction:column;gap:8px;}',
			'.smem-intake-row{display:flex;flex-direction:column;gap:4px;padding:8px 10px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;}',
			'.smem-intake-line{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:12px;}',
			'.smem-intake-src{font-weight:600;color:var(--dsw-alias-label-primary);}',
			'.smem-intake-name{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere;}',
			'.smem-intake-badge{border:1px solid var(--dsw-alias-border-l2);border-radius:999px;padding:1px 8px;font-size:11px;color:var(--dsw-alias-label-secondary);}',
			'.smem-intake-badge--create{border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-brand-primary);}',
			'.smem-intake-badge--conflict{border-color:var(--dsw-static-red-600);color:var(--dsw-static-red-600);}',
			'.smem-intake-why{font-size:11.5px;color:var(--dsw-alias-label-secondary);}',
			'.smem-intake-excerpt{font-size:12px;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere;}',
			'.smem-intake-actions{display:flex;gap:6px;flex-wrap:wrap;margin-top:2px;}',
			'.smem-intake-reports{display:flex;flex-direction:column;gap:8px;margin-top:8px;}',
			'.smem-intake-report{margin:0;padding:8px;border-radius:6px;background:var(--dsw-alias-bg-layer-2,transparent);font-size:11.5px;white-space:pre-wrap;overflow-wrap:anywhere;max-height:220px;overflow:auto;}',
		].join("\n");
