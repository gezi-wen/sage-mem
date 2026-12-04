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

			/**
			 * patch 的「复制建议」：只复制「建议改成」那一段，不复制整份 patch。
			 *
			 * 走 `56-health-prompt.js` 的 `copyPromptText`：它带 `execCommand` 降级。
			 * 只认 `navigator.clipboard` 的写法在**局域网 http 部署（非安全上下文）下必然失败** ——
			 * 同一个产品里两处复制行为不同，用户只会觉得「这里坏了」（2.29.1 统一）。
			 */
			function copySuggestion(text) {
				Promise.resolve(copyPromptText(String(text == null ? "" : text))).then(function (ok) {
					if (ok === true) setNotice(t("ext.intake.notice.copied"));
					else setErr(t("ext.intake.err.noClipboard"));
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
