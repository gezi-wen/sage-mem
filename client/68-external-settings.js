		/**
		 * 「外部访问」一屏（2.25.0）—— **读侧**：把白名单内的记忆导出成副本，本机其他 agent 只能读它。
		 *
		 * 为什么单开一屏而不是塞进「实验性」：这一屏控制的是**谁能看见我的记忆**，不是选材
		 * 也不是预算。它出事的样子和前两屏都不一样 —— 「本不该给外面看的那条，被导出去了」。
		 * 用户必须能一眼看到「现在暴露了几条」，并且能一条条关掉。
		 *
		 * 数据全走已有的 remote：
		 *   - `memory.getSettings()` → `{ external, externalDiagnostics, ... }`（设置是生效值，**不进重启**）
		 *   - `memory.externalStatus()` → 暴露条目数 / 名单 / 最近一轮 / 端点状态（只读）
		 *   - `memory.listFiles()` → 逐条勾选的那个列表
		 *   - `memory.setSettings({ external })` → 补丁式保存；返回 `{ ok, settings, restartRequired }`
		 *
		 * ⚠️ **白名单判据不在客户端复制一份**：哪些条目现在算暴露，由宿主 `externalStatus().exposedNames`
		 * 直接给（它就是副本目录里的实际内容）。客户端只负责「勾 / 取消 → 写成 include / exclude」，
		 * 判据仍然只有 `lib/mirror/policy.js` 一处 —— 面板算一套、导出算另一套，正是要避免的那种漂移。
		 */
		/**
		 * DSH 原生主题（2026-12-18）：外部访问主卡 · 「当前规则覆盖」条。
		 * 数据全部来自后端：listFiles() 每行带 exposedBy（由 lib/mirror/policy.js 的 exposedByOf 判），
		 * 这里只数「exposedBy 既不是 none 也不是 exclude」的条数 —— 不在前端复刻任何白名单判据（含义、标签维度、大小写全由后端定）。
		 * 关闭时 exposedBy 仍是规则预测（exposedByOf 不看 enabled），所以覆盖条能显示「开启后会导出多少」；
		 * 老宿主不返回 exposedBy 时：开启中用 status.exposedNames.length，关闭时显示「—」不编数。
		 */
		function ExternalCoverage(props) {
			const total = props.total || 0;
			const known = props.covered != null;
			const n = known ? props.covered : 0;
			const pct = known && total > 0 ? Math.round(n / total * 100) : 0;
			return h("div", { className: "smem-cov", role: "group", "aria-label": t("cov.aria", { n: known ? n : "—", total: total }) }, [
				h("div", { className: "smem-cov-head", key: "head" }, [
					h("span", { className: "smem-cov-title", key: "t" }, t("cov.title")),
					h("span", { className: "smem-cov-num", key: "n" }, [h("b", { key: "b" }, known ? String(n) : "—"), t("cov.num", { n: "", total: total })]),
					h("span", { className: "smem-cov-pct", key: "p" }, known && total > 0 ? pct + "%" : "—"),
				]),
				h("div", { className: "smem-cov-bar", key: "bar", role: "img", "aria-label": t("cov.aria", { n: known ? n : "—", total: total }) }, [
					h("i", { key: "i", style: { width: (known && total > 0 ? (n / total * 100) : 0).toFixed(1) + "%" } }),
				]),
				h("div", { className: "smem-cov-foot", key: "foot" }, !known ? t("cov.footUnknown") : (props.enabled ? t("cov.footOn") : t("cov.footOff"))),
			]);
		}

		function ExternalAccessPanel(props) {
			const remote = stableRemote(props.ctx, "remote.memory");
			const sSet = react.useState(null); const memSet = sSet[0], setMemSet = sSet[1];
			const sStatus = react.useState(null); const status = sStatus[0], setStatus = sStatus[1];
			const sFiles = react.useState([]); const files = sFiles[0], setFiles = sFiles[1];
			// 「读不到」与「没有」必须分开显示：把失败画成空态，用户会以为页面坏了（审计 P1-7）。
			const sFilesErr = react.useState(""); const filesErr = sFilesErr[0], setFilesErr = sFilesErr[1];
			const sStatusErr = react.useState(""); const statusErr = sStatusErr[0], setStatusErr = sStatusErr[1];
			const sTags = react.useState(""); const tagDraft = sTags[0], setTagDraft = sTags[1];
			// 2.29.0：按名字搜文件、直接勾进白名单 —— 记忆一多，靠下面那个长列表翻太慢。
			const sFind = react.useState(""); const findDraft = sFind[0], setFindDraft = sFind[1];
			const sPort = react.useState(""); const portDraft = sPort[0], setPortDraft = sPort[1];
			const sPoll = react.useState(""); const pollDraft = sPoll[0], setPollDraft = sPoll[1];
			const sBusy = react.useState(false); const busy = sBusy[0], setBusy = sBusy[1];
			const sErr = react.useState(null); const err = sErr[0], setErr = sErr[1];
			const sNotice = react.useState(""); const notice = sNotice[0], setNotice = sNotice[1];

			const ext = (memSet && memSet.external) || null;
			const enabled = !!(ext && ext.enabled);
			const prefixes = (ext && ext.prefixes) || [];
			const exposedNames = (status && status.exposedNames) || [];
			const exposed = new Set(exposedNames);
			const endpoint = (status && status.endpoint) || null;

			// 标签切分直接用 `50-shared-ui.js` 的 `parseTagInput`（认 `,` `，` `、`，剥 YAML 字符，截断）。
			//
			// 这里曾经复制过一份 `parseTagsOf`，理由写的是「50 在内层作用域、68 够不着」——**那是错的**。
			// `client/*.js` 拼成的是**同一个 factory 作用域**（`scripts/build-client.mjs` 只是逐字节拼接），
			// `50` 与 `68` 的顶层声明同级。2026-12-04 那次白屏的真凶是另一次全局替换（`enabled` 未定义），
			// 与这里无关。2026-12-04 晚（2.29.1）删掉复制品、改回调用。

			/** 前缀候选：默认那两个 + 另外两类（面板把「不给」也画出来，免得以为漏了）。 */
			const PREFIX_CHOICES = ["project_", "reference_", "user_", "feedback_"];

			/**
			 * 搜索命中的文件（最多 8 条）。
			 *
			 * 名字与描述都参与匹配、大小写不敏感；空查询**不返回任何东西** ——
			 * 一进来就把整库铺开，等于把下面那张完整清单复制一遍。
			 */
			const findQuery = String(findDraft || "").trim().toLowerCase();
			const findMatches = findQuery === ""
				? []
				: files.filter(function (f) {
					const name = String((f && f.file) || "").toLowerCase();
					const desc = String((f && f.description) || "").toLowerCase();
					return name.indexOf(findQuery) >= 0 || desc.indexOf(findQuery) >= 0;
				}).slice(0, 8);

			function load() {
				if (!remote || typeof remote.getSettings !== "function") {
					setErr(t("ext.err.noSettings"));
					return;
				}
				Promise.resolve(remote.getSettings()).then(function (res) {
					const d = unwrap(res) || {};
					setMemSet(d);
					const cur = d.external || {};
					setTagsOf(cur.tags);
					setPortDraft(String(typeof cur.port === "number" ? cur.port : ""));
					setPollDraft(String(typeof cur.pollSeconds === "number" ? cur.pollSeconds : ""));
				}, function (e) { setErr(String((e && e.message) || e)); });
				if (typeof remote.externalStatus === "function") {
					Promise.resolve(remote.externalStatus()).then(function (res) {
						setStatus(unwrap(res) || {}); setStatusErr("");
					}, function (e) { setStatusErr(String((e && e.message) || e)); });
				}
				if (typeof remote.listFiles === "function") {
					Promise.resolve(remote.listFiles()).then(function (res) {
						setFiles(Array.isArray(unwrap(res)) ? unwrap(res) : []); setFilesErr("");
					}, function (e) { setFilesErr(String((e && e.message) || e)); });
				}
			}

			function setTagsOf(list) { setTagDraft((Array.isArray(list) ? list : []).join(", ")); }

			react.useEffect(function () { load(); }, []);

			/**
			 * 状态每 15 秒自刷一次。
			 *
			 * 「最近一轮」是宿主那边在写的（每 45 秒一轮），页面只在进页与保存后读一次 ——
			 * 开着坐十分钟，卡上还写着「还没有导出过」（审计 P1-6）。
			 */
			react.useEffect(function () {
				if (!enabled) return undefined;
				const id = setInterval(function () { refreshStatus(); }, 15000);
				return function () { clearInterval(id); };
			}, [enabled]);

			/** 保存一段 `external` 补丁。`setSettings` 自带 `{ok, settings}`，不要过 unwrap。 */
			/**
			 * 保存后**统一回读**一次设置（2.29.0）。
			 *
			 * 为什么不再信任 `setSettings` 返回值里的 `settings`：2026-12-04 实测，
			 * 点开关之后后端确实关掉了（端点停了），但界面仍是「已开启」——
			 * 返回的那份快照与落盘结果对不上，前端拿它 setState 就等于把旧值又画了一遍。
			 * 回读的代价是一次 RPC，换来的是「界面永远等于服务端」。
			 */
			function reloadSettings() {
				if (!remote || typeof remote.getSettings !== "function") return;
				Promise.resolve(remote.getSettings()).then(function (res) {
					const d = unwrap(res) || {};
					setMemSet(d);
					// 回读只覆盖草稿里**没有未保存修改**的那几个 —— 这里保守起见，只在草稿为空时回填，
					// 免得把用户正在输入的内容冲掉。
					if (String(tagDraft || "").trim() === "") setTagsOf((d.external || {}).tags);
				}, function () { /* 回读失败不动界面：最坏是这次点击看起来没生效，下次操作会再读 */ });
			}

			function saveExternal(patch, okMsg) {
				if (!remote || typeof remote.setSettings !== "function") { setErr(t("ext.err.noSettings")); return; }
				setBusy(true); setErr(null); setNotice("");
				Promise.resolve(remote.setSettings({ external: patch })).then(function (out) {
					setBusy(false);
					if (out && out.ok === false) { setErr(out.error || t("ext.err.rejected")); return; }
					reloadSettings();
					// 保存完立刻重读状态：暴露条数与端点都要马上反映出来（宿主那边已经 refresh 过）。
					refreshStatus();
					refreshFiles();
					setNotice(okMsg);
				}, function (e) {
					setBusy(false);
					setErr(String((e && e.message) || e));
				});
			}

			function refreshStatus() {
				if (!remote || typeof remote.externalStatus !== "function") return;
				Promise.resolve(remote.externalStatus()).then(function (res) {
					setStatus(unwrap(res) || {}); setStatusErr("");
				}, function () { /* 同上 */ });
			}

			/** 界面改版：设置存下后重读一次文件清单 —— 每行的 exposedBy 是后端按新规则算的，覆盖条据它更新。 */
			function refreshFiles() {
				if (!remote || typeof remote.listFiles !== "function") return;
				Promise.resolve(remote.listFiles()).then(function (res) {
					setFiles(Array.isArray(unwrap(res)) ? unwrap(res) : []); setFilesErr("");
				}, function () { /* 读不到就维持旧清单，覆盖条不编数 */ });
			}

			function toggleEnabled() {
				saveExternal({ enabled: enabled ? 0 : 1 }, enabled ? t("ext.notice.off") : t("ext.notice.on"));
			}

			/** 前缀整类开关：在数组里加 / 减一项，其余原样（顺序按 PREFIX_CHOICES 归一）。 */
			function togglePrefix(prefix) {
				const has = prefixes.some(function (p) { return String(p).toLowerCase() === prefix.toLowerCase(); });
				const next = has
					? prefixes.filter(function (p) { return String(p).toLowerCase() !== prefix.toLowerCase(); })
					: prefixes.concat([prefix]);
				saveExternal({ prefixes: next }, t("ext.notice.prefix"));
			}

			/** 标签白名单：逗号分隔（中英文逗号都收）。空 = 不按标签开放。 */
			function saveTags() {
				// 走共享的 parseTagInput：认半角逗号、全角逗号与顿号，并剥掉 YAML 里有语法含义的字符。
				// 旧实现只切 `[,，]`，中文输入法敲出的「记忆系统、发布」会被当成一个标签（审计 P3-1）。
				saveExternal({ tags: parseTagInput(tagDraft) }, t("ext.notice.saved"));
			}

			/**
			 * 失焦即保存（2.29.0）。
			 *
			 * 为什么去掉那三个「保存」按钮：同一屏三个同等权重的主按钮，等于没有主操作，
			 * 用户不知道点哪个才对（2026-12-04 用户反馈）。改成「改完离开就存」，
			 * 并**只在真的变了**才发请求 —— 否则点一下输入框再点走，就会白刷一次提示。
			 */
			function saveTagsIfChanged() {
				const next = parseTagInput(tagDraft);
				const cur = (ext && Array.isArray(ext.tags) ? ext.tags : []).map(function (s) { return String(s).trim(); }).filter(function (s) { return s !== ""; });
				if (next.join("\u0000") === cur.join("\u0000")) return;
				saveTags();
			}

			/** 回车 = 立即保存并失焦（不用等用户点到别处）。 */
			function submitOnEnter(handler) {
				return function (e) {
					if (e.key !== "Enter") return;
					e.preventDefault();
					handler();
					if (e.target && typeof e.target.blur === "function") e.target.blur();
				};
			}

			/**
			 * 某个文件**现在是否在白名单里** —— 直接读后端给的 `exposedBy`。
			 *
			 * 2.30.0 起前端**不再自己算**：判据只有 `lib/mirror/policy.js` 的 `exposedByOf` 一处。
			 * 之前那份复制品（按 include / exclude / prefixes / tags 现算）曾经漏掉 tags 维度、
			 * 大小写口径也与后端不同 —— 症状是「勾着但没导出去」，或者反过来。
			 *
			 * `exposedBy` 缺省（旧宿主不返回）时按 `'none'` 处理：宁可少勾，也不假装。
			 */
			function isIncluded(name) {
				const n = String(name);
				const hit = (files || []).filter(function (f) { return String(f && f.file) === n; })[0];
				if (!hit || typeof hit.exposedBy !== "string") return false;
				// ⚠️ `'exclude'` 表示「被显式排除」，不是「勾上」—— 只判 `!== 'none'` 会把它画成勾选态
				// （2026-12-04 实验室里抓到：一条被排除的记忆显示成勾着）。
				return hit.exposedBy !== "none" && hit.exposedBy !== "exclude";
			}

			/**
			 * 逐条勾选：勾上 → include、取消 → exclude（同时从另一侧摘掉，免得两份名单都记着它）。
			 * 「取消」写的是 exclude 而不是「什么都不做」—— 前缀整类打开时，只有 exclude 能压过它。
			 *
			 * 先本地改、再发请求：点击瞬间就要看见变化，等服务端回来才动等于没反馈。
			 * 请求失败时 `saveExternal` 会设错误，下一次回读把界面纠正回真实值。
			 */
			function toggleFile(name) {
				if (!ext) return;
				const include = (ext.include || []).filter(function (n) { return n !== name; });
				const exclude = (ext.exclude || []).filter(function (n) { return n !== name; });
				if (isIncluded(name)) exclude.push(name);
				else include.push(name);
				setMemSet({ ...memSet, external: { ...ext, include: include, exclude: exclude } });
				saveExternal({ include: include, exclude: exclude }, t("ext.notice.file"));
			}

			function savePort() {
				const raw = String(portDraft == null ? "" : portDraft).trim();
				const n = Number(raw);
				if (raw === "" || !Number.isInteger(n) || n < 1024 || n > 65535) { setErr(t("ext.err.port")); return; }
				saveExternal({ port: n }, enabled ? t("ext.notice.port") : t("ext.notice.saved"));
			}

			/** 轮询间隔（15–600 秒）。它是第二道保险：目录事件漏了也有它兜底。 */
			function savePoll() {
				const raw = String(pollDraft == null ? "" : pollDraft).trim();
				const n = Number(raw);
				if (raw === "" || !Number.isInteger(n) || n < 15 || n > 600) { setErr(t("ext.err.poll")); return; }
				saveExternal({ pollSeconds: n }, t("ext.notice.poll"));
			}

			/** 只有值真的变了才发请求（失焦被触发得很频繁，空写一次会刷掉提示条）。 */
			function savePortIfChanged() {
				const n = Number(String(portDraft == null ? "" : portDraft).trim());
				if (!Number.isInteger(n) || n === (ext && ext.port)) return;
				savePort();
			}

			function savePollIfChanged() {
				const n = Number(String(pollDraft == null ? "" : pollDraft).trim());
				if (!Number.isInteger(n) || n === (ext && ext.pollSeconds)) return;
				savePoll();
			}

			const statusText = busy
				? t("lab.action.saving")
				: (enabled
					? t("ext.status.on", { count: exposedNames.length })
					: t("ext.status.off"));

			// 端点那两行是纯派生，搬到 69-ext-endpoint.js（措辞里有三条产品规则，放一起才看得见）。
			const epLines = endpointLinesOf(status, statusErr);
			const lastLine = epLines.lastLine;
			const endpointLine = epLines.endpointLine;

return h("div", { className: "smem-external smem-stack" }, [
				h("div", { className: "smem-module-card", key: "main" }, [
				h("div", { className: "smem-modcard-head", key: "head" }, [
					h(Switch, {
						key: "sw",
						on: enabled,
						label: t("ext.switch"),
						title: enabled ? t("ext.switch.onTitle") : t("ext.switch.offTitle"),
						disabled: busy || !memSet,
						onClick: toggleEnabled,
					}),
					h("span", { className: "smem-modcard-title", key: "t" }, t("ext.title")),
					h("span", { className: "smem-modcard-status", key: "s" }, statusText),
				]),

				h("div", { className: "smem-autodream-sec", key: "what" }, [
					h("div", { className: "smem-autodream-note", key: "p1" }, t("ext.what1")),
					h("div", { className: "smem-autodream-note", key: "p2" }, t("ext.what2")),
				]),

				// ── 界面改版：当前规则覆盖（活动记忆里按后端 exposedBy 判为会导出的条数）──
				h(ExternalCoverage, {
					key: "cov",
					enabled: enabled,
					total: (files || []).length,
					covered: (function () {
						const hasBy = (files || []).some(function (f) { return f && typeof f.exposedBy === "string"; });
						if (hasBy) return (files || []).filter(function (f) { return f && typeof f.exposedBy === "string" && f.exposedBy !== "none" && f.exposedBy !== "exclude"; }).length;
						return enabled ? exposedNames.length : null;
					})(),
				}),

				// ── 白名单：按前缀整类 ──
				h("div", { className: "smem-autodream-sec", key: "prefix" }, [
					h("div", { className: "smem-autodream-key", key: "k" }, t("ext.prefixes")),
					h("div", { className: "smem-chips", key: "chips" }, PREFIX_CHOICES.map(function (p) {
						const on = prefixes.some(function (x) { return String(x).toLowerCase() === p.toLowerCase(); });
						return h(Chip, {
							key: p,
							label: p + "*",
							on: on,
							onClick: function () { if (!busy && memSet) togglePrefix(p); },
						});
					})),
					h("div", { className: "smem-autodream-note", key: "hint" }, t("ext.prefixesHint")),
				]),

				// ── 按名字搜索并加入（2.29.0）──
				// 用户原话：记忆一多，靠下面那张长清单翻太慢 —— 要在前缀区下面直接搜到某一条。
				// 命中的行与下面「逐条勾选」走同一个 `toggleFile`，两处状态天然一致。
				h("div", { className: "smem-autodream-sec", key: "find" }, [
					h("div", { className: "smem-autodream-key", key: "k" }, t("ext.find")),
					h("input", {
						className: "smem-input", key: "q", type: "search",
						value: findDraft,
						disabled: busy || !memSet,
						placeholder: t("ext.findPlaceholder"),
						onChange: function (e) { setFindDraft(e.target.value); },
					}),
					findQuery === ""
						? null
						: (findMatches.length === 0
							? h("div", { className: "smem-muted", key: "none" }, t("ext.findNone"))
							: h("div", { className: "smem-ext-list", key: "hits" }, findMatches.map(function (f) {
								const name = String(f && f.file ? f.file : "");
								const on = isIncluded(name);
								return h("label", { className: "smem-ext-row" + (on ? " smem-ext-row--on" : ""), key: "hit-" + name, title: String((f && f.description) || "") }, [
									h("input", {
										type: "checkbox", key: "c", checked: on,
										disabled: busy || !memSet,
										onChange: function () { toggleFile(name); },
									}),
									h("span", { className: "smem-ext-name", key: "n" }, name),
									h("span", { className: "smem-muted", key: "d" }, String((f && f.description) || "").slice(0, 60)),
								]);
							}))),
				]),

				// ── 白名单：按标签 ──
				h("div", { className: "smem-autodream-sec", key: "tags" }, [
					h("div", { className: "smem-autodream-row", key: "r" }, [
						h("span", { className: "smem-autodream-key", key: "k" }, t("ext.tags")),
						h("input", {
							className: "smem-input", key: "i", type: "text",
							value: tagDraft,
							disabled: busy || !memSet,
							placeholder: t("ext.tagsPlaceholder"),
							onChange: function (e) { setTagDraft(e.target.value); },
							onBlur: saveTagsIfChanged,
							onKeyDown: submitOnEnter(saveTagsIfChanged),
						}),
					]),
					h("div", { className: "smem-autodream-note", key: "hint" }, t("ext.tagsHint")),
				]),

				// ── 逐条勾选 ──
				h("div", { className: "smem-autodream-sec", key: "files" }, [
					h("div", { className: "smem-autodream-key", key: "k" }, t("ext.files")),
					h("div", { className: "smem-autodream-note", key: "hint" }, t("ext.filesHint")),
					filesErr
						? h("div", { className: "smem-err", key: "readErr" }, "⚠ " + t("ext.filesReadFailed", { error: filesErr }))
						: (files.length === 0
							? h("div", { className: "smem-muted", key: "empty" }, t("ext.filesEmpty"))
							: h("div", { className: "smem-ext-list", key: "list" }, files.map(function (f) {
								const name = String(f && f.file ? f.file : "");
								const on = isIncluded(name);
								return h("label", { className: "smem-ext-row" + (on ? " smem-ext-row--on" : ""), key: name, title: String((f && f.description) || "") }, [
									h("input", {
										type: "checkbox", key: "c", checked: on,
										disabled: busy || !memSet,
										onChange: function () { toggleFile(name); },
									}),
									h("span", { className: "smem-ext-name", key: "n" }, name),
									h("span", { className: "smem-muted", key: "d" }, String((f && f.description) || "").slice(0, 60)),
								]);
							}))),
					enabled && exposed.size > 0
						? h("div", { className: "smem-autodream-note", key: "count" }, t("ext.exposed", { count: exposed.size }))
						: null,
					// 关着的时候把话说清楚：勾选是「打开后要导出什么」，不是「现在已经在导出」
					// （审计 P0-2：关掉开关后界面还写着「实际暴露 N 条」，自相矛盾）。
					!enabled
						? h("div", { className: "smem-autodream-note", key: "off" }, t("ext.exposedOff"))
						: null,
				]),

				// ── 端点与最近一轮 ──
				h("div", { className: "smem-autodream-sec", key: "endpoint" }, [
					h("div", { className: "smem-autodream-row", key: "r" }, [
						h("span", { className: "smem-autodream-key", key: "k" }, t("ext.port")),
						h("input", {
							className: "smem-input smem-num", key: "i", type: "number", min: 1024, max: 65535, step: 1,
							value: portDraft,
							disabled: busy || !memSet,
							onChange: function (e) { setPortDraft(e.target.value); },
							onBlur: savePortIfChanged,
							onKeyDown: submitOnEnter(savePortIfChanged),
						}),
					]),
					h("div", { className: "smem-autodream-row", key: "poll" }, [
						h("span", { className: "smem-autodream-key", key: "k" }, t("ext.poll")),
						h("input", {
							className: "smem-input smem-num", key: "i", type: "number", min: 15, max: 600, step: 5,
							value: pollDraft,
							disabled: busy || !memSet,
							onChange: function (e) { setPollDraft(e.target.value); },
							onBlur: savePollIfChanged,
							onKeyDown: submitOnEnter(savePollIfChanged),
						}),
						h("span", { className: "smem-muted", key: "u" }, t("ext.unit.seconds")),
					]),
					h("div", { className: "smem-autodream-note", key: "ep" }, t("ext.endpointLabel") + " " + endpointLine),
					h("div", { className: "smem-autodream-note", key: "last" }, lastLine),
					status && status.mirrorDir
						? h("div", { className: "smem-autodream-note", key: "dir" }, t("ext.dir", { dir: status.mirrorDir }))
						: null,
					// 2.31.0：MCP 是客户端驱动的，端点推不进对方的上下文 —— 能做的「被动」只有
					// 连接时的 instructions 与「用户把它贴进规则文件」。这一行给的是后者。
					h("div", { className: "smem-row", key: "guide" }, [
						h("button", {
							type: "button", className: "smem-btn smem-btn-xs",
							title: t("ext.guide.copied"),
							onClick: function () {
								Promise.resolve(copyPromptText(externalGuideText(ext && ext.port))).then(function (ok) {
									if (ok === true) setNotice(t("ext.guide.copied"));
									else setErr(t("ext.intake.err.noClipboard"));
								}, function () { setErr(t("ext.intake.err.noClipboard")); });
							},
						}, t("ext.guide.copy")),
					]),
					status && Array.isArray(status.errors) && status.errors.length > 0
						? h("div", { className: "smem-err", key: "errs" }, "⚠ " + status.errors.join(" · "))
						: null,
					(memSet && Array.isArray(memSet.externalDiagnostics) && memSet.externalDiagnostics.length > 0)
						? h("div", { className: "smem-err", key: "diag" }, "⚠ " + memSet.externalDiagnostics.join(" · "))
						: null,
				]),

			]),

			// ── 2.26.0 写侧：外部来件 ──
			// 与主卡**平级**：以前它嵌在主卡里面，三层边框（外卡 → 分区 → 内卡）挤在一起（审计 P2-3）。
			h(ExternalIntakeCard, { key: "intake", ctx: props.ctx }),

			// ── 3.1.0 跨设备同步：先把这次同步跑起来 ──
			// 与来件卡平级，且**排在差异卡之前**：先「触发一次同步」，再「裁决它产生的差异」。
			// 反过来摆的话，人得先滚过一列待裁决记录，才看得见「其实还没连过远端」这件事。
			// 卡本身在 `71-sync-panel.js` —— 它自带样式，且要跟 `sync.run` 的三种动作一起看。
			h(ExternalSyncPanelCard, { key: "syncPanel", ctx: props.ctx }),

			// ── 3.0.0 跨设备同步：撞车的地方 ──
			// 与来件卡平级（同一件事的两个方向：外面的东西进不进我的库 / 我的库与别的设备
			// 对不上时听谁的）。卡本身在 `70-ext-sync.js` —— 它要跟 `smemLineDiff` 一起看。
			h(ExternalSyncCard, { key: "sync", ctx: props.ctx }),

				err ? h("div", { className: "smem-err", key: "err" }, "⚠ " + err) : null,
				notice ? h("div", { className: "smem-ok", key: "ok" }, "✓ " + notice) : null,
			]);
		}
