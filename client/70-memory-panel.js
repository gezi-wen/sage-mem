		/**
		 * 渲染 `settings.memory.starmap` 子槽（2.8.0）。
		 *
		 * 1.8.0 起这个子槽就**只声明不渲染**（`Section` 从没调过 `renderSlot`）：
		 * 第三方按契约往里面注入视图，一个像素都不会出现。接上之后：
		 *   - `renderSlot` 是宿主经 props 传进来的（声明了 children 才有），旧外壳可能没有 → 判类型；
		 *   - 返回 null / false 表示没有占用者 —— 此时**不占版面**（空 div 也会破坏间距）；
		 *   - 出任何异常都吞掉：这是个可选面，绝不能让第三方把整个设置页拖垮。
		 * ⚠️ 连带后果（2.7.0 的入口三选一带来的）：「只显示侧栏」会把设置页 section 注销，
		 * 于是注入到这里的内容也跟着消失 —— 所以那一档的文案里点明了一句（`entry.sidebarHidesSlot`）。
		 */
		function renderMemoryExtraSlot(props) {
			if (!props || typeof props.renderSlot !== "function") return null;
			try {
				// owner 传 `{}`：官方对 root scope 的子槽就是这么调的（`renderSlot("shell.overlay", {})`、
				// `renderSlot("main", {}, …)`）—— 少传一个参数在对 scope 做检查的宿主上可能直接抛。
				const node = props.renderSlot("settings.memory.starmap", {});
				if (node === null || node === undefined || node === false) return null;
				return h("div", { className: "smem-extra-slot", key: "extra-slot" }, node);
			} catch (e) {
				return null;
			}
		}

		function Section(props) {
			// 走 stableRemote：真实宿主里 `ctx.get()` 每次返回新对象（issue #3 的成因）。
			// 这个面板的 effect 依赖是 `[]`、暂时不会爆，但引用稳定是**所有**面板的共同前提。
			const remote = stableRemote(props.ctx, "remote.memory");
			const sItems = react.useState([]);
			const items = sItems[0], setItems = sItems[1];
			const sLoading = react.useState(false);
			const loading = sLoading[0], setLoading = sLoading[1];
			const sError = react.useState(null);
			const error = sError[0], setError = sError[1];
			const sNotice = react.useState("");
			const notice = sNotice[0], setNotice = sNotice[1];
			const sQuery = react.useState("");
			const sTagOpen = react.useState(false);
			const tagOpen = sTagOpen[0], setTagOpen = sTagOpen[1];
			const query = sQuery[0], setQuery = sQuery[1];
			const sExpanded = react.useState({});
			const expanded = sExpanded[0], setExpanded = sExpanded[1];
			// Q16：卡片「展开 / 收起」是业务回调（FilesView 只上报点了哪张卡）。
			// 必须走**函数式** setState：事件里捕获的 expanded 可能是上一帧快照，
			// 直接 Object.assign({}, expanded, …) 会把连续点击的上一笔改动覆盖掉。
			function onToggleExpanded(file) {
				setExpanded(function (prev) { return mergeExpanded(prev, file); });
			}
			const sDeleting = react.useState(null);
			const deleting = sDeleting[0], setDeleting = sDeleting[1];
			// 2.21.0：确认删除时把「列表上看到的那一版」存下来。不能在请求时现取 ——
			// 弹框期间列表可能刷新，现取会把守卫悄悄升级成新版本，等于没守。
			const sDeleteRevision = react.useState(null);
			const deleteRevision = sDeleteRevision[0], setDeleteRevision = sDeleteRevision[1];
			const sFormOpen = react.useState(false);
			const formOpen = sFormOpen[0], setFormOpen = sFormOpen[1];
			const sEditingFile = react.useState(null);
			const editingFile = sEditingFile[0], setEditingFile = sEditingFile[1];
			const sFormType = react.useState("feedback");
			const formType = sFormType[0], setFormType = sFormType[1];
			const sFormName = react.useState("");
			const formName = sFormName[0], setFormName = sFormName[1];
			const sFormDesc = react.useState("");
			const formDesc = sFormDesc[0], setFormDesc = sFormDesc[1];
			const sFormBody = react.useState("");
			const formBody = sFormBody[0], setFormBody = sFormBody[1];
			const sFormTags = react.useState("");
			const formTags = sFormTags[0], setFormTags = sFormTags[1];
			// 筛选：空数组 = 不筛。类型与标签各自组内 OR、两组之间 AND，再与搜索框 AND。
			const sTypeFilter = react.useState([]);
			const typeFilter = sTypeFilter[0], setTypeFilter = sTypeFilter[1];
			const sTagFilter = react.useState([]);
			const tagFilter = sTagFilter[0], setTagFilter = sTagFilter[1];
			function toggleIn(setter, value) {
				setter(function (cur) {
					return cur.indexOf(value) >= 0
						? cur.filter(function (x) { return x !== value; })
						: cur.concat([value]);
				});
			}
			// 打开编辑时的原 frontmatter 原文（null = 该文件没有 frontmatter）
			const sFormFm = react.useState(null);
			const formFm = sFormFm[0], setFormFm = sFormFm[1];
			// 打开时展示给用户的类型（判断他是否真的改过类型）
			const sFormBaseType = react.useState("");
			const formBaseType = sFormBaseType[0], setFormBaseType = sFormBaseType[1];
			// 2.1.2（Q02）：打开编辑时读到的**版本**（readFile 的 revision）。保存时原样带回；
			// 宿主发现盘上已变就回 stale_revision，编辑框与草稿原地保留，绝不自动重试覆盖。
			const sFormRevision = react.useState(null);
			const formRevision = sFormRevision[0], setFormRevision = sFormRevision[1];
			const sBusy = react.useState(false);
			const busy = sBusy[0], setBusy = sBusy[1];
			const sOk = react.useState(false);
			const dirOk = sOk[0], setDirOk = sOk[1];
			const sTab = react.useState("files");
			const tab = sTab[0], setTab = sTab[1];
			// ── 档案馆（v0.9.0）──
			// 归档不是「另一个视图」，而是和类型 / 标签并列的**筛选维度**：
			// 状态（全部 / 活动中 / 已归档）。三组筛选组内 OR、组间 AND，再与搜索框 AND。
			// 界面改版（2026-12-18）：默认看「活动中」——日常读的是正在参与检索与星图的记忆；
			// 「已归档」「全部」都在同一排、随时一点。清空/撤掉状态筛选时回到这个默认值（不是 all）。
			const sStatus = react.useState("active");
			const statusFilter = sStatus[0], setStatusFilter = sStatus[1];
			const sArchive = react.useState([]);
			const archiveItems = sArchive[0], setArchiveItems = sArchive[1];
			const sArchiving = react.useState(null);
			const archiving = sArchiving[0], setArchiving = sArchiving[1];
			const sArchiveReason = react.useState("");
			const archiveReason = sArchiveReason[0], setArchiveReason = sArchiveReason[1];
			const sRestoring = react.useState(null);
			const restoring = sRestoring[0], setRestoring = sRestoring[1];
			// 「彻底删除」的二次确认：正在问哪一条（null = 没在问）。
			// 与 editing 互斥 —— 同一张卡上不能既在改又在删。
			const sArchDelete = react.useState(null);
			const archDelete = sArchDelete[0], setArchDelete = sArchDelete[1];
			// 归档文件的「原样文本」编辑器：正在编辑谁、编辑框里是什么、读/存进行中
			const sArchEdit = react.useState(null);
			const archEdit = sArchEdit[0], setArchEdit = sArchEdit[1];
			const sArchText = react.useState("");
			const archText = sArchText[0], setArchText = sArchText[1];
			// 2.1.2（Q02）：这份归档件读到的版本（保存时带回；冲突时草稿保留）
			const sArchRevision = react.useState(null);
			const archRevision = sArchRevision[0], setArchRevision = sArchRevision[1];
			const sArchLoad = react.useState(false);
			const archLoad = sArchLoad[0], setArchLoad = sArchLoad[1];
			const sArchSaving = react.useState(false);
			const archSaving = sArchSaving[0], setArchSaving = sArchSaving[1];
			// ── 工具面板（体检 / 归档候选 / 保留名原样编辑）──
			// 三个入口收进「工具 ▾」抽屉：关着时零占位，点开才占版面。
			// 面板一次只开一个（tool 状态），列表始终留在下面。
			// ⚠️ 抽屉本身不负责「可发现」——那是头部带上常显徽标的活。所以 audit / settings
			// 在面板挂载时就各拉一次（都只读）：体检有几个问题、有没有待重启项，不打开也看得见。
			const sDrawer = react.useState(false);
			const drawer = sDrawer[0], setDrawer = sDrawer[1];
			// 自动做梦的二级分段状态放在这里（不放面板内部）：头部带的「待重启生效」徽标
			// 点一下就切到自动做梦·设置那一段，需要跨组件指路。
			const sAdSeg = react.useState("run");
			const adSeg = sAdSeg[0], setAdSeg = sAdSeg[1];
			const sTool = react.useState(null);
			const tool = sTool[0], setTool = sTool[1];
			const sAudit = react.useState(null);
			const audit = sAudit[0], setAudit = sAudit[1];
			const sAuditBusy = react.useState(false);
			const auditBusy = sAuditBusy[0], setAuditBusy = sAuditBusy[1];
			// 2.6.0：复制修复提示词的回执（null = 不显示）与复制失败时的兜底模态。
			const sToast = react.useState(null);
			const toast = sToast[0], setToast = sToast[1];
			const sPromptFallback = react.useState(null);
			const promptFallback = sPromptFallback[0], setPromptFallback = sPromptFallback[1];
			// 2.12.0：初始记忆提示词「复制成功」后的提醒弹窗。状态放在 Section（根层），
			// 卡片只上报 —— `.smem-view` 的进场 transform 会让 `position:fixed` 失效。
			const sGuideNotice = react.useState(false);
			const guideNotice = sGuideNotice[0], setGuideNotice = sGuideNotice[1];
			// 更新提示：只在**确实有新版本**时才被赋值（查不到/限流/网络错都不赋值）
			const sUpdate = react.useState(null);
			const updateInfo = sUpdate[0], setUpdateInfo = sUpdate[1];
			const sCand = react.useState(null);
			const cand = sCand[0], setCand = sCand[1];
			const sCandBusy = react.useState(false);
			const candBusy = sCandBusy[0], setCandBusy = sCandBusy[1];
			const sPicked = react.useState({});
			const picked = sPicked[0], setPicked = sPicked[1];
			const sCandConfirm = react.useState(null);
			const candConfirm = sCandConfirm[0], setCandConfirm = sCandConfirm[1];
			const sSettings = react.useState(null);
			const settings = sSettings[0], setSettings = sSettings[1];
			const sRawName = react.useState(null);
			const rawName = sRawName[0], setRawName = sRawName[1];
			const sRawText = react.useState("");
			const rawText = sRawText[0], setRawText = sRawText[1];
			const sRawIsNew = react.useState(false);
			const rawIsNew = sRawIsNew[0], setRawIsNew = sRawIsNew[1];
			// 2.1.2（Q02）：这份保留名文件读到的版本；null + rawIsNew = 走 createIfAbsent 新建
			const sRawRevision = react.useState(null);
			const rawRevision = sRawRevision[0], setRawRevision = sRawRevision[1];
			const sRawBusy = react.useState(false);
			const rawBusy = sRawBusy[0], setRawBusy = sRawBusy[1];
			const sRawLoading = react.useState(false);
			const rawLoading = sRawLoading[0], setRawLoading = sRawLoading[1];
			// ── 注入调试（1.7.0）──
			// 入口**只在 SAGE_MEM_DEBUG=1 时出现**：挂载时问宿主一次（enabled 由宿主每次现读
			// 环境变量），关着就什么都不显示、抽屉里也不多一项。
			const sDbgOn = react.useState(false);
			const dbgOn = sDbgOn[0], setDbgOn = sDbgOn[1];
			const sDbg = react.useState(null);
			const dbg = sDbg[0], setDbg = sDbg[1];
			const sDbgBusy = react.useState(false);
			const dbgBusy = sDbgBusy[0], setDbgBusy = sDbgBusy[1];
			// ── 冲突页签（2.0.0 矛盾检测）──
			// 能力检测分两层：remote 整个不存在 → 页签与徽标都不出现（旧宿主）；
			// remote 在、某个动作方法缺失 → 按钮禁用并在屏上写明缺哪个接口（版本错配时
			// 绝不能变成「点了没反应」—— D25 的教训）。
			const conflictRemote = stableRemote(props.ctx, "remote.conflict");
			const conflictOk = !!(conflictRemote && typeof conflictRemote.list === "function");
			const sConf = react.useState(null);
			const conf = sConf[0], setConf = sConf[1];
			const sConfLoad = react.useState(false);
			const confLoad = sConfLoad[0], setConfLoad = sConfLoad[1];
			const sConfErr = react.useState(null);
			const confErr = sConfErr[0], setConfErr = sConfErr[1];
			// 正文按 id 缓存（只在展开时去 read）；记录一变（裁决 / 刷新）就整批丢掉。
			const sConfBodies = react.useState({});
			const confBodies = sConfBodies[0], setConfBodies = sConfBodies[1];
			const sConfExpanded = react.useState({});
			const confExpanded = sConfExpanded[0], setConfExpanded = sConfExpanded[1];
			// 危险动作的两段式确认：{id, action, file}（null = 没在问）。
			const sConfConfirm = react.useState(null);
			const confConfirm = sConfConfirm[0], setConfConfirm = sConfConfirm[1];
			const sConfBusy = react.useState(null);
			const confBusy = sConfBusy[0], setConfBusy = sConfBusy[1];
			// renderSlot：shell 会经 props 传进来（见 80-apply 的 children 声明），
			// 但本插件改用并列 tab 渲染星图，不再调用它 —— 声明保留给 shell，这里不取。

			function load() {
				setLoading(true);
				setError(null);
				remote.listFiles()
					.then(function (res) {
						if (res && typeof res === "object" && res.ok === false) {
							const msg = res.error && res.error.message ? res.error.message : t("error.remote");
							throw new Error(t("error.listFiles", { message: msg }));
						}
						const list = unwrap(res);
						setItems(Array.isArray(list) ? list : []);
						setDirOk(true);
					})
					.catch(function (e) { setError(String((e && e.message) || e)); setDirOk(false); })
					.then(function () { setLoading(false); });
				// 归档区与活动列表分开拉：归档区读不到不该拖垮活动列表。
				// 旧版宿主没有 listArchived → 界面退化成一个空档案馆，不报错。
				if (typeof remote.listArchived !== "function") return;
				Promise.resolve()
					.then(function () { return remote.listArchived(); })
					.then(function (res) {
						const d = unwrap(res);
						setArchiveItems(d && Array.isArray(d.files) ? d.files : []);
					})
					.catch(function () { setArchiveItems([]); });
			}

			react.useEffect(function () {
				load();
				// 头部带的两个徽标要有数据才立得住：体检（只读扫描）与待重启项。
				runAudit();
				loadSettings();
				// 1.7.0：只读问一次「调试开关开着吗」—— 关着时抽屉里不会多出「注入调试」。
				// 这是唯一一处为调试视图多付的调用（一次本地只读 remote，不碰磁盘）。
				loadRecallDebug();
				// 2.0.0：冲突徽标与体检徽标同一套道理 —— 不打开也知道有没有待裁决的。
				// 旧宿主没有 conflict 面时 conflictOk=false，这里一个调用都不发。
				loadConflicts();
				/**
				 * 更新检查：**静默**跑，失败一律不打扰 ——
				 * 网络不通、被 GitHub 限流、仓库还没建 release，都不该在面板上冒一条红。
				 * 只有 `updateAvailable` 为真才把结果放进 state，界面才有一条横幅。
				 */
				if (remote && typeof remote.checkUpdate === "function") {
					remote.checkUpdate()
						.then(function (r) {
							const d = unwrap(r);
							if (d && d.updateAvailable) setUpdateInfo(d);
						})
						.catch(function () { /* 查版本失败不是用户的事 */ });
				}
			}, []);

			/**
			 * 复制提示词的回执（2.6.0）：10 秒后自动收掉。
			 *
			 * 计时器挂在 `toast` 上：再复制一次只是换文本 → 依赖变 → 旧计时器清掉、重新计时。
			 * 卸载时 cleanup 清掉，不留悬挂定时器（面板关掉之后再去 setState 是纯净的噪音）。
			 */
			react.useEffect(function () {
				if (!toast) return undefined;
				const id = setTimeout(function () { setToast(null); }, 10000);
				return function () { clearTimeout(id); };
			}, [toast]);

			/**
			 * 换页签立刻收掉回执 —— 用 effect 盯 `tab`，而不是在每个 setTab 的调用点里塞
			 * `setToast(null)`：入口只会越来越多（徽标、抽屉、侧栏），漏一个就是「切了还在」。
			 */
			react.useEffect(function () { setToast(null); }, [tab]);

			/**
			 * 抽屉「点外部 / Esc 关闭」。
			 *
			 * ⚠️ 监听**只在展开时挂**（依赖 [drawer]）：关着时一个 document 监听都没有 ——
			 * 「点外部关闭」绝不能变成「点哪儿都没反应」。cleanup 里成对摘掉，不留悬挂监听。
			 * 用 click 而不是 pointerdown：宿主的弹窗里 pointerdown 可能被别的控件的拖拽吃掉。
			 * 点抽屉里的条目也一样会关（条目自己的 onClick 先把它设成 false，这里再设一次无害）。
			 */
			react.useEffect(function () {
				if (!drawer) return undefined;
				if (typeof document === "undefined" || !document.addEventListener) return undefined;
				/**
				 * ⚠️ **必须放过「抽屉内部」的点击**（2026-10-24 真机实测的 bug）。
				 *
				 * 打开抽屉的那一次点击，会在这个 effect 挂上监听之后**继续冒泡到 document**。
				 * DevTools 里记到的顺序：`DOC:工具 ▾@911408 → 弹层 ADD@911410 → REMOVE@911412`
				 * —— 弹层活了 2 毫秒就关掉自己，按钮连变色都来不及，用户看到的是
				 * 「点了完全没反应」。
				 *
				 * 为什么测试没抓到：测试点按钮是直接调 `onClick`，不经过真实的事件冒泡，
				 * 所以「同一次点击既开又关」这条路径在假环境里根本不存在。
				 *
				 * 判据用 `closest("[data-smem-drawer]")` 而不是比 DOM 引用：按钮与弹层条目
				 * 都在带这个属性的 span 里，text / svg 子节点也照样命中；也不依赖事件对象
				 * 上别的字段（测试喂一个只有 closest 的 target 就能复现）。
				 */
				function onOutside(e) {
					const t = e && e.target;
					if (t && typeof t.closest === "function" && t.closest("[data-smem-drawer]")) return;
					setDrawer(false);
				}
				function onKey(e) { if (e && (e.key === "Escape" || e.keyCode === 27)) setDrawer(false); }
				document.addEventListener("click", onOutside);
				document.addEventListener("keydown", onKey);
				return function () {
					document.removeEventListener("click", onOutside);
					document.removeEventListener("keydown", onKey);
				};
			}, [drawer]);

			function closeForm() {
				setFormOpen(false); setEditingFile(null); setFormName(""); setFormDesc(""); setFormBody(""); setFormType("feedback");
				setFormFm(null); setFormBaseType(""); setFormTags("");
				setFormRevision(null);
			}

			/**
			 * 抽屉的 Esc 关闭（2.5.0，D39）。
			 *
			 * 只挂 Escape，不挂「点外部关闭」：抽屉带遮罩，遮罩自己就是 onClick={closeForm}，
			 * 再叠一个 document 级监听会在同一次点击里关两遍（tools 抽屉那次
			 * 「弹层活 2 毫秒」的 bug 就是这么来的）。Esc 是这个交互唯一的键盘出口。
			 */
			react.useEffect(function () {
				if (!formOpen) return undefined;
				function onKey(e) { if (e && (e.key === "Escape" || e.keyCode === 27)) closeForm(); }
				document.addEventListener("keydown", onKey);
				return function () { document.removeEventListener("keydown", onKey); };
			}, [formOpen]);

			/**
			 * 确认框的 Esc（2.5.0，D39）。
			 *
			 * `Confirm` 只提供壳子，键盘出口归调用方 —— 这里一处盖住本屏全部五个确认态：
			 * 归档 / 删除 / 彻底删除 / 归档候选（逐条与批量）/ 冲突裁决。五个状态互斥
			 * （同一时刻最多一个为真），所以一次 Escape 就是「全清」：清一个本来就没开的状态无害。
			 *
			 * ⚠️ 只挂 Escape，**不挂「点外部关闭」**：遮罩自己就是 `onClick={onCancel}`，
			 * 再叠一个 document 级 click 监听会在同一次点击里关两遍 —— tools 抽屉那个
			 * 「弹层活 2 毫秒」的 bug 就是这么来的。
			 */
			const confirmOpen = archiving !== null || deleting !== null || archDelete !== null ||
				candConfirm !== null || confConfirm !== null;
			react.useEffect(function () {
				if (!confirmOpen) return undefined;
				if (typeof document === "undefined" || !document.addEventListener) return undefined;
				function onKey(e) {
					if (!e || (e.key !== "Escape" && e.keyCode !== 27)) return;
					setArchiving(null); setArchiveReason("");
					setDeleting(null);
					setArchDelete(null);
					setCandConfirm(null);
					setConfConfirm(null);
				}
				document.addEventListener("keydown", onKey);
				return function () { document.removeEventListener("keydown", onKey); };
			}, [confirmOpen]);

			// 空记忆库时「建立索引骨架」写进去的引导文件。它只是给人看的起点：
			// 索引本来就是手写维护的，这里不猜用户有什么记忆、也不生成假条目。
			const INDEX_SKELETON = [
				"# 记忆索引",
				"",
				"> 这是 sage-mem 的记忆索引骨架：每条记忆一行，链接到同目录下的一个 Markdown 文件。",
				"> 索引由人（或 agent）手写维护，不是自动生成的；改写前建议先备份。",
				"",
				"## 活动记忆",
				"",
				"<!-- 一条记忆一行：「- [标题](文件名.md) — 一句话描述」 -->",
				"",
				"## 四类记忆",
				"",
				"- `user_*`：关于用户的事实与偏好",
				"- `feedback_*`：用户给的工作方式指导",
				"- `project_*`：进行中的工作与状态",
				"- `reference_*`：外部信息在哪找",
				"",
			].join("\n");

			function createIndexSkeleton() {
				setError(null);
				setNotice("");
				if (!remote || typeof remote.writeRaw !== "function") {
					setError(t("error.noRaw"));
					return;
				}
				setBusy(true);
				// 2.1.10（Q10）：只调**一个意图接口**（writeRaw 的 createIfAbsent）：
				// 服务端负责「全新安装、memory 目录还不存在」时先建父目录；
				// 已有索引 → 明确回 already_exists（逐字节不动）。绝不再「先读一次、读失败就当
				// 可以覆盖」—— 读失败也可能是权限错误，而那正是会顶掉一份真索引的路。
				// 2.1.22（issue #10）：陈旧宿主没有 create 语义，降级前先探一次存在性。
				// 探针只认「明确的 not-found」；读失败（权限 / IO）一律不降级 —— 否则会把一份
				// 读不到的真索引当成「不存在」顶掉（2.1.10 / Q10 的教训）。
				const probeIndexExists = function () {
					return probeRemoteExists(remote, "readRaw", "MEMORY.md");
				};
				writeWithFallback(remote, "writeRaw", ["MEMORY.md", INDEX_SKELETON], { create: true }, probeIndexExists).then(function (out) {
					const res = unwrap(out.result);
					setBusy(false);
					if (res && res.code === "already_exists") { setNotice(t("notice.indexExists")); return; }
					if (res && res.ok === false) { setError(res.error || t("error.skeletonFailed")); return; }
					setNotice(out.degraded ? t("notice.staleHostWrite", { file: "MEMORY.md" }) : t("notice.indexCreated"));
					load();
				}).catch(function (e) {
					setBusy(false);
					setError(String((e && e.message) || e));
				});
			}

			function openMemoryFolder() {
				setError(null);
				if (!remote || typeof remote.openMemoryDir !== "function") {
					setError(t("error.noOpenDir"));
					return;
				}
				remote.openMemoryDir()
					.then(function (res) {
						const result = unwrap(res);
						if (result && result.ok === false) setError(result.error || t("error.openDirFailed"));
					})
					.catch(function (e) { setError(String((e && e.message) || e)); });
			}

			function openEdit(file) {
				setError(null);
				setBusy(true);
				remote.readFile(file)
					.then(function (res) {
						const data = unwrap(res);
						const content = (data && data.content) || "";
						// 解析走顶层纯函数：拆 frontmatter / 认类型 / 取描述
						const parts = splitFrontmatter(content);
						// detectType 只认 type 行（锚行首，不碰 node_type）；
						// 老文件里 node_type 直接就是类型的，才退回 detectNodeType。
						const found = detectType(parts.fm) || detectNodeType(parts.fm);
						const shown = TYPE_ORDER.indexOf(found) >= 0 ? found : "reference";
						setEditingFile(file);
						setFormName(file);
						setFormType(shown);
						setFormBaseType(shown);
						setFormDesc(extractDescription(parts.fm));
						setFormBody(parts.body);
						setFormTags(detectTags(parts.fm).join(", "));
						// 关键：原 frontmatter 原文留着，保存时「就地合并」而不是重建
						setFormFm(parts.hasFm ? parts.fm : null);
						// 2.1.2（Q02）：把这一版的 revision 一起记住（保存时带回；旧宿主没有就是 null）
						setFormRevision(typeof data.revision === "string" ? data.revision : null);
						setFormOpen(true);
					})
					.catch(function (e) { setError(String((e && e.message) || e)); })
					.then(function () { setBusy(false); });
			}

			function openAdd() {
				setError(null);
				setEditingFile(null);
				setFormName("");
				setFormType("feedback");
				setFormBaseType("feedback");
				setFormDesc("");
				setFormBody("");
				setFormFm(null);
				setFormTags("");
				setFormRevision(null);
				setFormOpen(true);
			}

			function submit() {
				if (!formDesc.trim()) { setError(t("error.descEmpty")); return; }
				setBusy(true); setError(null); setNotice("");
				const type = formType;
				const name = (formName.trim() || (type + "_note.md"));
				const safeName = name.endsWith(".md") ? name : name + ".md";
				const desc = formDesc.trim();
				const tags = parseTagInput(formTags);
				let content;
				if (formFm === null) {
					// 没有 frontmatter（新增记忆 / 索引文件）→ 生成一份
					content = buildFrontmatter(type, desc, safeName, tags) + formBody;
				} else {
					// 有 frontmatter → 就地合并：除 description / type / tags 外一字不动
					const original = "---\n" + formFm + "\n---\n" + formBody;
					content = mergeFrontmatter(original, {
						type: type,
						description: desc,
						// 原文没有 type 行时，只有用户确实改过类型才补写一行
						addMissingType: type !== formBaseType,
						tags: tags,
					});
				}
				// 2.1.2（Q02）：编辑已有文件时交回读到的 revision（盘上变了 → 宿主拒绝）；
				// 新建走 createIfAbsent —— 撞上同名文件是**明确报已存在**，绝不覆盖入口。
				const wasEditing = Boolean(editingFile);
				const writeOpts = editingFile
					? (formRevision ? { expectedRevision: formRevision } : undefined)
					: { create: true };
				// 2.1.22（issue #10）：宿主若还停在升级前的旧 manifest，先按旧协议降级一次；
				// 新建语义在旧宿主上没有对应参数，降级前必须探存在性（绝不覆盖已有文件）。
				const probeTarget = wasEditing ? null : function () {
					return probeRemoteExists(remote, "readFile", safeName);
				};
				writeWithFallback(remote, "writeFile", [safeName, content], writeOpts, probeTarget)
					.then(function (out) {
						// host 侧对保留名 / 非字符串内容 / 超限一律返回 { ok: false, error }，不再抛异常。
						// 冲突看**结构化 code**（stale_revision / already_exists），不解析文案：
						// 编辑框不关、草稿原地保留，由用户看过最新内容后自己决定重新应用 —— 绝不自动重试覆盖。
						const r = out.result;
						if (r && r.ok === false) { setError(r.error || t("error.writeRejected")); return; }
						closeForm();
						setNotice(out.degraded
							? t("notice.staleHostWrite", { file: safeName })
							: t(wasEditing ? "notice.updated" : "notice.saved", { file: safeName }));
						load();
					})
					.catch(function (e) { setError(String((e && e.message) || e)); })
					.then(function () { setBusy(false); });
			}

			function confirmDelete(file) {
				if (!deleteRevision) {
					setError(t("error.deleteNoRevision"));
					return;
				}
				setBusy(true); setError(null); setNotice("");
				remote.deleteFile(file, { expectedRevision: deleteRevision })
					.then(function (r) {
						if (r && r.ok === false) { setError(r.error || t("error.deleteRejected")); return; }
						setDeleting(null);
						setDeleteRevision(null);
						setNotice(t("notice.deleted", { file: file }));
						load();
					})
					.catch(function (e) { setError(String((e && e.message) || e)); })
					.then(function () { setBusy(false); });
			}

			/**
			 * 归档：把一条记忆移进档案馆。
			 *
			 * 与删除的区别要在界面上说清 —— 归档是「静默失效且可回退」，删除是真的没了。
			 * 所以这一问问的是「为什么」（留痕给以后的自己看），不是「确定吗」。
			 */
			function confirmArchive(file) {
				if (typeof remote.archive !== "function") {
					setError(t("error.noArchive"));
					return;
				}
				setBusy(true); setError(null); setNotice("");
				remote.archive(file, archiveReason.trim())
					.then(function (r) {
						if (r && r.ok === false) { setError(r.error || t("error.archiveRejected")); return; }
						setArchiving(null);
						setArchiveReason("");
						setNotice(t("notice.archived", { file: file }));
						load();
					})
					.catch(function (e) { setError(String((e && e.message) || e)); })
					.then(function () { setBusy(false); });
			}

			/**
			 * 上锁 / 解锁一条记忆。
			 *
			 * 锁定 = **拒绝归档**（自动归档的候选里不出现、手动点归档也被宿主拒绝），
			 * **不是「只读」** —— 文案必须按这个说，否则用户会以为锁上就不能编辑了。
			 */
			function toggleLock(file, locked) {
				if (typeof remote.setLocked !== "function") {
					setError(t("error.noLock"));
					return;
				}
				setBusy(true); setError(null); setNotice("");
				remote.setLocked(file, locked)
					.then(function (r) {
						const d = unwrap(r);
						if (d && d.ok === false) { setError(d.error || t("error.lockRejected")); return; }
						setNotice(locked
							? t("notice.locked", { file: file })
							: t("notice.unlocked", { file: file }));
						load();
					})
					.catch(function (e) { setError(String((e && e.message) || e)); })
					.then(function () { setBusy(false); });
			}

			/** 从档案馆捞回来：文件移回记忆目录，归档留痕被抹掉。 */
			function restoreFile(file) {				if (typeof remote.restore !== "function") {
					setError(t("error.noRestore"));
					return;
				}
				setBusy(true); setError(null); setNotice("");
				setRestoring(file);
				setArchDelete(null);
				remote.restore(file)
					.then(function (r) {
						if (r && r.ok === false) { setError(r.error || t("error.restoreRejected")); return; }
						// 恢复会顺带把这条补进索引：说清楚，否则用户不知道「漏索引」是怎么好的
						setNotice(t(r && r.indexed ? "notice.restoredIndexed" : "notice.restored", { file: file }));
						load();
					})
					.catch(function (e) { setError(String((e && e.message) || e)); })
					.then(function () { setBusy(false); setRestoring(null); });
			}

			/**
			 * **彻底删除**一条归档件（不可恢复）。
			 *
			 * 第二、第三个参数是身份判据：`archivedAt` 是展示时间，`revision` 是**内容身份**
			 * （归档代次 + 正文 revision，2.1.6 起）。宿主拿它们核对「要删的是不是我看过的那一版」——
			 * 只传时间的话，正文被改成同时间戳的另一版、或同一分钟内重新归档，旧确认都会删错。
			 * 二次确认只是交互，服务端的版本核对才是判据。
			 */
			function deleteArchivedFile(file) {
				if (typeof remote.deleteArchived !== "function") {
					setError(t("error.noDeleteArchived"));
					return;
				}
				const item = archiveItems.filter(function (x) { return x.file === file; })[0];
				const stamp = (item && item.archivedAt) || "";
				const revision = (item && item.revision) || "";
				setBusy(true); setError(null); setNotice("");
				remote.deleteArchived(file, stamp, revision)
					.then(function (r) {
						if (r && r.ok === false) { setError(r.error || t("error.deleteRejected")); return; }
						setArchDelete(null);
						setNotice(t("notice.purged", { file: file }));
						load();
					})
					.catch(function (e) { setError(String((e && e.message) || e)); })
					.then(function () { setBusy(false); });
			}

			/**
			 * 打开归档文件的**原样文本**编辑器。
			 *
			 * 读回来的 content 一字不改地放进编辑框；保存时也一字不改地交回去。
			 * 这是刻意的：活跃记忆那套表单会用 buildFrontmatter 重建 frontmatter，
			 * 它会吞掉自己不认识的字段（曾经的数据事故）；归档文件里还多两行
			 * archived_at / archived_reason，重建就是丢留痕。
			 */
			function openArchEdit(file) {
				if (typeof remote.readArchived !== "function") {
					setError(t("error.noReadArchived"));
					return;
				}
				setError(null); setNotice("");
				setArchDelete(null);
				setArchEdit(file);
				setArchText("");
				setArchRevision(null);
				setArchLoad(true);
				remote.readArchived(file)
					.then(function (r) {
						const d = unwrap(r);
						setArchText(d && typeof d.content === "string" ? d.content : "");
						// 2.1.2（Q02）：记住这一版的 revision（保存时带回）
						setArchRevision(d && typeof d.revision === "string" ? d.revision : null);
						setArchLoad(false);
					})
					.catch(function (e) {
						setError(String((e && e.message) || e));
						setArchLoad(false);
						setArchEdit(null);
					});
			}

			function saveArchEdit(file) {
				if (typeof remote.writeArchived !== "function") {
					setError(t("error.noWriteArchived"));
					return;
				}
				setArchSaving(true); setError(null); setNotice("");
				// 原样交回：不 trim、不补 frontmatter、不做任何「智能」处理。
				// 2.1.2（Q02）：带上读到的 revision；归档件在别处被改过 → 宿主回 stale_revision，
				// 编辑框与文本原地保留（不自动重试覆盖）。
				// 2.1.22（issue #10）：陈旧宿主按旧协议降级（没有 create 语义，这里本来也没有）。
				const writeOpts = archRevision ? { expectedRevision: archRevision } : undefined;
				writeWithFallback(remote, "writeArchived", [file, archText], writeOpts)
					.then(function (out) {
						const r = out.result;
						if (r && r.ok === false) { setError(r.error || t("error.saveRejected")); return; }
						setArchEdit(null);
						setNotice(out.degraded
							? t("notice.staleHostWrite", { file: file })
							: t("notice.saved", { file: file }));
						load();
					})
					.catch(function (e) { setError(String((e && e.message) || e)); })
					.then(function () { setArchSaving(false); });
			}

			function cancelArchEdit() { setArchEdit(null); setArchText(""); setArchRevision(null); }

			// ── 工具面板的三个数据通道 ──────────────────────────────────────

			function runAudit() {
				if (typeof remote.audit !== "function") { setError(t("error.noAudit")); return; }
				setAuditBusy(true); setError(null);
				remote.audit()
					.then(function (r) { setAudit(unwrap(r) || null); })
					.catch(function (e) { setError(String((e && e.message) || e)); })
					.then(function () { setAuditBusy(false); });
			}

			/**
			 * 把「库健康这一屏要处理的事」复制成一段提示词（2.6.0）。
			 *
			 * 界面上只有**一颗**按钮，提示词里却是**两段**（A 体检问题要修 / B 待裁决只判断）——
			 * 分不分得清由 `buildHealthFixPrompt` 负责，这里只管复制与失败兜底。
			 *
			 * `built` 在两边都没事时是 null；按钮本就不会渲染，这里再挡一次，防将来有别的入口。
			 * 复制失败**不静默**：把提示词摊进模态框让人手抄（局域网 http 不是安全上下文，
			 * Clipboard API 与 execCommand 都可能被拒 —— 「点了没反应」是最坏的形态）。
			 */
			function copyHealthPrompt() {
				const built = buildHealthFixPrompt({ report: audit, conflicts: conf });
				if (!built) return;
				copyPromptText(built.text).then(function (ok) {
					if (ok) { setToast(t("toast.copied")); return; }
					setPromptFallback(built.text);
				});
			}

			function loadCandidates() {
				if (typeof remote.archiveCandidates !== "function") { setError(t("error.noArchiveCandidates")); return; }
				setCandBusy(true); setError(null);
				remote.archiveCandidates()
					.then(function (r) {
						const d = unwrap(r) || {};
						setCand(d);
						// 候选没了就把选中项一起清掉，免得留下指向不存在文件的对勾
						const keep = {};
						(d.candidates || []).forEach(function (x) { if (picked[x.file]) keep[x.file] = true; });
						setPicked(keep);
						setCandConfirm(null);
					})
					.catch(function (e) { setError(String((e && e.message) || e)); })
					.then(function () { setCandBusy(false); });
			}

			function loadSettings() {
				if (typeof remote.getSettings !== "function") { setError(t("error.noGetSettings")); return; }
				remote.getSettings()
					.then(function (r) { const d = unwrap(r) || {}; setSettings(d); })
					.catch(function (e) { setError(String((e && e.message) || e)); });
			}

			/**
			 * 拉一次注入调试账（1.7.0）。
			 *
			 * 返回值同时决定入口出不出现：`enabled === false` 时「工具」抽屉里不渲染
			 * 「注入调试」这一项 —— 这是路线图「关掉调试开关时界面不出现」的落地方式。
			 *
			 * 旧宿主没有 recallDebug → 什么都不做、不报错（与 openMemoryDir / readRaw 同一套降级）。
			 */
			function loadRecallDebug() {
				if (!remote || typeof remote.recallDebug !== "function") return;
				setDbgBusy(true);
				remote.recallDebug()
					.then(function (r) {
						const d = unwrap(r) || {};
						setDbgOn(d.enabled === true);
						setDbg(d);
					})
					.catch(function () { setDbgOn(false); })
					.then(function () { setDbgBusy(false); });
			}

			/**
			 * 拉一次冲突队列（只读）。
			 *
			 * 头部徽标与「冲突」页签数的是同一批记录，所以挂载时就取一次（旧宿主没有
			 * conflict 面 → conflictOk=false，这里整段不跑，界面一个像素都不变）。
			 * 失败返回 `{ok:false, code}` 而不是抛 —— 契约的一部分，转成可读文案。
			 */
			function loadConflicts() {
				if (!conflictOk) return;
				setConfLoad(true); setConfErr(null);
				Promise.resolve()
					.then(function () { return conflictRemote.list(); })
					.then(function (res) {
						// ⚠️ 必须过 unwrap：typert remote 的通用传输层把返回值包成
						// `{ok:true, value:<方法返回值>}`。**方法返回值里自带的 `ok` 是内层**，
						// 与信封的 `ok` 是两个东西 —— 2026-10-27 真机就栽在这：直接把信封当
						// payload 读，`items` 永远是 undefined，界面显示「0 条待裁决」，
						// 而网络层明明返回了记录。与 76-sidebar-entry 的 setSettings 不同：
						// 那是特例，这里是通用路径。
						const d = unwrap(res) || {};
						if (d.ok === false) { setConf(null); setConfErr(conflictErrText(d)); return; }
						setConf({
							items: Array.isArray(d.items) ? d.items : [],
							broken: Array.isArray(d.broken) ? d.broken : [],
							ignored: Array.isArray(d.ignored) ? d.ignored : [],
							counts: d.counts && typeof d.counts === "object" ? d.counts : { open: 0, total: 0 },
						});
					})
					.catch(function (e) { setConf(null); setConfErr(String((e && e.message) || e)); })
					.then(function () { setConfLoad(false); });
			}

			/**
			 * 冲突动作的失败文案：先按 `code` 给出路，再附上宿主给的一句细节。
			 * 失败码是界面上**唯一**能把「为什么没成」翻译成下一步动作的地方 —— 尤其
			 * stale_version / write_denied / unsupported 三条，不问清就只会反复点同一颗按钮。
			 */
			function conflictErrText(err) {
				const code = err && typeof err.code === "string" ? err.code : "";
				const key = CONFLICT_CODE_KEY[code] || "conflict.code.unknown";
				// 2.14.0：局部量改叫 hostDetail —— 工厂作用域现在有一份共享的 detail()
				// （错误详情展开），同名会遮蔽它，也让 client-scope-test 的「只此一份」判据读不清。
				const hostDetail = err && typeof err.error === "string" ? err.error : "";
				return t(key) + (hostDetail ? t("conflict.code.detail", { detail: hostDetail }) : "");
			}

			/** 打开「冲突」这一屏。数据没取过才取（挂载时已经取过一次，通常直接有内容）。 */
			/**
			 * 2.5.0：体检与冲突并进「库健康」一屏（D39）。
			 *
			 * 两样都是「按需取」的，所以进这一屏时把没取过的都取上 —— 用户点「库健康」
			 * 想看的就是这一屏的整体状态，不该还得再点一次才发现另一半是空的。
			 * 体检是只读扫描（不改盘），冲突列表是一次状态目录读，都不贵。
			 */
			function openHealthTab() {
				setTab("health");
				setError(null); setNotice("");
				if (!audit) runAudit();
				if (conflictOk && (!conf || confErr)) loadConflicts();
			}

			/** 体检徽标 / 冲突徽标都落到同一屏，只是落点不同（滚动交给浏览器）。 */
			function openConflictTab() {
				openHealthTab();
			}

			/**
			 * 展开 / 收起一条记录的两份正文。
			 *
			 * 正文只在**展开那一刻**才 read：列表阶段不取（记录里可能带几十 KB 正文），
			 * 而且展开后要把「宿主截断了」这件事显示出来。
			 */
			function toggleConflictBodies(item) {
				if (!conflictOk || typeof conflictRemote.read !== "function") return;
				const was = confExpanded[item.id] === true;
				const next = Object.assign({}, confExpanded);
				if (was) {
					delete next[item.id];
					setConfExpanded(next);
					return;
				}
				next[item.id] = true;
				setConfExpanded(next);
				if (confBodies[item.id] && confBodies[item.id].record) return;
				const mark = function (patch) {
					setConfBodies(function (cur) {
						const nx = Object.assign({}, cur);
						nx[item.id] = Object.assign({}, cur[item.id] || {}, patch);
						return nx;
					});
				};
				mark({ loading: true, error: null });
				Promise.resolve()
					.then(function () { return conflictRemote.read({ id: item.id }); })
					.then(function (res) {
						const d = unwrap(res) || {};
						if (d.ok === false) { mark({ loading: false, error: conflictErrText(d) }); return; }
						mark({
							loading: false,
							record: d.record || null,
							warnings: Array.isArray(d.warnings) ? d.warnings : [],
						});
					})
					.catch(function (e) { mark({ loading: false, error: String((e && e.message) || e) }); });
			}

			/**
			 * 请求一个动作。dismiss 不写记忆文件、按设计表**不需要二次确认**；标失效 /
			 * 撤销失效 / 删记录都会走两段式（前两个写文件，后一个不可恢复）。
			 */
			function askConflict(item, action) {
				setError(null); setNotice("");
				if (action === "dismiss") { runConflictNow(item.id, action, ""); return; }
				// 标失效默认选记录里的 `file`（= 被提议标失效的一方）；撤销时默认显示
				// 记录里真正被标过的那一方（invalidatedFile）。
				const file = action === "undo"
					? (item.invalidatedFile || item.file || "")
					: (item.file || item.otherFile || "");
				setConfConfirm({ id: item.id, action: action, file: file });
			}

			/** 两段式确认里改「标哪一方失效」（矛盾记录有两方）。 */
			function pickConflictFile(file) {
				setConfConfirm(function (cur) {
					return cur ? Object.assign({}, cur, { file: file }) : cur;
				});
			}

			function cancelConflictConfirm() { setConfConfirm(null); }

			function runConflictAction() {
				if (!confConfirm) return;
				runConflictNow(confConfirm.id, confConfirm.action, confConfirm.file);
			}

			/**
			 * 真正执行一个裁决动作。
			 *
			 * 顺序刻意固定：成功 → 清确认条 / 清正文缓存 → 重新拉队列 → 再刷记忆列表
			 * （invalidate / undo 改了记忆文件，文件列表与星图都得跟着变）。
			 * 失败**不动**记录之外的任何状态：错误文案（含出路）挂在全局错误条上。
			 */
			function runConflictNow(id, action, file) {
				if (!conflictOk) { setError(t("error.noConflict")); return; }
				const fn = conflictRemote[action];
				if (typeof fn !== "function") {
					setError(t("conflict.actionMissing", { method: action }));
					return;
				}
				const opts = { id: id };
				if (action === "invalidate" && file) opts.file = file;
				setConfBusy(id); setError(null); setNotice("");
				Promise.resolve()
					.then(function () { return fn.call(conflictRemote, opts); })
					.then(function (res) {
						const d = unwrap(res) || {};
						if (d.ok === false) { setError(conflictErrText(d)); return; }
						const rec = d.record || {};
						setConfConfirm(null);
						// 记录变了：正文缓存与展开状态一起作废，避免展示已过期的正文。
						setConfBodies({});
						setConfExpanded({});
						if (action === "invalidate") {
							const wrote = d.wrote || {};
							setNotice(t("notice.conflictInvalidated", {
								file: rec.invalidatedFile || wrote.file || file,
							}));
						} else if (action === "dismiss") {
							setNotice(t("notice.conflictDismissed"));
						} else if (action === "undo") {
							const cleared = d.cleared || {};
							setNotice(t("notice.conflictUndone", {
								file: rec.invalidatedFile || cleared.file || file,
							}));
						} else {
							setNotice(t("notice.conflictRemoved"));
						}
						loadConflicts();
						// 只有真的写过记忆文件的动作才需要重扫文件列表。
						if (action === "invalidate" || action === "undo") load();
					})
					.catch(function (e) { setError(String((e && e.message) || e)); })
					.then(function () { setConfBusy(null); });
			}

			/** 从冲突记录跳到文件列表看这条记忆（清掉筛选，否则可能被筛没）。 */
			function openConflictFile(name) {
				if (!name) return;
				setError(null);
				setTab("files");
				setStatusFilter("all");
				setTypeFilter([]);
				setTagFilter([]);
				setQuery(String(name));
			}

			/**
			 * 打开 / 收起一个工具面板。数据只在第一次打开时拉；已经拉过就复用
			 * （「刷新」「重新体检」是显式动作，别替用户反复扫目录）。
			 */
			function toggleTool(name) {
				const next = tool === name ? null : name;
				setTool(next);
				setError(null);
				if (next === "candidates" && !cand) loadCandidates();
				if (next === "raw" && !settings) loadSettings();
				// 调试账每次都重新取：它记的是「最近几次」，多一步就多一条 —— 缓存没有意义。
				if (next === "debug") loadRecallDebug();
			}

			/**
			 * 切到「体检」这一屏。
			 *
			 * 体检从工具抽屉里独立出来了（它本来就是「看」不是「做」），排在「自动做梦」之后。
			 * 数据没拉过才拉：初始加载已经跑过一次体检（头部带那个徽标要有数据才立得住），
			 * 切过来通常直接就看得见内容。
			 */
			function openAuditTab() {
				openHealthTab();
			}

			/** 「自动整理」一屏 = 自动做梦 + 自动归档两张卡（D39）。 */
			function openAutoTab() {
				setTab("auto");
				setError(null); setNotice("");
			}

			/** 打开某个工具（抽屉里点进来时用）。 */
			function openTool(name) {
				setTool(name);
				setError(null);
				if (name === "candidates" && !cand) loadCandidates();
				if (name === "raw" && !settings) loadSettings();
			}

			/**
			 * 执行归档（逐条 / 批量都走这里）。reason 用候选算出来的那个
			 * —— 归档留痕要写清「为什么」，不能把模型/界面的判断丢掉。
			 */
			function archiveCandidates(list) {
				if (!list.length) return;
				if (typeof remote.archive !== "function") { setError(t("error.noArchive")); return; }
				setBusy(true); setError(null); setNotice("");
				const done = [];
				const failed = [];
				const step = function (i) {
					if (i >= list.length) {
						setBusy(false);
						setCandConfirm(null);
						setPicked({});
						setNotice(failed.length
							? t("notice.batchPartial", { done: done.length, failed: failed.length, files: failed.join("、") })
							: t("notice.batchDone", { done: done.length }));
						load();
						loadCandidates();
						return;
					}
					const c = list[i];
					Promise.resolve()
						.then(function () { return remote.archive(c.file, c.reason); })
						.then(function (r) {
							if (r && r.ok === false) failed.push(c.file); else done.push(c.file);
						}, function () { failed.push(c.file); })
						.then(function () { step(i + 1); });
				};
				step(0);
			}

			function openRaw(name) {
				if (typeof remote.readRaw !== "function") { setError(t("error.noReadRaw")); return; }
				setError(null); setNotice("");
				setRawName(name);
				setRawText("");
				setRawIsNew(false);
				setRawRevision(null);
				setRawLoading(true);
				remote.readRaw(name)
					.then(function (r) {
						const d = unwrap(r);
						setRawText(d && typeof d.content === "string" ? d.content : "");
						// 2.1.2（Q02）：记住这一版的 revision（保存时带回）
						setRawRevision(d && typeof d.revision === "string" ? d.revision : null);
						setRawLoading(false);
					})
					.catch(function (e) {
						const msg = String((e && e.message) || e);
						// 文件还不存在 → 允许**新建**（索引/流水这类文件此前只能靠文件工具建，
						// 那正是「只有模型能操作」的一处）。但必须让用户**看见**这是新建：
						// 静默开一个空编辑框，用户会以为原文件是空的，一存就把内容顶掉。
						if (/ENOENT|no such file|not exist/i.test(msg)) {
							setRawText("");
							setRawIsNew(true);
							setRawLoading(false);
							return;
						}
						setError(t("error.readFailed", { file: name, message: msg }));
						setRawLoading(false);
						setRawName(null);
					});
			}

			function saveRaw(name) {
				if (typeof remote.writeRaw !== "function") { setError(t("error.noWriteRaw")); return; }
				setRawBusy(true); setError(null); setNotice("");
				// 原样交回：不 trim、不补 frontmatter、不做任何「智能」处理。
				// 2.1.2（Q02）：新建走 createIfAbsent（撞名明确失败、不覆盖）；编辑带读到的 revision
				// （盘上变了 → stale_revision，文本原地保留，绝不自动重试覆盖）。
				// 2.1.22（issue #10）：陈旧宿主按旧协议降级；新建语义要先探存在性，绝不覆盖。
				const wasNew = Boolean(rawIsNew);
				const writeOpts = rawIsNew
					? { create: true }
					: (rawRevision ? { expectedRevision: rawRevision } : undefined);
				const probeRaw = wasNew ? function () {
					return probeRemoteExists(remote, "readRaw", name);
				} : null;
				writeWithFallback(remote, "writeRaw", [name, rawText], writeOpts, probeRaw)
					.then(function (out) {
						const r = out.result;
						if (r && r.ok === false) { setError(r.error || t("error.saveRejected")); return; }
						setNotice(out.degraded
							? t("notice.staleHostWrite", { file: name })
							: t(wasNew ? "notice.rawNew" : "notice.saved", { file: name }));
						setRawIsNew(false);
						// 保存成功后把版本换成刚写下的那一版，连续保存不用重读
						if (r && typeof r.revision === "string") setRawRevision(r.revision);
					})
					.catch(function (e) { setError(String((e && e.message) || e)); })
					.then(function () { setRawBusy(false); });
			}
			// ── 筛选条的数据 ──
			// 状态是筛选维度之一：先按状态取一批，类型 / 标签 / 搜索都在这一批里继续收窄。
			// 组内 OR、组间 AND —— 与「类型 × 标签」原有的语义完全一致。
			// 归档条目在这里打一个本地 archived 标记（宿主 listArchived 的形状不动），
			// 列表渲染靠它决定用哪张卡；顺序是**活动在前、归档在后**。
			const archivedTagged = archiveItems.map(function (x) {
				return Object.assign({}, x, { archived: true });
			});
			const statusItems = statusFilter === "archived"
				? archivedTagged
				: statusFilter === "active"
					? items
					: items.concat(archivedTagged);
			const totalCount = items.length + archiveItems.length;
			// 计数一律按**全量**算，不随当前筛选变化 —— 否则一筛下去别的类型就都显示 0，
			// 用户没法知道「换个类型还有多少条」。
			const typeCounts = {};
			const tagCounts = {};
			for (let i = 0; i < statusItems.length; i++) {
				const it = statusItems[i];
				const t = it.type || "reference";
				typeCounts[t] = (typeCounts[t] || 0) + 1;
				const tg = Array.isArray(it.tags) ? it.tags : [];
				for (let j = 0; j < tg.length; j++) tagCounts[tg[j]] = (tagCounts[tg[j]] || 0) + 1;
			}
			// 类型顺序：认识的类型按固定次序在前（用户/反馈/项目/参考/特殊），
			// 遇到 frontmatter 里写了别的 type 的，按名字排在后面 —— 不丢任何一个。
			const typeList = Object.keys(typeCounts).sort(function (a, b) {
				const ia = TYPE_SORT.indexOf(a), ib = TYPE_SORT.indexOf(b);
				if (ia >= 0 && ib >= 0) return ia - ib;
				if (ia >= 0) return -1;
				if (ib >= 0) return 1;
				return a < b ? -1 : 1;
			});
			const tagList = Object.keys(tagCounts).sort(function (a, b) {
				return tagCounts[b] - tagCounts[a] || (a < b ? -1 : 1);
			});

			const q = query.trim().toLowerCase();
			const filtered = statusItems.filter(function (it) {
				if (typeFilter.length && typeFilter.indexOf(it.type || "reference") < 0) return false;
				if (tagFilter.length) {
					const tg = Array.isArray(it.tags) ? it.tags : [];
					let hit = false;
					for (let i = 0; i < tagFilter.length; i++) {
						if (tg.indexOf(tagFilter[i]) >= 0) { hit = true; break; }
					}
					if (!hit) return false;
				}
				if (!q) return true;
				const hay = ((it.file || "") + "\n" + (it.description || "") + "\n" + (it.type || "") + "\n" +
					(Array.isArray(it.tags) ? it.tags.join(" ") : "")).toLowerCase();
				return hay.indexOf(q) >= 0;
			});
			// 界面改版：类型分布条的数据 —— 口径同上，但**不含类型筛选**（状态 + 标签 + 搜索先收窄）。
			const distItems = statusItems.filter(function (it) {
				if (tagFilter.length) {
					const tg = Array.isArray(it.tags) ? it.tags : [];
					let hit = false;
					for (let i = 0; i < tagFilter.length; i++) { if (tg.indexOf(tagFilter[i]) >= 0) { hit = true; break; } }
					if (!hit) return false;
				}
				if (!q) return true;
				const hay = ((it.file || "") + "\n" + (it.description || "") + "\n" + (it.type || "") + "\n" +
					(Array.isArray(it.tags) ? it.tags.join(" ") : "")).toLowerCase();
				return hay.indexOf(q) >= 0;
			});
			// 默认状态（active）不算筛选：只有偏离默认（已归档 / 全部）或类型/标签/搜索有值时才亮摘要与清除。
			const hasFilter = !!(statusFilter !== "active" || typeFilter.length || tagFilter.length || q);
			// 标签最多平铺 6 个：再多就把筛选条撑成三行，而真正常用的标签通常就那几个。
			const TAG_VISIBLE_MAX = 6;
			const tagShown = tagOpen ? tagList : tagList.slice(0, TAG_VISIBLE_MAX);
			const tagHiddenCount = tagList.length - tagShown.length;
			// 汇总行里每一项都是「现在正在筛什么 + 单独撤掉它」；只出现有筛选时。
			function sumItem(label, onRemove, typeId) {
				const kindCls = typeId ? " smem-type-sum smem-type-sum-" + nativeKindClass(typeId) : "";
				return h("span", { className: "smem-sum-item" + kindCls, key: "sum-" + label }, [
					label,
					h("button", { type: "button", className: "smem-sum-x", key: "x", title: t("filter.remove"), onClick: onRemove }, "×"),
				]);
			}
			// 两个计数永远一起露脸：用户不必先筛状态才知道档案馆里有没有东西。
			const headerCount = hasFilter
				? t("header.countsFiltered", { shown: filtered.length, total: statusItems.length, active: items.length, archived: archiveItems.length })
				: t("header.counts", { active: items.length, archived: archiveItems.length });
			// 头部带的「待重启生效」徽标：有多少项要重启才生效，从 limits / pendingLimits 的差算出来
			// （reserved 名单的变化 getSettings 只给 restartRequired 布尔值，数不出来就不写数）。
			const LIMIT_KEYS = ["maxResults", "maxChars", "maxBaseline", "maxSessionBytes", "staleDays"];
			const pendingDiff = (settings && settings.limits && settings.pendingLimits)
				? LIMIT_KEYS.filter(function (k) { return settings.limits[k] !== settings.pendingLimits[k]; }).length
				: 0;
			const restartPending = !!(settings && settings.restartRequired);
			// 冲突徽标数的是**待裁决**（open）条数 —— 与冲突页签里的「N 条待裁决」同源。
			// -1 = 还没取到队列（显示「未载」，不假装 0 条）。
			const conflictOpen = conf && conf.counts && typeof conf.counts.open === "number" ? conf.counts.open : -1;
			// 「复制修复提示词」那颗按钮的分母：体检问题 + 待裁决冲突 + **治理提案**。全都没有（=0）时按钮不渲染；
			// 冲突队列还没载入（-1）不算进分母 —— 免得按钮先冒出来又消失。
			// 2.14.0：孤儿归档件与索引瘦身提案按设计不进 problems，只数 problems 会让它们
			// 永远走不到这颗按钮上（治理看得到、复制不出去）。
			const proposalCount = (audit && Array.isArray(audit.orphans) ? audit.orphans.length : 0)
				+ (audit && Array.isArray(audit.indexProposals) ? audit.indexProposals.length : 0);
			const healthWork = (audit && typeof audit.problems === "number" && audit.problems > 0 ? audit.problems : 0)
				+ (conflictOpen > 0 ? conflictOpen : 0)
				+ proposalCount;

			// 2.12.0（2.12.1 改位置）：初始记忆卡片 —— 挂在**实验性**那一屏最上面。
			// 放这里的理由（2026-11-17 定）：它不是日常动作，是「第一次上手」用的一段材料，
			// 和 MMR / 待办看板一样属于「你可能不会天天用、但需要时找得到」的那一栏；
			// 文件列表留给「今天要读哪条记忆」。卡片由装配层造好传给实验性屏，FilesView 不再认识它。
			// 骨架加载期间不渲染：`totalCount` 此刻还是 0，卡片会误判成空库并展开一次再收起。
			const guideCard = (loading && totalCount === 0) ? null : h(InitialGuideCard, {
				key: "guide",
				empty: totalCount === 0,
				onCopied: function () { setGuideNotice(true); },
				onCopyFailed: function (text) { setPromptFallback(text); },
			});

			// 「文件列表」这一屏：状态筛选决定看哪一批，灰色卡片与留痕块自带「退役」语义。
			// banner 只在**专门看归档**时出现，切到全部时不重复说一遍。
			const filesView = h(FilesView, {
				loading: loading, totalCount: totalCount, openAdd: openAdd, createIndexSkeleton: createIndexSkeleton,
				statusFilter: statusFilter, setStatusFilter: setStatusFilter,
				items: items, archiveItems: archiveItems, filtered: filtered,
				setTypeFilter: setTypeFilter, setTagFilter: setTagFilter, setQuery: setQuery,
				busy: busy, restoring: restoring,
				archDelete: archDelete, archEdit: archEdit, archLoad: archLoad, archSaving: archSaving,
				archText: archText, setArchText: setArchText,
				openArchEdit: openArchEdit, saveArchEdit: saveArchEdit, cancelArchEdit: cancelArchEdit,
				restoreFile: restoreFile, setArchDelete: setArchDelete, setArchEdit: setArchEdit, deleteArchivedFile: deleteArchivedFile,
				expanded: expanded, onToggleExpanded: onToggleExpanded, deleting: deleting, archiving: archiving,
				archiveReason: archiveReason, setArchiveReason: setArchiveReason,
				setArchiving: setArchiving, setDeleting: setDeleting, setDeleteRevision: setDeleteRevision,
				confirmArchive: confirmArchive, toggleLock: toggleLock,
				openEdit: openEdit, confirmDelete: confirmDelete,
			});


			// 界面改版：复制修复提示词仍只在真有内容（体检问题或待裁决冲突/提案）时出现。
			// 文件列表页归到工具栏动作组（搜索/工具/打开文件夹/刷新/复制/添加）；其余页签没有工具栏，留在徽标行右端。
			const copyPromptBtn = healthWork > 0
				? h("button", {
					type: "button", className: "smem-btn", key: "cp",
					title: t("header.copyHealthTitle", { count: healthWork }),
					"aria-label": t("header.copyHealthTitle", { count: healthWork }),
					onClick: copyHealthPrompt,
				}, t("header.copyFixPrompt"))
				: null;

			// 3.4.2：主区页（MemoryPanelPage 传 dockOutside）把 Dock 从滚动内容里拿出来：
			// Section 返回两件平级 —— 滚动区 .smem-scroll > .smem-root，和滚动区外的 .smem-tabs。
			// 设置页那份 Section 没有这层包装（不传 dockOutside），仍是 .smem-root 单根、页签条内置粘底。
			const tabsBar = h("div", { className: "smem-tabs", key: "tabs", role: "tablist" }, [
				// 2.5.0：六个页签收成四个，**按动作而不是按数据源分**（D39）。
				// 自动做梦 / 自动归档原本各占一屏、体检 / 冲突也各占一屏 —— 它们回答的是
				// 同一句话（「自动化现在什么状态」「我的库有没有事」），拆开就逼用户来回切。
					h("button", { type: "button", className: "smem-tab" + (tab === "files" ? " smem-tab--on" : ""), key: "f", role: "tab", "data-tab": "files", "aria-selected": tab === "files" ? "true" : "false", onClick: function () { setTab("files"); } }, t("tab.files")),
					h("button", { type: "button", className: "smem-tab" + (tab === "star" ? " smem-tab--on" : ""), key: "s", role: "tab", "data-tab": "star", "aria-selected": tab === "star" ? "true" : "false", onClick: function () { setTab("star"); } }, t("tab.star")),
					// 视觉分组：左边「看」（文件列表 / 时间线），右边「管」（自动整理 / 库健康）。
					h("span", { className: "smem-tabs-sep", key: "sep", "aria-hidden": "true" }),
					h("button", { type: "button", className: "smem-tab" + (tab === "auto" ? " smem-tab--on" : ""), key: "d", role: "tab", "data-tab": "auto", "aria-selected": tab === "auto" ? "true" : "false", onClick: openAutoTab }, t("tab.auto")),
					// 库健康 = 体检（机器扫）＋ 冲突（要人裁决）。两者回答的是同一句话，
					// 所以并成一屏；没有 conflict 面的旧宿主只少一张卡，页签照常在。
					h("button", { type: "button", className: "smem-tab" + (tab === "health" ? " smem-tab--on" : ""), key: "a", role: "tab", "data-tab": "health", "aria-selected": tab === "health" ? "true" : "false", onClick: openHealthTab }, t("tab.health")),
					// 2.9.0：实验性设置单开一页（只放会改变**选材**的开关；见 64-lab-settings.js 开头）。
					// 排在库健康之后：先看「库有没有事」，再决定「要不要动实验性开关」。
					h("button", { type: "button", className: "smem-tab" + (tab === "lab" ? " smem-tab--on" : ""), key: "l", role: "tab", "data-tab": "lab", "aria-selected": tab === "lab" ? "true" : "false", onClick: function () { setTab("lab"); } }, t("tab.lab")),
					// 2.25.0：外部访问（读侧）—— 控制「谁能看见我的记忆」，与选材 / 预算都不是一回事，
					// 所以单开一页而不是塞进实验性（见 68-external-settings.js 开头）。
					h("button", { type: "button", className: "smem-tab" + (tab === "ext" ? " smem-tab--on" : ""), key: "x", role: "tab", "data-tab": "ext", "aria-selected": tab === "ext" ? "true" : "false", onClick: function () { setTab("ext"); } }, t("tab.external")),
				]);
			const contentChildren = [
				// 四个 tab 共用的一条头部带：我在哪 · 目录状态 · 活动/归档计数 · 体检徽标 · 待重启徽标 · 主操作。
				// 层级形状固定：导航＝下划线（.smem-tabs）、筛选＝chip、动作＝按钮，三种不混用。
				// 界面改版（2026-12-18）：头部带分两行 ——
				//   第一行：返回会话 · 状态点+标题 ………… 点个★star
				//   第二行：徽标（活动/归档计数 · 体检 · 冲突 · 待重启）
				// 打开记忆文件夹 / 刷新 / 复制修复提示词 / 添加记忆 都归到下面的工具栏（文件列表页）。
				h("div", { className: "smem-head", key: "head" }, [
					props.backButton ? h("span", { className: "smem-back-slot", key: "back" }, props.backButton) : null,
					h("span", { className: "smem-title-wrap", key: "tw" }, [
						// 目录状态收进状态点的 title（不可读时下面另有一条 smem-err，错误本来就该显眼）。
						h("span", { className: "smem-dot" + (dirOk ? "" : " smem-dot--bad"), key: "dot", title: t("header.dirTitle", { state: dirOk ? t("header.dirReadable") : t("header.dirUnreadable"), tab: tabLabel(tab) }) }),
						h("span", { className: "smem-title", key: "t" }, t("section.label")),
					]),
					h("span", { className: "smem-head-spacer", key: "sp" }),
					// 2.16.0：「点个★star」一直看得见（不随 tab 消失）；它在第一行最右。
					h(StarLink, { key: "star" }),
					h("div", { className: "smem-badges", key: "badges", role: "status" }, [
						h("span", { className: "smem-badge", key: "cnt" }, headerCount),
						// 体检徽标：**抽屉关着也一直看得见**，点它就切到「体检」那一屏。
						h("button", {
							type: "button", key: "aud",
							className: "smem-tool-badge" + (audit && audit.problems ? " smem-tool-badge--bad" : ""),
							title: audit ? (audit.problems ? t("header.auditSwitch") : t("header.auditClean")) : t("header.auditRun"),
							onClick: openAuditTab,
						}, audit ? (audit.problems ? t("header.auditProblems", { count: audit.problems }) : t("header.auditPass")) : t("header.auditNotRun")),
						// 冲突徽标：没有 conflict 面的旧宿主整颗不出现（页签也不出现）。
						conflictOk
							? h("button", {
									type: "button", key: "cf",
									className: "smem-tool-badge" + (conflictOpen > 0 ? " smem-tool-badge--bad" : ""),
									title: !conf
										? t("header.conflictMissing")
										: conflictOpen > 0 ? t("header.conflictSwitch") : t("header.conflictClean"),
									onClick: openConflictTab,
								}, !conf ? t("header.conflictNotRun")
									: conflictOpen > 0 ? t("header.conflictOpen", { count: conflictOpen })
									: t("header.conflictEmpty"))
							: null,
						restartPending
							? h("button", {
									type: "button", key: "rs", className: "smem-tool-badge smem-ad-badge--warn",
									title: t("header.restartTitle"),
									onClick: function () { setTab("auto"); setAdSeg("settings"); },
								}, t(pendingDiff ? "header.restartPendingCount" : "header.restartPending", { count: pendingDiff }))
							: null,
						// 非文件列表页没有工具栏：复制修复提示词（有事时）留在徽标行末尾，功能不丢。
						tab !== "files" ? copyPromptBtn : null,
					]),
				]),
				// 更新提示：四个 tab 共用一条，只在真有新版时出现；「×」只是这次不看
				updateInfo
					? h("div", { className: "smem-update", key: "update" }, [
							h("span", { key: "t" }, t("update.found", { latest: updateInfo.latest, current: updateInfo.current })),
							h("a", {
								key: "l", className: "smem-update-link",
								href: updateInfo.releasesUrl || "https://github.com/gezi-wen/sage-mem/releases",
								target: "_blank", rel: "noreferrer",
							}, t("update.notes")),
							h("button", {
								type: "button", key: "x", className: "smem-update-x",
								title: t("update.dismissTitle"),
								onClick: function () { setUpdateInfo(null); },
							}, "×"),
						])
					: null,
				// 工具栏：搜索框 · 工具▾ · 打开记忆文件夹 · 刷新 · [复制修复提示词] · 添加记忆（主操作）。
				tab === "files" ? h("div", { className: "smem-toolbar", key: "bar" }, [
					h("input", { className: "smem-search", key: "q", value: query, placeholder: t("toolbar.search"), onChange: function (e) { setQuery(e.target.value); } }),
					// 工具抽屉：关着时这里只有一个按钮，零占位；面板一次只开一个。
					// `data-smem-drawer` 是「点外部关闭」的排除标记：这一整块里的点击
					// 都算「抽屉内部」，包括开抽屉的那一次点击本身（见上面 effect 的长注释）。
					h("span", { className: "smem-drawer", key: "drawer", "data-smem-drawer": "1" }, [
						h("button", {
							type: "button", key: "btn",
							className: "smem-btn" + (drawer ? " smem-btn-primary" : ""),
							"aria-expanded": drawer ? "true" : "false",
							"aria-haspopup": "menu",
							title: t(dbgOn ? "tools.titleDebug" : "tools.title"),
							onClick: function () { setDrawer(!drawer); },
						}, [h(NativeIcon, { key: "i", name: "tool", size: 14 }), t("tools.button")]),
						drawer ? h("div", { className: "smem-drawer-pop", key: "pop" }, [
							// 体检独立成 tab 之后，抽屉里只剩这两件「要动手」的事。
							h("button", {
								type: "button", className: "smem-drawer-item", key: "c",
								"data-on": tool === "candidates" ? "1" : "0",
								onClick: function () { toggleTool("candidates"); setDrawer(false); },
							}, [t("tools.candidates"), h("span", { className: "smem-status", key: "s" }, cand ? t("tools.candidatesCount", { count: cand.count }) : t("tools.candidatesEmpty"))]),
							h("button", {
								type: "button", className: "smem-drawer-item", key: "r",
								"data-on": tool === "raw" ? "1" : "0",
								onClick: function () { toggleTool("raw"); setDrawer(false); },
							}, [t("tools.raw"), h("span", { className: "smem-status", key: "s" }, settings && settings.reserved ? t("tools.rawCount", { count: settings.reserved.length }) : "")]),
							// 1.7.0：只在调试开关打开时出现（关着时抽屉仍是两项，界面零变化）
							dbgOn ? h("button", {
								type: "button", className: "smem-drawer-item", key: "d",
								"data-on": tool === "debug" ? "1" : "0",
								onClick: function () { toggleTool("debug"); setDrawer(false); },
							}, [t("tools.debug"), h("span", { className: "smem-status", key: "s" }, dbg && Array.isArray(dbg.records) ? t("tools.debugCount", { count: dbg.records.length }) : "")]) : null,
						]) : null,
					]),
					h("span", { className: "smem-toolbar-actions", key: "acts" }, [
						h("button", { type: "button", className: "smem-btn", key: "open", disabled: busy || !dirOk, title: t("header.openFolderTitle"), onClick: openMemoryFolder }, [h(NativeIcon, { key: "i", name: "folder", size: 14 }), t("header.openFolder")]),
						h("button", { type: "button", className: "smem-btn", key: "refresh", disabled: busy || loading, onClick: load }, [h(NativeIcon, { key: "i", name: "refresh", size: 14 }), t("header.refresh")]),
						copyPromptBtn,
						h("button", { type: "button", className: "smem-btn smem-btn-primary", key: "add", onClick: openAdd }, t("action.add")),
					]),
				]) : null,
				// 2.5.0：体检不再单独一屏 —— 它和冲突并进「库健康」，见下面的 tab === "health"。
				// 这里保留 null 会落进 filesView 兜底（历史上踩过），所以整块删掉。
				tab === "files" && tool === "candidates"
					? h(CandidatePanel, {
							data: cand,
							busy: candBusy || busy,
							picked: picked,
							confirm: candConfirm,
							onLoad: loadCandidates,
							onClose: function () { setTool(null); },
							onPick: function (file) {
								const nx = Object.assign({}, picked);
								if (nx[file]) delete nx[file]; else nx[file] = true;
								setPicked(nx);
							},
							onPickAll: function () {
								const list = (cand && cand.candidates) || [];
								const all = list.length > 0 && list.every(function (x) { return picked[x.file]; });
								const nx = {};
								if (!all) list.forEach(function (x) { nx[x.file] = true; });
								setPicked(nx);
							},
							onAskOne: function (file) { setCandConfirm(file); },
							onAskPicked: function () { setCandConfirm("__batch__"); },
							onCancelConfirm: function () { setCandConfirm(null); },
							onArchiveOne: function (x) { archiveCandidates([x]); },
							onArchivePicked: function () {
								const list = ((cand && cand.candidates) || []).filter(function (x) { return picked[x.file]; });
								archiveCandidates(list);
							},
						})
					: null,
				tab === "files" && tool === "raw"
					? h(RawPanel, {
							reserved: settings && settings.reserved,
							name: rawName,
							text: rawText,
							isNew: rawIsNew,
							loading: rawLoading,
							busy: rawBusy,
							saving: rawBusy,
							onOpen: openRaw,
							onText: setRawText,
							onSave: saveRaw,
							onClose: function () { setRawName(null); setRawText(""); setRawIsNew(false); },
						})
					: null,
				// 1.7.0：注入调试。只读面板；数据在打开那一刻现取（最近 8 次），
				// 「刷新」是显式动作 —— 与体检 / 候选同一条交互约定。
				tab === "files" && tool === "debug"
					? h(RecallDebugPanel, {
							data: dbg,
							busy: dbgBusy,
							onReload: loadRecallDebug,
							onClose: function () { setTool(null); },
						})
					: null,
				// 三排筛选：状态 / 类型 / 标签。组内 OR、组间 AND，再与搜索框 AND。
				tab === "files" && totalCount
					? h(FilterBar, {
						hasFilter: hasFilter, statusFilter: statusFilter, setStatusFilter: setStatusFilter,
						totalCount: totalCount, items: items, archiveItems: archiveItems, statusItems: statusItems,
						typeFilter: typeFilter, setTypeFilter: setTypeFilter, typeList: typeList, typeCounts: typeCounts,
						tagList: tagList, tagShown: tagShown, tagHiddenCount: tagHiddenCount, tagCounts: tagCounts,
						tagFilter: tagFilter, setTagFilter: setTagFilter, tagOpen: tagOpen, setTagOpen: setTagOpen,
						TAG_VISIBLE_MAX: TAG_VISIBLE_MAX, query: query, setQuery: setQuery,
						toggleIn: toggleIn, sumItem: sumItem,
					})
					: null,
				tab === "files" && totalCount
					? h(TypeDistBar, { key: "dist", items: distItems, statusFilter: statusFilter, typeFilter: typeFilter, setTypeFilter: setTypeFilter, toggleIn: toggleIn })
					: null,
				error ? h("div", { className: "smem-err", key: "err", role: "alert" }, "⚠ " + error) : null,
				notice && !error ? h("div", { className: "smem-ok", key: "ok", role: "status" }, "✓ " + notice) : null,
				formOpen
					// 2.5.0（D39）：编辑从「页面内联表单」搬进右侧抽屉。
					// 字段、校验、保存路径一个字没动 —— 换的只是它挂在哪。
					// 为什么要搬：内联表单会把列表顶下去，长正文时整页跟着滚，
					// 「改一条记忆」这件事在视觉上霸占了整屏。
					// 动画用 CSS `animation` 而不是 transition + 二次渲染：mount 即播，
					// 不依赖 requestAnimationFrame（页面不可见时 rAF 不触发，会把抽屉卡在屏幕外）。
					? h("div", { className: "smem-drawer-host", key: "form" }, [
							// 遮罩点一下就关：与「取消」同义，且它挡着列表，不给第二种解释。
							h("div", { className: "smem-drawer-scrim", key: "scrim", onClick: closeForm }),
							h("aside", {
								className: "smem-drawer-panel", key: "panel",
								role: "dialog", "aria-modal": "true",
								"aria-label": editingFile ? t("form.editTitle", { file: editingFile }) : t("form.addTitle"),
							}, [
								h("div", { className: "smem-drawer-head", key: "h" }, [
									h("div", { className: "smem-drawer-title", key: "t" }, editingFile ? t("form.editTitle", { file: editingFile }) : t("form.addTitle")),
									h("button", {
										type: "button", className: "smem-drawer-x", key: "x",
										title: t("card.cancel"), "aria-label": t("card.cancel"),
										onClick: closeForm,
									}, "×"),
								]),
								h("div", { className: "smem-drawer-body", key: "b" }, [
									h("div", { className: "smem-row", key: "cat" }, [
										h("span", { className: "smem-label", key: "l" }, t("form.type")),
										h("div", { className: "smem-chips", key: "chips" }, TYPE_ORDER.map(function (id) {
											const meta = TYPE_META[id];
											return h(Chip, { key: id, typeId: id, label: (meta[0] ? meta[0] + " " : "") + typeLabel(id), on: formType === id, onClick: function () { setFormType(id); } });
										})),
									]),
									h("label", { className: "smem-label", key: "ln" }, t("form.fileName", { type: formType })),
									h("input", { className: "smem-input", key: "tn", value: formName, onChange: function (e) { setFormName(e.target.value); }, placeholder: t("form.fileNamePlaceholder") }),
									h("label", { className: "smem-label", key: "ld" }, t("form.desc")),
									h("input", { className: "smem-input", key: "td", value: formDesc, onChange: function (e) { setFormDesc(e.target.value); }, placeholder: t("form.descPlaceholder") }),
									h("label", { className: "smem-label", key: "lt" }, t("form.tags")),
									h("input", { className: "smem-input", key: "tt", value: formTags, onChange: function (e) { setFormTags(e.target.value); }, placeholder: t("form.tagsPlaceholder") }),
									h("label", { className: "smem-label", key: "lb" }, t("form.body")),
									h("textarea", { className: "smem-textarea smem-drawer-ta", key: "tb", rows: 12, value: formBody, onChange: function (e) { setFormBody(e.target.value); }, placeholder: t("form.bodyPlaceholder") }),
								]),
								h("div", { className: "smem-drawer-foot", key: "f" }, [
									h("button", { type: "button", className: "smem-btn", key: "cancel", disabled: busy, onClick: closeForm }, t("card.cancel")),
									h("button", { type: "button", className: "smem-btn smem-btn-primary", key: "save", disabled: busy, onClick: submit }, busy ? t("card.saving") : t("card.save")),
								]),
							]),
						])
					: null,
				tab === "auto"
					// 主卡同屏（D39）：各自保留运行 / 设置 / 记录三段，只是不再各占一屏。
					// 顺序固定「自动做梦 → 自动归档」：前者要调模型、有 token 成本，先看见它。
					// 3.6.0：三张提醒卡按发生时机排在后面 —— 写后体检（写完记忆）→
					// 时间线阶段提醒（阶段完成）→ 压缩前记忆提醒（上下文快满）；配置键仍是 experimental.*。
					? h("div", { className: "smem-stack smem-view", key: "auto" }, [
							h(AutodreamPanel, { key: "ad", ctx: props.ctx, seg: adSeg, onSeg: setAdSeg }),
							h(ArchiveSettingsPanel, { key: "ar", ctx: props.ctx }),
							h(WriteHygieneLabCard, { key: "writehygiene", ctx: props.ctx }),
							h(TimelineNudgeLabCard, { key: "timelinenudge", ctx: props.ctx }),
							h(PreCompactLabCard, { key: "precompact", ctx: props.ctx }),
						])
					: tab === "star"
					? h("div", { className: "smem-starmap smem-view", key: "starmap" },
							h(StarmapRuntime.StarMap, { ctx: props.ctx }))
					: tab === "health"
					// 冲突在前、体检在后：前者是**要你裁决的有限队列**，后者是一份长清单。
					? h("div", { className: "smem-stack smem-view", key: "health" }, [
							h(NativeHealthSummary, { key: "hsum", report: audit, conf: conflictOk ? conf : null }),
							conflictOk
								? h(ConflictPanel, {
										key: "conflict",
										data: conf,
										loading: confLoad,
										error: confErr,
										bodies: confBodies,
										expanded: confExpanded,
										confirm: confConfirm,
										busyId: confBusy,
										// 逐动作的能力检测：宿主有 list 没 invalidate（版本错配）时按钮要禁用，
										// 不是点了之后才报错。
										tools: {
											list: conflictOk,
											read: !!(conflictOk && typeof conflictRemote.read === "function"),
											invalidate: !!(conflictOk && typeof conflictRemote.invalidate === "function"),
											dismiss: !!(conflictOk && typeof conflictRemote.dismiss === "function"),
											undo: !!(conflictOk && typeof conflictRemote.undo === "function"),
											removeRecord: !!(conflictOk && typeof conflictRemote.removeRecord === "function"),
										},
										onReload: loadConflicts,
										onToggleBodies: toggleConflictBodies,
										onAsk: askConflict,
										onPickFile: pickConflictFile,
										onCancelConfirm: cancelConflictConfirm,
										onRun: runConflictAction,
										onOpenFile: openConflictFile,
									})
								: null,
							h(AuditPanel, { key: "audit", report: audit, busy: auditBusy, onRun: runAudit, standalone: true }),
						])
					: tab === "lab"
					? h("div", { className: "smem-stack smem-view", key: "lab" }, [h(NativeLabHead, { key: "lab-head" }), guideCard, h(LabSettingsPanel, { key: "lab-card", ctx: props.ctx })])
					: tab === "ext"
					// 2.25.0 外部访问（读侧）：白名单 + 逐条勾选 + 只读端点状态。
					? h("div", { className: "smem-stack smem-view", key: "ext" }, [h(ExternalAccessPanel, { key: "ext-card", ctx: props.ctx })])
					: h("div", { className: "smem-view", key: "files" }, filesView),
				// 2.8.0：第三方注入的视图（`settings.memory.starmap` 子槽）。没有占用者时是 null，
				// 一个 div 都不出 —— 所以默认安装下界面与 2.7.0 逐像素相同。
				renderMemoryExtraSlot(props),
				// 2.6.0：复制成功的回执铺在视口下方中央（`position:fixed`，不吃点击，10s 自收，
				// 也能自己点 × 关）。渲染在 `.smem-root` 直属层 —— 别塞进带进场动画的
				// `.smem-view`（那个祖先有 transform，`fixed` 会被改写定位）。
				toast ? h(Toast, { key: "toast", text: toast, closeTitle: t("prompt.close"), onClose: function () { setToast(null); } }) : null,
				// 复制失败时把提示词摊出来手抄；用户手动关（× / 关闭 / 点遮罩）。
				promptFallback ? h(PromptFallbackModal, { key: "prompt-fallback", text: promptFallback, onClose: function () { setPromptFallback(null); } }) : null,
				// 2.12.0：初始记忆提示词复制成功的提醒（下一棒在用户手里：粘进会话发给 agent）。
				guideNotice ? h(InitialGuideNotice, { key: "guide-notice", onClose: function () { setGuideNotice(false); } }) : null,
				// 2.16.0：底部那行仓库链接已搬到头部状态行（StarLink），
				// 角落浮层不再渲染 —— 同一件事不摆第三个入口。
			];
			if (props.dockOutside) {
				return [
					h("div", { className: "smem-scroll", key: "scroll" }, [
						h("div", { className: "smem-root", key: "root" }, contentChildren),
					]),
					tabsBar,
				];
			}
			return h("div", { className: "smem-root" }, [tabsBar].concat(contentChildren));
		}

