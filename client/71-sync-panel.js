		// ════════════════════════════════════════════════════════════════════════
		// 3.1.0 第 5 步 · 跨设备同步卡（「外部访问」页）+ 它自己的样式
		// ════════════════════════════════════════════════════════════════════════
		//
		// 这张卡回答「怎么让两台机器对上」：填主机与远端目录 → 触发一次同步 → 再回下面那张
		// 「跨设备差异」（`70-ext-sync.js`）理它造出来的差异。**顺序是有理由的：先跑，再裁决。**
		//
		// 三条不许变的产品规则：
		//   1. **不主动起子进程**。设备候选（`sync.devices()`）背后是一条 `tailscale`，所以只在
		//      用户点「看看有哪些设备」时才调 —— 进页面就打，等于每次开设置都付一次进程开销。
		//      `available:false`（没装 / 没登录 / 没别的机子）不是错误，是一句人话 + 照旧手打。
		//   2. **拉取 / 推送先预演**（`apply:false`）。报告出来之后那颗按钮才变成「执行…」，
		//      点了还要过二次确认模态 —— 它是这一屏**唯一会覆写真实文件**的路径。
		//   3. **失败不许吞**：`code` + `error` 落在卡片里。`need_confirm` 不是失败，是一句
		//      「首次向这台设备推送」+ 一颗 `[确认并推送]`（带 `confirm:true, apply:true` 重跑）。
		//
		// 数据全走已有的 remote：
		//   - `memory.getSettings()` → `.sync = { host, remotePath }` 与 `.syncDiagnostics`
		//   - `memory.setSettings({ sync: { host } })` → 失焦即存，**一次只带一个键**
		//   - `sync.devices()` → `{ ok, available, devices, reason?, code?, error? }`
		//   - `sync.run({ action, apply?, confirm? })` → `{ ok, action, applied, report, gate?, code?, error? }`
		//
		// `report` 是 markdown。这里**不自己写一个 markdown 解析器**：星图那一套
		// `renderMarkdown` 在 `StarmapRuntime` 那个 IIFE 里（`client-scope-test` 第 7 组盯着这堵墙），
		// 工厂作用域拿不到；所以照 60 / 69 的老办法原样放进等宽的 `<pre>` —— 报告是给人读的
		// 纯文本，多一层解析只会多一处会坏的地方。

		// ── 卡片自己的样式 ─────────────────────────────────────────────────────
		//
		// 为什么不并进 `40-styles.js` 的那一份：那一份是「拼接时就固定的字符串」，本分片在它
		// 之后求值，改不动它。所以照 `11-starmap-styles.js` / 70 的老办法自带一段、幂等注入
		// （同一个 `data-plugin-css` 只挂一次）。
		// 只用宿主 token：`--dsw-alias-*`；不出现 `state-danger-*`（没有这个 token）与 `bg-l*`。
		const SYNC_PANEL_CSS = [
			// 输入框在这一行里吃掉剩余宽度：`.smem-autodream-row` 是 flex + wrap，`.smem-input`
			// 自带 `width:100%`，不收一下就会把旁边那颗按钮顶到下一行（面板 420px 起）。
			".smem-syncp .smem-input{flex:1 1 150px;min-width:0;}",
			// 设备候选**一列**排开（单栏）。用按钮而不是 `Chip` 组件：Chip 表达「开 / 关」，
			// 这里表达「选这台」，而且一行里要装三样东西（主机名 / 系统 / 在线点）。
			".smem-syncp-devlist{display:flex;flex-direction:column;gap:6px;}",
			".smem-syncp-dev{display:flex;align-items:center;gap:8px;width:100%;box-sizing:border-box;text-align:left;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);padding:5px 9px;font-size:12px;cursor:pointer;}",
			".smem-syncp-dev:hover:not(:disabled){border-color:var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2);}",
			".smem-syncp-dev--on{border-color:var(--dsw-alias-brand-primary);}",
			".smem-syncp-devhost{font-weight:600;overflow-wrap:anywhere;}",
			// 在线点：颜色靠背景，尺寸固定 7px（比文字小，不抢眼）。离线是灰的、不是红的 ——
			// 离线不是错误，别拿错误色去喊它。
			".smem-syncp-dot{flex:none;width:7px;height:7px;border-radius:50%;margin-left:auto;background:var(--dsw-alias-label-secondary);}",
			".smem-syncp-dot[data-on=\"1\"]{background:var(--dsw-alias-state-success-primary);}",
			// 首次推送那道门：用 warn 而不是 error —— 它不是失败，是要人点一次头。
			".smem-syncp-gate{display:flex;flex-direction:column;gap:6px;border:1px solid var(--dsw-alias-state-warn-primary,#d97706);border-radius:10px;background:var(--dsw-alias-bg-layer-1);padding:10px 12px;}",
			".smem-syncp-gatetitle{font-size:12.5px;font-weight:600;color:var(--dsw-alias-label-primary);}",
			".smem-syncp-result{display:flex;flex-direction:column;gap:6px;}",
			// 报告：等宽原样。`pre-wrap` 让 markdown 的长行折在卡片里，而不是把面板撑出横向滚动。
			".smem-syncp-report{margin:0;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);padding:8px 10px;max-height:340px;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11.5px;line-height:1.55;}",
		].join("\n");

		/** 幂等注入（同一个 id 只挂一次；`document` 不在时安静跳过，测试环境就这么用）。 */
		function injectSyncPanelStyle() {
			try {
				if (typeof document === "undefined" || !document || typeof document.createElement !== "function") return;
				const tagId = "sage-mem/sync-panel.css";
				if (typeof document.querySelector === "function"
					&& document.querySelector("style[data-plugin-css=" + JSON.stringify(tagId) + "]") !== null) return;
				const tag = document.createElement("style");
				if (tag.dataset) { tag.dataset.plugin = "sage-mem"; tag.dataset.pluginCss = tagId; }
				tag.textContent = SYNC_PANEL_CSS;
				if (document.head && typeof document.head.appendChild === "function") document.head.appendChild(tag);
			} catch (e) { /* 样式注入失败不该让界面白屏 */ }
		}
		injectSyncPanelStyle();

		// ── 卡片 ───────────────────────────────────────────────────────────────

		/**
		 * 「跨设备同步」（3.1.0）—— 挂在「外部访问」页的来件卡之后、「跨设备差异」卡**之前**。
		 *
		 * 为什么在差异卡之前：先「触发一次同步」，再「裁决它产生的差异」。反过来摆的话，
		 * 人得先滚过一列待裁决记录才看得见「其实还没连过远端」这件事。
		 *
		 * 宿主没有 `sync` 面（旧宿主）时**卡还画**，只是按钮禁用并在 title 里点名缺哪个接口 ——
		 * 输入框那半边是 `memory.setSettings`，它跟同步面没关系，仍然有用（配置可以先前置）。
		 * 这与 `70-ext-sync.js` 那张「整块不渲染」不同：那一卡的数据**全部**来自 `conflict` 面，
		 * 画一个空壳只会让人以为同步坏了；这一卡有一半是设置。
		 */
		function ExternalSyncPanelCard(props) {
			const memRemote = stableRemote(props.ctx, "remote.memory");
			const syncRemote = stableRemote(props.ctx, "remote.sync");
			const canRun = !!syncRemote && typeof syncRemote.run === "function";
			const canDevices = !!syncRemote && typeof syncRemote.devices === "function";

			const sSet = react.useState(null); const memSet = sSet[0], setMemSet = sSet[1];
			const sHost = react.useState(""); const hostDraft = sHost[0], setHostDraft = sHost[1];
			const sPath = react.useState(""); const pathDraft = sPath[0], setPathDraft = sPath[1];
			const sDevs = react.useState(null); const devs = sDevs[0], setDevs = sDevs[1];
			const sDevErr = react.useState(""); const devErr = sDevErr[0], setDevErr = sDevErr[1];
			const sBusy = react.useState(""); const busy = sBusy[0], setBusy = sBusy[1];
			const sReport = react.useState(null); const report = sReport[0], setReport = sReport[1];
			const sFail = react.useState(null); const fail = sFail[0], setFail = sFail[1];
			const sNotice = react.useState(""); const notice = sNotice[0], setNotice = sNotice[1];
			const sStaged = react.useState(""); const staged = sStaged[0], setStaged = sStaged[1];
			const sGate = react.useState(null); const gate = sGate[0], setGate = sGate[1];
			const sConfirm = react.useState(null); const confirm = sConfirm[0], setConfirm = sConfirm[1];

			/** 服务端**已保存**的那份（失焦保存只跟它比，不与草稿比）。 */
			const saved = (memSet && memSet.sync) || null;
			const diagnostics = (memSet && Array.isArray(memSet.syncDiagnostics)) ? memSet.syncDiagnostics : [];
			const savedHost = String((saved && saved.host) || "");
			const savedPath = String((saved && saved.remotePath) || "");
			const frozen = busy !== "";

			function load() {
				if (!memRemote || typeof memRemote.getSettings !== "function") {
					setFail({ code: "", error: t("ext.syncPanel.err.noSettings") });
					return;
				}
				Promise.resolve(memRemote.getSettings()).then(function (res) {
					const d = unwrap(res) || {};
					setMemSet(d);
					const sy = d.sync || {};
					setHostDraft(String(sy.host == null ? "" : sy.host));
					setPathDraft(String(sy.remotePath == null ? "" : sy.remotePath));
				}, function (e) { setFail({ code: "", error: detail(e) }); });
			}

			react.useEffect(function () { load(); }, []);

			/**
			 * 存一项。**一次只带一个键**。
			 *
			 * 宿主按整段合并（`{...现有, ...patch}`），两个键一起发就等于替用户改了这次没碰的
			 * 那一项 —— 尤其「远端目录」还在草稿里没失焦的时候。
			 */
			function saveOne(key, value, okMsg) {
				if (!memRemote || typeof memRemote.setSettings !== "function") {
					setFail({ code: "", error: t("ext.syncPanel.err.noSettings") });
					return;
				}
				const patch = key === "host" ? { sync: { host: value } } : { sync: { remotePath: value } };
				if (key === "host") setHostDraft(value); else setPathDraft(value);
				setBusy("save"); setFail(null); setNotice("");
				Promise.resolve(memRemote.setSettings(patch)).then(function (out) {
					setBusy("");
					// `setSettings` 自带 `{ok, settings}`：直接读，**不要** unwrap（68 / 64 同一条）。
					if (out && out.ok === false) {
						setFail({ code: out.code ? String(out.code) : "", error: String(out.error || "") });
						return;
					}
					if (out && out.settings) setMemSet(out.settings);
					setNotice(okMsg || t("ext.syncPanel.saved"));
				}, function (e) {
					setBusy("");
					setFail({ code: "", error: detail(e) });
				});
			}

			/** 失焦即存（仓库惯例）。只在**真的变了**才发请求，否则点进点出会白刷一次提示。 */
			function saveHostIfChanged() {
				const v = String(hostDraft == null ? "" : hostDraft).trim();
				if (v === savedHost) return;
				saveOne("host", v);
			}

			function savePathIfChanged() {
				const v = String(pathDraft == null ? "" : pathDraft).trim();
				if (v === savedPath) return;
				saveOne("remotePath", v);
			}

			/** 回车 = 立即保存并失焦。 */
			function onEnter(handler) {
				return function (e) {
					if (e.key !== "Enter") return;
					e.preventDefault();
					handler();
					if (e.target && typeof e.target.blur === "function") e.target.blur();
				};
			}

			/** 设备候选 —— **只在点按钮时**调（它背后是一条 `tailscale`）。 */
			function loadDevices() {
				if (!canDevices) {
					setDevErr(t("ext.syncPanel.err.noRemote"));
					return;
				}
				setBusy("devices"); setDevErr("");
				Promise.resolve(syncRemote.devices()).then(function (res) {
					setBusy("");
					const d = unwrap(res) || {};
					if (d.ok === false) {
						setDevs(null);
						setDevErr(t("ext.syncPanel.devicesFailed", {
							code: String(d.code || "?"), error: String(d.error || ""),
						}));
						return;
					}
					setDevs({
						available: d.available !== false,
						reason: String(d.reason == null ? "" : d.reason),
						devices: Array.isArray(d.devices) ? d.devices : [],
					});
				}, function (e) {
					setBusy("");
					setDevs(null);
					setDevErr(t("ext.syncPanel.devicesFailed", { code: "", error: detail(e) }));
				});
			}

			/**
			 * 点候选 = 选这台。**点了就存**，不只是填进输入框。
			 *
			 * 理由：`sync.run()` 不带 `host` 时读的是**设置里**的值。只填不存的话，下一步
			 * 「检查」会拿旧的别名去跑 —— 那是「按了没反应」的另一种长相，而且很难自己看出来。
			 */
			function pickDevice(host) {
				const v = String(host == null ? "" : host);
				setHostDraft(v);
				if (v === savedHost) return;
				saveOne("host", v);
			}

			function labelOf(action) {
				return action === "pull"
					? t("ext.syncPanel.pull")
					: (action === "push" ? t("ext.syncPanel.push") : t("ext.syncPanel.check"));
			}

			/**
			 * 一次动作的唯一出口。`apply` / `confirm` **原样**交给宿主：预演与点头都是宿主的
			 * 判据，这一层越权改写等于偷偷替人点了头。
			 */
			function callRun(action, apply, confirmFlag) {
				if (!canRun) {
					setFail({ code: "unsupported", error: t("ext.syncPanel.err.noRemote") });
					return;
				}
				const opts = { action: action };
				// 拉取 / 推送**显式**带 `apply`（预演就是 `apply:false`）：宿主只认 `=== true`，
				// 但请求里写出来这件事本身是给人看的 —— 读日志时不必再猜「没带 = 预演？」。
				// `check` 不写：它没有写盘的路，带一个恒 false 的开关只是噪音。
				if (action !== "check") opts.apply = apply === true;
				if (confirmFlag === true) opts.confirm = true;
				setBusy(apply === true ? "apply" : action);
				setFail(null); setNotice("");
				Promise.resolve(syncRemote.run(opts)).then(function (res) {
					setBusy("");
					setConfirm(null);
					const d = unwrap(res) || {};
					const g = d.gate && typeof d.gate === "object" ? d.gate : null;
					// 门的两种形状都认：结构化码（`ok:false, code:'need_confirm'`）与 `gate.needConfirm`。
					const needConfirm = (d.ok === false && d.code === "need_confirm")
						|| (!!g && g.needConfirm === true);
					const text = String(d.report == null ? "" : d.report);
					if (needConfirm && action === "push") {
						// 不是失败：远端库还没被认过。报告照旧摊开，另给一句人话 + 一颗确认按钮。
						setGate({
							deviceId: String((g && g.deviceId) || ""),
							deviceLabel: String((g && g.deviceLabel) || ""),
						});
						setStaged("");
						setReport(text === "" ? null : { action: action, text: text, applied: false });
						return;
					}
					setGate(null);
					setReport(text === "" ? null : { action: action, text: text, applied: d.applied === true });
					if (d.ok === false) {
						setStaged("");
						setFail({ code: String(d.code || "?"), error: String(d.error || "") });
						return;
					}
					setFail(null);
					if (action === "check") { setStaged(""); setNotice(t("ext.syncPanel.notice.check")); return; }
					if (apply === true) {
						setStaged("");
						setNotice(action === "pull" ? t("ext.syncPanel.notice.pull") : t("ext.syncPanel.notice.push"));
						return;
					}
					// 预演：按钮换成「执行…」，等第二次点击（第二次还要过模态）。
					setStaged(action);
					setNotice(t("ext.syncPanel.notice.preview"));
				}, function (e) {
					setBusy("");
					setConfirm(null);
					setFail({ code: "", error: detail(e) });
				});
			}

			/** 一颗动作按钮。`staged` 的那颗升成主按钮：下一步该点哪个，一眼看得出来。 */
			function actionButton(action, label, onClick) {
				return h("button", {
					type: "button",
					className: "smem-btn smem-btn-xs" + (staged === action ? " smem-btn-primary" : ""),
					key: action,
					disabled: frozen || !canRun,
					title: canRun ? undefined : t("ext.syncPanel.err.noRemote"),
					onClick: onClick,
				}, label);
			}

			function deviceListBlock() {
				if (devErr) return h("div", { className: "smem-err", key: "deverr" }, "⚠ " + devErr);
				if (!devs) return null;
				if (devs.available === false) {
					// 降级路径：这不是错误，是一句人话；输入框照旧手打。
					return h("div", { className: "smem-muted", key: "reason" },
						devs.reason === "" ? t("ext.syncPanel.devicesUnavailable") : devs.reason);
				}
				if (devs.devices.length === 0) {
					return h("div", { className: "smem-muted", key: "none" }, t("ext.syncPanel.devicesNone"));
				}
				return h("div", { className: "smem-syncp-devlist", key: "list" }, devs.devices.map(function (d, i) {
					const host = String((d && d.host) || "");
					const online = !!d && d.online === true;
					const ips = d && Array.isArray(d.ips) ? d.ips.join(", ") : "";
					const tip = String((d && d.dnsName) || host) + (ips === "" ? "" : " · " + ips);
					return h("button", {
						type: "button",
						className: "smem-syncp-dev" + (hostDraft === host ? " smem-syncp-dev--on" : ""),
						key: "dev-" + i + "-" + host,
						disabled: frozen,
						title: tip,
						onClick: function () { pickDevice(host); },
					}, [
						h("span", { className: "smem-syncp-devhost", key: "h" }, host === "" ? "?" : host),
						d && d.os ? h("span", { className: "smem-muted", key: "o" }, String(d.os)) : null,
						h("span", {
							className: "smem-syncp-dot", key: "dot",
							"data-on": online ? "1" : "0",
							"aria-hidden": "true",
						}),
						h("span", { className: "smem-muted", key: "st" },
							online ? t("ext.syncPanel.deviceOnline") : t("ext.syncPanel.deviceOffline")),
					]);
				}));
			}

			function gateBlock() {
				if (!gate) return null;
				const who = gate.deviceLabel !== ""
					? gate.deviceLabel + (gate.deviceId === "" ? "" : "（" + gate.deviceId + "）")
					: t("ext.syncPanel.gate.noDevice");
				return h("div", { className: "smem-syncp-gate", key: "gate" }, [
					h("div", { className: "smem-syncp-gatetitle", key: "t" }, t("ext.syncPanel.gate.title")),
					h("div", { className: "smem-autodream-note", key: "b" }, t("ext.syncPanel.gate.body", { who: who })),
					h("div", { className: "smem-row", key: "acts" }, [
						h("button", {
							type: "button", className: "smem-btn smem-btn-xs smem-btn-primary", key: "yes",
							disabled: frozen,
							onClick: function () { callRun("push", true, true); },
						}, t("ext.syncPanel.gate.yes")),
						h("button", {
							type: "button", className: "smem-btn smem-btn-xs", key: "no",
							disabled: frozen,
							onClick: function () { setGate(null); },
						}, t("ext.syncPanel.gate.cancel")),
					]),
				]);
			}

			function confirmBlock() {
				if (!confirm) return null;
				const isPull = confirm.action === "pull";
				return h(Confirm, {
					key: "confirm",
					title: isPull ? t("ext.syncPanel.confirm.pullTitle") : t("ext.syncPanel.confirm.pushTitle"),
					confirmLabel: t("ext.syncPanel.confirm.yes"),
					busyLabel: t("ext.syncPanel.confirm.busy"),
					busy: busy === "apply",
					danger: true,
					onCancel: function () { setConfirm(null); },
					onConfirm: function () { callRun(confirm.action, true, false); },
				}, [
					h("div", { key: "body" }, isPull
						? t("ext.syncPanel.confirm.pullBody")
						: t("ext.syncPanel.confirm.pushBody")),
				]);
			}

			function resultBlock() {
				if (!report) {
					return h("div", { className: "smem-autodream-note", key: "none" }, t("ext.syncPanel.empty"));
				}
				return h("div", { className: "smem-syncp-result", key: "res" }, [
					h("div", { className: "smem-autodream-row", key: "head" }, [
						h("span", { className: "smem-autodream-key", key: "k" }, t("ext.syncPanel.report.title")),
						h("span", { className: "smem-muted", key: "kind" }, report.action === "check"
							? t("ext.syncPanel.report.preview")
							: (report.applied ? t("ext.syncPanel.report.applied") : t("ext.syncPanel.report.preview"))),
					]),
					// markdown 原样（见文件头：不在这里再写一个解析器）。
					h("pre", { className: "smem-syncp-report", key: "pre" },
						report.text === "" ? t("ext.syncPanel.report.empty") : report.text),
				]);
			}

			const busyText = busy === "check" ? t("ext.syncPanel.busy.check")
				: busy === "devices" ? t("ext.syncPanel.busy.devices")
					: busy === "save" ? t("ext.syncPanel.busy.save")
						: busy === "apply" ? t("ext.syncPanel.busy.apply")
							: busy === "pull" ? t("ext.syncPanel.busy.pull")
								: busy === "push" ? t("ext.syncPanel.busy.push")
									: "";
			const statusText = busy !== ""
				? busyText
				: (staged !== ""
					? t("ext.syncPanel.status.staged", { action: labelOf(staged) })
					// 跑过一次之后别再说「还没跑过」——报告就在下面，两句话会互相打脸。
					: (report
						? t("ext.syncPanel.status.done", { action: labelOf(report.action) })
						: t("ext.syncPanel.status.idle")));

			return h("div", { className: "smem-syncp smem-module-card" }, [
				h("div", { className: "smem-modcard-head", key: "head" }, [
					h("span", { className: "smem-modcard-title", key: "t" }, t("ext.syncPanel.title")),
					h("span", { className: "smem-modcard-status", key: "s" }, statusText),
				]),
				h("div", { className: "smem-autodream-note", key: "what" }, t("ext.syncPanel.what")),

				// ── 主机 + 设备候选 ──
				h("div", { className: "smem-autodream-sec", key: "host" }, [
					h("div", { className: "smem-autodream-row", key: "row" }, [
						h("span", { className: "smem-autodream-key", key: "k" }, t("ext.syncPanel.host")),
						h("input", {
							className: "smem-input", key: "i", type: "text",
							value: hostDraft,
							placeholder: t("ext.syncPanel.hostPlaceholder"),
							onChange: function (e) { setHostDraft(e.target.value); },
							onBlur: saveHostIfChanged,
							onKeyDown: onEnter(saveHostIfChanged),
						}),
						h("button", {
							type: "button", className: "smem-btn smem-btn-xs", key: "dev",
							disabled: frozen || !canDevices,
							title: canDevices ? undefined : t("ext.syncPanel.err.noRemote"),
							onClick: loadDevices,
						}, t("ext.syncPanel.devices")),
					]),
					h("div", { className: "smem-autodream-note", key: "hint" }, t("ext.syncPanel.hostHint")),
					deviceListBlock(),
				]),

				// ── 远端记忆目录 ──
				h("div", { className: "smem-autodream-sec", key: "path" }, [
					h("div", { className: "smem-autodream-row", key: "row" }, [
						h("span", { className: "smem-autodream-key", key: "k" }, t("ext.syncPanel.remotePath")),
						h("input", {
							className: "smem-input", key: "i", type: "text",
							value: pathDraft,
							placeholder: t("ext.syncPanel.remotePathPlaceholder"),
							onChange: function (e) { setPathDraft(e.target.value); },
							onBlur: savePathIfChanged,
							onKeyDown: onEnter(savePathIfChanged),
						}),
					]),
					h("div", { className: "smem-autodream-note", key: "hint" }, t("ext.syncPanel.pathHint")),
				]),

				// ── 三个动作 ──
				h("div", { className: "smem-autodream-sec", key: "acts" }, [
					h("div", { className: "smem-row", key: "row" }, [
						actionButton("check", t("ext.syncPanel.check"), function () {
							if (busy !== "") return;
							callRun("check", false, false);
						}),
						actionButton("pull", staged === "pull" ? t("ext.syncPanel.pullApply") : t("ext.syncPanel.pull"), function () {
							if (busy !== "") return;
							// 第二次点击只开模态；**真正写盘**在模态的确认键上。
							if (staged === "pull") { setConfirm({ action: "pull" }); return; }
							callRun("pull", false, false);
						}),
						actionButton("push", staged === "push" ? t("ext.syncPanel.pushApply") : t("ext.syncPanel.push"), function () {
							if (busy !== "") return;
							if (staged === "push") { setConfirm({ action: "push" }); return; }
							callRun("push", false, false);
						}),
					]),
					h("div", { className: "smem-autodream-note", key: "hint" }, t("ext.syncPanel.actionsHint")),
				]),

				// ── 结果 ──
				h("div", { className: "smem-autodream-sec", key: "result" }, [resultBlock()]),

				gateBlock(),
				confirmBlock(),
				fail
					? h("div", { className: "smem-err", key: "fail" }, "⚠ " + (fail.code === ""
						? String(fail.error)
						: t("ext.syncPanel.failed", { code: String(fail.code), error: String(fail.error) })))
					: null,
				notice ? h("div", { className: "smem-ok", key: "ok" }, "✓ " + notice) : null,
				diagnostics.length > 0
					? h("div", { className: "smem-err", key: "diag" }, "⚠ " + diagnostics.join(" · "))
					: null,
			]);
		}
