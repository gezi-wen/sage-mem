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
		function ExternalAccessPanel(props) {
			const remote = stableRemote(props.ctx, "remote.memory");
			const sSet = react.useState(null); const memSet = sSet[0], setMemSet = sSet[1];
			const sStatus = react.useState(null); const status = sStatus[0], setStatus = sStatus[1];
			const sFiles = react.useState([]); const files = sFiles[0], setFiles = sFiles[1];
			const sTags = react.useState(""); const tagDraft = sTags[0], setTagDraft = sTags[1];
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

			/** 前缀候选：默认那两个 + 另外两类（面板把「不给」也画出来，免得以为漏了）。 */
			const PREFIX_CHOICES = ["project_", "reference_", "user_", "feedback_"];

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
						setStatus(unwrap(res) || {});
					}, function () { /* 状态读不到不影响设置那一半 */ });
				}
				if (typeof remote.listFiles === "function") {
					Promise.resolve(remote.listFiles()).then(function (res) {
						setFiles(Array.isArray(unwrap(res)) ? unwrap(res) : []);
					}, function () { /* 列表读不到就只显示开关与端点 */ });
				}
			}

			function setTagsOf(list) { setTagDraft((Array.isArray(list) ? list : []).join(", ")); }

			react.useEffect(function () { load(); }, []);

			/** 保存一段 `external` 补丁。`setSettings` 自带 `{ok, settings}`，不要过 unwrap。 */
			function saveExternal(patch, okMsg) {
				if (!remote || typeof remote.setSettings !== "function") { setErr(t("ext.err.noSettings")); return; }
				setBusy(true); setErr(null); setNotice("");
				Promise.resolve(remote.setSettings({ external: patch })).then(function (out) {
					setBusy(false);
					if (out && out.ok === false) { setErr(out.error || t("ext.err.rejected")); return; }
					if (out && out.settings) {
						setMemSet(out.settings);
						const cur = out.settings.external || {};
						setTagsOf(cur.tags);
						setPortDraft(String(typeof cur.port === "number" ? cur.port : ""));
						setPollDraft(String(typeof cur.pollSeconds === "number" ? cur.pollSeconds : ""));
					}
					// 保存完立刻重读状态：暴露条数与端点都要马上反映出来（宿主那边已经 refresh 过）。
					refreshStatus();
					setNotice(okMsg);
				}, function (e) {
					setBusy(false);
					setErr(String((e && e.message) || e));
				});
			}

			function refreshStatus() {
				if (!remote || typeof remote.externalStatus !== "function") return;
				Promise.resolve(remote.externalStatus()).then(function (res) {
					setStatus(unwrap(res) || {});
				}, function () { /* 同上 */ });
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
				const list = String(tagDraft == null ? "" : tagDraft)
					.split(/[,，]/)
					.map(function (s) { return s.trim(); })
					.filter(function (s) { return s !== ""; });
				saveExternal({ tags: list }, t("ext.notice.saved"));
			}

			/**
			 * 逐条勾选：勾上 → include、取消 → exclude（同时从另一侧摘掉，免得两份名单都记着它）。
			 * 「取消」写的是 exclude 而不是「什么都不做」—— 前缀整类打开时，只有 exclude 能压过它。
			 */
			function toggleFile(name) {
				if (!ext) return;
				const include = (ext.include || []).filter(function (n) { return n !== name; });
				const exclude = (ext.exclude || []).filter(function (n) { return n !== name; });
				if (exposed.has(name)) exclude.push(name);
				else include.push(name);
				saveExternal({ include: include, exclude: exclude }, t("ext.notice.file"));
			}

			function savePort() {
				const raw = String(portDraft == null ? "" : portDraft).trim();
				const n = Number(raw);
				if (raw === "" || !Number.isInteger(n) || n < 1024 || n > 65535) { setErr(t("ext.err.port")); return; }
				saveExternal({ port: n }, t("ext.notice.port"));
			}

			/** 轮询间隔（15–600 秒）。它是第二道保险：目录事件漏了也有它兜底。 */
			function savePoll() {
				const raw = String(pollDraft == null ? "" : pollDraft).trim();
				const n = Number(raw);
				if (raw === "" || !Number.isInteger(n) || n < 15 || n > 600) { setErr(t("ext.err.poll")); return; }
				saveExternal({ pollSeconds: n }, t("ext.notice.poll"));
			}

			const statusText = busy
				? t("lab.action.saving")
				: (enabled
					? t("ext.status.on", { count: exposedNames.length })
					: t("ext.status.off"));

			/** 最近一轮那一行：没有导出过就明说「还没跑过」，不要显示成 0 秒前。 */
			const lastLine = !status || !status.lastExportAt
				? t("ext.lastExport.never")
				: t("ext.lastExport", {
					time: new Date(status.lastExportAt).toLocaleTimeString(),
					written: status.written, unchanged: status.unchanged, deleted: status.deleted,
				});

			const endpointLine = !endpoint
				? t("ext.endpoint.off")
				: (endpoint.listening
					? t("ext.endpoint.on", { url: endpoint.url })
					: (endpoint.error ? t("ext.endpoint.error", { error: endpoint.error }) : t("ext.endpoint.off")));

			return h("div", { className: "smem-external smem-module-card" }, [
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
						}),
						h("button", {
							type: "button", className: "smem-btn smem-btn-primary", key: "save",
							disabled: busy || !memSet, onClick: saveTags,
						}, busy ? t("lab.action.saving") : t("lab.action.save")),
					]),
					h("div", { className: "smem-autodream-note", key: "hint" }, t("ext.tagsHint")),
				]),

				// ── 逐条勾选 ──
				h("div", { className: "smem-autodream-sec", key: "files" }, [
					h("div", { className: "smem-autodream-key", key: "k" }, t("ext.files")),
					h("div", { className: "smem-autodream-note", key: "hint" }, t("ext.filesHint")),
					files.length === 0
						? h("div", { className: "smem-muted", key: "empty" }, t("ext.filesEmpty"))
						: h("div", { className: "smem-ext-list", key: "list" }, files.map(function (f) {
							const name = String(f && f.file ? f.file : "");
							const on = exposed.has(name);
							return h("label", { className: "smem-ext-row" + (on ? " smem-ext-row--on" : ""), key: name, title: String((f && f.description) || "") }, [
								h("input", {
									type: "checkbox", key: "c", checked: on,
									disabled: busy || !memSet,
									onChange: function () { toggleFile(name); },
								}),
								h("span", { className: "smem-ext-name", key: "n" }, name),
								h("span", { className: "smem-muted", key: "d" }, String((f && f.description) || "").slice(0, 60)),
							]);
						})),
					exposed.size > 0
						? h("div", { className: "smem-autodream-note", key: "count" }, t("ext.exposed", { count: exposed.size }))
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
						}),
						h("button", {
							type: "button", className: "smem-btn smem-btn-primary", key: "save",
							disabled: busy || !memSet, onClick: savePort,
						}, busy ? t("lab.action.saving") : t("lab.action.save")),
					]),
					h("div", { className: "smem-autodream-row", key: "poll" }, [
						h("span", { className: "smem-autodream-key", key: "k" }, t("ext.poll")),
						h("input", {
							className: "smem-input smem-num", key: "i", type: "number", min: 15, max: 600, step: 5,
							value: pollDraft,
							disabled: busy || !memSet,
							onChange: function (e) { setPollDraft(e.target.value); },
						}),
						h("span", { className: "smem-muted", key: "u" }, t("ext.unit.seconds")),
						h("button", {
							type: "button", className: "smem-btn smem-btn-primary", key: "save",
							disabled: busy || !memSet, onClick: savePoll,
						}, busy ? t("lab.action.saving") : t("lab.action.save")),
					]),
					h("div", { className: "smem-autodream-note", key: "ep" }, t("ext.endpointLabel") + " " + endpointLine),
					h("div", { className: "smem-autodream-note", key: "last" }, lastLine),
					status && status.mirrorDir
						? h("div", { className: "smem-autodream-note", key: "dir" }, t("ext.dir", { dir: status.mirrorDir }))
						: null,
					status && Array.isArray(status.errors) && status.errors.length > 0
						? h("div", { className: "smem-err", key: "errs" }, "⚠ " + status.errors.join(" · "))
						: null,
					(memSet && Array.isArray(memSet.externalDiagnostics) && memSet.externalDiagnostics.length > 0)
						? h("div", { className: "smem-err", key: "diag" }, "⚠ " + memSet.externalDiagnostics.join(" · "))
						: null,
				]),

				// ── 2.26.0 写侧：外部来件 ──
				h(ExternalIntakeCard, { key: "intake", ctx: props.ctx }),

				err ? h("div", { className: "smem-err", key: "err" }, "⚠ " + err) : null,
				notice ? h("div", { className: "smem-ok", key: "ok" }, "✓ " + notice) : null,
			]);
		}

		/**
		 * 「外部来件」卡（2.26.0 写侧）—— 别的 agent 提交过来的东西，一条一条等人批。
		 *
		 * 三条不许变的产品规则：
		 *   1. **先批后写**：插件不会自动把任何外来内容写进主库；`patch` 更是永远不自动写，
		 *      只给一段「建议」，由人复制过去。
		 *   2. **提案每次现算**（宿主侧算）：主库随时会变，缓存一份提案等于让面板说旧话。
		 *   3. **拒绝不删**：原件留在 `intake/agents/<来源>/rejected/`，理由进报告。
		 */
		function ExternalIntakeCard(props) {
			const remote = stableRemote(props.ctx, "remote.memory");
			const sOv = react.useState(null); const ov = sOv[0], setOv = sOv[1];
			const sBusy = react.useState(""); const busy = sBusy[0], setBusy = sBusy[1];
			const sErr = react.useState(null); const err = sErr[0], setErr = sErr[1];
			const sNotice = react.useState(""); const notice = sNotice[0], setNotice = sNotice[1];
			const sReports = react.useState(false); const reportsOpen = sReports[0], setReportsOpen = sReports[1];

			function load() {
				if (!remote || typeof remote.externalSubmissions !== "function") {
					setErr(t("ext.intake.err.noRemote"));
					return;
				}
				Promise.resolve(remote.externalSubmissions()).then(function (res) {
					setOv(unwrap(res) || { pending: 0, items: [], scanError: "", reports: [] });
				}, function (e) { setErr(String((e && e.message) || e)); });
			}

			react.useEffect(function () { load(); }, []);

			/** 批准 / 拒绝一条。批准只对 `create` 有效，其余动作宿主会回原因。 */
			function act(kind, id) {
				const fn = kind === "approve" ? remote && remote.intakeApprove : remote && remote.intakeReject;
				if (typeof fn !== "function") { setErr(t("ext.intake.err.noRemote")); return; }
				setBusy(id); setErr(null); setNotice("");
				const args = kind === "approve" ? [id] : [id, t("ext.intake.rejectReason")];
				Promise.resolve(fn.apply(remote, args)).then(function (out) {
					setBusy("");
					const r = unwrap(out) || out || {};
					if (r.ok === false) { setErr(r.error || t("ext.intake.err.rejected")); load(); return; }
					setNotice(kind === "approve"
						? t("ext.intake.notice.approved", { file: r.targetFile || "" })
						: t("ext.intake.notice.rejected"));
					load();
				}, function (e) { setBusy(""); setErr(String((e && e.message) || e)); });
			}

			/** patch 的「复制建议」：只复制「建议改成」那一段，不复制整份 patch。 */
			function copySuggestion(text) {
				const clip = typeof navigator !== "undefined" ? navigator.clipboard : null;
				if (!clip || typeof clip.writeText !== "function") { setErr(t("ext.intake.err.noClipboard")); return; }
				Promise.resolve(clip.writeText(String(text || ""))).then(function () {
					setNotice(t("ext.intake.notice.copied"));
				}, function () { setErr(t("ext.intake.err.noClipboard")); });
			}

			const items = (ov && ov.items) || [];
			const reports = (ov && ov.reports) || [];
			const ACTION_LABEL = {
				create: t("ext.intake.action.create"),
				conflict: t("ext.intake.action.conflict"),
				manual: t("ext.intake.action.manual"),
				reject: t("ext.intake.action.reject"),
			};

			return h("div", { className: "smem-intake smem-module-card" }, [
				h("div", { className: "smem-modcard-head", key: "head" }, [
					h("span", { className: "smem-modcard-title", key: "t" }, t("ext.intake.title")),
					h("span", { className: "smem-modcard-status", key: "s" }, t("ext.intake.pending", { count: items.length })),
				]),

				h("div", { className: "smem-autodream-sec", key: "what" }, [
					h("div", { className: "smem-autodream-note", key: "p1" }, t("ext.intake.what1")),
					h("div", { className: "smem-autodream-note", key: "p2" }, t("ext.intake.what2")),
				]),

				ov && ov.scanError ? h("div", { className: "smem-err", key: "scan" }, "⚠ " + ov.scanError) : null,

				items.length === 0
					? h("div", { className: "smem-muted", key: "empty" }, t("ext.intake.empty"))
					: h("div", { className: "smem-intake-list", key: "list" }, items.map(function (it) {
						const disabled = busy === it.id;
						const buttons = [];
						if (it.action === "create") {
							buttons.push(h("button", {
								type: "button", className: "smem-btn smem-btn-primary", key: "ok",
								disabled: disabled || !!ov.scanError,
								onClick: function () { act("approve", it.id); },
							}, t("ext.intake.approve")));
						}
						if (it.action === "manual" && it.suggestion) {
							buttons.push(h("button", {
								type: "button", className: "smem-btn", key: "copy",
								disabled: disabled,
								onClick: function () { copySuggestion(it.suggestion); },
							}, t("ext.intake.copySuggestion")));
						}
						buttons.push(h("button", {
							type: "button", className: "smem-btn", key: "no",
							disabled: disabled,
							onClick: function () { act("reject", it.id); },
						}, t("ext.intake.reject")));

						return h("div", { className: "smem-intake-row", key: it.id }, [
							h("div", { className: "smem-intake-line", key: "l" }, [
								h("span", { className: "smem-intake-src", key: "src" }, it.source || "?"),
								h("span", { className: "smem-muted", key: "kind" }, it.kind === "patch" ? t("ext.intake.kind.patch") : t("ext.intake.kind.new")),
								h("span", { className: "smem-intake-name", key: "n" }, it.targetFile || it.name || ""),
								h("span", { className: "smem-intake-badge smem-intake-badge--" + String(it.action || ""), key: "a" }, ACTION_LABEL[it.action] || String(it.action || "")),
							]),
							h("div", { className: "smem-intake-why", key: "w" }, it.reason || ""),
							it.excerpt ? h("div", { className: "smem-intake-excerpt", key: "e" }, it.excerpt) : null,
							h("div", { className: "smem-intake-actions", key: "b" }, buttons),
						]);
					})),

				reports.length > 0
					? h("div", { className: "smem-autodream-sec", key: "reports" }, [
						h("button", {
							type: "button", className: "smem-btn", key: "toggle",
							onClick: function () { setReportsOpen(!reportsOpen); },
						}, reportsOpen ? t("ext.intake.reports.hide") : t("ext.intake.reports.show", { count: reports.length })),
						reportsOpen
							? h("div", { className: "smem-intake-reports", key: "list" }, reports.map(function (r) {
								return h("pre", { className: "smem-intake-report", key: r.name }, r.text);
							}))
							: null,
					])
					: null,

				err ? h("div", { className: "smem-err", key: "err" }, "⚠ " + err) : null,
				notice ? h("div", { className: "smem-ok", key: "ok" }, "✓ " + notice) : null,
			]);
		}
