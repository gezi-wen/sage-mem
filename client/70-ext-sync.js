		// ════════════════════════════════════════════════════════════════════════
		// 3.0.0 第 4 步 · 跨设备差异卡（外部访问页）+ 行级 diff 纯函数
		// ════════════════════════════════════════════════════════════════════════
		//
		// 这一屏**不发明任何新机制**：记录的形状 / 状态机 / 读写函数都是 `conflicts.js` 里
		// 跑了很久的那一套（面板「库健康 → 冲突队列」是它的第一个消费者）。这里做的是三件事：
		//   ① 把「跨设备造成的冲突」从同一张队列里**按来源筛出来**（`origin === 'sync'`）；
		//   ② 让两份正文能**逐行对比**，而不只是摊开两段并排；
		//   ③ 给三个裁决动作（留本地 / 留远端 / 手工合并）接上界面，语义照设计稿 §3.4。
		//
		// 为什么单独一个分片：它同时有**纯函数**（diff）与**一张卡**，而 68 只是「挂载点」。
		// 顺序上 68 在前、本分片在后 —— 没关系：整个 client 是一个 IIFE，所有分片在首次
		// 渲染之前就全部求值完，68 的渲染函数里引用 `ExternalSyncCard` 时它早就存在了。

		// ── 行级 diff（纯函数，无 React、无 IO）────────────────────────────────

		/** 单侧超过这个行数就不做逐行对比：只报行数，让用户各自去看（设计稿 §3.3）。 */
		const SMEM_DIFF_MAX_LINES = 2000;

		/**
		 * 剥掉公共前后缀之后，中间还剩超过这个行数就退化成「整块删 + 整块增」。
		 *
		 * 为什么需要这道退化：LCS 是 O(n·m)。两侧各 800 行就是 64 万个格子（Int32 表约
		 * 2.5 MB），已经是我们愿意在面板里花的极限。退化之后仍然回答得了「哪一段两边不一样」，
		 * 只是不再逐行对齐 —— 而 800 行以上的大段改写，逐行对齐本来也没有人看得下去。
		 */
		const SMEM_DIFF_LCS_MAX = 800;

		/** 差异块前后各保留几行上下文；其余折成一行「跳过 N 行」。 */
		const SMEM_DIFF_CONTEXT = 3;

		/**
		 * 正文 → 行数组。
		 *
		 * 行尾先归一（`\r\n` 与单独 `\r` 都变 `\n`）：同一份记忆在两台机器上各存过一次，
		 * 就可能一边 CRLF 一边 LF。按行尾切会得到「每一行都不同」——那是**假差异**，
		 * 比不做 diff 更误导人。
		 *
		 * 末尾那一个换行不算多一行：`"a\n"` 与 `"a"` 都是 1 行（编辑器里的行号也是这么数的）。
		 */
		function smemDiffLinesOf(text) {
			const s = String(text == null ? "" : text).replace(/\r\n?/g, "\n");
			if (s === "") return [];
			const lines = s.split("\n");
			if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
			return lines;
		}

		/**
		 * 两段（已剥掉公共前后缀的）行数组的 LCS 对齐。
		 *
		 * 返回 `{ tag: 'ctx'|'del'|'ins', text, i?, j? }`，`i` / `j` 是**段内**下标，
		 * 由调用方加上前后缀的偏移换成 1 起算的行号。
		 */
		function smemDiffLcsOf(a, b) {
			const n = a.length;
			const m = b.length;
			const w = m + 1;
			// 从后往前填：dp[i][j] = a[i..] 与 b[j..] 的 LCS 长度。表 ≤ (800+1)² 个 Int32。
			const dp = new Int32Array((n + 1) * w);
			for (let i = n - 1; i >= 0; i--) {
				for (let j = m - 1; j >= 0; j--) {
					dp[i * w + j] = a[i] === b[j]
						? dp[(i + 1) * w + (j + 1)] + 1
						: Math.max(dp[(i + 1) * w + j], dp[i * w + (j + 1)]);
				}
			}
			const out = [];
			let i = 0;
			let j = 0;
			while (i < n && j < m) {
				if (a[i] === b[j]) { out.push({ tag: "ctx", text: a[i], i: i, j: j }); i++; j++; }
				// 相等时先「删」再「增」：差异块里永远是 − 在上、+ 在下（设计稿 §3.3 的示意顺序）。
				else if (dp[(i + 1) * w + j] >= dp[i * w + (j + 1)]) { out.push({ tag: "del", text: a[i], i: i }); i++; }
				else { out.push({ tag: "ins", text: b[j], j: j }); j++; }
			}
			while (i < n) { out.push({ tag: "del", text: a[i], i: i }); i++; }
			while (j < m) { out.push({ tag: "ins", text: b[j], j: j }); j++; }
			return out;
		}

		/**
		 * 退化路径：整块删 + 整块增，不做逐行对齐（见 `SMEM_DIFF_LCS_MAX` 的理由）。
		 *
		 * 保留它是**有意的**：一段 2000 行的改写用 LCS 会慢，而结果对人也没有意义 ——
		 * 「这一整段被换掉了」就是事实。退化时行号仍然准确（删的行给本地号、增的行给远端号）。
		 */
		function smemDiffBlockOf(a, b) {
			const out = [];
			for (let i = 0; i < a.length; i++) out.push({ tag: "del", text: a[i], i: i });
			for (let j = 0; j < b.length; j++) out.push({ tag: "ins", text: b[j], j: j });
			return out;
		}

		/**
		 * 行级逐行对比（U3 / U4 的被测对象）。
		 *
		 * @param {string} aText 「本地」那一版（`conflict.read` 的 `onDisk`）
		 * @param {string} bText 「远端」那一版（`conflict.read` 的 `incoming`）
		 * @param {{ context?: number | 'all' }} [options] 上下文行数，默认 3；`'all'` = 不折叠
		 * @returns {{
		 *   tooBig: boolean,
		 *   aLines: number, bLines: number,
		 *   same: boolean,
		 *   ops: Array<{tag: 'ctx'|'del'|'ins'|'skip', text: string, aLine?: number, bLine?: number, count?: number}>,
		 *   full: Array<{tag: 'ctx'|'del'|'ins', text: string, aLine?: number, bLine?: number}>,
		 *   folded: number,
		 * }}
		 *
		 * 三种「特殊返回」都写在这里，免得调用方各猜一套：
		 *   - `tooBig: true` → 任一侧超过 2000 行，`ops` / `full` 为空，界面只说行数；
		 *   - `same: true` → 两侧逐行相同，`ops` 为空（铺一屏一样的正文没有意义），`full` 是全文；
		 *   - `tag: 'skip'` → 折叠标记，`count` 是被跳过（两侧一致）的行数，`text` 恒为空串。
		 *
		 * 行号一律 1 起算：`del` 给 `aLine`、`ins` 给 `bLine`、`ctx` 两个都给。
		 */
		function smemLineDiff(aText, bText, options) {
			const opts = options || {};
			const context = opts.context === "all"
				? -1
				: (typeof opts.context === "number" && opts.context >= 0
					? Math.floor(opts.context)
					: SMEM_DIFF_CONTEXT);
			const a = smemDiffLinesOf(aText);
			const b = smemDiffLinesOf(bText);

			if (a.length > SMEM_DIFF_MAX_LINES || b.length > SMEM_DIFF_MAX_LINES) {
				return { tooBig: true, aLines: a.length, bLines: b.length, same: false, ops: [], full: [], folded: 0 };
			}

			// ① 公共前后缀：跨设备冲突绝大多数只是「某一处不一样」，先剥掉两头，LCS 只看见那一段。
			const shorter = Math.min(a.length, b.length);
			let head = 0;
			while (head < shorter && a[head] === b[head]) head++;
			let tail = 0;
			while (tail < shorter - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;

			const amid = a.slice(head, a.length - tail);
			const bmid = b.slice(head, b.length - tail);
			const rows = [];
			for (let k = 0; k < head; k++) rows.push({ tag: "ctx", text: a[k], aLine: k + 1, bLine: k + 1 });
			const mid = (amid.length > SMEM_DIFF_LCS_MAX || bmid.length > SMEM_DIFF_LCS_MAX)
				? smemDiffBlockOf(amid, bmid)
				: smemDiffLcsOf(amid, bmid);
			for (let k = 0; k < mid.length; k++) {
				const m = mid[k];
				if (m.tag === "ctx") rows.push({ tag: "ctx", text: m.text, aLine: head + m.i + 1, bLine: head + m.j + 1 });
				else if (m.tag === "del") rows.push({ tag: "del", text: m.text, aLine: head + m.i + 1 });
				else rows.push({ tag: "ins", text: m.text, bLine: head + m.j + 1 });
			}
			// 后缀：a 的第 k 行对应 b 的第 `bLen - (aLen - k)` 行（两边尾部是同一段）。
			for (let k = a.length - tail; k < a.length; k++) {
				rows.push({ tag: "ctx", text: a[k], aLine: k + 1, bLine: b.length - (a.length - k) + 1 });
			}

			const same = rows.every(function (r) { return r.tag === "ctx"; });
			if (same) {
				return { tooBig: false, aLines: a.length, bLines: b.length, same: true, ops: [], full: rows, folded: 0 };
			}
			if (context < 0) {
				return { tooBig: false, aLines: a.length, bLines: b.length, same: false, ops: rows.slice(), full: rows, folded: 0 };
			}

			// ② 只留差异块 ±context 行：**逐个**差异行标记，两个差异块离得远时中间会折起来。
			const keep = [];
			for (let i = 0; i < rows.length; i++) keep.push(false);
			for (let i = 0; i < rows.length; i++) {
				if (rows[i].tag === "ctx") continue;
				const from = Math.max(0, i - context);
				const to = Math.min(rows.length - 1, i + context);
				for (let k = from; k <= to; k++) keep[k] = true;
			}
			const ops = [];
			let folded = 0;
			let skipped = 0;
			for (let i = 0; i < rows.length; i++) {
				if (keep[i]) {
					if (skipped > 0) { ops.push({ tag: "skip", text: "", count: skipped }); folded += skipped; skipped = 0; }
					ops.push(rows[i]);
				} else skipped++;
			}
			if (skipped > 0) { ops.push({ tag: "skip", text: "", count: skipped }); folded += skipped; }

			return { tooBig: false, aLines: a.length, bLines: b.length, same: false, ops: ops, full: rows, folded: folded };
		}

		// ── 卡片自己的样式 ─────────────────────────────────────────────────────
		//
		// 为什么不并进 `40-styles.js` 的那一份：那一份是「拼接时就固定的字符串」，本分片在它
		// 之后求值，改不动它。所以这里照 `11-starmap-styles.js` 的老办法自带一段、幂等注入
		// （同一个 `data-plugin-css` 只挂一次）—— 唯一的代价是它进快照里的 `<style>`，
		// 于是改这里会让**全部屏**的哈希一起变（快照套件头注已说明这一点）。
		const EXT_SYNC_CSS = [
			".smem-sync-list{display:flex;flex-direction:column;gap:8px;}",
			".smem-sync-item{display:flex;flex-direction:column;gap:4px;padding:8px 10px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;}",
			".smem-sync-line{display:flex;align-items:center;gap:4px;flex-wrap:wrap;font-size:12px;}",
			".smem-sync-host{font-weight:600;color:var(--dsw-alias-label-primary);}",
			".smem-sync-file{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere;}",
			".smem-sync-why{font-size:11.5px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere;}",
			".smem-sync-acts{display:flex;gap:6px;flex-wrap:wrap;margin-top:2px;}",
			".smem-sync-diff{display:flex;flex-direction:column;gap:4px;margin-top:4px;}",
			".smem-sync-diffhead{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:11.5px;}",
			// 单栏 diff 流：行号 / 符号 / 正文三列，**不并排双栏**（面板 420px 起，双栏中文会碎成一列字）。
			".smem-sync-diffbody{border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-layer-1);max-height:320px;overflow:auto;padding:4px 0;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11.5px;line-height:1.55;}",
			".smem-diff-row{display:flex;gap:6px;padding:0 8px;white-space:pre-wrap;overflow-wrap:anywhere;}",
			".smem-diff-n{flex:none;width:34px;text-align:right;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums;}",
			".smem-diff-sign{flex:none;width:9px;text-align:center;color:var(--dsw-alias-label-secondary);}",
			".smem-diff-text{flex:1;min-width:0;color:var(--dsw-alias-label-primary);}",
			// 差异行只强调**符号那一位**：整行染红会让一屏里几十行都在喊（彩色面积要小）。
			".smem-diff-del{background:var(--dsw-alias-bg-layer-2);}",
			".smem-diff-ins{background:var(--dsw-alias-bg-layer-2);}",
			".smem-diff-del .smem-diff-sign{color:var(--dsw-alias-state-error-primary);font-weight:600;}",
			".smem-diff-ins .smem-diff-sign{color:var(--dsw-alias-state-success-primary);font-weight:600;}",
			".smem-diff-skip{padding:2px 8px;font-size:11px;color:var(--dsw-alias-label-secondary);}",
		].join("\n");

		/** 幂等注入（同一个 id 只挂一次；`document` 不在时安静跳过，测试环境就这么用）。 */
		function injectExtSyncStyle() {
			try {
				if (typeof document === "undefined" || !document || typeof document.createElement !== "function") return;
				const tagId = "sage-mem/ext-sync.css";
				if (typeof document.querySelector === "function"
					&& document.querySelector("style[data-plugin-css=" + JSON.stringify(tagId) + "]") !== null) return;
				const tag = document.createElement("style");
				if (tag.dataset) { tag.dataset.plugin = "sage-mem"; tag.dataset.pluginCss = tagId; }
				tag.textContent = EXT_SYNC_CSS;
				if (document.head && typeof document.head.appendChild === "function") document.head.appendChild(tag);
			} catch (e) { /* 样式注入失败不该让界面白屏 */ }
		}
		injectExtSyncStyle();

		// ── 卡片 ───────────────────────────────────────────────────────────────

		/**
		 * 「跨设备差异」（3.0.0 第 4 步）—— 挂在「外部访问」页的来件卡之后。
		 *
		 * 三条不许变的产品规则：
		 *   1. **只列 `origin === 'sync'` 且还开着的记录**。`autodream` 造的冲突、以及没有
		 *      `origin` 的老记录一条都不许进来 —— 后者是「同步撞车」吗？不知道，那就别猜。
		 *      也不能靠 `kind` 猜：拉取与推送两边都写 `kind:'external_change'`，而 autodream
		 *      的 `external_change` 语义上也是「两边都动过」。类别词在 `note` 里，原样显示。
		 *   2. **留本地 / 留远端必须二次确认**（两个动作都会盖掉一份真实文件），「手工合并」
		 *      不弹模态 —— 它一个字节都不写。
		 *   3. **失败不许吞**：`code` + `error` 落在**出错的那一条卡片里**，不是整屏一条。
		 *
		 * 宿主没有 conflict 面（旧宿主）时整张卡不渲染：这一卡的全部数据都来自那个面，
		 * 画一个空壳只会让人以为「同步功能坏了」。
		 */
		function ExternalSyncCard(props) {
			const remote = stableRemote(props.ctx, "remote.conflict");
			const listable = !!remote && typeof remote.list === "function";
			const sItems = react.useState(null); const items = sItems[0], setItems = sItems[1];
			const sErr = react.useState(""); const err = sErr[0], setErr = sErr[1];
			const sNotice = react.useState(""); const notice = sNotice[0], setNotice = sNotice[1];
			const sBusy = react.useState(""); const busy = sBusy[0], setBusy = sBusy[1];
			const sOpen = react.useState({}); const open = sOpen[0], setOpen = sOpen[1];
			const sDiffs = react.useState({}); const diffs = sDiffs[0], setDiffs = sDiffs[1];
			const sAll = react.useState({}); const allRows = sAll[0], setAllRows = sAll[1];
			const sConfirm = react.useState(null); const confirm = sConfirm[0], setConfirm = sConfirm[1];
			const sItemErr = react.useState({}); const itemErr = sItemErr[0], setItemErr = sItemErr[1];

			/** 拉队列并**只留跨设备那几条**。 */
			function load() {
				if (!listable) return;
				Promise.resolve(remote.list()).then(function (res) {
					const d = unwrap(res) || {};
					if (d.ok === false) {
						setItems(null);
						setErr(t("ext.sync.err.list", { code: String(d.code || "?"), error: String(d.error || "") }));
						return;
					}
					const rows = Array.isArray(d.items) ? d.items : [];
					setItems(rows.filter(function (it) {
						return !!it && it.origin === "sync" && it.status === "open";
					}));
					setErr("");
				}, function (e) {
					setItems(null);
					setErr(t("ext.sync.err.list", { code: "", error: detail(e) }));
				});
			}

			react.useEffect(function () { load(); }, []);

			/** 记一条**这一条**的错。 */
			function failOf(id, text) {
				setItemErr(function (prev) {
					const next = Object.assign({}, prev);
					next[id] = text;
					return next;
				});
			}

			function clearOf(id) {
				setItemErr(function (prev) {
					if (!Object.prototype.hasOwnProperty.call(prev, id)) return prev;
					const next = Object.assign({}, prev);
					delete next[id];
					return next;
				});
			}

			/** 展开 / 收起逐行对比。第一次展开才去取两份正文（列表里不搬运 96 KB 的记录）。 */
			function toggleDiff(item) {
				const id = String(item && item.id ? item.id : "");
				if (id === "") return;
				if (open[id] === true) {
					const next = Object.assign({}, open);
					delete next[id];
					setOpen(next);
					return;
				}
				const opened = Object.assign({}, open);
				opened[id] = true;
				setOpen(opened);
				if (diffs[id]) return; // 取过就不再打一次 RPC
				if (!remote || typeof remote.read !== "function") {
					failOf(id, t("ext.sync.err.read", { code: "unsupported", error: "conflict.read" }));
					return;
				}
				setBusy(id);
				clearOf(id);
				Promise.resolve(remote.read({ id: id })).then(function (res) {
					setBusy("");
					const d = unwrap(res) || {};
					if (d.ok === false || !d.record) {
						failOf(id, t("ext.sync.err.read", { code: String(d.code || "?"), error: String(d.error || "") }));
						return;
					}
					// a = 本地（onDisk）、b = 远端（incoming）：看的是「本地这一版 vs 远端那一版」。
					const diff = smemLineDiff(String(d.record.onDisk || ""), String(d.record.incoming || ""));
					setDiffs(function (prev) {
						const next = Object.assign({}, prev);
						next[id] = diff;
						return next;
					});
				}, function (e) {
					setBusy("");
					failOf(id, t("ext.sync.err.read", { code: "", error: detail(e) }));
				});
			}

			/** 三个动作的唯一出口。`choice` 的语义在宿主 `sync/resolve.js`，这里只负责传。 */
			function resolve(id, choice) {
				if (!remote || typeof remote.applyResolution !== "function") {
					setConfirm(null);
					failOf(id, t("ext.sync.err.noAct"));
					return;
				}
				setBusy(id);
				setNotice("");
				clearOf(id);
				Promise.resolve(remote.applyResolution({ id: id, choice: choice })).then(function (res) {
					setBusy("");
					setConfirm(null);
					const r = unwrap(res) || {};
					if (r.ok === false) {
						failOf(id, t("ext.sync.err.act", { code: String(r.code || "?"), error: String(r.error || "") }));
						load();
						return;
					}
					setNotice(choice === "manual"
						? t("ext.sync.notice.manual")
						: (choice === "local" ? t("ext.sync.notice.local") : t("ext.sync.notice.remote")));
					// 基线没跟上是**部分成功**：文件已经写成，所以不能说「失败了」；但它会
					// 让同一个冲突在下次检查时复活，所以也不能不提（设计稿 §4.1 / §4.3）。
					if (r.baseError) setErr(t("ext.sync.err.base", { error: String(r.baseError) }));
					load();
				}, function (e) {
					setBusy("");
					setConfirm(null);
					failOf(id, t("ext.sync.err.act", { code: "", error: detail(e) }));
				});
			}

			/** 确认框：只接「会写文件」的两个动作；文案必须说清哪一份会被盖掉。 */
			function confirmBlock() {
				if (!confirm) return null;
				const isLocal = confirm.choice === "local";
				return h(Confirm, {
					key: "confirm",
					title: isLocal ? t("ext.sync.confirm.localTitle") : t("ext.sync.confirm.remoteTitle"),
					confirmLabel: t("ext.sync.confirm.yes"),
					busyLabel: t("ext.sync.busy"),
					busy: busy === confirm.id,
					danger: true,
					onCancel: function () { setConfirm(null); },
					onConfirm: function () { resolve(confirm.id, confirm.choice); },
				}, [
					h("div", { key: "body" }, isLocal ? t("ext.sync.confirm.localBody") : t("ext.sync.confirm.remoteBody")),
				]);
			}

			/** 单栏 diff 流的一行：行号 / 符号 / 正文。 */
			function diffRowOf(row, i) {
				if (row.tag === "skip") {
					return h("div", { className: "smem-diff-row smem-diff-skip", key: "k" + i },
						t("ext.sync.skip", { count: row.count }));
				}
				const num = row.tag === "ins" ? row.bLine : row.aLine;
				const sign = row.tag === "del" ? "-" : (row.tag === "ins" ? "+" : " ");
				return h("div", { className: "smem-diff-row smem-diff-" + row.tag, key: "r" + i }, [
					h("span", { className: "smem-diff-n", key: "n" }, num == null ? "" : String(num)),
					h("span", { className: "smem-diff-sign", key: "s" }, sign),
					// 空行给一个空格：否则那一行高度塌掉，diff 看起来像少了几行。
					h("span", { className: "smem-diff-text", key: "t" }, row.text === "" ? " " : row.text),
				]);
			}

			function diffBoxOf(item) {
				const id = String(item && item.id ? item.id : "");
				const diff = diffs[id] || null;
				if (!diff) {
					return busy === id
						? h("div", { className: "smem-sync-diff smem-muted", key: "diff" }, t("ext.sync.diffReading"))
						: null;
				}
				if (diff.tooBig) {
					return h("div", { className: "smem-sync-diff", key: "diff" }, [
						h("div", { className: "smem-muted", key: "big" },
							t("ext.sync.tooBig", { a: diff.aLines, b: diff.bLines })),
					]);
				}
				const head = h("div", { className: "smem-sync-diffhead", key: "head" }, [
					h("span", { className: "smem-muted", key: "n" },
						t("ext.sync.diffLines", { a: diff.aLines, b: diff.bLines })),
					h("span", { className: "smem-muted", key: "side" },
						t("ext.sync.side.local") + " - / " + t("ext.sync.side.remote") + " +"),
					diff.same
						? null
						: h("button", {
							type: "button", className: "smem-btn smem-btn-xs", key: "all",
							onClick: function () {
								const next = Object.assign({}, allRows);
								next[id] = true;
								setAllRows(next);
							},
						}, t("ext.sync.diffAll")),
					allRows[id] === true
						? h("button", {
							type: "button", className: "smem-btn smem-btn-xs", key: "fold",
							onClick: function () {
								const next = Object.assign({}, allRows);
								delete next[id];
								setAllRows(next);
							},
						}, t("ext.sync.diffFold"))
						: null,
				]);
				if (diff.same) {
					return h("div", { className: "smem-sync-diff", key: "diff" }, [
						head,
						h("div", { className: "smem-muted", key: "same" }, t("ext.sync.same")),
					]);
				}
				const rows = allRows[id] === true ? diff.full : diff.ops;
				return h("div", { className: "smem-sync-diff", key: "diff" }, [
					head,
					h("div", { className: "smem-sync-diffbody", key: "body" }, rows.map(diffRowOf)),
				]);
			}

			function renderItem(item) {
				const id = String(item.id || "");
				const acting = busy === id;
				const expanded = open[id] === true;
				const canAct = !!remote && typeof remote.applyResolution === "function";
				const actTitle = canAct ? undefined : t("ext.sync.err.noAct");
				const parts = [];

				// 折叠态：`<host> · <file>` + note。类别词在 note 里（宿主写的），不在这里按 kind 猜。
				parts.push(h("div", { className: "smem-sync-line", key: "line" }, [
					h("span", { className: "smem-sync-host", key: "h" }, String(item.host || "?")),
					h("span", { className: "smem-muted", key: "sep" }, "·"),
					h("span", { className: "smem-sync-file", key: "f" }, String(item.file || "")),
					item.at ? h("span", { className: "smem-muted", key: "at" }, String(item.at)) : null,
				]));
				if (item.note) parts.push(h("div", { className: "smem-sync-why", key: "why" }, String(item.note)));
				if (item.remotePath) {
					parts.push(h("div", { className: "smem-sync-why", key: "path" },
						t("ext.sync.path", { path: String(item.remotePath) })));
				}
				if (item.truncated) {
					parts.push(h("div", { className: "smem-conf-warn", key: "tr" }, t("ext.sync.truncated")));
				}

				parts.push(h("div", { className: "smem-sync-acts", key: "acts" }, [
					h("button", {
						type: "button", className: "smem-btn smem-btn-xs", key: "diff", disabled: acting,
						onClick: function () { toggleDiff(item); },
					}, expanded ? t("ext.sync.diffOff") : t("ext.sync.diffOn")),
					h("button", {
						type: "button", className: "smem-btn smem-btn-xs", key: "local",
						disabled: acting || !canAct, title: actTitle,
						onClick: function () { setConfirm({ id: id, choice: "local" }); },
					}, t("ext.sync.local")),
					h("button", {
						type: "button", className: "smem-btn smem-btn-xs", key: "remote",
						disabled: acting || !canAct, title: actTitle,
						onClick: function () { setConfirm({ id: id, choice: "remote" }); },
					}, t("ext.sync.remote")),
					// 手工合并不写文件 → 不设二次确认（那也是「多点一次」的成本，换不来任何保护）。
					h("button", {
						type: "button", className: "smem-btn smem-btn-xs", key: "manual",
						disabled: acting || !canAct, title: actTitle,
						onClick: function () { resolve(id, "manual"); },
					}, t("ext.sync.manual")),
				]));

				if (expanded) parts.push(diffBoxOf(item));
				if (itemErr[id]) parts.push(h("div", { className: "smem-err", key: "ierr" }, "⚠ " + itemErr[id]));
				return h("div", { className: "smem-sync-item", key: id }, parts);
			}

			if (!listable) return null;
			const list = items || [];

			return h("div", { className: "smem-sync smem-module-card" }, [
				h("div", { className: "smem-modcard-head", key: "head" }, [
					h("span", { className: "smem-modcard-title", key: "t" }, t("ext.sync.title")),
					// 数字只在**真的取到队列**之后才算：加载中 / 失败时写「0 条」等于撒谎。
					h("span", { className: "smem-modcard-status", key: "s" },
						items === null || list.length === 0
							? t("ext.sync.countNone")
							: t("ext.sync.count", { count: list.length })),
					h("button", {
						type: "button", className: "smem-btn smem-btn-xs", key: "re",
						disabled: busy !== "", onClick: function () { load(); },
					}, t("ext.sync.refresh")),
				]),
				h("div", { className: "smem-autodream-note", key: "what" }, t("ext.sync.what")),
				err ? h("div", { className: "smem-err", key: "err" }, "⚠ " + err) : null,
				items !== null && list.length === 0
					? h("div", { className: "smem-muted", key: "empty" }, t("ext.sync.empty"))
					: null,
				list.length > 0
					? h("div", { className: "smem-sync-list", key: "list" }, list.map(renderItem))
					: null,
				confirmBlock(),
				notice ? h("div", { className: "smem-ok", key: "ok" }, "✓ " + notice) : null,
			]);
		}
