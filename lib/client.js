/**
 * sage-mem — 界面侧：DSH 设置页「记忆管理」界面（文件管理器）。
 *
 * 手写 ModuleLoader bundle（`window.__ModuleLoader__.load({ id, factory })` 格式）：
 * window.__ModuleLoader__.load({ id, factory })，factory 内 require('react')
 * 可用，module.exports 导出标准 Cordis 插件（apply/inject）。
 *
 * 数据通道：TypertRemoteService（宿主侧 MemoryGateway），通过
 * ctx.get("remote.memory") 调用文件列表/读/写/删。remote 返回 {ok, value}
 * 信封。浏览器侧无 zod，schema 手写（codec 只要求 mode==="strict" + parse）。
 *
 * 功能：浏览 memory 目录的 markdown 记忆文件（类型徽章 + 描述预览）、
 * 查看/编辑全文、两步确认删除、添加新记忆（选类型 + 描述 + 正文）。
 */

window.__ModuleLoader__.load({
	id: "sage-mem",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		let react = require("react");
		const h = react.createElement;

		// ── 共享基元（1.4.0）：跨屏复用的小东西只有这一份 ─────────────
		// 这些名字原本在 10 / 20 / 50 三个分片各写一遍（isStr/isNum/strSchema/parseSchema/
		// unwrap/fmtSize/hexA，以及类型词表 3 份）。分片共享同一个 factory 作用域，
		// 所以收敛到本片之后，后面的分片直接用、不再各写一份。
		const isStr = (v) => { if (typeof v !== "string") throw new Error("expected string"); };
		const isBool = (v) => { if (typeof v !== "boolean") throw new Error("expected boolean"); };
		const isNum = (v) => { if (typeof v !== "number") throw new Error("expected number"); };
		function parseSchema(shape) {
			return {
				// 字段清单**暴露出来**：`test/client-exec-test.mjs` 第 3.1 组拿它跟宿主 zod 的
				// shape 逐条对表。没有这一项，「strict」只意味着「不查多余键」——
				// 宿主加了字段、客户端没声明这种漂移它挡不住（2026-11-03 实测已漂三处）。
				fields: Object.keys(shape),
				parse(value) {
					if (value === null || typeof value !== "object") throw new Error("sage-mem: invalid payload");
					for (const [key, check] of Object.entries(shape)) {
						if (!(key in value)) throw new Error("sage-mem: missing field " + key);
						check(value[key]);
					}
					return value;
				},
			};
		}
		const strSchema = { parse(v) { isStr(v); return v; } };

		/** 拆 typert remote 的 {ok, value} 信封。 */
		function unwrap(result) {
			return result && result.ok ? result.value : result;
		}

		/** 字节数 → 人话。三个档位对记忆文件足够（单条上限 512 KB）。 */
		function fmtSize(n) {
			if (n < 1024) return n + " B";
			if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
			return (n / 1024 / 1024).toFixed(1) + " MB";
		}

		/** #rrggbb + alpha → rgba()。星图的辉光/底盘用。 */
		function hexA(hex, a) {
			const n = parseInt(hex.slice(1), 16);
			return "rgba(" + ((n >> 16) & 255) + "," + ((n >> 8) & 255) + "," + (n & 255) + "," + a.toFixed(3) + ")";
		}

		/**
		 * 错误详情尽量展开，避免 "[object Object]" 式黑洞。
		 *
		 * 2.14.0 从 `10-starmap-head.js` 搬到这里：它原本声明在 `StarmapRuntime` 那个
		 * IIFE **里面**，而 `60-autodream-panel.js` 的错误分支也在调它 —— 拼接顺序是
		 * 先 IIFE 后工厂主体，闭包方向是反的，于是 remote 一失败就抛
		 * `ReferenceError: detail is not defined`。危险之处在于**只有失败分支才炸**：
		 * 正常路径全绿、界面也不白屏，只是「错误提示变成另一条错误」。
		 * `client-scope-test` 第 7 组现在按作用域盯着这一类（不只看这一个名字）。
		 */
		function detail(e) {
			if (!e) return "未知错误";
			if (e instanceof Error) return (e.message || String(e)) + (e.stack ? " · " + e.stack.slice(0, 180) : "");
			try {
				const s = JSON.stringify(e);
				return s && s !== "{}" ? s.slice(0, 200) : String(e);
			} catch (_) {
				return String(e);
			}
		}

		// ── 陈旧宿主（2.1.22 / issue #10）────────────────────────────────
		//
		// `@deepseek-ai/dsh-typert-loader` 把每个包的 TYPERT manifest **按包名缓存、
		// 进程内不失效**（它的头注原文：Package verdicts and imported manifests are
		// cached per package name and never expire）。于是「开着 DSH 装上新版 sage-mem」
		// 之后，宿主进程里仍然是升级前的 strict descriptor（2.1.1 的 writeFile 只有
		// name/content 两个 wire 字段），而浏览器这边是从磁盘现取的新客户端分片 ——
		// 第三参 opts 会在宿主**执行之前**被网关挡掉：
		//
		//   gateway/arguments-invalid: args fields do not match the descriptor:
		//   unexpected "opts"
		//
		// 真正要清掉的是宿主进程里那份旧 manifest（彻底退出 DSH，含托盘常驻进程；
		// 只关窗口不够）。但用户不该被卡在这里：写操作按旧协议降级重试。

		/**
		 * 只认「旧 strict descriptor 不认第三参」这一种结构化失败。
		 *
		 * ⚠️ 两种形态都要认（2026-11-01 真机抓到）：网关的失败既可能被**拒绝**（reject），
		 * 也可能作为 remote 的**返回值** `{ok:false, error}` 回来 —— 后者是 api-gateway
		 * 的 RemoteResult 语义，sage-mem 面板的其它写路径也一直在读 `r.ok === false`。
		 * 只判 rejection 的话，真实环境里这条降级根本不会触发（第一版就踩了）。
		 *
		 * 判据同时看 code 与文案：同一个 `gateway/arguments-invalid` 也可能是在拒别的
		 * 字段，甚至别的调用方传错参数 —— 那些都必须原样抛出，不能拿兼容降级去吞。
		 * @returns 出问题的那个 error 对象，或 null。
		 */
		function staleHostWriteCause(value) {
			const candidate = value && value.ok === false && value.error ? value.error : value;
			if (!candidate) return null;
			const code = typeof candidate.code === "string" ? candidate.code : "";
			const message = String(candidate.message || candidate);
			if (code !== "gateway/arguments-invalid" && !/gateway\/arguments-invalid/.test(message)) return null;
			return /unexpected\s+["']?opts["']?/i.test(message) ? candidate : null;
		}

		/** 布尔版判据（面板/测试可读）。 */
		function isStaleHostWriteError(value) {
			return staleHostWriteCause(value) !== null;
		}

		/**
		 * 只认「文件不存在」这一种读失败（宿主 readFile / readRaw 的 ENOENT 文案）。
		 *
		 * 陈旧宿主降级里的 create 探针必须用它：读失败也可能是权限 / IO 错误，
		 * 那种情况下**不能**把目标当成「不存在」去覆盖写（2.1.10 / Q10 的教训）。
		 */
		function isNotFoundError(error) {
			// 2.2.1：**优先看结构化码** —— 宿主读方法现在抛带 `.code` 的 Error
			// （not_found / invalid_name / reserved / io_error…）。文案正则只留兜底：
			// 换一句措辞就会让降级链走错边，那是 2026-11-01 真机踩过的形状。
			const code = error && error.code;
			if (code === "not_found" || code === "missing" || code === "ENOENT") return true;
			return /ENOENT|no such file|not exist/i.test(String((error && error.message) || error));
		}

		/**
		 * 「目标是否已存在」探针（陈旧宿主创建降级用）。
		 *
		 * ⚠️ 两种返回形态都要认（2026-11-01 真机抓到）：宿主方法抛出的错误经 api-gateway
		 * 可能变成**返回值** `{ok:false, error}`（RemoteResult 语义），也可能仍是 rejection。
		 * 只处理 rejection 会把「文件不存在」误判成「已存在」—— 那会让新建永远报撞名。
		 *
		 * @returns Promise<boolean>：true=已存在；false=明确的 not-found；
		 *          其它读失败（权限 / IO / 网关）抛出来，由调用方决定不降级。
		 */
		function probeRemoteExists(remote, method, arg) {
			const call = new Promise(function (resolve) {
				const fn = remote && remote[method];
				if (typeof fn !== "function") throw new Error("sage-mem: host has no " + method);
				resolve(fn.call(remote, arg));
			});
			const classify = function (error) {
				if (isNotFoundError(error)) return false;
				throw error;
			};
			return call.then(function (result) {
				if (result && result.ok === false) {
					// 2.2.1：结构化码在**信封外层**（RemoteResult 的 `{ok:false, code, error}`）——
					// 只看 error 里的文案会漏掉这一半形态。
					if (result.code === "not_found" || result.code === "missing" || result.code === "ENOENT") return false;
					if (result.error) return classify(result.error);
				}
				return true;
			}, classify);
		}

		/**
		 * 写调用 + 陈旧宿主降级。
		 *
		 * @param remote  宿主 remote 代理
		 * @param method  写方法名（writeFile / writeRaw / writeArchived）
		 * @param args    位置参数（不含 opts）
		 * @param opts    写协议第三参；undefined 表示旧调用方，直接按旧协议写
		 * @param probeExists 仅 create 语义用：探测目标是否已存在的函数（Promise<boolean>）。
		 *       陈旧宿主没有 create 语义，**没有探针就不降级** —— 宁可这次写失败，也不拿走
		 *       条件覆盖写去顶创建。
		 * @returns Promise<{result, degraded}>；degraded=true 表示这次按旧协议写入，
		 *          expectedRevision 的版本校验没有生效，界面必须把这件事告诉用户。
		 */
		function writeWithFallback(remote, method, args, opts, probeExists) {
			function send(extraOpts) {
				return new Promise(function (resolve) {
					const fn = remote && remote[method];
					if (typeof fn !== "function") throw new Error("sage-mem: host has no " + method);
					// ⚠️ 第三个**位置参数**必须保留（哪怕值是 undefined）：客户端 remote 代理按
					// 客户端描述符校验位置参数个数（三个写方法都声明了 3 个），少传一个会当场报
					// 「client api: memory/writeFile expected 3 argument(s), got 2」—— 降级根本没
					// 走到网关。undefined 在 JSON 里自然缺席，宿主旧接口只看到 name/content，
					// 正好就是旧协议（2026-11-01 真机抓到）。
					resolve(fn.apply(remote, args.concat([extraOpts])));
				});
			}
			function degraded(result) { return { result: result, degraded: true }; }
			/** 降级重试；返回 null 表示「这次不该降级」，由调用方把原始失败原样交出去。 */
			function recover() {
				if (opts && opts.create === true) {
					// 降级不是无条件的：旧宿主没有 create 语义，先探一次存在性。
					if (typeof probeExists !== "function") return null;
					return Promise.resolve().then(probeExists).then(function (exists) {
						if (exists) {
							return degraded({
								ok: false,
								code: "already_exists",
								error: t("error.staleHostExists", { file: String(args[0]) }),
							});
						}
						return send(undefined).then(degraded);
					});
				}
				return send(undefined).then(degraded);
			}
			if (opts === undefined) {
				return send(undefined).then(function (result) { return { result: result, degraded: false }; });
			}
			function onStale(original) {
				const recovered = recover();
				if (recovered === null) throw staleHostWriteCause(original) || original;
				return recovered;
			}
			return send(opts).then(
				function (result) {
					if (!isStaleHostWriteError(result)) return { result: result, degraded: false };
					return onStale(result);
				},
				function (error) {
					if (!isStaleHostWriteError(error)) throw error;
					return onStale(error);
				},
			);
		}

		// ── 类型词表（唯一定义） ──
		// 文件列表的排序 / 筛选 / 徽章、星图的 kind 标签与配色，全部从这里取。
		const TYPE_ORDER = ["user", "feedback", "project", "reference"];
		const TYPE_SORT = ["user", "feedback", "project", "reference", "special"];
		const TYPE_LABEL = { user: "用户", feedback: "反馈", project: "项目", reference: "参考", special: "特殊" };
		// 类型徽标的词表。**2026-12-10 起不再带 emoji 图标** —— 徽标已经有「文字 + 框」两种区分手段，
		// 再叠一个 emoji 只是噪音（而且 emoji 的基线 / 字重跟正文永远对不齐）。
		// ⚠️ 保留二元组形状（第 0 位留空串），没有缩成一元或字符串：三处消费点（`50-shared-ui.js`
		// 的两张卡片徽标、`70-memory-panel.js` 的建卡 chip）都按 `meta[0]` 解构图标位，
		// 改成 `[TYPE_LABEL.user]` 会印出「用户 用户」，改成字符串则 `meta[0]` 读到「用」。
		// 拼串处已写成「图标位为空就不加空格」，所以空串不会在徽标里留下前导空格。
		const TYPE_META = {
			user: ["", TYPE_LABEL.user],
			feedback: ["", TYPE_LABEL.feedback],
			project: ["", TYPE_LABEL.project],
			reference: ["", TYPE_LABEL.reference],
		};
		// 星图配色：深色档（夜空）与浅色档（暖纸 + 矿物颜料）各一套，色相错开才分得清类型。
		const TYPE_COLOR_DARK = {
			// 2026-12-18 界面改版：星图/时间线的类型色改用四语义色（用户紫 / 反馈琥珀 / 项目莓红 / 参考青）
			user: "#a78bfa", feedback: "#f59e0b", project: "#f472b6", reference: "#2dd4bf", special: "#8f939b",
		};
		const TYPE_COLOR_LIGHT = {
			user: "#7c3aed", feedback: "#d97706", project: "#db2777", reference: "#0d9488", special: "#81858c",
		};
const StarmapRuntime = (function (require, _react) {
	let react = _react;
	const h = react.createElement;

		// detail() 2.14.0 已搬到 05-shared.js（工厂作用域）：本 IIFE 与 IIFE 外的
		// 60-autodream-panel.js 都要用它，放在 IIFE 里就只对内可见。

		function preview(v) {
			try {
				const s = JSON.stringify(v);
				return s && s !== "{}" ? s.slice(0, 160) : String(v);
			} catch (_) {
				return String(v);
			}
		}

		// ── 常量与纯函数 ─────────────────────────────────────────────
		//
		// 配色：五个色若取高饱和高亮度（#ffd27d / #6fe3ff / #b18cff / #7dffb0），
		// 配上星芒与脉冲环，整体读起来像贴纸。现在统一降饱和、压亮度 ——
		// 深空画布上够辨认，又不抢眼。
		//
		// 两档取值：`color` = 深色档（夜空画布），`light` = 浅色档（纸本设色）。
		// 类型标签与配色来自 05-shared.js 的唯一定义；这里只是把它们组装成星图用的 meta。
		const KIND_META = {};
		for (const k of TYPE_SORT) KIND_META[k] = { label: TYPE_LABEL[k], color: TYPE_COLOR_DARK[k], light: TYPE_COLOR_LIGHT[k] };

		/**
		 * 宿主主题挂钩 —— 与 ui-theme 同一处：body[data-ds-dark-theme] 存在即深色档。
		 */
		function isDarkTheme() {
			return typeof document !== "undefined" && !!document.body
				&& document.body.hasAttribute("data-ds-dark-theme");
		}

		/** 类型色按当前主题取（meta.color / meta.light）。 */
		function kindColor(meta) {
			const m = meta || KIND_META.special;
			return (isDarkTheme() ? m.color : m.light) || m.color;
		}

		/**
		 * 画布调色板：深色档 = 夜空，浅色档 = 暖纸 + 晕染。
		 * 两套渲染器（WebGL / canvas2d）都从这里取色，别各写一份。
		 * bgGl 是 WebGL shader 用的 0-1 分量（与 bg2d 是同一色，写法不同而已）。
		 */
		function starmapPalette() {
			if (isDarkTheme()) {
				return {
					bg2d: ["#0b1026", "#101731"],
					bgGl: [[0.105, 0.117, 0.145], [0.043, 0.050, 0.065]],
					dust: "#9fb3dd",
					archive: [0.46, 0.50, 0.58],
					vignette: null,
				};
			}
			return {
				bg2d: ["#faf6ed", "#e9e0cd"],
				bgGl: [[0.980, 0.965, 0.929], [0.914, 0.878, 0.804]],
				dust: "#c9bfa6",
				archive: [0.62, 0.60, 0.55],
				vignette: { color: "#7a6a48", a: 0.10 },
			};
		}

		const KIND_ORDER = ["user", "feedback", "project", "reference", "special"];
		const FRESH_MS = 7 * 86400000;

		function hashStr(s) {
			let hh = 2166136261;
			for (let i = 0; i < s.length; i++) {
				hh ^= s.charCodeAt(i);
				hh = Math.imul(hh, 16777619);
			}
			return hh >>> 0;
		}

		function rand01(seed) {
			let t = (seed + 0x6D2B79F5) >>> 0;
			t = Math.imul(t ^ (t >>> 15), t | 1);
			t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
			return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
		}

		function fmtDate(ms) {
			if (!ms) return "";
			const d = new Date(ms);
			const p = (x) => (x < 10 ? "0" : "") + x;
			return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate());
		}

		function fmtRel(ms) {
			if (!ms) return "";
			const d = Date.now() - ms;
			if (d < 60000) return "刚刚";
			if (d < 3600000) return Math.floor(d / 60000) + " 分钟前";
			if (d < 86400000) return Math.floor(d / 3600000) + " 小时前";
			const days = Math.floor(d / 86400000);
			if (days < 30) return days + " 天前";
			return fmtDate(ms);
		}

		function computeLayout(stars, W, H) {
			const pts = stars.map((s) => {
				const hh = hashStr(s.file);
				return {
					star: s,
					x: 46 + rand01(hh) * (W - 92),
					y: 42 + rand01((hh ^ 0x9e3779b9) >>> 0) * (H - 88),
					r: 2.2 + Math.min(3.2, Math.sqrt(Math.max(s.bytes || 200, 200) / 3500)),
					tw: rand01((hh ^ 0x85ebca6b) >>> 0),
				};
			});
			for (let iter = 0; iter < 80; iter++) {
				for (let i = 0; i < pts.length; i++) {
					for (let j = i + 1; j < pts.length; j++) {
						const a = pts[i];
						const b = pts[j];
						let dx = b.x - a.x;
						let dy = b.y - a.y;
						let d2 = dx * dx + dy * dy;
						const minD = a.r + b.r + 16;
						if (d2 < minD * minD) {
							if (d2 < 0.01) { dx = 0.5; dy = 0.3; d2 = 0.34; }
							const d = Math.sqrt(d2);
							const push = ((minD - d) / d) * 0.35;
							a.x -= dx * push;
							a.y -= dy * push;
							b.x += dx * push;
							b.y += dy * push;
						}
					}
				}
			}
			for (const p of pts) {
				p.x = Math.max(24, Math.min(W - 24, p.x));
				p.y = Math.max(22, Math.min(H - 22, p.y));
			}
			return { W: W, H: H, pts: pts };
		}

		/**
		 * 一颗星此刻画不画：归档开关 → 类型开关 → 搜索词，三层依次收窄。
		 * 归档开关放最前面：关掉「显示档案馆」时，归档星连图例计数都不该占到。
		 */
		function starVisible(p, kindsOn, q, showArchived) {
			if (p.star.archived === true && showArchived === false) return false;
			if (!kindsOn[p.star.kind]) return false;
			if (q) {
				const hay = (p.star.title + " " + p.star.desc + " " + p.star.file).toLowerCase();
				if (hay.indexOf(q) < 0) return false;
			}
			return true;
		}

		/** 可见性标记 + 同类最近邻星座连线。 */
		function buildVisibility(lay, kindsOn, q, showArchived) {
			const flags = [];
			for (let i = 0; i < lay.pts.length; i++) flags.push(starVisible(lay.pts[i], kindsOn, q, showArchived));
			const byKind = {};
			for (let i = 0; i < lay.pts.length; i++) {
				if (!flags[i]) continue;
				const k = lay.pts[i].star.kind;
				if (!byKind[k]) byKind[k] = [];
				byKind[k].push(i);
			}
			const lines = [];
			for (const k in byKind) {
				const remaining = byKind[k].slice();
				if (remaining.length < 2) continue;
				let cur = remaining.shift();
				let guard = 0;
				while (remaining.length > 0 && guard < 300) {
					guard++;
					let bi = 0;
					let bd = Infinity;
					for (let r = 0; r < remaining.length; r++) {
						const dx = lay.pts[remaining[r]].x - lay.pts[cur].x;
						const dy = lay.pts[remaining[r]].y - lay.pts[cur].y;
						const d = dx * dx + dy * dy;
						if (d < bd) { bd = d; bi = r; }
					}
					const nxt = remaining.splice(bi, 1)[0];
					lines.push([cur, nxt, k]);
					cur = nxt;
				}
			}
			return { flags: flags, lines: lines };
		}

		// ── 轻量 Markdown → React（标题/粗体/行内码/[[链接]]/引用/列表/围栏/分隔线）──
		function parseInline(text, kb) {
			const els = [];
			const re = /(\*\*[^*]+\*\*|`[^`]+`|\[\[[^\]]+\]\])/g;
			let last = 0;
			let m;
			let i = 0;
			while ((m = re.exec(text)) !== null) {
				if (m.index > last) els.push(text.slice(last, m.index));
				const tok = m[0];
				if (tok.charCodeAt(1) === 42) els.push(h("strong", { key: kb + "b" + i }, tok.slice(2, -2)));
				else if (tok.charCodeAt(0) === 96) els.push(h("code", { key: kb + "c" + i, className: "smap-md-code" }, tok.slice(1, -1)));
				else els.push(h("span", { key: kb + "w" + i, className: "smap-md-wiki" }, tok.slice(2, -2)));
				last = m.index + tok.length;
				i++;
			}
			if (last < text.length) els.push(text.slice(last));
			return els;
		}

		function renderMarkdown(text) {
			const lines = text.split(/\r?\n/);
			const blocks = [];
			let para = [];
			let list = null;
			let code = null;
			let key = 0;
			function flushPara() {
				if (para.length) {
					blocks.push(h("p", { key: "p" + key, className: "smap-md-p" }, parseInline(para.join(" "), "p" + key)));
					para = [];
					key++;
				}
			}
			function flushList() {
				if (list && list.items.length) {
					blocks.push(h(list.ordered ? "ol" : "ul", { key: "l" + key, className: "smap-md-list" },
						list.items.map((it, ix) => h("li", { key: ix }, parseInline(it, "l" + key + "i" + ix)))));
					key++;
				}
				list = null;
			}
			for (const raw of lines) {
				const line = raw.replace(/\s+$/, "");
				if (code !== null) {
					if (/^```/.test(line)) {
						blocks.push(h("pre", { key: "pre" + key, className: "smap-md-pre" }, code.join("\n")));
						code = null;
						key++;
					} else code.push(raw);
					continue;
				}
				if (/^```/.test(line)) { flushPara(); flushList(); code = []; continue; }
				const hh = line.match(/^(#{1,4})\s+(.*)$/);
				if (hh) {
					flushPara(); flushList();
					blocks.push(h("div", { key: "h" + key, className: "smap-md-h smap-md-h" + hh[1].length }, parseInline(hh[2], "h" + key)));
					key++;
					continue;
				}
				if (/^(-{3,}|\*{3,})\s*$/.test(line)) {
					flushPara(); flushList();
					blocks.push(h("hr", { key: "hr" + key, className: "smap-md-hr" }));
					key++;
					continue;
				}
				const q = line.match(/^>\s?(.*)$/);
				if (q) {
					flushPara(); flushList();
					blocks.push(h("blockquote", { key: "q" + key, className: "smap-md-quote" }, parseInline(q[1], "q" + key)));
					key++;
					continue;
				}
				const ul = line.match(/^[-*]\s+(.*)$/);
				const ol = line.match(/^\d+[.)]\s+(.*)$/);
				if (ul || ol) {
					flushPara();
					const ordered = !ul;
					const itemText = ul ? ul[1] : ol[1];
					if (!list || list.ordered !== ordered) { flushList(); list = { ordered: ordered, items: [] }; }
					list.items.push(itemText);
					continue;
				}
				if (/^\s*$/.test(line)) { flushPara(); flushList(); continue; }
				para.push(line);
			}
			if (code !== null) {
				blocks.push(h("pre", { key: "pre" + key, className: "smap-md-pre" }, code.join("\n")));
				key++;
			}
			flushPara();
			flushList();
			return blocks;
		}

		/** client context 由 apply 存入；Slot 组件经 props 或此兜底获取。 */
		let appCtx = null;
		// ── 样式（data-plugin-css 约定，幂等注入）──
		const CSS = [
			".smap-card{background:var(--dsw-alias-bg-layer-1);border-radius:10px;padding:12px 14px;color:var(--dsw-alias-label-primary);display:flex;flex-direction:column;flex:1;min-height:0;}",
			".smap-head{display:flex;align-items:center;gap:10px;margin-bottom:10px;flex-wrap:wrap;}",
			".smap-spacer{flex:1;}",
			".smap-search{background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l1);border-radius:8px;color:var(--dsw-alias-label-primary);font-size:12px;padding:4px 9px;outline:none;width:160px;font-family:inherit;}",
			".smap-search:focus{border-color:var(--dsw-alias-border-l2);}",
			".smap-search::placeholder{color:var(--dsw-alias-label-tertiary);}",
			".smap-btn{background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l1);border-radius:8px;color:var(--dsw-alias-label-primary);font-size:12px;padding:4px 10px;cursor:pointer;font-family:inherit;}",
			".smap-btn:hover{background:var(--dsw-alias-bg-layer-3,var(--dsw-alias-bg-layer-2));}",
			".smap-btn.on{border-color:var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-3,var(--dsw-alias-bg-layer-2));color:var(--dsw-alias-label-primary);}",
			".smap-ar-toggle[aria-pressed=\"false\"]{opacity:.60;}",
			".smap-btn:disabled{opacity:.5;cursor:default;}",
			".smap-btn-primary{border-color:var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-3,var(--dsw-alias-bg-layer-2));}",
			".smap-wrap{position:relative;flex:1;min-height:0;}",
			".smap-canvas{position:absolute;inset:0;width:100%;height:100%;display:block;border-radius:10px;cursor:crosshair;}",
			".smap-tip{position:absolute;z-index:5;pointer-events:none;max-width:280px;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);border-radius:8px;padding:8px 10px;font-size:12px;line-height:1.55;box-shadow:0 6px 24px rgba(0,0,0,.45);}",
			".smap-tip-title{font-weight:600;margin-bottom:2px;}",
			".smap-tip-kind{color:var(--dsw-alias-label-secondary);font-size:11px;margin-bottom:2px;}",
			".smap-tip-desc{color:var(--dsw-alias-label-secondary);}",
			".smap-panel{position:absolute;top:10px;right:10px;bottom:10px;width:min(400px,54%);background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);border-radius:10px;padding:12px 14px;overflow-y:auto;z-index:6;font-size:13px;line-height:1.7;box-shadow:-8px 0 30px rgba(0,0,0,.35);}",
			".smap-panel-head{display:flex;align-items:flex-start;gap:8px;margin-bottom:4px;}",
			".smap-panel-title{font-weight:600;font-size:14px;flex:1;}",
			".smap-panel-meta{font-size:11px;color:var(--dsw-alias-label-secondary);margin-bottom:8px;}",
			".smap-panel-arch{display:flex;flex-direction:column;gap:6px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;padding:8px 10px;background:var(--dsw-alias-bg-layer-2);}",
			".smap-meta-dot{display:inline-block;width:7px;height:7px;border-radius:50%;margin-right:4px;vertical-align:-1px;}",
			".smap-legend{display:flex;flex-wrap:wrap;gap:14px;margin-top:10px;font-size:12px;align-items:center;}",
			".smap-lg-item{cursor:pointer;user-select:none;}",
			".smap-lg-item.off{opacity:.32;}",
			".smap-dot{display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:5px;vertical-align:-1px;}",
			".smap-count{margin-left:auto;color:var(--dsw-alias-label-secondary);font-size:11px;}",
			".smap-status{padding:28px;text-align:center;color:var(--dsw-alias-label-secondary);font-size:13px;}",
			".smap-empty{position:absolute;left:0;right:0;top:46%;text-align:center;color:var(--dsw-alias-label-tertiary);font-size:13px;pointer-events:none;z-index:4;}",
			".smap-replay-on{border-color:var(--dsw-alias-brand-primary)!important;color:var(--dsw-alias-brand-primary)!important;}",
			".smap-replay-date{font-size:11px;color:var(--dsw-alias-brand-primary);font-variant-numeric:tabular-nums;}",
			".smap-md-h{font-weight:600;margin:12px 0 4px;}",
			".smap-md-h1{font-size:16px;}",
			".smap-md-h2{font-size:14.5px;}",
			".smap-md-h3,.smap-md-h4{font-size:13.5px;opacity:.92;}",
			".smap-md-p{margin:4px 0;}",
			".smap-md-list{margin:4px 0;padding-left:20px;}",
			".smap-md-code{background:var(--dsw-alias-bg-layer-3,var(--dsw-alias-bg-layer-2));padding:1px 5px;border-radius:4px;font-size:12px;}",
			".smap-md-pre{background:var(--dsw-alias-bg-layer-2);padding:8px 10px;border-radius:8px;font-size:12px;overflow-x:auto;white-space:pre-wrap;margin:6px 0;}",
			".smap-md-quote{border-left:3px solid var(--dsw-alias-border-l2);margin:6px 0;padding:2px 10px;color:var(--dsw-alias-label-secondary);}",
			".smap-md-wiki{color:var(--dsw-alias-brand-primary);}",
			".smap-md-hr{border:none;border-top:1px solid var(--dsw-alias-border-l1);margin:10px 0;}",
			".smap-viewtoggle{display:inline-flex;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;overflow:hidden;}",
			".smap-vt-btn{background:transparent;border:none;color:var(--dsw-alias-label-secondary);font-size:12px;padding:4px 10px;cursor:pointer;font-family:inherit;}",
			".smap-vt-btn.on{background:var(--dsw-alias-bg-layer-3,var(--dsw-alias-bg-layer-2));color:var(--dsw-alias-label-primary);}",
			".smap-timeline{position:absolute;inset:0;overflow-y:auto;display:flex;flex-direction:column;gap:6px;padding:4px 6px 4px 2px;}",
			".smap-tl-item{display:flex;align-items:baseline;gap:8px;background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l1);border-radius:8px;padding:7px 10px;cursor:pointer;flex:none;}",
			".smap-tl-item:hover{background:var(--dsw-alias-bg-layer-3,var(--dsw-alias-bg-layer-2));border-color:var(--dsw-alias-border-l1);}",
			".smap-tl-item--arch{opacity:.75;}",
			".smap-ar-badge{font-size:10.5px;color:var(--dsw-alias-label-secondary);border:1px solid var(--dsw-alias-border-l1);border-radius:5px;padding:0 5px;flex:none;align-self:center;}",
			".smap-tl-date{font-size:11px;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums;flex:none;}",
			".smap-tl-title{font-size:13px;font-weight:600;flex:none;max-width:40%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}",
			".smap-tl-desc{font-size:12px;color:var(--dsw-alias-label-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1;}",
		].join("\n");

		function injectCss() {
			const tagId = "sage-starmap/overlay.css";
			if (typeof document !== "undefined" && document.querySelector("style[data-plugin-css=" + JSON.stringify(tagId) + "]") === null) {
				const tag = document.createElement("style");
				tag.dataset.plugin = "sage-starmap";
				tag.dataset.pluginCss = tagId;
				tag.textContent = CSS;
				document.head.appendChild(tag);
			}
		}

		// ── 渲染层 v0.4:WebGL 星野(程序化银河 + 衍射星芒 + additive 发光),canvas2d 兜底 ──
		function hexToRgb(hex) {
			const n = parseInt(hex.slice(1), 16);
			return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
		}

		// 归档星（暗星）的用色：把类型色往石板灰上压 —— 它得「还在图上、一眼数得出来」，
		// 又要一眼看出不是活记忆。亮度靠 shader 那一档（0.52），这里负责色相：
		// 深色档是冷石板灰；浅色档换成暖灰，否则灰点落在纸上看不见。
		function dimRgb(hex) {
			const c = hexToRgb(hex);
			const g = starmapPalette().archive;
			return [
				c[0] * 0.26 + g[0] * 0.74,
				c[1] * 0.26 + g[1] * 0.74,
				c[2] * 0.26 + g[2] * 0.74,
			];
		}
		function dimCss(hex) {
			const c = dimRgb(hex);
			return "rgb(" + Math.round(c[0] * 255) + "," + Math.round(c[1] * 255) + "," + Math.round(c[2] * 255) + ")";
		}

		const SMAP_BG_VS = "attribute vec2 aPos; void main(){ gl_Position = vec4(aPos, 0.0, 1.0); }";
		// 底色（重做过一版）。旧版是四层 fbm 噪声算出来的蓝紫星云，还带 uTime 动画 ——
		// 「会呼吸的彩色底」正是廉价感的一大来源，而且每帧都要重算噪声。
		// 现在只剩一条静态径向渐变：中心略亮的中性深灰，边缘更暗。uTime 保留声明
		// 只为让 uniform 列表不变（用不到时 getUniformLocation 返回 null，调用是安全空操作）。
		// 底色由调色板给（深色档=夜空深灰，浅色档=暖纸），所以是函数不是常量。
		function smapBgFs(inner, outer) {
			const v = (c) => c.map((x) => x.toFixed(3)).join(", ");
			return [
				"precision highp float;",
				"uniform vec2 uRes;",
				"uniform float uTime;",
				"void main(){",
				"  vec2 suv = gl_FragCoord.xy / uRes;",
				"  float r = length((suv - vec2(0.5, 0.44)) * vec2(1.0, 1.28));",
				"  vec3 col = mix(vec3(" + v(inner) + "), vec3(" + v(outer) + "), clamp(r * 1.30, 0.0, 1.0));",
				"  gl_FragColor = vec4(col, 1.0);",
				"}",
			].join("\n");
		}

		const SMAP_STAR_VS = [
			"attribute vec2 aCorner;",
			"attribute vec3 aMeta0;",
			"attribute vec4 aColor;",
			"attribute vec3 aMeta1;",
			"attribute float aBirth;",
			"uniform vec2 uRes;",
			"varying vec2 vLocal;",
			"varying vec4 vColor;",
			"varying vec3 vMeta1;",
			"varying float vBirth;",
			"void main(){",
			"  vLocal = aCorner; vColor = aColor; vMeta1 = aMeta1; vBirth = aBirth;",
			"  vec2 world = aMeta0.xy + aCorner * aMeta0.z;",
			"  vec2 clip = vec2(world.x / uRes.x * 2.0 - 1.0, 1.0 - world.y / uRes.y * 2.0);",
			"  gl_Position = vec4(clip, 0.0, 1.0);",
			"}",
		].join("\n");

		// 星点（重做过一版）。去掉了三样东西，它们是「塑料感」的来源：
		//   1. 衍射星芒（横竖两条十字 spike）—— 用户明确要求去掉
		//   2. 脉冲扩散环（fract(uTime*0.3) 画出来的同心圆）—— 看起来像贴纸上的亮环
		//   3. 呼吸闪烁（sin(uTime) 调制整体透明度）—— 满屏一起闪，廉价
		// 留下的是「锐利实心核心 + 收敛辉光」，亮度按 vMeta1.y（是否新鲜）分档。
		const SMAP_STAR_FS = [
			"precision mediump float;",
			"varying vec2 vLocal;",
			"varying vec4 vColor;",
			"varying vec3 vMeta1;",
			"varying float vBirth;",
			"uniform float uTime;",
			"uniform float uHoverIdx;",
			"uniform float uRevealT;",
			"uniform float uFadeMs;",
			"float revealFactor(){",
			"  if (vBirth < 0.0) return 1.0;",
			"  float t = clamp((uRevealT - vBirth) / uFadeMs, 0.0, 1.0);",
			"  return t * t * (3.0 - 2.0 * t);",
			"}",
			"void main(){",
			"  float d = length(vLocal);",
			"  float alpha = 0.0;",
			"  if (vMeta1.z < -0.5){",
			"    alpha = smoothstep(0.55, 0.0, d) * vColor.a;",
			"  } else {",
			"    // 归档星（vMeta1.y = -1）单独一档 0.52：核心小而暗；外圈的存在感由另画的一层",
			"    // 淡底盘负责（见 uploadStars），所以这里不用改辉光形状。",
			"    float aFresh = vMeta1.y < -0.5 ? 0.52 : mix(0.60, 1.0, vMeta1.y);",
			"    float hov = abs(vMeta1.z - uHoverIdx) < 0.5 ? 1.0 : 0.0;",
			"    if (hov > 0.5 && vMeta1.y < -0.5) aFresh = 1.0;", // 悬停把暗星临时点亮
			"    float core = smoothstep(0.30, 0.04, d);",
			"    float glow = exp(-d * 3.8) * 0.30;",
			"    alpha = (core + glow) * aFresh;",
			"    if (hov > 0.5){",
			"      alpha += smoothstep(0.10, 0.0, abs(d - 0.62)) * 0.55;",
			"    }",
			"    alpha = clamp(alpha, 0.0, 1.0);",
			"  }",
			"  alpha *= revealFactor();",
			"  gl_FragColor = vec4(vColor.rgb, alpha);",
			"}",
		].join("\n");

		const SMAP_LINE_VS = [
			"attribute vec2 aPos;",
			"attribute vec4 aColor;",
			"attribute float aBirth;",
			"uniform vec2 uRes;",
			"varying vec4 vColor;",
			"varying float vBirth;",
			"void main(){",
			"  vColor = aColor; vBirth = aBirth;",
			"  vec2 clip = vec2(aPos.x / uRes.x * 2.0 - 1.0, 1.0 - aPos.y / uRes.y * 2.0);",
			"  gl_Position = vec4(clip, 0.0, 1.0);",
			"}",
		].join("\n");
		const SMAP_LINE_FS = [
			"precision mediump float;",
			"varying vec4 vColor;",
			"varying float vBirth;",
			"uniform float uRevealT;",
			"uniform float uFadeMs;",
			"void main(){",
			"  if (vBirth < 0.0){ gl_FragColor = vColor; return; }",
			"  float t = clamp((uRevealT - vBirth) / uFadeMs, 0.0, 1.0);",
			"  t = t * t * (3.0 - 2.0 * t);",
			"  gl_FragColor = vec4(vColor.rgb, vColor.a * t);",
			"}",
		].join("\n");

		function glShader(gl, type, src) {
			const sh = gl.createShader(type);
			gl.shaderSource(sh, src);
			gl.compileShader(sh);
			if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw new Error("shader compile: " + gl.getShaderInfoLog(sh));
			return sh;
		}

		function glProgram(gl, vsSrc, fsSrc, attribNames, uniformNames) {
			const p = gl.createProgram();
			gl.attachShader(p, glShader(gl, gl.VERTEX_SHADER, vsSrc));
			gl.attachShader(p, glShader(gl, gl.FRAGMENT_SHADER, fsSrc));
			gl.linkProgram(p);
			if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error("program link: " + gl.getProgramInfoLog(p));
			const out = { prog: p, attr: {}, uni: {} };
			for (const n of attribNames) out.attr[n] = gl.getAttribLocation(p, n);
			for (const n of uniformNames) out.uni[n] = gl.getUniformLocation(p, n);
			return out;
		}

		const SMAP_CORNERS = [-1, -1, 1, -1, 1, 1, -1, -1, 1, 1, -1, 1];
		const SMAP_ATTR_SIZE = { aCorner: 2, aMeta0: 3, aColor: 4, aMeta1: 3, aBirth: 1 };

		/**
		 * 诞生回放的**数值域**（Q15 尾巴 / 2.7.2）。
		 *
		 * 为什么不能把 epoch 毫秒直接喂给 shader：`vBirth` 是 Float32 顶点属性，`uRevealT`
		 * 也是 Float32 uniform —— 1.7e12 这个量级的 ulp = 2^(40-23) ≈ 131072 ms，而渐亮窗口
		 * 只有 900 ms。两个数各自舍入之后，`uRevealT - vBirth` 要么 ≤ 0 要么 ≫ 窗口，
		 * 于是 WebGL 后端里每颗星其实都是**瞬亮**；canvas2d 兜底路径用 double 不受影响，
		 * 所以肉眼看不出差异 —— 这正是一个藏了五版的精度问题。
		 *
		 * 修法两层：① 时间域压到**最老的那颗星**（base = 最小 mtime），birth 存相对值，
		 * 最大量级只剩「最老的记忆有多老」；② 窗口按跨度取 `max(900, span/40)`，
		 * 保证窗口 ≫ 1 ulp（跨度越大时间轴越粗，但 900ms 的固定窗口对粗时间轴毫无意义）。
		 *
		 * @param {Array<{star?:{mtimeMs?:number}}>} pts 参与绘制的可见点
		 * @returns {{base:number, span:number, fadeMs:number}} base=0 表示没有任何时间信息
		 */
		function starmapRevealDomain(pts) {
			const list = Array.isArray(pts) ? pts : [];
			let mn = Infinity;
			let mx = -Infinity;
			for (const p of list) {
				const m = p && p.star && typeof p.star.mtimeMs === "number" ? p.star.mtimeMs : 0;
				if (m > 0) {
					if (m < mn) mn = m;
					if (m > mx) mx = m;
				}
			}
			if (!isFinite(mn)) return { base: 0, span: 1, fadeMs: 900 };
			const span = Math.max(mx - mn, 1);
			return { base: mn, span: span, fadeMs: starmapFadeMs(span) };
		}

		/** 渐亮窗口：至少 900ms；跨度大时取跨度的 1/40（18s 回放走完整段，观感仍是逐颗点亮）。 */
		function starmapFadeMs(span) {
			const s = typeof span === "number" && isFinite(span) && span > 0 ? span : 1;
			return Math.max(900, s / 40);
		}

		function pushStarQuad(arr, cx, cy, r, rgb, aBase, twPhase, fresh, idx, birth) {
			for (let v = 0; v < 6; v++) {
				arr.push(SMAP_CORNERS[v * 2], SMAP_CORNERS[v * 2 + 1]);
				arr.push(cx, cy, r);
				arr.push(rgb[0], rgb[1], rgb[2], aBase);
				arr.push(twPhase, fresh, idx);
				arr.push(birth);
			}
		}

		function bindQuadAttrs(gl, po, buf, floatsPerVtx) {
			gl.bindBuffer(gl.ARRAY_BUFFER, buf);
			let off = 0;
			for (const n of ["aCorner", "aMeta0", "aColor", "aMeta1", "aBirth"]) {
				const size = SMAP_ATTR_SIZE[n];
				const loc = po.attr[n];
				if (loc >= 0) {
					gl.enableVertexAttribArray(loc);
					gl.vertexAttribPointer(loc, size, gl.FLOAT, false, floatsPerVtx * 4, off * 4);
				}
				off += size;
			}
		}

		function makeWebGLRenderer(canvasEl, layout, visBox, hoverBox) {
			let gl = null;
			try {
				gl = canvasEl.getContext("webgl", { antialias: true, alpha: false, premultipliedAlpha: true });
			} catch (_) { gl = null; }
			if (!gl) return null;
			const W = layout.W;
			const H = layout.H;
			try {
				canvasEl.width = W * 2;
				canvasEl.height = H * 2;
				gl.viewport(0, 0, canvasEl.width, canvasEl.height);
				const pal = starmapPalette();
				const progBg = glProgram(gl, SMAP_BG_VS, smapBgFs(pal.bgGl[0], pal.bgGl[1]), ["aPos"], ["uRes", "uTime"]);
				const progStar = glProgram(gl, SMAP_STAR_VS, SMAP_STAR_FS, ["aCorner", "aMeta0", "aColor", "aMeta1", "aBirth"], ["uRes", "uTime", "uHoverIdx", "uRevealT", "uFadeMs"]);
				const progLine = glProgram(gl, SMAP_LINE_VS, SMAP_LINE_FS, ["aPos", "aColor", "aBirth"], ["uRes", "uRevealT", "uFadeMs"]);

				// 背景全屏两三角(clip space 直给)
				const bgQuadBuf = gl.createBuffer();
				gl.bindBuffer(gl.ARRAY_BUFFER, bgQuadBuf);
				gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, 1, 1, -1, -1, 1, 1, -1, 1]), gl.STATIC_DRAW);

				// 远景尘星:一次烘焙
				const dustBuf = gl.createBuffer();
				let dustCount = 0;
				{
					const arr = [];
					for (let i = 0; i < 240; i++) {
						const x = rand01(i * 97 + 13) * W;
						const y = rand01(i * 31 + 7) * H;
						const r = 2.4 + rand01(i * 17 + 5) * 2.0;
						pushStarQuad(arr, x, y, r, hexToRgb(pal.dust), 0.10 + 0.30 * rand01(i * 7 + 3), rand01(i * 11 + 29), 0, -1, -1);
					}
					gl.bindBuffer(gl.ARRAY_BUFFER, dustBuf);
					gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(arr), gl.STATIC_DRAW);
					dustCount = arr.length / 13;
				}

				const starBuf = gl.createBuffer();
				let starCount = 0;
				const lineBuf = gl.createBuffer();
				let lineCount = 0;
				// 脏标记：canvas 晚于 visibility effect 挂载时（JSX 分支决定 ref 时序），
				// setGeometry 可能从未被调过——render 前自动补传，顺序无关。
				let geoDirty = true;
				// 诞生回放的时间域（base / span / 渐亮窗口）：由 uploadStars 现算，
				// 顶点里的 birth、uniform 的 uRevealT 与 uFadeMs 三处必须共用同一份。
				let revealDomain = { base: 0, span: 1, fadeMs: 900 };

				function uploadStars() {
					const arr = [];
					const nowMs = Date.now();
					revealDomain = starmapRevealDomain(layout.pts.filter(function (p, i) { return !!visBox.flags[i]; }));
					for (let i = 0; i < layout.pts.length; i++) {
						if (!visBox.flags[i]) continue;
						const p = layout.pts[i];
						const meta = KIND_META[p.star.kind] || KIND_META.special;
						const arch = p.star.archived === true;
						const fresh = p.star.mtimeMs > 0 && nowMs - p.star.mtimeMs < FRESH_MS ? 1 : 0;
						// -1 在着色器里是「没有诞生时刻，永远全亮」（尘星也是这条分支）。
						const birth = p.star.mtimeMs > 0 ? p.star.mtimeMs - revealDomain.base : -1;
						if (arch) {
							// 归档星 = 暗星，两层画：
							//   ① 一层很淡的冷色底盘（走 dust 分支：不带星芒、不参与 hover），
							//      负责「深空底上一眼数得出来」——只画一个小点是数不出来的；
							//   ② 一颗小核心（走普通分支，fresh 传 -1 = 归档档 0.52），负责
							//      「看得出是颗星」，并且 hover 时整颗点亮 + 出环。
							pushStarQuad(arr, p.x, p.y, p.r * 6.0, dimRgb(kindColor(meta)), 0.26, p.tw, 0, -1, birth);
							pushStarQuad(arr, p.x, p.y, p.r * 4.4, dimRgb(kindColor(meta)), 1, p.tw, -1, i, birth);
						} else {
							pushStarQuad(arr, p.x, p.y, p.r * 5.4, hexToRgb(kindColor(meta)), 1, p.tw, fresh, i, birth);
						}
					}
					gl.bindBuffer(gl.ARRAY_BUFFER, starBuf);
					gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(arr), gl.DYNAMIC_DRAW);
					starCount = arr.length / 13;
				}

				let hoverLineIdx = -1;
				function uploadLines() {
					const arr = [];
					for (let li = 0; li < visBox.lines.length; li++) {
						const ln = visBox.lines[li];
						const a = layout.pts[ln[0]];
						const b = layout.pts[ln[1]];
						const c = hexToRgb(kindColor(KIND_META[ln[2]] || KIND_META.special));
						const hot = hoverLineIdx >= 0 && (ln[0] === hoverLineIdx || ln[1] === hoverLineIdx);
						const mul = hot ? 1 : 0.72;
						const al = hot ? 0.6 : 0.22;
						const birthAbs = Math.max(a.star.mtimeMs || 0, b.star.mtimeMs || 0);
						const birth = birthAbs > 0 ? birthAbs - revealDomain.base : -1;
						arr.push(a.x, a.y, c[0] * mul, c[1] * mul, c[2] * mul, al, birth);
						arr.push(b.x, b.y, c[0] * mul, c[1] * mul, c[2] * mul, al, birth);
					}
					gl.bindBuffer(gl.ARRAY_BUFFER, lineBuf);
					gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(arr), gl.DYNAMIC_DRAW);
					lineCount = arr.length / 7;
				}

				function drawQuad(po, buf, count) {
					bindQuadAttrs(gl, po, buf, 13);
					gl.drawArrays(gl.TRIANGLES, 0, count);
				}

				let revealT = null; // null = 全亮；数字 = 诞生回放的当前时刻（墙钟 ms）
				function render(phase) {
					if (geoDirty) { uploadStars(); uploadLines(); geoDirty = false; }
					// 全亮用一个足够大的哨兵（1e30 在 Float32 里仍可表示，且远大于任何跨度）；
					// 回放时刻换算到与顶点里的 birth 同一个时间域 —— 两边的差才是精度问题的所在。
					const rt = revealT === null ? 1e30 : revealT - revealDomain.base;
					gl.viewport(0, 0, canvasEl.width, canvasEl.height);
					// 背景:不透明
					gl.disable(gl.BLEND);
					gl.useProgram(progBg.prog);
					gl.uniform2f(progBg.uni.uRes, W, H);
					gl.uniform1f(progBg.uni.uTime, phase);
					gl.bindBuffer(gl.ARRAY_BUFFER, bgQuadBuf);
					gl.enableVertexAttribArray(progBg.attr.aPos);
					gl.vertexAttribPointer(progBg.attr.aPos, 2, gl.FLOAT, false, 0, 0);
					gl.drawArrays(gl.TRIANGLES, 0, 6);
					// additive:星座线 → 尘星 → 记忆星
					gl.enable(gl.BLEND);
					gl.blendFunc(gl.SRC_ALPHA, gl.ONE);
					if (lineCount > 0) {
						gl.useProgram(progLine.prog);
						gl.uniform2f(progLine.uni.uRes, W, H);
						gl.uniform1f(progLine.uni.uRevealT, rt);
						gl.uniform1f(progLine.uni.uFadeMs, revealDomain.fadeMs);
						gl.bindBuffer(gl.ARRAY_BUFFER, lineBuf);
						if (progLine.attr.aPos >= 0) { gl.enableVertexAttribArray(progLine.attr.aPos); gl.vertexAttribPointer(progLine.attr.aPos, 2, gl.FLOAT, false, 28, 0); }
						if (progLine.attr.aColor >= 0) { gl.enableVertexAttribArray(progLine.attr.aColor); gl.vertexAttribPointer(progLine.attr.aColor, 4, gl.FLOAT, false, 28, 8); }
						if (progLine.attr.aBirth >= 0) { gl.enableVertexAttribArray(progLine.attr.aBirth); gl.vertexAttribPointer(progLine.attr.aBirth, 1, gl.FLOAT, false, 28, 24); }
						gl.drawArrays(gl.LINES, 0, lineCount);
					}
					gl.useProgram(progStar.prog);
					gl.uniform2f(progStar.uni.uRes, W, H);
					gl.uniform1f(progStar.uni.uTime, phase);
					gl.uniform1f(progStar.uni.uHoverIdx, hoverBox.idx);
					gl.uniform1f(progStar.uni.uRevealT, rt);
					gl.uniform1f(progStar.uni.uFadeMs, revealDomain.fadeMs);
					drawQuad(progStar, dustBuf, dustCount);
					if (starCount > 0) drawQuad(progStar, starBuf, starCount);
				}

				return {
					render: render,
					setGeometry: function () { geoDirty = true; },
					setReveal: function (ms) { revealT = typeof ms === "number" ? ms : null; },
					setHighlight: function (idx) {
						const v = typeof idx === "number" ? idx : -1;
						if (v === hoverLineIdx) return;
						hoverLineIdx = v;
						uploadLines();
					},
					destroy: function () {
						try {
							for (const b of [bgQuadBuf, dustBuf, starBuf, lineBuf]) gl.deleteBuffer(b);
							for (const p of [progBg, progStar, progLine]) gl.deleteProgram(p.prog);
						} catch (_) { /* 销毁失败可忽略 */ }
					},
				};
			} catch (e) {
				console.error("sage-starmap: webgl init failed, fallback to 2d", e);
				try {
					const lose = gl.getExtension("WEBGL_lose_context");
					if (lose) lose.loseContext();
				} catch (_) { /* ignore */ }
				return null;
			}
		}

		function makeCanvas2DRenderer(canvasEl, layout, visBox, hoverBox) {
			const W = layout.W;
			const H = layout.H;
			const SCALE = 2;
			canvasEl.width = W * SCALE;
			canvasEl.height = H * SCALE;
			const nowMs = Date.now();
			// 与 WebGL 路径共用同一份时间域（只取 fadeMs 用；这里都是 double，不存在精度问题，
			// 但窗口长度必须一致 —— 否则两条路径的点亮节奏对不上，真机上看就是两套动画）。
			const domain = starmapRevealDomain(layout.pts.filter(function (p, i) { return !!visBox.flags[i]; }));
			const fadeMs = domain.fadeMs;
			function render(phase) {
				const c2d = canvasEl.getContext("2d");
				if (!c2d) return;
				c2d.setTransform(SCALE, 0, 0, SCALE, 0, 0);
				const pal = starmapPalette();
				const bg = c2d.createLinearGradient(0, 0, 0, H);
				bg.addColorStop(0, pal.bg2d[0]);
				bg.addColorStop(1, pal.bg2d[1]);
				c2d.fillStyle = bg;
				c2d.fillRect(0, 0, W, H);
				// 晕染：中心透、边缘略深（浅色档才要，深色档的夜空渐变已经够了）
				if (pal.vignette) {
					const vg = c2d.createRadialGradient(W * 0.5, H * 0.46, 0, W * 0.5, H * 0.46, Math.max(W, H) * 0.72);
					vg.addColorStop(0, hexA(pal.vignette.color, 0));
					vg.addColorStop(1, hexA(pal.vignette.color, pal.vignette.a));
					c2d.fillStyle = vg;
					c2d.fillRect(0, 0, W, H);
				}
				for (let i = 0; i < 150; i++) {
					const x = rand01(i * 97 + 13) * W;
					const y = rand01(i * 31 + 7) * H;
					c2d.globalAlpha = 0.08 + 0.22 * rand01(i * 7 + 3);
					c2d.fillStyle = pal.dust;
					c2d.fillRect(x, y, 1, 1);
				}
				c2d.globalAlpha = 1;
				const rt = state.revealT;
				for (const ln of visBox.lines) {
					const a = layout.pts[ln[0]];
					const b = layout.pts[ln[1]];
					const meta = KIND_META[ln[2]] || KIND_META.special;
					const hot = state.hl >= 0 && (ln[0] === state.hl || ln[1] === state.hl);
					const birth = Math.max(a.star.mtimeMs || 0, b.star.mtimeMs || 0);
					let lrv = 1;
					if (rt !== null) {
						const lt = Math.max(0, Math.min(1, (rt - birth) / fadeMs));
						lrv = lt * lt * (3 - 2 * lt);
						if (lrv <= 0) continue;
					}
					c2d.strokeStyle = hexA(kindColor(meta), (hot ? 0.6 : 0.22) * lrv);
					c2d.lineWidth = 1;
					c2d.beginPath();
					c2d.moveTo(a.x, a.y);
					c2d.lineTo(b.x, b.y);
					c2d.stroke();
				}
				for (let i = 0; i < layout.pts.length; i++) {
					if (!visBox.flags[i]) continue;
					const p = layout.pts[i];
					const meta = KIND_META[p.star.kind] || KIND_META.special;
					let rv = 1;
					if (rt !== null && p.star.mtimeMs > 0) {
						const st = Math.max(0, Math.min(1, (rt - p.star.mtimeMs) / fadeMs));
						rv = st * st * (3 - 2 * st);
						if (rv <= 0) continue;
					}
					const tw = 0.72 + 0.28 * Math.sin(phase * 2.1 + p.tw * Math.PI * 2);
					if (p.star.archived === true) {
						// 暗星（canvas2d 兜底路径）：与 webgl 同一档 —— 核心小而暗、外面一圈很淡的冷辉光。
						// 有辉光才「数得出来」；hover 时整颗点亮 + 描边环，这是它能被发现的关键。
						const hot = hoverBox.idx === i;
						const dc = dimRgb(kindColor(meta));
						const rgba = (a) => "rgba(" + Math.round(dc[0] * 255) + "," + Math.round(dc[1] * 255) + "," + Math.round(dc[2] * 255) + "," + a.toFixed(3) + ")";
						const haloR = p.r * 3.4;
						const hg = c2d.createRadialGradient(p.x, p.y, 0, p.x, p.y, haloR);
						hg.addColorStop(0, rgba((hot ? 0.50 : 0.26) * rv));
						hg.addColorStop(1, rgba(0));
						c2d.fillStyle = hg;
						c2d.beginPath();
						c2d.arc(p.x, p.y, haloR, 0, Math.PI * 2);
						c2d.fill();
						c2d.globalAlpha = (hot ? 0.95 : 0.52) * rv;
						c2d.fillStyle = dimCss(kindColor(meta));
						c2d.beginPath();
						c2d.arc(p.x, p.y, Math.max(1.2, p.r * 0.7), 0, Math.PI * 2);
						c2d.fill();
						c2d.globalAlpha = 1;
						if (hot) {
							c2d.strokeStyle = dimCss(kindColor(meta));
							c2d.lineWidth = 1;
							c2d.beginPath();
							c2d.arc(p.x, p.y, p.r + 5, 0, Math.PI * 2);
							c2d.stroke();
						}
						continue;
					}
					if (p.star.mtimeMs > 0 && nowMs - p.star.mtimeMs < FRESH_MS) {
						const pr = p.r + 5 + 3 * (0.5 + 0.5 * Math.sin(phase * 1.4 + p.tw * 6.28));
						c2d.strokeStyle = hexA(kindColor(meta), 0.4 * rv);
						c2d.lineWidth = 1;
						c2d.beginPath();
						c2d.arc(p.x, p.y, pr, 0, Math.PI * 2);
						c2d.stroke();
					}
					const glowR = p.r * 4.2;
					const g = c2d.createRadialGradient(p.x, p.y, 0, p.x, p.y, glowR);
					g.addColorStop(0, hexA(kindColor(meta), 0.5 * tw * rv));
					g.addColorStop(1, hexA(kindColor(meta), 0));
					c2d.fillStyle = g;
					c2d.beginPath();
					c2d.arc(p.x, p.y, glowR, 0, Math.PI * 2);
					c2d.fill();
					c2d.globalAlpha = (0.62 + 0.38 * tw) * rv;
					c2d.fillStyle = kindColor(meta);
					c2d.beginPath();
					c2d.arc(p.x, p.y, p.r, 0, Math.PI * 2);
					c2d.fill();
					c2d.globalAlpha = 1;
					if (hoverBox.idx === i) {
						c2d.strokeStyle = hexA(kindColor(meta), 0.9 * rv);
						c2d.lineWidth = 1;
						c2d.beginPath();
						c2d.arc(p.x, p.y, p.r + 5, 0, Math.PI * 2);
						c2d.stroke();
					}
				}
			}
			const state = { revealT: null, hl: -1 };
			return {
				render: render,
				setGeometry: null,
				setReveal: function (ms) { state.revealT = typeof ms === "number" ? ms : null; },
				setHighlight: function (idx) { state.hl = typeof idx === "number" ? idx : -1; },
				destroy: null,
			};
		}

		function createRenderer(canvasEl, layout, visBox, hoverBox) {
			const wgl = makeWebGLRenderer(canvasEl, layout, visBox, hoverBox);
			if (wgl) return wgl;
			return makeCanvas2DRenderer(canvasEl, layout, visBox, hoverBox);
		}

		/**
		 * 星图动画的统一时钟（Q15）。
		 *
		 * rAF 回调的时间戳与 `performance.now()` 是**同一个原点**（单调、从页面加载起算），
		 * 而 `Date.now()` 是 epoch 毫秒 —— 两套混用会让相位变成大负数。旧版入场动画就是这个
		 * bug：`t0 = Date.now()` 去减 rAF 的 `ts`，`ts - t0` 恒为大负数 → 永远「入场没结束」，
		 * 但每帧画完又不接着排帧，于是入场只画了一帧、相位还是负的。
		 *
		 * 星图里所有「过了多少毫秒」都走这里（freshness 那种墙钟判断除外，那本来就该用 Date.now）。
		 */
		function starmapNow() {
			return (typeof performance !== "undefined" && performance && typeof performance.now === "function")
				? performance.now()
				: Date.now();
		}

		// ── 星图主体（canvas + 图例 + 详情面板）──
		function StarMap(props) {
			const ctx = props.ctx || appCtx;
			const onClose = props.onClose;
			const dataS = react.useState(null);
			const data = dataS[0];
			const setData = dataS[1];
			const errS = react.useState("");
			const err = errS[0];
			const setErr = errS[1];
			const canvasS = react.useState(null);
			const canvasEl = canvasS[0];
			const setCanvasEl = canvasS[1];
			const layoutS = react.useState(null);
			const layout = layoutS[0];
			const setLayout = layoutS[1];
			const hoverS = react.useState(null);
			const hover = hoverS[0];
			const setHover = hoverS[1];
			const selS = react.useState(null);
			const selected = selS[0];
			const setSelected = selS[1];
			const kindsS = react.useState(null);
			const kindsOn = kindsS[0];
			const setKindsOn = kindsS[1];
			const queryS = react.useState("");
			const query = queryS[0];
			const setQuery = queryS[1];
			const busyS = react.useState(false);
			const busy = busyS[0];
			const setBusy = busyS[1];
			// 2.4.1：默认视角是**时间线**。产品要求「点开这个标签先看见按时间排的条目」——
			// 星空是这个功能的可选视角，不是入口。原先默认星空，理由是它更适合当招牌视觉；
			// 但一个叫「时间线」的标签第一屏却是一张星图，等于让人先猜这里是什么。
			// 代价：8 条「画布真的画出来了 / 点得中暗星」的渲染断言失去前提，
			// 所以 client-render-test 里补了一条切视角的入口（先点「星空」再断言）。
			const viewS = react.useState("timeline");
			const viewMode = viewS[0];
			const setViewMode = viewS[1];
			const emptySkyS = react.useState(false);
			const emptySky = emptySkyS[0];
			const setEmptySky = emptySkyS[1];
			const replayingS = react.useState(false);
			const replaying = replayingS[0];
			const setReplaying = replayingS[1];
			const replayDateS = react.useState(null);
			const replayDate = replayDateS[0];
			const setReplayDate = replayDateS[1];
			// 档案馆开关：默认**开** —— 关着的默认值等于用户不知道图上有归档星。
			// 关掉只改本地可见性，不重新取数（数据一次拿全，过滤在客户端做）。
			const showArchS = react.useState(true);
			const showArchive = showArchS[0];
			const setShowArchive = showArchS[1];
			const restoringS = react.useState(null);
			const restoring = restoringS[0];
			const setRestoring = restoringS[1];

			const hoverBox = react.useRef({ idx: -1 }).current;
			const visBox = react.useRef({ flags: [], lines: [] }).current;
			const drawBox = react.useRef({ renderer: null, t0: 0, markDirty: null }).current;
			const replayBox = react.useRef({ raf: 0, active: false }).current;

			// 宿主主题：切主题要把画布重建一遍（底色/星点色都变了），所以它是个 state，
			// 并进渲染 effect 的依赖。挂 observer 而不是每次 render 读属性 —— 属性变了要主动重画。
			const themeKeyS = react.useState(isDarkTheme() ? "dark" : "light");
			const themeKey = themeKeyS[0];
			const setThemeKey = themeKeyS[1];
			react.useEffect(() => {
				if (typeof document === "undefined" || !document.body) return undefined;
				const sync = () => setThemeKey(isDarkTheme() ? "dark" : "light");
				sync();
				const mo = new MutationObserver(sync);
				mo.observe(document.body, { attributes: true, attributeFilter: ["data-ds-dark-theme"] });
				return () => mo.disconnect();
			}, []);

			// Esc 分层：详情面板开着时先关面板（capture 阶段拦截），再按才落到 overlay 关星空。
			react.useEffect(() => {
				if (!selected) return undefined;
				const onKey = (e) => {
					if (e.key === "Escape") {
						e.stopPropagation();
						setSelected(null);
					}
				};
				document.addEventListener("keydown", onKey, true);
				return () => document.removeEventListener("keydown", onKey, true);
			}, [selected]);

			react.useEffect(() => {
				let alive = true;
				setBusy(true);
				const remote = ctx.get("remote.starmap");
				if (!remote) { setErr("remote.starmap 不可用（remote 未挂载）"); return undefined; }
				let settled = false;
				const guard = setTimeout(() => {
					if (!alive || settled) return;
					settled = true;
					setBusy(false);
					setErr("拉取超时：starmap 服务 20 秒无响应——Host 端服务大概率未激活，需要重启 DSH 让插件行重新装载");
				}, 20000);
				remote.listStars(true).then((r) => {
					if (!alive || settled) return;
					settled = true;
					clearTimeout(guard);
					setBusy(false);
					const d = unwrap(r);
					if (d && Array.isArray(d.stars)) {
						setData(d);
						const on = {};
						for (const k of KIND_ORDER) on[k] = true;
						setKindsOn(on);
					} else setErr("Host 数据无效：" + preview(d));
				}, (e) => {
					if (!alive || settled) return;
					settled = true;
					clearTimeout(guard);
					setBusy(false);
					setErr(detail(e));
				});
				return () => { alive = false; clearTimeout(guard); };
			}, []);

			// 布局只依赖数据：canvas 尚未挂载也要先把 layout 算出来，
			// 否则「layout 等 canvasEl、canvas 又等 layout」互相死锁（v0.2.0 遗留 bug，
			// 表现为永远停在「整理星图…」）。
			react.useEffect(() => {
				if (!data) return;
				setLayout(computeLayout(data.stars, 940, 520));
			}, [data]);

			react.useEffect(() => {
				if (!data || !layout || !canvasEl) return undefined;
				const renderer = createRenderer(canvasEl, layout, visBox, hoverBox);
				drawBox.renderer = renderer;
				// t0 与 rAF 的 ts 必须同一时钟（见 starmapNow）。旧版用 Date.now 当 t0，
				// 于是相位是 epoch 级的大负数，入场窗口永远关不上。
				drawBox.t0 = starmapNow();
				renderer.render(0);

				// ── 按需重绘（重做过一版）──
				// 旧版是一个常驻 rAF 循环：只要星图页开着就永远满帧重画，后台标签页也一样，
				// 而画面其实早就静止了。新的规矩只有三种情况会画：
				//   1. 入场展示动画期间（约 1.3s，星点按诞生时间依次点亮）
				//   2. 有人调 markDirty()（hover / 数据或筛选变化 / 尺寸变化 / 回放）
				//   3. 诞生回放进行中
				// 其余时间一帧都不画。另外帧率封顶 30fps，页面不可见时暂停（回来再补一帧）。
				const FRAME_MS = 1000 / 30;
				const ENTRANCE_MS = 1300;
				let raf = 0;
				let dirty = true;
				let lastDraw = 0;
				function schedule() {
					if (!raf) raf = window.requestAnimationFrame(tick);
				}
				/** 还需要连续帧的两种状态：入场动画没走完 / 诞生回放激活。 */
				function animating(ts) {
					return (ts - drawBox.t0 < ENTRANCE_MS) || replayBox.active === true;
				}
				function tick(ts) {
					raf = 0;
					if (!drawBox.renderer) return;
					if (animating(ts)) dirty = true;
					// 页面不可见：这一帧不画，也**不**再排下一帧（旧版直接 return，结果从后台
					// 切回来就再也不画了）。visibilitychange 回到可见时会补一帧。
					if (typeof document !== "undefined" && document && document.hidden) {
						dirty = true;
						return;
					}
					if (!dirty) return;
					if (ts - lastDraw < FRAME_MS) { schedule(); return; }
					dirty = false;
					lastDraw = ts;
					drawBox.renderer.render((ts - drawBox.t0) / 1000);
					// 入场 / 回放没结束就接着排下一帧；静止之后一帧都不排（不允许常驻空转）。
					if (animating(ts)) schedule();
				}
				drawBox.markDirty = function () { dirty = true; schedule(); };
				// 从后台标签页回来：补一帧（隐藏期间不排帧，靠这个事件唤醒）。
				const onVisibility = function () {
					if (typeof document === "undefined" || !document) return;
					if (document.hidden) { dirty = true; return; }
					dirty = true;
					schedule();
				};
				if (typeof document !== "undefined" && document && typeof document.addEventListener === "function") {
					document.addEventListener("visibilitychange", onVisibility);
				}
				schedule();

				return () => {
					window.cancelAnimationFrame(raf);
					if (typeof document !== "undefined" && document && typeof document.removeEventListener === "function") {
						document.removeEventListener("visibilitychange", onVisibility);
					}
					drawBox.renderer = null;
					drawBox.markDirty = null;
					replayBox.active = false;
					window.cancelAnimationFrame(replayBox.raf);
					replayBox.raf = 0;
					if (renderer.destroy) renderer.destroy();
				};
			}, [data, layout, canvasEl, themeKey]);

			react.useEffect(() => {
				if (!data || !layout || !kindsOn) return;
				const q = query.trim().toLowerCase();
				const vis = buildVisibility(layout, kindsOn, q, showArchive);
				visBox.flags = vis.flags;
				visBox.lines = vis.lines;
				let anyVis = false;
				for (let i = 0; i < vis.flags.length; i++) { if (vis.flags[i]) { anyVis = true; break; } }
				setEmptySky(!anyVis);
				if (drawBox.renderer) {
					if (drawBox.renderer.setGeometry) drawBox.renderer.setGeometry();
					// 交给按需重绘那一套：下一帧画（<33ms），不再这里直接 render
					if (drawBox.markDirty) drawBox.markDirty();
					else drawBox.renderer.render((starmapNow() - drawBox.t0) / 1000);
				}
			}, [data, layout, kindsOn, query, showArchive]);

			function hitTest(e) {
				if (!layout) return -1;
				const rect = e.currentTarget.getBoundingClientRect();
				if (rect.width <= 0) return -1;
				const sx = (e.clientX - rect.left) * (layout.W / rect.width);
				const sy = (e.clientY - rect.top) * (layout.H / rect.height);
				let best = -1;
				let bestD = Infinity;
				for (let i = 0; i < layout.pts.length; i++) {
					if (!visBox.flags[i]) continue;
					const p = layout.pts[i];
					const dx = p.x - sx;
					const dy = p.y - sy;
					const d = dx * dx + dy * dy;
					// 每颗星有自己的热区：暗星画得小，热区反而要更大（16px），否则
					// 就成了「看得见但点不中」。活星仍是 12px。
					const lim = p.star.archived === true ? 256 : 144;
					if (d < lim && d < bestD) { bestD = d; best = i; }
				}
				return best;
			}

			function onMove(e) {
				if (!layout) return;
				const rect = e.currentTarget.getBoundingClientRect();
				const best = hitTest(e);
				if (best !== hoverBox.idx) {
					hoverBox.idx = best;
					if (drawBox.renderer && drawBox.renderer.setHighlight) drawBox.renderer.setHighlight(best);
					if (drawBox.markDirty) drawBox.markDirty();
				}
				if (best >= 0) {
					const p = layout.pts[best];
					const cssX = p.x * (rect.width / layout.W);
					const cssY = p.y * (rect.height / layout.H);
					// 靠右的星摘要翻到左侧，避免溢出/被详情面板压住
					const flip = cssX > layout.W * 0.58;
					const left = flip ? Math.max(8, cssX - 292) : cssX + 12;
					setHover({ star: p.star, left: left, top: cssY - 8 });
				} else setHover(null);
			}

			function onLeave() {
				hoverBox.idx = -1;
				if (drawBox.renderer && drawBox.renderer.setHighlight) drawBox.renderer.setHighlight(-1);
				if (drawBox.markDirty) drawBox.markDirty();
				setHover(null);
			}

			/**
			 * 打开详情。归档星不在这里展开正文：starmap.readFile 只读记忆根目录，
			 * 归档那份在 archive/ 下取不到 —— 与其弹一句「读取失败」，不如面板直接
			 * 给归档信息 + 「恢复」；恢复之后远程自然读得到它。
			 */
			function openStar(st) {
				setSelected({ star: st, text: null });
				if (st.archived === true) return;
				const remote = ctx.get("remote.starmap");
				if (!remote) return;
				remote.readFile(st.file).then((r) => {
					const d = unwrap(r);
					setSelected((prev) => {
						if (prev && prev.star.file === st.file) {
							return { star: prev.star, text: d && typeof d.content === "string" ? d.content : "(读取失败)" };
						}
						return prev;
					});
				}, () => {
					setSelected((prev) => (prev && prev.star.file === st.file ? { star: prev.star, text: "(读取失败)" } : prev));
				});
			}

			/** 从星图直接恢复一颗归档星：成功后重新取数，星回到活星区。 */
			function restoreStar(st) {
				const remote = ctx.get("remote.memory");
				if (!remote || typeof remote.restore !== "function") {
					setErr("宿主侧没有 restore 接口（插件版本较旧）");
					return;
				}
				setErr("");
				setRestoring(st.file);
				remote.restore(st.file).then((r) => {
					setRestoring(null);
					if (r && r.ok === false) { setErr(r.error || "恢复被拒绝"); return; }
					setSelected(null);
					refresh();
				}, (e) => {
					setRestoring(null);
					setErr(detail(e));
				});
			}

			function onClick(e) {
				const best = hitTest(e);
				if (best < 0 || !layout) return;
				openStar(layout.pts[best].star);
			}

			function refresh() {
				const remote = ctx.get("remote.starmap");
				if (!remote) return;
				setData(null);
				setLayout(null);
				setSelected(null);
				setErr("");
				setBusy(true);
				// 连归档星一起取：暗星是背景，不该为它再跑一次请求。
				remote.listStars(true).then((r) => {
					setBusy(false);
					const d = unwrap(r);
					if (d && Array.isArray(d.stars)) setData(d);
					else setErr("Host 返回了空数据");
				}, (e) => {
					setBusy(false);
					setErr(String((e && e.message) || e));
				});
			}

			function toggleKind(k) {
				setKindsOn((prev) => {
					const next = {};
					for (const kk in prev) next[kk] = prev[kk];
					next[k] = !prev[k];
					return next;
				});
			}

			// ── 诞生回放：按 mtime 顺序把星空重新点亮一遍 ──
			function stopReplay() {
				replayBox.active = false;
				window.cancelAnimationFrame(replayBox.raf);
				replayBox.raf = 0;
				if (drawBox.renderer && drawBox.renderer.setReveal) drawBox.renderer.setReveal(null);
				// 停回放要回到「全亮」：markDirty 让绘制循环补这一帧。
				if (drawBox.markDirty) drawBox.markDirty();
				setReplaying(false);
				setReplayDate(null);
			}
			function startReplay() {
				if (!data || !drawBox.renderer || !drawBox.renderer.setReveal) return;
				let mn = Infinity;
				let mx = 0;
				for (const s of data.stars) {
					const m = s.mtimeMs || 0;
					if (m < mn) mn = m;
					if (m > mx) mx = m;
				}
				if (!isFinite(mn)) return;
				window.cancelAnimationFrame(replayBox.raf);
				const span = Math.max(mx - mn, 60000) + 2400;
				const dur = 18000;
				let t0 = null;
				replayBox.active = true;
				setReplaying(true);
				// 关键：回放期间由「按需绘制」那套逐帧重画。setReveal 只改渲染器的变量，
				// 不标脏 / 不唤醒绘制循环的话屏幕上什么都不动（旧版就是这样，回放是空的）。
				if (drawBox.markDirty) drawBox.markDirty();
				let lastLabel = 0;
				const tick = (ts) => {
					if (!replayBox.active) return;
					// 进度也用 rAF 的单调时间戳，和绘制循环同一个时钟（旧版用 Date.now 又混了一次）。
					if (t0 === null) t0 = ts;
					const p = Math.min(1, (ts - t0) / dur);
					const cur = mn - 1200 + span * p;
					if (drawBox.renderer && drawBox.renderer.setReveal) drawBox.renderer.setReveal(cur);
					if (ts - lastLabel > 250) {
						lastLabel = ts;
						setReplayDate(Math.min(mx, cur));
					}
					if (p >= 1) { stopReplay(); return; }
					replayBox.raf = window.requestAnimationFrame(tick);
				};
				replayBox.raf = window.requestAnimationFrame(tick);
			}

			// 归档星数（数据一次取全，含归档）：头部开关与图例计数都要用。
			const archivedN = data ? data.stars.filter((s) => s.archived === true).length : 0;

			let body;
			if (err) {
				body = h("div", { className: "smap-status" }, "点亮失败：" + err);
			} else if (!data || !layout || !kindsOn) {
				body = h("div", { className: "smap-status" }, busy ? "正在点亮星空…" : "整理星图…");
			} else {
				// 「显示档案馆」关掉时，图例计数也只算活星 —— 屏幕上没有的东西不该占数字。
				const viewStars = showArchive ? data.stars : data.stars.filter((s) => s.archived !== true);
				const legendKids = [];
				for (const k of KIND_ORDER) {
					const n = viewStars.filter((s) => s.kind === k).length;
					if (n === 0) continue;
					legendKids.push(h("span", {
						key: k,
						className: "smap-lg-item" + (kindsOn[k] ? "" : " off"),
						onClick: () => toggleKind(k),
						title: "点击显示/隐藏这一类",
					},
					h("span", { className: "smap-dot", style: { background: kindColor(KIND_META[k]) } }),
					KIND_META[k].label + " " + n));
				}
				let totalBytes = 0;
				let newest = 0;
				for (const s of viewStars) {
					totalBytes += s.bytes || 0;
					if (s.mtimeMs > newest) newest = s.mtimeMs;
				}
				legendKids.push(h("span", { key: "count", className: "smap-count" },
					viewStars.length + " 条 · " + fmtSize(totalBytes) + (newest ? " · 最近更新 " + fmtDate(newest) : "") +
					(showArchive && archivedN ? " · 档案馆 " + archivedN + " 颗暗星" : "") +
					" · 单击看" + (showArchive && archivedN ? "详情" : "全文")));

				const tip = hover ? (() => {
					const meta = KIND_META[hover.star.kind] || KIND_META.special;
					const kids = [
						h("div", { key: "t", className: "smap-tip-title" }, hover.star.title),
						h("div", { key: "k", className: "smap-tip-kind" },
							meta.label + " · " + hover.star.file + " · " + fmtSize(hover.star.bytes)),
					];
					if (hover.star.archived === true) {
						// 悬浮也要说清它是档案馆里的：暗星外表已经不同，别让人猜。
						kids.push(h("div", { key: "arch", className: "smap-tip-kind" },
							"已归档" + (hover.star.archivedAt ? " · " + hover.star.archivedAt : "") +
							(hover.star.archivedReason ? " · " + hover.star.archivedReason : "")));
					}
					if (hover.star.desc) {
						const d = hover.star.desc.length > 90 ? hover.star.desc.slice(0, 90) + "…" : hover.star.desc;
						kids.push(h("div", { key: "d", className: "smap-tip-desc" }, d));
					}
					return h("div", { className: "smap-tip", style: { left: hover.left, top: hover.top } }, kids);
				})() : null;

				let panel = null;
				if (selected) {
					const meta = KIND_META[selected.star.kind] || KIND_META.special;
					const panelKids = [
						h("div", { key: "head", className: "smap-panel-head" },
							h("span", { className: "smap-panel-title" }, selected.star.title),
							h("button", { className: "smap-btn", onClick: () => setSelected(null), title: "关闭" }, "×")),
						h("div", { key: "meta", className: "smap-panel-meta" },
							h("span", { className: "smap-meta-dot", style: { background: kindColor(meta) } }),
							meta.label + " · " + selected.star.file + " · " + fmtSize(selected.star.bytes) +
							// 归档星的 mtime 是「当年写下」的时间，跟「什么时候收起来的」不是一回事 ——
							// 这里只留「已归档」，具体时间在下面的归档块里给。
							(selected.star.archived === true
								? " · 已归档"
								: (selected.star.mtimeMs ? " · " + fmtDate(selected.star.mtimeMs) : ""))),
					];
					if (selected.star.archived === true) {
						// 归档星：不展开正文（远程读不到 archive/），给归档信息 + 一键恢复。
						// 恢复了就能正常读 —— 面板给出的是一条出路，不是一个死状态。
						panelKids.push(h("div", { key: "arch", className: "smap-panel-arch" }, [
							h("div", { key: "at" }, "已归档于 " + (selected.star.archivedAt || "（时间未知）")),
							h("div", { key: "why" }, "理由：" + (selected.star.archivedReason || "（没写）")),
							h("div", { key: "hint", className: "smap-panel-meta" },
								"归档的记忆不参与检索与星图；原文仍在记忆目录的 archive/ 下，恢复后即可正常阅读。"),
							h("button", {
								key: "restore", className: "smap-btn smap-btn-primary",
								disabled: restoring === selected.star.file,
								onClick: () => restoreStar(selected.star),
							}, restoring === selected.star.file ? "恢复中…" : "恢复到活动记忆"),
						]));
					} else if (selected.text === null) panelKids.push(h("div", { key: "loading", className: "smap-status" }, "展开中…"));
					else panelKids.push(h("div", { key: "body" }, renderMarkdown(selected.text)));
					panel = h("div", { className: "smap-panel" }, panelKids);
				}

				let mainView;
				if (viewMode === "timeline") {
					const q2 = query.trim().toLowerCase();
					const sorted = data.stars
						.filter((s) => starVisible({ star: s }, kindsOn, q2, showArchive))
						.sort((a, b) => (b.mtimeMs || 0) - (a.mtimeMs || 0) || a.file.localeCompare(b.file));
					mainView = h("div", { className: "smap-wrap", key: "wrap" },
						h("div", { className: "smap-timeline" },
							sorted.length === 0
								? h("div", { className: "smap-status" }, "这片天区安静了")
								: sorted.map((s) => h("div", {
										className: "smap-tl-item" + (s.archived === true ? " smap-tl-item--arch" : ""),
										key: s.file,
										onClick: () => openStar(s),
										title: s.archived === true ? "归档案：点开看归档信息并恢复" : "展开全文",
									},
									h("span", { className: "smap-meta-dot", style: { background: s.archived === true ? dimCss(kindColor(KIND_META[s.kind] || KIND_META.special)) : kindColor(KIND_META[s.kind] || KIND_META.special), flex: "none", alignSelf: "center" } }),
									s.archived === true ? h("span", { className: "smap-ar-badge" }, "已归档") : null,
									h("span", { className: "smap-tl-date", title: s.mtimeMs ? fmtDate(s.mtimeMs) : "" }, s.mtimeMs ? fmtRel(s.mtimeMs) : "—"),
									h("span", { className: "smap-tl-title" }, s.title),
									h("span", { className: "smap-tl-desc" }, s.desc || "")))),
						panel);
				} else {
					mainView = h("div", { className: "smap-wrap", key: "wrap" },
						h("canvas", {
							className: "smap-canvas",
							ref: setCanvasEl,
							onMouseMove: onMove,
							onMouseLeave: onLeave,
							onClick: onClick,
						}),
						emptySky ? h("div", { className: "smap-empty" }, "这片天区安静了") : null,
						tip,
						panel);
				}
				body = [
					mainView,
					h("div", { className: "smap-legend", key: "legend" }, legendKids),
				];
			}

			return h("div", { className: "smap-card" },
				// 卡片里不再重复标题那一行 —— 标签本身叫「时间线」，标题已经在面板顶部
				// 那条共用头部带里（「我在哪」），这里只留控件，少一行噪音。
				h("div", { className: "smap-head" },
					h("span", { className: "smap-spacer" }),
					// 2.4.1：内部视角按钮叫「列表 | 星空」—— 标签已经叫「时间线」，
					// 里面再放一个「时间线」按钮就成了「时间线 ▸ 时间线 | 星空」，读起来像 bug。
					// 「列表」也更准：它就是按更新时间倒序的条目列表。
					h("span", { className: "smap-viewtoggle" },
						h("button", { className: "smap-vt-btn" + (viewMode === "timeline" ? " on" : ""), onClick: () => setViewMode("timeline"), title: "列表视角：最近更新在前" }, "列表"),
						h("button", { className: "smap-vt-btn" + (viewMode === "sky" ? " on" : ""), onClick: () => setViewMode("sky"), title: "星空视角：星座分布" }, "星空")),
					// 档案馆开关：默认开。关掉只是本地不再画暗星，不重新取数。
					// 只留文字，不挂数字（计数归脚注的「档案馆 N 颗暗星」）；开/关靠 on 态
					// 与 aria-pressed 的样式差，别让人猜现在是开还是关。
					h("button", {
						className: "smap-btn smap-ar-toggle" + (showArchive ? " on" : ""),
						"aria-pressed": showArchive ? "true" : "false",
						onClick: () => setShowArchive(!showArchive),
						title: showArchive
							? "开着：已归档的记忆画成暗星。点一下只留活星（不重新取数）"
							: "关着：图上只有活星。点一下把已归档的记忆也画成暗星",
					}, "显示档案馆"),
					viewMode === "sky" ? h("button", {
						className: "smap-btn" + (replaying ? " smap-replay-on" : ""),
						onClick: () => (replaying ? stopReplay() : startReplay()),
						title: "按记忆写下的顺序，把这片天重新点亮一遍",
					}, replaying ? "停止" : "回放") : null,
					replaying && replayDate ? h("span", { className: "smap-replay-date" }, fmtDate(replayDate) + " · 诞生中") : null,
					h("input", {
						className: "smap-search",
						placeholder: "找一颗星…",
						value: query,
						onChange: (e) => setQuery(e.target.value),
					}),
					h("button", { className: "smap-btn", onClick: refresh, title: "重新读取记忆目录" }, busy ? "…" : "刷新"),
					onClose ? h("button", { className: "smap-btn", onClick: onClose, title: "关闭 (Esc)" }, "关闭") : null),
				body);
		}

		injectCss();
		return { StarMap: StarMap };

})(require, react);



		// ── 手写 strict codec（浏览器无 zod，typert 只要求 parse 方法）──
		// 基元（parseSchema / isStr / isBool / isNum / strSchema）在 05-shared.js。
		const isStrArr = (v) => { if (!Array.isArray(v)) throw new Error("expected string array"); for (const x of v) isStr(x); };
		// 字段必须与宿主 `lib/typert.host.js` 的 fileSchema **同宽**（strict 会剥掉未声明字段）：
		// 少了 tags / locked，列表页的「按标签筛」与「锁定」按钮就永远拿到 undefined。
		// 2.30.0 加 `exposedBy`（可选）：外部访问面板据此画勾选，不再自己算白名单判据。
		const fileSchema = optionalFields(parseSchema({ "file": isStr, "type": isStr, "description": isStr, "size": isNum, "tags": isStrArr, "locked": isBool }), { "revision": isStr, "exposedBy": isStr });
		const listSchema = { fields: fileSchema.fields, parse(v) { if (!Array.isArray(v)) throw new Error("expected array"); v.forEach((f) => fileSchema.parse(f)); return v; } };
		const readSchema = withOptional(parseSchema({ "name": isStr, "content": isStr }), ["revision"]);
		const writeSchema = optionalFields(parseSchema({ "ok": isBool, "file": isStr }), { "error": isStr, "code": isStr, "revision": isStr });
		const deleteSchema = optionalFields(parseSchema({ "ok": isBool }), { "file": isStr, "error": isStr, "code": isStr, "keptAt": isStr });
		const deleteOptsSchema = optionalFields(parseSchema({}), { "expectedRevision": isStr });
		// `archived` 每颗星都有（活动星是 false）；archivedAt / archivedReason 只对归档星出现，
		// 且旧版 autodream 归档的文件没有它们 —— 所以是 optional（与宿主 manifest 一致）。
		const starmapStarSchema = withOptional(
			parseSchema({ "file": isStr, "kind": isStr, "title": isStr, "desc": isStr, "bytes": isNum, "mtimeMs": isNum, "archived": isBool }),
			["archivedAt", "archivedReason"],
		);
		const starmapListSchema = { fields: ["count", "stars"], elementFields: starmapStarSchema.fields, parse(v) { if (!v || typeof v !== "object") throw new Error("expected object"); if (!Array.isArray(v.stars)) throw new Error("expected stars array"); v.stars.forEach((f) => starmapStarSchema.parse(f)); return v; } };
		const starmapReadSchema = parseSchema({ "name": isStr, "content": isStr });

		// ── 归档区（v0.9.0 档案馆）──
		// 客户端只声明 remote 面：面板上的「已归档」区由后续 UI 任务接。
		// 结果 codec 与宿主 manifest 逐字段对齐（ArchiveResult 的 file / error 都可选，
		// 成功回 file、失败回 error，所以这里只硬校 ok）。
		const boolSchema = { parse(v) { isBool(v); return v; } };
		// 归档结果（宿主的 archiveResultSchema）：**除 ok 外全部 optional**。失败分支没有 file，
		// 把它当必填会把「失败」判成坏结果 —— 宿主的 typert.host.js 有同一条注释。
		// `unindexed` / `indexed` 是 boolean，所以不能套 withOptional（那个只做 isStr）。
		const archiveResultFields = { "file": isStr, "error": isStr, "archivedReason": isStr, "unindexed": isBool, "indexed": isBool, "indexError": isStr };
		const archiveResultSchema = optionalFields(parseSchema({ "ok": isBool }), archiveResultFields);
		// archive / restore / deleteArchived / writeArchived 四个 remote 共用这一个形状。
		const archiveSchema = archiveResultSchema;
		const archivedFileSchema = parseSchema({
			"file": isStr, "type": isStr, "description": isStr, "size": isNum,
			"tags": isStrArr,
			"archivedAt": isStr, "archivedReason": isStr,
			// 2.1.6（外部审查 Q07）：内容身份（归档代次 + 正文 revision）。它不是装饰 ——
			// 「彻底删除」必须把它原样交回宿主，否则只能按名字删，而名字不是身份。
			"revision": isStr,
		});
		const archivedListSchema = {
			fields: ["count", "files"],
			elementFields: archivedFileSchema.fields,
			parse(v) {
				if (!v || typeof v !== "object") throw new Error("sage-mem: expected object");
				if (!Array.isArray(v.files)) throw new Error("sage-mem: expected files array");
				v.files.forEach((f) => archivedFileSchema.parse(f));
				return v;
			},
		};
		// 归档文件的读 / 写（B1b）：形状与活跃记忆那套的 readSchema / writeSchema 对称。
		const archivedReadSchema = withOptional(parseSchema({ "name": isStr, "content": isStr }), ["revision"]);
		// 宿主 `archivedWriteResultSchema` 与 `writeResultSchema` **同形、只是类型名不同**
		// （typert.host.js 的注释明说这一点）——所以直接复用 writeSchema 的字段面。
		const archivedWriteSchema = writeSchema;
		// 「彻底删除」的入参：`archivedAt`（展示时间）+ `revision`（内容身份，见 archive.js 的
		// archivedRevisionOf）。两个都不是装饰 —— 宿主拿它们核对「要删的是不是用户确认过的那一版」；
		// 只有前者的旧确认在 2.1.6 起会被宿主拒绝（分钟精度的时间不是内容身份）。
		const archiveStampSchema = strSchema;
		const archiveRevisionSchema = { parse(v) { isStr(v); if (v.length === 0) throw new Error("sage-mem: expected revision"); return v; } };

		// ── 2.1.2（Q02）写协议：读快照 revision / 写回执的 additive 字段 / 写选项 ──
		/**
		 * **可选**字段校型：新宿主一定给（读 revision、写 code / revision），旧宿主没有。
		 * 混合版本环境里「旧宿主 + 新面板」必须还能用，所以这里不能当必填字段拒掉；
		 * 但字段给了就必须是字符串 —— 否则面板拿到一个数字或对象会静默走错分支。
		 */
		function optionalFields(base, spec) {
			return {
				// 可选字段并入字段集：对表时宿主 zod 的 optional 字段也在它的 shape 里，
				// 两边必须一样宽，否则「客户端没声明 optional 字段」会被误报成漂移。
				fields: (base.fields || []).concat(Object.keys(spec)),
				parse(v) {
					base.parse(v);
					for (const [k, check] of Object.entries(spec)) if (k in v) check(v[k]);
					return v;
				},
			};
		}
		/** 可选字段全是字符串时的简写（读 revision / 写 code / revision）。 */
		function withOptional(base, keys) {
			return optionalFields(base, Object.fromEntries(keys.map((k) => [k, isStr])));
		}
		/**
		 * 写协议的第三参（`{ expectedRevision?, create? }`）——**两个字段都可选**。
		 * 不传 = 旧调用方，行为与从前一致（宿主会打一条 warn）；传了就必须是正确类型。
		 */
		const writeOptsSchema = {
			parse(v) {
				if (v === null || typeof v !== "object" || Array.isArray(v)) throw new Error("sage-mem: expected object");
				if ("expectedRevision" in v) isStr(v.expectedRevision);
				if ("create" in v) isBool(v.create);
				return v;
			},
		};

		// ── autodream 的 codec ──
		// 刻意写得宽：这几个方法返回的是配置 / 状态对象，字段会随版本增删。
		// 用 parseSchema 逐字段硬写一遍的代价是 —— host 那边加一个字段，client 的旧
		// schema 就把整条调用当「缺字段」拒掉（parseSchema 会 throw missing field），
		// 于是插件一升级、界面就整体报错。所以顶层类型严格、内部宽松。
		const objCodec = {
			parse(v) {
				if (v === null || typeof v !== "object" || Array.isArray(v)) throw new Error("sage-mem: expected object");
				return v;
			},
		};
		const arrCodec = {
			parse(v) {
				if (!Array.isArray(v)) throw new Error("sage-mem: expected array");
				return v;
			},
		};

		// ── 冲突队列（2.0.0 矛盾检测）──
		// 与宿主 manifest 逐字段对齐的 strict 形状。记录字段「只增不改」，但客户端这一份
		// 必须写全 —— strict 校验缺字段会把整条调用当坏结果拒掉（additive 字段要从这里放行）。
		//
		// `invalidatedFile` 不是装饰：invalidate 允许标 `file` 或 `otherFile` 任一方失效，
		// undo 要知道当时标的是哪一方，只能从记录里读（设计稿 §7.3 只写了「撤销失效」，
		// 没写落点；D29 补这个字段）。空串 = 还没裁过。
		const conflictFields = {
			"id": isStr, "at": isStr, "kind": isStr, "status": isStr,
			"file": isStr, "otherFile": isStr, "note": isStr, "decision": isStr,
			"decidedAt": isStr, "appliedVersion": isStr, "invalidatedFile": isStr,
			"truncated": isBool,
		};
		const conflictItemSchema = parseSchema(conflictFields);
		// read 的 record = item 再带两份正文。正文可能为空串、可能被截断（truncated 为 true
		// 时 UI 要显示「已截断」）—— 所以正文只校类型，不校长度。
		const conflictRecordSchema = parseSchema(Object.assign({}, conflictFields, {
			"incoming": isStr, "onDisk": isStr,
		}));
		/**
		 * 冲突方法的失败分支：`{ok:false, code, error?}`。
		 * 契约里失败**不抛**、也不走 ok:true —— 所以每个结果 codec 都要先认这一支，
		 * 否则「stale_version 要给出路」这件事在界面层会被 strict 校验拦成一句泛化错误。
		 */
		function conflictFailure(v) {
			if (v.ok !== false) return false;
			isStr(v.code);
			if ("error" in v) isStr(v.error);
			return true;
		}
		const conflictListSchema = {
			parse(v) {
				if (v === null || typeof v !== "object" || Array.isArray(v)) throw new Error("sage-mem: invalid conflict list");
				if (conflictFailure(v)) return v;
				isBool(v.ok);
				// items 是列表的主体，成功时必须有；broken / ignored 允许宿主省略（空数组）。
				if (!Array.isArray(v.items)) throw new Error("sage-mem: invalid conflict list");
				v.items.forEach(function (x) { conflictItemSchema.parse(x); });
				if ("broken" in v && !Array.isArray(v.broken)) throw new Error("sage-mem: invalid broken list");
				if ("ignored" in v && !Array.isArray(v.ignored)) throw new Error("sage-mem: invalid ignored list");
				if (v.counts === null || typeof v.counts !== "object") throw new Error("sage-mem: missing counts");
				isNum(v.counts.open);
				isNum(v.counts.total);
				return v;
			},
		};
		const conflictReadSchema = {
			parse(v) {
				if (v === null || typeof v !== "object" || Array.isArray(v)) throw new Error("sage-mem: invalid conflict record");
				if (conflictFailure(v)) return v;
				isBool(v.ok);
				conflictRecordSchema.parse(v.record);
				// warnings 的元素形状没冻结（宿主 schema 也允许省略空数组），只校「是数组」。
				if ("warnings" in v && !Array.isArray(v.warnings)) throw new Error("sage-mem: invalid warnings");
				return v;
			},
		};
		const conflictInvalidateSchema = {
			parse(v) {
				if (v === null || typeof v !== "object" || Array.isArray(v)) throw new Error("sage-mem: invalid conflict result");
				if (conflictFailure(v)) return v;
				isBool(v.ok);
				conflictRecordSchema.parse(v.record);
				const w = v.wrote;
				if (w === null || typeof w !== "object") throw new Error("sage-mem: missing wrote");
				isStr(w.file);
				isStr(w.invalidAt);
				// 宿主 manifest 里 version 是 string（写入门返回的版本令牌）。
				isStr(w.version);
				return v;
			},
		};
		const conflictDismissSchema = {
			parse(v) {
				if (v === null || typeof v !== "object" || Array.isArray(v)) throw new Error("sage-mem: invalid conflict result");
				if (conflictFailure(v)) return v;
				isBool(v.ok);
				conflictRecordSchema.parse(v.record);
				return v;
			},
		};
		const conflictUndoSchema = {
			parse(v) {
				if (v === null || typeof v !== "object" || Array.isArray(v)) throw new Error("sage-mem: invalid conflict result");
				if (conflictFailure(v)) return v;
				isBool(v.ok);
				conflictRecordSchema.parse(v.record);
				const c = v.cleared;
				if (c === null || typeof c !== "object") throw new Error("sage-mem: missing cleared");
				isStr(c.file);
				return v;
			},
		};
		const conflictRemoveSchema = {
			parse(v) {
				if (v === null || typeof v !== "object" || Array.isArray(v)) throw new Error("sage-mem: invalid conflict result");
				if (conflictFailure(v)) return v;
				isBool(v.ok);
				return v;
			},
		};
		// ── 3.0.0：跨设备裁决（applyResolution）──
		// 入参 `{id, choice}`：**正好两键**。多传的键宿主 strict 会剥掉，但界面那一层
		// 「以为它生效了」最难查 —— 所以在这里就拒。`choice` 只校字符串、**不校枚举**：
		// 客户端只负责传，合法取值是宿主 schema（z.enum(RESOLVE_CHOICES)）的事，
		// 客户端再抄一份枚举，多出来的那一种裁法就会在面板上永远点不动。
		const conflictApplyOptsSchema = {
			parse(v) {
				if (v === null || typeof v !== "object" || Array.isArray(v)) throw new Error("sage-mem: expected object");
				const keys = Object.keys(v);
				if (keys.length !== 2 || !("id" in v) || !("choice" in v)) {
					throw new Error("sage-mem: expected exactly {id, choice}");
				}
				isStr(v.id);
				isStr(v.choice);
				return v;
			},
		};
		// 结果：六个「回声」字段（choice / wrote / baseUpdated / status / recordId + ok 本身）
		// 成功失败都在 —— 界面要靠 `wrote` 分辨「写了远端」与「一个字节都没动」。
		// 失败分支仍先认 `{ok:false, code, error?}` 这一支（与上面六条同一条纪律：
		// 混合版本环境里，旧宿主 / 半态收据不能被 strict 判成坏结果）。
		const conflictApplySchema = {
			parse(v) {
				if (v === null || typeof v !== "object" || Array.isArray(v)) throw new Error("sage-mem: invalid conflict result");
				if (conflictFailure(v)) return v;
				isBool(v.ok);
				isStr(v.choice);
				isBool(v.baseUpdated);
				isStr(v.status);
				isStr(v.recordId);
				if (v.wrote !== "remote" && v.wrote !== "local" && v.wrote !== "none") {
					throw new Error("sage-mem: invalid wrote");
				}
				if ("baseError" in v) isStr(v.baseError);
				return v;
			},
		};
		// 5 个方法都是「一个对象参数」：{id} / {id,file?,note?}。可选字段传了就必须是字符串，
		// 没传就交给宿主按空串处理 —— 不在这里编默认值。
		const conflictOptsSchema = {
			parse(v) {
				if (v === null || typeof v !== "object" || Array.isArray(v)) throw new Error("sage-mem: expected object");
				isStr(v.id);
				if ("file" in v) isStr(v.file);
				if ("note" in v) isStr(v.note);
				return v;
			},
		};

		// ── 3.1.0：跨设备同步（sync/devices · sync/run）──
		// devices 的两种「不行」必须分开：`ok:false` = 这次调用没走通（该看日志），
		// `available:false` = 设备发现用不了（没装 tailscale / 没登录，该提示手打别名）。
		// 所以 ok / available 都必填，devices 永远是数组（失败时是空数组，不是缺键）。
		const syncDeviceSchema = parseSchema({ "host": isStr, "dnsName": isStr, "ips": isStrArr, "os": isStr, "online": isBool });
		const syncDevicesBase = optionalFields(parseSchema({ "ok": isBool, "available": isBool }), { "reason": isStr, "code": isStr, "error": isStr });
		const syncDevicesSchema = {
			// `fields` / `elementFields` 不是装饰：`client-exec-test` 第 3.1 组拿它们与宿主
			// zod 的 shape 逐条对表 —— 少了就等于这一条 strict codec 不参与漂移检测。
			fields: syncDevicesBase.fields.concat(["devices"]),
			elementFields: syncDeviceSchema.fields,
			parse(v) {
				if (v === null || typeof v !== "object" || Array.isArray(v)) throw new Error("sage-mem: invalid sync devices");
				syncDevicesBase.parse(v);
				if (!Array.isArray(v.devices)) throw new Error("sage-mem: invalid devices list");
				v.devices.forEach((d) => syncDeviceSchema.parse(d));
				return v;
			},
		};
		// 入参：`{action, host?, remotePath?, apply?, confirm?}`。
		// **只产出声明过的键** —— 多传的键在这里就拒（宿主 strict 会剥掉它，但「界面以为
		// 自己传了」最难查）。`action` 只校字符串、**不校枚举**：合法取值是宿主 schema
		// （z.enum(PANEL_ACTIONS)）与 `runSyncAction` 的事，客户端再抄一份枚举，
		// 多出来的那一种动作就会在面板上永远点不动（与 conflictApplyOptsSchema 同一条理由）。
		const SYNC_RUN_KEYS = ["action", "host", "remotePath", "apply", "confirm"];
		const syncRunArgsSchema = {
			parse(v) {
				if (v === null || typeof v !== "object" || Array.isArray(v)) throw new Error("sage-mem: expected object");
				const unknown = Object.keys(v).filter((k) => SYNC_RUN_KEYS.indexOf(k) < 0);
				if (unknown.length > 0) throw new Error("sage-mem: unexpected sync arg " + unknown.join(","));
				if (!("action" in v)) throw new Error("sage-mem: missing action");
				isStr(v.action);
				const out = { action: v.action };
				if ("host" in v) { isStr(v.host); out.host = v.host; }
				if ("remotePath" in v) { isStr(v.remotePath); out.remotePath = v.remotePath; }
				if ("apply" in v) { isBool(v.apply); out.apply = v.apply; }
				if ("confirm" in v) { isBool(v.confirm); out.confirm = v.confirm; }
				return out;
			},
		};
		// 结果：只有三种动作**都成立**的那几个字段（action / applied / report）。
		// 刻意不声明 summary / plan / results —— 三个动作的 summary 形状各不相同
		// （pull 是 import/overwrite/…，push 是 upload/overwrite/…，check 连 summary 都没有），
		// 声明一份合并形状只会被迫放宽校验或逼下游造假字段。面板渲染 report（markdown）就够。
		const syncGateSchema = parseSchema({ "allow": isBool, "reason": isStr, "needConfirm": isBool, "deviceId": isStr, "deviceLabel": isStr });
		const syncRunSchema = {
			fields: ["ok", "action", "applied", "report", "gate", "code", "error"],
			parse(v) {
				if (v === null || typeof v !== "object" || Array.isArray(v)) throw new Error("sage-mem: invalid sync result");
				isBool(v.ok);
				isStr(v.action);
				isBool(v.applied);
				isStr(v.report);
				// gate 只有 push 会给（写入门）；其余动作没有这个键。
				if ("gate" in v) syncGateSchema.parse(v.gate);
				if ("code" in v) isStr(v.code);
				if ("error" in v) isStr(v.error);
				return v;
			},
		};

		const TYPERT_REMOTE = {
			package: "sage-mem",
			descriptors: [
				{
					id: "sage-mem#memory/listFiles",
					service: "memory",
					namespace: "memory",
					method: "listFiles",
					invocation: { kind: "direct" },
					parameters: [],
					result: { mode: "strict", typeSymbol: "sage-mem/types#FileList", schema: listSchema, create: () => listSchema },
					sourceLocation: { "file": "lib/gateways/memory.js", "line": 1, "column": 1 },
				},
				{
					id: "sage-mem#memory/readFile",
					service: "memory",
					namespace: "memory",
					method: "readFile",
					invocation: { kind: "direct" },
					parameters: [
						{ name: "name", wire: "name", source: "json", codec: { mode: "strict", typeSymbol: "sage-mem/types#FileName", schema: strSchema, create: () => strSchema } },
					],
					result: { mode: "strict", typeSymbol: "sage-mem/types#FileContent", schema: readSchema, create: () => readSchema },
					sourceLocation: { "file": "lib/gateways/memory.js", "line": 1, "column": 1 },
				},
				{
					id: "sage-mem#memory/writeFile",
					service: "memory",
					namespace: "memory",
					method: "writeFile",
					invocation: { kind: "direct" },
					parameters: [
						{ name: "name", wire: "name", source: "json", codec: { mode: "strict", typeSymbol: "sage-mem/types#FileName", schema: strSchema, create: () => strSchema } },
						{ name: "content", wire: "content", source: "json", codec: { mode: "strict", typeSymbol: "sage-mem/types#FileContent", schema: strSchema, create: () => strSchema } },
						// 2.1.2（Q02）：写协议第三参（expectedRevision / create），可选 —— 与宿主 manifest 同一条。
						{ name: "opts", wire: "opts", source: "json", acceptsUndefined: true, codec: { mode: "strict", typeSymbol: "sage-mem/types#WriteOpts", schema: writeOptsSchema, create: () => writeOptsSchema } },
					],
					result: { mode: "strict", typeSymbol: "sage-mem/types#WriteResult", schema: writeSchema, create: () => writeSchema },
					sourceLocation: { "file": "lib/gateways/memory.js", "line": 1, "column": 1 },
				},
				{
					id: "sage-mem#memory/deleteFile",
					service: "memory",
					namespace: "memory",
					method: "deleteFile",
					invocation: { kind: "direct" },
					parameters: [
						{ name: "name", wire: "name", source: "json", codec: { mode: "strict", typeSymbol: "sage-mem/types#FileName", schema: strSchema, create: () => strSchema } },
						{ name: "opts", wire: "opts", source: "json", acceptsUndefined: true, codec: { mode: "strict", typeSymbol: "sage-mem/types#DeleteOpts", schema: deleteOptsSchema, create: () => deleteOptsSchema } },
					],
					result: { mode: "strict", typeSymbol: "sage-mem/types#DeleteResult", schema: deleteSchema, create: () => deleteSchema },
					sourceLocation: { "file": "lib/gateways/memory.js", "line": 1, "column": 1 },
				},
				{
					id: "sage-mem#memory/archive",
					service: "memory",
					namespace: "memory",
					method: "archive",
					invocation: { kind: "direct" },
					parameters: [
						{ name: "name", wire: "name", source: "json", codec: { mode: "strict", typeSymbol: "sage-mem/types#FileName", schema: strSchema, create: () => strSchema } },
						{ name: "reason", wire: "reason", source: "json", codec: { mode: "strict", typeSymbol: "sage-mem/types#ArchiveReason", schema: strSchema, create: () => strSchema } },
					],
					result: { mode: "strict", typeSymbol: "sage-mem/types#ArchiveResult", schema: archiveSchema, create: () => archiveSchema },
					sourceLocation: { "file": "lib/gateways/memory.js", "line": 1, "column": 1 },
				},
				{
					id: "sage-mem#memory/restore",
					service: "memory",
					namespace: "memory",
					method: "restore",
					invocation: { kind: "direct" },
					parameters: [
						{ name: "name", wire: "name", source: "json", codec: { mode: "strict", typeSymbol: "sage-mem/types#FileName", schema: strSchema, create: () => strSchema } },
					],
					result: { mode: "strict", typeSymbol: "sage-mem/types#ArchiveResult", schema: archiveSchema, create: () => archiveSchema },
					sourceLocation: { "file": "lib/gateways/memory.js", "line": 1, "column": 1 },
				},
				{
					id: "sage-mem#memory/listArchived",
					service: "memory",
					namespace: "memory",
					method: "listArchived",
					invocation: { kind: "direct" },
					parameters: [],
					result: { mode: "strict", typeSymbol: "sage-mem/types#ArchivedList", schema: archivedListSchema, create: () => archivedListSchema },
					sourceLocation: { "file": "lib/gateways/memory.js", "line": 1, "column": 1 },
				},
				{
					id: "sage-mem#memory/readArchived",
					service: "memory",
					namespace: "memory",
					method: "readArchived",
					invocation: { kind: "direct" },
					parameters: [
						{ name: "name", wire: "name", source: "json", codec: { mode: "strict", typeSymbol: "sage-mem/types#ArchivedFileName", schema: strSchema, create: () => strSchema } },
					],
					result: { mode: "strict", typeSymbol: "sage-mem/types#ArchivedFileContent", schema: archivedReadSchema, create: () => archivedReadSchema },
					sourceLocation: { "file": "lib/gateways/memory.js", "line": 1, "column": 1 },
				},
				{
					id: "sage-mem#memory/writeArchived",
					service: "memory",
					namespace: "memory",
					method: "writeArchived",
					invocation: { kind: "direct" },
					parameters: [
						{ name: "name", wire: "name", source: "json", codec: { mode: "strict", typeSymbol: "sage-mem/types#ArchivedFileName", schema: strSchema, create: () => strSchema } },
						{ name: "content", wire: "content", source: "json", codec: { mode: "strict", typeSymbol: "sage-mem/types#ArchivedFileContent", schema: strSchema, create: () => strSchema } },
						{ name: "opts", wire: "opts", source: "json", acceptsUndefined: true, codec: { mode: "strict", typeSymbol: "sage-mem/types#WriteOpts", schema: writeOptsSchema, create: () => writeOptsSchema } },
					],
					result: { mode: "strict", typeSymbol: "sage-mem/types#ArchivedWriteResult", schema: archivedWriteSchema, create: () => archivedWriteSchema },
					sourceLocation: { "file": "lib/gateways/memory.js", "line": 1, "column": 1 },
				},
				{
					// 彻底删除一条归档件（不可恢复）。第二、第三个参数是身份判据：宿主拿它们核对
					// 「要删的是不是用户确认过的那一版」，传错（比如列表过期）会被拒绝。
					// `archivedAt` 只是展示时间；`revision` 才是内容身份（2.1.6 起，外部审查 Q07）。
					id: "sage-mem#memory/deleteArchived",
					service: "memory",
					namespace: "memory",
					method: "deleteArchived",
					invocation: { kind: "direct" },
					parameters: [
						{ name: "name", wire: "name", source: "json", codec: { mode: "strict", typeSymbol: "sage-mem/types#ArchivedFileName", schema: strSchema, create: () => strSchema } },
						{ name: "archivedAt", wire: "archivedAt", source: "json", codec: { mode: "strict", typeSymbol: "sage-mem/types#ArchiveStamp", schema: archiveStampSchema, create: () => archiveStampSchema } },
						{ name: "revision", wire: "revision", source: "json", codec: { mode: "strict", typeSymbol: "sage-mem/types#ArchiveRevision", schema: archiveRevisionSchema, create: () => archiveRevisionSchema } },
					],
					result: { mode: "strict", typeSymbol: "sage-mem/types#ArchiveResult", schema: archiveSchema, create: () => archiveSchema },
					sourceLocation: { "file": "lib/gateways/memory.js", "line": 1, "column": 1 },
				},
				// ── 面板 API（D1）：体检 / 归档候选 / 设置 / 保留名原样读写 ──
				// 结果形状都在演进（审计清单、候选表、设置项），顶层用 objCodec 接住、
				// 内部宽松 —— 与 autodream 那几个 codec 同一套理由：host 加字段不该让旧界面整体报错。
				{
					id: "sage-mem#memory/audit",
					service: "memory",
					namespace: "memory",
					method: "audit",
					invocation: { kind: "direct" },
					parameters: [],
					result: { mode: "strict", typeSymbol: "sage-mem/types#AuditReport", schema: objCodec, create: () => objCodec },
					sourceLocation: { "file": "lib/gateways/memory.js", "line": 1, "column": 1 },
				},
				{
					id: "sage-mem#memory/checkpoints",
					service: "memory",
					namespace: "memory",
					method: "checkpoints",
					invocation: { kind: "direct" },
					parameters: [],
					result: { mode: "strict", typeSymbol: "sage-mem/types#Checkpoints", schema: objCodec, create: () => objCodec },
					sourceLocation: { "file": "lib/gateways/memory.js", "line": 1, "column": 1 },
				},
				{
					id: "sage-mem#memory/openMemoryDir",
					service: "memory",
					namespace: "memory",
					method: "openMemoryDir",
					invocation: { kind: "direct" },
					parameters: [],
					result: { mode: "strict", typeSymbol: "sage-mem/types#OpenFolderResult", schema: objCodec, create: () => objCodec },
					sourceLocation: { "file": "lib/gateways/memory.js", "line": 1, "column": 1 },
				},
				{
					id: "sage-mem#memory/checkUpdate",
					service: "memory",
					namespace: "memory",
					method: "checkUpdate",
					invocation: { kind: "direct" },
					parameters: [],
					result: { mode: "strict", typeSymbol: "sage-mem/types#UpdateCheck", schema: objCodec, create: () => objCodec },
					sourceLocation: { "file": "lib/gateways/memory.js", "line": 1, "column": 1 },
				},
				{
					// 上锁 / 解锁一条记忆：锁上的记忆拒绝归档（自动与手动都不行）。
					id: "sage-mem#memory/setLocked",
					service: "memory",
					namespace: "memory",
					method: "setLocked",
					invocation: { kind: "direct" },
					parameters: [
						{ name: "name", wire: "name", source: "json", codec: { mode: "strict", typeSymbol: "sage-mem/types#FileName", schema: strSchema, create: () => strSchema } },
						{ name: "locked", wire: "locked", source: "json", codec: { mode: "strict", typeSymbol: "sage-mem/types#LockFlag", schema: boolSchema, create: () => boolSchema } },
					],
					result: { mode: "strict", typeSymbol: "sage-mem/types#LockResult", schema: objCodec, create: () => objCodec },
					sourceLocation: { "file": "lib/gateways/memory.js", "line": 1, "column": 1 },
				},
				{
					id: "sage-mem#memory/archiveCandidates",
					service: "memory",
					namespace: "memory",
					method: "archiveCandidates",
					invocation: { kind: "direct" },
					parameters: [],
					result: { mode: "strict", typeSymbol: "sage-mem/types#ArchiveCandidates", schema: objCodec, create: () => objCodec },
					sourceLocation: { "file": "lib/gateways/memory.js", "line": 1, "column": 1 },
				},
				{
					// 1.8.0：结果里多了 `ui.sidebarEntry`（侧栏入口开关）。客户端这份 codec 是
					// **顶层严格、内部宽松**的 objCodec —— host 加字段不需要改这里（与 audit /
					// autodream 那批同一套理由）；host 侧真正的形状约束在 typert.host.js 的 zod schema。
					id: "sage-mem#memory/getSettings",
					service: "memory",
					namespace: "memory",
					method: "getSettings",
					invocation: { kind: "direct" },
					parameters: [],
					result: { mode: "strict", typeSymbol: "sage-mem/types#MemorySettings", schema: objCodec, create: () => objCodec },
					sourceLocation: { "file": "lib/gateways/memory.js", "line": 1, "column": 1 },
				},
				{
					// 1.8.0：patch 可带 `{ ui: { sidebarEntry: boolean } }`。objCodec 只保证顶层是对象，
					// 字段级严格校验在 host 的 setSettings（非布尔 / 未知键都回 {ok:false}）。
					id: "sage-mem#memory/setSettings",
					service: "memory",
					namespace: "memory",
					method: "setSettings",
					invocation: { kind: "direct" },
					parameters: [
						{ name: "patch", wire: "patch", source: "json", codec: { mode: "strict", typeSymbol: "sage-mem/types#MemorySettingsPatch", schema: objCodec, create: () => objCodec } },
					],
					result: { mode: "strict", typeSymbol: "sage-mem/types#MemorySettingsResult", schema: objCodec, create: () => objCodec },
					sourceLocation: { "file": "lib/gateways/memory.js", "line": 1, "column": 1 },
				},
				{
					// 2.25.0：外部访问读侧的**运行状态**（只读、无入参）。设置走 setSettings({ external })，
					// 这里回答「现在跑成什么样」—— 暴露条目数 / 最近一轮的时间与错误 / 端点是否在听。
					// 与 getSettings 同一个理由用 objCodec：顶层严格、内部宽松，host 加字段不用改这里。
					id: "sage-mem#memory/externalStatus",
					service: "memory",
					namespace: "memory",
					method: "externalStatus",
					invocation: { kind: "direct" },
					parameters: [],
					result: { mode: "strict", typeSymbol: "sage-mem/types#ExternalStatus", schema: objCodec, create: () => objCodec },
					sourceLocation: { "file": "lib/gateways/memory.js", "line": 1, "column": 1 },
				},
				{
					// 2.26.0：外部来件（写侧）—— 待处理提交 + 每条现算的提案。只读。
					id: "sage-mem#memory/externalSubmissions",
					service: "memory",
					namespace: "memory",
					method: "externalSubmissions",
					invocation: { kind: "direct" },
					parameters: [],
					result: { mode: "strict", typeSymbol: "sage-mem/types#IntakeOverview", schema: objCodec, create: () => objCodec },
					sourceLocation: { "file": "lib/gateways/memory.js", "line": 1, "column": 1 },
				},
				{
					// 2.26.0：批准一条 new 提交（只有 create 会被接受；patch 永远不自动写）。
					id: "sage-mem#memory/intakeApprove",
					service: "memory",
					namespace: "memory",
					method: "intakeApprove",
					invocation: { kind: "direct" },
					parameters: [
						{ name: "id", wire: "id", source: "json", codec: { mode: "strict", typeSymbol: "sage-mem/types#SubId", schema: strSchema, create: () => strSchema } },
					],
					result: { mode: "strict", typeSymbol: "sage-mem/types#IntakeApproveResult", schema: objCodec, create: () => objCodec },
					sourceLocation: { "file": "lib/gateways/memory.js", "line": 1, "column": 1 },
				},
				{
					// 2.26.0：拒绝一条（原件留档在 intake/…/rejected/，不删）。
					id: "sage-mem#memory/intakeReject",
					service: "memory",
					namespace: "memory",
					method: "intakeReject",
					invocation: { kind: "direct" },
					parameters: [
						{ name: "id", wire: "id", source: "json", codec: { mode: "strict", typeSymbol: "sage-mem/types#SubId", schema: strSchema, create: () => strSchema } },
						{ name: "reason", wire: "reason", source: "json", acceptsUndefined: true, codec: { mode: "strict", typeSymbol: "sage-mem/types#SubReason", schema: strSchema, create: () => strSchema } },
					],
					result: { mode: "strict", typeSymbol: "sage-mem/types#IntakeRejectResult", schema: objCodec, create: () => objCodec },
					sourceLocation: { "file": "lib/gateways/memory.js", "line": 1, "column": 1 },
				},
				{
					id: "sage-mem#memory/readRaw",
					service: "memory",
					namespace: "memory",
					method: "readRaw",
					invocation: { kind: "direct" },
					parameters: [
						{ name: "name", wire: "name", source: "json", codec: { mode: "strict", typeSymbol: "sage-mem/types#ReservedFileName", schema: strSchema, create: () => strSchema } },
					],
					result: { mode: "strict", typeSymbol: "sage-mem/types#RawFileContent", schema: objCodec, create: () => objCodec },
					sourceLocation: { "file": "lib/gateways/memory.js", "line": 1, "column": 1 },
				},
				{
					id: "sage-mem#memory/writeRaw",
					service: "memory",
					namespace: "memory",
					method: "writeRaw",
					invocation: { kind: "direct" },
					parameters: [
						{ name: "name", wire: "name", source: "json", codec: { mode: "strict", typeSymbol: "sage-mem/types#ReservedFileName", schema: strSchema, create: () => strSchema } },
						{ name: "content", wire: "content", source: "json", codec: { mode: "strict", typeSymbol: "sage-mem/types#RawFileContent", schema: strSchema, create: () => strSchema } },
						{ name: "opts", wire: "opts", source: "json", acceptsUndefined: true, codec: { mode: "strict", typeSymbol: "sage-mem/types#WriteOpts", schema: writeOptsSchema, create: () => writeOptsSchema } },
					],
					result: { mode: "strict", typeSymbol: "sage-mem/types#RawWriteResult", schema: objCodec, create: () => objCodec },
					sourceLocation: { "file": "lib/gateways/memory.js", "line": 1, "column": 1 },
				},
				{
					// 1.7.0：最近几次注入的账。**宽松 codec**（与 audit / 设置那批同一套理由）：
					// 面板只按字段取值、缺失就降级显示，host 将来加字段不该让整条调用报错。
					// 每一条记录的字段口径见 lib/recall/debug.js 的 makeDebug 注释。
					id: "sage-mem#memory/recallDebug",
					service: "memory",
					namespace: "memory",
					method: "recallDebug",
					invocation: { kind: "direct" },
					parameters: [],
					result: { mode: "strict", typeSymbol: "sage-mem/types#RecallDebug", schema: objCodec, create: () => objCodec },
					sourceLocation: { "file": "lib/gateways/memory.js", "line": 1, "column": 1 },
				},
				{
					id: "sage-mem#starmap/listStars",
					service: "starmap",
					namespace: "starmap",
					method: "listStars",
					invocation: { kind: "direct" },
					parameters: [
						{ name: "includeArchived", wire: "includeArchived", source: "json", codec: { mode: "strict", typeSymbol: "sage-mem/types#StarmapIncludeArchived", schema: boolSchema, create: () => boolSchema } },
					],
					result: { mode: "strict", typeSymbol: "sage-mem/types#StarmapList", schema: starmapListSchema, create: () => starmapListSchema },
					sourceLocation: { "file": "lib/gateways/starmap.js", "line": 1, "column": 1 },
				},
				{
					id: "sage-mem#starmap/readFile",
					service: "starmap",
					namespace: "starmap",
					method: "readFile",
					invocation: { kind: "direct" },
					parameters: [
						{ name: "name", wire: "name", source: "json", codec: { mode: "strict", typeSymbol: "sage-mem/types#FileName", schema: strSchema, create: () => strSchema } },
					],
					result: { mode: "strict", typeSymbol: "sage-mem/types#StarmapRead", schema: starmapReadSchema, create: () => starmapReadSchema },
					sourceLocation: { "file": "lib/gateways/starmap.js", "line": 1, "column": 1 },
				},
				// ── autodream（自动做梦）──
				// 踩到的坑：namespace 不会自动出现。宿主那份 remote 清单是**构建期生成的
				// 产物**，只有 memory / starmap 在里面；
				// 后加的 autodream 不在，于是 `ctx.get("remote.autodream")` 永远 undefined ——
				// 界面上表现为「remote.autodream 不可用」，而 宿主侧日志明确写着
				// 「autodream gateway mounted ok」（服务是真的挂上了，只是 client 不知道）。
				// 修法就是自己声明 + $mount，和 memory / starmap 一样（现在共十一条：
				// 七个原有方法 + listRuns / readDeclaration / rollback / listModels）。
				{
					id: "sage-mem#autodream/getConfig",
					service: "autodream",
					namespace: "autodream",
					method: "getConfig",
					invocation: { kind: "direct" },
					parameters: [],
					result: { mode: "strict", typeSymbol: "sage-mem/types#AutodreamConfigResult", schema: objCodec, create: () => objCodec },
					sourceLocation: { "file": "lib/gateways/autodream.js", "line": 1, "column": 1 },
				},
				{
					id: "sage-mem#autodream/setConfig",
					service: "autodream",
					namespace: "autodream",
					method: "setConfig",
					invocation: { kind: "direct" },
					parameters: [
						{ name: "patch", wire: "patch", source: "json", codec: { mode: "strict", typeSymbol: "sage-mem/types#AutodreamPatch", schema: objCodec, create: () => objCodec } },
					],
					result: { mode: "strict", typeSymbol: "sage-mem/types#AutodreamConfigResult", schema: objCodec, create: () => objCodec },
					sourceLocation: { "file": "lib/gateways/autodream.js", "line": 1, "column": 1 },
				},
				{
					id: "sage-mem#autodream/status",
					service: "autodream",
					namespace: "autodream",
					method: "status",
					invocation: { kind: "direct" },
					parameters: [],
					result: { mode: "strict", typeSymbol: "sage-mem/types#AutodreamStatus", schema: objCodec, create: () => objCodec },
					sourceLocation: { "file": "lib/gateways/autodream.js", "line": 1, "column": 1 },
				},
				{
					id: "sage-mem#autodream/runNow",
					service: "autodream",
					namespace: "autodream",
					method: "runNow",
					invocation: { kind: "direct" },
					parameters: [
						// 契约：runNow({reason})。前端只负责给一个缘由字符串（落进
						// manifest.reason 给人看）；「手动触发跳过门控」由 宿主侧决定。
						{ name: "opts", wire: "opts", source: "json", codec: { mode: "strict", typeSymbol: "sage-mem/types#AutodreamOpts", schema: objCodec, create: () => objCodec } },
					],
					result: { mode: "strict", typeSymbol: "sage-mem/types#AutodreamRunResult", schema: objCodec, create: () => objCodec },
					sourceLocation: { "file": "lib/gateways/autodream.js", "line": 1, "column": 1 },
				},
				{
					id: "sage-mem#autodream/listReports",
					service: "autodream",
					namespace: "autodream",
					method: "listReports",
					invocation: { kind: "direct" },
					parameters: [],
					result: { mode: "strict", typeSymbol: "sage-mem/types#AutodreamReportList", schema: arrCodec, create: () => arrCodec },
					sourceLocation: { "file": "lib/gateways/autodream.js", "line": 1, "column": 1 },
				},
				{
					id: "sage-mem#autodream/readReport",
					service: "autodream",
					namespace: "autodream",
					method: "readReport",
					invocation: { kind: "direct" },
					parameters: [
						{ name: "name", wire: "name", source: "json", codec: { mode: "strict", typeSymbol: "sage-mem/types#AutodreamReportRef", schema: strSchema, create: () => strSchema } },
					],
					result: { mode: "strict", typeSymbol: "sage-mem/types#FileContent", schema: objCodec, create: () => objCodec },
					sourceLocation: { "file": "lib/gateways/autodream.js", "line": 1, "column": 1 },
				},
				{
					id: "sage-mem#autodream/listSnapshots",
					service: "autodream",
					namespace: "autodream",
					method: "listSnapshots",
					invocation: { kind: "direct" },
					parameters: [],
					result: { mode: "strict", typeSymbol: "sage-mem/types#AutodreamSnapshotList", schema: arrCodec, create: () => arrCodec },
					sourceLocation: { "file": "lib/gateways/autodream.js", "line": 1, "column": 1 },
				},
				// ── 运行记录 / 整理声明 / 回滚 / 模型目录 ──
				// 都是「单个对象参数」形态（与 setConfig(patch) 同形），契约第二节的
				// {limit} / {runId} / {snapshotId, scope} 逐字对应这个对象的字段。
				{
					id: "sage-mem#autodream/listRuns",
					service: "autodream",
					namespace: "autodream",
					method: "listRuns",
					invocation: { kind: "direct" },
					parameters: [
						{ name: "opts", wire: "opts", source: "json", codec: { mode: "strict", typeSymbol: "sage-mem/types#AutodreamOpts", schema: objCodec, create: () => objCodec } },
					],
					result: { mode: "strict", typeSymbol: "sage-mem/types#AutodreamRunList", schema: arrCodec, create: () => arrCodec },
					sourceLocation: { "file": "lib/gateways/autodream.js", "line": 1, "column": 1 },
				},
				{
					id: "sage-mem#autodream/readDeclaration",
					service: "autodream",
					namespace: "autodream",
					method: "readDeclaration",
					invocation: { kind: "direct" },
					parameters: [
						{ name: "opts", wire: "opts", source: "json", codec: { mode: "strict", typeSymbol: "sage-mem/types#AutodreamOpts", schema: objCodec, create: () => objCodec } },
					],
					result: { mode: "strict", typeSymbol: "sage-mem/types#AutodreamDeclaration", schema: objCodec, create: () => objCodec },
					sourceLocation: { "file": "lib/gateways/autodream.js", "line": 1, "column": 1 },
				},
				{
					id: "sage-mem#autodream/rollback",
					service: "autodream",
					namespace: "autodream",
					method: "rollback",
					invocation: { kind: "direct" },
					parameters: [
						{ name: "opts", wire: "opts", source: "json", codec: { mode: "strict", typeSymbol: "sage-mem/types#AutodreamOpts", schema: objCodec, create: () => objCodec } },
					],
					result: { mode: "strict", typeSymbol: "sage-mem/types#AutodreamRollbackResult", schema: objCodec, create: () => objCodec },
					sourceLocation: { "file": "lib/gateways/autodream.js", "line": 1, "column": 1 },
				},
				{
					id: "sage-mem#autodream/listModels",
					service: "autodream",
					namespace: "autodream",
					method: "listModels",
					invocation: { kind: "direct" },
					parameters: [],
					result: { mode: "strict", typeSymbol: "sage-mem/types#AutodreamModelList", schema: objCodec, create: () => objCodec },
					sourceLocation: { "file": "lib/gateways/autodream.js", "line": 1, "column": 1 },
				},
				// ── 冲突裁决（2.0.0 矛盾检测）──
				// 第四个 namespace。与 autodream 那批同一个坑：namespace **不会自动出现**
				// （宿主 remote 清单是构建期产物），不在这里声明 `ctx.get("remote.conflict")`
				// 就永远是 undefined —— 界面表现为「一整个页签消失」。
				// 6 条都在同一个 `conflict` 面上：列表 / 读正文 / 标失效 / 标记已裁决 / 撤销 / 删记录。
				// 3.0.0 再加第 7 条 `applyResolution`（跨设备冲突的三种裁决），见本段末尾。
				{
					id: "sage-mem#conflict/list",
					service: "conflict",
					namespace: "conflict",
					method: "list",
					invocation: { kind: "direct" },
					parameters: [],
					result: { mode: "strict", typeSymbol: "sage-mem/types#ConflictList", schema: conflictListSchema, create: () => conflictListSchema },
					sourceLocation: { "file": "lib/gateways/conflict.js", "line": 1, "column": 1 },
				},
				{
					// 只读：拿一条记录的两份正文（record = item + incoming/onDisk）。
					id: "sage-mem#conflict/read",
					service: "conflict",
					namespace: "conflict",
					method: "read",
					invocation: { kind: "direct" },
					parameters: [
						{ name: "opts", wire: "opts", source: "json", codec: { mode: "strict", typeSymbol: "sage-mem/types#ConflictOpts", schema: conflictOptsSchema, create: () => conflictOptsSchema } },
					],
					result: { mode: "strict", typeSymbol: "sage-mem/types#ConflictReadResult", schema: conflictReadSchema, create: () => conflictReadSchema },
					sourceLocation: { "file": "lib/gateways/conflict.js", "line": 1, "column": 1 },
				},
				{
					// 唯一会写记忆文件的动作（标 invalid_at）；file 允许是记录的 file 或 otherFile。
					id: "sage-mem#conflict/invalidate",
					service: "conflict",
					namespace: "conflict",
					method: "invalidate",
					invocation: { kind: "direct" },
					parameters: [
						{ name: "opts", wire: "opts", source: "json", codec: { mode: "strict", typeSymbol: "sage-mem/types#ConflictOpts", schema: conflictOptsSchema, create: () => conflictOptsSchema } },
					],
					result: { mode: "strict", typeSymbol: "sage-mem/types#ConflictInvalidateResult", schema: conflictInvalidateSchema, create: () => conflictInvalidateSchema },
					sourceLocation: { "file": "lib/gateways/conflict.js", "line": 1, "column": 1 },
				},
				{
					// 只改记录状态，不碰记忆文件。
					id: "sage-mem#conflict/dismiss",
					service: "conflict",
					namespace: "conflict",
					method: "dismiss",
					invocation: { kind: "direct" },
					parameters: [
						{ name: "opts", wire: "opts", source: "json", codec: { mode: "strict", typeSymbol: "sage-mem/types#ConflictOpts", schema: conflictOptsSchema, create: () => conflictOptsSchema } },
					],
					result: { mode: "strict", typeSymbol: "sage-mem/types#ConflictDismissResult", schema: conflictDismissSchema, create: () => conflictDismissSchema },
					sourceLocation: { "file": "lib/gateways/conflict.js", "line": 1, "column": 1 },
				},
				{
					// 撤销失效：删掉 invalidate 写进记忆 frontmatter 的那两行。
					id: "sage-mem#conflict/undo",
					service: "conflict",
					namespace: "conflict",
					method: "undo",
					invocation: { kind: "direct" },
					parameters: [
						{ name: "opts", wire: "opts", source: "json", codec: { mode: "strict", typeSymbol: "sage-mem/types#ConflictOpts", schema: conflictOptsSchema, create: () => conflictOptsSchema } },
					],
					result: { mode: "strict", typeSymbol: "sage-mem/types#ConflictUndoResult", schema: conflictUndoSchema, create: () => conflictUndoSchema },
					sourceLocation: { "file": "lib/gateways/conflict.js", "line": 1, "column": 1 },
				},
				{
					// 删除记录：不可恢复，但记忆文件一个字节都不动。
					// ⚠️ 方法名不能叫 `remove`：DSH 客户端 RemoteNamespaceService 的原型上有这个名字，
					// 客户端声明同名方法会在 $mount 的 assertMethodAvailable 抛错 —— **整个 client
					// 插件 activate 失败**（2026-10-27 真机复现）。两端统一用 `removeRecord`。
					id: "sage-mem#conflict/removeRecord",
					service: "conflict",
					namespace: "conflict",
					method: "removeRecord",
					invocation: { kind: "direct" },
					parameters: [
						{ name: "opts", wire: "opts", source: "json", codec: { mode: "strict", typeSymbol: "sage-mem/types#ConflictOpts", schema: conflictOptsSchema, create: () => conflictOptsSchema } },
					],
					result: { mode: "strict", typeSymbol: "sage-mem/types#ConflictRemoveResult", schema: conflictRemoveSchema, create: () => conflictRemoveSchema },
					sourceLocation: { "file": "lib/gateways/conflict.js", "line": 1, "column": 1 },
				},
				{
					// 3.0.0：跨设备冲突的裁决 —— 留本地（推上去）/ 留远端（写回本地）/ 手工合并（不写）。
					// 这是这一面唯一**会改记忆正文**的方法，也是唯一带 `choice` 入参的方法。
					id: "sage-mem#conflict/applyResolution",
					service: "conflict",
					namespace: "conflict",
					method: "applyResolution",
					invocation: { kind: "direct" },
					parameters: [
						{ name: "opts", wire: "opts", source: "json", codec: { mode: "strict", typeSymbol: "sage-mem/types#ConflictApplyArgs", schema: conflictApplyOptsSchema, create: () => conflictApplyOptsSchema } },
					],
					result: { mode: "strict", typeSymbol: "sage-mem/types#ConflictApplyResult", schema: conflictApplySchema, create: () => conflictApplySchema },
					sourceLocation: { "file": "lib/gateways/conflict.js", "line": 1, "column": 1 },
				},
				// ── 3.1.0：跨设备同步（`sync` 面）──
				// 第五个 namespace：与 conflict 同一个坑 —— 不在这里声明就没有 `ctx.get("remote.sync")`，
				// 面板的同步页签会整块消失（宿主 remote 清单是构建期产物）。
				// 两条：设备候选（无参）与一次动作（一个 opts）。
				{
					// 无入参：超时 / 测试注入点都不走 wire（它们是后端自己的事）。
					id: "sage-mem#sync/devices",
					service: "sync",
					namespace: "sync",
					method: "devices",
					invocation: { kind: "direct" },
					parameters: [],
					result: { mode: "strict", typeSymbol: "sage-mem/types#SyncDevicesResult", schema: syncDevicesSchema, create: () => syncDevicesSchema },
					sourceLocation: { "file": "lib/gateways/sync.js", "line": 1, "column": 1 },
				},
				{
					// check（看清楚）/ pull（搬回来）/ push（推上去）。
					// host / remotePath 平时不传 —— 宿主拿设置里的「跨设备」兜底；只有用户临时
					// 改了没保存时才传。所以客户端这里只做类型校验，**不填默认值**。
					id: "sage-mem#sync/run",
					service: "sync",
					namespace: "sync",
					method: "run",
					invocation: { kind: "direct" },
					parameters: [
						{ name: "opts", wire: "opts", source: "json", codec: { mode: "strict", typeSymbol: "sage-mem/types#SyncRunArgs", schema: syncRunArgsSchema, create: () => syncRunArgsSchema } },
					],
					result: { mode: "strict", typeSymbol: "sage-mem/types#SyncRunResult", schema: syncRunSchema, create: () => syncRunSchema },
					sourceLocation: { "file": "lib/gateways/sync.js", "line": 1, "column": 1 },
				},
			],
		};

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
		// ── DSH 原生主题 · 皮肤层（2026-12-18）────────────────────────
		// 只做「视觉」：不改任何状态、remote 调用、业务语义、控件文案。
		// 结构：① 自有 token（浅色档，body[data-ds-dark-theme] 覆盖为深色档）
		//      ② 把生产在用的宿主别名 --dsw-alias-* 在 .smem-root 内重新指向这套 token
		//         （生产 CSS 全部走这些别名 → 一次映射即整页换到主题色）
		//      ③ 逐组件的形状/密度/边界/动效（位置：.smem-root 之后、与 40-styles 同权但后加载）
		// 注入在 80-apply 里 settings.css 之后（injectNativeTheme），保证层叠顺序在本插件样式最后。
		const NATIVE_THEME_CSS = `
/* ============ ① 原生 token（浅色档为准；深色见下一个块） ============ */
.smem-root, .smem-page{
  --sm-bg:#ffffff; --sm-surface:#ffffff; --sm-surface-2:#f4f4f5; --sm-surface-hover:#f5f5f6; --sm-inset-bg:#f8f8f9;
  --sm-line:rgba(15,23,42,.07); --sm-line-2:rgba(15,23,42,.09); --sm-line-strong:rgba(15,23,42,.20);
  --sm-line-card:rgba(15,23,42,.09); --sm-line-card-hover:rgba(15,23,42,.17);
  --sm-text:#111114; --sm-text-body:#2b2b31; --sm-text-2:#55555f; --sm-text-3:#6b6b76;
  --sm-accent:#2563eb; --sm-accent-text:#1d4ed8; --sm-accent-soft:#eff4ff; --sm-accent-tint:#f5f8ff; --sm-accent-ring:rgba(37,99,235,.20);
  --sm-chip-bg:#ffffff; --sm-chip-line:rgba(15,23,42,.13); --sm-chip-hover-bg:#f5f5f6; --sm-chip-on-fg:#1d4ed8;
  --sm-pop-bg:#ffffff; --sm-pop-line:rgba(15,23,42,.10); --sm-input-bg:#ffffff; --sm-input-line:rgba(15,23,42,.15);
  --sm-primary-bg:#18181b; --sm-primary-fg:#ffffff; --sm-primary-hover:#2c2c32;
  --sm-secondary-bg:#ffffff; --sm-secondary-fg:#1c1c21; --sm-secondary-line:rgba(15,23,42,.13); --sm-secondary-hover:#f5f5f6;
  --sm-seg-on-bg:#18181b; --sm-seg-on-fg:#ffffff; --sm-segs-bg:#f4f4f5; --sm-segs-line:rgba(15,23,42,.08);
  --sm-green:#16a34a; --sm-green-soft:#f0fdf4; --sm-green-line:#bbf7d0;
  --sm-amber:#b45309; --sm-amber-text:#92400e; --sm-amber-soft:#fff7e6; --sm-amber-line:#f1d19b;
  --sm-red:#dc2626; --sm-red-bright:#b91c1c; --sm-red-soft:#fef2f2; --sm-red-line:#f3c2c2;
  --sm-danger-bg:#dc2626; --sm-danger-hover:#b91c1c;
  --sm-bevel:inset 0 1px 0 rgba(255,255,255,.7);
  --sm-bevel-btn:0 1px 1px rgba(15,23,42,.04), inset 0 1px 0 rgba(255,255,255,.8);
  --sm-shadow-card:0 1px 2px rgba(16,20,30,.04);
  --sm-shadow-pop:0 12px 32px rgba(15,18,28,.12), 0 1px 3px rgba(15,18,28,.08);
  --sm-shadow-modal:0 24px 64px rgba(15,18,28,.2);
  --sm-shadow-drawer:-18px 0 48px rgba(15,18,28,.12);
  --sm-scrim:rgba(15,17,24,.32);
  --sm-dock-bg:#f7f7f8; --sm-dock-on-bg:#e8e9ee; --sm-dock-hover-bg:#ededf0;
  --sm-c-user:#7c3aed; --sm-c-feedback:#d97706; --sm-c-project:#db2777; --sm-c-ref:#0d9488; --sm-c-special:#6b6b76;
  --sm-c-user-ink:#6d28d9; --sm-c-feedback-ink:#92400e; --sm-c-project-ink:#9d174d; --sm-c-ref-ink:#115e59;
  --sm-star-gold:#f59e0b; --sm-star-gold-hi:#d97706; --sm-star-bg:#fff7e6; --sm-star-bg-hover:#ffefcc;
  --sm-star-line:#f1d19b; --sm-star-line-hover:#e8b84b; --sm-star-fg:#92400e;
  --sm-dur-1:120ms; --sm-dur-2:200ms; --sm-dur-3:280ms;
  --sm-ease-out:cubic-bezier(.22,1,.36,1); --sm-ease-spring:cubic-bezier(.32,.72,0,1);

  /* ② 宿主别名 → 原生（只在本组件作用域内；不碰 :root / 其它插件） */
  --dsw-alias-bg-base:var(--sm-bg);
  --dsw-alias-bg-layer-1:var(--sm-surface);
  --dsw-alias-bg-layer-2:var(--sm-surface-2);
  --dsw-alias-bg-layer-3:var(--sm-surface-2);
  --dsw-alias-border-l1:var(--sm-line);
  --dsw-alias-border-l2:var(--sm-line-2);
  --dsw-alias-border-l3:var(--sm-line-strong);
  --dsw-alias-border-l4:var(--sm-line-strong);
  --dsw-alias-border-selected:var(--sm-accent);
  --dsw-alias-label-primary:var(--sm-text);
  --dsw-alias-label-secondary:var(--sm-text-2);
  --dsw-alias-label-tertiary:var(--sm-text-3);
  --dsw-alias-label-primary-foreground:var(--sm-primary-fg);
  --dsw-alias-brand-primary:var(--sm-primary-bg);
  --dsw-alias-button-primary-hover:var(--sm-primary-hover);
  --dsw-alias-interactive-bg-hover:var(--sm-surface-hover);
  --dsw-alias-state-success-primary:var(--sm-green);
  --dsw-alias-state-error-primary:var(--sm-red);
  --dsw-alias-state-warn-primary:var(--sm-amber);
  --dsw-static-blue-450:var(--sm-accent);
  --dsw-static-red-600:var(--sm-danger-bg);
  --dsw-static-neutral-bluish-00:#ffffff;
}
body[data-ds-dark-theme] .smem-root, body[data-ds-dark-theme] .smem-page{
  --sm-bg:#151517; --sm-surface:#232324; --sm-surface-2:#2c2c2e; --sm-surface-hover:#2a2a2c; --sm-inset-bg:#1b1b1d;
  --sm-line:rgba(255,255,255,.06); --sm-line-2:rgba(255,255,255,.085); --sm-line-strong:rgba(255,255,255,.17);
  --sm-line-card:rgba(255,255,255,.085); --sm-line-card-hover:rgba(255,255,255,.16);
  --sm-text:#f9fafb; --sm-text-body:#cfd3d6; --sm-text-2:#a9adb3; --sm-text-3:#8f939b;
  --sm-accent:#4d93f8; --sm-accent-text:#7aaaff; --sm-accent-soft:#2b374b; --sm-accent-tint:#1b2941; --sm-accent-ring:rgba(77,147,248,.28);
  --sm-chip-bg:#232324; --sm-chip-line:rgba(255,255,255,.085); --sm-chip-hover-bg:#2c2c2e; --sm-chip-on-fg:#f9fafb;
  --sm-pop-bg:#232324; --sm-pop-line:rgba(255,255,255,.10); --sm-input-bg:#262628; --sm-input-line:rgba(255,255,255,.11);
  --sm-primary-bg:#f9fafb; --sm-primary-fg:#0f1115; --sm-primary-hover:#ffffff;
  --sm-secondary-bg:#232324; --sm-secondary-fg:#f9fafb; --sm-secondary-line:rgba(255,255,255,.12); --sm-secondary-hover:#2c2c2e;
  --sm-seg-on-bg:#f9fafb; --sm-seg-on-fg:#0f1115; --sm-segs-bg:#1b1b1c; --sm-segs-line:rgba(255,255,255,.07);
  --sm-green:#22c55e; --sm-green-soft:rgba(34,197,94,.10); --sm-green-line:rgba(34,197,94,.35);
  --sm-amber:#f59e0b; --sm-amber-text:#fbbf24; --sm-amber-soft:rgba(245,158,11,.12); --sm-amber-line:rgba(245,158,11,.38);
  --sm-red:#f25a5a; --sm-red-bright:#ff8a8a; --sm-red-soft:rgba(242,90,90,.12); --sm-red-line:rgba(242,90,90,.42);
  --sm-danger-bg:#dc2626; --sm-danger-hover:#b91c1c;
  --sm-bevel:inset 0 1px 0 rgba(255,255,255,.045);
  --sm-bevel-btn:inset 0 1px 0 rgba(255,255,255,.05);
  --sm-shadow-card:inset 0 1px 0 rgba(255,255,255,.045);
  --sm-shadow-pop:0 12px 32px rgba(0,0,0,.5), 0 2px 6px rgba(0,0,0,.3), inset 0 1px 0 rgba(255,255,255,.05);
  --sm-shadow-modal:0 24px 64px rgba(0,0,0,.6);
  --sm-shadow-drawer:-18px 0 48px rgba(0,0,0,.45);
  --sm-scrim:rgba(4,5,8,.64);
  --sm-dock-bg:#1b1b1c; --sm-dock-on-bg:#2d2d2e; --sm-dock-hover-bg:#232324;
  --sm-c-user:#a78bfa; --sm-c-feedback:#f59e0b; --sm-c-project:#f472b6; --sm-c-ref:#2dd4bf; --sm-c-special:#8f939b;
  --sm-c-user-ink:#c4b5fd; --sm-c-feedback-ink:#fbbf24; --sm-c-project-ink:#f9a8d4; --sm-c-ref-ink:#5eead4;
  --sm-star-gold:#fbbf24; --sm-star-gold-hi:#fde68a; --sm-star-bg:rgba(245,158,11,.12); --sm-star-bg-hover:rgba(245,158,11,.20);
  --sm-star-line:rgba(245,158,11,.42); --sm-star-line-hover:rgba(251,191,36,.72); --sm-star-fg:#fde68a;
}

/* ============ ③ 基底 ============ */
.smem-root .smem-ico{ display:inline-block; flex:none; width:14px; height:14px; vertical-align:-0.14em; overflow:visible; }
.smem-root .smem-kb .smem-ico{ width:12px; height:12px; }
.smem-root .smem-btn .smem-ico{ width:13px; height:13px; }
.smem-root .smem-kpi-lbl .smem-ico{ width:13px; height:13px; }
.smem-root .smem-lab-head-title .smem-ico{ width:14px; height:14px; }
.smem-root{
  box-sizing:border-box; min-width:0;
  font-variant-numeric:tabular-nums;
  max-width:none; width:100%;
  gap:11px;
  color:var(--sm-text);
  --sm-ico:none;
}
.smem-page{ flex:1 1 auto; display:flex; flex-direction:column; min-height:0; padding:0; gap:0; overflow:hidden; }
.smem-page-top{ padding:0 20px 6px; }
/* 3.4.2：主区页的滚动区是 .smem-scroll —— Dock（.smem-page > .smem-tabs）在它外面、页面最底一条，
   不 sticky、不随内容滚；短内容 / 长列表都常驻视口底。 */
.smem-page > .smem-scroll{ flex:1 1 auto; min-height:0; overflow-y:auto; overflow-x:hidden; box-sizing:border-box; padding:0 20px 16px; }
.smem-page > .smem-scroll > .smem-root{ box-sizing:border-box; padding:0; width:100%; }
.smem-page-back{ font-size:12.5px; color:var(--sm-text-2); border-radius:6px; padding:3px 7px 3px 4px; gap:4px; }
.smem-page-back:hover{ color:var(--sm-text); background:var(--sm-surface-hover); }

/* ============ ④ 底部 Dock（由顶部 .smem-tabs 重排而来；类名不变，测试寻址不变） ============ */
.smem-tabs{
  order:90;                       /* 设置页那份 Section：排在 .smem-root 所有内容之后 */
  position:sticky; bottom:0; z-index:30;
  display:flex; align-items:stretch; gap:2px;
  margin:auto 0 0; padding:4px 6px calc(4px + env(safe-area-inset-bottom,0px));
  background:var(--sm-dock-bg);
  border-top:1px solid var(--sm-line); border-bottom:0; border-radius:0;
  box-shadow:0 -1px 0 var(--sm-line), 0 -8px 20px rgba(0,0,0,.06);
}
/* 主区页：Dock 是 .smem-page 的直属子项、在滚动区外 —— 正常文档流里固定占底一条。 */
.smem-page > .smem-tabs{ position:static; bottom:auto; flex:0 0 auto; margin:0; width:100%; box-sizing:border-box; padding-left:8px; padding-right:8px; }
.smem-tabs-sep{ display:none; }
.smem-tabs .smem-tab{
  order:0; flex:1 1 0; min-width:0;
  display:flex; flex-direction:column; align-items:center; justify-content:center; gap:3px;
  padding:7px 2px 6px; min-height:52px;
  border:0; border-radius:8px; background:transparent;
  color:var(--sm-text-2); font-family:inherit; font-size:12px; font-weight:500; line-height:1.3; white-space:nowrap;
  cursor:pointer; position:relative;
  transition:background-color var(--sm-dur-1) var(--sm-ease-out), color var(--sm-dur-1) var(--sm-ease-out);
}
.smem-tabs .smem-tab[data-tab="files"]{ order:1; --sm-ico:url("data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20viewBox%3D%220%200%2016%2016%22%20fill%3D%22none%22%20stroke%3D%22black%22%20stroke-width%3D%221.5%22%20stroke-linecap%3D%22round%22%20stroke-linejoin%3D%22round%22%3E%3Cpath%20d%3D%22M3%204.2h10M3%208h10M3%2011.8h6.5%22%2F%3E%3Ccircle%20cx%3D%2212.4%22%20cy%3D%2211.8%22%20r%3D%221.1%22%2F%3E%3C%2Fsvg%3E"); }
.smem-tabs .smem-tab[data-tab="star"]{ order:2; --sm-ico:url("data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20viewBox%3D%220%200%2016%2016%22%20fill%3D%22none%22%20stroke%3D%22black%22%20stroke-width%3D%221.5%22%20stroke-linecap%3D%22round%22%20stroke-linejoin%3D%22round%22%3E%3Ccircle%20cx%3D%223.6%22%20cy%3D%225%22%20r%3D%221.4%22%2F%3E%3Ccircle%20cx%3D%228.4%22%20cy%3D%2210.8%22%20r%3D%221.4%22%2F%3E%3Ccircle%20cx%3D%2212.6%22%20cy%3D%224.2%22%20r%3D%221%22%2F%3E%3Cpath%20d%3D%22M4.7%206.2l2.8%203.4M9.2%209.6l2.7-4.2%22%2F%3E%3C%2Fsvg%3E"); }
.smem-tabs .smem-tab[data-tab="auto"]{ order:3; --sm-ico:url("data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20viewBox%3D%220%200%2016%2016%22%20fill%3D%22none%22%20stroke%3D%22black%22%20stroke-width%3D%221.5%22%20stroke-linecap%3D%22round%22%20stroke-linejoin%3D%22round%22%3E%3Cpath%20d%3D%22M12.6%206.4A5%205%200%200%200%204%205.4M3.4%209.6A5%205%200%200%200%2012%2010.6%22%2F%3E%3Cpath%20d%3D%22M4%202.8v2.8h2.8M12%2013.2V10.4H9.2%22%2F%3E%3C%2Fsvg%3E"); }
.smem-tabs .smem-tab[data-tab="health"]{ order:4; --sm-ico:url("data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20viewBox%3D%220%200%2016%2016%22%20fill%3D%22none%22%20stroke%3D%22black%22%20stroke-width%3D%221.5%22%20stroke-linecap%3D%22round%22%20stroke-linejoin%3D%22round%22%3E%3Cpath%20d%3D%22M1.8%208.2h3l1.6-3.8%202.6%207%201.7-3.2h3.5%22%2F%3E%3C%2Fsvg%3E"); }
.smem-tabs .smem-tab[data-tab="ext"]{ order:5; --sm-ico:url("data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20viewBox%3D%220%200%2016%2016%22%20fill%3D%22none%22%20stroke%3D%22black%22%20stroke-width%3D%221.5%22%20stroke-linecap%3D%22round%22%20stroke-linejoin%3D%22round%22%3E%3Cpath%20d%3D%22M9.2%202.6h4.2v4.2M13.4%202.6L7.6%208.4%22%2F%3E%3Cpath%20d%3D%22M7%204H3.4v8.6H12V9%22%2F%3E%3C%2Fsvg%3E"); }
.smem-tabs .smem-tab[data-tab="lab"]{ order:6; --sm-ico:url("data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20viewBox%3D%220%200%2016%2016%22%20fill%3D%22none%22%20stroke%3D%22black%22%20stroke-width%3D%221.5%22%20stroke-linecap%3D%22round%22%20stroke-linejoin%3D%22round%22%3E%3Cpath%20d%3D%22M6.2%202.2h3.6M7%202.2v3.6L3.4%2012a1%201%200%200%200%20.9%201.5h7.4a1%201%200%200%200%20.9-1.5L9%205.8V2.2%22%2F%3E%3Cpath%20d%3D%22M5%2010h6%22%2F%3E%3C%2Fsvg%3E"); }
.smem-tabs .smem-tab::before{
  content:""; display:block; width:16px; height:16px; flex:none;
  background-color:currentColor;
  -webkit-mask:var(--sm-ico) center / 16px 16px no-repeat;
  mask:var(--sm-ico) center / 16px 16px no-repeat;
  transition:transform var(--sm-dur-1) var(--sm-ease-out), background-color var(--sm-dur-1) var(--sm-ease-out);
}
.smem-tabs .smem-tab:hover{ background:var(--sm-dock-hover-bg); color:var(--sm-text); }
.smem-tabs .smem-tab:active::before{ transform:scale(.9); }
.smem-tabs .smem-tab:focus-visible{ outline:none; box-shadow:0 0 0 3px var(--sm-accent-ring); }
.smem-tabs .smem-tab--on,
.smem-tabs .smem-tab--on:hover{ color:var(--sm-text); background:var(--sm-dock-on-bg); font-weight:600; }
.smem-tabs .smem-tab--on::before{ background-color:var(--sm-accent-text); }
.smem-tabs .smem-tab--on::after{
  content:""; position:absolute; top:0; left:26%; right:26%; bottom:auto; height:2px; border-radius:2px;
  background:var(--sm-accent); animation:none;
}
@media (max-width:420px){
  .smem-tabs .smem-tab{ font-size:11.5px; min-height:48px; padding:6px 1px 5px; gap:2px; }
  .smem-tabs .smem-tab::before{ width:15px; height:15px; }
  .smem-tabs{ padding-left:4px; padding-right:4px; gap:0; }
}

/* ============ ⑤ 头部带 ============ */
.smem-root .smem-head{ gap:5px 8px; align-items:center; }
.smem-root .smem-title{ font-size:18px; font-weight:600; line-height:1.35; letter-spacing:0; color:var(--sm-text); }
.smem-root .smem-dot{ width:8px; height:8px; box-shadow:0 0 0 3px var(--sm-green-soft); }
.smem-root .smem-head-spacer{ order:50; flex:1 1 0; }
.smem-root .smem-star-cta{ order:60; }
.smem-root .smem-head-actions{ order:70; gap:6px; }
.smem-root .smem-badge,
.smem-root .smem-tool-badge{
  display:inline-flex; align-items:center; gap:4px; min-height:24px;
  font-size:12px; line-height:1.5; padding:1px 10px;
  color:var(--sm-text-body); background:var(--sm-chip-bg);
  border:1px solid var(--sm-chip-line); border-radius:8px; white-space:nowrap;
  transition:background-color var(--sm-dur-1) var(--sm-ease-out), border-color var(--sm-dur-1) var(--sm-ease-out), color var(--sm-dur-1) var(--sm-ease-out);
}
.smem-root button.smem-tool-badge{ cursor:pointer; font-family:inherit; }
.smem-root button.smem-tool-badge:hover{ background:var(--sm-surface-2); border-color:var(--sm-line-strong); color:var(--sm-text); }
.smem-root .smem-tool-badge--bad,
.smem-root .smem-tool-badge--bad:hover{ color:var(--sm-amber-text); background:var(--sm-amber-soft); border-color:var(--sm-amber-line); }
.smem-root .smem-ad-badge--warn,
.smem-root .smem-ad-badge--warn:hover{ color:var(--sm-amber-text); background:var(--sm-amber-soft); border-color:var(--sm-amber-line); }
.smem-root .smem-update{ border:1px solid var(--sm-accent-line,var(--sm-accent-soft)); background:var(--sm-accent-tint); color:var(--sm-text-body); border-radius:8px; padding:6px 10px; }
.smem-root .smem-update-link{ color:var(--sm-accent-text); }

/* 点个 star：金色实心星 + 暖色胶囊 */
.smem-root .smem-star-cta{
  display:inline-flex; align-items:center; gap:3px; position:relative;
  padding:2px 10px; min-height:26px; font-size:12px; line-height:1.5; font-weight:500;
  color:var(--sm-star-fg); background:var(--sm-star-bg);
  border:1px solid var(--sm-star-line); border-radius:8px; text-decoration:none; white-space:nowrap;
  transition:background-color var(--sm-dur-1) var(--sm-ease-out), border-color var(--sm-dur-1) var(--sm-ease-out), box-shadow var(--sm-dur-1) var(--sm-ease-out);
}
.smem-root .smem-star-cta:hover,
.smem-root .smem-star-cta:focus-visible{
  color:var(--sm-star-fg); background:var(--sm-star-bg-hover); border-color:var(--sm-star-line-hover);
  box-shadow:0 0 0 3px color-mix(in srgb, var(--sm-star-gold) 16%, transparent); outline:none;
}
.smem-root .smem-star-glyph{
  color:var(--sm-star-gold); font-size:14px; line-height:1;
  text-shadow:0 0 6px color-mix(in srgb, var(--sm-star-gold) 55%, transparent);
}
.smem-root .smem-star-tip{
  top:calc(100% + 7px); background:var(--sm-pop-bg); border:1px solid var(--sm-pop-line); border-radius:8px;
  padding:5px 9px; font-size:12px; color:var(--sm-text); box-shadow:var(--sm-shadow-pop);
}

/* ============ ⑥ 按钮 ============ */
.smem-root .smem-btn{
  display:inline-flex; align-items:center; justify-content:center; gap:5px;
  min-height:30px; padding:4px 11px; border-radius:8px;
  font-size:12.5px; font-weight:500; line-height:1.35;
  background:var(--sm-secondary-bg); color:var(--sm-secondary-fg); border:1px solid var(--sm-secondary-line);
  box-shadow:var(--sm-bevel-btn); cursor:pointer; font-family:inherit; white-space:nowrap;
  transition:background-color var(--sm-dur-1) var(--sm-ease-out), border-color var(--sm-dur-1) var(--sm-ease-out), color var(--sm-dur-1) var(--sm-ease-out), box-shadow var(--sm-dur-1) var(--sm-ease-out);
}
.smem-root .smem-btn:hover:not(:disabled){ background:var(--sm-secondary-hover); border-color:var(--sm-line-strong); color:var(--sm-text); }
.smem-root .smem-btn:active:not(:disabled){ transform:scale(.975); transition-duration:70ms; }
.smem-root .smem-btn:focus-visible{ outline:none; border-color:var(--sm-accent); box-shadow:0 0 0 3px var(--sm-accent-ring); }
.smem-root .smem-btn:disabled{ opacity:.45; cursor:not-allowed; box-shadow:none; }
.smem-root .smem-btn-xs{ min-height:25px; padding:3px 8px; font-size:12px; border-radius:6px; }
.smem-root .smem-btn.smem-btn-plain{ background:transparent; border-color:transparent; box-shadow:none; color:var(--sm-text-2); }
.smem-root .smem-btn.smem-btn-plain:hover:not(:disabled){ background:var(--sm-surface-hover); border-color:var(--sm-line-2); color:var(--sm-text); }
.smem-root .smem-btn-primary,
.smem-root .smem-btn-primary:hover:not(:disabled){ background:var(--sm-primary-bg); border-color:var(--sm-primary-bg); color:var(--sm-primary-fg); font-weight:600; }
.smem-root .smem-btn-primary:hover:not(:disabled){ background:var(--sm-primary-hover); border-color:var(--sm-primary-hover); }
.smem-root .smem-btn-danger{ background:var(--sm-danger-bg); border-color:var(--sm-danger-bg); color:#ffffff; font-weight:600; }
.smem-root .smem-btn-danger:hover:not(:disabled){ background:var(--sm-danger-hover); border-color:var(--sm-danger-hover); color:#ffffff; }
.smem-root .smem-btn-danger-ghost{ background:transparent; border-color:var(--sm-red-line); color:var(--sm-red); }
.smem-root .smem-btn-danger-ghost:hover:not(:disabled){ background:var(--sm-red-soft); border-color:var(--sm-red-line); color:var(--sm-red-bright); }
.smem-root .smem-btn-locked,
.smem-root .smem-btn-locked:hover:not(:disabled){ border-color:var(--sm-amber-line); color:var(--sm-amber-text); background:var(--sm-amber-soft); }

/* ============ ⑦ chips / 输入 ============ */
.smem-root .smem-chip{
  display:inline-flex; align-items:center; gap:4px;
  padding:3px 10px; border-radius:8px; font-size:12px; line-height:1.45; font-family:inherit;
  border:1px solid var(--sm-chip-line); background:var(--sm-chip-bg); color:var(--sm-text-body);
  cursor:pointer; white-space:nowrap;
  transition:background-color var(--sm-dur-1) var(--sm-ease-out), border-color var(--sm-dur-1) var(--sm-ease-out), color var(--sm-dur-1) var(--sm-ease-out);
}
.smem-root .smem-chip:hover{ border-color:var(--sm-line-strong); color:var(--sm-text); background:var(--sm-chip-hover-bg); }
.smem-root .smem-chip[data-on="1"]{ border-color:var(--sm-accent); background:var(--sm-accent-soft); color:var(--sm-chip-on-fg); font-weight:600; }
.smem-root .smem-chip[data-on="1"]:hover{ border-color:var(--sm-accent); background:var(--sm-accent-soft); color:var(--sm-chip-on-fg); }
.smem-root .smem-chip-n{ opacity:.68; }
.smem-root .smem-chip:active{ transform:scale(.975); }
.smem-root .smem-chip:focus-visible{ outline:none; box-shadow:0 0 0 3px var(--sm-accent-ring); }
.smem-root .smem-input,
.smem-root .smem-select,
.smem-root .smem-textarea{
  background:var(--sm-input-bg); color:var(--sm-text); border:1px solid var(--sm-input-line); border-radius:8px;
  font-family:inherit; font-size:12.5px; line-height:1.5; padding:5px 9px;
  transition:border-color var(--sm-dur-1) var(--sm-ease-out), box-shadow var(--sm-dur-1) var(--sm-ease-out);
}
.smem-root .smem-input:focus,
.smem-root .smem-select:focus,
.smem-root .smem-textarea:focus{ outline:none; border-color:var(--sm-accent); box-shadow:0 0 0 3px var(--sm-accent-ring); }
.smem-root .smem-input::placeholder,
.smem-root .smem-textarea::placeholder{ color:var(--sm-text-3); }
.smem-root .smem-search{
  flex:1 1 240px; min-width:120px; min-height:34px; padding:6px 11px;
  background:var(--sm-input-bg); border:1px solid var(--sm-input-line); border-radius:8px;
  color:var(--sm-text); font-size:12.5px; font-family:inherit;
  transition:border-color var(--sm-dur-1) var(--sm-ease-out), box-shadow var(--sm-dur-1) var(--sm-ease-out);
}
.smem-root .smem-search::placeholder{ color:var(--sm-text-3); }
.smem-root .smem-search:focus{ border-color:var(--sm-accent); box-shadow:0 0 0 3px var(--sm-accent-ring); outline:none; }
.smem-root .smem-toolbar{ gap:6px 8px; }
.smem-root .smem-filters{ gap:6px 10px; padding:1px 0 0; }
.smem-root .smem-filters-label{ font-size:12px; color:var(--sm-text-2); }
.smem-root .smem-sep{ background:var(--sm-line-2); margin:0 3px; height:16px; }

/* 通用 Seg（½ 选一）——生产所有「只手动 / 满足条件自动跑」这类控件都走 smem-chip；
   迁移给它一个独立类 smem-pick，做成深色实心胶囊段，不与类型 chip 的蓝软底混在一起。 */
.smem-root .smem-picks.smem-chips{
  display:inline-flex; align-items:center; flex-wrap:wrap; gap:2px; width:auto; max-width:100%;
  padding:2px; border-radius:9px; background:var(--sm-segs-bg); border:1px solid var(--sm-segs-line);
}
.smem-root .smem-chip.smem-pick{
  padding:3px 11px; min-height:26px; border-radius:6px; border:1px solid transparent;
  background:transparent; color:var(--sm-text-2); box-shadow:none; font-weight:400;
}
.smem-root .smem-chip.smem-pick:hover{ background:var(--sm-dock-hover-bg); border-color:transparent; color:var(--sm-text); }
.smem-root .smem-chip.smem-pick[data-on="1"],
.smem-root .smem-chip.smem-pick[data-on="1"]:hover{
  background:var(--sm-seg-on-bg); border-color:var(--sm-seg-on-bg); color:var(--sm-seg-on-fg); font-weight:600;
  box-shadow:0 1px 2px rgba(0,0,0,.12);
}
body[data-ds-dark-theme] .smem-root .smem-chip.smem-pick[data-on="1"],
body[data-ds-dark-theme] .smem-root .smem-chip.smem-pick[data-on="1"]:hover{ box-shadow:none; }
.smem-root .smem-chip.smem-pick[data-on="1"]:active{ transform:scale(.97); }

/* ============ ⑧ 记忆卡 / 类型章 / 标签 / 描述 ============ */
.smem-root .smem-list{ gap:10px; }
.smem-root .smem-card{
  position:relative; gap:6px; padding:13px 15px 11px;
  background:var(--sm-surface); border:1px solid var(--sm-line-card); border-radius:10px;
  box-shadow:var(--sm-shadow-card);
  transition:border-color var(--sm-dur-1) var(--sm-ease-out), background-color var(--sm-dur-1) var(--sm-ease-out);
}
.smem-root .smem-card:hover{ border-color:var(--sm-line-card-hover); }
.smem-root .smem-card-head{ gap:4px 9px; }
.smem-root .smem-card-title{ font-weight:600; font-size:13px; color:var(--sm-text); }
.smem-root .smem-tag{ font-size:11px; line-height:1.6; padding:1px 7px; border-radius:6px; background:var(--sm-surface-2); color:var(--sm-text-2); }
.smem-root .smem-narrative{ color:var(--sm-text-body); font-size:13px; line-height:1.62; }
.smem-root .smem-actions{ gap:6px; }
.smem-root .smem-actions-sep{ width:1px; height:14px; margin:0 1px; background:var(--sm-line-2); }
.smem-root .smem-card-foot{ padding-top:1px; }

/* 类型章（React 加 smem-kb smem-kb-<kind>）与卡片左侧悬停细线（React 加 data-kind） */
.smem-root .smem-badge.smem-kb{ gap:4px; padding:1px 8px; font-weight:500; letter-spacing:.02em; }
.smem-root .smem-badge.smem-kb .smem-ico{ flex:none; opacity:.92; }
.smem-root .smem-badge.smem-kb-user{ color:var(--sm-c-user-ink); background:color-mix(in srgb, var(--sm-c-user) 11%, transparent); border-color:color-mix(in srgb, var(--sm-c-user) 32%, transparent); }
.smem-root .smem-badge.smem-kb-feedback{ color:var(--sm-c-feedback-ink); background:color-mix(in srgb, var(--sm-c-feedback) 11%, transparent); border-color:color-mix(in srgb, var(--sm-c-feedback) 32%, transparent); }
.smem-root .smem-badge.smem-kb-project{ color:var(--sm-c-project-ink); background:color-mix(in srgb, var(--sm-c-project) 11%, transparent); border-color:color-mix(in srgb, var(--sm-c-project) 32%, transparent); }
.smem-root .smem-badge.smem-kb-reference{ color:var(--sm-c-ref-ink); background:color-mix(in srgb, var(--sm-c-ref) 10%, transparent); border-color:color-mix(in srgb, var(--sm-c-ref) 30%, transparent); }
.smem-root .smem-badge.smem-kb-special{ color:var(--sm-text-2); background:var(--sm-surface-2); border-color:var(--sm-line-2); }
.smem-root .smem-card[data-kind]::before{
  content:""; position:absolute; left:-1px; top:11px; bottom:11px; width:2.5px; border-radius:2px;
  background:var(--sm-c-special); opacity:0; transform:scaleY(.4); transform-origin:center;
  transition:opacity var(--sm-dur-1) var(--sm-ease-out), transform var(--sm-dur-2) var(--sm-ease-spring);
  pointer-events:none;
}
.smem-root .smem-card[data-kind="user"]::before{ background:var(--sm-c-user); }
.smem-root .smem-card[data-kind="feedback"]::before{ background:var(--sm-c-feedback); }
.smem-root .smem-card[data-kind="project"]::before{ background:var(--sm-c-project); }
.smem-root .smem-card[data-kind="reference"]::before{ background:var(--sm-c-ref); }
.smem-root .smem-card[data-kind]:hover::before{ opacity:1; transform:scaleY(1); }
.smem-root .smem-card--archived[data-kind]::before{ opacity:0; }
.smem-root .smem-card--archived[data-kind]:hover::before{ opacity:.45; transform:scaleY(1); }
.smem-root .smem-card--archived .smem-badge.smem-kb{ color:var(--sm-text-3); background:transparent; border-color:var(--sm-line-2); }

/* 空态 / 骨架 / 消息条 */
.smem-root .smem-empty{ gap:8px; padding:18px 16px; border:1px solid var(--sm-line); border-radius:8px; background:var(--sm-inset-bg); color:var(--sm-text-2); font-size:13px; line-height:1.65; }
.smem-root .smem-empty--ok{ color:var(--sm-green); border-color:var(--sm-green-line); background:var(--sm-green-soft); }
.smem-root .smem-err{ display:flex; gap:6px; align-items:flex-start; border:1px solid var(--sm-red-line); border-left:3px solid var(--sm-red); background:var(--sm-red-soft); color:var(--sm-text); border-radius:8px; padding:8px 11px; font-size:12.5px; line-height:1.55; }
.smem-root .smem-ok{ display:flex; gap:6px; align-items:flex-start; border:1px solid var(--sm-green-line); border-left:3px solid var(--sm-green); background:var(--sm-green-soft); color:var(--sm-text-body); border-radius:8px; padding:8px 11px; font-size:12.5px; line-height:1.55; }
.smem-root .smem-skeleton-row{ border-radius:10px; background:var(--sm-inset-bg); border:1px solid var(--sm-line); }
@media (prefers-reduced-motion: no-preference){
  @keyframes smem-skel-pulse{ 0%,100%{ opacity:1; } 50%{ opacity:.55; } }
  .smem-root .smem-skeleton-row{ animation:smem-skel-pulse 1.6s ease-in-out infinite; }
}

/* ============ ⑨ 模块卡 / 二级页签 / 开关 ============ */
.smem-root .smem-module-card{ border:1px solid var(--sm-line-card); border-radius:10px; background:var(--sm-surface); padding:15px 16px 14px; box-shadow:var(--sm-shadow-card); gap:10px; }
.smem-root .smem-modcard-title{ font-size:15px; font-weight:600; line-height:1.4; color:var(--sm-text); }
.smem-root .smem-modcard-head{ gap:6px 9px; }
.smem-root .smem-module-card .smem-modcard-head{ padding-bottom:9px; border-bottom:1px solid var(--sm-line); }
.smem-root .smem-module-card .smem-module-head{ padding-bottom:9px; border-bottom:1px solid var(--sm-line); }
.smem-root .smem-subtabs{ gap:2px; border-bottom:1px solid var(--sm-line); }
.smem-root .smem-subtab{ margin-bottom:-1px; padding:6px 10px; border-bottom:2px solid transparent; font-size:13px; color:var(--sm-text-2); }
.smem-root .smem-subtab:hover{ color:var(--sm-text); }
.smem-root .smem-subtab--on{ color:var(--sm-text); font-weight:600; }
.smem-root .smem-subtab--on::after{ content:""; position:absolute; left:10px; right:10px; bottom:-1px; height:2px; border-radius:2px; background:var(--sm-text); }
.smem-root .smem-status,
.smem-root .smem-modcard-status{ font-size:12px; color:var(--sm-text-3); }
.smem-root .smem-autodream-sec{ gap:8px; }
.smem-root .smem-autodream-note{ font-size:12px; color:var(--sm-text-3); line-height:1.55; }
.smem-root .smem-switch{
  width:38px; height:21px; border-radius:999px; border:0; padding:0;
  background:var(--sm-chip-line); cursor:pointer; flex:none; position:relative;
  transition:background-color var(--sm-dur-1) var(--sm-ease-out);
}
.smem-root .smem-switch::after{
  content:""; position:absolute; top:3px; left:3px; width:15px; height:15px; border-radius:50%;
  background:var(--sm-text-3);
  transition:left var(--sm-dur-2) var(--sm-ease-spring), background-color var(--sm-dur-1) var(--sm-ease-out);
}
.smem-root .smem-switch[data-on="1"]{ background:var(--sm-accent); border-color:transparent; }
.smem-root .smem-switch[data-on="1"]::after{ left:calc(100% - 18px); background:#ffffff; }
.smem-root .smem-switch:disabled{ opacity:.5; cursor:not-allowed; }
.smem-root .smem-switch:focus-visible{ outline:none; box-shadow:0 0 0 3px var(--sm-accent-ring); }

/* ============ ⑩ Toast / Confirm / 抽屉 蛋形与进场 ============ */
.smem-root .smem-toast{
  background:var(--sm-pop-bg); color:var(--sm-text); border:1px solid var(--sm-pop-line);
  border-radius:10px; box-shadow:var(--sm-shadow-pop); bottom:calc(var(--sm-dockh,56px) + 14px);
}
body:not([data-ds-dark-theme]) .smem-root .smem-toast{ border-color:var(--sm-pop-line); }
.smem-root .smem-toast-x{ border-color:var(--sm-line-2); border-radius:6px; color:var(--sm-text-2); }
.smem-root .smem-modal-host .smem-modal-scrim,
.smem-root .smem-drawer-host .smem-drawer-scrim{ background:var(--sm-scrim); }
.smem-root .smem-modal{ background:var(--sm-pop-bg); border:1px solid var(--sm-pop-line); border-radius:12px; box-shadow:var(--sm-shadow-modal); }
.smem-root .smem-drawer-panel{ background:var(--sm-surface); border-left:1px solid var(--sm-line-2); box-shadow:var(--sm-shadow-drawer); }
.smem-root .smem-drawer-head{ padding:13px 16px; border-bottom:1px solid var(--sm-line); }
.smem-root .smem-drawer-title{ font-size:15px; font-weight:600; }
.smem-root .smem-drawer-body{ padding:14px 16px; gap:12px; }
.smem-root .smem-drawer-foot{ padding:12px 16px; border-top:1px solid var(--sm-line); background:var(--sm-bg); }
.smem-root .smem-drawer-x{ width:28px; height:28px; border-radius:6px; border-color:transparent; color:var(--sm-text-2); }
.smem-root .smem-drawer-x:hover{ background:var(--sm-surface-hover); color:var(--sm-text); }
.smem-root .smem-drawer-pop{ background:var(--sm-pop-bg); border:1px solid var(--sm-pop-line); border-radius:10px; box-shadow:var(--sm-shadow-pop); }
.smem-root .smem-drawer-item{ border-radius:6px; }
.smem-root .smem-drawer-item:hover{ background:var(--sm-surface-hover); }

/* ============ ⑪ 动效（只在用户未要求减少动效时启用） ============ */
/* ============ ⑫ 类型按钮：分布条的颜色（用户紫 / 反馈琥珀 / 项目莓红 / 参考青）；「全部」四色渐变环 ============ */
.smem-root .smem-chip.smem-type-chip{
  --tc:var(--sm-c-special); --tc-ink:var(--sm-text-2);
  gap:5px; font-weight:400;
  background:var(--sm-chip-bg); border-color:var(--sm-chip-line); color:var(--sm-text-body);
}
.smem-root .smem-chip.smem-type-chip-user{ --tc:var(--sm-c-user); --tc-ink:var(--sm-c-user-ink); }
.smem-root .smem-chip.smem-type-chip-feedback{ --tc:var(--sm-c-feedback); --tc-ink:var(--sm-c-feedback-ink); }
.smem-root .smem-chip.smem-type-chip-project{ --tc:var(--sm-c-project); --tc-ink:var(--sm-c-project-ink); }
.smem-root .smem-chip.smem-type-chip-reference{ --tc:var(--sm-c-ref); --tc-ink:var(--sm-c-ref-ink); }
.smem-root .smem-type-dot{
  display:inline-block; flex:none; width:7px; height:7px; border-radius:50%;
  background:var(--tc, var(--sm-c-special));
  box-shadow:0 0 0 1px color-mix(in srgb, var(--tc, var(--sm-c-special)) 26%, transparent);
}
.smem-root .smem-chip.smem-type-chip[data-v]:hover{
  background:var(--sm-chip-hover-bg); border-color:var(--sm-line-strong); color:var(--sm-text);
}
.smem-root .smem-chip.smem-type-chip[data-v][data-on="1"],
.smem-root .smem-chip.smem-type-chip[data-v][data-on="1"]:hover{
  background:color-mix(in srgb, var(--tc) 14%, transparent);
  border-color:var(--tc); color:var(--tc-ink); font-weight:600;
}
.smem-root .smem-chip.smem-type-chip[data-v][data-on="1"] .smem-chip-n{ opacity:.82; }
.smem-root .smem-chip.smem-type-chip[data-v]:focus-visible{ outline:none; box-shadow:0 0 0 3px color-mix(in srgb, var(--tc) 24%, transparent); }

/* 「全部」：四色环点；选中 = 2px 四色渐变描边环 + 淡表面底 + 加粗（不是反色实心块） */
.smem-root .smem-chip.smem-type-chip-all{ position:relative; }
.smem-root .smem-chip.smem-type-chip-all .smem-type-dot{
  width:9px; height:9px; box-shadow:0 0 0 1px color-mix(in srgb, var(--sm-text) 12%, transparent);
  background:conic-gradient(from 210deg, var(--sm-c-user) 0 90deg, var(--sm-c-feedback) 0 180deg, var(--sm-c-project) 0 270deg, var(--sm-c-ref) 0 360deg);
}
.smem-root .smem-chip.smem-type-chip-all:hover{ background:var(--sm-chip-hover-bg); border-color:var(--sm-line-strong); color:var(--sm-text); }
.smem-root .smem-chip.smem-type-chip-all[data-on="1"],
.smem-root .smem-chip.smem-type-chip-all[data-on="1"]:hover{
  border:2px solid transparent; padding:2px 9px;
  background:
    linear-gradient(var(--sm-surface-2), var(--sm-surface-2)) padding-box,
    conic-gradient(from 210deg, var(--sm-c-user), var(--sm-c-feedback), var(--sm-c-project), var(--sm-c-ref), var(--sm-c-user)) border-box;
  color:var(--sm-text); font-weight:600;
  box-shadow:0 1px 7px color-mix(in srgb, var(--sm-c-project) 24%, transparent);
}
.smem-root .smem-chip.smem-type-chip-all[data-on="1"]:focus-visible{ outline:2px solid var(--sm-accent); outline-offset:2px; }

/* 类型摘要 chip（类型：项目 ×）同色 */
.smem-root .smem-sum-item.smem-type-sum{
  --tc:var(--sm-c-special); --tc-ink:var(--sm-text-2);
  border-color:color-mix(in srgb, var(--tc) 52%, transparent);
  background:color-mix(in srgb, var(--tc) 13%, transparent); color:var(--tc-ink);
}
.smem-root .smem-sum-item.smem-type-sum-user{ --tc:var(--sm-c-user); --tc-ink:var(--sm-c-user-ink); }
.smem-root .smem-sum-item.smem-type-sum-feedback{ --tc:var(--sm-c-feedback); --tc-ink:var(--sm-c-feedback-ink); }
.smem-root .smem-sum-item.smem-type-sum-project{ --tc:var(--sm-c-project); --tc-ink:var(--sm-c-project-ink); }
.smem-root .smem-sum-item.smem-type-sum-reference{ --tc:var(--sm-c-ref); --tc-ink:var(--sm-c-ref-ink); }
.smem-root .smem-type-sum .smem-sum-x{ color:var(--tc-ink); opacity:.78; }
.smem-root .smem-type-sum .smem-sum-x:hover{ opacity:1; }

/* ============ ⑬ 当前范围 · 类型分布色段条 ============ */
.smem-root .smem-dist{ display:flex; flex-direction:column; gap:4px; padding:1px 1px 0; min-width:0; }
.smem-root .smem-dist-head{ display:flex; align-items:baseline; flex-wrap:wrap; gap:1px 8px; font-size:11.5px; line-height:1.5; color:var(--sm-text-3); }
.smem-root .smem-dist-title{ color:var(--sm-text-2); font-weight:600; }
.smem-root .smem-dist-scope{ font-variant-numeric:tabular-nums; }
.smem-root .smem-dist-hint{ margin-left:auto; font-size:11px; }
.smem-root .smem-dist-bar{ display:flex; gap:2px; height:6px; }
.smem-root .smem-dist-seg{ flex:1 1 0; min-width:6px; height:6px; padding:0; margin:0; border:0; border-radius:3px; background:transparent; cursor:pointer; overflow:hidden; }
.smem-root .smem-dist-seg i{ display:block; width:100%; height:100%; border-radius:3px; background:var(--sm-c-special); opacity:1; transition:opacity var(--sm-dur-1) var(--sm-ease-out), filter var(--sm-dur-1) var(--sm-ease-out); }
.smem-root .smem-dist-seg:hover i{ filter:brightness(1.18); }
.smem-root .smem-dist-seg:focus-visible{ outline:2px solid var(--sm-accent); outline-offset:2px; }
.smem-root .smem-dist-seg.is-dim i{ opacity:.22; }
.smem-root .smem-dist-seg.smem-dist-user i{ background:var(--sm-c-user); }
.smem-root .smem-dist-seg.smem-dist-feedback i{ background:var(--sm-c-feedback); }
.smem-root .smem-dist-seg.smem-dist-project i{ background:var(--sm-c-project); }
.smem-root .smem-dist-seg.smem-dist-reference i{ background:var(--sm-c-ref); }
.smem-root .smem-dist-seg.smem-dist-special i{ background:var(--sm-c-special); }
.smem-root .smem-dist-legend{ display:flex; flex-wrap:wrap; gap:1px 12px; font-size:11.5px; line-height:1.55; color:var(--sm-text-2); }
.smem-root .smem-dist-key{ display:inline-flex; align-items:center; gap:4px; white-space:nowrap; }
.smem-root .smem-dist-key > i{ display:inline-block; width:7px; height:7px; border-radius:2px; flex:none; background:var(--sm-c-special); }
.smem-root .smem-dist-key b{ font-weight:600; color:var(--sm-text); font-variant-numeric:tabular-nums; }
.smem-root .smem-dist-key em{ font-style:normal; color:var(--sm-text-3); font-size:11px; font-variant-numeric:tabular-nums; }
.smem-root .smem-dist-key.is-dim{ opacity:.42; }
.smem-root .smem-dist-key.smem-dist-key-user > i{ background:var(--sm-c-user); }
.smem-root .smem-dist-key.smem-dist-key-feedback > i{ background:var(--sm-c-feedback); }
.smem-root .smem-dist-key.smem-dist-key-project > i{ background:var(--sm-c-project); }
.smem-root .smem-dist-key.smem-dist-key-reference > i{ background:var(--sm-c-ref); }
.smem-root .smem-dist-key.smem-dist-key-special > i{ background:var(--sm-c-special); }

/* ============ ⑭ 自动整理 · 近 N 次整理迷你柱图 ============ */
.smem-root .smem-spark{ display:flex; flex-direction:column; gap:5px; padding-top:9px; border-top:1px solid var(--sm-line); }
.smem-root .smem-spark-head{ display:flex; align-items:center; flex-wrap:wrap; gap:2px 10px; font-size:11.5px; line-height:1.5; color:var(--sm-text-3); }
.smem-root .smem-spark-title{ color:var(--sm-text-2); font-weight:600; }
.smem-root .smem-spark-legend{ display:inline-flex; gap:10px; margin-left:auto; }
.smem-root .smem-spark-legend > span{ display:inline-flex; align-items:center; gap:4px; white-space:nowrap; }
.smem-root .smem-spark-dot{ display:inline-block; width:7px; height:7px; border-radius:2px; }
.smem-root .smem-spark-dot.is-apply, .smem-root .smem-spark-bar.is-apply{ background:var(--sm-accent); }
.smem-root .smem-spark-dot.is-report{ background:var(--sm-text-3); opacity:.55; }
.smem-root .smem-spark-bars{ display:flex; align-items:flex-end; gap:8px; height:64px; padding:2px 2px 0; }
.smem-root .smem-spark-col{ display:flex; flex-direction:column; align-items:center; justify-content:flex-end; gap:3px; width:36px; height:100%; flex:none; }
.smem-root .smem-spark-num{ font-size:10.5px; line-height:1; color:var(--sm-text-2); font-variant-numeric:tabular-nums; }
.smem-root .smem-spark-track{ display:flex; align-items:flex-end; width:18px; height:34px; }
.smem-root .smem-spark-bar{ display:block; width:100%; min-height:3px; border-radius:3px 3px 2px 2px; transform-origin:bottom; }
.smem-root .smem-spark-bar.is-report{ background:var(--sm-text-3); opacity:.5; }
.smem-root .smem-spark-date{ font-size:10.5px; line-height:1; color:var(--sm-text-3); font-variant-numeric:tabular-nums; white-space:nowrap; }
.smem-root .smem-spark-note{ font-size:11px; line-height:1.5; color:var(--sm-text-3); }

/* ============ ⑮ 库健康 · 健康度圆环 + 三格 KPI ============ */
.smem-root .smem-hsum{ display:flex; flex-wrap:wrap; align-items:center; gap:12px 16px; padding:12px 14px; background:var(--sm-surface); border:1px solid var(--sm-line-card); border-radius:10px; box-shadow:var(--sm-shadow-card); min-width:0; }
.smem-root .smem-hsum-ring{ position:relative; flex:none; width:88px; height:88px; display:inline-flex; align-items:center; justify-content:center; }
.smem-root .smem-hsum-ring svg{ display:block; width:88px; height:88px; transform:rotate(-90deg); }
.smem-root .smem-hsum-track{ fill:none; stroke:var(--sm-line-2); stroke-width:6; }
.smem-root .smem-hsum-val{ fill:none; stroke:var(--sm-green); stroke-width:6; stroke-linecap:round; }
.smem-root .smem-hsum-ring.is-warn .smem-hsum-val{ stroke:var(--sm-amber); }
.smem-root .smem-hsum-ring-txt{ position:absolute; inset:0; display:flex; flex-direction:column; align-items:center; justify-content:center; pointer-events:none; }
.smem-root .smem-hsum-ring-txt b{ font-size:20px; font-weight:650; line-height:1.15; color:var(--sm-text); letter-spacing:-.2px; font-variant-numeric:tabular-nums; }
.smem-root .smem-hsum-ring-txt b small{ font-size:11.5px; font-weight:500; color:var(--sm-text-2); margin-left:1px; }
.smem-root .smem-hsum-ring-txt span{ font-size:11px; line-height:1.4; color:var(--sm-text-3); }
.smem-root .smem-hsum-ring.is-warn .smem-hsum-ring-txt b{ color:var(--sm-amber-text); }
.smem-root .smem-hsum-kpis{ flex:1 1 300px; min-width:0; display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:8px; }
.smem-root .smem-kpi{ display:flex; flex-direction:column; gap:2px; min-width:0; padding:8px 10px 9px; border:1px solid var(--sm-line); border-radius:8px; background:var(--sm-inset-bg); box-shadow:var(--sm-bevel); }
.smem-root .smem-kpi-lbl{ display:inline-flex; align-items:center; gap:4px; font-size:11.5px; line-height:1.5; color:var(--sm-text-2); white-space:nowrap; }
.smem-root .smem-kpi-lbl .smem-ico{ color:var(--sm-text-3); flex:none; }
.smem-root .smem-kpi-val{ font-size:20px; font-weight:650; line-height:1.25; color:var(--sm-text); font-variant-numeric:tabular-nums; }
.smem-root .smem-kpi-sub{ font-size:11px; line-height:1.45; color:var(--sm-text-3); overflow-wrap:anywhere; }
.smem-root .smem-kpi.is-warn{ border-color:var(--sm-amber-line); background:var(--sm-amber-soft); }
.smem-root .smem-kpi.is-warn .smem-kpi-val, .smem-root .smem-kpi.is-warn .smem-kpi-lbl .smem-ico{ color:var(--sm-amber-text); }

/* ============ ⑯ 外部访问 · 当前规则覆盖 ============ */
.smem-root .smem-cov{ display:flex; flex-direction:column; gap:5px; padding:9px 11px 10px; border:1px solid var(--sm-line); border-radius:8px; background:var(--sm-inset-bg); box-shadow:var(--sm-bevel); min-width:0; }
.smem-root .smem-cov-head{ display:flex; align-items:baseline; flex-wrap:wrap; gap:1px 8px; font-size:12px; line-height:1.5; color:var(--sm-text-2); }
.smem-root .smem-cov-title{ font-weight:600; color:var(--sm-text); }
.smem-root .smem-cov-num{ font-variant-numeric:tabular-nums; }
.smem-root .smem-cov-num b{ color:var(--sm-text); font-weight:650; }
.smem-root .smem-cov-pct{ margin-left:auto; color:var(--sm-accent-text); font-weight:600; font-variant-numeric:tabular-nums; }
.smem-root .smem-cov-bar{ height:6px; border-radius:999px; background:var(--sm-line-2); overflow:hidden; }
.smem-root .smem-cov-bar i{ display:block; height:100%; border-radius:999px; background:var(--sm-accent); transform-origin:left center; }
.smem-root .smem-cov-foot{ font-size:11px; line-height:1.5; color:var(--sm-text-3); }

/* ============ ⑰ 实验性 · 声明页头 + MMR 滑块 ============ */
.smem-root .smem-decl.smem-lab-head{
  gap:4px; padding:12px 14px 13px; background:var(--sm-surface);
  border:1px solid var(--sm-line-card); border-left:2px solid var(--sm-amber); border-radius:10px;
  box-shadow:var(--sm-shadow-card); color:var(--sm-text-2); font-size:12.5px; line-height:1.65;
  display:flex; flex-direction:column;
}
.smem-root .smem-lab-head-title{ display:flex; align-items:center; gap:6px; font-size:13.5px; font-weight:600; line-height:1.5; color:var(--sm-text); }
.smem-root .smem-lab-head-title .smem-ico{ flex:none; color:var(--sm-amber-text); }
.smem-root .smem-audit-hint.smem-decl{ display:flex; flex-direction:column; }
.smem-root .smem-mmr-slider{ display:flex; flex-direction:column; gap:2px; max-width:440px; padding:0 1px 2px; width:100%; }
.smem-root .smem-mmr-range{ width:100%; height:22px; margin:0; accent-color:var(--sm-accent); cursor:pointer; }
.smem-root .smem-mmr-range:disabled{ cursor:not-allowed; opacity:.5; }
.smem-root .smem-mmr-ticks{ display:flex; justify-content:space-between; padding:0 2px; font-size:11px; line-height:1.4; color:var(--sm-text-3); font-variant-numeric:tabular-nums; }
.smem-root .smem-mmr-desc{ display:flex; justify-content:space-between; gap:4px 10px; font-size:11px; line-height:1.5; color:var(--sm-text-3); }
.smem-root .smem-mmr-desc span:last-child{ text-align:right; }

/* 窄主区（生产在窄窗下的断点 420px；覆盖 240px 主区场景） */
@media (max-width:420px){
  .smem-root .smem-hsum{ flex-direction:column; align-items:stretch; gap:10px; padding:11px 11px 12px; }
  .smem-root .smem-hsum-ring{ align-self:center; }
  .smem-root .smem-hsum-kpis{ grid-template-columns:1fr; flex-basis:auto; }
  .smem-root .smem-spark-legend{ margin-left:0; }
  .smem-root .smem-mmr-desc{ flex-direction:column; gap:1px; }
  .smem-root .smem-mmr-desc span:last-child{ text-align:left; }
}

/* ============ ⑱ star 星屑特效（悬停 CSS；点击由 installNativeStarFX 生成固定定位的临时粒子） ============ */
.smem-root .smem-star-cta::before,
.smem-root .smem-star-cta::after{
  content:"◆"; position:absolute; font-size:6px; line-height:1; color:var(--sm-star-gold-hi);
  opacity:0; pointer-events:none; text-shadow:0 0 5px color-mix(in srgb, var(--sm-star-gold) 70%, transparent);
}
.smem-root .smem-star-cta::before{ left:16%; top:-4px; }
.smem-root .smem-star-cta::after{ right:22%; bottom:-3px; }
.smem-root .smem-star-cta.is-popping .smem-star-glyph{ animation:smem-native-star-pop 480ms var(--sm-ease-spring) both; }
.smem-star-burst{ position:fixed; z-index:9999; width:0; height:0; pointer-events:none; }
.smem-star-burst i{ position:absolute; left:0; top:0; width:5px; height:5px; margin:-2.5px; border-radius:50%; background:var(--sm-star-gold, #fbbf24); box-shadow:0 0 6px color-mix(in srgb, var(--sm-star-gold, #fbbf24) 70%, transparent); animation:smem-native-star-burst 620ms cubic-bezier(.22,1,.36,1) both; animation-delay:var(--d,0ms); }
@keyframes smem-native-star-pop{ 0%{ transform:scale(1) rotate(0deg); } 35%{ transform:scale(1.4) rotate(-16deg); } 65%{ transform:scale(.93) rotate(9deg); } 100%{ transform:scale(1) rotate(0deg); } }
@keyframes smem-native-star-burst{ 0%{ opacity:1; transform:translate(0,0) scale(.4); } 55%{ opacity:1; } 100%{ opacity:0; transform:translate(var(--dx,0px), var(--dy,0px)) scale(var(--ds,1)); } }

@media (prefers-reduced-motion: no-preference){
  @keyframes smem-native-pop{ from{ opacity:0; transform:translateY(6px) scale(.985); } to{ opacity:1; transform:none; } }
  @keyframes smem-native-drawer{ from{ opacity:.4; transform:translateX(26px); } to{ opacity:1; transform:none; } }
  @keyframes smem-native-toast{ from{ opacity:0; translate:0 6px; } to{ opacity:1; translate:0 0; } }
  @keyframes smem-native-view{ from{ opacity:0; transform:translateY(4px); } to{ opacity:1; transform:none; } }
  .smem-root .smem-view{ animation:smem-native-view var(--sm-dur-2) var(--sm-ease-out) both; }
  .smem-root .smem-modal{ animation:smem-native-pop var(--sm-dur-2) var(--sm-ease-spring) both; }
  .smem-root .smem-modal-scrim{ animation:smem-fade var(--sm-dur-2) var(--sm-ease-out) both; }
  .smem-root .smem-drawer-panel{ animation:smem-native-drawer var(--sm-dur-3) var(--sm-ease-out) both; }
  .smem-root .smem-drawer-scrim{ animation:smem-fade var(--sm-dur-2) var(--sm-ease-out) both; }
  .smem-root .smem-toast{ animation:smem-native-toast var(--sm-dur-2) var(--sm-ease-out) both; }
  @keyframes smem-native-twinkle{ 0%,100%{ transform:rotate(0deg) scale(1); filter:drop-shadow(0 0 3px color-mix(in srgb, var(--sm-star-gold) 55%, transparent)) brightness(1); } 38%{ transform:rotate(-7deg) scale(1.11); filter:drop-shadow(0 0 7px color-mix(in srgb, var(--sm-star-gold) 82%, transparent)) brightness(1.14); } 70%{ transform:rotate(4deg) scale(1.03); filter:drop-shadow(0 0 5px color-mix(in srgb, var(--sm-star-gold) 65%, transparent)) brightness(1.05); } }
  @keyframes smem-native-sparkle{ 0%{ opacity:0; transform:translate(0,0) scale(.3) rotate(0deg); } 30%{ opacity:1; transform:translate(-3px,-3px) scale(1) rotate(30deg); } 100%{ opacity:0; transform:translate(-6px,-8px) scale(.3) rotate(80deg); } }
  @keyframes smem-native-sparkle2{ 0%{ opacity:0; transform:translate(0,0) scale(.3) rotate(0deg); } 35%{ opacity:1; transform:translate(2px,2px) scale(1) rotate(20deg); } 100%{ opacity:0; transform:translate(5px,7px) scale(.3) rotate(-60deg); } }
  .smem-root .smem-star-cta:hover .smem-star-glyph, .smem-root .smem-star-cta:focus-visible .smem-star-glyph{ animation:smem-native-twinkle 1.9s ease-in-out infinite; }
  .smem-root .smem-star-cta:hover::before, .smem-root .smem-star-cta:focus-visible::before{ animation:smem-native-sparkle 1.55s var(--sm-ease-out) infinite; }
  .smem-root .smem-star-cta:hover::after, .smem-root .smem-star-cta:focus-visible::after{ animation:smem-native-sparkle2 1.7s var(--sm-ease-out) .35s infinite; }
  @keyframes smem-native-ring{ from{ stroke-dashoffset:var(--ring-circ, 0); } }
  .smem-root .smem-hsum-val{ animation:smem-native-ring 720ms var(--sm-ease-out) both; }
  @keyframes smem-native-grow{ from{ transform:scaleY(.04); opacity:.3; } to{ transform:none; opacity:1; } }
  .smem-root .smem-spark-bar{ animation:smem-native-grow 420ms var(--sm-ease-out) both; }
  @keyframes smem-native-growx{ from{ transform:scaleX(0); } to{ transform:none; } }
  .smem-root .smem-cov-bar i{ animation:smem-native-growx 520ms var(--sm-ease-out) both; }
}
/* =====================================================================================
   ⑲ 2026-12-18 界面结构重排
   以前这里只做了「换肤 + Dock」；这一节重排的是结构比例：
   · 页头两行（标题行 / 徽标行）+ 工具栏动作组，页头固定在滚动区顶部
   · 文件列表与时间线全宽；自动整理 / 库健康 / 外部访问 / 实验性 居中 820（外层 860 含 20px 边距）
   · 筛选器三行：状态+类型 / 标签 / 清除筛选（常驻）
   · 模块卡头：状态是描边 chip、紧跟标题（ext 例外：标题在开关前）
   ===================================================================================== */
.smem-page{ padding:0 !important; gap:0 !important; overflow:hidden; }
.smem-page .smem-scroll > .smem-root{ gap:12px; align-items:stretch; }
.smem-root{ --sm-dockh:54px; }

/* ── 页头（原型 .top）：两行；固定在滚动区顶部 ── */
.smem-page .smem-root > .smem-head{
  display:flex; flex-wrap:wrap; align-items:center; gap:7px 9px;
  margin:0 -20px; padding:12px 20px 9px;
  background:var(--sm-bg); border-bottom:1px solid var(--sm-line);
  position:sticky; top:0; z-index:31;
}
.smem-root .smem-back-slot{ display:inline-flex; align-items:center; min-width:0; }
.smem-root .smem-page-back{
  display:inline-flex; align-items:center; gap:3px; margin-left:-5px; padding:2px 7px 2px 5px;
  border:0; border-radius:6px; background:transparent; color:var(--sm-text-2);
  font-family:inherit; font-size:12.5px; line-height:1.5; cursor:pointer;
  transition:background-color var(--sm-dur-1) var(--sm-ease-out), color var(--sm-dur-1) var(--sm-ease-out);
}
.smem-root .smem-page-back:hover{ color:var(--sm-text); background:var(--sm-surface-hover); }
.smem-root .smem-page-back svg{ margin-top:-1px; flex:none; }
.smem-root .smem-title-wrap{ display:inline-flex; align-items:center; gap:8px; min-width:0; }
.smem-root .smem-head > .smem-head-spacer{ order:0; flex:1 1 0; min-width:0; height:0; align-self:center; }
.smem-root .smem-head > .smem-star-cta{ order:0; }
.smem-root .smem-badges{ flex:1 0 100%; display:flex; flex-wrap:wrap; align-items:center; gap:5px 7px; min-width:0; }
.smem-root .smem-badges .smem-badge,
.smem-root .smem-badges .smem-tool-badge{
  padding:2px 10px; min-height:0; font-size:12px; line-height:1.5; font-weight:400;
  color:var(--sm-text-body); background:var(--sm-chip-bg); border:1px solid var(--sm-chip-line); border-radius:8px;
}
.smem-root .smem-badges .smem-tool-badge--bad,
.smem-root .smem-badges .smem-tool-badge--bad:hover,
.smem-root .smem-badges .smem-ad-badge--warn,
.smem-root .smem-badges .smem-ad-badge--warn:hover{
  color:var(--sm-amber-text); background:var(--sm-amber-soft); border-color:var(--sm-amber-line); font-weight:500;
}
.smem-root .smem-badges > .smem-btn{ min-height:24px; padding:2px 10px; font-size:12px; }
.smem-root .smem-head-actions{ display:none; } /* 旧头部动作组已迁入工具栏；仅保留类名给历史断言 */

/* ── 工具栏（原型 .toolbar）：搜索 · 工具 · 打开文件夹 · 刷新 · [复制修复提示词] · 添加记忆 ── */
.smem-root > .smem-toolbar{ display:flex; align-items:center; gap:6px; flex-wrap:wrap; margin-top:2px; }
.smem-root .smem-search{
  box-sizing:border-box;
  flex:1 1 260px; min-width:160px; height:34px; min-height:34px; padding:6px 10px;
  background:var(--sm-input-bg); border:1px solid var(--sm-input-line); border-radius:8px;
  color:var(--sm-text); font-size:13px; line-height:1.45;
}
.smem-root .smem-drawer{ display:inline-flex; align-items:stretch; }
.smem-root .smem-toolbar-actions{ display:inline-flex; align-items:center; gap:6px; flex-wrap:wrap; }
.smem-root .smem-btn{
  min-height:32px; padding:5px 11px; font-size:12.5px; font-weight:500; line-height:1.35; gap:4px;
  background:var(--sm-secondary-bg); color:var(--sm-secondary-fg); border:1px solid var(--sm-secondary-line);
  box-shadow:var(--sm-bevel-btn);
}
.smem-root .smem-btn:hover:not(:disabled){ background:var(--sm-secondary-hover); border-color:var(--sm-line-strong); color:var(--sm-text); }
.smem-root .smem-btn-primary,
.smem-root .smem-btn-primary:hover:not(:disabled){ background:var(--sm-primary-bg); border-color:var(--sm-primary-bg); color:var(--sm-primary-fg); font-weight:600; }
.smem-root .smem-btn-xs{ min-height:25px; padding:3px 8px; font-size:12px; border-radius:6px; }
.smem-root .smem-btn:disabled{ opacity:.5; background:var(--sm-inset-bg); color:var(--sm-text-3); border-color:var(--sm-line); box-shadow:none; }
.smem-root .smem-btn.smem-btn-plain{ background:transparent; border-color:transparent; box-shadow:none; color:var(--sm-text-2); }
.smem-root .smem-drawer .smem-btn[aria-expanded="true"]{ background:var(--sm-surface-2); border-color:var(--sm-line-strong); color:var(--sm-text); font-weight:600; }

/* ── 筛选器（原型 .filters / .f-row / .f-group）：三行 ── */
.smem-root .smem-filters{ display:flex; flex-direction:column; align-items:stretch; gap:7px; padding:1px 1px 0; min-width:0; }
.smem-root .smem-f-row{ display:flex; align-items:center; flex-wrap:wrap; gap:6px 10px; min-width:0; }
.smem-root .smem-f-group{ display:flex; align-items:center; flex-wrap:wrap; gap:4px 6px; min-width:0; }
.smem-root .smem-filters-label{ font-size:12px; line-height:1.5; color:var(--sm-text-2); flex:none; margin:0 2px 0 0; }
.smem-root .smem-f-div.smem-sep{ width:1px; height:18px; margin:0 4px; background:var(--sm-line-2); flex:none; }
.smem-root .smem-filters .smem-chip{ padding:3px 10px; font-size:12px; line-height:1.45; border-radius:8px; }
.smem-root .smem-filters .smem-chip-n{ font-size:11px; margin-left:3px; opacity:.68; }
.smem-root .smem-filter-summary{ display:flex; flex-wrap:wrap; align-items:center; gap:5px 6px; margin:0; min-width:0; }
.smem-root .smem-sum-item{ font-size:11.5px; line-height:1.5; padding:1px 4px 1px 8px; border-radius:7px; }
.smem-root .smem-sum-clear{ font-size:12px; }
.smem-root .smem-f-clear-row{ gap:0; }
.smem-root .smem-clear-btn{ min-height:25px; padding:3px 8px; font-size:12px; border-radius:6px; }
.smem-root .smem-filters .smem-btn.smem-btn-xs{ font-size:12px; min-height:25px; padding:3px 8px; border-radius:6px; }

/* ── 内容宽度：列表/时间线全宽；四个设置类页居中 820 ── */
.smem-root > .smem-view.smem-stack{ width:100%; max-width:820px; margin-left:auto; margin-right:auto; box-sizing:border-box; }
.smem-page .smem-root > .smem-view.smem-stack{ gap:12px; }
.smem-root .smem-view.smem-stack > *{ min-width:0; }

/* ── 卡片列表（原型 .list .card）：尺寸本就一致，这里只把动作区改成轻量文字按钮 ── */
.smem-root .smem-list{ display:grid; gap:10px; }
.smem-root .smem-card{ padding:13px 15px 11px; gap:6px; border-radius:10px; }
.smem-root .smem-card-head{ gap:4px 8px; }
.smem-root .smem-card .smem-actions{ gap:2px; }
.smem-root .smem-card .smem-actions .smem-btn{
  background:transparent; border-color:transparent; color:var(--sm-text-2);
  padding:3px 8px; min-height:25px; font-size:12px; font-weight:500; box-shadow:none;
}
.smem-root .smem-card .smem-actions .smem-btn:hover:not(:disabled){ background:var(--sm-surface-2); border-color:transparent; color:var(--sm-text); }
.smem-root .smem-card .smem-actions .smem-btn.smem-btn-primary{ background:var(--sm-primary-bg); color:var(--sm-primary-fg); border-color:var(--sm-primary-bg); font-weight:600; padding-left:10px; padding-right:10px; }
.smem-root .smem-card .smem-actions .smem-btn.smem-btn-primary:hover:not(:disabled){ background:var(--sm-primary-hover); border-color:var(--sm-primary-hover); color:var(--sm-primary-fg); }
.smem-root .smem-card .smem-actions .smem-btn.smem-btn-danger-ghost{ color:var(--sm-red); border-color:transparent; }
.smem-root .smem-card .smem-actions .smem-btn.smem-btn-danger-ghost:hover:not(:disabled){ background:var(--sm-red-soft); border-color:transparent; color:var(--sm-red-bright); }
.smem-root .smem-card .smem-actions .smem-btn.smem-btn-locked{ color:var(--sm-amber); font-weight:600; }
.smem-root .smem-card .smem-actions .smem-btn.smem-btn-locked:hover:not(:disabled){ background:var(--sm-amber-soft); color:var(--sm-amber-text); }
.smem-root .smem-card .smem-actions .smem-btn:first-child:not(.smem-btn-plain):not(.smem-btn-primary):not(.smem-btn-locked){
  border-color:var(--sm-line-card); color:var(--sm-text); background:transparent;
}
.smem-root .smem-card .smem-actions .smem-btn:first-child:not(.smem-btn-plain):not(.smem-btn-primary):not(.smem-btn-locked):hover:not(:disabled){
  background:var(--sm-surface-2); border-color:var(--sm-line-strong);
}
.smem-root .smem-card .smem-actions-sep{ height:15px; margin:0 3px; background:var(--sm-line-2); }

/* ── 模块卡（原型 .mod）：卡头无下边框；状态是紧跟标题的描边 chip ── */
.smem-root .smem-module-card{ gap:10px; padding:15px 16px 14px; }
.smem-root .smem-module-card .smem-modcard-head,
.smem-root .smem-module-card .smem-module-head{ padding-bottom:0; border-bottom:0; margin-bottom:0; }
.smem-root .smem-modcard-head{ gap:6px 9px; }
.smem-root .smem-modcard-title{ font-size:15px; font-weight:600; line-height:1.4; letter-spacing:0; }
.smem-root .smem-modcard-head .smem-modcard-status,
.smem-root .smem-modcard-status{
  margin-left:0; flex:none; font-size:12px; line-height:1.6; font-weight:400; padding:1px 9px;
  color:var(--sm-text-2); background:transparent; border:1px solid var(--sm-line-2); border-radius:7px;
  font-variant-numeric:tabular-nums; white-space:nowrap;
}
.smem-root .smem-modcard-head .smem-switch{ flex:none; }
/* 外部访问：标题在开关之前（其它卡是 开关 → 标题 → 状态） */
.smem-root .smem-external .smem-modcard-head .smem-modcard-title{ order:1; }
.smem-root .smem-external .smem-modcard-head .smem-switch{ order:2; }
.smem-root .smem-external .smem-modcard-head .smem-modcard-status{ order:3; }
.smem-root .smem-external .smem-modcard-head{ gap:6px 10px; }

/* 开关（原型 .sw 38×21，开=蓝，圆点在右） */
.smem-root .smem-switch{ width:38px; height:21px; }

/* ── 自动整理 ── */
.smem-root .smem-autodream-sec{ gap:8px; }
.smem-root .smem-autodream-row{ gap:6px 10px; }
.smem-root .smem-autodream-note{ font-size:12.5px; line-height:1.6; color:var(--sm-text-2); }
/* 自动归档「档位」字段：左标签 + 右分段，说明另起一行（对齐界面定稿） */
.smem-root .smem-archive-mode-row{ gap:4px 8px; }
.smem-root .smem-archive-mode-row .smem-autodream-key{ min-width:0; font-size:12.5px; }
.smem-root .smem-archive-mode-note{ font-size:12px; line-height:1.55; color:var(--sm-text-2); }
.smem-root .smem-status{ font-size:12.5px; color:var(--sm-text-2); }
.smem-root .smem-picks.smem-chips{ padding:2px; border-radius:9px; }
.smem-root .smem-chip.smem-pick{ min-height:28px; padding:4px 11px; font-size:12.5px; }
.smem-root .smem-subtabs{ gap:2px; border-bottom:1px solid var(--sm-line); margin:0; }
.smem-root .smem-subtab{ padding:6px 10px 7px; font-size:13px; }
.smem-root .smem-subtab--on::after{ left:10px; right:10px; }
.smem-root .smem-spark{ margin-top:2px; }

/* ── 库健康：冲突/体检卡与原型 .mod 对齐 ── */
.smem-root .smem-view .smem-tool-panel--full,
.smem-root .smem-view .smem-tool-panel--cap{
  background:var(--sm-surface); border:1px solid var(--sm-line-card); border-radius:10px; box-shadow:var(--sm-shadow-card);
}
.smem-root .smem-view .smem-tool-panel--full{ padding:15px 16px 14px; gap:10px; }
.smem-root .smem-tool-panel--full .smem-tool-head > .smem-btn{ margin-left:auto; }
.smem-root .smem-tool-panel--full .smem-tool-badge{ padding:1px 9px; min-height:0; font-size:12px; line-height:1.6; border-radius:7px; background:transparent; border:1px solid var(--sm-line-2); color:var(--sm-text-2); }
.smem-root .smem-tool-panel--full .smem-tool-badge--bad{ color:var(--sm-amber-text); border-color:var(--sm-amber-line); background:var(--sm-amber-soft); }
.smem-root .smem-tool-panel--full .smem-muted{ font-size:12px; line-height:1.6; }
.smem-root .smem-tool-panel--full .smem-ar-hint{ font-size:12px; line-height:1.6; color:var(--sm-text-3); }
.smem-root .smem-tool-panel--full .smem-tool-head{ gap:6px 9px; align-items:center; flex-wrap:wrap; }
.smem-root .smem-tool-panel--full .smem-tool-title{ font-size:15px; font-weight:600; line-height:1.4; color:var(--sm-text); }
.smem-root .smem-empty--ok{ display:flex; flex-direction:column; align-items:center; justify-content:center; gap:10px; text-align:center; min-height:109px; padding:20px 16px; background:var(--sm-inset-bg); border:1px solid var(--sm-line); border-radius:8px; color:var(--sm-text-body); box-shadow:none; }
.smem-root .smem-empty--ok::before{ content:"✓"; display:flex; align-items:center; justify-content:center; width:40px; height:40px; border-radius:50%; border:1px solid var(--sm-green-line); background:var(--sm-green-soft); color:var(--sm-green); font-size:20px; font-weight:700; line-height:1; }
body[data-ds-dark-theme] .smem-root .smem-empty--ok{ background:var(--sm-inset-bg); border-color:var(--sm-line); color:var(--sm-text-body); }

/* ── 外部访问 ── */
.smem-root .smem-external{ gap:12px; }
.smem-root .smem-external .smem-module-card > .smem-autodream-sec{ gap:8px; }
.smem-root .smem-external .smem-module-card > .smem-autodream-sec ~ .smem-autodream-sec{ border-top:1px solid var(--sm-line); padding-top:11px; margin-top:1px; }
.smem-root .smem-external .smem-autodream-key{ font-size:13px; font-weight:600; line-height:1.55; color:var(--sm-text); }
.smem-root .smem-external .smem-autodream-note{ font-size:12.5px; line-height:1.6; color:var(--sm-text-2); }
.smem-root .smem-external .smem-input{ min-height:33px; padding:6px 10px; font-size:13px; line-height:1.45; }
.smem-root .smem-external .smem-chips{ gap:6px; }
.smem-root .smem-external .smem-chips .smem-chip{ font-family:ui-monospace,SFMono-Regular,Menlo,monospace; font-size:11.5px; padding:3px 10px; }

/* ── 实验性 ── */
.smem-root .smem-decl.smem-lab-head{ padding:13px 16px; gap:3px; border-radius:10px; }
.smem-root .smem-lab-head-title{ font-size:13.5px; }
.smem-root .smem-lab.smem-module-card{ gap:10px; }
.smem-root .smem-lab .smem-num{ width:84px; min-height:33px; padding:6px 10px; text-align:center; font-size:13px; font-variant-numeric:tabular-nums; }
.smem-root .smem-lab .smem-autodream-row{ gap:6px 8px; }
.smem-root .smem-lab .smem-autodream-key{ min-width:96px; color:var(--sm-text-2); }
.smem-root .smem-mmr-slider{ margin-top:-2px; }
.smem-root .smem-mmr-enter-hint{ font-size:12px; line-height:1.5; color:var(--sm-text-3); }

/* ── 底部 Dock（54px 高，单格 45px） ── */
.smem-tabs{ min-height:0; padding:4px 6px calc(4px + env(safe-area-inset-bottom,0px)); gap:2px; }
.smem-page > .smem-tabs{ padding-left:6px; padding-right:6px; }
.smem-tabs .smem-tab{ min-height:45px; padding:5px 2px 4px; gap:3px; border-radius:8px; font-size:12px; }
.smem-tabs .smem-tab::before{ width:16px; height:16px; }
.smem-tabs .smem-tab--on::after{ left:26%; right:26%; border-radius:1px; height:2px; }

/* 窄窗：按原型把列降级（保留全部功能；宽屏规则不动） */
@media (max-width:640px){
  .smem-root .smem-view.smem-stack{ max-width:none; }
  .smem-root .smem-toolbar-actions{ width:100%; }
  .smem-root .smem-search{ flex-basis:160px; }
  .smem-root .smem-filters-label{ width:100%; }
}

/* ── ⑳ 细节修正 ── */
.smem-root .smem-guide .smem-modcard-head .smem-btn{ margin-left:auto; }

/* 时间线（星图）外壳：控件行靠右 · 语义类型 chip 行 · 单行列表 + 底部汇总
   只改外壳与列表排版：WebGL 星野、2D 回退、回放、悬停等行为全部保留原样。 */
.smem-root .smem-starmap{ background:var(--sm-surface); border:1px solid var(--sm-line-card); border-radius:10px; box-shadow:var(--sm-shadow-card); }
.smem-root .smem-starmap .smap-head{ display:flex; align-items:center; gap:6px; flex-wrap:wrap; }
.smem-root .smem-starmap .smap-spacer{ flex:1 1 0; min-width:0; }
.smem-root .smem-starmap .smap-viewtoggle{ display:inline-flex; align-items:center; gap:2px; padding:2px; border-radius:9px; background:var(--sm-segs-bg); border:1px solid var(--sm-segs-line); }
.smem-root .smem-starmap .smap-vt-btn{ display:inline-flex; align-items:center; justify-content:center; min-height:28px; padding:3px 12px; border:1px solid transparent; border-radius:6px; background:transparent; color:var(--sm-text-2); font:inherit; font-size:12.5px; font-weight:500; line-height:1.4; cursor:pointer; box-shadow:none; }
.smem-root .smem-starmap .smap-vt-btn:hover{ color:var(--sm-text); }
.smem-root .smem-starmap .smap-vt-btn.on,
.smem-root .smem-starmap .smap-vt-btn.on:hover{ background:var(--sm-seg-on-bg); border-color:var(--sm-seg-on-bg); color:var(--sm-seg-on-fg); font-weight:600; }
.smem-root .smem-starmap .smap-btn{ display:inline-flex; align-items:center; justify-content:center; gap:4px; min-height:32px; padding:5px 11px; border-radius:8px; border:1px solid var(--sm-secondary-line); background:var(--sm-secondary-bg); color:var(--sm-secondary-fg); font:inherit; font-size:12.5px; font-weight:500; line-height:1.35; cursor:pointer; box-shadow:var(--sm-bevel-btn); }
.smem-root .smem-starmap .smap-btn:hover{ background:var(--sm-secondary-hover); border-color:var(--sm-line-strong); color:var(--sm-text); }
.smem-root .smem-starmap .smap-btn.on,
.smem-root .smem-starmap .smap-btn.on:hover{ background:var(--sm-surface-2); border-color:var(--sm-line-strong); color:var(--sm-text); }
.smem-root .smem-starmap .smap-search{ box-sizing:border-box; height:34px; min-height:34px; padding:6px 10px; border:1px solid var(--sm-input-line); border-radius:8px; background:var(--sm-input-bg); color:var(--sm-text); font:inherit; font-size:12.5px; line-height:1.45; }
.smem-root .smem-starmap .smap-search::placeholder{ color:var(--sm-text-3); }
.smem-root .smem-starmap .smap-search:focus{ outline:none; border-color:var(--sm-accent); box-shadow:0 0 0 3px var(--sm-accent-ring); }
.smem-root .smem-starmap .smap-lg-item{ display:inline-flex; align-items:center; gap:4px; padding:3px 10px; border-radius:8px; border:1px solid var(--sm-chip-line); background:var(--sm-chip-bg); color:var(--sm-text-body); font-size:12px; line-height:1.5; }
.smem-root .smem-starmap:has(.smap-timeline) .smap-card{ display:flex; flex-direction:column; position:relative; }
.smem-root .smem-starmap:has(.smap-timeline) .smap-head{ order:1; padding:12px 14px 4px; }
.smem-root .smem-starmap:has(.smap-timeline) .smap-legend{ order:2; display:flex; flex-wrap:wrap; align-items:center; gap:6px; padding:6px 14px 2px; }
.smem-root .smem-starmap:has(.smap-timeline) .smap-count{ position:absolute; right:16px; bottom:11px; margin:0; font-size:12px; line-height:1.5; color:var(--sm-text-3); text-align:right; pointer-events:none; }
.smem-root .smem-starmap:has(.smap-timeline) .smap-wrap{ order:3; padding:4px 14px 34px; }
.smem-root .smem-starmap:has(.smap-timeline) .smap-timeline{ gap:0; }
.smem-root .smem-starmap:has(.smap-timeline) .smap-tl-item{ display:flex; align-items:center; gap:9px; min-height:40px; padding:8px 4px; border:0; border-bottom:1px solid var(--sm-line); border-radius:0; background:transparent; }
.smem-root .smem-starmap:has(.smap-timeline) .smap-tl-item:hover{ background:var(--sm-surface-hover); border-radius:6px; }
.smem-root .smem-starmap:has(.smap-timeline) .smap-tl-date{ font-size:12px; line-height:1.5; color:var(--sm-text-3); flex:none; min-width:44px; }
.smem-root .smem-starmap:has(.smap-timeline) .smap-tl-title{ font-size:13px; font-weight:600; line-height:1.5; color:var(--sm-text); flex:none; }
.smem-root .smem-starmap:has(.smap-timeline) .smap-tl-desc{ flex:1 1 0; min-width:0; font-size:12.5px; line-height:1.55; color:var(--sm-text-2); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
`
		/**
		 * DSH 原生主题（2026-12-18）：点击「点个★star」时的一把金色星屑（纯装饰）。
		 * · 不改链接行为：document 级捕获阶段监听，不 preventDefault、不 stopPropagation，外链照常打开。
		 * · 粒子是 document.body 下 fixed 定位的临时节点，760ms 后自动移除；不往 React 管理的锚点里塞子节点（避免对账冲突）。
		 * · 幂等 + 热替换安全：handler 存在 window.__smemNativeStarHandler，重挂前先摘旧监听器。
		 * · prefers-reduced-motion: reduce 时不生成任何粒子。
		 */
		function installNativeStarFX() {
			if (typeof window === "undefined" || typeof document === "undefined" || typeof window.addEventListener !== "function") return;
			const prev = window.__smemNativeStarHandler;
			if (typeof prev === "function" && typeof window.removeEventListener === "function") window.removeEventListener("click", prev, true);
			const handler = function (ev) {
				try {
					const target = ev && ev.target;
					const a = target && typeof target.closest === "function" ? target.closest(".smem-star-cta") : null;
					if (!a) return;
					try { if (window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches) return; } catch (e0) { /* noop */ }
					const glyph = a.querySelector ? a.querySelector(".smem-star-glyph") : null;
					const r = glyph && glyph.getBoundingClientRect ? glyph.getBoundingClientRect() : a.getBoundingClientRect();
					const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
					const burst = document.createElement("span");
					burst.className = "smem-star-burst";
					burst.setAttribute("aria-hidden", "true");
					const shots = [[-30, -24, 1], [0, -34, 1.15], [30, -22, .9], [-22, 16, .8], [24, 18, 1], [4, 26, .75], [-2, 0, .6]];
					for (let i = 0; i < shots.length; i++) {
						const dot = document.createElement("i");
						dot.style.setProperty("--dx", shots[i][0] + "px");
						dot.style.setProperty("--dy", shots[i][1] + "px");
						dot.style.setProperty("--ds", String(shots[i][2]));
						dot.style.setProperty("--d", (i * 18) + "ms");
						burst.appendChild(dot);
					}
					burst.style.left = cx + "px";
					burst.style.top = cy + "px";
					if (document.body) document.body.appendChild(burst);
					a.classList.remove("is-popping");
					void a.offsetWidth;
					a.classList.add("is-popping");
					window.setTimeout(function () { try { a.classList.remove("is-popping"); } catch (e1) { /* noop */ } }, 540);
					window.setTimeout(function () { if (burst.parentNode) burst.parentNode.removeChild(burst); }, 760);
				} catch (e) { /* 装饰失败不影响链接 */ }
			};
			window.__smemNativeStarHandler = handler;
			window.addEventListener("click", handler, true);
		}

		/** 注入 DSH 原生主题样式（幂等；在 80-apply 的 settings.css 之后调用，层叠在本插件最后）。 */
		function injectNativeTheme() {
			if (typeof document === "undefined" || typeof document.createElement !== "function") return;
			const tagId = "sage-mem/native-theme.css";
			if (typeof document.querySelector === "function" && document.querySelector('style[data-plugin-css="' + tagId + '"]') !== null) return;
			const tag = document.createElement("style");
			if (tag.dataset) { tag.dataset.plugin = "sage-mem"; tag.dataset.pluginCss = tagId; }
			tag.textContent = NATIVE_THEME_CSS;
			document.head.appendChild(tag);
		}
		/**
		 * 把输入框里的一串标签切成数组。
		 *
		 * 分隔符收半角逗号、全角逗号、顿号三种 —— 中文输入法下这三种都会自然敲出来。
		 * 顺手剥掉 YAML 里有语法含义的字符（[ ] " ' # :），因为标签是按 flow 写法
		 * 落进 frontmatter 的，带着这些字符写进去会让整行解析错位。
		 */
		function parseTagInput(s) {
			return String(s == null ? "" : s)
				.split(/[,，、]+/)
				.map(function (t) { return t.replace(/[\[\]"'#:]/g, "").trim(); })
				.filter(Boolean)
				.slice(0, 20)
				.map(function (t) { return t.slice(0, 40); });
		}

		// ── frontmatter 纯逻辑（顶层自包含普通函数，不碰 React state）─────
		//
		// 重建 frontmatter 会造成字段丢失，三条硬规矩：
		//   1) 绝不「重建」frontmatter —— 就地合并，除 description / type 外每一行
		//      逐字保留。旧版 buildFrontmatter() 只写 name/description/type 三个字段，
		//      保存一次就把 baseline / node_type / originSessionId / updated 全抹掉
		//      （baseline 一丢，「每次会话必读」的记忆从此不再注入）。
		//   2) 类型正则必须锚行首：`  node_type: memory` 里的 `type:` 否则会被先命中，
		//      捕获到 memory → 不在 TYPE_ORDER 里 → 兜底成 reference。
		//   3) 换行必须容忍 CRLF（一次保存就可能变成 \r\n）；回写沿用原文件的
		//      换行风格，从而 LF / CRLF 都能逐字节 round-trip。

		/** 去掉值两侧成对的引号（与 宿主侧 parseFrontmatter 的剥法一致）。 */
		function stripQuotes(v) {
			const s = typeof v === "string" ? v.trim() : "";
			return s.replace(/^["']|["']$/g, "").trim();
		}

		/** 渲染成双引号 YAML 标量：转义反斜杠与双引号（旧版把 " 换成 ' 会改字）。 */
		function yamlQuote(v) {
			return String(v == null ? "" : v).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
		}

		/** 传整篇 content 或只传 fm 文本都能用；以 --- 开头的当整篇拆。 */
		function fmInner(text) {
			const t = typeof text === "string" ? text : "";
			return /^---[ \t]*\r?\n/.test(t) ? splitFrontmatter(t).fm : t;
		}

		/**
		 * 拆 frontmatter。返回 { hasFm, fm, body }：
		 *   fm   = 两条 --- 之间的原始文本（不含定界行）
		 *   body = 定界之后的内容（只吃掉紧跟 --- 的那一个换行，其余原样）
		 * 没有 frontmatter 时 hasFm=false、fm=""、body=整个 content。
		 */
		function splitFrontmatter(content) {
			const text = typeof content === "string" ? content : "";
			const m = text.match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n)?/);
			if (!m) return { hasFm: false, fm: "", body: text };
			return { hasFm: true, fm: m[1], body: text.slice(m[0].length) };
		}

		/**
		 * 识别记忆类型。锚行首（^ + m），**不看 node_type**：
		 *   1) 顶层 `type: X`
		 *   2) metadata 块内的缩进写法 `  type: X`
		 * 优先级与 宿主侧 parseFrontmatter 一致（顶层优先）。找不到返回 ""。
		 */
		function detectType(text) {
			const fm = fmInner(text);
			const top = fm.match(/^type[ \t]*:[ \t]*([^\r\n]*)/m);
			if (top) return stripQuotes(top[1]);
			const nested = fm.match(/^[ \t]+type[ \t]*:[ \t]*([^\r\n]*)/m);
			if (nested) return stripQuotes(nested[1]);
			return "";
		}

		/**
		 * 兜底：读 node_type。个别老文件没有 type 行，node_type 直接就是类型
		 * （例如 project_example.md → project）。
		 * 只由调用方在 detectType 返回空时使用 —— detectType 本身绝不认 node_type。
		 */
		function detectNodeType(text) {
			const fm = fmInner(text);
			const m = fm.match(/^[ \t]*node_type[ \t]*:[ \t]*([^\r\n]*)/m);
			return m ? stripQuotes(m[1]) : "";
		}

		/** 取顶层 description 的值（剥掉成对引号）。 */
		function extractDescription(text) {
			const fm = fmInner(text);
			const m = fm.match(/^description[ \t]*:[ \t]*([^\r\n]*)/m);
			return m ? stripQuotes(m[1]) : "";
		}

		/**
		 * 取顶层 tags 的值。三种写法都认，与 宿主侧 parseTags 保持同一套规则：
		 *   tags: ["a", "b"]       （flow，本插件自己写出去的就是这种）
		 *   tags:\n  - a\n  - b    （block，手写文件常见）
		 *   tags: a, b             （松散逗号串）
		 */
		function detectTags(text) {
			const fm = fmInner(text);
			const flow = fm.match(/^tags[ \t]*:[ \t]*\[([^\]]*)\]/m);
			if (flow) return flow[1].split(",").map(stripQuotes).filter(Boolean);
			const block = fm.match(/^tags[ \t]*:[ \t]*\r?\n((?:[ \t]+-[^\r\n]*\r?\n?)+)/m);
			if (block) {
				return block[1].split(/\r?\n/).map(function (l) {
					return stripQuotes(l.replace(/^[ \t]*-[ \t]*/, ""));
				}).filter(Boolean);
			}
			const inline = fm.match(/^tags[ \t]*:[ \t]*(.+?)[ \t\r]*$/m);
			if (inline && inline[1].trim()) return inline[1].split(",").map(stripQuotes).filter(Boolean);
			return [];
		}

		/** 渲染 tags 成一行 YAML flow（带引号：标签可能含空格或中文标点）。 */
		function renderTags(tags) {
			return "tags: [" + tags.map(function (t) { return '"' + yamlQuote(t) + '"'; }).join(", ") + "]";
		}

		/**
		 * 就地合并 frontmatter，返回新的完整文件内容。
		 * patch = { type, description, addMissingType }
		 *   - description：与原文相同时整行逐字保留；不同时改写该行；原本没有该行才补一行。
		 *   - type：只改写已有的 type 行（顶层优先，其次 metadata 内缩进那一行）并保留原缩进；
		 *     原本没有 type 行时默认一行都不加（不动 node_type-only 的老文件），
		 *     只有 patch.addMissingType === true 才插入（插进 metadata 块或顶层）。
		 *   - 其余所有行（name / baseline / node_type / originSessionId / updated / 任意键）
		 *     逐字保留，顺序不变。
		 * 没有 frontmatter 的文件原样返回（新增文件走 buildFrontmatter）。
		 */
		function mergeFrontmatter(content, patch) {
			const src = typeof content === "string" ? content : "";
			const p = patch || {};
			const parts = splitFrontmatter(src);
			if (!parts.hasFm) return src;

			const oldDesc = extractDescription(parts.fm);
			const oldType = detectType(parts.fm);
			const srcLines = parts.fm.split(/\r?\n/);

			// 目标 type 行的下标：与 detectType 同一优先级（顶层 → 缩进）
			let typeIdx = -1;
			for (let i = 0; i < srcLines.length; i++) {
				if (/^type[ \t]*:/.test(srcLines[i])) { typeIdx = i; break; }
			}
			if (typeIdx < 0) {
				for (let i = 0; i < srcLines.length; i++) {
					if (/^[ \t]+type[ \t]*:/.test(srcLines[i])) { typeIdx = i; break; }
				}
			}

			const wantDesc = typeof p.description === "string" && p.description !== oldDesc;
			const wantType = typeof p.type === "string" && p.type !== "" && p.type !== oldType;
			// tags：只有传了数组才管（undefined = 调用方不关心，一行都不动）；空数组 = 明确要求移除。
			// 相同则整行逐字保留 —— 与 description 一样的规矩，别把用户手写的
			// `tags:\n  - a` block 形式悄悄改写成 flow 形式。
			const wantTags = Array.isArray(p.tags);
			const tagsSame = wantTags && JSON.stringify(detectTags(parts.fm)) === JSON.stringify(p.tags);
			let tagsIdx = -1;
			for (let i = 0; i < srcLines.length; i++) {
				if (/^tags[ \t]*:/.test(srcLines[i])) { tagsIdx = i; break; }
			}
			const out = [];
			let descDone = !wantDesc;
			let typeDone = !wantType || typeIdx < 0;
			let tagsDone = !wantTags || tagsSame;
			let tagsBlockChild = false;
			let metadataAt = -1;
			for (let i = 0; i < srcLines.length; i++) {
				const line = srcLines[i];
				// block 形式 tags 的缩进子行：紧跟在被替换/移除的 tags 行之后，一起处理掉
				if (tagsBlockChild) {
					if (/^[ \t]*-[^\r\n]*$/.test(line)) continue;
					tagsBlockChild = false;
				}
				if (!tagsDone && i === tagsIdx) {
					if (p.tags.length) out.push(renderTags(p.tags));
					tagsDone = true;
					tagsBlockChild = true;
					continue;
				}
				if (/^metadata[ \t]*:/.test(line)) metadataAt = out.length;
				if (!descDone && /^description[ \t]*:/.test(line)) {
					out.push('description: "' + yamlQuote(p.description) + '"');
					descDone = true;
					continue;
				}
				if (!typeDone && i === typeIdx) {
					out.push((line.match(/^[ \t]*/) || [""])[0] + "type: " + p.type);
					typeDone = true;
					continue;
				}
				out.push(line);
			}
			// 原本没有 type 行 → 仅在调用方明确要求时插入
			if (typeIdx < 0 && p.addMissingType === true) {
				if (metadataAt >= 0) {
					let at = metadataAt + 1;
					let indent = "  ";
					for (let i = metadataAt + 1; i < out.length; i++) {
						const mm = out[i].match(/^([ \t]+)\S/);
						if (!mm) break;
						indent = mm[1];
						at = i + 1;
					}
					out.splice(at, 0, indent + "type: " + p.type);
				} else {
					out.push("type: " + p.type);
				}
			}
			// 原本没有 description 行 → 补一行（description 本就在可改范围内）
			if (!descDone) {
				const rendered = 'description: "' + yamlQuote(p.description) + '"';
				let at = -1;
				for (let i = 0; i < out.length; i++) {
					if (/^name[ \t]*:/.test(out[i])) { at = i + 1; break; }
				}
				if (at >= 0) out.splice(at, 0, rendered); else out.unshift(rendered);
			}
			// 原本没有 tags 行 → 只在这次确实要写标签时插一行（空数组不插，避免留下一行空 tags）
			if (wantTags && tagsIdx < 0 && p.tags.length) {
				let at = -1;
				for (let i = 0; i < out.length; i++) {
					if (/^description[ \t]*:/.test(out[i])) { at = i + 1; break; }
				}
				if (at < 0) {
					for (let i = 0; i < out.length; i++) {
						if (/^name[ \t]*:/.test(out[i])) { at = i + 1; break; }
					}
				}
				if (at >= 0) out.splice(at, 0, renderTags(p.tags)); else out.unshift(renderTags(p.tags));
			}

			// 原文件是 CRLF 就照样回写 CRLF（LF 文件回写 \n）——保证逐字节 round-trip。
			// 组件把原文重建成 "---\n" + fm + "\n---\n" + body，所以还要从 fm / body 里看 CRLF。
			const eol = /^---[ \t]*\r\n/.test(src) || parts.fm.indexOf("\r\n") >= 0 || parts.body.indexOf("\r\n") >= 0 ? "\r\n" : "\n";
			return "---" + eol + out.join(eol) + eol + "---" + eol + parts.body;
		}

		/**
		 * 新建记忆的 frontmatter（只用于「添加记忆」或原本没有 frontmatter 的文件；
		 * 编辑已有文件一律走 mergeFrontmatter，绝不重建）。
		 */
		function buildFrontmatter(type, desc, fileName, tags) {
			const slug = String(fileName == null ? "" : fileName).replace(/\.md$/i, "");
			const tagLine = Array.isArray(tags) && tags.length ? "\n" + renderTags(tags) : "";
			return "---\nname: \"" + yamlQuote(slug) + "\"\ndescription: \"" + yamlQuote(desc) + "\"" +
				tagLine + "\nmetadata:\n  node_type: memory\n  type: " + type + "\n---\n\n";
		}

		// ── DSH 原生主题（2026-12-18）：线性小图标（内联 SVG path，全部常量；不引图标库、不用 innerHTML） ──
		// 统一 16 网格、同一线宽与端帽。
		const NATIVE_ICON_PATHS = {
			edit: ["M8 2.6l2.2 2.2-5.2 5.2H5V10H3.4v1.6H5V10l5.2-5.2", "M9.4 3.4l1.4-1.4 2.2 2.2-1.4 1.4"],
			lock: ["M4.6 7.2V5.6a3.4 3.4 0 016.8 0v1.6", "M3.6 7.2h8.8v5.4H3.6z"],
			unlock: ["M4.6 7.2V5.6a3.4 3.4 0 016.4-1.4", "M3.6 7.2h8.8v5.4H3.6z"],
			archive: ["M2.4 3h11.2v3H2.4z", "M3.6 6v6.2a1 1 0 001 1h6.8a1 1 0 001-1V6", "M6.4 9h3.2"],
			trash: ["M3 4.4h10", "M6.2 4.4V2.9h3.6v1.5", "M4.4 4.4l.5 8.3a1 1 0 001 .9h4.2a1 1 0 001-.9l.5-8.3"],
			restore: ["M3.2 8a4.8 4.8 0 104.8-4.8", "M3.4 2.8v3.4h3.4"],
			user: ["M8 7.6a2.5 2.5 0 100-5 2.5 2.5 0 000 5z", "M3 13.2c.6-2.4 2.4-3.7 5-3.7s4.4 1.3 5 3.7"],
			feedback: ["M2.6 3.4h10.8v7.2H7.2L4 13.4v-2.8H2.6z", "M5 6.2h6", "M5 8.3h4"],
			project: ["M2.2 4.6a1 1 0 011-1h2.8l1.3 1.4H13a1 1 0 011 1v6.4a1 1 0 01-1 1H3.2a1 1 0 01-1-1z", "M5 9.2h6"],
			reference: ["M8 4.4C6.6 3.4 4.7 3.3 2.8 3.7v8.1c1.9-.4 3.8-.4 5.2.6 1.4-1 3.3-1 5.2-.6V3.7C11.3 3.3 9.4 3.4 8 4.4z", "M8 4.4v8"],
			special: ["M8 1.9l1.4 3.7 3.7 1.4-3.7 1.4L8 12.1l-1.4-3.7L2.9 7l3.7-1.4z"],
			files: ["M3 4.2h10", "M3 8h10", "M3 11.8h6.5", "M12.4 11.8a1.1 1.1 0 100-.01"],
			folder: ["M2.2 4.6a1 1 0 011-1h2.8l1.3 1.4H13a1 1 0 011 1v6.4a1 1 0 01-1 1H3.2a1 1 0 01-1-1z"],
			refresh: ["M12.6 6.4A5 5 0 004 5.4M3.4 9.6A5 5 0 0012 10.6", "M4 2.8v2.8h2.8M12 13.2V10.4H9.2"],
			tool: ["M2.5 5h5.2", "M11.1 5h2.4", "M9.4 3.2a1.8 1.8 0 100 3.6 1.8 1.8 0 000-3.6z", "M2.5 11h2.4", "M8.3 11h5.2", "M6.6 9.2a1.8 1.8 0 100 3.6 1.8 1.8 0 000-3.6z"],
			shield: ["M8 1.9l5.2 1.9v4c0 3.1-2 5.4-5.2 6.4-3.2-1-5.2-3.3-5.2-6.4V3.8z", "M5.8 8l1.6 1.6 2.9-3.1"],
			alert: ["M8 2.4l6.1 10.8H1.9z", "M8 6.4v3.1", "M8 11.5h.01"],
			info: ["M8 2.2a5.8 5.8 0 100 11.6 5.8 5.8 0 000-11.6z", "M8 7.2v4", "M8 4.7h.01"],
		};
		/** 线性图标：装饰性（aria-hidden），尺寸由 CSS 定。 */
		function NativeIcon(props) {
			const paths = NATIVE_ICON_PATHS[props.name] || [];
			return h("svg", {
				className: "smem-ico" + (props.cls ? " " + props.cls : ""),
				width: props.size || 14, height: props.size || 14, viewBox: "0 0 16 16",
				fill: "none", stroke: "currentColor", strokeWidth: "1.5", strokeLinecap: "round", strokeLinejoin: "round",
				"aria-hidden": "true", focusable: "false",
			}, paths.map(function (d, i) { return h("path", { key: i, d: d }); }));
		}
		/** 类型章 / 类型按钮的图标名（special 无图标时返回 null）。 */
		function nativeKindIcon(kind) {
			return kind === "special" ? null : (NATIVE_ICON_PATHS[kind] ? kind : null);
		}
		/** 把任意 type 归一成 5 个可上色的类型类之一（未知类型回落 special 的中性色）。 */
		function nativeKindClass(typeId) {
			return (typeId === "user" || typeId === "feedback" || typeId === "project" || typeId === "reference") ? typeId : "special";
		}

		function Chip(props) {
			const typeId = props.typeId || null;
			const kids = [];
			if (typeId) kids.push(h("i", { className: "smem-type-dot", key: "dot", "aria-hidden": "true" }));
			kids.push(props.label);
			return h("button", {
				type: "button",
				className: "smem-chip" + (typeId ? " smem-type-chip smem-type-chip-" + nativeKindClass(typeId) : ""),
				"data-on": props.on ? "1" : "0",
				...(typeId ? { "data-v": typeId } : {}),
				onClick: props.onClick,
			}, kids);
		}

		/**
		 * 开关（2.5.0，D39）。两个自动模块的启停用它，**开关是唯一的关闭入口**。
		 *
		 * 为什么不是 `Seg` 的两颗按钮：`Seg` 表达「几个里选一个」，开关表达「开 / 关」。
		 * 后者不用读两边的字就能看出现在的状态，也不会让人以为还有第三个选项。
		 * 语义走 `role="switch"` + `aria-checked`（键盘与读屏都按开关处理），不是样式上的门面。
		 */
		function Switch(props) {
			const on = props.on === true;
			return h("button", {
				type: "button",
				className: "smem-switch",
				"data-on": on ? "1" : "0",
				role: "switch",
				"aria-checked": on ? "true" : "false",
				"aria-label": props.label || "",
				title: props.title || "",
				disabled: props.disabled === true,
				onClick: props.onClick,
			});
		}

		/**
		 * 活动卡片「展开态」的合并（Q16，2.1.21）。
		 *
		 * 为什么是个纯函数：连续点两张卡（或同一帧里点两次）时，事件回调手里那个
		 * `expanded` 可能还是上一帧的快照 —— 拿快照拼新对象会把另一笔改动覆盖掉。
		 * 所以 Section 走**函数式 setState**，把「怎么合并」收敛到这里：
		 * 只翻转目标文件那一条，其余原样保留。测试也直接喂 prev 来验这条语义。
		 */
		function mergeExpanded(prev, file) {
			const next = Object.assign({}, prev);
			next[file] = !(prev && prev[file]);
			return next;
		}

		function Card(props) {
			const item = props.item;
			const meta = TYPE_META[item.type] || TYPE_META.reference;
			const isOpen = !!props.expanded;
			const kindId = TYPE_META[item.type] ? item.type : "reference";
			const kindIco = nativeKindIcon(kindId);
			return h("div", { className: "smem-card", key: item.file, "data-kind": kindId }, [
				h("div", { className: "smem-card-head", key: "head" }, [
					h("span", { className: "smem-badge smem-kb smem-kb-" + kindId, key: "badge", title: t("card.typeTitle", { type: String(item.type) }) }, [kindIco ? h(NativeIcon, { key: "i", name: kindIco, size: 12 }) : null, (meta[0] ? meta[0] + " " : "") + typeLabel(kindId)]),
					h("span", { className: "smem-card-title", key: "title" }, item.file),
					h("span", { className: "smem-muted", key: "size" }, fmtSize(item.size)),
				]),
				(item.tags && item.tags.length)
					? h("div", { className: "smem-taglist", key: "tags" }, item.tags.map(function (t) {
							return h("span", { className: "smem-tag", key: t }, "#" + t);
						}))
					: null,
				item.description
					? h("div", {
							className: "smem-narrative",
							"data-clamp": isOpen ? "0" : "1",
							key: "body",
							onClick: function () { props.onToggle(item.file); },
							title: isOpen ? t("card.collapse") : t("card.expand"),
						}, String(item.description))
					: null,
				h("div", { className: "smem-card-foot", key: "foot" }, [
					h("div", { className: "smem-actions", key: "acts" }, [
						h("button", { type: "button", className: "smem-btn smem-btn-xs", key: "edit", onClick: function () { props.onEdit(item.file); } }, [h(NativeIcon, { key: "i", name: "edit", size: 13 }), t("card.edit")]),
						// 语义分组：左边只放「编辑」（安全、可逆），右边放「锁定 / 归档 / 删除」（对这条记忆的退役/保护决定）。
						h("span", { key: "sep", className: "smem-actions-sep", "aria-hidden": "true" }),
						/**
						 * 锁定排在「编辑」与「归档」之间（用户 2026-10-11 指定）：
						 * 它是「别归档这条」的开关，紧挨着归档才说得通。
						 *
						 * 锁上的记忆**自动与手动都不许归档** —— 候选计算会跳过它，
						 * 手动点归档会被宿主拒绝。图标用 🔒 / 🔓 之外还留着文字，
						 * 因为「锁」在这里是**拒绝归档**，不是「只读」。
						 */
						h("button", {
							type: "button",
							className: "smem-btn smem-btn-xs smem-btn-plain" + (item.locked ? " smem-btn-locked" : ""),
							key: "lock",
							title: item.locked
								? t("card.lockedTitle")
								: t("card.unlockedTitle"),
							disabled: props.busy,
							onClick: function () { props.onToggleLock(item.file, !item.locked); },
						}, [h(NativeIcon, { key: "i", name: item.locked ? "lock" : "unlock", size: 13 }), item.locked ? t("card.locked") : t("card.lock")]),
						// 归档排在「锁定」和「删除」之间：比编辑轻、比删除温和，且随时可逆。
						h("button", {
							type: "button", className: "smem-btn smem-btn-xs smem-btn-plain", key: "arch",
							title: item.locked
								? t("card.archiveLockedTitle")
								: t("card.archiveTitle"),
							disabled: props.busy || item.locked === true,
							onClick: function () { props.onAskArchive(item.file); },
						}, [h(NativeIcon, { key: "i", name: "archive", size: 13 }), t("card.archive")]),
						h("button", { type: "button", className: "smem-btn smem-btn-xs smem-btn-danger-ghost smem-btn-plain", key: "del", onClick: function () { props.onAskDelete(item.file, item.revision); } }, [h(NativeIcon, { key: "i", name: "trash", size: 13 }), t("card.delete")]),
					]),
					// 两个确认框都是**模态**（2.5.0）：DOM 里留在卡片内只是为了「状态跟着这一行走」，
					// 视觉上是全屏一层 —— 列表被滚出视野时，按下去那一刻看到的东西还在眼前。
					props.archiving
						? h(Confirm, {
								key: "ar",
								title: t("card.archiveAsk", { file: item.file }),
								confirmLabel: t("card.confirmArchive"),
								busy: props.busy === true,
								onConfirm: function () { props.onConfirmArchive(item.file); },
								onCancel: props.onCancelArchive,
							}, [
								h("div", { key: "what" }, t("card.archiveWhat", { file: item.file })),
								// 「可留空」必须跟输入框贴在一起、并且独立成行 —— 它是这一块最容易
								// 被误读成「必须填才能按」的地方。
								h("label", { className: "smem-label", key: "lb" }, t("card.archiveReason")),
								h("input", {
									className: "smem-input", key: "in",
									value: props.archiveReason || "",
									placeholder: t("card.archiveReasonPlaceholder"),
									onChange: function (e) { props.onArchiveReason(e.target.value); },
								}),
								h("div", { className: "smem-ar-hint", key: "hint" }, t("card.archiveHint")),
							])
						: null,
					props.deleting
						? h(Confirm, {
								key: "del",
								title: t("card.deleteAsk", { file: item.file }),
								confirmLabel: t("card.confirmDelete"),
								busy: props.busy === true,
								danger: true,
								onConfirm: function () { props.onConfirmDelete(item.file); },
								onCancel: function () { props.onCancelDelete(); },
							}, h("div", { key: "what" }, t("card.deleteHint")))
						: null,
				]),
			]);
		}

		/**
		 * 归档区的一条。与活动卡片共用骨架（类型章 / 标题 / 标签 / 描述），刻意的差异：
		 * 虚线边框 + 整体压灰（退役感）、多一行归档留痕、动作是「编辑 / 恢复 / 彻底删除」。
		 *
		 * ⚠️ 灰的只有**内容**（`.smem-card--archived` 那几条只点标题/类型章/标签/正文的字色）。
		 * 按钮一律保持原样 —— 按钮一灰，用户就以为不能按。
		 *
		 * ⚠️ 编辑走**原样文本**：readArchived 拿到的全文直接进 textarea，保存时原样交回
		 * writeArchived。绝不走活跃记忆那套 buildFrontmatter 重建 —— 重建会吞字段，
		 * 归档文件里还有 archived_at / archived_reason 这种留痕，更动不得。
		 *
		 * 「彻底删除」是 v1.1.0 加的**唯一**一个不可逆入口，所以它走两段式：
		 * 点一下只展开一句「真的删、不能恢复」的确认条，再点「确认彻底删除」才动手。
		 * 归档的承诺（只移不删）没有被它破坏 —— 归档动作仍然一个字节都不删。
		 */
		function ArchivedCard(props) {
			const item = props.item;
			const meta = TYPE_META[item.type] || TYPE_META.reference;
			// 描述与归档理由都可能很长：默认各 clamp（描述 3 行 / 理由 2 行），点一下展开全文。
			const sDescOpen = react.useState(false);
			const descOpen = sDescOpen[0], setDescOpen = sDescOpen[1];
			const akindId = TYPE_META[item.type] ? item.type : "reference";
			const akindIco = nativeKindIcon(akindId);
			return h("div", { className: "smem-card smem-card--archived", key: item.file, "data-kind": akindId }, [
				h("div", { className: "smem-card-head", key: "head" }, [
					h("span", { className: "smem-badge smem-kb smem-kb-" + akindId, key: "badge", title: t("card.typeTitle", { type: String(item.type) }) }, [akindIco ? h(NativeIcon, { key: "i", name: akindIco, size: 12 }) : null, (meta[0] ? meta[0] + " " : "") + typeLabel(akindId)]),
					h("span", { className: "smem-card-title", key: "title" }, item.file),
					h("span", { className: "smem-ar-meta", key: "at", title: t("card.archivedAtTitle") }, t("card.archivedAt", { at: item.archivedAt || t("card.unknownTime") })),
					h("span", { className: "smem-muted", key: "size" }, fmtSize(item.size)),
				]),
				(item.tags && item.tags.length)
					? h("div", { className: "smem-taglist", key: "tags" }, item.tags.map(function (t) {
							return h("span", { className: "smem-tag", key: t }, "#" + t);
						}))
					: null,
				// 描述留在活动卡片里的同一个位置（标签下面），归档留痕块再往下 ——
				// 否则「归档理由」像卡片结尾，后面孤零零一行描述没人认得它是什么。
				item.description
					? h("div", {
							className: "smem-narrative", key: "desc",
							"data-clamp": descOpen ? "0" : "1",
							title: descOpen ? t("card.collapse") : t("card.expand"),
							onClick: function () { setDescOpen(!descOpen); },
						}, String(item.description))
					: null,
				h("div", {
					className: "smem-ar-reason smem-clamp-2" + (descOpen ? " smem-clamp-2--open" : ""),
					key: "why", title: t("card.reason", { reason: item.archivedReason || t("card.noReason") }),
					onClick: function () { setDescOpen(!descOpen); },
				}, t("card.reason", { reason: item.archivedReason || t("card.noReason") })),
				props.editing
					? h("div", { className: "smem-ar-edit", key: "edit" }, [
							h("div", { className: "smem-ar-hint", key: "note" }, t("card.rawEditNote")),
							props.loading
								? h("div", { className: "smem-status", key: "loading" }, t("card.reading"))
								: h("textarea", {
										className: "smem-textarea smem-ar-editor", key: "ta",
										value: props.text || "",
										spellCheck: false,
										onChange: function (e) { props.onText(e.target.value); },
									}),
							h("div", { className: "smem-row", key: "btns" }, [
								h("button", { type: "button", className: "smem-btn smem-btn-primary", key: "save", disabled: props.busy || props.loading, onClick: function () { props.onSave(item.file); } }, props.saving ? t("card.saving") : t("card.save")),
								h("button", { type: "button", className: "smem-btn", key: "cancel", disabled: props.busy, onClick: props.onCancel }, t("card.cancel")),
							]),
						])
					: h("div", { className: "smem-card-foot", key: "foot" },
							h("div", { className: "smem-actions", key: "acts" }, [
								h("button", {
									type: "button", className: "smem-btn smem-btn-xs", key: "edit",
									disabled: props.busy,
									onClick: function () { props.onEdit(item.file); },
								}, [h(NativeIcon, { key: "i", name: "edit", size: 13 }), t("card.edit")]),
h("span", { key: "sep", className: "smem-actions-sep", "aria-hidden": "true" }),
																	h("button", {
									type: "button", className: "smem-btn smem-btn-primary", key: "restore",
									disabled: props.busy,
									onClick: function () { props.onRestore(item.file); },
								}, [h(NativeIcon, { key: "i", name: "restore", size: 13 }), props.restoring ? t("card.restoring") : t("card.restore")]),
								// 放在最后、且用 danger-ghost：它是这张卡上唯一不可逆的动作，
								// 不该跟「恢复」长得一样。
								h("button", {
									type: "button", className: "smem-btn smem-btn-danger-ghost", key: "purge",
									disabled: props.busy,
									title: t("card.purgeTitle"),
									onClick: function () { props.onAskDelete(item.file); },
								}, [h(NativeIcon, { key: "i", name: "trash", size: 13 }), t("card.purge")]),
							])),
				// 彻底删除的确认框：模态（2.5.0），文案一字未改，只是从行内条搬到全屏一层。
				props.deleting
					? h(Confirm, {
							key: "del",
							title: t("card.purgeAsk", { file: item.file }),
							confirmLabel: t("card.confirmPurge"),
							busy: props.busy === true,
							danger: true,
							onConfirm: function () { props.onConfirmDelete(item.file); },
							onCancel: props.onCancelDelete,
						}, [
							h("div", { key: "what" }, t("card.purgeWhat", { file: item.file })),
							h("div", { className: "smem-ar-hint", key: "hint" }, t("card.purgeHint")),
						])
					: null,
			]);
		}

		// ── 自动归档三档的**唯一**一套措辞 ──
		// 文件列表的「归档候选」与自动做梦 tab 的开关都从这里取词：同一件事在两处出现，
		// 用两套说法等于让用户以为它们是两回事。
		const AUTO_ARCHIVE_LABEL = { off: "关闭", report: "只出报告", auto: "满足条件自动跑" };
		const AUTO_ARCHIVE_COST = {
			off: "关闭：一个文件都不动 —— 候选只列在清单里，等你手点。",
			report: "只出报告：候选写进整理报告，一个文件都不动。默认档，最保守。",
			auto: "满足条件自动跑：会真的把候选移进 archive/（只移不删，随时可恢复）；" +
				"若「改动方式」是只出报告，这一档会自动降级成只出报告。",
		};
		const autoArchiveOf = (v) => (v === "off" || v === "auto" ? v : "report");

		/**
		 * 工具面板头部的「收起」按钮：抽屉里开的工具要能一键收回去 ——
		 * 面板不收，列表就还在下面被顶着。
		 */
		const toolClose = (props) => (props.onClose
			? h("button", { type: "button", className: "smem-btn", key: "close", onClick: props.onClose }, "收起")
			: null);

		/**
		 * 「注入调试」面板（1.7.0；2.0.1 起显示有效性抑制明细）。
		 *
		 * 只读：没有「清空 / 重跑」按钮 —— 账是注入链在 `SAGE_MEM_DEBUG=1` 时自动记的，
		 * 人能做的是看，以及点「刷新」再取一次。入口只在开关打开时出现（宿主告诉我们）。
		 *
		 * 每一条记录的口径写在 `lib/recall/injector.js` 的 makeDebug 注释里；这里只负责把
		 * 「为什么这一步没注入」翻译成人话 —— 那是这个面板存在的唯一理由。**尤其是
		 * `empty + deduped`**：每轮多步里它占大多数，不解释就会被当成「插件坏了」。
		 *
		 * 2.0.0 让失效 / 未裁决矛盾的记忆不再进正文。2.0.1 把这两类的**文件名、理由与
		 * 冲突 id** 单列一行：否则「这条记忆不见了」在面板上只能看到它不在 injected 里，
		 * 分不清是没检索到还是被新规则挡住 —— 而那正是 2.0.0 之后最需要解释的一种消失。
		 */
		function RecallDebugPanel(props) {
			const data = props.data || {};
			const recs = Array.isArray(data.records) ? data.records : [];
			const latest = recs.length ? recs[0] : null;
			const pad = (n) => (n < 10 ? "0" + n : String(n));
			function clock(ms) {
				if (typeof ms !== "number") return "";
				const d = new Date(ms);
				return pad(d.getHours()) + ":" + pad(d.getMinutes()) + ":" + pad(d.getSeconds());
			}
			function outcomeText(r) {
				if (!r) return "";
				if (r.outcome === "injected") return "本步注入 " + (Array.isArray(r.injected) ? r.injected.length : 0) + " 条正文";
				if (r.outcome === "card-only") return "正文没进，只发了状态卡";
				// 2.4.3：短路闸门命中 —— 这一步**压根没算**。它的 outcome 也是 empty，
				// 不单独说一句就会跟「算过了但没有可注入的内容」混成同一种读数。
				if (r.gated) return "本步跳过：同题、同目录，未重算";
				return r.deduped ? "同题已注入过，本步去重" : "本步没有可注入的内容";
			}
			function outcomeClass(r) {
				if (!r) return "";
				if (r.outcome === "injected") return " smem-dbg-ok";
				if (r.outcome === "card-only") return " smem-dbg-warn";
				return " smem-dbg-dim";
			}
			function scoreRows(list, emptyText) {
				const arr = Array.isArray(list) ? list : [];
				if (!arr.length) return h("span", { className: "smem-muted", key: "none" }, emptyText || "无");
				return h("div", { className: "smem-dbg-scores", key: "s" }, arr.map(function (x, i) {
					return h("span", { className: "smem-dbg-score", key: String((x && x.file) || i) + "-" + i }, [
						h("span", { className: "smem-dbg-file", key: "f" }, String((x && x.file) || "?")),
						h("span", { className: "smem-dbg-num", key: "n" }, x && typeof x.score === "number" ? String(x.score) : "?"),
					]);
				}));
			}
			const injected = latest && Array.isArray(latest.injected) ? latest.injected : [];
			// 2.0.1：被有效性挡掉的条目。旧记录没有这个字段 → 空数组（面板显示「无」），
			// 不因为多一个可选字段就把老账读崩。
			const validitySuppressed = latest && Array.isArray(latest.validitySuppressed) ? latest.validitySuppressed : [];
			const histogram = recs.slice(1).map(function (r, i) {
				return h("div", { className: "smem-dbg-hist-row", key: "h" + i }, [
					h("span", { className: "smem-dbg-time", key: "t" }, clock(r.at)),
					h("span", { className: "smem-dbg-out" + outcomeClass(r), key: "o" }, outcomeText(r)),
					h("span", { className: "smem-muted", key: "n" }, String(r.chars || 0) + " 字节"),
				]);
			});
			return h("div", { className: "smem-tool-panel smem-tool-panel--cap", key: "recall-debug" }, [
				h("div", { className: "smem-tool-head", key: "head" }, [
					h("span", { className: "smem-tool-title", key: "t" }, "注入调试"),
					h("span", { className: "smem-muted", key: "s" }, "SAGE_MEM_DEBUG=1 · 最近 " + String(recs.length) + " 次"),
					h("button", { type: "button", className: "smem-btn", key: "again", disabled: props.busy, onClick: props.onReload }, props.busy ? "读取中…" : "刷新"),
					toolClose(props),
				]),
				!latest
					? h("div", { className: "smem-empty", key: "empty" }, "开关已开，但还没有一次注入 —— 开一轮对话再回来看。")
					: h("div", { key: "body" }, [
							h("div", { className: "smem-dbg-head", key: "meta" }, [
								h("span", { className: "smem-dbg-time", key: "t" }, clock(latest.at)),
								// 会话 id 前 8 位：真机上的 id 常以 `session-` 开头，直接截 8 位会只剩
								// 前缀（1.7.0 截图里那一行就是 `session-`）。先剥前缀再截，才有辨识度。
								h("span", { className: "smem-dbg-sess", key: "sid" }, String(latest.sessionId || "").replace(/^session-?/, "").slice(0, 8) || "—"),
								h("span", { className: "smem-dbg-out" + outcomeClass(latest), key: "o" }, outcomeText(latest)),
							]),
							h("div", { className: "smem-dbg-query", key: "q" }, "问题：" + (String(latest.query || "").trim() || "（无）")),
							h("div", { className: "smem-muted", key: "stat" },
								"扫了 " + String(latest.scanned || 0) + " 条 · 摘要命中 " + String(latest.hits || 0) +
								" · 正文命中 " + String(Array.isArray(latest.body) ? latest.body.length : 0) +
								" · baseline " + String(latest.baseline || 0)),
							h("div", { className: "smem-dbg-row", key: "sum" }, [h("span", { className: "smem-label", key: "l" }, "摘要得分"), scoreRows(latest.scores)]),
							h("div", { className: "smem-dbg-row", key: "body" }, [h("span", { className: "smem-label", key: "l" }, "正文命中"), scoreRows(latest.body)]),
							h("div", { className: "smem-dbg-row", key: "inj" }, [
								h("span", { className: "smem-label", key: "l" }, "实际注入"),
								injected.length
									? h("span", { className: "smem-dbg-scores", key: "v" }, injected.map(function (f) {
										return h("span", { className: "smem-dbg-file", key: String(f) }, String(f));
									}))
									: h("span", { className: "smem-muted", key: "v" }, "无"),
							]),
							h("div", { className: "smem-muted", key: "bytes" },
								"正文字节 " + String(latest.chars || 0) + "（本代累计 " + String(latest.sessionChars || 0) + "）" +
								" · 状态卡 " + (latest.cardChars ? String(latest.cardChars) + " 字节" : "未发") +
								" · 预算挡掉 " + String(latest.skippedByBudget || 0) + " 条"),
							h("div", { className: "smem-dbg-row", key: "vs" }, [
								h("span", { className: "smem-label", key: "l" }, "有效性抑制"),
								validitySuppressed.length
									? h("span", { className: "smem-dbg-scores", key: "v" }, validitySuppressed.map(function (x, i) {
										const reason = String((x && x.label) || (x && x.reason) || "未知理由");
										const cid = x && x.conflictId ? " · " + String(x.conflictId) : "";
										return h("span", { className: "smem-dbg-score", key: String((x && x.file) || i) + "-" + i }, [
											h("span", { className: "smem-dbg-file", key: "f" }, String((x && x.file) || "?")),
											h("span", { className: "smem-dbg-num", key: "r" }, reason + cid),
										]);
									}))
									: h("span", { className: "smem-muted", key: "v" }, "无"),
							]),
							validitySuppressed.length
								? h("div", { className: "smem-ar-hint", key: "vshint" },
									"被标失效或待裁决矛盾挡掉的记忆不会进正文 —— 这不是检索没命中，是 2.0.0 的有效性规则生效；去「冲突」页签可裁决。")
								: null,
							h("div", { className: "smem-ar-hint", key: "hint" },
								"注入每走一步都会尝试一次；同题同命中集不会重复注入 —— 所以「空」多半是去重生效，不是坏了。"),
							histogram.length
								? h("div", { className: "smem-dbg-hist", key: "hist" }, histogram)
								: null,
						]),
			]);
		}

		/**
		 * 稳定的 remote 引用。
		 *
		 * 起因（issue #3，2026-10-10 外部报告）：面板在**渲染期**取 `ctx.get("remote.x")`，
		 * 又把结果放进 `useEffect` 的依赖数组 —— 而真实宿主里 `ctx.get()` 每次返回一个
		 * **新的包装对象**，于是
		 *   渲染 → effect 重跑 → 6 个 RPC + setState → 再渲染 → …
		 * 滚成无限请求风暴（报告者实测每秒上千次；本机观察到的形态是「组件一直在 setState」）。
		 *
		 * 为什么本机测试一直没抓到：mock 的 `ctx.get` 每次返回**同一个**对象 —— 假的安全。
		 * 测试里现在有 `unstableRemoteRefs` 开关来复现真实行为。
		 *
		 * 同一个 ctx 永远拿到同一个 remote。用 WeakMap 而不是普通 Map：ctx 是长生命周期对象，
		 * WeakMap 不会因为这张缓存把它拖住。
		 */
		const REMOTE_CACHE = new WeakMap();
		function stableRemote(ctx, name) {
			if (!ctx || typeof ctx.get !== "function") return null;
			let byName = REMOTE_CACHE.get(ctx);
			if (!byName) { byName = new Map(); REMOTE_CACHE.set(ctx, byName); }
			if (!byName.has(name)) byName.set(name, ctx.get(name) || null);
			return byName.get(name);
		}

		/**
		 * 「体检」结果面板。
		 *
		 * 只读：这里**不提供任何「顺手修一下」的按钮** —— 修哪条、怎么修由用户决定，
		 * 走列表里那条记忆自己的编辑入口。
		 *
		 * 硬问题与提示**分开渲染**：`archivedLinks` 是提示（归档不是删除，目标还在档案馆里），
		 * 跟问题一样染红会让人去「修」一条本来正确的链接 —— 那正是审计里那条分界线。
		 */
		/**
		 * 「点个★star」—— 面板头部状态行一枚，插件详情页一枚（2.16.0）。
		 *
		 * 沿革：1.0~2.4 是正文里一行居中的「⭐ 顺手留颗 Star，作者能高兴一整天」；
		 * 2.5.0 改成右下角常驻角标（D39）；2.16.0 搬到头部。前两代各自不合用：
		 * 正文那行**像广告**（四个页签底部各一行），角落那枚**没有存在感**
		 * （2026-11-22 原话「角落浮层纯属没有存在感……不烦」）—— 记忆面板是用户
		 * 来干活的地方，角落里一枚小字既不在视野里，也不在他做决定的位置上。
		 *
		 * 现在它是一枚**链接**，不是一次**请求**：常驻在头部状态徽标之后，
		 * 平时只是灰字，hover 才展开那句实话。
		 * 三条别改：**不加数量**（32 这个数告诉人的是「不太火」，社会证明反而是负的）、
		 * **不加关闭**（会说话的东西才需要关闭，一句灰字不需要）、**不弹窗**。
		 *
		 * ⚠️ `star.tip` 的正文是 `作者真的很想要★（真的` —— 左括号后面**故意没有右括号**，
		 * 是作者原话里的活人感，不是笔误。别补 `）`，格式化时也别补。
		 */
		function StarLink() {
			// 把 `★` 从文案里切出来单独染色（中文 `点个★star`、英文 `leave a ★` 都成立）。
			// 为什么不用两三个 i18n 键拼：那句话是**一句话**，拆成「点个」+「star」之后
			// 两种语言的语序会各说各的。这里是**显示层**的切分，不碰文案本身。
			const cta = t("star.cta");
			const at = cta.indexOf("★");
			const parts = at < 0 ? [cta] : [cta.slice(0, at), "★", cta.slice(at + 1)];
			return h("a", {
				className: "smem-star-cta",
				href: "https://github.com/gezi-wen/sage-mem",
				target: "_blank",
				rel: "noreferrer",
				"aria-label": t("star.aria"),
			}, parts.map(function (piece, i) {
				// ⚠️ ★ 的颜色**必须写成行内 style**，不能只靠 `.smem-star-glyph` 那条类规则：
				// 实测（2026-11-22）类规则在面板里会被父级链接的 color 盖住，★ 跟正文一样是灰的，
				// 而"有存在感"全靠这一点琥珀色。行内声明在层叠里最后生效，值仍走同一个主题 token。
				if (at >= 0 && i === 1) {
					return h("span", {
						className: "smem-star-glyph", key: "g", "aria-hidden": "true",
						style: { color: "var(--dsw-alias-state-warn-primary,#d97706)" },
					}, piece);
				}
				if (piece === "") return null;
				return h("span", { key: "p" + i }, piece);
			}).concat([
				h("span", { className: "smem-star-tip", key: "tip", "aria-hidden": "true" }, t("star.tip")),
			]));
		}

		/**
		 * 危险动作的模态确认框（2.5.0，D39）。
		 *
		 * 1.0~2.4 用的是「就地确认条」：在那一行下面展开一条，按钮和列表挤在一起。
		 * 换成模态的两个理由，都是实测出来的：
		 *  ① 就地条与「取消」在同一张列表里，误点路径太短；同一屏出现两条时
		 *     也分不清正在确认哪一条（归档候选面板能同时展开两条）。
		 *  ② 那些动作会改盘上文件，而条子可以被滚出视野 —— 按下去的那一刻
		 *     用户看到的东西必须还在。
		 *
		 * 两条纪律：
		 *  - **两段不能变一段**：模态是第二段，第一段是那颗按钮。永远不合并。
		 *  - **文案来自调用方**：每个动作的后果不一样，这里只提供壳子（问句 + 危险按钮 + 取消）。
		 *
		 * `busy` 时按钮禁用、确认键换成进行中的字样：默认是本文件通用的「保存中…」，
		 * 但调用方原来若有自己那一句（回滚是「回滚中…」、冲突裁决是「处理中…」），
		 * 用 `busyLabel` 传进来 —— 换模态不该把每一处具体的进度措辞压成同一句。
		 *
		 * ⚠️ 它靠 `position:fixed` 铺满视口，所以祖先节点**不能有静态的 transform / filter**
		 * （有的话 `fixed` 会改成相对那个祖先定位，模态就跑进列表里去了）。换页签那条
		 * `smem-enter` 动画带 transform，但只活 220ms、不带 fill，播完就没了 —— 别把确认框
		 * 塞进另一层还在跑动效的容器里就行。
		 */
		function Confirm(props) {
			const busy = props.busy === true;
			return h("div", { className: "smem-modal-host" }, [
				h("div", { className: "smem-modal-scrim", key: "scrim", onClick: busy ? undefined : props.onCancel }),
				h("div", {
					className: "smem-modal", key: "m",
					role: "dialog", "aria-modal": "true",
					"aria-label": props.title || "",
				}, [
					h("div", { className: "smem-modal-title", key: "t" }, props.title),
					h("div", { className: "smem-modal-body", key: "b" }, props.children),
					h("div", { className: "smem-modal-foot", key: "f" }, [
						h("button", { type: "button", className: "smem-btn", key: "c", disabled: busy, onClick: props.onCancel }, t("card.cancel")),
						h("button", {
							type: "button", key: "ok", disabled: busy,
							className: "smem-btn " + (props.danger ? "smem-btn-danger" : "smem-btn-primary"),
							onClick: props.onConfirm,
						}, busy ? (props.busyLabel || t("card.saving")) : props.confirmLabel),
					]),
				]),
			]);
		}

		/**
		 * 一条**不挡操作**的提示条（2.6.0）。
		 *
		 * 为什么不用模态：复制成功是一次「做完了」的回执，不该拦着人继续点 ——
		 * 所以它铺在视口下方中央、容器 `pointer-events:none`（点得穿），只有右上那颗
		 * × 收 `pointer-events:auto`，让用户能手动关掉（`onClose`）。
		 *
		 * 自动消失的计时器由调用方（Section）持有：它才知道「换页签就该收」。
		 */
		function Toast(props) {
			return h("div", { className: "smem-toast", role: "status", "aria-live": "polite" }, [
				h("span", { className: "smem-toast-check", key: "c", "aria-hidden": "true" }, "✓"),
				h("span", { className: "smem-toast-text", key: "t" }, String(props.text == null ? "" : props.text)),
				h("button", {
					type: "button", key: "x", className: "smem-toast-x",
					title: props.closeTitle || "", "aria-label": props.closeTitle || "",
					onClick: props.onClose,
				}, "×"),
			]);
		}

		function AuditPanel(props) {
			const r = props.report || {};
			/**
			 * 独立成 tab 时不套抽屉那层窄框（`--cap` 有 320px 限高）、也不给「收起」按钮 ——
			 * 它不是「暂时摊开的一层」，它就是这一屏。
			 */
			const standalone = props.standalone === true;
			const rows = (list, render) => (list || []).map(function (x, i) {
				return h("div", { className: "smem-audit-row", key: String(x.file || "?") + "-" + i }, render(x));
			});
			const section = (title, list, render) => ((list && list.length)
				? h("div", { className: "smem-audit-sec", key: title }, [
						// 2.32.0：标题用正文色，**只有数字用错误色** —— 整行标红会让一屏里出现五六块红色，
						// 反而看不出哪条更严重（Linear 那条规矩：彩色面积要小，靠字重与位置立层级）。
						h("div", { className: "smem-audit-h smem-audit-h--hard", key: "h" }, [
							title,
							h("span", { className: "smem-audit-n smem-audit-n--hard", key: "n" }, "（" + list.length + "）"),
						]),
						rows(list, render),
					])
				: null);
			const hints = AUDIT_HINTS.map(function (g) {
				const list = (Array.isArray(r[g.field]) ? r[g.field] : []).filter(function (x) { return x && typeof x === "object"; });
				if (!list.length) return null;
				return h("div", { className: "smem-audit-hint", key: "hint-" + g.field }, [
					h("div", { className: "smem-audit-h", key: "h" }, g.title + " · " + list.length + " 条"),
					g.note ? h("div", { className: "smem-ar-hint", key: "n" }, g.note) : null,
					rows(list, g.item),
				]);
			}).filter(Boolean);
			// 分节表（字段 / 标题 / 条目格式）与「复制修复提示词」共用同一份，定义在
			// `client/56-health-prompt.js` 的 `AUDIT_SECTIONS` —— 面板上看到的每一行，
			// 就是提示词里读到的那一行。这里只负责把它渲染成「标题（说明）」。
			const sectionTitle = (s) => (s.sub ? s.title + "（" + s.sub + "）" : s.title);
			return h("div", { className: "smem-tool-panel" + (standalone ? " smem-tool-panel--full" : " smem-tool-panel--cap"), key: "audit" }, [
				h("div", { className: "smem-tool-head", key: "head" }, [
					h("span", { className: "smem-tool-title", key: "t" }, "体检"),
					h("span", { className: "smem-muted", key: "s" },
						"扫了 " + String(r.fileCount == null ? "?" : r.fileCount) + " 个记忆 · 索引 " +
						String(r.indexEntries == null ? "?" : r.indexEntries) + " 条 · 档案馆 " +
						String(r.archivedCount == null ? "?" : r.archivedCount) + " 条"),
					h("span", { className: "smem-tool-badge" + (r.problems ? " smem-tool-badge--bad" : ""), key: "p" },
						r.problems ? ("问题 " + r.problems) : "没有问题"),
					h("button", { type: "button", className: "smem-btn", key: "again", disabled: props.busy, onClick: props.onRun }, props.busy ? "体检中…" : "重新体检"),
					standalone ? null : toolClose(props),
				]),
				r.problems
					? h("div", { key: "secs" }, (function () {
							const secs = AUDIT_SECTIONS.map(function (s) {
								return section(sectionTitle(s), r[s.field], s.item);
							}).filter(Boolean);
							if (secs.length) return secs;
							// 2.14.0：`problems` 有数、分类行却一条都渲染不出来 —— 旧版就是在这种状态下
							// 只亮一颗红徽标、下面留白（`indexConflicts` / `oversize` 都没进分类表）。
							// 分类表补齐之后这条只是兜底：宁可多一行解释，也不要「有问题但看不见」。
							return [h("div", { className: "smem-audit-row", key: "unmapped" },
								"问题 " + r.problems + " 条：本屏分类表还没有对应这一类，先看下面的提示。")];
						})())
					: h("div", { className: "smem-empty smem-empty--ok", key: "ok" },
							"没有发现问题 —— 索引、双链、frontmatter 与行尾都对得上。"),
				hints.length
					? h("div", { key: "hints" }, hints)
					: null,
				h("div", { className: "smem-ar-hint", key: "ro" }, "这里只报告、不修改 —— 要改哪条，用那条记忆自己的编辑入口。"),
			]);
		}

		/**
		 * DSH 原生主题（2026-12-18）：库健康顶部的「健康度圆环 + 三格 KPI」。
		 * 只吃已有数据：体检报告（fileCount / problems / indexEntries / archivedCount）与冲突队列（items[].status === "open"）。
		 * 不新增请求、不改体检/冲突逻辑。健康度公式：100 −（结构问题 + 待裁决冲突）÷（已扫描 + 待裁决冲突）× 100，四舍五入，夹在 0–100。
		 * 没有体检报告时返回 null（不编数）。
		 */
		function NativeHealthSummary(props) {
			const r = props.report;
			if (!r || typeof r !== "object") return null;
			const conf = props.conf;
			const hasConf = conf && Array.isArray(conf.items);
			const openN = hasConf ? conf.items.filter(function (x) { return x && x.status === "open"; }).length : 0;
			const scanned = Number(r.fileCount) || 0;
			const problems = Number(r.problems) || 0;
			const denom = Math.max(1, scanned + openN);
			const score = Math.max(0, Math.min(100, Math.round(100 - (problems + openN) / denom * 100)));
			const warn = openN > 0;
			const C = 2 * Math.PI * 38;
			const off = C * (1 - score / 100);
			const ringAria = warn ? t("hsum.ringAriaWarn", { score: score, count: openN }) : t("hsum.ringAria", { score: score });
			return h("section", { className: "smem-hsum", "aria-label": t("hsum.health") }, [
				h("div", { className: "smem-hsum-ring" + (warn ? " is-warn" : ""), key: "ring", role: "img", title: t("hsum.healthTitle"), "aria-label": ringAria }, [
					h("svg", { key: "svg", width: 88, height: 88, viewBox: "0 0 88 88", "aria-hidden": "true", focusable: "false" }, [
						h("circle", { key: "tr", className: "smem-hsum-track", cx: 44, cy: 44, r: 38 }),
						h("circle", { key: "val", className: "smem-hsum-val", cx: 44, cy: 44, r: 38, style: { strokeDasharray: C.toFixed(2) + " " + C.toFixed(2), strokeDashoffset: off.toFixed(2), "--ring-circ": C.toFixed(2) } }),
					]),
					h("div", { className: "smem-hsum-ring-txt", key: "txt" }, [
						h("b", { key: "b" }, [String(score), h("small", { key: "p" }, "%")]),
						h("span", { key: "s" }, t("hsum.health")),
					]),
				]),
				h("div", { className: "smem-hsum-kpis", key: "kpis" }, [
					h("div", { className: "smem-kpi", key: "scanned" }, [
						h("span", { className: "smem-kpi-lbl", key: "l" }, [h(NativeIcon, { key: "i", name: "files", size: 13 }), t("hsum.scanned")]),
						h("span", { className: "smem-kpi-val", key: "v" }, String(scanned)),
						h("span", { className: "smem-kpi-sub", key: "s" }, t("hsum.indexArchived", { index: r.indexEntries == null ? "?" : r.indexEntries, archived: r.archivedCount == null ? "?" : r.archivedCount })),
					]),
					h("div", { className: "smem-kpi" + (problems > 0 ? " is-warn" : ""), key: "problems" }, [
						h("span", { className: "smem-kpi-lbl", key: "l" }, [h(NativeIcon, { key: "i", name: "shield", size: 13 }), t("hsum.problems")]),
						h("span", { className: "smem-kpi-val", key: "v" }, String(problems)),
						h("span", { className: "smem-kpi-sub", key: "s" }, t("hsum.problemsSub")),
					]),
					h("div", { className: "smem-kpi" + (openN > 0 ? " is-warn" : ""), key: "conflicts" }, [
						h("span", { className: "smem-kpi-lbl", key: "l" }, [h(NativeIcon, { key: "i", name: "alert", size: 13 }), t("hsum.conflicts")]),
						h("span", { className: "smem-kpi-val", key: "v" }, hasConf ? String(openN) : "—"),
						h("span", { className: "smem-kpi-sub", key: "s" }, warn ? t("hsum.conflictsWarn") : t("hsum.conflictsSub")),
					]),
				]),
			]);
		}

		// ── 「冲突」页签（2.0.0 矛盾检测）────────────────────────────────────
		// 只做三件事：看（两份正文对照）、裁（标失效 / 标记已裁决 / 撤销 / 删除记录）、
		// 说清后果（写哪个文件、能不能撤销、失败时的出路在哪）。
		//
		// 状态全部由 Section 持有（与文件列表 / 体检同一套「组件只吃 props」的规矩）：
		// 头部徽标与这一屏数的是同一批记录，两边各存一份就会不同步。
		//
		// 文案里反复写「只标不删」：这是 2.0.0 最容易被误解的一条 —— 标失效不删文件、
		// 不移动、不进 archive/，只是 frontmatter 多一行 invalid_at，随时可撤销。
		const CONFLICT_KIND_KEY = {
			contradiction: "conflict.kind.contradiction",
			stale_version: "conflict.kind.staleVersion",
			external_change: "conflict.kind.externalChange",
			unresolved_merge: "conflict.kind.unresolvedMerge",
		};
		const CONFLICT_STATUS_KEY = {
			open: "conflict.status.open",
			resolved: "conflict.status.resolved",
			dismissed: "conflict.status.dismissed",
		};
		const CONFLICT_DECISION_KEY = {
			invalidate: "conflict.decision.invalidate",
			dismiss: "conflict.decision.dismiss",
			keep_both: "conflict.decision.keepBoth",
		};
		// 失败码 → 出路。**每一条都必须说清下一步**：只写「失败了」等于让用户再点一次
		// 同一颗按钮（D25 修过的正是「点了没反应」这类事故）。
		const CONFLICT_CODE_KEY = {
			invalid: "conflict.code.invalid",
			missing: "conflict.code.missing",
			malformed: "conflict.code.malformed",
			invalid_transition: "conflict.code.invalidTransition",
			stale_version: "conflict.code.staleVersion",
			// 2.1.9（N01）：撤销时发现标记已被后来人重写 —— 不删别人的判断，交给用户比较。
			stale_decision: "conflict.code.staleDecision",
			write_denied: "conflict.code.writeDenied",
			unsupported: "conflict.code.unsupported",
			io_error: "conflict.code.ioError",
		};
		/**
		 * 每份正文默认只显示开头一段。
		 *
		 * 按**字符**截 2048（≈「2 KB」的同量级）：按字节算的话中文只剩六百多字，
		 * 对照两份说法时反而不够看；卡片本身还有 max-height 滚动，不会撑破布局。
		 */
		const CONFLICT_BODY_MAX = 2048;

		function conflictKindLabel(kind) {
			const key = CONFLICT_KIND_KEY[String(kind)];
			return key ? t(key) : String(kind == null ? "" : kind);
		}
		function conflictStatusLabel(status) {
			const key = CONFLICT_STATUS_KEY[String(status)];
			return key ? t(key) : String(status == null ? "" : status);
		}
		function conflictDecisionLabel(decision) {
			const key = CONFLICT_DECISION_KEY[String(decision)];
			return key ? t(key) : String(decision == null ? "" : decision);
		}

		/**
		 * 「冲突」面板（只读列表 + 裁决动作）。
		 *
		 * 能力降级是**逐动作**的：宿主有 list 没 invalidate（版本错配）时，对应按钮必须
		 * 禁用并在同一屏里写明缺哪个接口 —— 不能让用户点了没反应。
		 */
		function ConflictPanel(props) {
			const data = props.data;
			const items = data && Array.isArray(data.items) ? data.items : [];
			const broken = data && Array.isArray(data.broken) ? data.broken : [];
			const ignored = data && Array.isArray(data.ignored) ? data.ignored : [];
			const counts = (data && data.counts) || {};
			const openN = typeof counts.open === "number"
				? counts.open
				: items.filter(function (x) { return x.status === "open"; }).length;
			const totalN = typeof counts.total === "number" ? counts.total : items.length;
			const tools = props.tools || {};
			const bodies = props.bodies || {};
			const expanded = props.expanded || {};
			const confirm = props.confirm || null;
			const busyId = props.busyId || null;
			// `removeRecord` 而不是 `remove`：后者是宿主 RemoteNamespaceService 的保留方法名
			// （声明即让整个 client 插件 activate 失败）。按钮文案的 i18n 键仍是 conflict.action.remove。
			const ACTIONS = ["invalidate", "dismiss", "undo", "removeRecord"];
			const missing = ACTIONS.filter(function (m) { return tools[m] !== true; })
				.map(function (m) { return "conflict." + m; });

			/** 动作按钮：方法不存在时禁用 + title 写明缺什么，绝不留「点了没反应」。 */
			function actBtn(item, action, label, extraClass) {
				const ok = tools[action] === true;
				return h("button", {
					type: "button", key: action,
					className: "smem-btn" + (extraClass || ""),
					disabled: !ok || busyId === item.id,
					title: ok ? undefined : t("conflict.actionMissing", { method: action }),
					onClick: ok ? function () { props.onAsk(item, action); } : undefined,
				}, label);
			}

			function bodyPre(text) {
				const s = typeof text === "string" ? text : "";
				const shown = s.slice(0, CONFLICT_BODY_MAX);
				const more = s.length > CONFLICT_BODY_MAX;
				return h("pre", { className: "smem-conf-pre", key: "pre" }, [
					shown || t("conflict.bodyEmpty"),
					more ? "\n… " + t("conflict.bodyLimit") : null,
				]);
			}

			function renderBodies(item, body) {
				if (!body || body.loading) {
					return [h("div", { className: "smem-status", key: "l" }, t("conflict.bodyLoading"))];
				}
				if (body.error) {
					return [h("div", { className: "smem-err", key: "e" }, "⚠ " + body.error)];
				}
				const rec = body.record || {};
				const contra = item.kind === "contradiction";
				const parts = [
					h("div", { className: "smem-conf-body", key: "in" }, [
						h("div", { className: "smem-conf-label", key: "l" },
							contra ? t("conflict.bodyIncomingContradiction") : t("conflict.bodyIncoming")),
						bodyPre(rec.incoming),
						Array.isArray(body.warnings) && body.warnings.length
							? h("div", { className: "smem-ar-hint", key: "w" },
									t("conflict.warnings", { list: body.warnings.map(String).join("；") }))
							: null,
					]),
					h("div", { className: "smem-conf-body", key: "on" }, [
						h("div", { className: "smem-conf-label", key: "l" },
							contra ? t("conflict.bodyOnDiskContradiction") : t("conflict.bodyOnDisk")),
						bodyPre(rec.onDisk),
					]),
				];
				if (rec.truncated || item.truncated) {
					parts.push(h("div", { className: "smem-conf-warn", key: "tr" }, t("conflict.truncatedHint")));
				}
				return parts;
			}

			/**
			 * 危险动作的两段式确认（照「彻底归档删除」先例：先问，再动手）。
			 *
			 * 2.5.0 起是**模态**（D39）：同一屏能同时展开好几条记录，行内条会让人分不清
			 * 正在确认哪一条；搬到全屏一层之后，「问的是哪条」写在标题上。
			 * 三个动作的后果不同，所以确认键的措辞也各自保留（`busyLabel` 传原来那句
			 * 「处理中…」）。
			 */
			function confirmBlock(item) {
				if (!confirm || confirm.id !== item.id) return null;
				const act = confirm.action;
				const file = confirm.file || item.file;
				const busy = busyId === item.id;
				if (act === "invalidate") {
					return h(Confirm, {
						key: "cf",
						title: t("conflict.invalidateAsk", { file: file }),
						confirmLabel: t("conflict.confirmYesInvalidate"),
						busyLabel: t("conflict.busy"),
						busy: busy,
						danger: true,
						onConfirm: props.onRun,
						onCancel: props.onCancelConfirm,
					}, [
						h("div", { key: "what" }, t("conflict.confirmInvalidate")),
						// 「两句互斥，选哪一边作废」的选择器必须留在确认框里：
						// 它改的正是这一问的宾语，挪到框外就会出现「框里问 A、按钮标 B」。
						item.otherFile
							? h("div", { className: "smem-chips", key: "pick" }, [
									h(Chip, {
										key: "f", label: item.file, on: file === item.file,
										onClick: function () { props.onPickFile(item.file); },
									}),
									h(Chip, {
										key: "o", label: item.otherFile, on: file === item.otherFile,
										onClick: function () { props.onPickFile(item.otherFile); },
									}),
								])
							: null,
						h("div", { className: "smem-ar-hint", key: "hint" }, t("conflict.confirmInvalidateHint")),
					]);
				}
				if (act === "undo") {
					return h(Confirm, {
						key: "cf",
						title: t("conflict.undoAsk", { file: item.invalidatedFile || item.file }),
						confirmLabel: t("conflict.confirmYesUndo"),
						busyLabel: t("conflict.busy"),
						busy: busy,
						onConfirm: props.onRun,
						onCancel: props.onCancelConfirm,
					}, [
						h("div", { key: "what" }, t("conflict.confirmUndo")),
						h("div", { className: "smem-ar-hint", key: "hint" }, t("conflict.confirmUndoHint")),
					]);
				}
				if (act === "removeRecord") {
					return h(Confirm, {
						key: "cf",
						title: t("conflict.removeAsk"),
						confirmLabel: t("conflict.confirmYesRemove"),
						busyLabel: t("conflict.busy"),
						busy: busy,
						danger: true,
						onConfirm: props.onRun,
						onCancel: props.onCancelConfirm,
					}, [
						h("div", { key: "what" }, t("conflict.confirmRemove")),
						h("div", { className: "smem-ar-hint", key: "hint" }, t("conflict.confirmRemoveHint")),
					]);
				}
				return null;
			}

			function renderItem(item) {
				const bodyOpen = expanded[item.id] === true;
				const body = bodies[item.id] || null;
				const openRec = item.status === "open";
				// 撤销只对「当时真的写过文件」的记录有意义：dismiss / keep_both 没写盘，
				// 给一颗「撤销」只会让人以为要撤掉什么，其实没有。
				const canUndo = !openRec && (item.decision === "invalidate" || !!item.invalidatedFile);
				return h("div", { className: "smem-conf-item", key: item.id }, [
					h("div", { className: "smem-conf-head", key: "head" }, [
						h("span", { className: "smem-badge", key: "kind" }, conflictKindLabel(item.kind)),
						h("span", {
							className: "smem-badge" + (openRec ? " smem-conf-status--open" : ""),
							key: "st",
						}, conflictStatusLabel(item.status)),
						h("span", { className: "smem-muted", key: "at" },
							item.at ? t("conflict.time", { at: item.at }) : t("conflict.noTime")),
						item.truncated ? h("span", { className: "smem-conf-warn", key: "tr" }, t("conflict.truncated")) : null,
						h("span", { className: "smem-conf-id", key: "id" }, String(item.id)),
					]),
					h("div", { className: "smem-conf-files", key: "files" }, [
						h("button", {
							type: "button", className: "smem-btn smem-conf-file", key: "f",
							title: t("conflict.openFileTitle"),
							onClick: function () { props.onOpenFile(item.file); },
						}, String(item.file)),
						item.otherFile ? h("span", { className: "smem-conf-arrow", key: "ar" }, "↔") : null,
						item.otherFile
							? h("button", {
									type: "button", className: "smem-btn smem-conf-file", key: "o",
									title: t("conflict.openFileTitle"),
									onClick: function () { props.onOpenFile(item.otherFile); },
								}, String(item.otherFile))
							: null,
					]),
					item.otherFile ? h("div", { className: "smem-ar-hint", key: "pair" }, t("conflict.pairHint")) : null,
					item.note ? h("div", { className: "smem-ar-hint", key: "note" }, t("conflict.note", { note: item.note })) : null,
					item.decision
						? h("div", { className: "smem-ar-hint", key: "dec" },
								t("conflict.decisionLine", { decision: conflictDecisionLabel(item.decision), at: item.decidedAt || "—" }))
						: null,
					item.invalidatedFile
						? h("div", { className: "smem-ar-hint", key: "inv" },
								t("conflict.invalidatedFile", { file: item.invalidatedFile }))
						: null,
					h("div", { className: "smem-conf-acts", key: "bodybar" }, [
						h("button", {
							type: "button", className: "smem-btn", key: "body",
							disabled: tools.read !== true,
							title: tools.read === true ? undefined : t("conflict.actionMissing", { method: "read" }),
							onClick: tools.read === true ? function () { props.onToggleBodies(item); } : undefined,
						}, bodyOpen ? t("conflict.bodiesHide") : t("conflict.bodiesToggle")),
					]),
					bodyOpen ? h("div", { className: "smem-conf-bodies", key: "bodies" }, renderBodies(item, body)) : null,
					confirmBlock(item),
					h("div", { className: "smem-conf-acts", key: "acts" }, [
						openRec ? actBtn(item, "invalidate", t("conflict.action.invalidate"), " smem-btn-danger-ghost") : null,
						openRec ? actBtn(item, "dismiss", t("conflict.action.dismiss")) : null,
						canUndo ? actBtn(item, "undo", t("conflict.action.undo")) : null,
						actBtn(item, "removeRecord", t("conflict.action.remove"), " smem-btn-danger-ghost"),
					]),
				]);
			}

			return h("div", { className: "smem-tool-panel smem-tool-panel--full smem-conf", key: "conflict" }, [
				h("div", { className: "smem-tool-head", key: "head" }, [
					h("span", { className: "smem-tool-title", key: "t" }, t("conflict.title")),
					// 数字只在**真的取到队列**之后才出现：加载中 / 失败时写「0 条」等于撒谎。
					data ? h("span", {
						className: "smem-tool-badge" + (openN > 0 ? " smem-tool-badge--bad" : ""), key: "n",
					}, t("conflict.openCount", { count: openN })) : null,
					data ? h("span", { className: "smem-muted", key: "total" }, t("conflict.totalCount", { count: totalN })) : null,
					h("button", {
						type: "button", className: "smem-btn", key: "re",
						disabled: props.loading || !!busyId, onClick: props.onReload,
					}, props.loading ? t("conflict.refreshing") : t("conflict.refresh")),
				]),
				h("div", { className: "smem-ar-hint", key: "intro" }, t("conflict.intro")),
				props.error ? h("div", { className: "smem-err", key: "err", role: "alert" }, "⚠ " + props.error) : null,
				missing.length
					? h("div", { className: "smem-ar-hint smem-conf-warn", key: "cap" },
							t("conflict.actionMissingHint", { methods: missing.join(" / ") }))
					: null,
				tools.read !== true
					? h("div", { className: "smem-ar-hint smem-conf-warn", key: "readcap" }, t("conflict.readMissingHint"))
					: null,
				props.loading && !data
					? h("div", { className: "smem-empty", key: "loading" }, t("conflict.loading"))
					: null,
				data && items.length === 0
					? h("div", { className: "smem-empty smem-empty--ok", key: "empty" }, t("conflict.empty"))
					: null,
				data && items.length > 0
					? h("div", { className: "smem-conf-list", key: "list" }, items.map(renderItem))
					: null,
				ignored.length
					? h("div", { className: "smem-ar-hint", key: "ign" }, t("conflict.ignored", { count: ignored.length }))
					: null,
				broken.length
					? h("div", { className: "smem-ar-hint smem-conf-warn", key: "brk" }, t("conflict.broken", { count: broken.length }))
					: null,
				h("div", { className: "smem-ar-hint", key: "foot" }, t("conflict.noApply")),
			]);
		}

		/**
		 * 「归档候选」面板。
		 *
		 * 每一条都必须把**为什么建议归档**写出来（`reason` 就是干这个的）——
		 * 只列文件名等于让人凭感觉点。执行前一律过一道确认，逐条与批量都要过。
		 */
		function CandidatePanel(props) {
			const c = props.data || {};
			const cands = Array.isArray(c.candidates) ? c.candidates : [];
			const th = c.thresholds || {};
			const pickedN = cands.filter((x) => props.picked[x.file]).length;
			const mode = autoArchiveOf(c.autoArchive);
			const allPicked = cands.length > 0 && pickedN === cands.length;
			// 2.5.0（D39）：自动归档关掉时，手动「执行归档」一起置灰 —— 开关是唯一的关闭入口，
			// 关掉还说「能手动跑」等于开关只挡住了自动那部分。清单照常可看（要看得先看得见。
			// 想看会被收走哪些，正是决定要不要打开开关的依据）。
			// ⚠️ 这是**界面决定**：宿主侧 `archiveCandidates` 不看 autoArchive，手动归档随时能跑。
			const offNow = mode === "off";
			return h("div", { className: "smem-tool-panel smem-tool-panel--cap", key: "cand" }, [
				h("div", { className: "smem-tool-head", key: "head" }, [
					h("span", { className: "smem-tool-title", key: "t" }, "归档候选"),
					h("span", { className: "smem-muted", key: "s" },
						"自动归档：" + AUTO_ARCHIVE_LABEL[mode] + " · 阈值：项目 " + String(th.project == null ? "?" : th.project) + " 天 / 参考 " +
						String(th.reference == null ? "?" : th.reference) + " 天 / 用户 " +
						String(th.user == null ? "?" : th.user) + " 天"),
					h("span", { className: "smem-tool-badge", key: "n" }, "候选 " + cands.length),
					h("button", { type: "button", className: "smem-btn", key: "again", disabled: props.busy, onClick: props.onLoad }, props.busy ? "刷新中…" : "刷新"),
					toolClose(props),
				]),
				cands.length === 0
					? h("div", { className: "smem-empty", key: "empty" },
							"按当前阈值没有可归档的 —— 要么闲置天数还没到该类型的阈值，要么台账里还没有访问记录。")
					: h("div", { className: "smem-cand-list", key: "list" }, [
							// 2.7.1（Q05 尾巴）：锁表读不出来时**不许装作「都没锁」**。
							// 宿主 2.1.12 起就在 archiveCandidates 的结果里带 lockedUnknown / lockedError，
							// 但那两个字段一直只在日志里 —— 面板照样把整张清单画成「全部未锁定」。
							// 这里如实标出来：自动归档会直接拒绝，手动归档要不要继续由人自己判断。
							c.lockedUnknown === true
								? h("div", { className: "smem-cand-note smem-ad-warn", key: "lockunknown", role: "status" },
										"⚠ 锁表读不出来" + (c.lockedError ? "（" + String(c.lockedError) + "）" : "") +
										"：下面每一条的锁定状态都是「未知」（不是「都没锁」）。自动归档会直接拒绝执行；手动归档前请自己确认。")
								: null,
							h("div", { className: "smem-cand-note", key: "note" },
								"候选只按「多久没被注入过」算。归档 = 移进 archive/（不删），随时可以恢复。"),
							offNow
								? h("div", { className: "smem-modcard-off", key: "off" }, t("archive.note.offStop"))
								: null,
							cands.map((x) => h("div", { className: "smem-cand", key: x.file }, [
								h("label", { className: "smem-cand-main", key: "m" }, [
									h("input", { type: "checkbox", key: "cb", checked: !!props.picked[x.file], onChange: function () { props.onPick(x.file); } }),
									h("span", { className: "smem-card-title", key: "f" }, x.file),
									h("span", { className: "smem-badge", key: "ty" }, TYPE_LABEL[x.type] || x.type || "—"),
									h("span", { className: "smem-muted", key: "d" }, "闲置 " + String(x.days) + " 天 / 阈值 " + String(x.limit) + " 天"),
								]),
								h("div", { className: "smem-cand-reason", key: "why" },
									"为什么建议归档：" + (x.reason || ("闲置 " + String(x.days) + " 天，超过该类型阈值 " + String(x.limit) + " 天"))),
								props.confirm === x.file
									? h(Confirm, {
											key: "cf",
											title: t("card.candAsk", { file: x.file }),
											confirmLabel: t("card.confirmArchive"),
											busy: props.busy === true,
											onConfirm: function () { props.onArchiveOne(x); },
											onCancel: props.onCancelConfirm,
										}, h("div", { key: "why" }, t("card.candAskHint")))
									: h("div", { className: "smem-cand-act", key: "act" },
											h("button", { type: "button", className: "smem-btn", key: "one", disabled: props.busy || offNow, title: offNow ? t("archive.note.offStop") : "", onClick: function () { props.onAskOne(x.file); } }, "归档这一条")),
							])),
						]),
				cands.length
					? h("div", { className: "smem-tool-foot", key: "foot" }, [
							h("button", { type: "button", className: "smem-btn", key: "all", disabled: props.busy, onClick: props.onPickAll }, allPicked ? "全不选" : "全选"),
							h("button", { type: "button", className: "smem-btn smem-btn-primary", key: "go", disabled: props.busy || !pickedN || offNow, title: offNow ? t("archive.note.offStop") : "", onClick: props.onAskPicked }, "执行归档（选中 " + pickedN + " 条）"),
						])
					: null,
				// 批量确认：同一屏里逐条确认也走模态，两者不并存（confirm 一次只持有一个值）。
				props.confirm === "__batch__"
					? h(Confirm, {
							key: "batch",
							title: t("card.candBatchAsk", { count: pickedN }),
							confirmLabel: t("card.confirmArchive"),
							busy: props.busy === true,
							onConfirm: props.onArchivePicked,
							onCancel: props.onCancelConfirm,
						}, h("div", { key: "why" }, t("card.candBatchHint")))
					: null,
			]);
		}

		/**
		 * 保留名（索引 / 流水）的**原样文本**编辑。
		 *
		 * readRaw 拿到的全文直接进 textarea，保存时逐字节交回 writeRaw —— 不解析、不重建。
		 * 这是那次数据事故（表单重建 frontmatter 把 baseline / node_type 抹掉）的解药，
		 * 所以这里刻意不复用上面的记忆表单。
		 */
		function RawPanel(props) {
			const names = Array.isArray(props.reserved) ? props.reserved : [];
			return h("div", { className: "smem-tool-panel", key: "raw" }, [
				h("div", { className: "smem-tool-head", key: "head" }, [
					h("span", { className: "smem-tool-title", key: "t" }, "保留名原样编辑"),
					h("span", { className: "smem-muted", key: "s" },
						"索引与流水这类文件不走记忆表单：读到的全文直接给你，保存时逐字节写回，" +
						"不解析、也不重建 frontmatter（普通记忆才走表单）。"),
				]),
				names.length
					? h("div", { className: "smem-raw-names", key: "names" }, names.map((n) =>
							h("button", {
								type: "button", key: n, className: "smem-chip",
								"data-on": props.name === n ? "1" : "0",
								onClick: function () { props.onOpen(n); },
							}, n)))
					: h("div", { className: "smem-ar-hint", key: "nonames" }, "宿主没给出保留名清单。"),
				props.name
					? h("div", { className: "smem-ar-edit", key: "edit" }, [
							h("div", { className: "smem-ar-hint", key: "n" }, "正在编辑 " + props.name + " —— 保存就是覆盖这一份文件。"),
							props.isNew
								? h("div", { className: "smem-ar-hint smem-ad-warn", key: "new" },
										"⚠ 这个文件还不存在 —— 保存会新建它。")
								: null,
							props.loading
								? h("div", { className: "smem-status", key: "l" }, "读取中…")
								: h("textarea", {
										className: "smem-textarea smem-ar-editor", key: "ta",
										value: props.text || "",
										spellCheck: false,
										onChange: function (e) { props.onText(e.target.value); },
									}),
							h("div", { className: "smem-row", key: "btns" }, [
								h("button", { type: "button", className: "smem-btn smem-btn-primary", key: "save", disabled: props.busy || props.loading, onClick: function () { props.onSave(props.name); } }, props.saving ? "保存中…" : (props.isNew ? "新建并保存" : "保存")),
								h("button", { type: "button", className: "smem-btn", key: "close", disabled: props.busy, onClick: props.onClose }, "关闭"),
							]),
						])
					: h("div", { className: "smem-ar-hint", key: "pick" }, "选一个文件名开始编辑。"),
			]);
		}

		/** 单选按钮组。复用已有的 chip 语言，不另造一套视觉。 */
		function Seg(props) {
			return h("div", { className: "smem-chips smem-picks" }, props.options.map(function (o) {
				return h("button", {
					type: "button",
					key: o.value,
					className: "smem-chip smem-pick",
					"data-on": props.value === o.value ? "1" : "0",
					onClick: function () { if (props.value !== o.value) props.onChange(o.value); },
				}, o.label);
			}));
		}

		/**
		 * 模型路线的编码：`<select>` 的 value ↔ {provider, model}。
		 *
		 * 用 JSON 数组而不是 "provider/model" 拼串 —— provider 名里带斜杠的情况
		 * （比如 openrouter 的 "deepseek/deepseek-chat"）会把分隔符解析弄错。
		 * 空串代表「跟随当前会话默认模型」（值是 ['', '']）。
		 */
		function encodeRoute(provider, model) {
			return JSON.stringify([String(provider == null ? "" : provider), String(model == null ? "" : model)]);
		}
		function decodeRoute(v) {
			try {
				const a = JSON.parse(String(v == null ? "" : v));
				if (Array.isArray(a) && a.length === 2) {
					return { provider: String(a[0] == null ? "" : a[0]), model: String(a[1] == null ? "" : a[1]) };
				}
			} catch (_) {}
			return { provider: "", model: "" };
		}

		// ── i18n pilot: settings.memory ─────────────────────────────────────
		// The `zh` values below are copied verbatim from the strings this shard
		// replaces; they must render byte-identically to the pre-i18n client.
		// The `en` draft is a complete key-for-key translation. Placeholders use
		// the host locale service's own syntax (`{name}`), so a bound `t` and the
		// local fallback below substitute the same way.
		const NS = "settings.memory";

		const ZH = {
			"section.label": "记忆管理",
			"page.back": "返回会话",
			"sidebar.label": "记忆管理",

			"tab.files": "文件列表",
			"tab.star": "时间线",
			"tab.auto": "自动整理",
			"tab.health": "库健康",
			"tab.lab": "实验性",
			"tab.external": "外部访问",
			// ── 2.25.0 外部访问（读侧）──────────────────────────────────
			"ext.title": "外部访问（只读）",
			"ext.switch": "允许本机其他 agent 读取记忆副本",
			"ext.switch.onTitle": "现在开启：白名单内的记忆会被导出成副本，端点对 127.0.0.1 开放",
			"ext.switch.offTitle": "现在关闭：不导出、不开端口（默认）",
			"ext.what1": "开关打开后，白名单内的记忆会被复制到状态目录下的 mirror/ 里，其他 agent 通过 127.0.0.1 上的只读接口读那一份副本。",
			"ext.what2": "接口只有读：没有写入、不给文件路径、拿不到没勾选的条目。主库一个字都不会被它们改到。",
			"ext.status.on": "已开启 · 暴露 {count} 条",
			"ext.poll": "轮询间隔",
			"ext.unit.seconds": "秒",
			"ext.err.poll": "轮询间隔要填 15–600 的整数",
			"ext.notice.poll": "轮询间隔已保存",
			"ext.status.off": "关闭（默认）",
			"ext.prefixes": "按前缀整类开放",
			"ext.prefixesHint": "默认只开 project_ 与 reference_；user_ 与 feedback_ 是「关于我自己」的记忆，默认不给。",
			"ext.find": "按名字搜索并加入",
			"ext.findPlaceholder": "输入文件名或描述片段，回车不用按 —— 边打边筛",
			"ext.findNone": "没有匹配的记忆。",
			"ext.tags": "按标签开放",
			"ext.tagsPlaceholder": "用逗号分隔，例如：记忆系统, 发布",
			"ext.tagsHint": "留空 = 不按标签开放。标签写在记忆的 frontmatter 里。",
			"ext.files": "逐条勾选",
			"ext.filesHint": "勾上就包含、取消就排除；前缀整类开着时，取消勾选会记成「逐条排除」并压过前缀。",
			"ext.filesEmpty": "记忆目录里还没有可导出的条目。",
			"ext.filesReadFailed": "读不到记忆目录：{error}",
			"ext.exposed": "当前实际暴露 {count} 条（以上一轮导出为准）",
			"ext.exposedOff": "外部访问关着 —— 上面的勾选先存着，打开后才按它导出。",
			"ext.port": "端点端口",
			"ext.endpointLabel": "只读端点：",
			"ext.endpoint.on": "在听 {url}",
			"ext.endpoint.off": "未启动",
			"ext.endpoint.readFailed": "读不到状态：{error}",
			"ext.guide.copy": "复制接入片段",
			"ext.guide.copied": "已复制 —— 贴进 CLAUDE.md / AGENTS.md / .cursorrules 即可",
			"ext.guide.body": "## 记忆库（sage-mem）`n`n本机有一个**只读**的记忆库端点：`http://127.0.0.1:{port}/mcp`（MCP 协议）。四个工具：`memory_list` / `memory_search` / `memory_read` / `memory_submit`。`n`n**什么时候用**：`n- 开工前先 `memory_list`，看有哪些已知的项目记忆；`n- 用户提到项目名、模块名或历史决定时，先 `memory_search` 这个词 —— 库里可能已经有当初为什么那样定的记录；`n- 结论落定后再 `memory_submit`；不要提交过程流水与未确认的猜测。`n`n引用时带 name（如 `project_xxx.md`），不要假设文件路径 —— 端点不提供路径。",
			"ext.endpoint.error": "起不来：{error}",
			"ext.lastExport": "最近一轮：{time} · 写 {written} / 未变 {unchanged} / 删 {deleted}",
			"ext.lastExport.never": "最近一轮：还没有导出过",
			"ext.dir": "副本目录：{dir}",
			"ext.notice.on": "已开启：下一轮导出最多 10 秒后开始，端点随即就绪",
			"ext.notice.off": "已关闭，端点已停",
			"ext.notice.prefix": "前缀白名单已更新",
			"ext.notice.file": "逐条名单已更新",
			"ext.notice.port": "端口已保存（端点已按新端口重启）",
			"ext.notice.saved": "已保存",
			"ext.err.noSettings": "宿主侧还没有外部访问接口（插件版本较旧）",
			"ext.err.rejected": "保存被拒绝",
			"ext.err.port": "端口要填 1024–65535 的整数",
			// ── 2.26.0 外部来件（写侧）──────────────────────────────────
			"ext.intake.title": "外部来件",
			"ext.intake.pending": "待处理 {count} 条",
			"ext.intake.what1": "别的 agent 提交过来的记忆与修改建议会先落在这里，插件**不会**自动写进主库。",
			"ext.intake.what2": "「新条目」可以批准落库（排他创建，不覆盖同名）；「修改建议」只给一段建议，要你复制过去手工并入 —— 半成品直接写会毁掉目标文件。",
			"ext.intake.empty": "现在没有待处理的来件。",
			"ext.intake.approve": "批准并写入",
			"ext.intake.reject": "拒绝",
			"ext.intake.rejectReason": "在面板里拒绝",
			"ext.intake.copySuggestion": "复制建议",
			"ext.intake.kind.new": "新条目",
			"ext.intake.kind.patch": "修改建议",
			"ext.intake.action.create": "可批准",
			"ext.intake.action.conflict": "同名冲突",
			"ext.intake.action.manual": "需人工",
			"ext.intake.action.reject": "不建议收",
			"ext.intake.notice.approved": "已写入 {file}",
			"ext.intake.notice.rejected": "已拒绝（原件留在 rejected/ 里）",
			"ext.intake.notice.copied": "建议已复制，去目标文件里粘上",
			"ext.intake.reports.show": "最近报告 {count} 份",
			"ext.intake.reports.hide": "收起报告",
			"ext.intake.err.noRemote": "宿主侧还没有外部来件接口（插件版本较旧）",
			"ext.intake.err.rejected": "处理被拒绝",
			"ext.intake.err.noClipboard": "剪贴板不可用，请手动复制",
			// ── 3.0.0 跨设备差异（第 4 步的裁决 UI）─────────────────────
			// 只描述「跨设备同步」这一类记录。措辞里不出现「冲突」二字是有意的：
			// 这一屏列的是**同一份记忆在两台机器上各长出一版**，不是逻辑矛盾。
			"ext.sync.title": "跨设备差异",
			"ext.sync.count": "{count} 条待裁决",
			"ext.sync.countNone": "无待裁决",
			"ext.sync.empty": "没有待裁决的跨设备差异",
			"ext.sync.what": "跨设备同步撞车的地方：两边都改过同一个文件，或者各自新建了同名的一个。这里只列这一种记录 —— 自动整理造出来的、以及没有来源标记的老记录都不在这张卡里。",
			"ext.sync.refresh": "刷新",
			"ext.sync.path": "远端路径：{path}",
			"ext.sync.truncated": "记录里的正文被截断过，对比看到的是留下来的那一段",
			"ext.sync.diffOn": "逐行对比",
			"ext.sync.diffOff": "收起对比",
			"ext.sync.diffReading": "正在取两份正文…",
			"ext.sync.diffLines": "本地 {a} 行 · 远端 {b} 行",
			"ext.sync.diffAll": "展开全部",
			"ext.sync.diffFold": "只看差异",
			"ext.sync.skip": "…（跳过 {count} 行）",
			"ext.sync.same": "两份逐行相同（差别在元数据或行尾，不在正文）",
			"ext.sync.tooBig": "两份各 {a} / {b} 行，太大不做逐行对比；用 read_memory 分别看",
			"ext.sync.side.local": "本地",
			"ext.sync.side.remote": "远端",
			"ext.sync.local": "留本地",
			"ext.sync.remote": "留远端",
			"ext.sync.manual": "手工合并",
			"ext.sync.busy": "处理中…",
			"ext.sync.confirm.localTitle": "用本地这一版覆盖远端？",
			"ext.sync.confirm.localBody": "远端那份会被覆盖，改不回来；本地这一版不受影响。裁决后这条记录标成已裁决。",
			"ext.sync.confirm.remoteTitle": "用远端这一版覆盖本地？",
			"ext.sync.confirm.remoteBody": "本地那份会被覆盖，改不回来；这一版的正文还留在这条记录里，需要时能对照。裁决后这条记录标成已裁决。",
			"ext.sync.confirm.yes": "覆盖并裁决",
			"ext.sync.notice.local": "已把本地这一版推到远端，记录标成已裁决",
			"ext.sync.notice.remote": "已把远端这一版写回本地，记录标成已裁决",
			"ext.sync.notice.manual": "已标记，去改文件；改完跑一次检查",
			"ext.sync.err.list": "读不到冲突队列：{code} {error}",
			"ext.sync.err.read": "读不到这条记录：{code} {error}",
			"ext.sync.err.act": "裁决没有完成：{code} {error}",
			"ext.sync.err.base": "文件已经写成，但基线没更新：{error}（下次检查会把同一个冲突再造一次）",
			"ext.sync.err.noAct": "这个宿主没有 applyResolution（升级宿主后再试）",
			// ── 3.1.0 跨设备同步（第 5 步的「先跑一次」）─────────────────────
			// 与上面那一组分开命名是有意的：上面 `ext.sync.*` 回答「对不上时听谁的」，
			// 这一组回答「怎么让两台机器对上」。两组键逐个都有人用（client-exec-test 查死键）。
			"ext.syncPanel.title": "跨设备同步",
			"ext.syncPanel.what": "两台机器共用一份记忆：先「检查」看清楚差在哪，再决定「拉取」（把远端那份搬回来）或「推送」（把本地这份推上去）。拉取与推送都先预演、后执行，真要写盘之前还会再问你一次。",
			"ext.syncPanel.host": "远端主机",
			"ext.syncPanel.hostPlaceholder": "SSH 别名，例如 my-server",
			"ext.syncPanel.hostHint": "填 ~/.ssh/config 里的 Host 名，或点下面的设备自动填入；改完离开输入框就存。",
			"ext.syncPanel.devices": "看看有哪些设备",
			"ext.syncPanel.devicesNone": "Tailscale 里没有别的设备",
			"ext.syncPanel.devicesUnavailable": "没检测到 Tailscale，手打 SSH 别名即可",
			"ext.syncPanel.devicesFailed": "读不到设备列表：{code} {error}",
			"ext.syncPanel.deviceOnline": "在线",
			"ext.syncPanel.deviceOffline": "离线",
			"ext.syncPanel.remotePath": "远端记忆目录",
			"ext.syncPanel.remotePathPlaceholder": "~/sage-mem/memory",
			"ext.syncPanel.pathHint": "那台机器上记忆目录的位置（~ 也行）；两边同名文件才算同一份记忆。",
			"ext.syncPanel.saved": "已保存",
			"ext.syncPanel.check": "检查",
			"ext.syncPanel.pull": "拉取",
			"ext.syncPanel.push": "推送",
			"ext.syncPanel.pullApply": "执行拉取",
			"ext.syncPanel.pushApply": "执行推送",
			"ext.syncPanel.actionsHint": "拉取 / 推送先预演：报告出来之后那颗按钮才变成「执行…」，点它还会再问一次。检查只跑只读的 ssh，一个字节都不写。",
			"ext.syncPanel.status.idle": "还没跑过",
			"ext.syncPanel.status.staged": "预演完成 · 待执行{action}",
			"ext.syncPanel.status.done": "上次：{action}",
			"ext.syncPanel.busy.check": "检查中…（要跑几条 ssh，慢链路十几秒很正常）",
			"ext.syncPanel.busy.pull": "正在预演拉取…",
			"ext.syncPanel.busy.push": "正在预演推送…",
			"ext.syncPanel.busy.apply": "正在写盘…",
			"ext.syncPanel.busy.devices": "正在问 Tailscale…",
			"ext.syncPanel.busy.save": "保存中…",
			"ext.syncPanel.empty": "还没有结果 —— 先点「检查」看一眼差在哪",
			"ext.syncPanel.report.title": "结果",
			"ext.syncPanel.report.preview": "预演（一个字节都没写）",
			"ext.syncPanel.report.applied": "已执行（写盘了）",
			"ext.syncPanel.report.empty": "这次没有正文报告（看下面那句结论）",
			"ext.syncPanel.confirm.pullTitle": "用远端那一版覆盖本地？",
			"ext.syncPanel.confirm.pullBody": "本地改过的文件会换成远端那份，改不回来；旧版会先进备份。预演报告就在上面。",
			"ext.syncPanel.confirm.pushTitle": "把本地这一版推到远端？",
			"ext.syncPanel.confirm.pushBody": "远端同名文件会换成本地这份，改不回来；旧版会先进备份。预演报告就在上面。",
			"ext.syncPanel.confirm.yes": "确认并执行",
			"ext.syncPanel.confirm.busy": "执行中…",
			"ext.syncPanel.gate.title": "首次向这台设备推送",
			"ext.syncPanel.gate.body": "远端库属于 {who}。确认它就是你自己的库，再继续。",
			"ext.syncPanel.gate.noDevice": "一台还没登记过的设备",
			"ext.syncPanel.gate.yes": "确认并推送",
			"ext.syncPanel.gate.cancel": "先不推",
			"ext.syncPanel.failed": "这一步没走通：{code} {error}",
			"ext.syncPanel.notice.check": "检查完了，差异在下面的报告里",
			"ext.syncPanel.notice.preview": "预演完了 —— 看着没问题，再点「执行…」",
			"ext.syncPanel.notice.pull": "拉取执行完了，报告在下面",
			"ext.syncPanel.notice.push": "推送执行完了，报告在下面",
			"ext.syncPanel.err.noRemote": "这个宿主还没有跨设备同步接口（重启 DSH 后再试）",
			"ext.syncPanel.err.noSettings": "宿主没有提供设置接口（版本偏旧）",
			"lab.title": "MMR 去重（实验性）",
			"lab.switch": "启用 MMR 去重",
			"lab.switch.onTitle": "现在开启：注入时优先让不同主题的记忆占名额",
			"lab.switch.offTitle": "现在关闭：注入完全按相关度排（与 2.8.0 一致）",
			"lab.what1": "注入名额只有几条，而相关度排序会让同一件事的多份记忆把名额占满。MMR 在挑每一条之前，先扣掉它与已挑中那些的相似度，于是「相关但不同」的记忆也能进来。",
			"lab.what2": "它只改「挑哪几条」：不改相关度打分、不改文件、不改记忆内容；候选不够名额时原样返回。",
			"lab.strength": "去重强度",
			"lab.unit": "%",
			"lab.hint.strength": "50–90 之间比较合适：数值越高越接近原始排序，越低越激进地避开重复。默认 70。",
			"lab.note.restart": "当前生效 {active}%、待生效 {pending}%；改完需重启 DSH（记忆内容不受影响）。",
			"lab.status.on": "已开 · {value}%",
			"lab.status.off": "关闭（默认）",
			"lab.action.save": "保存",
			"lab.action.saving": "保存中…",
			"lab.notice.on": "已开启（{value}%），重启 DSH 后生效",
			"lab.notice.off": "已关闭，重启 DSH 后恢复「完全按相关度排序」",
			"lab.notice.strengthOn": "已设为 {value}%，重启 DSH 后生效",
			"lab.err.noSettings": "宿主没有提供设置接口（版本偏旧）",
			"lab.err.rejected": "保存被拒绝",
			"lab.err.integer": "去重强度要填 0–100 的整数",
			"lab.err.range": "去重强度超出 0–100",
			"lab.declare.title": "实验性功能 —— 请按需开关",
			"lab.declare.forget": "若出现失忆（该出现的记忆没出现），请先关掉这一页的开关；重启后即恢复原来的行为。",
			"lab.declare.feedback": "作者希望看到 issue 或 PR 反馈：把你遇到的问句、少了哪条记忆贴上去就够。",
			"lab.declare.default": "默认关闭；开关只影响「下一次注入挑哪几条」，不碰任何记忆文件。",
			"type.user": "用户",
			"type.feedback": "反馈",
			"type.project": "项目",
			"type.reference": "参考",
			"type.special": "特殊",

			"header.dirReadable": "memory 目录可读",
			"header.dirUnreadable": "memory 目录不可读",
			"header.dirTitle": "{state} · {tab}",
			"header.counts": "活动中 {active} · 已归档 {archived}",
			"header.countsFiltered": "筛出 {shown} / {total} · 活动中 {active} · 已归档 {archived}",
			"header.auditSwitch": "切到体检看是哪几条",
			"header.auditClean": "体检没有发现问题",
			"header.auditRun": "跑一次体检（只读）",
			"header.auditProblems": "体检 {count} 个问题",
			"header.auditPass": "体检 通过",
			"header.auditNotRun": "体检 · 未跑",
			"header.restartTitle": "有改动要重启 DSH 才生效",
			"header.restartPending": "待重启生效",
			"header.restartPendingCount": "{count} 项待重启生效",
			"header.openFolderTitle": "在系统文件管理器里打开记忆目录",
			"header.openFolder": "打开记忆文件夹",
			"header.refresh": "刷新",
			"action.add": "+ 添加记忆",

			"form.addTitle": "添加记忆",
			"form.editTitle": "编辑 {file}",
			"form.type": "类型：",
			"form.fileName": "文件名（.md，留空自动 {type}_note.md）",
			"form.fileNamePlaceholder": "例如 project_example.md",
			"form.desc": "描述（写进 frontmatter，检索与列表都靠它）",
			"form.descPlaceholder": "一句话说清这条记忆是什么",
			"form.tags": "自定义标签（可选，逗号分隔；会写进 frontmatter 的 tags，列表页可按它筛）",
			"form.tagsPlaceholder": "用逗号分隔，例如：部署, 笔记, dsh",
			"form.body": "正文（可选，frontmatter 自动生成）",
			"form.bodyPlaceholder": "要长期记住的细节",

			"update.found": "发现新版本 v{latest}（当前 v{current}）",
			"update.notes": "看更新内容",
			"update.dismissTitle": "这次不看了（下次进面板还会提示）",

			"toolbar.search": "搜索文件名 / 描述 / 类型 / 标签…",
			"tools.button": "工具 ▾",
			"tools.title": "归档候选 / 保留名编辑",
			"tools.titleDebug": "归档候选 / 保留名编辑 / 注入调试",
			"tools.candidates": "归档候选",
			"tools.candidatesCount": "{count} 条",
			"tools.candidatesEmpty": "未取",
			"tools.raw": "保留名编辑",
			"tools.rawCount": "{count} 个",
			"tools.debug": "注入调试",
			"tools.debugCount": "{count} 次",

			"filter.sumStatus": "状态：{value}",
			"filter.sumType": "类型：{value}",
			"filter.sumTag": "标签：#{value}",
			"filter.sumQuery": "搜索：{value}",
			"filter.clearAll": "清除全部",
			"filter.statusLabel": "状态",
			"filter.all": "全部",
			"filter.allTitle": "活动与已归档一起看（归档条走灰色）",
			"filter.active": "活动中",
			"filter.activeTitle": "正在参与检索与星图的记忆",
			"filter.archived": "已归档",
			"filter.archivedTitle": "已收进档案馆：不参与检索与星图，可编辑 / 恢复",
			"filter.typeLabel": "类型",
			"filter.tags": "标签",
			"filter.collapseTags": "收起标签",
			"filter.moreTagsTitle": "还有一些标签没显示",
			"filter.moreTags": "更多标签 ({count})",
			"filter.clear": "清除筛选",
			"filter.remove": "撤掉这项筛选",

			"files.emptyTitle": "还没有记忆文件。对话中值得记住的事会写到这里，也可以手动写入。",
			"files.skeletonTitle": "写入一份 MEMORY.md 索引骨架（已有索引不会覆盖）",
			"files.skeleton": "建立索引骨架",
			"files.archiveEmpty": "档案馆是空的 —— 在活动记忆那张卡上点「归档」，它就会收到这里。",
			"files.backToFiles": "回文件列表",
			"files.activeEmpty": "活动记忆是空的 —— 状态筛到「已归档」还能捞出 {count} 条。",
			"files.goArchived": "切到已归档",
			"files.noMatch": "没有符合搜索或筛选条件的文件。",
			"files.archiveIntro": "档案馆里的记忆不参与检索与星图，原文仍在记忆目录的 archive/ 下 —— 恢复后它就回到活动列表；「编辑」是原样文本编辑，改完存回同一份文件；「彻底删除」会真的从 archive/ 里删掉它（不可恢复，删除前还要再确认一次）。",

			"card.typeTitle": "类型 {type}",
			"card.collapse": "点击收起",
			"card.expand": "点击展开全文",
			"card.archiveAsk": "归档「{file}」？",
			"card.archiveWhat": "把「{file}」收进档案馆：它不再参与检索与星图，文件移进 archive/，随时可以恢复。",
			"card.archiveReason": "归档理由（可留空）",
			"card.archiveReasonPlaceholder": "例如：结论已被 project_beta 取代",
			"card.archiveHint": "写下当时的判断，以后翻到它时就知道这条还值不值得捞回来。",
			"card.confirmArchive": "确认归档",
			"card.cancel": "取消",
			"card.confirmDelete": "确认删除",
			"card.edit": "编辑",
			"card.lockedTitle": "已锁定：自动归档不会选它，手动归档也会被拒绝。点一下解锁",
			"card.unlockedTitle": "锁定这条记忆：自动与手动归档都不再动它（重要的人设 / 偏好建议锁上）",
			"card.locked": "已锁定",
			"card.lock": "锁定",
			"card.archiveLockedTitle": "这条已锁定，归档会被拒绝（先解锁）",
			"card.archiveTitle": "收进档案馆：不再参与检索与星图，随时可以恢复",
			"card.archive": "归档",
			"card.delete": "删除",
			"card.deleteAsk": "删除「{file}」？",
			"card.deleteHint": "删除是直接把文件从记忆目录里拿掉，不进档案馆 —— 没有撤销，也没有回收站。",
			"card.archivedAtTitle": "归档时间",
			"card.archivedAt": "已归档 {at}",
			"card.unknownTime": "（时间未知）",
			"card.reason": "归档理由：{reason}",
			"card.noReason": "（没写）",
			"card.rawEditNote": "原样文本编辑：下面就是这份文件的全文（含 frontmatter 与归档留痕），保存时原样写回，不会被重新生成。",
			"card.reading": "读取中…",
			"card.saving": "保存中…",
			"card.save": "保存",
			"card.purgeAsk": "彻底删除「{file}」？",
			"card.purgeWhat": "彻底删除「{file}」：它会从 archive/ 里被真的删掉，不能恢复。要保留它就先点「恢复」，把它放回活动记忆。",
			"card.purgeHint": "这一步之后没有任何界面能把内容找回来 —— 只剩你自己在磁盘上留过备份。",
			"card.confirmPurge": "确认彻底删除",
			"card.candAsk": "把「{file}」移进档案馆？",
			"card.candAskHint": "它不再参与检索与星图，文件移进 archive/，随时可以恢复。",
			"card.candBatchAsk": "把选中的 {count} 条一起移进档案馆？",
			"card.candBatchHint": "归档 = 移进 archive/（不删），随时可以恢复。",
			"card.restoring": "恢复中…",
			"card.restore": "恢复",
			"card.purgeTitle": "从 archive/ 里彻底删掉，不可恢复（要留就先恢复）",
			"card.purge": "彻底删除",

			"star.cta": "点个★star",
			// ⚠️ 左括号后面**故意没有右括号**（作者原话的活人感，2026-11-22）。别补「）」。
			"star.tip": "作者真的很想要★（真的",
			"star.aria": "在 GitHub 上给 gezi-wen/sage-mem 点一颗星",

			"entry.title": "界面入口",
			"entry.subtitle": "控制「记忆管理」在界面中的入口。至少保留一个。",
			"entry.opt.both": "两个都显示",
			"entry.opt.sidebar": "只显示侧栏",
			"entry.opt.settings": "只显示设置页",
			"entry.note": "改动立即生效，不需要重启。",
			"entry.sidebarUnsupported": "当前宿主不支持侧栏入口。",
			"entry.degraded": "当前宿主不支持侧栏入口，已临时按「只显示设置页」显示。",
			"entry.legacyHost": "宿主模块还是旧版本，重启 DSH 后可选「只显示侧栏」。",
			"entry.sidebarHidesSlot": "选这一档后，第三方通过「记忆星图」子槽注入的视图也会一起藏掉 —— 那一块挂在设置页上。",
			"entry.notice.saved": "界面入口已更新",
			"entry.err.noSetSettings": "宿主侧还没有 setSettings 接口（插件版本较旧）",
			"entry.err.saveFailed": "保存失败（未知原因）",

			"error.remote": "remote 调用失败",
			"error.listFiles": "listFiles RPC 失败: {message}",
			"error.noRaw": "宿主侧还没有 readRaw / writeRaw 接口（插件版本较旧）",
			"error.noOpenDir": "宿主侧还没有 openMemoryDir 接口（插件版本较旧）",
			"error.noArchive": "宿主侧还没有 archive 接口（插件版本较旧）",
			"error.noLock": "宿主侧还没有 setLocked 接口（插件版本较旧）",
			"error.noRestore": "宿主侧还没有 restore 接口（插件版本较旧）",
			"error.noDeleteArchived": "宿主侧还没有 deleteArchived 接口（插件版本较旧）",
			"error.noReadArchived": "宿主侧还没有 readArchived 接口（插件版本较旧）",
			"error.noWriteArchived": "宿主侧还没有 writeArchived 接口（插件版本较旧）",
			"error.noAudit": "宿主侧还没有 audit 接口（插件版本较旧）",
			"error.noArchiveCandidates": "宿主侧还没有 archiveCandidates 接口（插件版本较旧）",
			"error.noGetSettings": "宿主侧还没有 getSettings 接口（插件版本较旧）",
			"error.noConflict": "宿主侧还没有 conflict 接口（插件版本较旧）",
			"error.noReadRaw": "宿主侧还没有 readRaw 接口（插件版本较旧）",
			"error.noWriteRaw": "宿主侧还没有 writeRaw 接口（插件版本较旧）",
			"error.readFailed": "读不到 {file}：{message}",
			"error.descEmpty": "描述不能为空",
			"error.writeRejected": "写入被拒绝",
			"error.deleteRejected": "删除被拒绝",
			"error.deleteNoRevision": "宿主没有提供这一条的内容版本，无法确认删的是你看过的那一版。请先升级插件并重启 DSH。",
			"error.archiveRejected": "归档被拒绝",
			"error.lockRejected": "锁定操作被拒绝",
			"error.restoreRejected": "恢复被拒绝",
			"error.saveRejected": "保存被拒绝",
			"error.skeletonFailed": "建立索引骨架失败",
			"error.openDirFailed": "打开记忆目录失败",
			"error.staleHostExists": "同名文件已经存在：{file} —— 宿主还停在升级前的 sage-mem（旧写协议没有 create 语义），已拒绝，没有覆盖它",
			"notice.indexExists": "MEMORY.md 已经存在，没有改动它",
			"notice.indexCreated": "已建立 MEMORY.md 索引骨架",
			"notice.updated": "已更新 {file}",
			"notice.saved": "已保存 {file}",
			"notice.rawNew": "已新建 {file}",
			"notice.staleHostWrite": "已按旧协议写入 {file} —— 宿主仍停着升级前的 sage-mem（DSH 没有完全退出），本次未做版本校验；彻底退出 DSH（含托盘）后重开即可恢复",
			"notice.deleted": "已删除 {file}",
			"notice.archived": "已归档 {file} —— 它现在在「已归档」视图里，随时可以恢复",
			"notice.batchPartial": "已归档 {done} 条，{failed} 条没成功：{files}",
			"notice.batchDone": "已归档 {done} 条 —— 它们现在在档案馆里，随时可以恢复",
			"notice.locked": "已锁定 {file} —— 自动归档不会再选它，手动归档也会被拒绝",
			"notice.unlocked": "已解锁 {file}",
			"notice.restored": "已恢复 {file} —— 它回到了活动记忆里",
			"notice.restoredIndexed": "已恢复 {file} —— 它回到了活动记忆里，并补进了索引",
			"notice.purged": "已彻底删除 {file} —— 归档区里也没有它了，找不回来",

			// ── 2.0.0 矛盾检测：冲突页签 / 徽标 / 裁决动作 / 失败码出路 ──
			// 文案口径：「失效」不是删除、不是归档；「记录」不是记忆本身；
			// 两种正文的语义按 kind 区分（矛盾 = 新说法 / 旧说法；写失败 = 待写入 / 盘上现行）。
			"header.conflictOpen": "冲突 {count} 待裁决",
			"header.conflictEmpty": "冲突 · 无",
			"header.conflictNotRun": "冲突 · 未载",
			"header.conflictSwitch": "切到冲突页裁决",
			"header.conflictClean": "没有待裁决的冲突",
			"header.conflictMissing": "冲突队列还没载入：点一下打开（失败会给出原因）",
			"conflict.title": "冲突队列",
			"conflict.openCount": "{count} 条待裁决",
			"conflict.totalCount": "共 {count} 条记录",
			"conflict.refresh": "刷新",
			"conflict.refreshing": "刷新中…",
			"conflict.loading": "读取冲突队列…",
			"conflict.intro": "「只标不删」：标失效只往记忆 frontmatter 写一行 invalid_at —— 文件仍在原目录、正文不变、随时可撤销。未裁决的矛盾两方本轮不注入正文（记忆本身仍可读）。",
			"conflict.noApply": "处理完只解除抑制：这里不会把任何一份正文写回记忆（待写内容可能基于过期版本，手工合并更安全）。",
			"conflict.empty": "没有待处理的冲突。矛盾会在自动整理记忆时被发现并落到这里；也可以直接手工编辑记忆。",
			"conflict.broken": "另有 {count} 条记录损坏，已跳过（其余照常显示）",
			"conflict.ignored": "另有 {count} 个文件不是冲突记录，已忽略",
			"conflict.truncated": "已截断",
			"conflict.truncatedHint": "宿主只保留了部分正文（已截断），完整内容在记忆文件里。",
			"conflict.time": "记录于 {at}",
			"conflict.noTime": "记录时间未知",
			"conflict.pairHint": "两条说法互斥：标失效时选哪一方作废。",
			"conflict.note": "说明：{note}",
			"conflict.decisionLine": "裁决：{decision} · {at}",
			"conflict.invalidatedFile": "已标失效：{file}",
			"conflict.openFileTitle": "在文件列表里查看这条记忆",
			"conflict.bodiesToggle": "展开两份正文",
			"conflict.bodiesHide": "收起两份正文",
			"conflict.bodyIncomingContradiction": "新说法（拟保留）",
			"conflict.bodyOnDiskContradiction": "旧说法（拟标失效）",
			"conflict.bodyIncoming": "待写入的那一版",
			"conflict.bodyOnDisk": "盘上现行内容",
			"conflict.bodyEmpty": "（空串）",
			"conflict.bodyLimit": "只显示前 2 KB",
			"conflict.bodyLoading": "读取正文…",
			"conflict.warnings": "读取提示：{list}",
			"conflict.action.invalidate": "标此条失效",
			"conflict.action.dismiss": "标记已裁决",
			"conflict.action.undo": "撤销失效",
			"conflict.action.remove": "删除记录",
			"conflict.actionMissing": "宿主侧还没有 conflict.{method} 接口（插件版本较旧），这个动作已禁用",
			"conflict.actionMissingHint": "版本较旧：缺少 {methods} 接口 —— 对应按钮已禁用。可升级插件，或手工编辑记忆 frontmatter（加 invalid_at）。",
			"conflict.readMissingHint": "版本较旧：没有 conflict.read 接口 —— 正文对照已禁用，仍可裁决。",
			"conflict.invalidateAsk": "把「{file}」标为失效？",
			"conflict.confirmInvalidate": "会往它的 frontmatter 写 invalid_at（可撤销），文件仍在原目录、正文不变。",
			"conflict.confirmInvalidateHint": "只改 frontmatter 里的一行；不删除、不移动文件，也不改 updated。",
			"conflict.undoAsk": "撤销「{file}」的失效标记？",
			"conflict.confirmUndo": "会删掉那行 invalid_at（以及 superseded_by），它重新参与注入。",
			"conflict.confirmUndoHint": "只删我们写的那一行，其他字节不动。",
			"conflict.removeAsk": "删除这条冲突记录？",
			"conflict.confirmRemove": "记录会从队列里消失，不能恢复（记忆文件不受影响）。",
			"conflict.confirmRemoveHint": "只删状态目录里的记录文件；记忆本身一个字节都不动。",
			"conflict.confirmYesInvalidate": "确认标失效",
			"conflict.confirmYesUndo": "确认撤销",
			"conflict.confirmYesRemove": "确认删除记录",
			"conflict.busy": "处理中…",
			"conflict.decision.invalidate": "标失效",
			"conflict.decision.dismiss": "标记已裁决",
			"conflict.decision.keepBoth": "两条都保留",
			"conflict.kind.contradiction": "矛盾",
			"conflict.kind.staleVersion": "版本冲突",
			"conflict.kind.externalChange": "外部改动",
			"conflict.kind.unresolvedMerge": "合并未完成",
			"conflict.status.open": "待裁决",
			"conflict.status.resolved": "已裁决",
			"conflict.status.dismissed": "已忽略",
			"conflict.code.invalid": "记录或文件名不合法：刷新列表后重试；若仍然失败，检查状态目录里的这条记录。",
			"conflict.code.missing": "记录或记忆文件已经不在了：刷新列表再看（记录可能已被别的窗口处理）。",
			"conflict.code.malformed": "这条记录格式损坏：可以删除记录，或手工检查状态目录里的 JSON。",
			"conflict.code.invalidTransition": "这条记录的状态已经变了：刷新列表后按当前状态再操作。",
			"conflict.code.staleVersion": "记忆文件在你打开之后被改过：先刷新列表、确认最新内容再裁决（本次不会覆盖你的改动）。",
			"conflict.code.staleDecision": "文件上的失效标记已经被后来人重写过：撤销它等于删掉别人的判断，本次没有改动任何字节。请先比较记录里的 invalid_at / superseded_by 与盘上现值，确认后再决定。",
			"conflict.code.writeDenied": "宿主拒绝了写入（只读 / 沙箱策略）：把 DSH 的写入权限调宽后重试，或手工在记忆 frontmatter 里加 invalid_at。",
			"conflict.code.unsupported": "宿主没有可用的写入接口：升级插件，或手工在记忆 frontmatter 里加 invalid_at。",
			"conflict.code.ioError": "读写磁盘失败：稍后重试；记录仍是待裁决状态，不会留下半份文件。",
			"conflict.code.unknown": "操作失败（未知错误）：刷新列表再试；若反复失败，查看宿主日志。",
			"conflict.code.detail": "（宿主说明：{detail}）",
			"notice.conflictInvalidated": "已把 {file} 标为失效 —— 文件仍在原处，frontmatter 多了一行 invalid_at，可撤销",
			"notice.conflictDismissed": "已标记为已裁决 —— 没有改任何记忆文件",
			"notice.conflictUndone": "已撤销 {file} 的失效标记 —— 它重新参与注入",
			"notice.conflictRemoved": "已删除冲突记录（记忆文件没动）",

			// ── 2.1.0: autodream tab (60-autodream-panel.js) ──
			"ad.tab.run": "运行",
			"ad.tab.settings": "设置",
			"ad.tab.records": "记录",
			"ad.title": "自动做梦",
			"ad.switch.onTitle": "点击停用",
			"ad.switch.offTitle": "点击启用",
			"ad.switch.aria": "启用或停用自动做梦",
			"ad.status.running": "运行中 · {phase}",
			"ad.status.preparing": "准备中",
			"ad.status.idle": "已启用 · 空闲",
			"ad.status.off": "未启用",
			"ad.note.what": "把记忆目录通读一遍：合并重复的、删掉被推翻的、修索引与断链、把相对日期换成绝对日期。",
			"ad.note.offStop": "模块已关闭 —— 「立即整理」已置灰，打开上面的开关才能跑。设置与记录不受影响，随时可改。",
			"ad.note.offStopTitle": "模块已关闭，先打开上面的开关",
			"ad.row.trigger": "触发",
			"ad.trigger.manual": "只手动",
			"ad.trigger.auto": "满足条件自动跑",
			"ad.row.apply": "改动方式",
			"ad.apply.report": "只出报告",
			"ad.apply.apply": "直接改写（先快照）",
			"ad.row.source": "输入源",
			"ad.source.memory": "仅记忆目录",
			"ad.source.sessions": "记忆 + 会话记录",
			"ad.note.sourceSessions": "会解压会话记录做定向搜索 —— 私密对话会进入模型上下文，token 成本也更高。整理前还会挑出几条「还在被注入、但很久没改」的记忆去核对（最多 5 条）：所以它偶尔会动到你没明说要改的条目，那是对账，不是乱动。",
			"ad.note.sourceMemory": "只看记忆文件本身，不碰会话记录。",
			"ad.note.applySnapshot": "改写前会自动把整个记忆目录快照一份（memory 上一层 .sage-mem/autodream/snapshots/），改坏可回退。",
			"ad.note.reportOnly": "只读模式：这一趟连写工具都不会挂给模型，所以它不可能改到任何文件。",
			"ad.row.model": "模型",
			"ad.model.followDefault": "跟随当前会话默认模型",
			"ad.model.defaultRoute": "（{provider} / {model}）",
			"ad.model.currentOutOfCatalog": "（配置里指定，不在目录中）",
			"ad.model.placeholder.provider": "provider（留空=跟随默认）",
			"ad.model.placeholder.model": "model（留空=跟随默认）",
			"ad.model.saved": "模型已保存",
			"ad.action.save": "保存",
			"ad.action.manualEntry": "手填",
			"ad.loadingModels": "模型目录载入中…",
			"ad.route.bad": "实际生效路线：拿不到 —— {error}",
			"ad.route.badFallback": "宿主没能解析出 provider / model（配置留空且取不到会话默认模型）",
			"ad.route.ok": "实际生效路线：{provider} / {model}",
			"ad.route.fromDefault": "（跟随默认）",
			"ad.route.fromConfig": "（配置指定）",
			"ad.action.runningNow": "正在整理…",
			"ad.action.runNow": "立即整理",
			"ad.run.steps": "已跑 {count} 轮 · {phase}",
			"ad.run.hoursSince": "距上次整理 {hours} 小时",
			"ad.run.never": "从未整理过",
			"ad.run.progress": "第 {step} 轮：{tools}",
			"ad.run.stepDone": "结束",
			"ad.toolSep": "、",
			"ad.errSep": "；",
			"ad.progressSep": "　·　",
			"ad.last.prefix": "上次 {at} · {result}",
			"ad.last.ok": "成功",
			"ad.last.applied": "，改写了 {count} 个文件",
			"ad.last.reportOnly": "（只出报告）",
			"ad.last.problems": " · 结构问题 {before} → {after}",
			"ad.last.tokens": " · token {in} / {out}",
			"ad.last.failed": "失败：{error}",
			"ad.unknown": "未知",
			"ad.last.truncated": " · ⚠ 报告被截断（残篇）",
			"ad.last.retried": " · 零正文重试 {count} 次后补齐",
			"ad.last.continuations": " · 续写 {count} 轮",
			"ad.last.report": " · 报告 {name}",
			"ad.limits.title": "记忆注入参数",
			"ad.limits.pending": "有改动待生效",
			"ad.limits.restartWarn": "⚠ 这些值在 DSH 启动时就固化了 —— 要重启 DSH 才生效。下面每行都写清「当前 → 重启后」。",
			"ad.limits.restartNote": "这些值在 DSH 启动时固化：保存后要重启 DSH 才生效 —— 所以每行都会标出「当前生效」与「重启后」。",
			"ad.limits.diagTitle": "⚠ 上限设置里有 {count} 条问题（本次仍按环境变量 / 默认值生效）",
			"ad.limits.diagNote": "下面是宿主的原话。改好面板里的值只能修一部分 —— 环境变量与 settings.json 里的坏值也要一并清掉。",
			"ad.limit.maxResults": "一次注入条数",
			"ad.limit.maxChars": "单条字符上限",
			"ad.limit.maxBaseline": "baseline 名额",
			"ad.limit.maxSessionBytes": "单会话字节预算",
			"ad.limit.staleDays": "新鲜度门槛",
			"ad.unit.items": "条",
			"ad.unit.chars": "字符",
			"ad.unit.bytes": "字节",
			"ad.unit.days": "天",
			"ad.unit.copies": "份",
			"ad.limit.labelTitle": "{unit} · 范围 {lo}–{hi}",
			"ad.limit.inputTitle": "范围 {lo}–{hi} {unit}",
			"ad.limit.diff": "当前 {current} → 重启后 {pending}",
			"ad.limit.range": "范围 {lo}–{hi}",
			"ad.limit.current": " · 当前生效 {current}",
			"ad.action.saving": "保存中…",
			"ad.action.saveLimits": "保存注入参数",
			"ad.limits.saveHint": "保存后需重启 DSH 才生效",
			"ad.reserved.title": "保留名保护名单",
			"ad.reserved.subtitle": "名单里的文件不参与注入",
			"ad.reserved.note": "内置的两个固定不可删；下面可以再加自己的（只写文件名，不要带路径）。改完需重启 DSH 才生效。",
			"ad.reserved.fixedSuffix": " · 固定",
			"ad.reserved.fixedTitle": "内置固定，不可删除",
			"ad.reserved.removeTitle": "从名单里移除 {name}",
			"ad.reserved.empty": "（还没有自己加的保留名）",
			"ad.reserved.placeholder": "例如 project_notes.md（要 .md 文件名）",
			"ad.action.addToList": "加入名单",
			"ad.advanced": "高级设置",
			"ad.adv.autoTrigger": "自动触发",
			"ad.adv.since": "距上次 ≥",
			"ad.adv.hoursAndSessions": "小时，且期间 ≥",
			"ad.adv.sessionsUpdated": "个会话有更新",
			"ad.adv.maxSteps": "最多轮数",
			"ad.adv.stepNote": "一轮 = 一次模型调用 + 它要的工具调用",
			"ad.adv.maxOutput": "单次输出上限",
			"ad.adv.maxOutputNote": "token（思考与正文共用；报告残篇时先调它）",
			"ad.adv.keepSnapshots": "保留快照",
			"ad.adv.paths": "配置与状态：{path}",
			"ad.records.snapshots": "回滚点",
			"ad.records.countSnaps": "{count} 个",
			"ad.action.refresh": "刷新",
			"ad.row.rollbackScope": "回滚范围",
			"ad.scope.files": "只恢复本次动过的文件",
			"ad.scope.all": "整目录回到该时点",
			"ad.note.rollback": "回滚前会自动把整个记忆目录再存一份保护快照 —— 所以回滚本身也能再退回来。多出来的文件只移进 archive/，不删除。",
			"ad.snap.empty": "还没有回滚点 —— 用「直接改写」跑过一次就有了。",
			"ad.snap.legacyLabel": "旧版快照",
			"ad.snap.runLabel": "运行 {id}",
			"ad.snap.protectionLabel": "回滚保护",
			"ad.snap.meta": "{at} · {files} 个文件",
			"ad.snap.legacyBadge": "旧版",
			"ad.action.rollback": "回滚",
			"ad.snap.confirmTitle": "确认回滚到 {at}？",
			"ad.snap.confirmScope": "范围：{scope}",
			"ad.snap.scopeAll": "整目录回到该时点 —— 快照里没有、当前目录里有的文件会被移进 archive/（不删除）",
			"ad.snap.scopeFiles": "只恢复这次运行动过的文件 —— 该次新建的移进 archive/，该次归档的移回顶层",
			"ad.snap.confirmSuffix": "。回滚前会先存一份保护快照，所以这一步本身也能退。",
			"ad.action.rollingBack": "回滚中…",
			"ad.action.confirmRollback": "确认回滚",
			"ad.rb.rolledBack": "已回滚到 {at}：恢复 {restored} 个文件，移走 {parked} 个",
			"ad.rb.skipped": "，跳过 {count} 个（详见回滚报告）",
			"ad.rb.protection": " · 保护快照 {id}",
			"ad.rb.report": " · 报告 {name}",
			"ad.records.runs": "整理记录",
			"ad.records.countRuns": "{count} 条",
			"ad.records.runsNote": "每一趟都留一份整理声明：改了什么、为什么改、哪些想法被拒了。点一条看全文。",
			"ad.records.runsEmpty": "还没有整理记录 —— 跑一次就有了。",
			"ad.badge.apply": "直接改写",
			"ad.badge.report": "只出报告",
			"ad.run.changes": "改 {count} 条",
			"ad.run.reportName": "报告 {name}",
			"ad.run.rolledBack": "已回滚",
			"ad.run.rolledBackAt": "已回滚 · {at}",
			"ad.action.collapse": "收起",
			"ad.action.showDeclaration": "看声明",
			"ad.records.reports": "历史报告",
			"ad.records.countReports": "{count} 份",
			"ad.records.reportsEmpty": "还没有报告 —— 跑一次就有了。报告写在 memory/autodream/ 下，不会混进记忆列表。",
			"ad.action.view": "查看",
			"ad.loading": "载入中…",
			"ad.empty": "(空)",
			"ad.emptyDeclaration": "(这一趟没有留下声明正文)",
			"ad.err.readFailed": "读取失败：{error}",
			"ad.err.rollbackFailed": "回滚失败：{error}",
			"ad.unknownReason": "未知原因",
			"ad.err.startFailed": "启动失败",
			"ad.notice.started": "已开始整理 —— 进度每 2 秒刷新一次",
			"ad.err.remoteUnavailable": "remote.autodream 不可用 —— 插件的 宿主侧可能没加载成功，看 DSH 启动日志",
			"ad.err.noInterface": "宿主侧没有 {name} 接口（版本较旧？）",
			"ad.err.noSetSettings": "宿主侧还没有 setSettings 接口（插件版本较旧）",
			"ad.err.limitInteger": "{label}要整数",
			"ad.err.limitRange": "{label} 要在 {lo}–{hi} 之间",
			"ad.err.notSaved": "没保存 —— {detail}",
			"ad.err.saveRejected": "保存被拒绝",
			"ad.notice.limitsSaved": "已保存 —— 需重启 DSH 才生效",
			"ad.err.reservedRejected": "名单被拒绝",
			"ad.notice.reservedSaved": "保留名名单已保存 —— 需重启 DSH 才生效",
			"ad.err.reservedNeedName": "先写一个文件名，例如 project_notes.md",
			"ad.err.reservedBadName": "保留名要是一个 .md 文件名（不能带路径）：{name}",
			"ad.err.reservedDup": "名单里已经有 {name} 了",
			"ad.note.modelCatalogUnavailable": "模型目录不可用（{error}）—— 请在下面手填 provider 与 model。",

			// ── 2.10.1 体积治理：不参与整理的文件（65-tidy-scope.js）──
			"ad.tidyScope.title": "不参与整理的文件",
			"ad.tidyScope.count": "已保护 {on} / 共 {total} 个",
			"ad.tidyScope.note1": "勾上的文件在体积治理时不会被裁剪或压缩 —— 自动做梦与 trim_memory 都按这份名单跳过。",
			"ad.tidyScope.note2": "内置的两个（索引 / 流水）不能取消；保存后需重启 DSH 才生效。",
			"ad.tidyScope.builtin": "内置 · 不可取消",
			"ad.tidyScope.missing": "文件不存在",
			"ad.tidyScope.locked": "已锁定",
			"ad.tidyScope.search": "搜索文件名…",
			"ad.tidyScope.noMatch": "没有匹配的文件名",
			"ad.tidyScope.save": "保存「不参与整理的文件」",
			"ad.tidyScope.saving": "保存中…",
			"ad.tidyScope.saved": "已保存不参与整理的文件 —— 需重启 DSH 才生效",
			"ad.tidyScope.savedNow": "已保存（宿主说这次不用重启）",
			"ad.tidyScope.restartHint": "保存后需重启 DSH 才生效",
			"ad.tidyScope.dirty": "有未保存的改动",
			"ad.tidyScope.noSettings": "宿主没有提供设置接口（版本偏旧）—— 这一块只能看，不能改",
			"ad.tidyScope.errList": "读不到文件列表：{error}",
			"ad.tidyScope.notApplied": "宿主回执里的名单与刚才保存的不一致 —— 刷新后再试一次",

			// ── 2.1.0: auto-archive settings (62-archive-settings.js) ──
			"archive.title": "自动归档做什么",
			"archive.intro1": "闲置太久没被注入过的记忆，会被移进 archive/ —— 不删除，随时能恢复。这一页决定「多久算闲置」，以及要不要真的动手。",
			"archive.intro2": "它不调模型：候选完全按访问台账的天数算，同一份输入每次算出来都一样。",
			"archive.intro3": "想现在看看会被收走哪些：文件列表 →「工具 ▾」→ 归档候选。",
			"archive.modeTitle": "自动归档",
			"archive.modeField": "档位",
			"archive.switch.onTitle": "点击停用自动归档（关掉后一个文件都不动）",
			"archive.switch.offTitle": "点击启用自动归档",
			"archive.status.on": "已启用 · {mode}",
			"archive.status.off": "已关闭（一个文件都不动）",
			"archive.note.offStop": "关闭：一个文件都不动 —— 候选只列在清单里，等你手点。开关是唯一的关闭入口；设置与记录不受影响，随时可改。",
			"archive.mode.off": "关闭",
			"archive.mode.report": "只出报告",
			"archive.mode.auto": "满足条件自动跑",
			"archive.cost.off": "关闭：一个文件都不动。",
			"archive.cost.report": "只出报告是最保守的一档：只把「哪些会被收走」列进报告，一个文件都不动。",
			"archive.cost.auto": "满足条件自动跑会真的把记忆移进 archive/ —— 只移不删，随时可以恢复。",
			"archive.degrade": "注意：「自动做梦 → 改动方式」现在是只出报告 —— 这一档会自动降级成只出报告，不会动文件。",
			"archive.th.title": "闲置多少天算可以归档",
			"archive.th.project": "项目",
			"archive.th.reference": "参考",
			"archive.th.user": "用户",
			"archive.th.hintProject": "project_* 连续这么多天没被注入 → 进候选",
			"archive.th.hintReference": "reference_* 同上（资料一般比项目留得久）",
			"archive.th.hintUser": "user_* 同上（人设这类动它要格外谨慎）",
			"archive.loadingConfig": "读配置中…",
			"archive.action.save": "保存归档条件",
			"archive.action.saving": "保存中…",
			"archive.note.immediate": "保存即生效，不用重启 DSH",
			"archive.note.thresholds": "天数按访问台账算（这条记忆上次被注入给模型是什么时候）。feedback_* 永不入选；锁定的记忆也不会被选中。",
			"archive.err.noConfig": "宿主侧没有 autodream 配置接口（插件版本较旧）",
			"archive.err.readConfig": "读不出自动做梦配置",
			"archive.err.readFailed": "读配置失败：{error}",
			"archive.err.saveFailed": "保存失败：{error}",
			"archive.err.notApplied": "保存没生效：{error}。setConfig 对非法值会忽略并保留原值 —— 请重试，或看 DSH 启动日志。",
			"archive.notice.modeSet": "自动归档已设为「{mode}」",
			"archive.err.modeStill": "配置里仍是「{mode}」",
			"archive.unknown": "读不出来",
			"archive.err.thresholdBad": "{label}的阈值要是 1~3650 之间的天数（现在是「{value}」）",
			"archive.notice.thresholdsSaved": "归档条件已保存",
			"archive.err.thresholdStill": "{label} 仍是 {value}",

			// ── 库健康 · 复制修复提示词（2.6.0）──
			// 只有按钮 / title / 提示条 / 兜底模态走 i18n；提示词**正文**仍是中文
			// （体检卡与冲突卡本身还没 i18n，见 D31 / D40）。
			"header.copyFixPrompt": "复制修复提示词",
			"header.copyHealthTitle": "把这 {count} 件事整理成提示词 —— 粘给智能体（体检问题照修，冲突只给建议）",
			"toast.copied": "复制修复任务成功，请在会话中发送给智能体",
			"prompt.copyFailedTitle": "复制没成功 —— 手动复制这段提示词",
			"prompt.copyFailedHint": "点一下文本框全选，再按 Ctrl+C 复制",
			"prompt.close": "关闭",

			// ── 2.12.0 初始记忆（提示词 + 复制提醒）──
			// 只有界面文案走 i18n；提示词**正文**是中文（与随包技能同一口径，见 66 分片头注）。
			"guide.title": "初始记忆：让 agent 建个骨架",
			"guide.status.empty": "库还是空的",
			"guide.status.filled": "库已有内容",
			"guide.status.copied": "已复制到剪贴板",
			"guide.expand": "展开",
			"guide.collapse": "收起",
			"guide.why1": "这段提示词只说明「这次要做什么」：索引怎么写、流水怎么记、起步建哪三条。机制（frontmatter、四类前缀、检索与注入）在随包技能里，不重复第二遍。",
			"guide.why2": "sage-mem 不会替你写任何记忆。复制它、粘到会话里发给 agent，由 agent 先看你库里已有什么，再决定新建还是只补一行 —— 已有文件不会被覆盖。",
			"guide.copy": "复制提示词",
			"guide.copy.again": "再复制一次",
			"guide.download": "下载 .md",
			"guide.hint": "复制后粘到会话里发给 agent 即可。",
			"guide.closedNote": "记忆库已经有内容了 —— 需要时展开，把这段提示词交给 agent，让它按现状补骨架。",
			"guide.notice.title": "已复制 —— 下一步在你手里",
			"guide.notice.step1": "1. 回到会话，把提示词整段粘进去发给 agent。",
			"guide.notice.step2": "2. agent 会先列出你已有的记忆，再只补缺的部分：索引、流水、三条起步记忆。",
			"guide.notice.hint": "它不会覆盖任何已有文件；拿不准时会先问你。",
			"guide.notice.ok": "知道了",

			// ── 2.11.0 待办清单看板（右侧栏页签 + 实验性页那张卡）──
			"todo.tabTitle": "待办清单",
			"todo.guide.title": "待办清单",
			"todo.guide.desc": "跨会话待办：勾选、补一条、改一句",
			"todo.fallbackSection": "未分节",
			"todo.stat": "{open} 条未完成 · {done} 条已完成 · {sections} 节",
			"todo.refresh": "刷新",
			"todo.expandAll": "全部展开",
			"todo.search.placeholder": "在清单里搜…",
			"todo.search.count": "{count} 条匹配",
			"todo.search.none": "没有匹配的条目",
			"todo.collapseAll": "全部收起",
			"todo.more": "展开",
			"todo.less": "收起",
			"todo.empty.file": "没找到 {file}。这份看板只读它 —— 先让它在记忆目录里生成。",
			"todo.empty.section": "这一节还没有条目",
			"todo.empty.done": "待删除块是空的：勾选一条，它就会搬到这里",
			"todo.add.placeholder": "加一条，回车保存",
			"todo.doneGroup": "已完成，待删除",
			"todo.action.check": "标记完成（搬进「已完成，待删除」块）",
			"todo.action.uncheck": "取消完成（搬回原组末尾）",
			"todo.action.edit": "编辑",
			"todo.action.save": "保存",
			"todo.action.cancel": "取消",
			"todo.action.delete": "删除",
			"todo.action.clearDone": "清空全部（{count}）",
			"todo.action.undo": "撤销",
			"todo.action.redo": "重做",
			"todo.notice.added": "已添加",
			"todo.notice.edited": "已保存",
			"todo.notice.movedToDone": "已完成，已搬进「{group}」",
			"todo.notice.restored": "已搬回原组",
			"todo.notice.deleted": "已删除该条",
			"todo.notice.redone": "已重做",
			"todo.notice.cleared": "已清空 {count} 条待删除",
			"todo.notice.stale": "文件刚被别处改过，已重新加载；这次改动没保存",
			"todo.notice.degraded": "宿主还是升级前的版本：这次写入没有版本校验，请确认内容正确",
			"todo.notice.undo": "已撤销上一步",
			"todo.notice.undoStale": "文件刚被别处改过，撤销 / 重做已作废（已重新加载）",
			"todo.err.noRemote": "宿主没有记忆 remote，读不了待办文件",
			"todo.err.read": "读不到待办文件：{error}",
			"todo.err.write": "写入被拒：{error}",
			"todo.err.noArchive": "宿主没有读写保留名的 remote（readRaw / writeRaw），搬不进流水",
			"todo.err.archive": "搬进流水失败：{error}",
			"todo.filter.open": "未完成",
			"todo.filter.openTitle": "只显示未完成（待删除块照旧显示：它是待清空的队列）",
			"todo.filter.all": "全部",
			"todo.filter.allTitle": "连旧文件里遗留的 - [x] 行一起显示",
			"todo.undoDepth.label": "撤销上限",
			"todo.undoDepth.option": "{n} 步",
			"todo.action.undoTitle": "撤销上一步（栈深 {depth} 步，只在本次页面里有效）",
			"todo.action.archive": "搬进流水（{count}）",
			"todo.action.archiveConfirm": "确认搬进流水（{count}）",
			"todo.action.archiveConfirm.title": "会写进 {file}，并从清单删掉 {count} 行；这一步不可撤销",
			"todo.notice.archived": "已把 {count} 条搬进 {file}，并从清单里删掉（这一步不可撤销）",
			"todo.notice.archivedDup": "这些条目在 {file} 里都已经有了，只删掉了清单里那几行",
			"todo.notice.archiveStale": "{count} 条已写进流水，但清单刚被别处改过：清单里那几行**没删**，刷新后再点一次即可（重复会被跳过）",
			"todo.cp.title": "检查点里的未完成（只读）",
			"todo.cp.note": "来自 tasks/*/WORKING.md 的「未完成」节。这里只显示，改动请回到那份检查点。",
			"todo.cp.truncated": "还有未列出的任务或条目（显示上限所致）",
			"todo.cp.skipped": "有 {count} 个任务读不出检查点，已跳过",
			"todo.disabled.title": "待办看板已在「实验性」里关闭",
			"todo.disabled.hint": "打开：设置 → 记忆管理 → 实验性 → 待办清单看板",
			"todo.lab.title": "待办清单看板（实验性）",
			"todo.lab.switch": "启用待办清单看板",
			"todo.lab.switch.title": "在右侧栏加一个「待办清单」页签",
			"todo.lab.what": "把记忆目录里的 project_session-state.md（跨会话代办清单）画成卡片：勾选 = 把那条搬进「已完成，待删除」块，新增 / 编辑 / 删除只改那一行，别的字节原样不动。",
			"todo.lab.live": "改完立刻生效，不用重启（与上面的 MMR 不同）。文件本身仍是唯一真相：AI 直接改它，看板 4 秒内跟上。",
			"todo.lab.unsupported": "当前宿主没有右侧栏（sidebarRightTabs），这个开关在这里不生效。",
			"todo.lab.status.on": "已开启",
			"todo.lab.status.off": "关闭（默认）",
			"todo.lab.onNotice": "已开启：右侧栏「+」里能看到待办清单",
			"todo.lab.offNotice": "已关闭：卡片已移除，已打开的页签会显示为关闭态",
			"todo.lab.rejected": "宿主拒绝了这次设置",

			// ── 2.17.0：压缩前记忆提醒（3.6.0 起住在自动整理页）────────
			"pre.compact.title": "压缩前记忆提醒",
			"pre.compact.switch": "启用压缩前记忆提醒",
			"pre.compact.switch.title": "上下文逼近自动压缩触发线时，往会话里放一条提醒",
			"pre.compact.what1": "上下文快满时，宿主会自动把早先的对话压成摘要 —— 被压掉的具体细节，之后就没人看得见了。这个开关让 sage-mem 在压缩发生之前放一条提醒，让模型先把该跨会话留下的东西写下来。",
			"pre.compact.what2": "它只提醒、不代写：写什么、写不写由模型自己判断；没有值得留的东西时，那条提醒会明说可以忽略。",
			"pre.compact.what3": "触发线不是估的 —— 与宿主自动压缩引擎同一条公式。改完立刻生效，不用重启；关着的时候它连上下文都不测。",
			"pre.compact.lead": "提前量",
			"pre.compact.unit": "个百分点",
			"pre.compact.hint.lead": "在宿主自动压缩的触发线之前多少个点提醒。默认触发线是窗口的 90%，提前量 8 就是在 82% 提醒。范围 3–20。",
			"pre.compact.status.on": "已开启 · 提前 {value} 点",
			"pre.compact.status.off": "关闭（默认）",
			"pre.compact.notice.on": "已开启：下一次逼近压缩触发线时会提醒",
			"pre.compact.notice.off": "已关闭",
			"pre.compact.notice.lead": "提前量已保存为 {value} 个百分点",
			"pre.compact.err.range": "提前量要是 3–20 的整数",
			"pre.compact.err.noSettings": "宿主没有提供设置接口",

			// ── 3.5.2：时间线阶段完成后的记忆自检（3.6.0 起住在自动整理页）──
			"timeline.nudge.title": "时间线阶段提醒",
			"timeline.nudge.switch": "启用时间线阶段提醒",
			"timeline.nudge.switch.title": "官方时间线里一个阶段完成时，提醒模型看看有没有值得记进长期记忆的东西",
			"timeline.nudge.what1": "依赖官方「时间线」插件：在任务树里把一个阶段标成完成后，sage-mem 会往下一步递一句极短的话——「【阶段完成】有值得记进长期记忆的吗？有就记。」",
			"timeline.nudge.what2": "只提醒、不代写；没装或没启用时间线、或者这一轮没有阶段完成时，什么都不会发生。",
			"timeline.nudge.what3": "默认关闭；改完立刻生效，不用重启。",
			"timeline.nudge.status.on": "已开启",
			"timeline.nudge.status.off": "关闭（默认）",
			"timeline.nudge.notice.on": "已开启：阶段完成时会给一句提醒",
			"timeline.nudge.notice.off": "已关闭",
			"timeline.nudge.err.noSettings": "宿主没有提供设置接口",

			// ── 3.2.x：写后体检（3.6.0 起住在自动整理页）────────────────
			"hygiene.lab.title": "写后体检",
			"hygiene.lab.switch": "启用写后体检",
			"hygiene.lab.switch.title": "写完一条记忆后读盘复核格式、补缺的索引行、提示近似重复",
			"hygiene.lab.what1": "模型刚写完一条记忆，sage-mem 会读盘体检：frontmatter 能不能解析、类型/描述有没有缺、MEMORY.md 索引里有没有这一条。能确定的问题会给模型一步独立提示，并记进状态目录的 hygiene.json。",
			"hygiene.lab.what2": "它不替代写入、不改你的记忆正文、不合并、不删除。缺索引时只往 MEMORY.md 追加一行；近似重复只做高确定性提示，不启用模糊打分。",
			"hygiene.lab.what3": "默认关闭：关着时零写盘、零提示、零自动索引。改完立刻生效，不用重启。",
			"hygiene.lab.status.on": "已开启",
			"hygiene.lab.status.off": "关闭（默认）",
			"hygiene.lab.notice.on": "已开启：下一次写记忆后会体检",
			"hygiene.lab.notice.off": "已关闭：不再体检、不再写台账",
			"hygiene.lab.err.noSettings": "宿主没有提供设置接口",
			// ── DSH 原生主题（2026-12-18）：新增部件的文案 ──
			"dist.title": "当前范围分布",
			"dist.hint": "点色段按类型筛选，再点取消",
			"dist.scopeActive": "活动中",
			"dist.scopeArchived": "已归档",
			"dist.scopeAll": "全部",
			"dist.unit": "{count} 条",
			"dist.pick": "{label} {count} 条 · {pct}% · 点击只看这一类",
			"dist.unpick": "{label} {count} 条 · {pct}% · 点击取消这一类的筛选",
			"spark.title": "近 {count} 次整理改写文件数",
			"spark.legend.apply": "改写",
			"spark.legend.report": "仅报告",
			"spark.note": "悬停柱看日期、改写文件数",
			"spark.noteTokens": "最近一次 token {in:num} / {out:num}；更早记录不含 token",
			"spark.tip": "{at} · {mode} {count} 个文件{extra}",
			"spark.aria": "近 {count} 次整理：改写文件数 {nums}",
			"hsum.health": "健康度",
			"hsum.healthTitle": "健康度 = 100 −（结构问题 + 待裁决冲突）÷（已扫描 + 待裁决冲突）× 100，四舍五入",
			"hsum.scanned": "已扫描",
			"hsum.indexArchived": "索引 {index} 条 · 档案馆 {archived} 条",
			"hsum.problems": "结构问题",
			"hsum.problemsSub": "双链、frontmatter 与行尾",
			"hsum.conflicts": "待裁决冲突",
			"hsum.conflictsSub": "自动整理发现矛盾时会落入下方",
			"hsum.conflictsWarn": "有矛盾待处理，见下方冲突队列",
			"hsum.ringAria": "健康度 {score}%",
			"hsum.ringAriaWarn": "健康度 {score}%，有 {count} 条待裁决冲突",
			"mmr.rangeAria": "去重强度滑块（50–90%，默认 70）",
			"mmr.tickDefault": "70 · 默认",
			"mmr.descLow": "50 · 更激进地避开重复",
			"mmr.descHigh": "90 · 更接近原始排序",
			"mmr.enterHint": "按 Enter 或离开输入框后保存",
			"cov.title": "当前规则覆盖",
			"cov.num": "{n} / {total} 条活动记忆",
			"cov.footOn": "开启中：只读端点只导出这些条目",
			"cov.footOff": "外部访问已关闭 —— 这是开启后会导出的范围；勾选会先保存",
			"cov.footUnknown": "外部访问已关闭 —— 开启后由宿主按白名单导出",
			"cov.aria": "当前规则覆盖 {n} / {total} 条",
		};

		const EN = {
			"section.label": "Memory management",
			"page.back": "Back to conversation",
			"sidebar.label": "Memory management",

			"tab.files": "Files",
			"tab.star": "Timeline",
			"tab.auto": "Automation",
			"tab.health": "Health",
			"tab.lab": "Lab",
			"tab.external": "External",
			"ext.title": "External access (read-only)",
			"ext.switch": "Let other local agents read a copy of the memory library",
			"ext.switch.onTitle": "On: whitelisted memories are exported to a copy, and the endpoint listens on 127.0.0.1",
			"ext.switch.offTitle": "Off: nothing is exported and no port is opened (default)",
			"ext.what1": "When enabled, whitelisted memories are copied into mirror/ under the state directory, and other agents read that copy through a read-only endpoint on 127.0.0.1.",
			"ext.what2": "The endpoint can only read: no writes, no file paths, nothing outside the whitelist. Your main library is never modified by them.",
			"ext.status.on": "On · {count} exposed",
			"ext.poll": "Poll interval",
			"ext.unit.seconds": "s",
			"ext.err.poll": "Poll interval must be an integer between 15 and 600",
			"ext.notice.poll": "Poll interval saved",
			"ext.status.off": "Off (default)",
			"ext.prefixes": "Expose whole prefix groups",
			"ext.prefixesHint": "Only project_ and reference_ are on by default; user_ and feedback_ are memories about you and stay private.",
			"ext.find": "Search by name and add",
			"ext.findPlaceholder": "Type a file name or a fragment of its description",
			"ext.findNone": "No matching memories.",
			"ext.tags": "Expose by tag",
			"ext.tagsPlaceholder": "Comma separated, e.g. memory-system, release",
			"ext.tagsHint": "Empty means no tag-based exposure. Tags live in each memory's frontmatter.",
			"ext.files": "Per-file selection",
			"ext.filesHint": "Checked means included, unchecked means excluded; when a prefix group is on, unchecking records a per-file exclusion that overrides it.",
			"ext.filesEmpty": "No exportable entries in the memory directory yet.",
			"ext.filesReadFailed": "cannot read the memory directory: {error}",
			"ext.exposed": "{count} exposed right now (from the last export)",
			"ext.exposedOff": "External access is off — the selection is kept and applies once you turn it on.",
			"ext.port": "Endpoint port",
			"ext.endpointLabel": "Read-only endpoint:",
			"ext.endpoint.on": "listening on {url}",
			"ext.endpoint.off": "not running",
			"ext.endpoint.readFailed": "status unavailable: {error}",
			"ext.guide.copy": "Copy integration snippet",
			"ext.guide.copied": "Copied — paste it into CLAUDE.md / AGENTS.md / .cursorrules",
			"ext.guide.body": "## Memory library (sage-mem)`n`nA **read-only** memory endpoint runs on this machine: `http://127.0.0.1:{port}/mcp` (MCP). Four tools: `memory_list` / `memory_search` / `memory_read` / `memory_submit`.`n`n**When to use it**:`n- Before starting work, call `memory_list` to see which project memories already exist;`n- When the user names a project, module, or past decision, `memory_search` that term first — the library may already record why it was decided that way;`n- Call `memory_submit` once a conclusion is settled; do not submit process chatter or unconfirmed guesses.`n`nCite by name (e.g. `project_xxx.md`); do not assume file paths — the endpoint does not expose them.",
			"ext.endpoint.error": "failed to start: {error}",
			"ext.lastExport": "Last export: {time} · {written} written / {unchanged} unchanged / {deleted} deleted",
			"ext.lastExport.never": "Last export: never ran",
			"ext.dir": "Copy directory: {dir}",
			"ext.notice.on": "Enabled: the first export starts within 10 seconds and the endpoint comes up right after",
			"ext.notice.off": "Disabled, endpoint stopped",
			"ext.notice.prefix": "Prefix whitelist updated",
			"ext.notice.file": "Per-file selection updated",
			"ext.notice.port": "Port saved (endpoint restarted on the new port)",
			"ext.notice.saved": "Saved",
			"ext.err.noSettings": "The host has no external-access API yet (older plugin version)",
			"ext.err.rejected": "The save was rejected",
			"ext.err.port": "Port must be an integer between 1024 and 65535",
			"ext.intake.title": "Incoming submissions",
			"ext.intake.pending": "{count} pending",
			"ext.intake.what1": "Memories and edit suggestions submitted by other agents land here first. The plugin **never** writes them into your library on its own.",
			"ext.intake.what2": "A new entry can be approved into the library (created exclusively, never overwriting an existing name). An edit suggestion only produces a snippet you can copy over by hand - writing a half-finished patch would destroy the target file.",
			"ext.intake.empty": "Nothing pending right now.",
			"ext.intake.approve": "Approve and write",
			"ext.intake.reject": "Reject",
			"ext.intake.rejectReason": "rejected from the panel",
			"ext.intake.copySuggestion": "Copy suggestion",
			"ext.intake.kind.new": "New entry",
			"ext.intake.kind.patch": "Edit suggestion",
			"ext.intake.action.create": "Approvable",
			"ext.intake.action.conflict": "Name conflict",
			"ext.intake.action.manual": "Needs a human",
			"ext.intake.action.reject": "Not applicable",
			"ext.intake.notice.approved": "Written to {file}",
			"ext.intake.notice.rejected": "Rejected (the original stays in rejected/)",
			"ext.intake.notice.copied": "Suggestion copied - paste it into the target file",
			"ext.intake.reports.show": "Last {count} reports",
			"ext.intake.reports.hide": "Hide reports",
			"ext.intake.err.noRemote": "The host has no incoming-submissions API yet (older plugin version)",
			"ext.intake.err.rejected": "The action was rejected",
			"ext.intake.err.noClipboard": "Clipboard unavailable, please copy manually",
			"ext.sync.title": "Cross-device differences",
			"ext.sync.count": "{count} waiting",
			"ext.sync.countNone": "None waiting",
			"ext.sync.empty": "No cross-device differences waiting",
			"ext.sync.what": "Where sync collided: both sides changed the same file, or each created one with the same name. Only those records are listed here - conflicts made by auto-organize, and old records without an origin, stay out.",
			"ext.sync.refresh": "Refresh",
			"ext.sync.path": "Remote path: {path}",
			"ext.sync.truncated": "The body stored in this record was truncated; the diff shows what is left",
			"ext.sync.diffOn": "Line diff",
			"ext.sync.diffOff": "Hide diff",
			"ext.sync.diffReading": "Reading both versions...",
			"ext.sync.diffLines": "local {a} lines, remote {b} lines",
			"ext.sync.diffAll": "Show all",
			"ext.sync.diffFold": "Diff only",
			"ext.sync.skip": "... {count} lines skipped",
			"ext.sync.same": "Both sides are identical line by line (they differ in metadata or line endings, not in text)",
			"ext.sync.tooBig": "local {a} / remote {b} lines - too large for a line diff; open each one with read_memory",
			"ext.sync.side.local": "local",
			"ext.sync.side.remote": "remote",
			"ext.sync.local": "Keep local",
			"ext.sync.remote": "Keep remote",
			"ext.sync.manual": "Merge by hand",
			"ext.sync.busy": "Working...",
			"ext.sync.confirm.localTitle": "Overwrite the remote copy with this local one?",
			"ext.sync.confirm.localBody": "The remote copy will be overwritten and cannot be restored; the local copy stays as it is. The record is then marked resolved.",
			"ext.sync.confirm.remoteTitle": "Overwrite the local copy with this remote one?",
			"ext.sync.confirm.remoteBody": "The local copy will be overwritten and cannot be restored; this version stays inside the record for reference. The record is then marked resolved.",
			"ext.sync.confirm.yes": "Overwrite and resolve",
			"ext.sync.notice.local": "Local version pushed to the remote; the record is marked resolved",
			"ext.sync.notice.remote": "Remote version written back locally; the record is marked resolved",
			"ext.sync.notice.manual": "Marked; go edit the file, then run a check",
			"ext.sync.err.list": "Cannot read the conflict queue: {code} {error}",
			"ext.sync.err.read": "Cannot read this record: {code} {error}",
			"ext.sync.err.act": "Resolution did not complete: {code} {error}",
			"ext.sync.err.base": "File written, but the baseline was not updated: {error} (the next check will raise the same conflict again)",
			"ext.sync.err.noAct": "This host has no applyResolution (upgrade the host and retry)",
			// ── 3.1.0 cross-device sync (step 5: run one sync first) ──
			"ext.syncPanel.title": "Cross-device sync",
			"ext.syncPanel.what": "Two machines share one memory: run Check to see what differs, then Pull (bring the remote copy back) or Push (send this copy up). Pull and push always rehearse first, and both ask once more before writing.",
			"ext.syncPanel.host": "Remote host",
			"ext.syncPanel.hostPlaceholder": "SSH alias, e.g. my-server",
			"ext.syncPanel.hostHint": "The Host name from ~/.ssh/config, or click a device below to fill it in; saved as soon as you leave the field.",
			"ext.syncPanel.devices": "List devices",
			"ext.syncPanel.devicesNone": "No other devices in Tailscale",
			"ext.syncPanel.devicesUnavailable": "No Tailscale detected - type the SSH alias by hand",
			"ext.syncPanel.devicesFailed": "Cannot read the device list: {code} {error}",
			"ext.syncPanel.deviceOnline": "online",
			"ext.syncPanel.deviceOffline": "offline",
			"ext.syncPanel.remotePath": "Remote memory directory",
			"ext.syncPanel.remotePathPlaceholder": "~/sage-mem/memory",
			"ext.syncPanel.pathHint": "Where the memory directory lives on that machine (~ works); the same file name is the same memory.",
			"ext.syncPanel.saved": "Saved",
			"ext.syncPanel.check": "Check",
			"ext.syncPanel.pull": "Pull",
			"ext.syncPanel.push": "Push",
			"ext.syncPanel.pullApply": "Run pull",
			"ext.syncPanel.pushApply": "Run push",
			"ext.syncPanel.actionsHint": "Pull and push rehearse first: the button becomes Run ... once the report is in, and it asks once more. Check only runs read-only ssh and writes nothing.",
			"ext.syncPanel.status.idle": "Not run yet",
			"ext.syncPanel.status.staged": "Rehearsed - ready to run {action}",
			"ext.syncPanel.status.done": "Last: {action}",
			"ext.syncPanel.busy.check": "Checking... (a few ssh round trips; ten seconds on a slow link is normal)",
			"ext.syncPanel.busy.pull": "Rehearsing pull...",
			"ext.syncPanel.busy.push": "Rehearsing push...",
			"ext.syncPanel.busy.apply": "Writing...",
			"ext.syncPanel.busy.devices": "Asking Tailscale...",
			"ext.syncPanel.busy.save": "Saving...",
			"ext.syncPanel.empty": "No result yet - run Check to see what differs",
			"ext.syncPanel.report.title": "Result",
			"ext.syncPanel.report.preview": "Rehearsal (nothing written)",
			"ext.syncPanel.report.applied": "Executed (written to disk)",
			"ext.syncPanel.report.empty": "No report body for this run (the line below is the verdict)",
			"ext.syncPanel.confirm.pullTitle": "Overwrite the local copy with the remote one?",
			"ext.syncPanel.confirm.pullBody": "Locally changed files will be replaced by the remote versions and cannot be restored; the old versions go to the backup first. The rehearsal report is above.",
			"ext.syncPanel.confirm.pushTitle": "Push this copy to the remote?",
			"ext.syncPanel.confirm.pushBody": "Remote files with the same name will be replaced by this copy and cannot be restored; the old versions go to the backup first. The rehearsal report is above.",
			"ext.syncPanel.confirm.yes": "Confirm and run",
			"ext.syncPanel.confirm.busy": "Running...",
			"ext.syncPanel.gate.title": "First push to this device",
			"ext.syncPanel.gate.body": "The remote library belongs to {who}. Confirm it is your own library before continuing.",
			"ext.syncPanel.gate.noDevice": "a device that has never been recorded",
			"ext.syncPanel.gate.yes": "Confirm and push",
			"ext.syncPanel.gate.cancel": "Not now",
			"ext.syncPanel.failed": "This step did not go through: {code} {error}",
			"ext.syncPanel.notice.check": "Check finished; the differences are in the report below",
			"ext.syncPanel.notice.preview": "Rehearsal finished - click Run ... once it looks right",
			"ext.syncPanel.notice.pull": "Pull finished; the report is below",
			"ext.syncPanel.notice.push": "Push finished; the report is below",
			"ext.syncPanel.err.noRemote": "This host has no cross-device sync API yet (restart DSH and retry)",
			"ext.syncPanel.err.noSettings": "This host exposes no settings API",
			"lab.title": "MMR de-duplication (experimental)",
			"lab.switch": "Enable MMR de-duplication",
			"lab.switch.onTitle": "On: injection prefers memories on different topics for the same slots",
			"lab.switch.offTitle": "Off: injection ranks by relevance alone (same as 2.8.0)",
			"lab.what1": "Only a few slots are injected, and ranking by relevance alone lets several memories about one thing take them all. Before each pick, MMR subtracts its similarity to what is already chosen, so relevant-but-different memories can get in.",
			"lab.what2": "It only changes which items are picked: not the relevance score, not files, not memory content; when candidates fit the slots it returns them as-is.",
			"lab.strength": "Strength",
			"lab.unit": "%",
			"lab.hint.strength": "50-90 works well: higher stays closer to the original order, lower avoids duplicates more aggressively. Default 70.",
			"lab.note.restart": "Active {active}%, pending {pending}%; restart DSH to apply (memory content is untouched).",
			"lab.status.on": "On · {value}%",
			"lab.status.off": "Off (default)",
			"lab.action.save": "Save",
			"lab.action.saving": "Saving…",
			"lab.notice.on": "Enabled ({value}%), takes effect after restarting DSH",
			"lab.notice.off": "Disabled; after restarting DSH, injection ranks by relevance alone again",
			"lab.notice.strengthOn": "Set to {value}%, takes effect after restarting DSH",
			"lab.err.noSettings": "This host exposes no settings API (older version)",
			"lab.err.rejected": "Save was rejected",
			"lab.err.integer": "Strength must be an integer between 0 and 100",
			"lab.err.range": "Strength is outside 0-100",
			"lab.declare.title": "Experimental — turn it on or off as you like",
			"lab.declare.forget": "If memories go missing, switch this page off first; restarting restores the previous behaviour.",
			"lab.declare.feedback": "Issues and pull requests are welcome: paste the question you asked and which memory went missing.",
			"lab.declare.default": "Off by default; the switch only affects which items the next injection picks, never a memory file.",
			"type.user": "User",
			"type.feedback": "Feedback",
			"type.project": "Project",
			"type.reference": "Reference",
			"type.special": "Special",

			"header.dirReadable": "memory directory readable",
			"header.dirUnreadable": "memory directory unreadable",
			"header.dirTitle": "{state} · {tab}",
			"header.counts": "Active {active} · Archived {archived}",
			"header.countsFiltered": "Showing {shown} / {total} · Active {active} · Archived {archived}",
			"header.auditSwitch": "Switch to Audit to see which entries",
			"header.auditClean": "Audit found no problems",
			"header.auditRun": "Run an audit (read-only)",
			"header.auditProblems": "Audit: {count} problems",
			"header.auditPass": "Audit passed",
			"header.auditNotRun": "Audit · not run",
			"header.restartTitle": "Changes take effect after restarting DSH",
			"header.restartPending": "restart to apply",
			"header.restartPendingCount": "{count} items pending restart",
			"header.openFolderTitle": "Open the memory directory in the system file manager",
			"header.openFolder": "Open memory folder",
			"header.refresh": "Refresh",
			"action.add": "+ Add memory",

			"form.addTitle": "Add memory",
			"form.editTitle": "Edit {file}",
			"form.type": "Type:",
			"form.fileName": "File name (.md; leave blank to use {type}_note.md automatically)",
			"form.fileNamePlaceholder": "e.g. project_example.md",
			"form.desc": "Description (written to frontmatter; retrieval and the list both rely on it)",
			"form.descPlaceholder": "One sentence saying what this memory is",
			"form.tags": "Custom tags (optional, comma-separated; written to frontmatter tags, filterable in the list)",
			"form.tagsPlaceholder": "Comma separated, e.g. deploy, notes, dsh",
			"form.body": "Body (optional; frontmatter is generated automatically)",
			"form.bodyPlaceholder": "Details worth remembering long-term",

			"update.found": "New version v{latest} available (current v{current})",
			"update.notes": "See what's new",
			"update.dismissTitle": "Skip this time (it will show again next time)",

			"toolbar.search": "Search file name / description / type / tag…",
			"tools.button": "Tools ▾",
			"tools.title": "Archive candidates / Reserved-name editor",
			"tools.titleDebug": "Archive candidates / Reserved-name editor / Injection debug",
			"tools.candidates": "Archive candidates",
			"tools.candidatesCount": "{count}",
			"tools.candidatesEmpty": "not loaded",
			"tools.raw": "Reserved-name editor",
			"tools.rawCount": "{count}",
			"tools.debug": "Injection debug",
			"tools.debugCount": "{count}",

			"filter.sumStatus": "Status: {value}",
			"filter.sumType": "Type: {value}",
			"filter.sumTag": "Tag: #{value}",
			"filter.sumQuery": "Search: {value}",
			"filter.clearAll": "Clear all",
			"filter.statusLabel": "Status",
			"filter.all": "All",
			"filter.allTitle": "See active and archived together (archived rows are grey)",
			"filter.active": "Active",
			"filter.activeTitle": "Memories currently participating in retrieval and the star map",
			"filter.archived": "Archived",
			"filter.archivedTitle": "Moved to the archive: out of retrieval and the star map; can be edited / restored",
			"filter.typeLabel": "Type",
			"filter.tags": "Tags",
			"filter.collapseTags": "Collapse tags",
			"filter.moreTagsTitle": "Some tags are hidden",
			"filter.moreTags": "More tags ({count})",
			"filter.clear": "Clear filters",
			"filter.remove": "Remove this filter",

			"files.emptyTitle": "No memory files yet. Things worth remembering from a conversation are written here, and you can add them by hand.",
			"files.skeletonTitle": "Write a MEMORY.md index skeleton (an existing index is never overwritten)",
			"files.skeleton": "Create index skeleton",
			"files.archiveEmpty": "The archive is empty — press Archive on an active memory card and it will land here.",
			"files.backToFiles": "Back to files",
			"files.activeEmpty": "There are no active memories — switching the status filter to Archived still finds {count}.",
			"files.goArchived": "Switch to archived",
			"files.noMatch": "No files match the search or filters.",
			"files.archiveIntro": "Archived memories stay out of retrieval and the star map; the original text remains in archive/ under the memory directory — restoring returns it to the active list. Edit opens the raw text and saves back to the same file; Delete permanently really removes it from archive/ (irreversible, and asks once more before deleting).",

			"card.typeTitle": "Type {type}",
			"card.collapse": "Click to collapse",
			"card.expand": "Click to expand",
			"card.archiveAsk": "Archive “{file}”?",
			"card.archiveWhat": "Move “{file}” into the archive: it stops participating in retrieval and the star map, moves under archive/, and can be restored at any time.",
			"card.archiveReason": "Archive reason (optional)",
			"card.archiveReasonPlaceholder": "e.g. superseded by project_beta",
			"card.archiveHint": "Write down the judgment you are making now, so a future reader knows whether this is still worth recovering.",
			"card.confirmArchive": "Confirm archive",
			"card.cancel": "Cancel",
			"card.confirmDelete": "Confirm delete",
			"card.edit": "Edit",
			"card.lockedTitle": "Locked: auto-archive never selects it and a manual archive is refused. Click to unlock",
			"card.unlockedTitle": "Lock this memory: auto and manual archiving both leave it alone (lock important personas / preferences)",
			"card.locked": "Locked",
			"card.lock": "Lock",
			"card.archiveLockedTitle": "This memory is locked, so archiving will be refused (unlock first)",
			"card.archiveTitle": "Move into the archive: out of retrieval and the star map, restorable at any time",
			"card.archive": "Archive",
			"card.delete": "Delete",
			"card.deleteAsk": "Delete “{file}”?",
			"card.deleteHint": "Deleting removes the file from the memory directory instead of moving it into the archive — there is no undo and no trash.",
			"card.archivedAtTitle": "Archived at",
			"card.archivedAt": "Archived {at}",
			"card.unknownTime": "(time unknown)",
			"card.reason": "Archive reason: {reason}",
			"card.noReason": "(not written)",
			"card.rawEditNote": "Raw text editing: what follows is the whole file (including frontmatter and archive traces). Saving writes it back unchanged, without regenerating anything.",
			"card.reading": "Reading…",
			"card.saving": "Saving…",
			"card.save": "Save",
			"card.purgeAsk": "Permanently delete “{file}”?",
			"card.purgeWhat": "Permanently delete “{file}”: it is really removed from archive/ and cannot be recovered. To keep it, press Restore first and put it back among the active memories.",
			"card.purgeHint": "After this step no screen can bring the content back — only a backup you kept on disk can.",
			"card.confirmPurge": "Confirm permanent delete",
			"card.candAsk": "Move “{file}” into the archive?",
			"card.candAskHint": "It stops participating in retrieval and the star map; the file moves under archive/ and can be restored at any time.",
			"card.candBatchAsk": "Move the {count} selected memories into the archive?",
			"card.candBatchHint": "Archiving moves files under archive/ (nothing is deleted) and they can be restored at any time.",
			"card.restoring": "Restoring…",
			"card.restore": "Restore",
			"card.purgeTitle": "Remove permanently from archive/, irreversible (restore first to keep it)",
			"card.purge": "Delete permanently",

			"star.cta": "leave a ★",
			// Same unfinished parenthesis on purpose — it is how a person types, not a typo.
			"star.tip": "the author really wants that star (really",
			"star.aria": "Star gezi-wen/sage-mem on GitHub",

			"entry.title": "Interface entries",
			"entry.subtitle": "Choose where Memory management appears. At least one entry stays on.",
			"entry.opt.both": "Show both",
			"entry.opt.sidebar": "Sidebar only",
			"entry.opt.settings": "Settings only",
			"entry.note": "Changes take effect immediately; no restart needed.",
			"entry.sidebarUnsupported": "This host does not support the sidebar entry.",
			"entry.degraded": "The sidebar entry is unavailable on this host, so the Settings entry is shown instead.",
			"entry.legacyHost": "The host module is still the old version; restart DSH to choose Sidebar only.",
			"entry.sidebarHidesSlot": "With this mode, views that third-party plugins inject into the “memory starmap” sub-slot disappear too — they live on the Settings page.",
			"entry.notice.saved": "Interface entries updated",
			"entry.err.noSetSettings": "The host has no setSettings API yet (older plugin version)",
			"entry.err.saveFailed": "Save failed (unknown reason)",

			"error.remote": "remote call failed",
			"error.listFiles": "listFiles RPC failed: {message}",
			"error.noRaw": "The host has no readRaw / writeRaw API yet (older plugin version)",
			"error.noOpenDir": "The host has no openMemoryDir API yet (older plugin version)",
			"error.noArchive": "The host has no archive API yet (older plugin version)",
			"error.noLock": "The host has no setLocked API yet (older plugin version)",
			"error.noRestore": "The host has no restore API yet (older plugin version)",
			"error.noDeleteArchived": "The host has no deleteArchived API yet (older plugin version)",
			"error.noReadArchived": "The host has no readArchived API yet (older plugin version)",
			"error.noWriteArchived": "The host has no writeArchived API yet (older plugin version)",
			"error.noAudit": "The host has no audit API yet (older plugin version)",
			"error.noArchiveCandidates": "The host has no archiveCandidates API yet (older plugin version)",
			"error.noGetSettings": "The host has no getSettings API yet (older plugin version)",
			"error.noConflict": "The host has no conflict API yet (older plugin version)",
			"error.noReadRaw": "The host has no readRaw API yet (older plugin version)",
			"error.noWriteRaw": "The host has no writeRaw API yet (older plugin version)",
			"error.readFailed": "Cannot read {file}: {message}",
			"error.descEmpty": "Description cannot be empty",
			"error.writeRejected": "Write rejected",
			"error.deleteRejected": "Delete rejected",
			"error.deleteNoRevision": "The host did not provide a content revision for this file, so it cannot prove it is deleting the version you saw. Upgrade the plugin and restart DSH first.",
			"error.archiveRejected": "Archive rejected",
			"error.lockRejected": "Lock operation rejected",
			"error.restoreRejected": "Restore rejected",
			"error.saveRejected": "Save rejected",
			"error.skeletonFailed": "Failed to create the index skeleton",
			"error.openDirFailed": "Failed to open the memory directory",
			"error.staleHostExists": "A file with this name already exists: {file} — the host is still on the pre-upgrade sage-mem (the old write protocol has no create semantics), so it was refused and nothing was overwritten",
			"notice.indexExists": "MEMORY.md already exists; it was left unchanged",
			"notice.indexCreated": "MEMORY.md index skeleton created",
			"notice.updated": "Updated {file}",
			"notice.saved": "Saved {file}",
			"notice.rawNew": "Created {file}",
			"notice.staleHostWrite": "Wrote {file} with the legacy protocol — the host still runs the pre-upgrade sage-mem (DSH did not fully exit), so this write skipped the version check; fully quit DSH (including the tray) and reopen to restore",
			"notice.deleted": "Deleted {file}",
			"notice.archived": "Archived {file} — it is now under the Archived view and can be restored at any time",
			"notice.batchPartial": "Archived {done}, {failed} failed: {files}",
			"notice.batchDone": "Archived {done} — they are now in the archive and can be restored at any time",
			"notice.locked": "Locked {file} — auto-archive will not select it and a manual archive will be refused",
			"notice.unlocked": "Unlocked {file}",
			"notice.restored": "Restored {file} — it is back among the active memories",
			"notice.restoredIndexed": "Restored {file} — it is back among the active memories and was added to the index",
			"notice.purged": "Permanently deleted {file} — it is gone from the archive as well and cannot be recovered",

			// ── 2.0.0 contradiction detection: conflict tab / badge / decisions / error codes ──
			"header.conflictOpen": "Conflicts: {count} pending",
			"header.conflictEmpty": "Conflicts: none",
			"header.conflictNotRun": "Conflicts: not loaded",
			"header.conflictSwitch": "Switch to Conflicts to decide",
			"header.conflictClean": "No conflicts pending a decision",
			"header.conflictMissing": "The conflict queue is not loaded yet: click to open (a failure shows the reason)",
			"conflict.title": "Conflict queue",
			"conflict.openCount": "{count} pending",
			"conflict.totalCount": "{count} records in total",
			"conflict.refresh": "Refresh",
			"conflict.refreshing": "Refreshing…",
			"conflict.loading": "Reading the conflict queue…",
			"conflict.intro": "Mark, never delete: invalidating only writes one invalid_at line into the memory frontmatter — the file stays where it is, the body is untouched, and it can be undone. Both sides of an undecided contradiction stay out of injection this round (the memory itself is still readable).",
			"conflict.noApply": "Deciding only lifts the suppression: no body is ever written back from here (the pending text may be based on a stale version; merging by hand is safer).",
			"conflict.empty": "No conflicts to handle. Contradictions are discovered when memories are auto-organized and land here; you can also edit memories by hand.",
			"conflict.broken": "{count} records are broken and were skipped (the rest are listed normally)",
			"conflict.ignored": "{count} files are not conflict records and were ignored",
			"conflict.truncated": "truncated",
			"conflict.truncatedHint": "The host kept only part of the text (truncated); the full content is in the memory file.",
			"conflict.time": "recorded at {at}",
			"conflict.noTime": "recorded time unknown",
			"conflict.pairHint": "The two statements contradict each other: choose which side becomes invalid.",
			"conflict.note": "Note: {note}",
			"conflict.decisionLine": "Decision: {decision} · {at}",
			"conflict.invalidatedFile": "Marked invalid: {file}",
			"conflict.openFileTitle": "Open this memory in the file list",
			"conflict.bodiesToggle": "Show both bodies",
			"conflict.bodiesHide": "Hide both bodies",
			"conflict.bodyIncomingContradiction": "New statement (to keep)",
			"conflict.bodyOnDiskContradiction": "Old statement (to invalidate)",
			"conflict.bodyIncoming": "The version that was going to be written",
			"conflict.bodyOnDisk": "What is currently on disk",
			"conflict.bodyEmpty": "(empty string)",
			"conflict.bodyLimit": "showing the first 2 KB only",
			"conflict.bodyLoading": "Reading bodies…",
			"conflict.warnings": "Read warnings: {list}",
			"conflict.action.invalidate": "Invalidate this side",
			"conflict.action.dismiss": "Mark as decided",
			"conflict.action.undo": "Undo invalidation",
			"conflict.action.remove": "Delete record",
			"conflict.actionMissing": "The host has no conflict.{method} API yet (older plugin version), so this action is disabled",
			"conflict.actionMissingHint": "Older version: missing {methods} — the matching buttons are disabled. Upgrade the plugin, or edit the memory frontmatter by hand (add invalid_at).",
			"conflict.readMissingHint": "Older version: no conflict.read API — the body comparison is disabled, but decisions still work.",
			"conflict.invalidateAsk": "Mark “{file}” as invalid?",
			"conflict.confirmInvalidate": "This writes invalid_at into its frontmatter (reversible); the file stays in place and the body is unchanged.",
			"conflict.confirmInvalidateHint": "Only one frontmatter line changes; nothing is deleted or moved, and updated is left alone.",
			"conflict.undoAsk": "Undo the invalidation of “{file}”?",
			"conflict.confirmUndo": "The invalid_at line (and superseded_by) is removed and it takes part in injection again.",
			"conflict.confirmUndoHint": "Only the line we wrote is removed; every other byte stays the same.",
			"conflict.removeAsk": "Delete this conflict record?",
			"conflict.confirmRemove": "It disappears from the queue and cannot be restored (the memory file is not affected).",
			"conflict.confirmRemoveHint": "Only the record file in the state directory is deleted; the memory itself is untouched.",
			"conflict.confirmYesInvalidate": "Confirm invalidation",
			"conflict.confirmYesUndo": "Confirm undo",
			"conflict.confirmYesRemove": "Confirm delete record",
			"conflict.busy": "Working…",
			"conflict.decision.invalidate": "invalidated",
			"conflict.decision.dismiss": "decided",
			"conflict.decision.keepBoth": "kept both",
			"conflict.kind.contradiction": "Contradiction",
			"conflict.kind.staleVersion": "Version conflict",
			"conflict.kind.externalChange": "External change",
			"conflict.kind.unresolvedMerge": "Unfinished merge",
			"conflict.status.open": "Pending",
			"conflict.status.resolved": "Decided",
			"conflict.status.dismissed": "Dismissed",
			"conflict.code.invalid": "The record or file name is invalid: refresh the list and try again; if it keeps failing, inspect that record in the state directory.",
			"conflict.code.missing": "The record or memory file is gone: refresh the list (another window may have handled it).",
			"conflict.code.malformed": "This record is malformed: delete the record, or inspect the JSON in the state directory by hand.",
			"conflict.code.invalidTransition": "This record already changed state: refresh the list and act on its current state.",
			"conflict.code.staleVersion": "The memory file changed after you opened it: refresh the list and check the latest content before deciding (your changes are not overwritten).",
			"conflict.code.staleDecision": "The validity marker on disk was rewritten by someone else: undoing it would erase their decision, so nothing was changed. Compare invalid_at / superseded_by in the record with the current values before deciding.",
			"conflict.code.writeDenied": "The host refused the write (read-only / sandbox policy): widen DSH write permissions and retry, or add invalid_at to the memory frontmatter by hand.",
			"conflict.code.unsupported": "The host has no usable write API: upgrade the plugin, or add invalid_at to the memory frontmatter by hand.",
			"conflict.code.ioError": "Disk read/write failed: retry later; the record stays pending and no half-written file is left behind.",
			"conflict.code.unknown": "The action failed (unknown error): refresh and try again; if it keeps failing, check the host log.",
			"conflict.code.detail": " (host detail: {detail})",
			"notice.conflictInvalidated": "Marked {file} as invalid — the file stays in place, its frontmatter gained one invalid_at line, and this can be undone",
			"notice.conflictDismissed": "Marked as decided — no memory file was changed",
			"notice.conflictUndone": "Undid the invalidation of {file} — it takes part in injection again",
			"notice.conflictRemoved": "Deleted the conflict record (no memory file was touched)",

			// ── 2.1.0: autodream tab (60-autodream-panel.js) ──
			"ad.tab.run": "Run",
			"ad.tab.settings": "Settings",
			"ad.tab.records": "Records",
			"ad.title": "Autodream",
			"ad.switch.onTitle": "Click to disable",
			"ad.switch.offTitle": "Click to enable",
			"ad.switch.aria": "Enable or disable Autodream",
			"ad.status.running": "Running · {phase}",
			"ad.status.preparing": "preparing",
			"ad.status.idle": "Enabled · idle",
			"ad.status.off": "Disabled",
			"ad.note.what": "Read the whole memory directory: merge duplicates, drop what has been overruled, fix the index and broken links, and turn relative dates into absolute ones.",
			"ad.note.offStop": "Module is off - \"Run now\" is disabled. Turn the switch above back on to run it. Settings and records stay editable.",
			"ad.note.offStopTitle": "Module is off - turn the switch above on first",
			"ad.row.trigger": "Trigger",
			"ad.trigger.manual": "Manual only",
			"ad.trigger.auto": "Run when conditions are met",
			"ad.row.apply": "Changes",
			"ad.apply.report": "Report only",
			"ad.apply.apply": "Rewrite directly (snapshot first)",
			"ad.row.source": "Input",
			"ad.source.memory": "Memory directory only",
			"ad.source.sessions": "Memory + session logs",
			"ad.note.sourceSessions": "Session logs are unpacked for a targeted search — private conversations enter the model context, and token cost is higher. Before consolidating it also picks a few memories that are still being injected but haven't changed for a long time and checks them against recent sessions (at most 5) — so it may occasionally touch an entry you never asked to change. That is reconciliation, not random editing.",
			"ad.note.sourceMemory": "Only the memory files themselves; session logs are never touched.",
			"ad.note.applySnapshot": "Before rewriting, the whole memory directory is snapshotted (under .sage-mem/autodream/snapshots/, one level above memory), so a bad run can be rolled back.",
			"ad.note.reportOnly": "Read-only mode: this run does not even give the model write tools, so it cannot change any file.",
			"ad.row.model": "Model",
			"ad.model.followDefault": "Follow the current session's default model",
			"ad.model.defaultRoute": " ({provider} / {model})",
			"ad.model.currentOutOfCatalog": " (set in config, not in the catalog)",
			"ad.model.placeholder.provider": "provider (blank = follow default)",
			"ad.model.placeholder.model": "model (blank = follow default)",
			"ad.model.saved": "Model saved",
			"ad.action.save": "Save",
			"ad.action.manualEntry": "Enter manually",
			"ad.loadingModels": "Loading the model catalog…",
			"ad.route.bad": "Effective route: unavailable — {error}",
			"ad.route.badFallback": "the host could not resolve provider / model (config is blank and no session default is available)",
			"ad.route.ok": "Effective route: {provider} / {model}",
			"ad.route.fromDefault": " (following default)",
			"ad.route.fromConfig": " (from config)",
			"ad.action.runningNow": "Organizing…",
			"ad.action.runNow": "Organize now",
			"ad.run.steps": "Ran {count} rounds · {phase}",
			"ad.run.hoursSince": "Last organized {hours} hours ago",
			"ad.run.never": "Never organized",
			"ad.run.progress": "Round {step}: {tools}",
			"ad.run.stepDone": "done",
			"ad.toolSep": ", ",
			"ad.errSep": "; ",
			"ad.progressSep": " · ",
			"ad.last.prefix": "Last {at} · {result}",
			"ad.last.ok": "succeeded",
			"ad.last.applied": ", rewrote {count} files",
			"ad.last.reportOnly": " (report only)",
			"ad.last.problems": " · structural issues {before} → {after}",
			"ad.last.tokens": " · tokens {in} / {out}",
			"ad.last.failed": " failed: {error}",
			"ad.unknown": "unknown",
			"ad.last.truncated": " · ⚠ report was truncated",
			"ad.last.retried": " · completed after {count} zero-body retries",
			"ad.last.continuations": " · {count} continuation rounds",
			"ad.last.report": " · report {name}",
			"ad.limits.title": "Injection limits",
			"ad.limits.pending": "changes pending",
			"ad.limits.restartWarn": "⚠ These values are fixed at DSH startup — restart DSH for them to apply. Each row below shows “current → after restart”.",
			"ad.limits.restartNote": "These values are fixed at DSH startup: saving requires a DSH restart to take effect — so each row shows both “currently effective” and “after restart”.",
			"ad.limits.diagTitle": "⚠ {count} problem(s) with these limits (environment variables / defaults are in effect)",
			"ad.limits.diagNote": "The lines below are the host's own words. Fixing the values in this panel only covers part of it — bad values in environment variables and settings.json must be cleared too.",
			"ad.limit.maxResults": "Memories per injection",
			"ad.limit.maxChars": "Characters per memory",
			"ad.limit.maxBaseline": "baseline slots",
			"ad.limit.maxSessionBytes": "Bytes per session",
			"ad.limit.staleDays": "Freshness threshold",
			"ad.unit.items": "items",
			"ad.unit.chars": "chars",
			"ad.unit.bytes": "bytes",
			"ad.unit.days": "days",
			"ad.unit.copies": "copies",
			"ad.limit.labelTitle": "{unit} · range {lo}–{hi}",
			"ad.limit.inputTitle": "range {lo}–{hi} {unit}",
			"ad.limit.diff": "current {current} → after restart {pending}",
			"ad.limit.range": "range {lo}–{hi}",
			"ad.limit.current": " · currently {current}",
			"ad.action.saving": "Saving…",
			"ad.action.saveLimits": "Save injection limits",
			"ad.limits.saveHint": "Requires a DSH restart to take effect",
			"ad.reserved.title": "Reserved-name protection",
			"ad.reserved.subtitle": "Files in this list never take part in injection",
			"ad.reserved.note": "The two built-in names are fixed and cannot be removed; you can add your own below (file name only, no path). Requires a DSH restart to take effect.",
			"ad.reserved.fixedSuffix": " · fixed",
			"ad.reserved.fixedTitle": "Built-in and fixed; cannot be removed",
			"ad.reserved.removeTitle": "Remove {name} from the list",
			"ad.reserved.empty": "(no reserved names of your own yet)",
			"ad.reserved.placeholder": "e.g. project_notes.md (must be a .md file name)",
			"ad.action.addToList": "Add to list",
			"ad.advanced": "Advanced",
			"ad.adv.autoTrigger": "Auto trigger",
			"ad.adv.since": "At least",
			"ad.adv.hoursAndSessions": "hours since last run, and at least",
			"ad.adv.sessionsUpdated": "sessions with updates meanwhile",
			"ad.adv.maxSteps": "Max rounds",
			"ad.adv.stepNote": "one round = one model call plus the tool calls it makes",
			"ad.adv.maxOutput": "Max output per call",
			"ad.adv.maxOutputNote": "tokens (thinking and body share this budget; raise it first when reports get truncated)",
			"ad.adv.keepSnapshots": "Keep snapshots",
			"ad.adv.paths": "Config and state: {path}",
			"ad.records.snapshots": "Rollback points",
			"ad.records.countSnaps": "{count}",
			"ad.action.refresh": "Refresh",
			"ad.row.rollbackScope": "Rollback scope",
			"ad.scope.files": "Restore only the files this run touched",
			"ad.scope.all": "Return the whole directory to that moment",
			"ad.note.rollback": "Before rolling back, the whole memory directory is snapshotted again as a protection copy — so the rollback itself can be undone. Extra files are only moved into archive/, never deleted.",
			"ad.snap.empty": "No rollback points yet — run once with “Rewrite directly” and one appears.",
			"ad.snap.legacyLabel": "Legacy snapshot",
			"ad.snap.runLabel": "Run {id}",
			"ad.snap.protectionLabel": "Rollback protection",
			"ad.snap.meta": "{at} · {files} files",
			"ad.snap.legacyBadge": "Legacy",
			"ad.action.rollback": "Roll back",
			"ad.snap.confirmTitle": "Roll back to {at}?",
			"ad.snap.confirmScope": "Scope: {scope}",
			"ad.snap.scopeAll": "Return the whole directory to that moment — files that exist now but not in the snapshot are moved into archive/ (not deleted)",
			"ad.snap.scopeFiles": "Restore only the files that run touched — files created by it move into archive/, files it archived move back to the top level",
			"ad.snap.confirmSuffix": ". A protection snapshot is taken first, so this step can itself be undone.",
			"ad.action.rollingBack": "Rolling back…",
			"ad.action.confirmRollback": "Confirm rollback",
			"ad.rb.rolledBack": "Rolled back to {at}: restored {restored} files, moved away {parked}",
			"ad.rb.skipped": ", skipped {count} (see the rollback report)",
			"ad.rb.protection": " · protection snapshot {id}",
			"ad.rb.report": " · report {name}",
			"ad.records.runs": "Organization records",
			"ad.records.countRuns": "{count}",
			"ad.records.runsNote": "Every run leaves a declaration: what changed, why, and which ideas were rejected. Click one to read the full text.",
			"ad.records.runsEmpty": "No organization records yet — run once and one appears.",
			"ad.badge.apply": "Rewritten",
			"ad.badge.report": "Report only",
			"ad.run.changes": "{count} changes",
			"ad.run.reportName": "report {name}",
			"ad.run.rolledBack": "Rolled back",
			"ad.run.rolledBackAt": "Rolled back · {at}",
			"ad.action.collapse": "Collapse",
			"ad.action.showDeclaration": "Show declaration",
			"ad.records.reports": "Past reports",
			"ad.records.countReports": "{count}",
			"ad.records.reportsEmpty": "No reports yet — run once and one appears. Reports live under memory/autodream/ and never mix into the memory list.",
			"ad.action.view": "View",
			"ad.loading": "Loading…",
			"ad.empty": "(empty)",
			"ad.emptyDeclaration": "(that run left no declaration body)",
			"ad.err.readFailed": "Read failed: {error}",
			"ad.err.rollbackFailed": "Rollback failed: {error}",
			"ad.unknownReason": "unknown reason",
			"ad.err.startFailed": "Failed to start",
			"ad.notice.started": "Organization started — progress refreshes every 2 seconds",
			"ad.err.remoteUnavailable": "remote.autodream is unavailable — the host side of the plugin may have failed to load; check the DSH startup log",
			"ad.err.noInterface": "The host has no {name} API (older version?)",
			"ad.err.noSetSettings": "The host has no setSettings API yet (older plugin version)",
			"ad.err.limitInteger": "{label} must be an integer",
			"ad.err.limitRange": "{label} must be between {lo}–{hi}",
			"ad.err.notSaved": "Not saved — {detail}",
			"ad.err.saveRejected": "Save rejected",
			"ad.notice.limitsSaved": "Saved — restart DSH for it to take effect",
			"ad.err.reservedRejected": "Reserved-name list rejected",
			"ad.notice.reservedSaved": "Reserved-name list saved — restart DSH for it to take effect",
			"ad.err.reservedNeedName": "Enter a file name first, e.g. project_notes.md",
			"ad.err.reservedBadName": "A reserved name must be a .md file name (no path): {name}",
			"ad.err.reservedDup": "{name} is already in the list",
			"ad.note.modelCatalogUnavailable": "The model catalog is unavailable ({error}) — enter provider and model below by hand.",

			// ── 2.10.1 size governance: files excluded from tidying (65-tidy-scope.js) ──
			"ad.tidyScope.title": "Files excluded from tidying",
			"ad.tidyScope.count": "{on} of {total} protected",
			"ad.tidyScope.note1": "Checked files are never trimmed or compressed by size governance — Autodream and trim_memory both skip this list.",
			"ad.tidyScope.note2": "The two built-in names (index / session log) cannot be unchecked; restart DSH for a save to take effect.",
			"ad.tidyScope.builtin": "built-in, cannot uncheck",
			"ad.tidyScope.missing": "file not found",
			"ad.tidyScope.locked": "locked",
			"ad.tidyScope.search": "Search file names…",
			"ad.tidyScope.noMatch": "No matching file names",
			"ad.tidyScope.save": "Save excluded-from-tidying files",
			"ad.tidyScope.saving": "Saving…",
			"ad.tidyScope.saved": "Saved — restart DSH for it to take effect",
			"ad.tidyScope.savedNow": "Saved (the host says no restart is needed)",
			"ad.tidyScope.restartHint": "Restart DSH for a save to take effect",
			"ad.tidyScope.dirty": "Unsaved changes",
			"ad.tidyScope.noSettings": "The host has no settings API (older version) — this block is read-only",
			"ad.tidyScope.errList": "Could not read the file list: {error}",
			"ad.tidyScope.notApplied": "The list the host returned differs from what was just saved — reload and try again",

			// ── 2.1.0: auto-archive settings (62-archive-settings.js) ──
			"archive.title": "What auto-archive does",
			"archive.intro1": "Memories that have not been injected for too long are moved into archive/ — never deleted, always recoverable. This page decides how long counts as idle, and whether it may actually act.",
			"archive.intro2": "It does not call a model: candidates are computed purely from the access ledger's day counts, so the same input always yields the same result.",
			"archive.intro3": "To see what would be collected right now: Files → “Tools ▾” → Archive candidates.",
			"archive.modeTitle": "Auto-archive",
			"archive.modeField": "Mode",
			"archive.switch.onTitle": "Turn auto-archive off (no file is touched while it is off)",
			"archive.switch.offTitle": "Turn auto-archive on",
			"archive.status.on": "On · {mode}",
			"archive.status.off": "Off (no file is touched)",
			"archive.note.offStop": "Off: not a single file is touched - candidates are only listed for you to act on. The switch is the only way to turn it off; settings and records stay editable.",
			"archive.mode.off": "Off",
			"archive.mode.report": "Report only",
			"archive.mode.auto": "Run when conditions are met",
			"archive.cost.off": "Off: no file is touched.",
			"archive.cost.report": "Report only is the most conservative option: it merely lists what would be collected in the report and touches no file.",
			"archive.cost.auto": "Run when conditions are met really moves memories into archive/ — moved, never deleted, and recoverable at any time.",
			"archive.degrade": "Note: “Autodream → Changes” is currently report only — this option degrades to report only and will not touch any file.",
			"archive.th.title": "How many idle days before a memory may be archived",
			"archive.th.project": "Project",
			"archive.th.reference": "Reference",
			"archive.th.user": "User",
			"archive.th.hintProject": "project_* not injected for this many days in a row → candidate",
			"archive.th.hintReference": "reference_* same (documents usually outlive projects)",
			"archive.th.hintUser": "user_* same (be extra careful with persona-type memories)",
			"archive.loadingConfig": "Reading config…",
			"archive.action.save": "Save archive conditions",
			"archive.action.saving": "Saving…",
			"archive.note.immediate": "Takes effect immediately, no DSH restart needed",
			"archive.note.thresholds": "Days are counted from the access ledger (when this memory was last injected to the model). feedback_* is never selected; locked memories are never selected either.",
			"archive.err.noConfig": "The host has no autodream config API yet (older plugin version)",
			"archive.err.readConfig": "Could not read the Autodream config",
			"archive.err.readFailed": "Failed to read config: {error}",
			"archive.err.saveFailed": "Save failed: {error}",
			"archive.err.notApplied": "Save did not take effect: {error}. setConfig ignores invalid values and keeps the old ones — try again, or check the DSH startup log.",
			"archive.notice.modeSet": "Auto-archive set to “{mode}”",
			"archive.err.modeStill": "Config still says “{mode}”",
			"archive.unknown": "unreadable",
			"archive.err.thresholdBad": "{label} threshold must be between 1 and 3650 days (currently “{value}”)",
			"archive.notice.thresholdsSaved": "Archive conditions saved",
			"archive.err.thresholdStill": "{label} is still {value}",

			// ── Health · copy the fix prompt (2.6.0) ──
			"header.copyFixPrompt": "Copy fix prompt",
			"header.copyHealthTitle": "Turn these {count} items into a prompt you can paste to the agent (it fixes the audit problems and only advises on conflicts)",
			"toast.copied": "Fix task copied — paste it to the agent in the conversation",
			"prompt.copyFailedTitle": "Copy failed — copy this prompt by hand",
			"prompt.copyFailedHint": "Click the box to select it all, then press Ctrl+C",
			"prompt.close": "Close",

			// ── 2.12.0 initial memory (the prompt + the copy reminder) ──
			"guide.title": "Initial memory: let the agent scaffold the library",
			"guide.status.empty": "the library is still empty",
			"guide.status.filled": "the library already has content",
			"guide.status.copied": "copied to the clipboard",
			"guide.expand": "Expand",
			"guide.collapse": "Collapse",
			"guide.why1": "This prompt only says what to do this time: how to write the index, how to keep the log, which three starter memories to create. The mechanics (frontmatter, the four prefixes, retrieval and injection) live in the bundled skill and are not repeated here.",
			"guide.why2": "sage-mem never writes a memory for you. Copy this, paste it to the agent in the conversation, and let the agent look at what you already have before it decides to create a file or only add a line — existing files are never overwritten.",
			"guide.copy": "Copy prompt",
			"guide.copy.again": "Copy again",
			"guide.download": "Download .md",
			"guide.hint": "Paste it to the agent in the conversation after copying.",
			"guide.closedNote": "Your library already has content — expand this when you want the agent to fill in the gaps.",
			"guide.notice.title": "Copied — the next step is yours",
			"guide.notice.step1": "1. Go back to the conversation and paste the whole prompt to the agent.",
			"guide.notice.step2": "2. The agent first lists the memories you already have, then only fills in what is missing: index, log, three starter memories.",
			"guide.notice.hint": "It never overwrites an existing file, and it asks you when unsure.",
			"guide.notice.ok": "Got it",

			// ── 2.11.0 to-do board (right-sidebar tab + its lab card) ──
			"todo.tabTitle": "To-dos",
			"todo.guide.title": "To-dos",
			"todo.guide.desc": "Cross-session to-dos: tick, add, edit",
			"todo.fallbackSection": "Unsorted",
			"todo.stat": "{open} open · {done} done · {sections} groups",
			"todo.refresh": "Refresh",
			"todo.expandAll": "Expand all",
			"todo.search.placeholder": "Search the list…",
			"todo.search.count": "{count} match(es)",
			"todo.search.none": "No matching item",
			"todo.collapseAll": "Collapse all",
			"todo.more": "More",
			"todo.less": "Less",
			"todo.empty.file": "{file} is not in the memory directory yet — this board reads that one file.",
			"todo.empty.section": "Nothing in this group yet",
			"todo.empty.done": "Nothing pending deletion: tick an item and it moves here",
			"todo.add.placeholder": "Add an item, Enter to save",
			"todo.doneGroup": "Done, pending deletion",
			"todo.action.check": "Mark done (moves the item into the pending-deletion block)",
			"todo.action.uncheck": "Undo done (moves it back to its group)",
			"todo.action.edit": "Edit",
			"todo.action.save": "Save",
			"todo.action.cancel": "Cancel",
			"todo.action.delete": "Delete",
			"todo.action.clearDone": "Clear all ({count})",
			"todo.action.undo": "Undo",
			"todo.action.redo": "Redo",
			"todo.notice.added": "Added",
			"todo.notice.edited": "Saved",
			"todo.notice.movedToDone": "Done: moved into {group}",
			"todo.notice.restored": "Moved back to its group",
			"todo.notice.deleted": "Deleted",
			"todo.notice.redone": "Redone",
			"todo.notice.cleared": "Cleared {count} pending-deletion item(s)",
			"todo.notice.stale": "The file changed elsewhere; reloaded. This edit was not saved.",
			"todo.notice.degraded": "Host predates this version: the write had no revision check — verify the content.",
			"todo.notice.undo": "Reverted the last edit",
			"todo.notice.undoStale": "The file changed elsewhere, so undo / redo was cancelled (reloaded)",
			"todo.err.noRemote": "This host exposes no memory remote, so the to-do file cannot be read",
			"todo.err.read": "Cannot read the to-do file: {error}",
			"todo.err.write": "Write rejected: {error}",
			"todo.err.noArchive": "This host exposes no readRaw / writeRaw remote, so the log cannot be appended",
			"todo.err.archive": "Could not move items into the log: {error}",
			"todo.filter.open": "Open",
			"todo.filter.openTitle": "Show open items only (the pending-deletion block stays: it is a queue to clear)",
			"todo.filter.all": "All",
			"todo.filter.allTitle": "Also show legacy - [x] lines left in the file",
			"todo.undoDepth.label": "Undo limit",
			"todo.undoDepth.option": "{n} steps",
			"todo.action.undoTitle": "Undo the last edit (stack depth {depth}; in-memory only)",
			"todo.action.archive": "Move to log ({count})",
			"todo.action.archiveConfirm": "Confirm move ({count})",
			"todo.action.archiveConfirm.title": "Appends to {file} and removes {count} line(s) from the list; this cannot be undone",
			"todo.notice.archived": "Moved {count} item(s) into {file} and removed them from the list (this cannot be undone)",
			"todo.notice.archivedDup": "Those items were already in {file}; only the list lines were removed",
			"todo.notice.archiveStale": "{count} item(s) were appended to the log, but the list changed elsewhere: its lines were NOT removed. Refresh and click again — duplicates are skipped.",
			"todo.disabled.title": "The to-do board is switched off in the lab settings",
			"todo.disabled.hint": "Turn it on: Settings → Memory management → Lab → To-do board",
			"todo.cp.title": "Open items in checkpoints (read-only)",
			"todo.cp.note": "From the open-work section of tasks/*/WORKING.md. Display only — edit the checkpoint itself.",
			"todo.cp.truncated": "More tasks or items exist than shown (display cap)",
			"todo.cp.skipped": "{count} task(s) could not be read and were skipped",
			"todo.lab.title": "To-do board (experimental)",
			"todo.lab.switch": "Enable the to-do board",
			"todo.lab.switch.title": "Adds a To-dos tab to the right sidebar",
			"todo.lab.what": "Renders project_session-state.md (the cross-session to-do list) as cards: ticking moves the item into the pending-deletion block; adding, editing and deleting touch that line only — every other byte stays as it is.",
			"todo.lab.live": "Takes effect immediately, no restart (unlike MMR above). The file stays the only source of truth: edit it directly and the board follows within 4 seconds.",
			"todo.lab.unsupported": "This host has no right sidebar (sidebarRightTabs), so the switch does nothing here.",
			"todo.lab.status.on": "On",
			"todo.lab.status.off": "Off (default)",
			"todo.lab.onNotice": "On: the to-do board is in the right sidebar's + menu",
			"todo.lab.offNotice": "Off: the card is gone; an open tab now shows the closed state",
			"todo.lab.rejected": "The host rejected the setting",

			// ── 2.17.0：pre-compaction memory reminder (moved to Automation in 3.6.0) ──
			"pre.compact.title": "Memory reminder before compaction",
			"pre.compact.switch": "Enable the pre-compaction reminder",
			"pre.compact.switch.title": "Drops a reminder into the conversation as the context approaches the auto-compaction trigger",
			"pre.compact.what1": "When the context fills up, the host condenses earlier turns into a summary — and the details it drops are gone for good. This switch makes sage-mem drop a reminder before that happens, so the model can write down what deserves to survive across sessions.",
			"pre.compact.what2": "It only reminds; it never writes for you. What to keep (and whether to keep anything) stays the model's call, and the reminder says plainly that it can be ignored.",
			"pre.compact.what3": "The trigger is computed, not guessed: it uses the same formula as the host's auto-compaction engine. Takes effect immediately, no restart; when off it does not even measure the context.",
			"pre.compact.lead": "Lead time",
			"pre.compact.unit": "percentage points",
			"pre.compact.hint.lead": "How many points before the host's auto-compaction trigger to remind. The default trigger is 90% of the window, so a lead of 8 reminds at 82%. Range 3–20.",
			"pre.compact.status.on": "On · {value} points early",
			"pre.compact.status.off": "Off (default)",
			"pre.compact.notice.on": "On: it will remind the next time the context approaches the trigger",
			"pre.compact.notice.off": "Off",
			"pre.compact.notice.lead": "Lead time saved as {value} percentage points",
			"pre.compact.err.range": "Lead time must be an integer between 3 and 20",
			"pre.compact.err.noSettings": "This host exposes no settings API",

			// ── 3.5.2：timeline stage-complete memory self-check (moved to Automation in 3.6.0) ──
			"timeline.nudge.title": "Timeline stage reminder",
			"timeline.nudge.switch": "Enable the Timeline stage reminder",
			"timeline.nudge.switch.title": "When a stage completes in the official Timeline plugin, remind the model to check whether anything belongs in long-term memory",
			"timeline.nudge.what1": "Requires the official Timeline plugin: when a stage is marked done in its task tree, sage-mem adds one very short line to the next step, asking whether anything there belongs in long-term memory.",
			"timeline.nudge.what2": "It only reminds; it never writes for you. If Timeline is not installed or enabled, or no stage completed this turn, nothing happens.",
			"timeline.nudge.what3": "Off by default; changes take effect immediately without a restart.",
			"timeline.nudge.status.on": "On",
			"timeline.nudge.status.off": "Off (default)",
			"timeline.nudge.notice.on": "On: it will remind when a stage completes",
			"timeline.nudge.notice.off": "Off",
			"timeline.nudge.err.noSettings": "This host exposes no settings API",

			// ── 3.2.x：写后体检（3.6.0 起住在自动整理页）────────────────
			"hygiene.lab.title": "Post-write check",
			"hygiene.lab.switch": "Enable the post-write check",
			"hygiene.lab.switch.title": "After a memory file is written, re-read it to check its format, add a missing index line, and flag near-duplicates",
			"hygiene.lab.what1": "Right after the model writes a memory, sage-mem reads it back: whether the frontmatter parses, whether type/description are missing, and whether MEMORY.md indexes it. Clear-cut issues produce a one-step notice and are recorded in hygiene.json under the state directory.",
			"hygiene.lab.what2": "It never replaces the write, edits memory bodies, merges or deletes. A missing index entry only appends one line to MEMORY.md; near-duplicate hints are limited to high-confidence evidence, with no fuzzy scoring.",
			"hygiene.lab.what3": "Off by default: while off it writes nothing, shows nothing and touches no index. Takes effect immediately, no restart.",
			"hygiene.lab.status.on": "On",
			"hygiene.lab.status.off": "Off (default)",
			"hygiene.lab.notice.on": "On: the next memory write will be checked",
			"hygiene.lab.notice.off": "Off: no more checks or ledger writes",
			"hygiene.lab.err.noSettings": "This host exposes no settings API",
			// ── DSH native theme (2026-12-18): strings for new parts ──
			"dist.title": "Current scope",
			"dist.hint": "Click a segment to filter by type; click again to clear",
			"dist.scopeActive": "Active",
			"dist.scopeArchived": "Archived",
			"dist.scopeAll": "All",
			"dist.unit": "{count} items",
			"dist.pick": "{label} {count} items · {pct}% · click to show only this type",
			"dist.unpick": "{label} {count} items · {pct}% · click to clear this type filter",
			"spark.title": "Files changed in the last {count} runs",
			"spark.legend.apply": "Rewritten",
			"spark.legend.report": "Report only",
			"spark.note": "Hover a bar for its date and number of changed files",
			"spark.noteTokens": "Latest run tokens {in:num} / {out:num}; older records carry no token counts",
			"spark.tip": "{at} · {mode} {count} files{extra}",
			"spark.aria": "Last {count} runs, files changed: {nums}",
			"hsum.health": "Health",
			"hsum.healthTitle": "Health = 100 − (structure issues + open conflicts) ÷ (scanned + open conflicts) × 100, rounded",
			"hsum.scanned": "Scanned",
			"hsum.indexArchived": "Index {index} entries · Archive {archived} items",
			"hsum.problems": "Structure issues",
			"hsum.problemsSub": "Links, frontmatter and line endings",
			"hsum.conflicts": "Open conflicts",
			"hsum.conflictsSub": "Contradictions found by Auto-dream land in the queue below",
			"hsum.conflictsWarn": "Contradictions need a decision; see the conflict queue below",
			"hsum.ringAria": "Health {score}%",
			"hsum.ringAriaWarn": "Health {score}%, {count} open conflicts",
			"mmr.rangeAria": "Dedup strength slider (50–90%, default 70)",
			"mmr.tickDefault": "70 · default",
			"mmr.descLow": "50 · avoid duplicates more aggressively",
			"mmr.descHigh": "90 · closer to the original ranking",
			"mmr.enterHint": "Press Enter or leave the field to save",
			"cov.title": "Current rule coverage",
			"cov.num": "{n} / {total} active memories",
			"cov.footOn": "On: the read-only endpoint exports only these items",
			"cov.footOff": "External access is off — this is the range that will be exported once enabled; picks are saved first",
			"cov.footUnknown": "External access is off — the host applies the allowlist when enabled",
			"cov.aria": "Current rule coverage {n} / {total}",
		};

		/**
		 * Local placeholder fill, used only when the host has no locale service.
		 * Mirrors the locale runtime: `{name}` is replaced, unknown names stay.
		 */
		function i18nFill(template, params) {
			if (!params) return template;
			return String(template).replace(/\{(\w+)\}/g, function (match, name) {
				return Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match;
			});
		}

		/** The zh dictionary is the fallback: a host without locale renders today's UI. */
		function i18nZh(key, params) {
			return i18nFill(Object.prototype.hasOwnProperty.call(ZH, key) ? ZH[key] : key, params);
		}

		// Bound in `apply` when (and only when) the host provides the locale service.
		let t = i18nZh;

		/** Known type ids get translated; unknown frontmatter values stay visible. */
		function typeLabel(id) {
			const key = "type." + String(id);
			return Object.prototype.hasOwnProperty.call(ZH, key) ? t(key) : String(id);
		}

		/** Same for the tab names used in the directory tooltip. */
		function tabLabel(id) {
			const key = "tab." + String(id);
			return Object.prototype.hasOwnProperty.call(ZH, key) ? t(key) : "";
		}

		/**
		 * Register the dictionaries and bind `t`, optionally.
		 *
		 * `locale` is NOT a hard dependency (it is absent in older hosts, the
		 * render harness and the unit tests): without it everything above keeps
		 * rendering from `ZH`. Registration goes through `ctx.effect`, so the
		 * dictionary is withdrawn when this plugin is disposed.
		 */
		function setupI18n(ctx) {
			let locale = null;
			try {
				if (ctx && typeof ctx.get === "function") locale = ctx.get("locale");
				if (!locale && ctx && ctx.locale) locale = ctx.locale;
			} catch (e) {
				locale = null;
			}
			if (!locale || typeof locale.bind !== "function") return false;
			const install = function () {
				let dispose = null;
				if (typeof locale.register === "function") {
					dispose = locale.register(NS, { zh: ZH, en: EN });
				} else {
					return null;
				}
				t = locale.bind(NS);
				return dispose;
			};
			if (typeof ctx.effect === "function") ctx.effect(install, "sage-mem: i18n " + NS);
			else install();
			return true;
		}
		// ── 库健康：把「要处理的事」整理成能给智能体的提示词（2.6.0）──────────
		//
		// 为什么是「复制」而不是「一键修」：体检与冲突都是只读面 —— 改哪一条、标哪一方
		// 由人定。智能体该拿到的是一份**可执行的清单**，而不是让面板替人去改文件。
		//
		// 为什么生成放在客户端、不新增 remote：整段文本只由「界面已经拿到的体检 / 冲突
		// 数据」拼出来，宿主半身一个字段都不用加 —— 升级界面不需要重启宿主，也不牵动
		// typert 契约（那套 manifest 按包名缓存、进程内不失效，加 wire 参数最容易出事）。
		//
		// **一颗按钮、两段内容**（2026-11-10 定）：界面只留一颗「复制修复提示词」，
		// 但提示词里必须把 A（体检问题：要修）与 B（待裁决的矛盾：只判断）**分开写清楚** ——
		// 两段的纪律是相反的，混成一段智能体很容易把「只判断」做成「顺手改了」。
		//
		// 提示词正文**暂只出中文**：体检卡与冲突卡本身仍是硬编码中文（D31 遗留），
		// 半翻译的提示词只会更怪。按钮文案 / title / 提示条走 i18n，正文等 i18n 批次
		// 连同那两卡一起翻（见 docs/decisions.md D40）。

		/** 每类最多列多少条：再多就让智能体自己看面板，不把剪贴板撑爆。 */
		const AUDIT_PROMPT_MAX_ITEMS = 50;

		/**
		 * 体检的九类硬问题（**唯一一份**：体检面板的分节与提示词共用）。
		 *
		 * 面板（`client/50-shared-ui.js` 的 `AuditPanel`）用 `title` + `sub` 渲染成
		 * 「索引悬空（索引里有、文件没了）」，提示词用 `title` + `fix` 渲染成
		 * 「【索引悬空】…怎么改」。**`item` 是两处共用的一份**：面板上看到的每一行，
		 * 就是粘给智能体的那一行 —— 改一处不会只改半边。
		 *
		 * 顺序 = `lib/autodream/audit.js` 里 problems 的计数顺序，别按字母重排。
		 */
		const AUDIT_SECTIONS = [
			{
				field: "dangling", title: "索引悬空", sub: "索引里有、文件没了",
				fix: "索引里有、文件不存在 —— 从索引删掉这一行；若是文件被误删，把文件补回来",
				item: function (x) { return String(x.file == null ? "" : x.file); },
			},
			{
				field: "unlisted", title: "漏索引", sub: "文件在、索引里没有",
				fix: "文件在、索引里没有 —— 在索引里补一行 `- [标题](文件.md) — 一句话`",
				item: function (x) { return String(x.file == null ? "" : x.file); },
			},
			{
				// 2.14.0：这一类**已经算进 problems** 却一直没有渲染位置 —— 于是「问题 N」
				// 徽标亮着、清单里一行都没有（只有大小写敏感的卷上才会出现，但一旦出现就是哑的）。
				field: "indexConflicts", title: "索引有多份变体", sub: "同一目录里同时存在多个大小写变体",
				fix: "只保留一份索引（通常是 MEMORY.md），把多余的变体改名或删掉 —— 它们的内容可能不一样，先各自看一眼",
				item: function (x) { return String(x.file == null ? "" : x.file); },
			},
			{
				field: "typeMismatch", title: "type 与前缀对不上", sub: "",
				fix: "本库以前缀为准，改 frontmatter 的 type（确实该换类型的再改文件名）",
				item: function (x) {
					return String(x.file == null ? "" : x.file) +
						" · type=" + String(x.type == null ? "" : x.type) +
						"，文件名前缀=" + String(x.prefix == null ? "" : x.prefix);
				},
			},
			{
				field: "crlf", title: "行尾是 CRLF", sub: "",
				fix: "转成 LF，正文一个字节都不要改",
				item: function (x) { return String(x.file == null ? "" : x.file); },
			},
			{
				field: "brokenLinks", title: "双链断链", sub: "",
				fix: "改指向真实存在的文件名，或去掉链接只留文字",
				item: function (x) {
					return String(x.file == null ? "" : x.file) + " → [[" + String(x.target == null ? "" : x.target) + "]]";
				},
			},
			{
				field: "hashHazards", title: "未加引号的「空格+#」", sub: "",
				fix: "这个值会被 YAML 当注释吞掉 —— 给它加引号",
				item: function (x) {
					return String(x.file == null ? "" : x.file) + " · " + String(x.line == null ? "" : x.line);
				},
			},
			{
				field: "noFrontmatter", title: "没有 frontmatter", sub: "",
				fix: "按该文件的类型补 name / description / metadata",
				item: function (x) { return String(x.file == null ? "" : x.file); },
			},
			{
				field: "unreadable", title: "读不出来", sub: "",
				fix: "先报给我，不要凭猜重写",
				item: function (x) { return String(x.file == null ? "" : x.file); },
			},
			{
				// 归档中途崩溃留下的私有名残留：它不是一条记忆（扫描 / 注入都不认），
				// 但里面可能是用户唯一一份内容 —— 所以要在体检里露头，而不是隐形。
				field: "strays", title: "归档残留", sub: "内容可能还在，请确认后改回 .md 或删除",
				fix: "归档中途崩溃留下的私有名，内容可能还在 —— 先问我，再决定改回 .md 还是删除",
				item: function (x) { return String(x.file == null ? "" : x.file); },
			},
			{
				// 2.14.0：体积这一项原先也不在分节表里 —— force 档计数进了 problems，
				// 面板却没有位置显示是哪几条（与上面 indexConflicts 同一个缺口）。
				// warn / force 都列（面板要看见「该处置了」），但只有 force 进 problems。
				field: "oversize", title: "超线体积", sub: "≥40 KB 必须处置，16 KB 起只提醒",
				fix: "能拆一节就 archive_segment，拆不开就 write_memory 压缩（正文别为了省行删事实）",
				item: function (x) {
					const lv = String(x.level == null ? "" : x.level) === "force" ? "必须处置" : "提醒";
					return String(x.file == null ? "" : x.file) + " · " + fmtSize(typeof x.bytes === "number" ? x.bytes : 0) + " · " + lv;
				},
			},
		];

		/**
		 * 体检的**提示类**（不计入 problems）—— 面板与提示词共用同一份（2.6.0 的教训：
		 * 两处各写一份标题，久了就会出现「面板说 8 条、复制出去只有 6 条」）。
		 *
		 *   · `note` 给面板的一句「为什么不用管 / 该怎么处置」；
		 *   · `fix`  给提示词的行动口径（纪律必须写死：归档不是删除、索引只报不改）。
		 *
		 * 2.14.0 新增两类：孤儿归档件（治理发现的死件）、索引瘦身提案（只报不改）。
		 */
		const AUDIT_HINTS = [
			{
				field: "archivedLinks",
				title: "指向已归档（提示，不计入问题）",
				note: "归档不是删除：这些链接的目标还在档案馆里躺着，恢复它链接就活了 —— 不用改。",
				fix: "归档不是删除，目标还在档案馆里 —— 能改成指向现有活动记忆就改；改不了就保持原样，不要为此恢复归档，也不要删掉链接所在的记忆",
				item: function (x) {
					return String(x.file == null ? "" : x.file) + " → [[" + String(x.target == null ? "" : x.target) + "]]";
				},
			},
			{
				field: "orphans",
				title: "孤儿归档件（提示，不计入问题）",
				note: "「原件已不在」= 这段旧内容所属的那条记忆没了；「内容相同」= 整理时留了两份 —— 恢复还是删，你定。",
				fix: "这两类都**先别动手**：no_source 的先确认原件该不该恢复（可能是有意删掉的）；duplicate 的两份都要读一遍，可能是「新版 + 旧版」而不是重复。拿不准就原样留着，归档件不影响检索",
				item: function (x) {
					const f = String(x.file == null ? "" : x.file);
					if (String(x.kind == null ? "" : x.kind) === "duplicate") {
						return f + " 与 " + String(x.with == null ? "?" : x.with) + " 内容完全相同";
					}
					return f + " ← 原件 " + String(x.from == null ? "?" : x.from) + " 已不在";
				},
			},
			{
				field: "indexProposals",
				title: "索引瘦身提案（只报不改）",
				note: "MEMORY.md 是每轮注入的入口，插件不自动改它 —— 要动就复制修复提示词，按行号改，改前先落一份 .bak。",
				// dangling 与上面「索引悬空」是**同一批条目**（这里只是补上行号），不重复算两件事；
				// 真正只有这里才有的是 long_line（超长行）。
				fix: "只改**下面点到行号**的地方：dangling 那几行与上面「索引悬空」是同一批，这里多给行号，别当成两件事；long_line 那行压成「一句描述 + 指针」。动 MEMORY.md 之前先把它备份成 MEMORY.md.bak-<时间戳>，改完把改动的行贴给我",
				item: function (x) {
					const line = "第 " + String(x.line == null ? "?" : x.line) + " 行";
					if (String(x.kind == null ? "" : x.kind) === "dangling") return line + " 指向不存在的 " + String(x.target == null ? "?" : x.target);
					return line + " " + String(x.chars == null ? "?" : x.chars) + " 字：" + String(x.head == null ? "" : x.head);
				},
			},
		];

		/** 冲突类型 → 中文标签（提示词正文只出中文，所以不走界面那份 i18n 键）。 */
		const CONFLICT_KIND_ZH = {
			contradiction: "矛盾",
			stale_version: "版本冲突", staleVersion: "版本冲突",
			external_change: "外部改动", externalChange: "外部改动",
			unresolved_merge: "合并未完成", unresolvedMerge: "合并未完成",
		};

		/** 统计行里的数字：缺字段写 `?`，别把它渲染成 0（0 是「查过、确实没有」）。 */
		function auditPromptNum(v) {
			return typeof v === "number" && isFinite(v) ? String(v) : "?";
		}

		/**
		 * 把一类条目写进 lines；返回这一波一共列了几条。
		 *
		 * 空类**整节不出现**（面板上不显示的分类，提示词里也不该占位），超过上限截断
		 * 并留一句「还有 N 条」—— 悄悄截断会让智能体以为改完了。
		 */
		function appendPromptGroups(lines, groups, report) {
			let listed = 0;
			groups.forEach(function (g) {
				const raw = report && Array.isArray(report[g.field]) ? report[g.field] : [];
				const items = raw.filter(function (x) { return x && typeof x === "object"; });
				if (!items.length) return;
				lines.push("");
				lines.push("【" + g.title + "】" + g.fix + "（" + items.length + " 条）");
				items.slice(0, AUDIT_PROMPT_MAX_ITEMS).forEach(function (x) {
					lines.push("- " + g.item(x));
				});
				if (items.length > AUDIT_PROMPT_MAX_ITEMS) {
					lines.push("- …（还有 " + (items.length - AUDIT_PROMPT_MAX_ITEMS) + " 条，见面板）");
				}
				listed += items.length;
			});
			return listed;
		}

		/**
		 * A 段（体检问题）的正文行。
		 *
		 * `problems <= 0` 时返回 null：整段不出现，一颗空按钮也不该冒出来。
		 * 返回的是**正文**（统计 + 口径 + 分类 + 收尾），不带自己的开场白 ——
		 * 开场白由 `buildHealthFixPrompt` 统一写，免得合成一颗按钮之后出现两句「请修复」。
		 */
		function auditFixLines(report) {
			const r = report && typeof report === "object" ? report : null;
			if (!r) return null;
			const problems = typeof r.problems === "number" && isFinite(r.problems) ? r.problems : 0;
			/**
			 * 提示类（孤儿归档件 / 索引瘦身提案）里有几条。
			 *
			 * 2.14.0 起这段的门槛从「problems > 0」放宽成「problems > 0 **或** 有提案」——
			 * 否则治理发现的死件与索引超长永远走不到这颗按钮上（它们按设计不进 problems）。
			 */
			const hintCount = AUDIT_HINTS.reduce(function (n, g) {
				const list = Array.isArray(r[g.field]) ? r[g.field] : [];
				return n + list.filter(function (x) { return x && typeof x === "object"; }).length;
			}, 0);
			if (problems <= 0 && hintCount === 0) return null;

			const lines = [];
			// 不在这里写「记忆目录」—— 那是整段提示词的开头（`buildHealthFixPrompt` 统一写一次），
			// 两段各写一遍会在合成后的文本里出现两次同样的路径。
			lines.push(
				"扫描 " + auditPromptNum(r.fileCount) + " 个记忆 · 索引 " + auditPromptNum(r.indexEntries) +
				" 条 · 档案馆 " + auditPromptNum(r.archivedCount) +
				(typeof r.archiveReferenced === "number" ? " 条（被活动记忆引用 " + auditPromptNum(r.archiveReferenced) + " 条）" : " 条") +
				" · 问题合计 " + problems,
			);
			lines.push("");
			lines.push("修复口径：");
			// 工具名写成条件句：聊天会话里的智能体通常只有 search_memory / read_memory，
			// write_memory / archive_memory 属 autodream 工具面 —— 不能假设它一定拿得到。
			lines.push("1. 能直接改就改（有 sage-mem 的 write_memory / archive_memory 就用它们；没有就直接编辑文件），改完把每条的处理结果列给我。");
			lines.push("2. 只改清单里指出的那一点：正文与其它 frontmatter 字段不要顺手动，行尾保持 LF。");
			lines.push("3. 不删记忆：要下线用归档，不要删文件；「归档残留」这一类先问我再动。");
			lines.push("4. 拿不准的（读不出来、type 该怎么统一）先说不确定，不要猜着改。");
			if (problems <= 0) {
				lines.push("5. 本屏**没有硬问题**：下面全是提示与提案（只报不改）。没有我点头之前，一个文件都不要动。");
			}

			const listed = problems > 0 ? appendPromptGroups(lines, AUDIT_SECTIONS, r) : 0;
			const hinted = appendPromptGroups(lines, AUDIT_HINTS, r);
			lines.push("");
			lines.push("改完请自己再核对一遍（能跑 audit_memory 就跑），然后告诉我每条改了什么。");
			return { lines: lines, count: listed + hinted, hard: problems > 0, hints: hinted };
		}

		/**
		 * B 段（待裁决的矛盾）的正文行。
		 *
		 * 只取**待裁决**的记录；一份都没有就返回 null。措辞刻意把裁决权留在人手里
		 * （标失效只写一行 frontmatter，真正点按钮的是我）—— 提示词不是授权书。
		 */
		function conflictFixLines(data) {
			const d = data && typeof data === "object" ? data : null;
			const all = d && Array.isArray(d.items) ? d.items : [];
			const items = all.filter(function (x) { return x && typeof x === "object" && x.status === "open"; });
			if (!items.length) return null;

			const lines = [];
			lines.push("请对每一条：读这两份正文，用一两句话说清「哪一份过时 / 两边说的其实是不同的事」，并给出你的建议 —— 标哪一方失效，还是两边都留着。拿不准就直说不确定。");
			lines.push("");
			items.slice(0, AUDIT_PROMPT_MAX_ITEMS).forEach(function (x, i) {
				const kind = CONFLICT_KIND_ZH[String(x.kind)] || String(x.kind || "矛盾");
				const pair = x.otherFile
					? String(x.file == null ? "" : x.file) + " ↔ " + String(x.otherFile)
					: String(x.file == null ? "" : x.file);
				lines.push((i + 1) + ". " + kind + " · " + pair + "（记录 " + String(x.id == null ? "" : x.id) + "）");
				if (x.note) lines.push("   备注：" + String(x.note));
			});
			if (items.length > AUDIT_PROMPT_MAX_ITEMS) {
				lines.push("…（还有 " + (items.length - AUDIT_PROMPT_MAX_ITEMS) + " 条，见面板）");
			}
			return { lines: lines, count: items.length };
		}

		/**
		 * 「库健康」一屏 → 一段提示词（**全场唯一入口**，对应界面上那一颗按钮）。
		 *
		 * 两段**分开写**：A 是体检问题（要修），B 是待裁决的矛盾（只判断）。开头的
		 * 一句话先说清这次有哪几段、没什么 —— 智能体不该靠猜「为什么 B 不见了」。
		 * 两边都没有时返回 null：界面据此不渲染那颗按钮。
		 */
		function buildHealthFixPrompt(input) {
			const src = input && typeof input === "object" ? input : {};
			const audit = src.report;
			const a = auditFixLines(audit);
			const b = conflictFixLines(src.conflicts);
			if (!a && !b) return null;

			const dir = audit && typeof audit.dir === "string" ? audit.dir : "";
			const lines = [];
			lines.push("sage-mem「库健康」这一屏要处理的事，分两部分；两部分的纪律不一样，别混。");
			lines.push("");
			if (a && b) {
				lines.push("这次两部分都有：A 是体检发现的结构问题（**要修**），B 是待裁决的矛盾（**只做判断，不要改盘上的文件**）。");
			} else if (a) {
				// 2.14.0：A 段现在也可能是「只有提示与提案」—— 措辞必须跟着分叉，
				// 不然智能体会把一段只报告的内容当成「按清单修」去改盘。
				lines.push(a.hard
					? "这次只有 A：体检发现的结构问题（**要修**）；当前没有待裁决的矛盾。"
					: "这次只有 A 的提示类：体检**没有硬问题**，下面是治理提案（**只报不改**）；当前没有待裁决的矛盾。");
			} else {
				lines.push("这次只有 B：待裁决的矛盾（**只做判断，不要改盘上的文件**）；体检没有发现问题。");
			}
			if (dir) lines.push("记忆目录：" + dir);

			if (a) {
				lines.push("");
				lines.push(a.hard ? "════ A · 体检问题：按下面的清单修 ════" : "════ A · 体检提示与提案：只报不改 ════");
				Array.prototype.push.apply(lines, a.lines);
			}
			if (b) {
				lines.push("");
				lines.push("════ B · 待裁决的矛盾：只给判断，不要改盘 ════");
				lines.push("这些要我来裁决 —— 你只做判断，不要改盘上的文件，也不要把任何一方标失效。面板里的「标失效」只往 frontmatter 加一行 invalid_at、不动正文；点哪颗按钮由我来。");
				Array.prototype.push.apply(lines, b.lines);
			}
			return {
				text: lines.join("\n"),
				count: (a ? a.count : 0) + (b ? b.count : 0),
				hasAudit: !!a,
				hasConflict: !!b,
			};
		}

		/**
		 * 写剪贴板：优先异步 Clipboard API，失败降级到隐藏 textarea + execCommand。
		 *
		 * 两条都不承诺「一定成功」—— 局域网 http 部署不是安全上下文，两条都可能被拒；
		 * 调用方拿到 `false` 必须把文本摊出来让人手抄（`PromptFallbackModal`），
		 * 绝不静默失败（D25：点了没反应是最坏的失败形态）。
		 */
		function copyPromptText(text) {
			const value = String(text == null ? "" : text);
			let clip = null;
			try {
				if (typeof navigator !== "undefined" && navigator && navigator.clipboard &&
					typeof navigator.clipboard.writeText === "function") {
					clip = navigator.clipboard;
				}
			} catch (e) { clip = null; }
			if (clip) {
				return Promise.resolve()
					.then(function () { return clip.writeText(value); })
					.then(function () { return true; })
					.catch(function () { return legacyCopyPrompt(value); });
			}
			return Promise.resolve(legacyCopyPrompt(value));
		}

		/** 降级路径：老的 textarea + execCommand（已废弃但仍是 http 页面唯一的出路）。 */
		function legacyCopyPrompt(value) {
			try {
				if (typeof document === "undefined" || !document || !document.body) return false;
				const ta = document.createElement("textarea");
				ta.value = value;
				ta.setAttribute("readonly", "readonly");
				ta.style.position = "fixed";
				ta.style.left = "-9999px";
				ta.style.top = "0";
				document.body.appendChild(ta);
				if (typeof ta.select === "function") ta.select();
				const ok = typeof document.execCommand === "function" && document.execCommand("copy") === true;
				document.body.removeChild(ta);
				return ok;
			} catch (e) {
				return false;
			}
		}

		/**
		 * 复制失败时的兜底：把提示词摊在一只只读 textarea 里，点一下即全选。
		 *
		 * 用户手动关（× / 关闭 / 点遮罩）—— 与面板里其它模态同一套壳。
		 */
		function PromptFallbackModal(props) {
			return h("div", { className: "smem-modal-host" }, [
				h("div", { className: "smem-modal-scrim", key: "scrim", onClick: props.onClose }),
				h("div", {
					className: "smem-modal", key: "m",
					role: "dialog", "aria-modal": "true",
					"aria-label": t("prompt.copyFailedTitle"),
				}, [
					h("div", { className: "smem-modal-title", key: "t" }, t("prompt.copyFailedTitle")),
					h("div", { className: "smem-modal-body", key: "b" }, [
						h("textarea", {
							className: "smem-textarea smem-prompt-ta", key: "ta",
							readOnly: true, rows: 12, value: String(props.text == null ? "" : props.text),
							onFocus: function (e) {
								if (e && e.target && typeof e.target.select === "function") e.target.select();
							},
						}),
						h("div", { className: "smem-ar-hint", key: "h" }, t("prompt.copyFailedHint")),
					]),
					h("div", { className: "smem-modal-foot", key: "f" }, [
						h("button", { type: "button", className: "smem-btn", key: "c", onClick: props.onClose }, t("prompt.close")),
					]),
				]),
			]);
		}
		/**
		 * 「自动做梦」面板 —— 让记忆自己整理一遍（引擎在 宿主侧 lib/autodream.js）。
		 *
		 * 数据全走 remote.autodream（宿主侧的 AutodreamGateway）。两条实现约定：
		 *   1. **轮询而不是等待**。「立即整理」启动后台任务后立刻返回 —— 一趟可能跑
		 *      几分钟，把 remote 调用挂在那儿等会撞上前端超时。进度靠每 2 秒拉一次
		 *      status() 显示。
		 *   2. **不替用户做判断**。触发方式 / 改动方式 / 输入源三件事各自明说代价
		 *      （比如「记忆 + 会话记录」会把私密对话送进模型），默认全是最保守的那一档。
		 */
		/**
		 * DSH 原生主题（2026-12-18）：自动做梦「运行」区底部的迷你柱图 —— 近 N 次整理各改写了几个文件。
		 * 数据：AutodreamPanel 已有的 runs 状态（listRuns 返回的真实运行记录；取最近 9 条，旧的排左边）。
		 * 改写 = 主蓝；仅报告 = 中性灰。token：status.lastResult 带 runId 时只给同一 runId 的那一根标 token；不带 runId 则只标最近一次。
		 * 无 runs 时不渲染。
		 */
		function NativeRunSpark(props) {
			const all = Array.isArray(props.runs) ? props.runs : [];
			if (!all.length) return null;
			const list = all.slice(0, 9).slice().reverse();
			const last = props.last || null;
			const vals = list.map(function (r) { return Number(r && r.changeCount) || 0; });
			const maxN = Math.max.apply(null, vals.concat([1]));
			const canMatch = !!(last && last.runId);
			const tokRun = last ? (canMatch ? list.filter(function (r) { return r && r.runId === last.runId; })[0] : list[list.length - 1]) : null;
			const cols = list.map(function (r, idx) {
				const n = vals[idx];
				const isApply = r.mode !== "report";
				const hgt = Math.max(3, Math.round(n / maxN * 100));
				const d = String(r.atHuman || "").slice(5, 10) || "—";
				const hasTok = !!(tokRun && r.runId === tokRun.runId && last && last.tokensIn != null);
				const extra = hasTok ? (" · " + t("spark.noteTokens", { in: last.tokensIn, out: last.tokensOut })) : "";
				const tip = t("spark.tip", { at: String(r.atHuman || ""), mode: isApply ? t("spark.legend.apply") : t("spark.legend.report"), count: n, extra: "" }) + (hasTok ? " · " + t("spark.noteTokens", { in: last.tokensIn, out: last.tokensOut }) : "");
				return h("div", { className: "smem-spark-col", key: String(r.runId || idx), title: tip }, [
					h("span", { className: "smem-spark-num", key: "n" }, String(n)),
					h("span", { className: "smem-spark-track", key: "t" }, h("i", { className: "smem-spark-bar " + (isApply ? "is-apply" : "is-report"), style: { height: hgt + "%" } })),
					h("span", { className: "smem-spark-date", key: "d" }, d),
				]);
			});
			const anyTok = !!(tokRun && last && last.tokensIn != null);
			return h("div", { className: "smem-spark", role: "group", "aria-label": t("spark.aria", { count: list.length, nums: vals.join(", ") }) }, [
				h("div", { className: "smem-spark-head", key: "h" }, [
					h("span", { className: "smem-spark-title", key: "t" }, t("spark.title", { count: list.length })),
					h("span", { className: "smem-spark-legend", key: "l" }, [
						h("span", { key: "a" }, [h("i", { className: "smem-spark-dot is-apply", key: "i" }), t("spark.legend.apply")]),
						h("span", { key: "r" }, [h("i", { className: "smem-spark-dot is-report", key: "i" }), t("spark.legend.report")]),
					]),
				]),
				h("div", { className: "smem-spark-bars", key: "b" }, cols),
				h("div", { className: "smem-spark-note", key: "n" }, anyTok ? t("spark.noteTokens", { in: last.tokensIn, out: last.tokensOut }) : t("spark.note")),
			]);
		}

		function AutodreamPanel(props) {
			// ⚠️ 必须走 stableRemote：真实宿主里 `ctx.get()` 每次返回**新对象**，
			// 而下面那个 effect 依赖 remote —— 直接用会让 effect 无限重跑（issue #3）。
			const remote = stableRemote(props.ctx, "remote.autodream");
			// 注入设置走 memory 那半边（autodream 只管整理那趟）
			const memRemote = stableRemote(props.ctx, "remote.memory");
			const sCfg = react.useState(null); const cfg = sCfg[0], setCfg = sCfg[1];
			const sSt = react.useState(null); const st = sSt[0], setSt = sSt[1];
			const sErr = react.useState(null); const err = sErr[0], setErr = sErr[1];
			const sNotice = react.useState(""); const notice = sNotice[0], setNotice = sNotice[1];
			const sBusy = react.useState(false); const busy = sBusy[0], setBusy = sBusy[1];
			const sReports = react.useState([]); const reports = sReports[0], setReports = sReports[1];
			const sOpen = react.useState(null); const open = sOpen[0], setOpen = sOpen[1];
			const sBody = react.useState(""); const body = sBody[0], setBody = sBody[1];
			const sProv = react.useState(""); const prov = sProv[0], setProv = sProv[1];
			const sModel = react.useState(""); const model = sModel[0], setModel = sModel[1];
			// ── 模型目录 / 回滚点 / 整理记录 / 整理声明 ──
			const sModels = react.useState(null); const models = sModels[0], setModels = sModels[1];
			const sSnaps = react.useState([]); const snaps = sSnaps[0], setSnaps = sSnaps[1];
			const sRuns = react.useState([]); const runs = sRuns[0], setRuns = sRuns[1];
			const sDeclOpen = react.useState(null); const declOpen = sDeclOpen[0], setDeclOpen = sDeclOpen[1];
			const sDeclBody = react.useState(""); const declBody = sDeclBody[0], setDeclBody = sDeclBody[1];
			const sConfirm = react.useState(null); const confirmSnap = sConfirm[0], setConfirmSnap = sConfirm[1];
			const sRbBusy = react.useState(null); const rbBusy = sRbBusy[0], setRbBusy = sRbBusy[1];
			const sRbMsg = react.useState(null); const rbMsg = sRbMsg[0], setRbMsg = sRbMsg[1];
			const sListErr = react.useState(null); const listErr = sListErr[0], setListErr = sListErr[1];
			const sWasRunning = react.useState(false); const wasRunning = sWasRunning[0], setWasRunning = sWasRunning[1];
			// ── 记忆注入设置（memory.getSettings / setSettings）──
			// limits = **当前生效**（模块加载时固化）；pendingLimits = **重启后才生效**。
			// 两个都必须在界面上，且看得出差别 —— 只显示一个就等于骗人。
			const sMemSet = react.useState(null); const memSet = sMemSet[0], setMemSet = sMemSet[1];
			const sLimitsDraft = react.useState(null); const limitsDraft = sLimitsDraft[0], setLimitsDraft = sLimitsDraft[1];
			const sSaveBusy = react.useState(false); const saveBusy = sSaveBusy[0], setSaveBusy = sSaveBusy[1];
			// ── 2.7.0 界面入口三选一（客户端行为：改完立刻生效，不需要重启）──
			const sEntryBusy = react.useState(false); const entryBusy = sEntryBusy[0], setEntryBusy = sEntryBusy[1];
			const sEntryErr = react.useState(""); const entryErr = sEntryErr[0], setEntryErr = sEntryErr[1];
			// ── 2.10.1「不参与整理的文件」那一块的界面状态 ──
			// **放在宿主里**是有意的：chips 与勾选面板必须是同一份选择（见 65 分片的头注），
			// 而且这个 hook 的位置在「运行 / 设置 / 记录」三段里恒定 —— 子面板只在设置段出现，
			// 它自己持状态就会在两段之间错位（宿主渲染器按位置存 hook 状态）。
			const sTidy = react.useState(null); const tidyState = sTidy[0], setTidyState = sTidy[1];

			// 派生量放在 effect 之前：下面几个 effect 的依赖数组要在渲染期就能取到值。
			const c = cfg || {};
			const running = !!(st && st.running);
			const last = (st && st.lastResult) || null;
			const route = (st && st.route) || null;
			const rollbackScope = c.rollbackScope === "all" ? "all" : "files";
			// 2.10.1：保留名名单（保护名单）整块交给 65-tidy-scope.js —— 它同时管
			// 「chips 上立即落盘」与「勾选面板按保存落盘」，状态只有一份 draft。
			// 这里不再派生 extraReserved / fixedReserved：**两套状态是这一块以前最脏的地方**。
			// 2.7.1（Q04 尾巴）：宿主从 2.1.11 起就在 getSettings 里带 `limitDiagnostics`
			// —— 坏 JSON / 逐项越界 / 环境变量写错都在这份数组里。以前它只进日志，
			// 面板上看不见，于是「我改的值怎么没生效」只能靠猜。现在就地摊开逐条列。
			const limitDiag = Array.isArray(memSet && memSet.limitDiagnostics) ? memSet.limitDiagnostics : [];
			// 入口模式：新字段优先，旧 sidebarEntry 兜底；坏值 / 旧宿主一律按「两个都显示」。
			// 存了 sidebar 但当前宿主不支持侧栏时，界面按 settings 显示并给一条降级提示。
			const entryModeValue = entryModeFromSettings(memSet);
			const entryShown = entryModeValue === "sidebar" && !sidebarEntryAvailable() ? "settings" : entryModeValue;
			const entryIsDegraded = entryModeValue === "sidebar" && !sidebarEntryAvailable();

			react.useEffect(function () {
				if (!remote) { setErr(t("ad.err.remoteUnavailable")); return undefined; }
				let alive = true;
				function pull() {
					callRemote("status", [], function (d) {
						if (!alive || !d) return;
						setSt(d); if (d.config) setCfg(d.config);
						setErr(null);
					}, function (m) { if (alive) setErr(m); });
				}
				pull();
				refreshLists();
				loadModels();
				loadMemSettings();
				loadTidyFiles();
				const id = setInterval(pull, 2000);
				return function () { alive = false; clearInterval(id); };
			}, [remote]);

			// 一趟跑完（running true → false）就把回滚点 / 整理记录 / 报告刷一遍：
			// 刚跑完那一刻列表还是旧的，等下一次进面板才更新会让人以为没生效。
			react.useEffect(function () {
				if (wasRunning && !running) refreshLists();
				if (wasRunning !== running) setWasRunning(running);
			}, [running]);

			// 模型行的手填框：配置里的 provider/model 变了就同步过去（保存后回填）。
			react.useEffect(function () {
				setProv(c.provider || "");
				setModel(c.model || "");
			}, [c.provider, c.model]);

			/**
			 * 回滚确认框的 Esc（2.5.0，D39）。
			 *
			 * 确认框搬进模态之后，键盘出口由调用方挂：这里只认 Escape（不挂「点外部关闭」——
			 * 遮罩自己就是 onCancel，再挂一个 document click 会在同一次点击里关两遍）。
			 */
			react.useEffect(function () {
				if (confirmSnap === null) return undefined;
				if (typeof document === "undefined" || !document.addEventListener) return undefined;
				function onKey(e) {
					if (!e || (e.key !== "Escape" && e.keyCode !== 27)) return;
					if (rbBusy !== null) return; // 回滚进行中不给半路的出口，等它回话
					setConfirmSnap(null);
				}
				document.addEventListener("keydown", onKey);
				return function () { document.removeEventListener("keydown", onKey); };
			}, [confirmSnap, rbBusy]);

			/**
			 * 所有 remote 调用的统一出口。
			 *
			 * 契约的硬约束是「每个调用都 try/catch，失败显示错误文案、不白屏」，而
			 * 这里还有第三种失败：宿主侧是旧版本、方法根本不在 remote 对象上
			 * （typeof !== "function"）—— 那会在 `.then` 之前就抛 TypeError。
			 * 三种都收敛到 onErr，面板只会多一行红字。
			 */
			function callRemote(name, args, onOk, onErr) {
				const fn = remote ? remote[name] : null;
				if (typeof fn !== "function") { if (onErr) onErr(t("ad.err.noInterface", { name: name })); return; }
				let p;
				try { p = fn.apply(remote, args || []); }
				catch (e) { if (onErr) onErr(detail(e)); return; }
				Promise.resolve(p).then(function (r) { if (onOk) onOk(unwrap(r)); })
					.catch(function (e) { if (onErr) onErr(detail(e)); });
			}

			function patch(p) {
				setErr(null); setNotice("");
				callRemote("setConfig", [p], function (d) {
					if (d && d.config) setCfg(d.config);
				}, function (m) { setErr(m); });
			}

			// ── 注入设置：5 项上限 + 保留名名单 ─────────────────────────────
			// 边界与 host 的 LIMIT_SPECS 一一对应（那边是权威，这里只是提前拦明显笔误）。
			const LIMIT_FIELDS = [
				{ key: "maxResults", labelKey: "ad.limit.maxResults", lo: 1, hi: 30, unitKey: "ad.unit.items" },
				{ key: "maxChars", labelKey: "ad.limit.maxChars", lo: 200, hi: 20000, unitKey: "ad.unit.chars" },
				{ key: "maxBaseline", labelKey: "ad.limit.maxBaseline", lo: 1, hi: 50, unitKey: "ad.unit.items" },
				{ key: "maxSessionBytes", labelKey: "ad.limit.maxSessionBytes", lo: 4096, hi: 524288, unitKey: "ad.unit.bytes" },
				{ key: "staleDays", labelKey: "ad.limit.staleDays", lo: 0, hi: 365, unitKey: "ad.unit.days" },
			];
			const limitLabel = function (f) { return t(f.labelKey); };
			const limitUnit = function (f) { return t(f.unitKey); };

			/** 把一份 limits 对象摊成输入框用的字符串草稿（输入期间允许非法，保存时再校验）。 */
			function limitsDraftOf(src) {
				const out = {};
				for (const f of LIMIT_FIELDS) out[f.key] = src && src[f.key] != null ? String(src[f.key]) : "";
				return out;
			}

			function loadMemSettings(onOk) {
				if (!memRemote || typeof memRemote.getSettings !== "function") return;
				Promise.resolve(memRemote.getSettings()).then(function (res) {
					const d = unwrap(res) || {};
					setMemSet(d);
					setLimitsDraft(limitsDraftOf(d.pendingLimits || d.limits || {}));
					if (onOk) onOk(d);
				}, function (e) { setErr(detail(e)); });
			}

			/** 合并写入「不参与整理的文件」那份界面状态（子面板每次只patch 它关心的键）。 */
			function patchTidy(p) {
				setTidyState(function (cur) {
					const base = cur && typeof cur === "object" ? cur : {};
					return Object.assign({}, base, p);
				});
			}

			/**
			 * 拉一次文件名清单（勾选面板的候选行）。
			 *
			 * 与 getSettings 分开拉：设置读不到（旧宿主）时勾选面板仍要能列出文件并说清「只能看」；
			 * 反过来文件列表读不到也不该让保护名单跟着变空。
			 */
			function loadTidyFiles() {
				if (!memRemote || typeof memRemote.listFiles !== "function") { patchTidy({ files: [] }); return; }
				Promise.resolve(memRemote.listFiles()).then(function (res) {
					const d = unwrap(res);
					patchTidy({ files: Array.isArray(d) ? d : [] });
				}, function (e) {
					patchTidy({ files: [], err: t("ad.tidyScope.errList", { error: String((e && e.message) || e) }) });
				});
			}

			/** 保存 5 项上限。越界/非整数**本地先拦**（host 也是直接拒绝），别让它白跑一趟。 */
			function saveLimits() {
				if (!memRemote || typeof memRemote.setSettings !== "function") { setErr(t("ad.err.noSetSettings")); return; }
				const draft = limitsDraft || {};
				const limits = {};
				const bad = [];
				for (const f of LIMIT_FIELDS) {
					const raw = String(draft[f.key] == null ? "" : draft[f.key]).trim();
					const n = Number(raw);
					if (raw === "" || !Number.isFinite(n) || !Number.isInteger(n)) { bad.push(t("ad.err.limitInteger", { label: limitLabel(f) })); continue; }
					if (n < f.lo || n > f.hi) { bad.push(t("ad.err.limitRange", { label: limitLabel(f), lo: f.lo, hi: f.hi })); continue; }
					limits[f.key] = n;
				}
				if (bad.length) { setErr(t("ad.err.notSaved", { detail: bad.join(t("ad.errSep")) })); return; }
				setSaveBusy(true); setErr(null); setNotice("");
				Promise.resolve(memRemote.setSettings({ limits: limits })).then(function (out) {
					setSaveBusy(false);
					// setSettings 是 {ok:true, settings, restartRequired} 形状：不要过 unwrap
					// （unwrap 只认 {ok, value}，这里会把 settings 吃掉）。
					if (out && out.ok === false) { setErr(out.error || t("ad.err.saveRejected")); return; }
					if (out && out.settings) { setMemSet(out.settings); setLimitsDraft(limitsDraftOf(out.settings.pendingLimits)); }
					else loadMemSettings();
					setNotice(t("ad.notice.limitsSaved"));
				}, function (e) { setSaveBusy(false); setErr(detail(e)); });
			}

			/**
			 * 界面入口三选一（2.7.0）。
			 *
			 * 顺序仍是「先写设置、成功后再动槽位」：设置没落盘就不该让界面先变一个样。
			 * 失败只报错、不改任何东西 —— 选项由 memSet 派生，于是自动回到原值。
			 * 成功后 saveEntryMode 内部会调 applyEntryMode：**立即**增删槽位，不刷新、不重启。
			 */
			function saveEntry(next) {
				if (!memRemote || typeof memRemote.setSettings !== "function") {
					setEntryErr(t("entry.err.noSetSettings"));
					return;
				}
				if (entryBusy) return;
				setEntryBusy(true); setEntryErr(""); setNotice("");
				saveEntryMode(memRemote, next).then(function (out) {
					setEntryBusy(false);
					if (!out || out.ok === false) {
						setEntryErr((out && out.error) || t("ad.err.saveRejected"));
						return;
					}
					if (out.settings) setMemSet(out.settings);
					else loadMemSettings();
					setNotice(t("entry.notice.saved"));
				}, function (e) { setEntryBusy(false); setEntryErr(detail(e)); });
			}

			/**
			 * 保存保护名单的入口**已经搬进 65-tidy-scope.js**（`TidyScopePanel` 的 `put`）。
			 *
			 * 为什么搬：2.10.1 起这份名单同时决定「注入时跳过」与「体积治理时跳过」，
			 * 于是它需要两种编辑方式（chips 上点一下 / 勾选面板一次改多个）。两处各自
			 * 持一份状态会打架 —— 现在只有 `tidyState` 一份（就在上面的 hook 里），
			 * 子面板只读它、只按 props 回调改它；这一层负责把宿主回执里的 settings
			 * 放回 memSet（注入参数等其它块靠它保持新鲜）。
			 */

			/** 报告 / 回滚点 / 整理记录三份列表一起刷。 */
			function refreshLists() {
				callRemote("listReports", [], function (d) {
					setReports(Array.isArray(d) ? d : []);
				}, function () {});
				callRemote("listSnapshots", [], function (d) {
					setSnaps(Array.isArray(d) ? d : []);
				}, function (m) { setListErr(m); });
				callRemote("listRuns", [{ limit: 20 }], function (d) {
					setRuns(Array.isArray(d) ? d : []);
				}, function (m) { setListErr(m); });
			}

			function loadModels() {
				callRemote("listModels", [], function (d) {
					setModels(d && typeof d === "object" && !Array.isArray(d) ? d : { catalogAvailable: false, routes: [], note: "" });
				}, function (m) {
					setModels({ catalogAvailable: false, routes: [], note: t("ad.note.modelCatalogUnavailable", { error: m }) });
				});
			}

			function run() {
				setErr(null); setNotice(""); setBusy(true);
				// 契约：runNow({ reason })。reason 只落进 manifest 给人看；门控的豁免
				// 由 宿主侧负责（手动点了按钮就不该被「还没到 N 小时」挡回来）。
				callRemote("runNow", [{ reason: "设置页手动触发" }], function (d) {
					if (d && d.ok === false) setErr(d.error || t("ad.err.startFailed"));
					else { setNotice(t("ad.notice.started")); refreshLists(); }
					setBusy(false);
				}, function (m) { setErr(m); setBusy(false); });
			}

			function openReport(name) {
				if (name === null) { setOpen(null); setBody(""); return; }
				setOpen(name); setBody(t("ad.loading"));
				callRemote("readReport", [name], function (d) {
					setBody((d && d.content) || t("ad.empty"));
				}, function (m) { setBody(t("ad.err.readFailed", { error: m })); });
			}

			/** 整理声明：点开才拉，拉回来的是 Markdown 原文，直接用 pre 呈现。 */
			function openDecl(runId) {
				if (declOpen === runId) { setDeclOpen(null); setDeclBody(""); return; }
				setDeclOpen(runId); setDeclBody(t("ad.loading"));
				callRemote("readDeclaration", [{ runId: runId }], function (d) {
					setDeclBody((d && d.markdown) || t("ad.emptyDeclaration"));
				}, function (m) { setDeclBody(t("ad.err.readFailed", { error: m })); });
			}

			/**
			 * 回滚。二次确认在 JSX 里（点了「回滚」先展开确认条），这里只负责调用。
			 * 结果就地回显 —— 恢复几个、移走几个、保护快照 id，全都写在同一行里。
			 */
			function doRollback(sp) {
				const scope = rollbackScope;
				setErr(null); setNotice(""); setRbMsg(null); setRbBusy(sp.name);
				callRemote("rollback", [{ snapshotId: sp.name, scope: scope }], function (d) {
					const x = d || {};
					if (x.ok === false) {
						setRbMsg({ bad: true, text: t("ad.err.rollbackFailed", { error: x.error || t("ad.unknownReason") }) });
					} else {
						setRbMsg({ bad: false, text: t("ad.rb.rolledBack", {
							at: String(sp.atHuman || ""),
							restored: (x.restored == null ? "?" : x.restored),
							parked: (x.parked == null ? "?" : x.parked),
						}) +
							// skipped = 想动但没动的（archive/ 已有同名、或回滚点里没那一版）。
							// 不显示它等于「部分成功」被说成「成功」——回滚这种事不能含糊。
							(x.skipped ? t("ad.rb.skipped", { count: x.skipped }) : "") +
							(x.protection ? t("ad.rb.protection", { id: x.protection }) : "") +
							(x.report ? t("ad.rb.report", { name: x.report }) : "") });
						setConfirmSnap(null);
					}
					setRbBusy(null);
					refreshLists();
				}, function (m) { setRbMsg({ bad: true, text: t("ad.err.rollbackFailed", { error: m }) }); setRbBusy(null); });
			}

			// 实际生效路线（契约：route 可能为 null；source==='none' 时 error 里是原因）。
			const routeBad = !route || route.source === "none" || !route.provider || !route.model;
			const routeInfo = routeBad
				? t("ad.route.bad", { error: (route && route.error) || t("ad.route.badFallback") })
				: t("ad.route.ok", { provider: route.provider, model: route.model }) +
					(route.fromDefault ? t("ad.route.fromDefault") : t("ad.route.fromConfig"));

			// 模型 <select> 的取值：''=跟随默认；否则是 "provider::model" 的 JSON 编码。
			// 配置里指定的路线万一下架了（不在目录里），也要让它显示出来 —— 否则
			// 下拉框会悄悄跳到「跟随默认」，与下面那行「实际生效路线」自相矛盾。
			const modelRoutes = (models && Array.isArray(models.routes)) ? models.routes : [];
			const modelValue = (c.provider && c.model) ? encodeRoute(c.provider, c.model) : "";
			const modelValueInCatalog = modelValue === "" || modelRoutes.some(function (r) {
				return encodeRoute(r.provider, r.model) === modelValue;
			});

			// 二级分组：**运行 / 设置 / 记录**。
			// 这三类东西原来混在一条滚动里（实测约 1760px）：跑一次要用的、要调的、回头看历史的
			// 全叠在一起，找什么东西都得滚。分段之后每段都落在一屏内（标尺：可视高度约 1000px）。
			// ⚠️ 分段状态放在 Section 里（props.seg），因为头部带的「待重启生效」徽标要能一步切到「设置」。
			const segOf = (props.seg === "settings" || props.seg === "records") ? props.seg : "run";
			const subtab = (name, label, note) => h("button", {
				type: "button", key: name, className: "smem-subtab" + (segOf === name ? " smem-subtab--on" : ""),
				"aria-current": segOf === name ? "true" : "false",
				onClick: function () { if (props.onSeg) props.onSeg(name); },
			}, [label, note ? h("span", { className: "smem-subtab-n", key: "n" }, note) : null]);

			return h("div", { className: "smem-autodream smem-module-card" }, [
				// 模块卡头（2.5.0 修）：开关 + 标题 + 状态**必须活在分段之外**。
				// 它回答的是「这是哪个模块、现在是开是关」，和「这次看哪一段」是两个维度；
				// 原先它长在「运行」段里，切到设置 / 记录就一起消失 —— 于是下面那张
				// 自动归档的卡看起来像是当前这一段的内容（2026-11-08 一眼看到的就是这个）。
				h("div", { className: "smem-autodream-sec smem-module-head", key: "top" }, [
					h("div", { className: "smem-autodream-row", key: "r" }, [
						h(Switch, {
							key: "sw",
							on: !!c.enabled,
							label: t("ad.switch.aria"),
							title: c.enabled ? t("ad.switch.onTitle") : t("ad.switch.offTitle"),
							onClick: function () { patch({ enabled: !c.enabled }); },
						}),
						h("span", { key: "t", style: { fontWeight: "600" } }, t("ad.title")),
						h("span", { className: "smem-status", key: "s" },
							running ? t("ad.status.running", { phase: String((st && st.phase) || t("ad.status.preparing")) }) : (c.enabled ? t("ad.status.idle") : t("ad.status.off"))),
					]),
					h("div", { className: "smem-autodream-note", key: "n" }, t("ad.note.what")),
				]),
				h("div", { className: "smem-subtabs", key: "segs" }, [
					subtab("run", t("ad.tab.run")),
					subtab("settings", t("ad.tab.settings")),
					subtab("records", t("ad.tab.records"), String(snaps.length + runs.length + reports.length)),
				]),
				segOf === "run" ? h("div", { key: "seg-run" }, [
				h("div", { className: "smem-autodream-sec", key: "mode" }, [
					h("div", { className: "smem-autodream-row", key: "a" }, [
						h("span", { className: "smem-autodream-key", key: "k" }, t("ad.row.trigger")),
						h(Seg, {
							key: "v", value: c.trigger,
							options: [{ value: "manual", label: t("ad.trigger.manual") }, { value: "auto", label: t("ad.trigger.auto") }],
							onChange: function (v) { patch({ trigger: v }); },
						}),
					]),
					h("div", { className: "smem-autodream-row", key: "b" }, [
						h("span", { className: "smem-autodream-key", key: "k" }, t("ad.row.apply")),
						h(Seg, {
							key: "v", value: c.apply ? "apply" : "report",
							options: [{ value: "report", label: t("ad.apply.report") }, { value: "apply", label: t("ad.apply.apply") }],
							onChange: function (v) { patch({ apply: v === "apply" }); },
						}),
					]),
					h("div", { className: "smem-autodream-row", key: "c" }, [
						h("span", { className: "smem-autodream-key", key: "k" }, t("ad.row.source")),
						h(Seg, {
							key: "v", value: c.source,
							options: [{ value: "memory", label: t("ad.source.memory") }, { value: "memory+sessions", label: t("ad.source.sessions") }],
							onChange: function (v) { patch({ source: v }); },
						}),
					]),
					h("div", { className: "smem-autodream-note", key: "w" },
						c.source === "memory+sessions"
							? t("ad.note.sourceSessions")
							: t("ad.note.sourceMemory")),
					h("div", { className: "smem-autodream-note", key: "w2" },
						c.apply
							? t("ad.note.applySnapshot")
							: t("ad.note.reportOnly")),
				]),
				h("div", { className: "smem-autodream-sec", key: "model" }, [
					h("div", { className: "smem-autodream-row", key: "model" }, [
						h("span", { className: "smem-autodream-key", key: "k" }, t("ad.row.model")),
						// 有可枚举的模型目录就给 <select>（首项 = 跟随会话默认，值 "":""）；
						// 目录不可用就退化成两个文本框（契约第六节第 2 条）。
						(models && models.catalogAvailable)
							? h("select", {
									className: "smem-select smem-ad-select", key: "sel",
									value: modelValue,
									onChange: function (e) {
										const v = e.target.value;
										if (!v) { patch({ provider: "", model: "" }); return; }
										const r = decodeRoute(v);
										patch({ provider: r.provider, model: r.model });
									},
								}, [h("option", { key: "__def", value: "" },
										t("ad.model.followDefault") + ((models.defaultRoute && models.defaultRoute.provider && models.defaultRoute.model)
											? t("ad.model.defaultRoute", { provider: String(models.defaultRoute.provider), model: String(models.defaultRoute.model) })
											: ""),
									)].concat(
										modelValueInCatalog ? [] : [h("option", { key: "__cur", value: modelValue }, String(c.provider) + " / " + String(c.model) + t("ad.model.currentOutOfCatalog"))],
										modelRoutes.map(function (r) {
											return h("option", { key: String(r.provider) + "/" + String(r.model), value: encodeRoute(r.provider, r.model) },
												r.label || (String(r.provider) + " / " + String(r.model)));
										}),
									))
							: models
								? [
										h("input", { className: "smem-input", key: "p", style: { flex: "1", minWidth: "110px" }, value: prov, placeholder: t("ad.model.placeholder.provider"), onChange: function (e) { setProv(e.target.value); } }),
										h("input", { className: "smem-input", key: "m", style: { flex: "1", minWidth: "110px" }, value: model, placeholder: t("ad.model.placeholder.model"), onChange: function (e) { setModel(e.target.value); } }),
										h("button", { type: "button", className: "smem-btn smem-btn-primary", key: "ok", onClick: function () { patch({ provider: prov, model: model }); setNotice(t("ad.model.saved")); } }, t("ad.action.save")),
									]
								: [
										h("span", { className: "smem-status", key: "load" }, t("ad.loadingModels")),
										h("button", { type: "button", className: "smem-btn", key: "man", onClick: function () { setModels({ catalogAvailable: false, routes: [], note: "" }); } }, t("ad.action.manualEntry")),
									],
					]),
					h("div", {
						className: "smem-autodream-note" + (routeBad ? " smem-ad-err" : ""),
						key: "route",
					}, (routeBad ? "✗ " : "✓ ") + routeInfo),
					models && models.catalogAvailable === false && models.note
						? h("div", { className: "smem-autodream-note", key: "mnote" }, String(models.note))
						: null,
				]),
				h("div", { className: "smem-autodream-sec", key: "run" }, [
					// 2.5.0（D39）：开关是唯一的关闭入口，所以关掉时手动跑也一起置灰 ——
					// 「关了还能点」等于开关只挡住了定时器，说的和做的不是一件事。
					c.enabled ? null : h("div", { className: "smem-modcard-off", key: "off" }, t("ad.note.offStop")),
					h("div", { className: "smem-autodream-row", key: "r" }, [
						h("button", {
							type: "button", className: "smem-btn smem-btn-primary", key: "go",
							disabled: busy || running || !remote || !c.enabled,
							title: c.enabled ? "" : t("ad.note.offStopTitle"),
							onClick: run,
						}, running ? t("ad.action.runningNow") : t("ad.action.runNow")),
						h("span", { className: "smem-status", key: "s" },
							running
								? t("ad.run.steps", { count: ((st && st.steps && st.steps.length) || 0), phase: String((st && st.phase) || "") })
								: (st && st.hoursSince != null ? t("ad.run.hoursSince", { hours: st.hoursSince.toFixed(1) }) : t("ad.run.never"))),
					]),
					running && st && st.steps && st.steps.length
						? h("div", { className: "smem-autodream-note", key: "prog" }, st.steps.map(function (x) {
								return t("ad.run.progress", { step: x.step, tools: (x.tools.length ? x.tools.join(t("ad.toolSep")) : t("ad.run.stepDone")) });
							}).join(t("ad.progressSep")))
						: null,
					last
						? h("div", { className: "smem-status", key: "last" },
								t("ad.last.prefix", {
									at: String(last.atHuman || ""),
									result: (last.ok
										? (t("ad.last.ok") + (last.apply ? t("ad.last.applied", { count: ((last.touched || []).length) }) : t("ad.last.reportOnly")) +
											t("ad.last.problems", { before: last.problemsBefore, after: last.problemsAfter }) +
											t("ad.last.tokens", { in: last.tokensIn, out: last.tokensOut }))
										: t("ad.last.failed", { error: (last.error || t("ad.unknown")) })),
								}) +
								// 1.9.2：残篇必须在状态行上就能看见 —— 只写「成功」正是 10-25 那次误判的来源。
								(last.ok && last.truncated ? t("ad.last.truncated") : "") +
								(last.ok && !last.truncated && last.retries ? t("ad.last.retried", { count: last.retries }) : "") +
								(last.continuations ? t("ad.last.continuations", { count: last.continuations }) : "") +
								(last.report ? t("ad.last.report", { name: last.report }) : ""))
						: null,
					h(NativeRunSpark, { key: "spark", runs: runs, last: last }),
				]),
				]) : null,
				segOf === "settings" ? h("div", { key: "seg-set" }, [
				// 2.7.0：界面入口三选一。至少保留一个（三选一从类型上就排除了「都不显示」）。
				// 这里与插件详情页共用同一个 EntryChooser 与 applyEntryMode。
				h("div", { className: "smem-autodream-sec", key: "entry" }, [
					h("div", { className: "smem-autodream-row", key: "h" }, [
						h("span", { key: "t", style: { fontWeight: "600", fontSize: "12.5px" } }, t("entry.title")),
						h("span", { className: "smem-status", key: "s" }, entryStatusLabel(entryShown)),
					]),
					h("div", { className: "smem-autodream-note", key: "n" }, t("entry.subtitle")),
					h(EntryChooser, {
						key: "opts", mode: entryShown, busy: entryBusy,
						sidebarOk: sidebarEntryAvailable(), modernApi: entryApiModern,
						onPick: saveEntry,
					}),
					(entryIsDegraded || entryApiModern === false)
						? h("div", { className: "smem-autodream-note smem-ad-warn", key: "deg" },
							t(entryApiModern === false ? "entry.legacyHost" : "entry.degraded"))
						: null,
					// 2.8.0：子槽接上渲染之后，「只显示侧栏」会连带把别人注入进来的视图一起藏掉
					// （设置页 section 一注销，挂在它下面的 `settings.memory.starmap` 就没了）。
					// 这不是 bug，但选这一档的人得先知道 —— 所以只在选中的时候写一句。
					entryModeValue === "sidebar" && !entryIsDegraded
						? h("div", { className: "smem-autodream-note", key: "slotloss" }, t("entry.sidebarHidesSlot"))
						: null,
					entryErr ? h("div", { className: "smem-autodream-note smem-ad-warn", key: "err" }, entryErr) : null,
				]),
				// 自动归档那一段（三档策略 + 三个阈值）**已挪到「自动归档」页签**（v0.9.9）：
				// 归档是确定性规则、不调模型，和这一页的「让模型整理」不是一件事；
				// 同一件事只在一处设定，这里不再重复摆一份。
				h("div", { className: "smem-autodream-sec", key: "limits" }, [
					h("div", { className: "smem-autodream-row", key: "h" }, [
						h("span", { key: "t", style: { fontWeight: "600", fontSize: "12.5px" } }, t("ad.limits.title")),
						memSet && memSet.restartRequired
							? h("span", { className: "smem-ad-badge smem-ad-badge--warn", key: "w" }, t("ad.limits.pending"))
							: null,
					]),
					memSet && memSet.restartRequired
						? h("div", { className: "smem-autodream-note smem-ad-warn", key: "rw" }, t("ad.limits.restartWarn"))
						: h("div", { className: "smem-autodream-note", key: "rn" }, t("ad.limits.restartNote")),
					// 2.7.1（Q04）：诊断逐条列出来。文案不猜原因 —— 数组里每一条都是宿主的原话
					// （「读 settings.json 失败（ENOENT）」「maxResults 必须是 1..20 的整数」…）。
					limitDiag.length
						? h("div", { className: "smem-autodream-note smem-ad-warn", key: "diag", role: "status" }, [
								h("div", { key: "t", style: { fontWeight: "600" } }, t("ad.limits.diagTitle", { count: limitDiag.length })),
								h("ul", { key: "ul", className: "smem-diag-list" }, limitDiag.map(function (d, i) {
									return h("li", { key: "diag-" + i }, String(d));
								})),
								h("div", { key: "n", className: "smem-status" }, t("ad.limits.diagNote")),
							])
						: null,
					// 五个参数排两列（一行两个）：同样的信息，行数少一半，扫读反而更清楚。
					h("div", { className: "smem-ad-grid2", key: "grid" }, LIMIT_FIELDS.map(function (f) {
						const cur = memSet && memSet.limits ? memSet.limits[f.key] : null;
						const pend = memSet && memSet.pendingLimits ? memSet.pendingLimits[f.key] : null;
						const diff = cur != null && pend != null && cur !== pend;
						return h("div", { className: "smem-ad-field", key: f.key }, [
							h("span", { className: "smem-autodream-key", key: "k", title: t("ad.limit.labelTitle", { unit: limitUnit(f), lo: f.lo, hi: f.hi }) }, limitLabel(f)),
							h("input", {
								className: "smem-num", key: "v", type: "number",
								min: String(f.lo), max: String(f.hi),
								title: t("ad.limit.inputTitle", { lo: f.lo, hi: f.hi, unit: limitUnit(f) }),
								value: limitsDraft && limitsDraft[f.key] != null ? limitsDraft[f.key] : "",
								onChange: function (e) {
									const nx = Object.assign({}, limitsDraft);
									nx[f.key] = e.target.value;
									setLimitsDraft(nx);
								},
							}),
							diff
								? h("span", { className: "smem-ad-badge smem-ad-badge--warn", key: "d" }, t("ad.limit.diff", { current: String(cur), pending: String(pend) }))
								: h("span", { className: "smem-status", key: "d" }, t("ad.limit.range", { lo: f.lo, hi: f.hi }) + (cur == null ? "" : t("ad.limit.current", { current: String(cur) }))),
						]);
					})),
					h("div", { className: "smem-autodream-row", key: "save" }, [
						h("button", { type: "button", className: "smem-btn smem-btn-primary", key: "s", disabled: saveBusy, onClick: saveLimits }, saveBusy ? t("ad.action.saving") : t("ad.action.saveLimits")),
						h("span", { className: "smem-status", key: "n" }, t("ad.limits.saveHint")),
					]),
				]),
				h("div", { className: "smem-autodream-sec", key: "reserved" }, [
					h("div", { className: "smem-autodream-row", key: "h" }, [
						h("span", { key: "t", style: { fontWeight: "600", fontSize: "12.5px" } }, t("ad.reserved.title")),
						h("span", { className: "smem-status", key: "c" }, t("ad.reserved.subtitle")),
					]),
					h("div", { className: "smem-autodream-note", key: "n" }, t("ad.reserved.note")),
					// 2.10.1（契约 §6）：整块（chips + 手输入口 + 勾选面板 + 回执）由 65 分片渲染。
					// 这里只把宿主回执收到的 settings 接回来 —— 面板内保存完不会再各自刷新一遍。
					h(TidyScopePanel, {
						key: "tidy",
						ctx: props.ctx,
						settings: memSet,
						state: tidyState,
						onState: setTidyState,
						onSettings: function (s) { if (s) setMemSet(s); else loadMemSettings(); },
					}),
				]),
				h("details", { className: "smem-autodream-adv", key: "adv", open: true }, [
					h("summary", { key: "s" }, t("ad.advanced")),
					h("div", { key: "d" }, [
						c.trigger === "auto" ? h("div", { className: "smem-autodream-row", key: "gate" }, [
							h("span", { className: "smem-autodream-key", key: "k" }, t("ad.adv.autoTrigger")),
							h("span", { className: "smem-status", key: "a" }, t("ad.adv.since")),
							h("input", { className: "smem-num", key: "h", type: "number", min: "1", max: "720", value: c.minHours, onChange: function (e) { patch({ minHours: Number(e.target.value) }); } }),
							h("span", { className: "smem-status", key: "b" }, t("ad.adv.hoursAndSessions")),
							h("input", { className: "smem-num", key: "m", type: "number", min: "1", max: "200", value: c.minSessions, onChange: function (e) { patch({ minSessions: Number(e.target.value) }); } }),
							h("span", { className: "smem-status", key: "c" }, t("ad.adv.sessionsUpdated")),
						]) : null,
						h("div", { className: "smem-autodream-row", key: "steps" }, [
							h("span", { className: "smem-autodream-key", key: "k" }, t("ad.adv.maxSteps")),
							h("input", { className: "smem-num", key: "v", type: "number", min: "1", max: "80", value: c.maxSteps, onChange: function (e) { patch({ maxSteps: Number(e.target.value) }); } }),
							h("span", { className: "smem-status", key: "s" }, t("ad.adv.stepNote")),
						]),
						// 1.9.2：单次输出上限（原写死 4096）。思考型模型下 4096 会让收尾轮只剩思考、零正文。
						h("div", { className: "smem-autodream-row", key: "maxout" }, [
							h("span", { className: "smem-autodream-key", key: "k" }, t("ad.adv.maxOutput")),
							h("input", { className: "smem-num", key: "v", type: "number", min: "1024", max: "131072", value: c.maxOutputTokens, onChange: function (e) { patch({ maxOutputTokens: Number(e.target.value) }); } }),
							h("span", { className: "smem-status", key: "s" }, t("ad.adv.maxOutputNote")),
						]),
						h("div", { className: "smem-autodream-row", key: "keep" }, [
							h("span", { className: "smem-autodream-key", key: "k" }, t("ad.adv.keepSnapshots")),
							h("input", { className: "smem-num", key: "v", type: "number", min: "1", max: "50", value: c.maxSnapshotKeep, onChange: function (e) { patch({ maxSnapshotKeep: Number(e.target.value) }); } }),
							h("span", { className: "smem-status", key: "s" }, t("ad.unit.copies")),
						]),
						h("div", { className: "smem-status", key: "paths" }, t("ad.adv.paths", { path: ((st && st.paths && st.paths.configPath) || "—") })),
					]),
				]),
				]) : null,
				// ── 回滚点（新）──────────────────────────────────────────────
				// 只改这一个文件、只用既有 h() 写法；数据全走 remote.autodream。
				segOf === "records" ? h("div", { key: "seg-rec" }, [
				h("div", { className: "smem-autodream-sec", key: "snap" }, [
					h("div", { className: "smem-autodream-row", key: "h" }, [
						h("span", { key: "t", style: { fontWeight: "600", fontSize: "12.5px" } }, t("ad.records.snapshots")),
						h("span", { className: "smem-status", key: "c" }, t("ad.records.countSnaps", { count: String(snaps.length) })),
						h("button", { type: "button", className: "smem-btn", key: "rf", onClick: refreshLists }, t("ad.action.refresh")),
					]),
					h("div", { className: "smem-autodream-row", key: "scope" }, [
						h("span", { className: "smem-autodream-key", key: "k" }, t("ad.row.rollbackScope")),
						h(Seg, {
							key: "v", value: rollbackScope,
							options: [{ value: "files", label: t("ad.scope.files") }, { value: "all", label: t("ad.scope.all") }],
							onChange: function (v) { patch({ rollbackScope: v }); },
						}),
					]),
					h("div", { className: "smem-autodream-note", key: "n" }, t("ad.note.rollback")),
					snaps.length === 0
						? h("div", { className: "smem-status", key: "e" }, t("ad.snap.empty"))
						: h("div", { className: "smem-autodream-list", key: "l" }, snaps.slice(0, 15).map(function (sp) {
								const label = sp.legacy ? t("ad.snap.legacyLabel") : (sp.runId ? t("ad.snap.runLabel", { id: String(sp.runId) }) : t("ad.snap.protectionLabel"));
								return h("div", { className: "smem-ad-wrap", key: String(sp.name) }, [
									h("div", { className: "smem-ad-snap", key: "row" }, [
										h("div", { className: "smem-ad-main", key: "m" }, [
											h("div", { key: "l1" }, t("ad.snap.meta", { at: String(sp.atHuman || ""), files: (sp.files == null ? "?" : sp.files) })),
											h("div", { className: "smem-ad-sub", key: "l2" }, label + " · " + String(sp.name || "")),
										]),
										sp.legacy ? h("span", { className: "smem-ad-badge smem-ad-badge--legacy", key: "lg" }, t("ad.snap.legacyBadge")) : null,
										confirmSnap === sp.name
											? null
											: h("button", {
													type: "button", className: "smem-btn", key: "go",
													disabled: rbBusy !== null,
													onClick: function () { setRbMsg(null); setConfirmSnap(sp.name); },
												}, t("ad.action.rollback")),
									]),
									confirmSnap === sp.name
										? h(Confirm, {
												key: "cf",
												title: t("ad.snap.confirmTitle", { at: String(sp.atHuman || "") }),
												confirmLabel: t("ad.action.confirmRollback"),
												busyLabel: t("ad.action.rollingBack"),
												busy: rbBusy === sp.name,
												danger: true,
												onConfirm: function () { doRollback(sp); },
												onCancel: function () { setConfirmSnap(null); },
											}, h("div", { key: "d" }, t("ad.snap.confirmScope", {
												scope: rollbackScope === "all" ? t("ad.snap.scopeAll") : t("ad.snap.scopeFiles"),
											}) + t("ad.snap.confirmSuffix")))
										: null,
								]);
							})),
					rbMsg ? h("div", { className: "smem-ad-rb " + (rbMsg.bad ? "smem-ad-err" : "smem-ok"), key: "rb" }, (rbMsg.bad ? "⚠ " : "✓ ") + rbMsg.text) : null,
				]),
				// ── 整理声明（新）──────────────────────────────────────────
				h("div", { className: "smem-autodream-sec", key: "runs" }, [
					h("div", { className: "smem-autodream-row", key: "h" }, [
						h("span", { key: "t", style: { fontWeight: "600", fontSize: "12.5px" } }, t("ad.records.runs")),
						h("span", { className: "smem-status", key: "c" }, t("ad.records.countRuns", { count: String(runs.length) })),
						h("button", { type: "button", className: "smem-btn", key: "rf", onClick: refreshLists }, t("ad.action.refresh")),
					]),
					h("div", { className: "smem-autodream-note", key: "n" }, t("ad.records.runsNote")),
					runs.length === 0
						? h("div", { className: "smem-status", key: "e" }, t("ad.records.runsEmpty"))
						: h("div", { className: "smem-autodream-list", key: "l" }, runs.slice(0, 15).map(function (rn) {
								return h("div", { className: "smem-ad-wrap", key: String(rn.runId) }, [
									h("button", {
										type: "button", className: "smem-ad-run",
										"data-on": declOpen === rn.runId ? "1" : "0",
										onClick: function () { openDecl(rn.runId); },
									}, [
										h("span", { key: "t" }, String(rn.atHuman || "")),
										h("span", { className: "smem-ad-badge", key: "m" }, rn.mode === "apply" ? t("ad.badge.apply") : t("ad.badge.report")),
										h("span", { key: "c" }, t("ad.run.changes", { count: (rn.changeCount == null ? "?" : rn.changeCount) })),
										rn.report ? h("span", { className: "smem-ad-sub", key: "r" }, t("ad.run.reportName", { name: String(rn.report) })) : null,
										rn.rolledBackAt
											? h("span", { className: "smem-ad-badge smem-ad-badge--warn", key: "rb" },
													rn.rolledBackAtHuman ? t("ad.run.rolledBackAt", { at: String(rn.rolledBackAtHuman) }) : t("ad.run.rolledBack"))
											: null,
										h("span", { className: "smem-ad-sub", key: "x" }, declOpen === rn.runId ? t("ad.action.collapse") : t("ad.action.showDeclaration")),
									]),
									declOpen === rn.runId
										? h("pre", { className: "smem-ad-md", key: "body" }, declBody)
										: null,
								]);
							})),
				]),
				h("div", { className: "smem-autodream-sec", key: "rep" }, [
					h("div", { className: "smem-autodream-row", key: "h" }, [
						h("span", { key: "t", style: { fontWeight: "600", fontSize: "12.5px" } }, t("ad.records.reports")),
						h("span", { className: "smem-status", key: "c" }, t("ad.records.countReports", { count: String(reports.length) })),
					]),
					reports.length === 0
						? h("div", { className: "smem-status", key: "e" }, t("ad.records.reportsEmpty"))
						: h("div", { className: "smem-autodream-list", key: "l" }, reports.slice(0, 12).map(function (r) {
								return h("button", {
									type: "button", key: r.name, className: "smem-report",
									"data-on": open === r.name ? "1" : "0",
									onClick: function () { openReport(open === r.name ? null : r.name); },
								}, [
									h("span", { key: "t" }, String(r.atHuman || "") + " · " + String(r.name) + " · " + fmtSize(r.bytes)),
									r.legacy ? h("span", { className: "smem-ad-badge smem-ad-badge--legacy", key: "lg", style: { marginLeft: "6px" } }, t("ad.snap.legacyBadge")) : null,
									h("span", { className: "smem-ad-sub", key: "x", style: { marginLeft: "6px" } }, open === r.name ? t("ad.action.collapse") : t("ad.action.view")),
								]);
							})),
					open && body ? h("pre", { className: "smem-report-pre", key: "body" }, body) : null,
				]),
				]) : null,
				listErr && !err ? h("div", { className: "smem-err", key: "lerr" }, "⚠ " + listErr) : null,
				err ? h("div", { className: "smem-err", key: "err" }, "⚠ " + err) : null,
				notice && !err ? h("div", { className: "smem-ok", key: "ok" }, "✓ " + notice) : null,
			]);
		}

		/**
		 * 「自动归档」面板 —— 独立成一屏（v0.9.9）。
		 *
		 * 为什么独立出来（用户 2026-10-11）：这一块原来塞在「自动做梦 → 设置」里，
		 * 他自己的原话是「扔这里连我都找不到」。而且它确实是**另一件事**：
		 *   自动做梦 = 让模型读记忆、整理、改写（要调模型、有 token 成本）
		 *   自动归档 = 按「多久没被注入过」把记忆移进 archive/（纯确定性规则、不调模型）
		 * 混在模型那套设置里，既难找、也容易让人以为归档会花钱。
		 *
		 * 这一页管两件事：
		 *   1. **三档策略**：关闭 / 只出报告 / 满足条件自动跑
		 *   2. **三个阈值**（项目 / 参考 / 用户）：多少天没被注入就算闲置
		 *
		 * 数据全走 `remote.autodream` 的 `getConfig` / `setConfig` —— 阈值本来就在配置里
		 * （`lib/autodream/config.js` 的 archiveAfterDays*），只是以前**界面够不着**。
		 * 所以这一版没有新增任何 remote。
		 *
		 * 两处诚实标注：阈值**存完立即生效**（不经过模块加载期固化，与注入参数不同）；
		 * 保存后**一定回读**（`setConfig` 对非法值是「忽略并保留原值」，只信返回值会骗人）。
		 */
		function ArchiveSettingsPanel(props) {
			const remote = stableRemote(props.ctx, "remote.autodream");
			const sCfg = react.useState(null); const cfg = sCfg[0], setCfg = sCfg[1];
			const sDraft = react.useState(null); const draft = sDraft[0], setDraft = sDraft[1];
			const sErr = react.useState(null); const err = sErr[0], setErr = sErr[1];
			const sNotice = react.useState(""); const notice = sNotice[0], setNotice = sNotice[1];
			const sBusy = react.useState(false); const busy = sBusy[0], setBusy = sBusy[1];
			// 2.5.0（D39）：「关闭」这一档从三档里拿掉了，开关是唯一的关闭入口。
			// 开关要能「关掉再打开回到原档位」，所以记住关之前是哪一档（不落配置，
			// 配置里只有 autoArchive 一个真身；重开时先回 report 也是安全的默认）。
			const sLast = react.useState("report"); const lastMode = sLast[0], setLastMode = sLast[1];

			const TH_KEYS = ["archiveAfterDaysProject", "archiveAfterDaysReference", "archiveAfterDaysUser"];
			// 2.1.0：标签与提示走字典（键在这里，文案在 55-i18n-memory.js）。
			const TH_LABEL_KEY = {
				archiveAfterDaysProject: "archive.th.project",
				archiveAfterDaysReference: "archive.th.reference",
				archiveAfterDaysUser: "archive.th.user",
			};
			const TH_HINT_KEY = {
				archiveAfterDaysProject: "archive.th.hintProject",
				archiveAfterDaysReference: "archive.th.hintReference",
				archiveAfterDaysUser: "archive.th.hintUser",
			};
			const thLabel = function (k) { return t(TH_LABEL_KEY[k] || ""); };
			const thHint = function (k) { return t(TH_HINT_KEY[k] || ""); };
			// 2.1.0：三档策略的标题与代价走字典。键必须**写成字面量**（死键守卫会逐键回分片里找）；
			// 用 "archive.mode." + v 拼接既拿不到字面量，也会让守卫把前缀当成一个缺失的键。
			const MODE_KEY = { off: "archive.mode.off", report: "archive.mode.report", auto: "archive.mode.auto" };
			const COST_KEY = { off: "archive.cost.off", report: "archive.cost.report", auto: "archive.cost.auto" };
			const modeLabel = function (v) { return t(MODE_KEY[v] || ""); };
			const costText = function (v) { return t(COST_KEY[v] || ""); };

			/** 阈值 → 输入框草稿。存成字符串：number input 清空时立刻变 0 会很难用。 */
			const draftOf = function (c) {
				const src = c || {};
				const out = {};
				for (const k of TH_KEYS) out[k] = String(src[k] == null ? "" : src[k]);
				return out;
			};

			react.useEffect(function () {
				if (!remote || typeof remote.getConfig !== "function") {
					setErr(t("archive.err.noConfig"));
					return;
				}
				remote.getConfig()
					.then(function (r) {
						const d = unwrap(r);
						const c = d && d.config ? d.config : null;
						if (!c) { setErr(t("archive.err.readConfig")); return; }
						setCfg(c);
						setDraft(draftOf(c));
					})
					.catch(function (e) { setErr(t("archive.err.readFailed", { error: (e && e.message) || e })); });
			}, []);

			const c = cfg || {};
			const mode = autoArchiveOf(c.autoArchive);

			/**
			 * 存完回读。
			 * @param {Object} patch 要写的配置
			 * @param {string} okMsg 成功提示
			 * @param {Function} failOf (got) => string|null —— 返回 null 表示这次改动真的落进去了
			 */
			function save(patch, okMsg, failOf) {
				setBusy(true); setErr(null); setNotice("");
				remote.setConfig(patch)
					.then(function () { return remote.getConfig(); })
					.then(function (r) {
						const d = unwrap(r);
						const got = d && d.config ? d.config : null;
						if (got) { setCfg(got); setDraft(draftOf(got)); }
						const bad = failOf(got);
						if (!bad) { setNotice(okMsg); return; }
						setErr(t("archive.err.notApplied", { error: bad }));
					})
					.catch(function (e) { setErr(t("archive.err.saveFailed", { error: (e && e.message) || e })); })
					.then(function () { setBusy(false); });
			}

			function saveMode(v) {
				if (v !== "off") setLastMode(v);
				save({ autoArchive: v }, t("archive.notice.modeSet", { mode: modeLabel(v) }), function (got) {
					const g = got ? autoArchiveOf(got.autoArchive) : null;
					return g === v ? null : t("archive.err.modeStill", { mode: g ? modeLabel(g) : t("archive.unknown") });
				});
			}

			/** 越界/非整数**本地先拦**（host 也会拒），别让它白跑一趟。 */
			function saveThresholds() {
				const d = draft || {};
				const patch = {};
				for (const k of TH_KEYS) {
					const n = Number(d[k]);
					if (!Number.isFinite(n) || n < 1 || n > 3650) {
						setErr(t("archive.err.thresholdBad", { label: thLabel(k), value: d[k] }));
						return;
					}
					patch[k] = Math.round(n);
				}
				save(patch, t("archive.notice.thresholdsSaved"), function (got) {
					const bad = TH_KEYS.filter(function (k) { return !got || Number(got[k]) !== patch[k]; });
					if (!bad.length) return null;
					return bad.map(function (k) { return t("archive.err.thresholdStill", { label: thLabel(k), value: got ? got[k] : t("archive.unknown") }); }).join(t("ad.toolSep"));
				});
			}

			// 根节点带一个稳定的类名（2.5.0）：它现在与「自动做梦」同屏堆叠，
			// 断言与样式都得能把这一张卡与旁边那张分开 —— 没有类名就只能按整棵树找文本。
			//
			// 2.5.0 补（2026-11-08 提的结构）：这张卡也要有自己的「运行 / 设置」分段。
			// 并屏之后两张卡形状必须一样 —— 否则「设置」那一段里出现阈值、档位、说明混在一起，
			// 读起来像没分过类。分法照自动做梦那张卡：
			//   运行 = 它做什么 + 现在什么档（要看状态、要改档位的人在这一段）
			//   设置 = 三个阈值 + 保存（要调「多久算闲置」的人在这一段）
			// 没有「记录」段：归档产物写进整理记录，那一份列表在自动做梦 → 记录里，
			// 这里再开一段只是把它复制一遍（旧版那段本来就是一句「与记录共用」的空态）。
			const sSeg = react.useState("run");
			const seg = sSeg[0], setSeg = sSeg[1];
			const subtab = (name, label) => h("button", {
				type: "button", key: name,
				className: "smem-subtab" + (seg === name ? " smem-subtab--on" : ""),
				"aria-current": seg === name ? "true" : "false",
				onClick: function () { setSeg(name); },
			}, label);

			return h("div", { className: "smem-archive-settings smem-module-card" }, [
				// ── ① 模块卡头（2.5.0，D39）：开关 + 标题 + 状态 ──
				// 开关的真身就是 `autoArchive === 'off'`，没有新增配置键。
				h("div", { className: "smem-modcard-head", key: "head" }, [
					h(Switch, {
						key: "sw",
						on: mode !== "off",
						label: t("archive.modeTitle"),
						title: mode !== "off" ? t("archive.switch.onTitle") : t("archive.switch.offTitle"),
						disabled: busy || !cfg,
						onClick: function () { saveMode(mode === "off" ? lastMode : "off"); },
					}),
					h("span", { className: "smem-modcard-title", key: "t" }, t("archive.modeTitle")),
					h("span", { className: "smem-modcard-status", key: "s" },
						busy ? t("archive.action.saving")
							: (mode === "off" ? t("archive.status.off") : t("archive.status.on", { mode: modeLabel(mode) }))),
				]),
				// ── ② 分段（与自动做梦那张卡同一个词：ad.tab.run / ad.tab.settings）──
				h("div", { className: "smem-subtabs", key: "segs" }, [
					subtab("run", t("ad.tab.run")),
					subtab("settings", t("ad.tab.settings")),
				]),
				seg === "run" ? h("div", { key: "seg-run" }, [
					// ── 它做什么（这一屏存在的理由写在最前面）──
					h("div", { className: "smem-autodream-sec", key: "what" }, [
						h("div", { className: "smem-autodream-row", key: "h" }, [
							h("span", { key: "t", style: { fontWeight: "600", fontSize: "12.5px" } }, t("archive.title")),
						]),
						h("div", { className: "smem-autodream-note", key: "p1" }, t("archive.intro1")),
						h("div", { className: "smem-autodream-note", key: "p2" }, t("archive.intro2")),
						h("div", { className: "smem-autodream-note", key: "p3" }, t("archive.intro3")),
					]),
					// ── 两档策略（「关闭」已删，见 D39）──
					// 字段标签是「档位」而不是卡片标题「自动归档」：左标签 + 右分段，
					// 说明另起一行（对齐界面定稿）。卡片标题 / 开关仍用 archive.modeTitle。
					h("div", { className: "smem-autodream-sec", key: "mode" }, [
						mode === "off"
							? h("div", { className: "smem-modcard-off", key: "offNote" }, t("archive.note.offStop"))
							: null,
						h("div", { className: "smem-autodream-row smem-archive-mode-row", key: "r" }, [
							h("span", { className: "smem-autodream-key", key: "k" }, t("archive.modeField")),
							h(Seg, {
								key: "v", value: mode === "off" ? lastMode : mode,
								options: [
									{ value: "report", label: modeLabel("report") },
									{ value: "auto", label: modeLabel("auto") },
								],
								onChange: function (v) { if (v !== mode) saveMode(v); },
							}),
							busy ? h("span", { className: "smem-status", key: "s" }, t("archive.action.saving")) : null,
						]),
						h("div", { className: "smem-autodream-note smem-archive-mode-note", key: "cost" }, costText(mode)),
						mode === "auto" && !c.apply
							? h("div", { className: "smem-autodream-note smem-ad-warn", key: "deg" }, t("archive.degrade"))
							: null,
					]),
				]) : null,
				seg === "settings" ? h("div", { key: "seg-settings" }, [
					// ── 三个阈值 ──
					h("div", { className: "smem-autodream-sec", key: "th" }, [
						h("div", { className: "smem-autodream-row", key: "h" }, [
							h("span", { key: "t", style: { fontWeight: "600", fontSize: "12.5px" } }, t("archive.th.title")),
						]),
						draft
							? h("div", { key: "rows" }, TH_KEYS.map(function (k) {
									return h("div", { className: "smem-autodream-row", key: k }, [
										h("span", { className: "smem-autodream-key", key: "k" }, thLabel(k)),
										h("input", {
											className: "smem-input smem-num", key: "i", type: "number", min: 1, max: 3650,
											value: draft[k],
											onChange: function (e) {
												const nx = Object.assign({}, draft);
												nx[k] = e.target.value;
												setDraft(nx);
											},
										}),
										h("span", { className: "smem-muted", key: "u" }, thHint(k)),
									]);
								}))
							: h("div", { className: "smem-muted", key: "loading" }, t("archive.loadingConfig")),
						h("div", { className: "smem-autodream-row", key: "btns" }, [
							h("button", {
								type: "button", className: "smem-btn smem-btn-primary", key: "save",
								disabled: busy || !draft, onClick: saveThresholds,
							}, busy ? t("archive.action.saving") : t("archive.action.save")),
							h("span", { className: "smem-muted", key: "n" }, t("archive.note.immediate")),
						]),
						h("div", { className: "smem-autodream-note", key: "note" }, t("archive.note.thresholds")),
					]),
				]) : null,
				// 错误与回执留在分段之外：不管你在哪一段按的，结果都得看得见。
				err ? h("div", { className: "smem-err", key: "err" }, "⚠ " + err) : null,
				notice ? h("div", { className: "smem-ok", key: "ok" }, "✓ " + notice) : null,
			]);
		}
		/**
		 * 「实验性设置」一屏（2.9.0）—— 只放**会改变选材**的开关，不放在注入上限那一栏。
		 *
		 * 为什么单开一屏而不是塞进「自动做梦 → 设置」：
		 *   注入上限改的是**预算**（多给或少给上下文），这一屏改的是**选材**
		 *   （哪些记忆被端上来）。后者出事的样子是「该来的那条没来」，也就是失忆 ——
		 *   用户必须能一眼找到这是实验性的、并且知道怎么关掉。
		 *
		 * 2.12.1：这一屏最上面还挂着**初始记忆卡片**（`InitialGuideCard`，不是开关）——
		 * 它和 MMR / 待办看板同属「不天天用、需要时找得到」的那一栏；文件列表留给「今天读哪条」。
		 * 卡片由装配层（`client/70-memory-panel.js`）造好放进同一屏，本文件不 import 它。
		 *
		 * 目前只有一个开关：**MMR 去重**（注入名额有限时，同族记忆不再互相挤占名额）。
		 * 语义与三道护栏在宿主侧 `lib/memory/mmr.js`；这里只负责读写与说清楚代价。
		 *
		 * 数据全走已有的 `remote.memory.getSettings` / `setSettings`：
		 *   - 读回的是 `{ experimental, pendingExperimental, restartRequired, ... }`；
		 *   - `setSettings` 的返回是 `{ ok, settings, restartRequired }`，**不要过 unwrap**
		 *     （unwrap 只认 `{ok, value}`，会把 settings 吃掉 —— 60-autodream-panel 里有同一条）
		 *   - 生效值是**模块加载时**读的 → 改完要重启 DSH，界面必须诚实地说这一句。
		 *
		 * 3.6.0：本文件同时仍定义三张提醒卡（WriteHygieneLabCard / TimelineNudgeLabCard /
		 * PreCompactLabCard），但它们的挂载点已在「自动整理」页（client/70-memory-panel.js），
		 * 不在实验性页。函数名保留 *LabCard 只为少改 diff。
		 */
		/**
		 * DSH 原生主题（2026-12-18）：实验性这一屏的页头声明 —— 「实验性功能 —— 请按需开关」置顶。
		 * 四句原文取自同一套 i18n 键（lab.declare.title / forget / feedback / default），内容一字不改，只是从卡内挪到屏顶。
		 */
		function NativeLabHead() {
			return h("div", { className: "smem-decl smem-lab-head", role: "note", "aria-label": t("lab.declare.title") }, [
				h("div", { className: "smem-lab-head-title", key: "t" }, [h(NativeIcon, { key: "i", name: "info", size: 14 }), h("span", { key: "s" }, t("lab.declare.title"))]),
				h("div", { key: "a" }, t("lab.declare.forget")),
				h("div", { key: "b" }, t("lab.declare.feedback")),
				h("div", { key: "c" }, t("lab.declare.default")),
			]);
		}

		function LabSettingsPanel(props) {
			const memRemote = stableRemote(props.ctx, "remote.memory");
			const sSet = react.useState(null); const memSet = sSet[0], setMemSet = sSet[1];
			const sDraft = react.useState(""); const draft = sDraft[0], setDraft = sDraft[1];
			const sErr = react.useState(null); const err = sErr[0], setErr = sErr[1];
			const sNotice = react.useState(""); const notice = sNotice[0], setNotice = sNotice[1];
			const sBusy = react.useState(false); const busy = sBusy[0], setBusy = sBusy[1];

			/** 安全取百分比：非数字一律当 0（= 关闭），与宿主侧的收敛语义一致。 */
			const pct = function (v) {
				const n = Number(v);
				return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
			};
			const active = pct(memSet && memSet.experimental && memSet.experimental.mmr);
			const pending = memSet && memSet.pendingExperimental
				? pct(memSet.pendingExperimental.mmr)
				: active;

			function load() {
				if (!memRemote || typeof memRemote.getSettings !== "function") {
					setErr(t("lab.err.noSettings"));
					return;
				}
				Promise.resolve(memRemote.getSettings()).then(function (res) {
					const d = unwrap(res) || {};
					setMemSet(d);
					const p = d.pendingExperimental ? pct(d.pendingExperimental.mmr) : pct(d.experimental && d.experimental.mmr);
					setDraft(String(p));
				}, function (e) { setErr(String((e && e.message) || e)); });
			}

			react.useEffect(function () { load(); }, []);

			/**
			 * 写一项实验性设置。
			 * @param {number} mmr 0~100
			 * @param {string} okMsg 成功回执
			 */
			function save(mmr, okMsg) {
				if (!memRemote || typeof memRemote.setSettings !== "function") { setErr(t("lab.err.noSettings")); return; }
				setBusy(true); setErr(null); setNotice("");
				Promise.resolve(memRemote.setSettings({ experimental: { mmr: mmr } })).then(function (out) {
					setBusy(false);
					// setSettings 自带 {ok, settings, restartRequired}：直接读，不要 unwrap。
					if (out && out.ok === false) { setErr(out.error || t("lab.err.rejected")); return; }
					if (out && out.settings) setMemSet(out.settings); else load();
					setDraft(String(mmr));
					setNotice(okMsg);
				}, function (e) {
					setBusy(false);
					setErr(String((e && e.message) || e));
				});
			}

			/**
			 * 失焦 / 回车时的保存（2.33.0）：**只在真的变了**才发请求。
			 *
			 * 为什么去掉那个「保存」按钮：一屏里唯一的主按钮不该是「保存」——
			 * 用户改完数字就去看别的了，那一下等于白改（外部访问页 2.29.0 已经踩过同一个坑）。
			 */
			function saveStrengthIfChanged() {
				const next = pct(draft);
				// 没变就不发请求；变了才走 `saveStrength` —— 它带「必须是整数、0~100」的本地校验，
				// 这里另算一遍只会让两处口径分叉。
				if (next === pending) return;
				saveStrength();
			}

			/** 开关：开 → 回到草稿里的值（默认 70）；关 → 写 0。 */
			function toggle() {
				if (pending > 0) { save(0, t("lab.notice.off")); return; }
				const n = Number(draft);
				const target = Number.isFinite(n) && n > 0 ? Math.round(n) : 70;
				save(target, t("lab.notice.on", { value: target }));
			}

			/** 保存强度：本地先拦明显笔误（宿主也会拒，但白跑一趟没必要）。 */
			function saveStrength() {
				const raw = String(draft == null ? "" : draft).trim();
				const n = Number(raw);
				if (raw === "" || !Number.isFinite(n) || !Number.isInteger(n)) { setErr(t("lab.err.integer")); return; }
				if (n < 0 || n > 100) { setErr(t("lab.err.range")); return; }
				save(n, n > 0 ? t("lab.notice.strengthOn", { value: n }) : t("lab.notice.off"));
			}

			const statusText = busy
				? t("lab.action.saving")
				: (pending > 0 ? t("lab.status.on", { value: pending }) : t("lab.status.off"));

			// 界面改版：关闭（pending === 0）时数字框显示默认档 70（与滑块停在「70 · 默认」一致）。
			// 只是显示：draft 仍是 "0"（未动过）→ 失焦时 saveStrengthIfChanged 算 next=0 === pending，不会误保存/误开启；
			// 一旦用户改了数字（draft 变成别的值），照常失焦/回车保存。
			const numShown = pending > 0 ? draft : (String(draft == null ? "" : draft) === "0" || String(draft == null ? "" : draft) === "" ? "70" : draft);

			return h("div", { className: "smem-lab smem-module-card" }, [
				// ── 模块卡头：开关 + 标题 + 状态（照自动归档那张卡的形状）──
				h("div", { className: "smem-modcard-head", key: "head" }, [
					h(Switch, {
						key: "sw",
						on: pending > 0,
						label: t("lab.switch"),
						title: pending > 0 ? t("lab.switch.onTitle") : t("lab.switch.offTitle"),
						disabled: busy || !memSet,
						onClick: toggle,
					}),
					h("span", { className: "smem-modcard-title", key: "t" }, t("lab.title")),
					h("span", { className: "smem-modcard-status", key: "s" }, statusText),
				]),

				// ── 它做什么：一句话 + 代价（这一屏存在的理由写在最前面）──
				h("div", { className: "smem-autodream-sec", key: "what" }, [
					h("div", { className: "smem-autodream-note", key: "p1" }, t("lab.what1")),
					h("div", { className: "smem-autodream-note", key: "p2" }, t("lab.what2")),
				]),

				// ── 强度 ──
				h("div", { className: "smem-autodream-sec", key: "strength" }, [
					h("div", { className: "smem-autodream-row", key: "r" }, [
						h("span", { className: "smem-autodream-key", key: "k" }, t("lab.strength")),
						h("input", {
							className: "smem-input smem-num", key: "i", type: "number", min: 0, max: 100, step: 5,
							value: numShown,
							disabled: busy || !memSet,
							onChange: function (e) { setDraft(e.target.value); },
							// 2.33.0：与外部访问页同一套 —— **失焦即存、回车即存**，不再需要「保存」按钮。
							// 一个数字输入框配一个主按钮，会把这一屏唯一的行动力放在保存上（其实改完就走等于没改）。
							onBlur: saveStrengthIfChanged,
							onKeyDown: function (e) {
								if (e.key !== "Enter") return;
								e.preventDefault();
								saveStrengthIfChanged();
							},
						}),
						h("span", { className: "smem-muted", key: "u" }, t("lab.unit")),
						h("span", { className: "smem-mmr-enter-hint", key: "eh" }, t("mmr.enterHint")),
						busy ? h("span", { className: "smem-muted", key: "busy" }, t("lab.action.saving")) : null,
					]),
					// 界面改版：50–90% 档位滑块（与上面的数字框共用同一个 draft；拖动实时跟，松手 / 键盘松键才保存）
					(function () {
						const n0 = Number(draft);
						// 关闭（0 / 空）时滑块停在「70 · 默认」——与上面开关开启时回落 70 的口径一致；拖到任意档即保存并启用。
						const rv = Number.isFinite(n0) && n0 > 0 ? Math.max(50, Math.min(90, Math.round(n0))) : 70;
						function commitRange(raw) {
							const n = pct(raw);
							if (n === pending || busy || !memSet) return;
							save(n, n > 0 ? t("lab.notice.strengthOn", { value: n }) : t("lab.notice.off"));
						}
						return h("div", { className: "smem-mmr-slider", key: "slider" }, [
							h("input", {
								type: "range", className: "smem-mmr-range", key: "r", min: 50, max: 90, step: 5, value: String(rv),
								disabled: busy || !memSet, "aria-label": t("mmr.rangeAria"),
								onChange: function (e) { setDraft(String(e.target.value)); },
								onMouseUp: function (e) { commitRange(e.target.value); },
								onTouchEnd: function (e) { commitRange(e.currentTarget.value); },
								onKeyUp: function (e) {
									if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown"].indexOf(e.key) >= 0) commitRange(e.currentTarget.value);
								},
							}),
							h("div", { className: "smem-mmr-ticks", key: "ticks", "aria-hidden": "true" }, [h("span", { key: "a" }, "50"), h("span", { key: "b" }, t("mmr.tickDefault")), h("span", { key: "c" }, "90")]),
							h("div", { className: "smem-mmr-desc", key: "desc", "aria-hidden": "true" }, [h("span", { key: "a" }, t("mmr.descLow")), h("span", { key: "b" }, t("mmr.descHigh"))]),
						]);
					})(),
					h("div", { className: "smem-autodream-note", key: "hint" }, t("lab.hint.strength")),
					h("div", { className: "smem-autodream-note", key: "restart" },
						t("lab.note.restart", { active: active, pending: pending })),
				]),

				// 3.6.0：写后体检 / 时间线阶段提醒 / 压缩前记忆提醒三张卡已搬到「自动整理」页
				// （挂载点见 client/70-memory-panel.js 的 auto 分支）；这里只留 MMR 与待办看板。

				// ── 2.11.0 新增：待办清单看板（界面入口类开关，改完立刻生效）──
				h(TodoBoardLabCard, { key: "todos", ctx: props.ctx }),

				// 错误与回执留在最后：不管在哪按的，结果都得看得见。
				err ? h("div", { className: "smem-err", key: "err" }, "⚠ " + err) : null,
				notice ? h("div", { className: "smem-ok", key: "ok" }, "✓ " + notice) : null,
			]);
		}

		/**
		 * 自动整理页里的「写后体检」卡（3.2.x，补 3.2.0 的面板缺口；3.6.0 起从实验性页搬来）。
		 *
		 * 与 `PreCompactLabCard` 同构的读 → 开关 → 说明 → 错误与回执，只是没有数值项。
		 * 开关默认关；live 生效，不用重启（host 每次写后现读）。代价说明必须写清：
		 * 打开后会读刚写完的记忆、体检格式、缺索引时只追加一行、提示近似重复，
		 * 并在 `<状态根>/hygiene.json` 记台账；**不改正文、不合并、不删除**。
		 */
		function WriteHygieneLabCard(props) {
			const remote = stableRemote(props.ctx, "remote.memory");
			const sSet = react.useState(null); const memSet = sSet[0], setMemSet = sSet[1];
			const sOn = react.useState(false); const on = sOn[0], setOn = sOn[1];
			const sBusy = react.useState(false); const busy = sBusy[0], setBusy = sBusy[1];
			const sErr = react.useState(null); const err = sErr[0], setErr = sErr[1];
			const sNotice = react.useState(""); const notice = sNotice[0], setNotice = sNotice[1];

			react.useEffect(function () {
				if (!remote || typeof remote.getSettings !== "function") {
					setErr(t("hygiene.lab.err.noSettings"));
					return;
				}
				Promise.resolve(remote.getSettings()).then(function (res) {
					const d = unwrap(res) || {};
					setMemSet(d);
					const lab = d.pendingExperimental || d.experimental || {};
					setOn(Number(lab.writeHygiene) > 0);
				}, function (e) { setErr(String((e && e.message) || e)); });
			}, []);

			function toggle() {
				if (!remote || typeof remote.setSettings !== "function") {
					setErr(t("hygiene.lab.err.noSettings"));
					return;
				}
				const next = on ? 0 : 1;
				setBusy(true); setErr(null); setNotice("");
				// setSettings 自带 {ok, settings, restartRequired}：直接读，不要 unwrap。
				Promise.resolve(remote.setSettings({ experimental: { writeHygiene: next } })).then(function (out) {
					setBusy(false);
					if (out && out.ok === false) { setErr(out.error || t("lab.err.rejected")); return; }
					if (out && out.settings) setMemSet(out.settings);
					setOn(next > 0);
					setNotice(t(next > 0 ? "hygiene.lab.notice.on" : "hygiene.lab.notice.off"));
				}, function (e) {
					setBusy(false);
					setErr(String((e && e.message) || e));
				});
			}

			const statusText = busy
				? t("lab.action.saving")
				: (on ? t("hygiene.lab.status.on") : t("hygiene.lab.status.off"));

			return h("div", { className: "smem-module-card" }, [
				h("div", { className: "smem-modcard-head", key: "head" }, [
					h(Switch, {
						key: "sw",
						on: on,
						label: t("hygiene.lab.switch"),
						title: t("hygiene.lab.switch.title"),
						disabled: busy || !memSet,
						onClick: toggle,
					}),
					h("span", { className: "smem-modcard-title", key: "t" }, t("hygiene.lab.title")),
					h("span", { className: "smem-modcard-status", key: "s" }, statusText),
				]),
				h("div", { className: "smem-autodream-sec", key: "what" }, [
					h("div", { className: "smem-autodream-note", key: "p1" }, t("hygiene.lab.what1")),
					h("div", { className: "smem-autodream-note", key: "p2" }, t("hygiene.lab.what2")),
					h("div", { className: "smem-autodream-note", key: "p3" }, t("hygiene.lab.what3")),
				]),
				err ? h("div", { className: "smem-err", key: "err" }, "⚠ " + err) : null,
				notice ? h("div", { className: "smem-ok", key: "ok" }, "✓ " + notice) : null,
			]);
		}

		/**
		 * 自动整理页里的「压缩前记忆提醒」卡（2.17.0；3.6.0 起从实验性页搬来）。
		 *
		 * 与 `TodoBoardLabCard` 同构：读 → 开关 → 说明 → 数值 → 错误与回执。
		 * 为什么单开一张卡而不是塞进 MMR 那张：它**不改选材**，改的是「会话里会不会
		 * 冒出一条提醒」。出事的样子也不同 —— MMR 出事是「该来的记忆没来」，这条出事是
		 * 「该提醒的时候没提醒」。用户在面板上得能分别关掉。
		 *
		 * ⚠️ 这里的 3 / 20 / 8 是**客户端的一份副本**（宿主侧 `EXPERIMENTAL_SPECS`
		 * 才是判据）。为什么只能复制：client bundle 不能 import `memory/experimental.js`
		 * —— 那条模块链会拉到 `node:os` 与 `process.env`，在浏览器里直接炸。所以边界写在
		 * 这里是既定取舍（MMR 卡的 0–100 同样如此）；改动时两边一起改，宿主那边会拒越界值。
		 */
		function PreCompactLabCard(props) {
			const remote = stableRemote(props.ctx, "remote.memory");
			const sSet = react.useState(null); const memSet = sSet[0], setMemSet = sSet[1];
			const sOn = react.useState(false); const on = sOn[0], setOn = sOn[1];
			const sLead = react.useState("8"); const lead = sLead[0], setLead = sLead[1];
			const sBusy = react.useState(false); const busy = sBusy[0], setBusy = sBusy[1];
			const sErr = react.useState(null); const err = sErr[0], setErr = sErr[1];
			const sNotice = react.useState(""); const notice = sNotice[0], setNotice = sNotice[1];

			/**
			 * 读整数：非数字给默认值。
			 * 与上面 `pct` 的区别是有意的 —— 那个把非法当 0（= 关闭），而提前量的 0 不是
			 * 合法值，静默变成 0 会让用户以为自己关掉了开关。
			 */
			const readInt = function (v, dflt) {
				const n = Number(v);
				return Number.isFinite(n) ? Math.round(n) : dflt;
			};

			// 初次挂载：以宿主设置里的值为准（live 开关的 pending 与 active 是一致的）。
			react.useEffect(function () {
				if (!remote || typeof remote.getSettings !== "function") {
					setErr(t("pre.compact.err.noSettings"));
					return;
				}
				Promise.resolve(remote.getSettings()).then(function (res) {
					const d = unwrap(res) || {};
					setMemSet(d);
					const lab = d.pendingExperimental || d.experimental || {};
					setOn(readInt(lab.preCompact, 0) > 0);
					setLead(String(readInt(lab.preCompactLead, 8)));
				}, function (e) { setErr(String((e && e.message) || e)); });
			}, []);

			/** 写一项：`setSettings` 自带 `{ok, settings, restartRequired}`，不要过 unwrap。 */
			function save(patch, okMsg) {
				if (!remote || typeof remote.setSettings !== "function") {
					setErr(t("pre.compact.err.noSettings"));
					return;
				}
				setBusy(true); setErr(null); setNotice("");
				Promise.resolve(remote.setSettings({ experimental: patch })).then(function (out) {
					setBusy(false);
					if (out && out.ok === false) { setErr(out.error || t("lab.err.rejected")); return; }
					if (out && out.settings) setMemSet(out.settings);
					setNotice(okMsg);
				}, function (e) {
					setBusy(false);
					setErr(String((e && e.message) || e));
				});
			}

			function toggle() {
				const next = on ? 0 : 1;
				setOn(next > 0);
				save({ preCompact: next }, t(next > 0 ? "pre.compact.notice.on" : "pre.compact.notice.off"));
			}

			/** 保存提前量：本地先拦明显笔误（宿主也会拒，但白跑一趟没必要）。 */
			function saveLead() {
				const raw = String(lead == null ? "" : lead).trim();
				const n = Number(raw);
				if (raw === "" || !Number.isInteger(n) || n < 3 || n > 20) { setErr(t("pre.compact.err.range")); return; }
				save({ preCompactLead: n }, t("pre.compact.notice.lead", { value: n }));
			}

			const statusText = busy
				? t("lab.action.saving")
				: (on ? t("pre.compact.status.on", { value: readInt(lead, 8) }) : t("pre.compact.status.off"));

			return h("div", { className: "smem-module-card" }, [
				h("div", { className: "smem-modcard-head", key: "head" }, [
					h(Switch, {
						key: "sw",
						on: on,
						label: t("pre.compact.switch"),
						title: t("pre.compact.switch.title"),
						disabled: busy || !memSet,
						onClick: toggle,
					}),
					h("span", { className: "smem-modcard-title", key: "t" }, t("pre.compact.title")),
					h("span", { className: "smem-modcard-status", key: "s" }, statusText),
				]),

				h("div", { className: "smem-autodream-sec", key: "what" }, [
					h("div", { className: "smem-autodream-note", key: "p1" }, t("pre.compact.what1")),
					h("div", { className: "smem-autodream-note", key: "p2" }, t("pre.compact.what2")),
					h("div", { className: "smem-autodream-note", key: "p3" }, t("pre.compact.what3")),
				]),

				h("div", { className: "smem-autodream-sec", key: "lead" }, [
					h("div", { className: "smem-autodream-row", key: "r" }, [
						h("span", { className: "smem-autodream-key", key: "k" }, t("pre.compact.lead")),
						h("input", {
							className: "smem-input smem-num", key: "i", type: "number", min: 3, max: 20, step: 1,
							value: lead,
							disabled: busy || !memSet,
							onChange: function (e) { setLead(e.target.value); },
						}),
						h("span", { className: "smem-muted", key: "u" }, t("pre.compact.unit")),
						h("button", {
							type: "button", className: "smem-btn smem-btn-primary", key: "save",
							disabled: busy || !memSet, onClick: saveLead,
						}, busy ? t("lab.action.saving") : t("lab.action.save")),
					]),
					h("div", { className: "smem-autodream-note", key: "hint" }, t("pre.compact.hint.lead")),
				]),

				err ? h("div", { className: "smem-err", key: "err" }, "⚠ " + err) : null,
				notice ? h("div", { className: "smem-ok", key: "ok" }, "✓ " + notice) : null,
			]);
		}

		/**
		 * 自动整理页里的「时间线阶段提醒」卡（3.5.2；3.6.0 起从实验性页搬来）。
		 *
		 * 与 `WriteHygieneLabCard` 同构：读 → 开关 → 说明 → 错误与回执，只是没有数值项。
		 * 开关默认关，live 生效（宿主在每次 `timeline_tasks` 结果后现读）。
		 *
		 * 依赖说明必须写在卡上：本功能只在官方「时间线」插件启用、且它的任务树里有叶子
		 * 被标成完成时才会触发；没装或没启用时间线时打开开关也不会发生任何事。
		 * 卡片只写 `{ experimental: { timelineNudge: 0|1 } }`，不碰别的实验项。
		 */
		function TimelineNudgeLabCard(props) {
			const remote = stableRemote(props.ctx, "remote.memory");
			const sSet = react.useState(null); const memSet = sSet[0], setMemSet = sSet[1];
			const sOn = react.useState(false); const on = sOn[0], setOn = sOn[1];
			const sBusy = react.useState(false); const busy = sBusy[0], setBusy = sBusy[1];
			const sErr = react.useState(null); const err = sErr[0], setErr = sErr[1];
			const sNotice = react.useState(""); const notice = sNotice[0], setNotice = sNotice[1];

			react.useEffect(function () {
				if (!remote || typeof remote.getSettings !== "function") {
					setErr(t("timeline.nudge.err.noSettings"));
					return;
				}
				Promise.resolve(remote.getSettings()).then(function (res) {
					const d = unwrap(res) || {};
					setMemSet(d);
					const lab = d.pendingExperimental || d.experimental || {};
					setOn(Number(lab.timelineNudge) > 0);
				}, function (e) { setErr(String((e && e.message) || e)); });
			}, []);

			function toggle() {
				if (!remote || typeof remote.setSettings !== "function") {
					setErr(t("timeline.nudge.err.noSettings"));
					return;
				}
				const next = on ? 0 : 1;
				setBusy(true); setErr(null); setNotice("");
				// setSettings 自带 {ok, settings, restartRequired}：直接读，不要 unwrap。
				Promise.resolve(remote.setSettings({ experimental: { timelineNudge: next } })).then(function (out) {
					setBusy(false);
					if (out && out.ok === false) { setErr(out.error || t("lab.err.rejected")); return; }
					if (out && out.settings) setMemSet(out.settings);
					setOn(next > 0);
					setNotice(t(next > 0 ? "timeline.nudge.notice.on" : "timeline.nudge.notice.off"));
				}, function (e) {
					setBusy(false);
					setErr(String((e && e.message) || e));
				});
			}

			const statusText = busy
				? t("lab.action.saving")
				: (on ? t("timeline.nudge.status.on") : t("timeline.nudge.status.off"));

			return h("div", { className: "smem-module-card" }, [
				h("div", { className: "smem-modcard-head", key: "head" }, [
					h(Switch, {
						key: "sw",
						on: on,
						label: t("timeline.nudge.switch"),
						title: t("timeline.nudge.switch.title"),
						disabled: busy || !memSet,
						onClick: toggle,
					}),
					h("span", { className: "smem-modcard-title", key: "t" }, t("timeline.nudge.title")),
					h("span", { className: "smem-modcard-status", key: "s" }, statusText),
				]),
				h("div", { className: "smem-autodream-sec", key: "what" }, [
					h("div", { className: "smem-autodream-note", key: "p1" }, t("timeline.nudge.what1")),
					h("div", { className: "smem-autodream-note", key: "p2" }, t("timeline.nudge.what2")),
					h("div", { className: "smem-autodream-note", key: "p3" }, t("timeline.nudge.what3")),
				]),
				err ? h("div", { className: "smem-err", key: "err" }, "⚠ " + err) : null,
				notice ? h("div", { className: "smem-ok", key: "ok" }, "✓ " + notice) : null,
			]);
		}
		/**
		 * 「不参与整理的文件」勾选面板（2.10.1 体积治理 · 契约 §6）。
		 *
		 * 这一块原来是「一行说明 + 一个输名字的输入框」（自动做梦 → 设置 → 保留名保护名单）。
		 * 名单当时只有一个作用：注入时跳过。手输名字够用，因为写错了的后果只是「多注入一条」。
		 * 2.10.1 起它多了一层作用 —— 自动做梦的体积治理与 `trim_memory` **都按这份名单跳过**，
		 * 于是 `project_note.md` / `project_notes.md` 这种一位之差从「无害」变成「该保护的那条
		 * 被裁了，而你当时以为自己写了」。结论：名字不该靠手打，要从**目录里现成的文件名**里勾。
		 *
		 * 界面上每句话都对应一条事实，不是修饰：
		 *   1. 两个内置名（索引 / 流水）**不可取消** —— 它们各有自己的规则，取消保护只会让
		 *      「被当作普通记忆处理」成为可能。
		 *   2. 保存后**要重启 DSH** —— 名单在模块加载时读进内存（宿主的 `RESERVED_FILES`），
		 *      写盘只是写盘。界面上永远不写「已生效」。
		 *   3. 宿主没有设置接口时**只读、换文案、不报错** —— 旧宿主不该因为少一个接口就红一片。
		 *
		 * 状态只有一份，且**放在宿主里**（`AutodreamPanel` 的 `tidyState`，见 60 分片）：
		 * chips、「加入名单」输入框、勾选框画的全是同一份选择，所以不会出现
		 * 「chips 说勾着、框里没勾」。这也是本仓库既有的分工 —— `72-files-view.js` 就是
		 * 「纯渲染，状态在上层」。这个分片因此**不持有任何 hook**：它只把 props 画出来，
		 * 把动作交给 `onState` / `onSettings`。
		 *
		 * 「选择」用**增量**表达（`add` / `drop` 两个数组，相对宿主已保存的 `reservedExtra`）：
		 * 这样保存成功后把两个数组清空就等于「已对齐」，不需要第三个影子状态去同步，
		 * 也就没有「同步晚一拍」的那类 bug。
		 */

		/** 名字比较键：大小写无关（Windows 上 `MEMORY.md` 与 `memory.md` 是同一个文件）。 */
		function tidyKey(name) {
			return String(name == null ? "" : name).toLowerCase();
		}

		/**
		 * 归一化一份名字列表：去空、去重（大小写无关）、保序。
		 * 宿主那边也会做同样的事；这里做是为了「勾选 → 保存 → 回执校验」三处用同一把尺子。
		 */
		function tidyList(v) {
			const out = [];
			const seen = {};
			(Array.isArray(v) ? v : []).forEach(function (x) {
				const s = String(x == null ? "" : x).trim();
				if (!s) return;
				const k = tidyKey(s);
				if (seen[k]) return;
				seen[k] = true;
				out.push(s);
			});
			return out;
		}

		/**
		 * 勾选列表的行：内置 → 目录里的文件 → 已声明但文件已不在的。
		 *
		 * 顺序固定是**有意的**：勾一个文件不该让它在列表里换位置（那会让人以为点错了）。
		 * 「已声明但文件已不在」的单列一类 —— 名单里留着一个不存在的名字是合法的
		 * （文件是后来被改名 / 归档的），但必须看得出来，否则用户永远查不出「为什么没保护上」。
		 */
		function tidyRows(fixed, names, files) {
			const rows = [];
			const seen = {};
			const push = function (name, kind, meta) {
				const k = tidyKey(name);
				if (!k || seen[k]) return;
				seen[k] = true;
				rows.push({ name: String(name), kind: kind, meta: meta || null });
			};
			fixed.forEach(function (n) { push(n, "fixed", null); });
			files.forEach(function (f) { if (f && f.file) push(f.file, "file", f); });
			// 用户声明的（含本趟新勾的）——已在上面出现过的不再重复
			tidyList(names).forEach(function (n) { push(n, "extra", null); });
			return rows;
		}

		function TidyScopePanel(props) {
			const memRemote = stableRemote(props.ctx, "remote.memory");
			const settings = props.settings || null;
			// 宿主里那份界面状态（`{}` 兜底：空 / 旧值都当「什么都没做」）。
			const view = props.state && typeof props.state === "object" ? props.state : {};
			const patch = function (p) {
				if (typeof props.onState === "function") props.onState(Object.assign({}, view, p));
			};

			// 能力分两层（与设置页其它块同一条）：整个 remote 没有 / 只有读没有写。
			const canRead = !!(memRemote && typeof memRemote.getSettings === "function");
			const canWrite = !!(memRemote && typeof memRemote.setSettings === "function");

			// 每个字段都重新认一遍类型：这是「渲染不得抛」的最后一道（host 回执 / 旧状态都可能歪）。
			const files = Array.isArray(view.files) ? view.files : [];
			const query = typeof view.query === "string" ? view.query : "";
			const newName = typeof view.newName === "string" ? view.newName : "";
			const err = typeof view.err === "string" && view.err ? view.err : null;
			const notice = typeof view.notice === "string" && view.notice ? view.notice : null;
			const busy = view.busy === true;
			const add = tidyList(view.add);
			const drop = (Array.isArray(view.drop) ? view.drop : []).map(tidyKey);

			const extras = tidyList(settings && settings.reservedExtra);
			const extraKeys = extras.map(tidyKey);
			// 内置名 = 生效名单里不属于「用户声明」的那些。**不写死两个名字**：
			// 宿主改了名字 / 多了一个内置名，这里跟着变。
			const fixed = tidyList(settings && settings.reserved).filter(function (n) {
				return extraKeys.indexOf(tidyKey(n)) < 0;
			});
			// 当前选择 = 已保存的名单 - 本趟取消的 + 本趟勾上的。
			const selected = tidyList(extras.filter(function (n) {
				return drop.indexOf(tidyKey(n)) < 0;
			}).concat(add));
			const selectedKey = selected.slice().sort().join(",");
			const rows = tidyRows(fixed, selected, files);
			const q = String(query || "").trim().toLowerCase();
			// 搜索只筛「可勾的那些」：内置名恒定显示 —— 它们不是搜索结果，是这一块的前提。
			const shown = rows.filter(function (r) {
				return r.kind === "fixed" || !q || r.name.toLowerCase().indexOf(q) >= 0;
			});
			const picked = fixed.length + selected.length;
			// 与已保存的不一致才提示「未保存」（两个串都由同一把尺子拼出来）。
			const changed = selectedKey !== extras.slice().sort().join(",");

			/**
			 * 落盘一份名单（chips 的立即写 与 保存按钮 共用）。
			 *
			 * `setSettings` 回的是 `{ ok, settings, restartRequired }` —— **不要过 unwrap**
			 * （unwrap 只认 `{ok, value}`，会把 settings 整个吃掉）。回执里带回来的名单
			 * 要跟发出去的对一遍：对不上就不许说「已保存」。
			 */
			function put(next, okMsg) {
				if (!canWrite) { patch({ err: t("ad.tidyScope.noSettings") }); return; }
				if (busy) return;
				const list = tidyList(next);
				patch({ busy: true, err: null, notice: null });
				Promise.resolve(memRemote.setSettings({ reserved: list })).then(function (out) {
					if (out && out.ok === false) {
						patch({ busy: false, err: out.error || t("ad.err.reservedRejected") });
						return;
					}
					const s = out && out.settings ? out.settings : null;
					if (typeof props.onSettings === "function") props.onSettings(s);
					const back = s ? tidyList(s.reservedExtra).slice().sort().join(",") : list.slice().sort().join(",");
					if (s && back !== list.slice().sort().join(",")) {
						// 宿主说了算：回执里的名单不是刚发的那份，就不谎报「已保存」。
						patch({ busy: false, err: t("ad.tidyScope.notApplied"), add: [], drop: [] });
						return;
					}
					patch({
						busy: false,
						err: null,
						// 落盘成功 → 增量清零（选择重新以宿主那份为基准）
						add: [],
						drop: [],
						notice: out && out.restartRequired === false ? t("ad.tidyScope.savedNow") : (okMsg || t("ad.tidyScope.saved")),
					});
				}, function (e) {
					patch({ busy: false, err: String((e && e.message) || e) });
				});
			}

			/** 勾 / 取消一个名字：只改增量，落盘交给「保存」（一次能改好几个）。 */
			function toggle(name, on) {
				const k = tidyKey(name);
				if (on) patch({ add: tidyList(add.concat([name])), drop: drop.filter(function (x) { return x !== k; }) });
				else patch({ add: add.filter(function (x) { return tidyKey(x) !== k; }), drop: drop.concat([k]) });
			}

			/** chips 上的 ✕：旧入口，点一下立刻落盘（沿用 2.1.0 起的行为）。 */
			function removeName(name) {
				const k = tidyKey(name);
				put(selected.filter(function (x) { return tidyKey(x) !== k; }), t("ad.notice.reservedSaved"));
			}

			/** 「加入名单」：与宿主同一套校验（单个 .md 文件名、不许带路径、不许重复）。 */
			function addName() {
				const name = String(newName || "").trim();
				if (!name) { patch({ err: t("ad.err.reservedNeedName") }); return; }
				if (!name.endsWith(".md") || name.includes("/") || name.includes("\\") || name.startsWith("..")) {
					patch({ err: t("ad.err.reservedBadName", { name: name }) });
					return;
				}
				if (selected.some(function (x) { return tidyKey(x) === tidyKey(name); })) {
					patch({ err: t("ad.err.reservedDup", { name: name }) });
					return;
				}
				patch({ newName: "" });
				put(selected.concat([name]), t("ad.notice.reservedSaved"));
			}

			/** 一行元信息：内置说「不可取消」，文件说体积与类型，已声明但没文件就直说。 */
			function metaText(r) {
				if (r.kind === "fixed") return t("ad.tidyScope.builtin");
				if (!r.meta) return t("ad.tidyScope.missing");
				const size = typeof r.meta.size === "number" ? fmtSize(r.meta.size) : "";
				const kind = r.meta.type ? typeLabel(r.meta.type) : "";
				const base = [size, kind].filter(Boolean).join(" · ");
				return r.meta.locked ? base + " · " + t("ad.tidyScope.locked") : base;
			}

			const isOn = function (name) {
				const k = tidyKey(name);
				return fixed.some(function (x) { return tidyKey(x) === k; }) ||
					selected.some(function (x) { return tidyKey(x) === k; });
			};

			const rowEl = function (r) {
				const on = isOn(r.name);
				const locked = r.kind === "fixed";
				// 行用现成的 `.smem-check`（复选框 + 手型 + accent-color 都已经在库里），
				// 只把「内置不可取消」的视觉差别用内联样式补上 —— 不为这一块再长一段 CSS。
				return h("label", {
					className: "smem-check smem-tidy-row",
					key: "row-" + r.name,
					"data-on": on ? "1" : "0",
					style: locked
						? { opacity: 0.72, cursor: "default" }
						: (canWrite ? null : { cursor: "default" }),
				}, [
					h("input", {
						type: "checkbox", key: "c", className: "smem-tidy-check",
						checked: on,
						disabled: locked || busy || !canWrite,
						title: locked ? t("ad.tidyScope.builtin") : "",
						onChange: function (e) { toggle(r.name, !!(e && e.target && e.target.checked)); },
					}),
					h("span", { key: "n", style: { minWidth: "150px" } }, r.name),
					h("span", { className: "smem-status", key: "m" }, metaText(r)),
				]);
			};

			return h("div", { className: "smem-tidy-scope", key: "tidy" }, [
				// ── 已选 chips（内置固定 + 当前选择可删）──
				h("div", { className: "smem-raw-names", key: "fixed" }, fixed.map(function (n) {
					return h("span", { className: "smem-chip smem-chip--fixed", key: n, title: t("ad.reserved.fixedTitle") }, n + t("ad.reserved.fixedSuffix"));
				})),
				h("div", { className: "smem-raw-names", key: "extra" },
					selected.length
						? selected.map(function (n) {
								return h("span", { className: "smem-chip", key: n, "data-on": "1" }, [
									n,
									h("button", {
										type: "button", className: "smem-chip-x", key: "x",
										title: t("ad.reserved.removeTitle", { name: n }),
										disabled: busy || !canWrite,
										onClick: function () { removeName(n); },
									}, "✕"),
								]);
							})
						: h("span", { className: "smem-status", key: "none" }, t("ad.reserved.empty"))),
				// 旧入口保留在 chips 上：手输一个还没落到目录里的名字仍然有用（先保护、后建文件）。
				h("div", { className: "smem-autodream-row", key: "add" }, [
					h("input", {
						className: "smem-input", key: "i",
						style: { flex: "1", minWidth: "150px" },
						value: newName,
						disabled: busy || !canWrite,
						placeholder: t("ad.reserved.placeholder"),
						onChange: function (e) { patch({ newName: (e && e.target && e.target.value) || "" }); },
					}),
					h("button", {
						type: "button", className: "smem-btn", key: "a",
						disabled: busy || !canWrite, onClick: addName,
					}, t("ad.action.addToList")),
				]),

				// ── 勾选面板：从目录里现成的文件名里勾 ──
				h("div", { className: "smem-autodream-row", key: "head" }, [
					h("span", { key: "t", style: { fontWeight: "600", fontSize: "12.5px" } }, t("ad.tidyScope.title")),
					h("span", { className: "smem-status", key: "c" }, t("ad.tidyScope.count", { on: String(picked), total: String(rows.length) })),
				]),
				h("div", { className: "smem-autodream-note", key: "n1" }, t("ad.tidyScope.note1")),
				h("div", { className: "smem-autodream-note", key: "n2" }, t("ad.tidyScope.note2")),
				!canRead
					? h("div", { className: "smem-autodream-note smem-ad-warn", key: "nosettings" }, t("ad.tidyScope.noSettings"))
					: null,
				canRead && !settings
					? h("div", { className: "smem-status", key: "loading" }, t("ad.loading"))
					: null,
				canRead
					? h("div", { className: "smem-autodream-row", key: "search" }, [
							h("input", {
								className: "smem-search", key: "q", type: "search",
								value: query,
								placeholder: t("ad.tidyScope.search"),
								onChange: function (e) { patch({ query: (e && e.target && e.target.value) || "" }); },
							}),
						])
					: null,
				canRead
					? h("div", {
							key: "list",
							// 滚动的是这一块而不是整页：名单可能几十条，把保存按钮推下去就找不到了。
							style: {
								maxHeight: "220px", overflowY: "auto",
								border: "1px solid var(--dsw-alias-border-l1)", borderRadius: "8px",
								padding: "6px 10px",
							},
							className: "smem-autodream-list",
						}, shown.length
							? shown.map(rowEl)
							: [h("div", { className: "smem-status", key: "nomatch" }, t("ad.tidyScope.noMatch"))])
					: null,
				// ── 保存 ──
				h("div", { className: "smem-autodream-row", key: "save" }, [
					h("button", {
						type: "button", className: "smem-btn smem-btn-primary", key: "s",
						disabled: busy || !canWrite, onClick: function () { put(selected, t("ad.tidyScope.saved")); },
					}, busy ? t("ad.tidyScope.saving") : t("ad.tidyScope.save")),
					h("span", { className: "smem-status", key: "h" },
						changed ? t("ad.tidyScope.dirty") : t("ad.tidyScope.restartHint")),
				]),
				// 回执与错误留在这块的最下面：不管按的是 chips 还是保存按钮，结果都在同一处。
				err ? h("div", { className: "smem-err", key: "err" }, "⚠ " + err) : null,
				notice ? h("div", { className: "smem-ok", key: "ok" }, "✓ " + notice) : null,
			]);
		}
		// ── 初始记忆：给 agent 的一份「建骨架」提示词（2.12.0）──────────────
		//
		// 为什么是**提示词**而不是插件替用户建文件（这是 2.12.0 唯一的设计取舍）：
		//   1. 写盘会把「覆盖用户已有记忆」变成一个必须防的风险 —— 防它要状态文件、要
		//      revision 守卫、要撤销栈，三样都是为「一个本不该有的写动作」付的保险费；
		//   2. 随包技能 `skills/sage-mem/SKILL.md` 已经把机制讲过了（frontmatter、四类
		//      前缀、检索与注入）。再来一份「初始记忆」正文，同一件事就有两份真相，
		//      然后开始漂 —— 这正是仓库里 duplication-test 在防的那类坏法；
		//   3. 「该建哪几条、用哪种语言、按谁的情况写」只有会话里的 agent 知道（它看得见
		//      用户、看得见现有库），插件在宿主里只看得见文件名。
		// 所以插件只负责一件事：给一份**可执行的清单**，复制走、粘给 agent。
		//
		// 单一真相源：正文只在本文件定义一次。卡片（`67-initial-guide-card.js`）只渲染与
		// 复制，不写自己的说法；测试直接对 `buildInitialGuide()` 的字符串断言。
		// 正文**只出中文**（与 `56-health-prompt.js`、`skills/sage-mem/SKILL.md` 同一口径），
		// 界面上的按钮与提示走 i18n（`guide.*`）。

		/** 下载时用的文件名（卡片与测试共用一份，别在别处再拼一遍）。 */
		const INITIAL_GUIDE_FILE = "sage-mem-initial-memory.md";

		/**
		 * 提示词的正文行。
		 *
		 * ⚠️ 这里**不许**出现机制细节（frontmatter 字段表、检索打分、注入预算）——
		 * 那些住随包技能里，写在这儿就是第二份真相。这里只写「这次要做什么、怎么不踩坑」。
		 */
		function initialGuideLines() {
			return [
				"请帮我给这个 sage-mem 记忆库起一个骨架。这份清单只说「这次要做什么」；机制（frontmatter 字段、四类前缀、检索与注入）在随包技能里，下面不复述。",
				"",
				"════ 第 0 步 · 先看，别先写 ════",
				"1. 先读 sage-mem 技能（随包技能 skills/sage-mem/SKILL.md），确认 frontmatter 与四类前缀的写法。",
				"2. 先列出记忆目录里现在有什么（search_memory 或直接看目录）—— 这一步的结果决定后面每一步是「新建」还是「只补一行」。",
				"3. 已有文件一律只做增量：`MEMORY.md`、`session-log.md`、以及任何和我打算新建的文件同名或同 `name:` 的，先读全文，只在缺的地方补；不要覆盖、不要重排、不要顺手「整理一下」。拿不准就停下来问我。",
				"4. 不要为了凑齐清单而建文件：某一条我库里已经有相近内容，就跟我说「已有 X，跳过」，别再写一份。",
				"",
				"════ 第 1 步 · 索引 MEMORY.md ════",
				"文件开头一行写清这个库是什么；正文按四类分区，每类一个 `##` 小标题：用户（user_）、反馈与工作方式（feedback_）、项目与进行中的事（project_）、参考资料（reference_）。",
				"每类下面一行一条：`- [文件名](文件名) — 一句话它说什么`。",
				"索引里只留仍然有效的条目，归档的不进索引。",
				"以后每次新建 / 换类型 / 归档，都要同步这一行 —— 索引和目录对不上，检索就会漏（体检会报「漏索引 / 索引悬空」）。",
				"",
				"════ 第 2 步 · 流水 session-log.md ════",
				"开头一句说明用途（这是流水，不参与检索，也不算长期结论）。每条格式固定：",
				"  ## YYYY-MM-DD HH:MM · 一句话标题",
				"  - 做了什么",
				"  - 决定了什么（以及为什么这么定）",
				"  - 留了什么尾巴",
				"每场会话收尾追加一条；长期结论不要塞进流水，写进四类记忆。",
				"",
				"════ 第 2.5 步 · 三件别做的事 ════",
				"1. 别把一整场对话原样搬进记忆 —— 那是流水的事，不是记忆的事。",
				"2. 别为了「看起来完整」补一条以后没人会读的文件；宁可库里少一条。",
				"3. 别改我的既有写法：库里已经有格式（标题层级、字段顺序、语言）就跟随它，不要另立一套。",
				"",
				"════ 第 3 步 · 三条起步记忆 ════",
				"用 write（有 write_memory 就用它，没有就直接编辑文件）新建，正文按我的实际情况写，每条约 20–40 行。frontmatter 至少 name / description / metadata。",
				"不要预置我的个人信息，不要写版本号，不要写 `baseline: true`（那会让它每场都无条件注入）。",
				"",
				"1. feedback_memory-discipline.md —— 这个库记什么、不记什么。",
				"   必须写清：靠读代码 / git / 现有文档能推出来的不存；存的是推不出来的上下文（为什么这么定、踩过什么坑、我偏好什么）。四类前缀怎么选。什么时候该归档而不是继续加长。",
				"2. reference_memory-layout.md —— 库的结构。",
				"   必须写清：记忆目录在哪、archive/ 放什么、索引与流水各自的作用、可以用哪些工具读写（有 write_memory / search_memory 就写它们，没有就写「直接编辑文件」）。",
				"3. feedback_session-hygiene.md —— 会话收尾的固定动作。",
				"   必须写清：写流水；如果启用了待办清单看板，把「已完成，待删除」里的条目搬进流水再从清单删掉；没做完的事留在清单里，别当成结论写进流水。",
				"",
				"════ 第 4 步 · 收尾 ════",
				"1. 列出新建 / 修改了哪些文件，一条一行。",
				"2. 每条新建的记忆补一句：它为什么是「推不出来的」。",
				"3. 告诉我以后每场会话收尾要做什么（三行以内）。",
				"4. 有没做或不确定的，直说 —— 不要静悄悄略过。",
			];
		}

		/**
		 * 组装后的提示词（**全库唯一入口**：卡片复制 / 下载都走它）。
		 *
		 * @returns {{text: string, file: string, lines: number}}
		 */
		function buildInitialGuide() {
			const lines = initialGuideLines();
			return { text: lines.join("\n"), file: INITIAL_GUIDE_FILE, lines: lines.length };
		}
		// ── 初始记忆卡片（2.12.0）：把 `66-initial-guide.js` 的提示词摊开、复制、下载 ──
		//
		// 三条约束（都由这个文件负责，正文不掺和）：
		//   1. **不写盘**：卡片只读提示词，一个记忆文件都不碰 —— 「会不会覆盖我已有的记忆」
		//      这个问题因此不存在。真正动笔的是会话里的 agent，它能先看见用户库里有什么。
		//   2. **复制失败不许静默**（D25）：剪贴板不可用时走 `PromptFallbackModal` 手抄；
		//      下载不可用时同样把文本摊出来 —— 那颗按钮点了没反应是最坏的形态。
		//   3. **提醒弹窗挂在 `.smem-root` 直属层**：`.smem-view` 有进场 transform，
		//      `position:fixed` 会被那个祖先改写定位。所以卡片只**上报**事件，
		//      弹窗由 Section 在根层渲染（与 2.6.0 的复制提示词同一套壳）。
		//
		// 空库自动展开、老库默认收起：卡片是给「刚装完、库还空着」的人用的，
		// 已经有内容的人不该每次进来都看见一大段说明。

		/** 卡片的展开状态：空库默认展开（这就是他们要做的事），有记忆时默认收起。 */
		function InitialGuideCard(props) {
			const empty = props && props.empty === true;
			const sOpen = react.useState(empty); const open = sOpen[0], setOpen = sOpen[1];
			const sCopied = react.useState(false); const copied = sCopied[0], setCopied = sCopied[1];
			const built = buildInitialGuide();

			function copy() {
				copyPromptText(built.text).then(function (ok) {
					if (ok) {
						setCopied(true);
						if (props && typeof props.onCopied === "function") props.onCopied();
						return;
					}
					// 失败：把文本交回上层摊出来（不在这里渲染模态 —— 见文件头第 3 条）。
					if (props && typeof props.onCopyFailed === "function") props.onCopyFailed(built.text);
				});
			}

			/** 下载成 .md：走 Blob + 临时 `<a download>`；任何一步不可用都退回复制兜底。 */
			function download() {
				const fallback = function () {
					if (props && typeof props.onCopyFailed === "function") props.onCopyFailed(built.text);
				};
				try {
					if (typeof document === "undefined" || !document || typeof document.createElement !== "function" ||
						typeof Blob !== "function" || typeof URL === "undefined" || typeof URL.createObjectURL !== "function") {
						fallback();
						return;
					}
					const url = URL.createObjectURL(new Blob([built.text], { type: "text/markdown;charset=utf-8" }));
					const a = document.createElement("a");
					a.href = url;
					a.download = built.file;
					document.body.appendChild(a);
					if (typeof a.click === "function") a.click();
					document.body.removeChild(a);
					URL.revokeObjectURL(url);
				} catch (e) {
					fallback();
				}
			}

			const status = copied
				? t("guide.status.copied")
				: (empty ? t("guide.status.empty") : t("guide.status.filled"));

			return h("div", { className: "smem-guide smem-module-card" }, [
				h("div", { className: "smem-modcard-head", key: "head" }, [
					h("span", { className: "smem-modcard-title", key: "t" }, t("guide.title")),
					h("span", { className: "smem-modcard-status", key: "s" }, status),
					h("button", {
						type: "button", className: "smem-btn", key: "x",
						"aria-expanded": open ? "true" : "false",
						onClick: function () { setOpen(!open); },
					}, open ? t("guide.collapse") : t("guide.expand")),
				]),
				open
					? h("div", { className: "smem-guide-body", key: "body" }, [
							h("div", { className: "smem-autodream-note", key: "why1" }, t("guide.why1")),
							h("div", { className: "smem-autodream-note", key: "why2" }, t("guide.why2")),
							h("pre", { className: "smem-guide-preview", key: "preview" }, built.text),
							h("div", { className: "smem-guide-actions", key: "act" }, [
								h("button", {
									type: "button", className: "smem-btn smem-btn-primary", key: "copy",
									onClick: copy,
								}, copied ? t("guide.copy.again") : t("guide.copy")),
								h("button", { type: "button", className: "smem-btn", key: "dl", onClick: download }, t("guide.download")),
								h("span", { className: "smem-muted", key: "hint" }, t("guide.hint")),
							]),
						])
					: h("div", { className: "smem-autodream-note", key: "closed" }, t("guide.closedNote")),
			]);
		}

		/**
		 * 复制成功后的提醒弹窗（渲染在 `.smem-root` 直属层，由 Section 挂）。
		 *
		 * 为什么要弹一下：复制成功是**没有视觉证据**的动作（剪贴板不可见），而下一步
		 * 「粘到会话里发给 agent」是用户必须自己做的事 —— 不提醒，用户会以为插件已经建好了。
		 */
		function InitialGuideNotice(props) {
			return h("div", { className: "smem-modal-host" }, [
				h("div", { className: "smem-modal-scrim", key: "scrim", onClick: props.onClose }),
				h("div", {
					className: "smem-modal", key: "m",
					role: "dialog", "aria-modal": "true",
					"aria-label": t("guide.notice.title"),
				}, [
					h("div", { className: "smem-modal-title", key: "t" }, t("guide.notice.title")),
					h("div", { className: "smem-modal-body", key: "b" }, [
						h("div", { key: "1" }, t("guide.notice.step1")),
						h("div", { key: "2", style: { marginTop: "6px" } }, t("guide.notice.step2")),
						h("div", { className: "smem-ar-hint", key: "3", style: { marginTop: "8px" } }, t("guide.notice.hint")),
					]),
					h("div", { className: "smem-modal-foot", key: "f" }, [
						h("button", { type: "button", className: "smem-btn smem-btn-primary", key: "ok", onClick: props.onClose }, t("guide.notice.ok")),
					]),
				]),
			]);
		}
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
		/**
		 * `HH:mm:ss`（本地时区，格式与 locale 无关）。
		 *
		 * ⚠️ **不许用 `toLocaleTimeString()`**（2.33.1 改）：它的输出同时依赖**时区**与**运行环境的
		 * locale** —— 同一份数据在 zh-CN / en-US / C 下分别是 `14:23:05` / `2:23:05 PM` / `14:23:05`，
		 * 于是「最后导出于几点」这句在界面上跨机器长得不一样，界面快照也永远没法跨平台稳定
		 * （2026-12-04 实测：本地 Windows +08:00 与 CI ubuntu UTC 的 `ext` 屏哈希不同，
		 * 而且两边都跑 UTC 时仍因 locale 不同而不同）。
		 *
		 * 自己拼是照 `79-todo-board.js` 的 `todoStamp` 的先例：那边早就用 `padStart` 拼
		 * `YYYY-MM-DD HH:mm` 了，理由是「人读的本地时间，格式化不许随环境变」。这里是同一件事。
		 * 时区仍是本地（用户想知道「我这边的几点」），跨时区的确定性由调用方保证 —— 快照测试
		 * 会注入 `TZ=UTC` 再渲染。
		 */
		function extClockOf(ms) {
			const d = new Date(ms);
			const p = function (n) { return String(n).padStart(2, "0"); };
			return p(d.getHours()) + ":" + p(d.getMinutes()) + ":" + p(d.getSeconds());
		}

		/**
		 * 端点状态那两行（2.32.0 从 68 搬出）。
		 *
		 * 为什么单独搬：这两行是**纯派生**（只读 status / statusErr，不碰 state、不发请求），
		 * 但它们的措辞有三条产品规则容易在改动中丢掉，放在一起才看得见：
		 *
		 *   1. **没导出过就明说「还没跑过」**，不要显示成「0 秒前」——后者是在撒谎。
		 *   2. **「读不到」不能画成「未启动」**：后者会让用户以为端点真的没起来（审计 P1-7）。
		 *   3. 端点起来了但报错时，把**宿主给的原因**原样带出来，别只说「起不来」。
		 *
		 * @param {object|null} status — `externalStatus()` 的结果
		 * @param {string} statusErr — 读状态失败时的错误文本（非空则走第 2 条）
		 * @returns {{ lastLine: string, endpointLine: string }}
		 */
		function endpointLinesOf(status, statusErr) {
			const endpoint = (status && status.endpoint) || null;

			const lastLine = !status || !status.lastExportAt
				? t("ext.lastExport.never")
				: t("ext.lastExport", {
					time: extClockOf(status.lastExportAt),
					written: status.written, unchanged: status.unchanged, deleted: status.deleted,
				});

			const endpointLine = statusErr
				? t("ext.endpoint.readFailed", { error: statusErr })
				: (!endpoint
					? t("ext.endpoint.off")
					: (endpoint.listening
						? t("ext.endpoint.on", { url: endpoint.url })
						: (endpoint.error ? t("ext.endpoint.error", { error: endpoint.error }) : t("ext.endpoint.off"))));

			return { lastLine, endpointLine };
		}
		/**
		 * 「接入片段」的正文（2.31.0）—— 一段可以直接贴进别的 agent 规则文件的文字。
		 *
		 * 为什么要这个东西：MCP 是**客户端驱动**的，端点没法把记忆推进对方的上下文。
		 * 能做的「被动」只有两档 —— ① 连接时给的 `instructions`（我们已经在用），
		 * ② 用户把它贴进 CLAUDE.md / AGENTS.md / .cursorrules 这类规则文件。
		 * 这一条走的是第二档：不是自动化，是把「什么时候该查记忆」写进对方每一轮都读的地方。
		 *
		 * 只拼文本、不碰网络也不碰磁盘 —— 复制由调用方用 `copyPromptText` 做（它带降级）。
		 */
		function externalGuideText(port) {
			const p = Number(port) > 0 ? Math.trunc(Number(port)) : 7461;
			return t("ext.guide.body", { port: String(p) });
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
		// ── 文件列表这一屏（1.5.3 从 Section 里抽出；D23 计划的 72 片）──────────
		// 只负责「按状态/筛选把卡片摆出来 + 四种空态」；状态、筛选语义、动作回调全部由 Section 传。
		// 抽出的判据：它是 Section 里最大的一块纯渲染，而卡片组件（Card / ArchivedCard）本来就在 50 共享层。
		// ── DSH 原生主题（2026-12-18）：当前范围 · 类型分布色段条（纯展示 + 复用现成的 toggleIn） ──
		// 口径：状态 + 标签 + 搜索收窄之后、**类型筛选之前**的集合；点某一段 = 把该类型加进 typeFilter，再点取消。
		// 不新增任何状态：props.items 是 Section 算好的「类型筛选前」的条目，typeFilter/setTypeFilter/toggleIn 原样复用。
		function TypeDistBar(props) {
			// 本地别名：不直接用被静态守卫盯上的回调名（review-211-q16 的 closureCallViolations 只认 FilesView 顶层解构）
			const flipType = props.toggleIn;
			const items = props.items || [];
			const total = items.length;
			if (!total) return null;
			const counts = {};
			for (let i = 0; i < items.length; i++) {
				const k = items[i].type || "reference";
				counts[k] = (counts[k] || 0) + 1;
			}
			// 固定顺序：用户 / 反馈 / 项目 / 参考 / 特殊 / 其它（其它按名字）；只画 count>0 的
			const order = ["user", "feedback", "project", "reference", "special"];
			const keys = Object.keys(counts).sort(function (a, b) {
				const ia = order.indexOf(a), ib = order.indexOf(b);
				if (ia >= 0 && ib >= 0) return ia - ib;
				if (ia >= 0) return -1;
				if (ib >= 0) return 1;
				return a < b ? -1 : 1;
			});
			const typeFilter = props.typeFilter || [];
			const hasType = typeFilter.length > 0;
			const scopeName = props.statusFilter === "archived" ? t("dist.scopeArchived") : props.statusFilter === "active" ? t("dist.scopeActive") : t("dist.scopeAll");
			const segs = keys.map(function (k) {
				const n = counts[k];
				const pct = Math.round(n / total * 100);
				const picked = typeFilter.indexOf(k) >= 0;
				const on = !hasType || picked;
				const kc = nativeKindClass(k);
				const lbl = typeLabel(k);
				return h("button", {
					type: "button", key: "seg-" + k,
					className: "smem-dist-seg smem-dist-" + kc + (on ? "" : " is-dim"),
					style: { flex: n + " 1 0" },
					"data-v": k,
					"aria-pressed": picked ? "true" : "false",
					title: t(picked ? "dist.unpick" : "dist.pick", { label: lbl, count: n, pct: pct }),
					onClick: function () { flipType(props.setTypeFilter, k); },
				}, h("i", { "aria-hidden": "true" }));
			});
			const legend = keys.map(function (k) {
				const n = counts[k];
				const pct = Math.round(n / total * 100);
				const picked = typeFilter.indexOf(k) >= 0;
				const on = !hasType || picked;
				const kc = nativeKindClass(k);
				return h("span", { className: "smem-dist-key smem-dist-key-" + kc + (on ? "" : " is-dim"), key: "key-" + k }, [
					h("i", { key: "i", "aria-hidden": "true" }),
					h("span", { key: "l" }, typeLabel(k)),
					h("b", { key: "n" }, String(n)),
					h("em", { key: "p" }, pct + "%"),
				]);
			});
			return h("div", { className: "smem-dist", role: "group", "aria-label": t("dist.title") }, [
				h("div", { className: "smem-dist-head", key: "head" }, [
					h("span", { className: "smem-dist-title", key: "t" }, t("dist.title")),
					h("span", { className: "smem-dist-scope", key: "s" }, scopeName + " · " + t("dist.unit", { count: total })),
					h("span", { className: "smem-dist-hint", key: "h" }, t("dist.hint")),
				]),
				h("div", { className: "smem-dist-bar", key: "bar" }, segs),
				h("div", { className: "smem-dist-legend", key: "legend" }, legend),
			]);
		}

		function FilesView(props) {
			const { loading, totalCount, openAdd, createIndexSkeleton, statusFilter, setStatusFilter, items, archiveItems, filtered, setTypeFilter, setTagFilter, setQuery, busy, restoring, archDelete, archEdit, archLoad, archSaving, archText, setArchText, openArchEdit, saveArchEdit, cancelArchEdit, restoreFile, setArchDelete, setArchEdit, deleteArchivedFile, expanded, onToggleExpanded, deleting, archiving, archiveReason, setArchiveReason, setArchiving, setDeleting, setDeleteRevision, confirmArchive, toggleLock, openEdit, confirmDelete } = props;
			let filesView;
			if (loading && totalCount === 0) {
				filesView = h("div", { className: "smem-skeleton", key: "loading", "data-loading": "1" }, [0, 1, 2].map(function (i) {
					return h("div", { className: "smem-skeleton-row", key: i });
				}));
			} else if (totalCount === 0) {
				filesView = h("div", { className: "smem-empty", key: "empty" }, [
					h("div", { key: "t" }, t("files.emptyTitle")),
					h("button", { type: "button", className: "smem-btn smem-btn-primary", key: "add", onClick: openAdd }, t("action.add")),
					h("button", { type: "button", className: "smem-btn", key: "idx", title: t("files.skeletonTitle"), onClick: createIndexSkeleton }, t("files.skeleton")),
				]);
			} else if (statusFilter === "archived" && archiveItems.length === 0) {
				filesView = h("div", { className: "smem-empty", key: "empty" }, [
					h("div", { key: "t" }, t("files.archiveEmpty")),
					h("button", { type: "button", className: "smem-btn", key: "back", onClick: function () { setStatusFilter("active"); } }, t("files.backToFiles")),
				]);
			} else if (statusFilter === "active" && items.length === 0) {
				filesView = h("div", { className: "smem-empty", key: "empty" }, [
					h("div", { key: "t" }, t("files.activeEmpty", { count: archiveItems.length })),
					h("button", { type: "button", className: "smem-btn", key: "go", onClick: function () { setStatusFilter("archived"); } }, t("files.goArchived")),
				]);
			} else if (filtered.length === 0) {
				filesView = h("div", { className: "smem-empty", key: "empty" }, [
					h("div", { key: "t" }, t("files.noMatch")),
					h("button", { type: "button", className: "smem-btn", key: "clear", onClick: function () { setStatusFilter("active"); setTypeFilter([]); setTagFilter([]); setQuery(""); } }, t("filter.clear")),
				]);
			} else {
				/**
				 * ⚠️ React 的 `key` 必须**在同一列表里唯一**，而 `it.file` 不唯一：
				 * 活动项与归档项的 `file` 都是 basename，同一个记忆「归档一份、又新建一份同名」
				 * 就会出现两个相同的 key（2026-12-06 实测：`project_sage-mem-history.md`
				 * 在 `memory/` 与 `memory/archive/` 各有一份，前者 type=project、后者 type=reference）。
				 *
				 * 后果不是「多渲染一个」，而是 **diff 从此错位**：切换筛选时该移除的节点残留，
				 * 每切一次多留一张同样的卡。用户看到的是「一个筛掉的条目一直挂在最上面」，
				 * 而 `filtered` 里根本没有它 —— 查数据、查判据都会一路干净，最后才发现是 key。
				 * 加来源前缀即可：活动 `act:`、归档 `arch:`。
				 */
				const cardKey = function (it) { return (it.archived === true ? "arch:" : "act:") + it.file; };
				const list = h("div", { className: "smem-list", key: "list" }, filtered.map(function (it) {
					if (it.archived === true) {
						return h(ArchivedCard, {
							key: cardKey(it),
							item: it,
							busy: busy,
							restoring: restoring === it.file,
							deleting: archDelete === it.file,
							editing: archEdit === it.file,
							loading: archLoad && archEdit === it.file,
							saving: archSaving && archEdit === it.file,
							text: archText,
							onText: setArchText,
							onEdit: openArchEdit,
							onSave: saveArchEdit,
							onCancel: cancelArchEdit,
							onRestore: restoreFile,
							// 两个「危险动作的确认」互斥：问到一半又去改文本，界面就会同时摆两个确认条。
							onAskDelete: function (file) { setArchDelete(file); setArchEdit(null); },
							onCancelDelete: function () { setArchDelete(null); },
							onConfirmDelete: deleteArchivedFile,
						});
					}
					return h(Card, {
						key: cardKey(it),
						item: it,
						expanded: !!expanded[it.file],
						deleting: deleting === it.file,
						archiving: archiving === it.file,
						archiveReason: archiveReason,
						busy: busy,
						onArchiveReason: setArchiveReason,
						onAskArchive: function (file) { setArchiving(file); setArchiveReason(""); setDeleting(null); },
						onCancelArchive: function () { setArchiving(null); setArchiveReason(""); },
						onConfirmArchive: confirmArchive,
						onToggleLock: toggleLock,
						// 展开 / 收起是**业务回调**（Q16）：卡片只上报「点了哪张」，
						// 合并逻辑归 Section。旧版这里引用旧 Section 闭包里的 `setExpanded` ——
						// 拆件后它不在本函数作用域，点击即 ReferenceError: setExpanded is not defined。
						onToggle: onToggleExpanded,
						onEdit: openEdit,
						onAskDelete: function (file, revision) { setDeleting(file); setDeleteRevision(revision || null); setArchiving(null); },
						onCancelDelete: function () { setDeleting(null); setDeleteRevision(null); },
						onConfirmDelete: confirmDelete,
					});
				}));
				filesView = statusFilter === "archived"
					? [
							h("div", { className: "smem-ar-banner", key: "banner" }, t("files.archiveIntro")),
							list,
						]
					: list;
			}

			return filesView;
		}

		// ── 筛选条（1.5.2 从 Section 里抽出）────────────────────────────────
		// 只接收 props、只渲染；筛选语义（哪些项互斥、怎么 AND/OR）仍在 Section 里算好再传进来。
		// 抽出来的收益是 Section 少了 60 行 UI 细节，而筛选条可以单独看、单独改（比如以后再加
		// 「只显示锁定」这类维度），不用在一千行的 Section 里翻。
		function FilterBar(props) {
			const { hasFilter, statusFilter, setStatusFilter, totalCount, items, archiveItems, statusItems, typeFilter, setTypeFilter, typeList, typeCounts, tagList, tagShown, tagHiddenCount, tagCounts, tagFilter, setTagFilter, tagOpen, setTagOpen, TAG_VISIBLE_MAX, query, setQuery, toggleIn, sumItem } = props;
			function resetAll() { setStatusFilter("active"); setTypeFilter([]); setTagFilter([]); setQuery(""); }
			// 界面改版（2026-12-18）：筛选器分三行 —— ① 状态 + 类型 ② 标签 ③ 清除筛选（始终在位、小巧的次要按钮）。
			// 「清除」= 回到默认视图：状态「活动中」，其余维度清空。默认状态本身不算筛选，不亮摘要。
			return h("div", { className: "smem-filters", role: "group", "aria-label": "筛选" }, [
				hasFilter
					? h("div", { className: "smem-f-row smem-f-summary-row", key: "sumrow" }, [
						h("div", { className: "smem-filter-summary", key: "sum", role: "group", "aria-label": "已应用的筛选" }, [
							// 默认是「活动中」——它不是筛选条件，不亮摘要；偏离默认才出现状态摘要，撤掉时回到默认。
							statusFilter !== "active"
								? sumItem(t("filter.sumStatus", { value: statusFilter === "archived" ? t("filter.archived") : t("filter.all") }), function () { setStatusFilter("active"); })
								: null,
							typeFilter.map(function (typeId) {
								return sumItem(t("filter.sumType", { value: typeLabel(typeId) }), function () { toggleIn(setTypeFilter, typeId); }, typeId);
							}),
							tagFilter.map(function (g) {
								return sumItem(t("filter.sumTag", { value: g }), function () { toggleIn(setTagFilter, g); });
							}),
							query.trim() ? sumItem(t("filter.sumQuery", { value: query.trim() }), function () { setQuery(""); }) : null,
							h("button", {
								type: "button", className: "smem-sum-clear", key: "all",
								onClick: resetAll,
							}, t("filter.clearAll")),
						]),
					])
					: null,
				h("div", { className: "smem-f-row", key: "row-main" }, [
					h("div", { className: "smem-f-group", key: "status", role: "group", "aria-label": "状态筛选" }, [
						h("span", { className: "smem-filters-label", key: "lst" }, t("filter.statusLabel")),
						// 状态顺序：活动中 → 已归档 → 全部；默认选中第一项（活动中）。
						h("button", {
							type: "button", key: "st-active", className: "smem-chip", "data-v": "active",
							"data-on": statusFilter === "active" ? "1" : "0",
							title: t("filter.activeTitle"),
							onClick: function () { setStatusFilter("active"); },
						}, [t("filter.active"), h("span", { className: "smem-chip-n", key: "n" }, String(items.length))]),
						h("button", {
							type: "button", key: "st-arch", className: "smem-chip", "data-v": "archived",
							"data-on": statusFilter === "archived" ? "1" : "0",
							title: t("filter.archivedTitle"),
							onClick: function () { setStatusFilter("archived"); },
						}, [t("filter.archived"), h("span", { className: "smem-chip-n", key: "n" }, String(archiveItems.length))]),
						h("button", {
							type: "button", key: "st-all", className: "smem-chip", "data-v": "all",
							"data-on": statusFilter === "all" ? "1" : "0",
							title: t("filter.allTitle"),
							onClick: function () { setStatusFilter("all"); },
						}, [t("filter.all"), h("span", { className: "smem-chip-n", key: "n" }, String(totalCount))]),
					]),
					h("span", { className: "smem-sep smem-f-div", key: "sep0", "aria-hidden": "true" }),
					h("div", { className: "smem-f-group", key: "type", role: "group", "aria-label": "类型筛选" }, [
						h("span", { className: "smem-filters-label", key: "lt" }, t("filter.typeLabel")),
						h("button", {
							type: "button", key: "all", className: "smem-chip smem-type-chip smem-type-chip-all",
							"data-on": typeFilter.length ? "0" : "1",
							onClick: function () { setTypeFilter([]); },
						}, [h("i", { className: "smem-type-dot", key: "dot", "aria-hidden": "true" }), t("filter.all"), h("span", { className: "smem-chip-n", key: "n" }, String(statusItems.length))]),
						typeList.map(function (typeId) {
							return h("button", {
								type: "button", key: typeId, className: "smem-chip smem-type-chip smem-type-chip-" + nativeKindClass(typeId),
								"data-v": typeId,
								"data-on": typeFilter.indexOf(typeId) >= 0 ? "1" : "0",
								onClick: function () { toggleIn(setTypeFilter, typeId); },
							}, [h("i", { className: "smem-type-dot", key: "dot", "aria-hidden": "true" }), typeLabel(typeId), h("span", { className: "smem-chip-n", key: "n" }, String(typeCounts[typeId]))]);
						}),
					]),
				]),
				tagList.length
					? h("div", { className: "smem-f-row", key: "row-tags" }, [
						h("div", { className: "smem-f-group", key: "tags", role: "group", "aria-label": "标签筛选" }, [
							h("span", { className: "smem-filters-label", key: "lgt" }, t("filter.tags")),
							tagShown.map(function (g) {
								return h("button", {
									type: "button", key: "tag-" + g, className: "smem-chip",
									"data-on": tagFilter.indexOf(g) >= 0 ? "1" : "0",
									onClick: function () { toggleIn(setTagFilter, g); },
								}, ["#" + g, h("span", { className: "smem-chip-n", key: "n" }, String(tagCounts[g]))]);
							}),
							tagList.length > TAG_VISIBLE_MAX
								? h("button", {
										type: "button", key: "moretag", className: "smem-btn smem-btn-xs",
										title: tagOpen ? t("filter.collapseTags") : t("filter.moreTagsTitle"),
										onClick: function () { setTagOpen(!tagOpen); },
									}, tagOpen ? t("filter.collapseTags") : t("filter.moreTags", { count: String(tagHiddenCount) }) )
								: null,
						]),
					])
					: null,
				h("div", { className: "smem-f-row smem-f-clear-row", key: "row-clear" }, [
					h("button", { type: "button", className: "smem-btn smem-btn-xs smem-clear-btn", key: "clear", onClick: resetAll }, t("filter.clear")),
				]),
			]);
		}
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

		// ── 侧栏入口（1.8.0）─────────────────────────────────────────────
		// 宿主侧栏的官方契约是两个槽位：
		//   `sidebar.panellist`（list 槽）：只画一个 size 见方的图标，行标题由宿主从 label 投影；
		//   `main`（keyed 槽）：key **必须**与侧栏条目 id 相同，选中缺失 key 宿主会直接抛错。
		// 开关（settings.ui.sidebarEntry）是**客户端行为**：这里持有两个 inject 的清理句柄，
		// 关 → 调清理器（宿主会连带注销 register 进去的条目），开 → 重新 inject/register。
		const SIDEBAR_ENTRY_ID = "sage-mem";
		/** 插件 ctx（80-apply 在 apply 时挂进来）；setSidebarEntry 之后要拿它重注册。 */
		let sidebarCtx = null;
		/** 该槽位的清理句柄数组（null = 当前没注册）。 */
		let sidebarDispose = null;

		/**
		 * 侧栏图标：内联 SVG、currentColor、细线 —— 不引外部图片/字体，跟随宿主明暗主题。
		 *
		 * 1.8.2 起字形与仓库根的 `icon.png` 同源：**叠层记忆卡片**（后面一张只描边、低透明，
		 * 前面一张压在左下），不再是「文档三行」。单色而不是品牌金：侧栏图标必须跟随
		 * 宿主的 currentColor，深色 / 浅色主题下才都可读。
		 */
		function SidebarEntryIcon(props) {
			const edge = typeof props.size === "number" && props.size > 0 ? props.size : 16;
			return h("svg", {
				width: edge, height: edge, viewBox: "0 0 16 16", fill: "none",
				"aria-hidden": "true", focusable: "false",
			}, [
				// 后面那张卡：错开、只描边、低透明 —— 表达「一叠记忆」而不是两张孤立的卡。
				h("rect", {
					key: "back", x: "4.4", y: "2.2", width: "9.4", height: "9", rx: "1.8",
					stroke: "currentColor", strokeWidth: "1.2", opacity: "0.45",
				}),
				// 前面那张卡：压在左下，实心描边。
				h("rect", {
					key: "front", x: "2.2", y: "4.8", width: "9.4", height: "9", rx: "1.8",
					stroke: "currentColor", strokeWidth: "1.2",
				}),
				h("path", {
					key: "l1", d: "M4.7 8.2h4.4",
					stroke: "currentColor", strokeWidth: "1.2", strokeLinecap: "round",
				}),
				h("path", {
					key: "l2", d: "M4.7 10.6h3.1",
					stroke: "currentColor", strokeWidth: "1.2", strokeLinecap: "round",
				}),
			]);
		}

		/** 卡片里的错误文案：remote 可能 reject 一个字符串 / 对象 / Error，尽量展开成人话。 */
		function pluginCardErr(e) {
			if (!e) return t("entry.err.saveFailed");
			if (e instanceof Error) return e.message || String(e);
			try {
				const s = JSON.stringify(e);
				return s && s !== "{}" ? s.slice(0, 200) : String(e);
			} catch (_) {
				return String(e);
			}
		}

		/**
		 * 插件详情页的「侧栏入口」卡片（1.8.2）。
		 *
		 * 槽位 `plugins.bundle.config` 是 keyed 槽（key = 包名），宿主在 sage-mem 的插件页里、
		 * description 与「包含的组件」行之间渲染它，ownerProps 为 `{ view: "summary" | "page" }`：
		 *   - summary：标题下的一块摘要位 —— 这里返回 null，不在摘要位重复渲染；
		 *   - page：详情页本体（本卡片自己写设置，所以宿主给的是 page）。
		 *
		 * 数据与设置页同一个来源（remote.memory 的 getSettings / setSettings），切换成功后调
		 * 模块级 `setSidebarEntry`：**立即**增删侧栏图标，不需要刷新 / 重启。
		 * 勾选态一律由服务端回传的 settings 派生 —— 失败时什么都不改，于是自动回到原值。
		 */
		function SidebarEntryConfigCard(props) {
			const ctx = props && props.ctx;
			// 必须走 stableRemote：真实宿主里 ctx.get() 每次返回新对象，进依赖数组会无限重跑。
			const remote = stableRemote(ctx, "remote.memory");
			const sOpen = react.useState(false); const open = sOpen[0], setOpen = sOpen[1];
			const sMode = react.useState("both"); const mode = sMode[0], setMode = sMode[1];
			const sBusy = react.useState(false); const busy = sBusy[0], setBusy = sBusy[1];
			const sErr = react.useState(""); const err = sErr[0], setErr = sErr[1];

			react.useEffect(function () {
				let alive = true;
				readEntrySettings(remote).then(function (loaded) {
					if (!alive || !loaded) return;
					setMode(entryDisplayMode());
				});
				return function () { alive = false; };
			}, [remote]);

			// summary 位不渲染（hooks 必须在上方无条件调用完再返回，规则与顺序都不变）。
			if (props && props.view === "summary") return null;

			function toggle(next) {
				if (busy) return;
				setBusy(true); setErr("");
				// saveEntryMode 负责「先写设置、成功后再动槽位」；失败时界面由服务端返回值派生。
				saveEntryMode(remote, next).then(function (out) {
					setBusy(false);
					if (!out || out.ok === false) {
						setErr((out && out.error) || t("entry.err.saveFailed"));
						return;
					}
					setMode(entryDisplayMode());
				}, function (e) {
					setBusy(false);
					setErr(pluginCardErr(e));
				});
			}

			return h("div", { className: "smem-plugin-card" }, [
				h("button", {
					type: "button", className: "smem-entry-summary", key: "sum",
					"aria-expanded": open ? "true" : "false",
					onClick: function () { setOpen(!open); },
				}, [
					h("span", { className: "smem-plugin-card-title", key: "t" }, t("entry.title")),
					h("span", { className: "smem-plugin-card-status", key: "s" }, entryStatusLabel(mode)),
					h("svg", {
						key: "i", className: "smem-entry-chevron", width: 14, height: 14,
						viewBox: "0 0 16 16", fill: "none", "aria-hidden": "true",
						style: { transform: open ? "rotate(180deg)" : "rotate(0deg)" },
					}, h("path", {
						d: "M4 6.5 8 10.5 12 6.5", stroke: "currentColor", strokeWidth: "1.6",
						strokeLinecap: "round", strokeLinejoin: "round",
					})),
				]),
				// 2.16.0：插件详情页这一枚（与记忆面板头部那枚同一个组件）。
				// 会打开「插件」页看详情的人本来就在评估「这东西值不值得留」，
				// 是天然的转化位，而且不打断任何事 —— 挂在折叠行下面常显，展开与否都在。
				h("div", { className: "smem-plugin-card-star", key: "star" }, [h(StarLink, { key: "s" })]),
				open ? h("div", { className: "smem-entry-body", key: "body" }, [
					h("div", { className: "smem-plugin-card-note", key: "sub" }, t("entry.subtitle")),
					h(EntryChooser, {
						key: "opts", mode: mode, busy: busy,
						sidebarOk: sidebarEntryAvailable(), modernApi: entryApiModern,
						onPick: toggle,
					}),
					h("div", { className: "smem-plugin-card-note", key: "note" }, t("entry.note")),
					(entryDegraded() || entryApiModern === false)
						? h("div", { className: "smem-plugin-card-note smem-ad-warn", key: "deg" },
							t(entryApiModern === false ? "entry.legacyHost" : "entry.degraded"))
						: null,
					err ? h("div", { className: "smem-plugin-card-err", key: "e" }, err) : null,
				]) : null,
			]);
		}

		/**
		 * 返回会话：宿主 layout 服务的 `selectPanel(null)` 就是把中央主区还给 Conversation。
		 * 取不到 layout（旧外壳 / 测试环境）时是**空操作**，不影响页面其它部分。
		 */
		function backToConversation() {
			try {
				const layout = sidebarCtx && typeof sidebarCtx.get === "function" ? sidebarCtx.get("layout") : null;
				if (layout && typeof layout.selectPanel === "function") layout.selectPanel(null);
			} catch (e) {
				// 返回按钮不能因为宿主差异把整页搞崩
			}
		}

		/** 中央主区的整页：页顶「返回会话」+ 复用设置页那份 Section。 */
		function MemoryPanelPage(props) {
			const onBack = typeof props.backToConversation === "function" ? props.backToConversation : backToConversation;
			// 界面改版：返回会话与标题同一行（在 Section 的头部带里排在最前）——所以把按钮作为 backButton 传进去，
			// 而不是在外面单独占一行。点击语义不变（layout.selectPanel(null)）。
			// 3.4.2：dockOutside=true —— Dock 作为 .smem-page 的第二个直属子项（滚动区之外）贴底，页面只有内容区滚动。
			const backBtn = h("button", {
				type: "button", className: "smem-page-back", key: "back",
				title: t("page.back"), onClick: onBack,
			}, [
				h("svg", {
					key: "i", width: 14, height: 14, viewBox: "0 0 16 16", fill: "none", "aria-hidden": "true",
				}, h("path", {
					d: "M10 3.5 5.5 8l4.5 4.5", stroke: "currentColor", strokeWidth: "1.6",
					strokeLinecap: "round", strokeLinejoin: "round",
				})),
				h("span", { key: "l" }, t("page.back")),
			]);
			return h("div", { className: "smem-page" }, [
				h(Section, { key: "sec", ...props, ctx: sidebarCtx, backButton: backBtn, dockOutside: true }),
			]);
		}

		/**
		 * 注册两个槽位（幂等：已经注册就什么都不做）。
		 *
		 * 2.7.0：返回布尔值 —— 侧栏是可选入口，旧宿主没有 sidebar.panellist 时
		 * inject 会抛错。这里必须自己接住并**反序清理**已经注册成功的槽位，
		 * 否则会留下「侧栏条目录入了、main 却没注册」的半状态。
		 */
		function registerSidebarEntry() {
			if (sidebarDispose !== null) return true;
			if (!sidebarCtx) return false;
			const ctx = sidebarCtx;
			const handles = [];
			try {
				// 侧栏 list 槽：只给图标与 label，按钮由宿主自己画。
				handles.push(ctx.slots.inject("sidebar.panellist", function () {
					return ctx.slots.register({
						name: "sidebar.panellist",
						id: SIDEBAR_ENTRY_ID,
						order: 20,
						label: () => t("sidebar.label"),
					}, SidebarEntryIcon);
				}));
				// 中央主区 keyed 槽：key 与侧栏 id 相同；inject 面把「返回会话」交给页面组件。
				handles.push(ctx.slots.inject("main", function () {
					return ctx.slots.register({
						name: "main",
						key: SIDEBAR_ENTRY_ID,
						inject: function () { return { backToConversation: backToConversation }; },
					}, MemoryPanelPage);
				}));
			} catch (e) {
				for (let i = handles.length - 1; i >= 0; i--) {
					const dispose = handles[i];
					if (typeof dispose !== "function") continue;
					try { dispose(); } catch (inner) { /* 清理失败不掩盖原始错误 */ }
				}
				return false;
			}
			sidebarDispose = handles;
			return true;
		}

		/**
		 * 开 / 关侧栏入口（立即生效，不改设置文件 —— 写盘由设置页负责）。
		 *
		 * 关闭顺序是**反序**：先摘 main、再摘 sidebar，避免宿主在「侧栏条目还在、main 已没了」
		 * 的中间态里去解析一个不存在的 key（官方契约里那会抛错）。
		 */
		function setSidebarEntry(enabled) {
			if (enabled) return registerSidebarEntry();
			const handles = sidebarDispose;
			sidebarDispose = null;
			if (Array.isArray(handles)) {
				for (let i = handles.length - 1; i >= 0; i--) {
					const dispose = handles[i];
					if (typeof dispose !== "function") continue;
					try { dispose(); } catch (e) { /* 注销失败也不该把开关卡死在「已注册」状态 */ }
				}
			}
			return true;
		}
		// ── 界面入口三选一（2.7.0）──────────────────────────────────────────
		// 两个入口不是重复：设置页那个是所有宿主版本都有的保底，侧栏那个是可选、
		// 用户还能在插件详情页关掉。所以「只留一个」必须是**用户选择**，而不是
		// 默认删掉一个；三选一从类型上就保证不会出现「一个入口都没有」。
		//
		// 这一分片负责三件事：
		//   1. 把服务端的 ui.entry / 旧 ui.sidebarEntry 归一成一个模式；
		//   2. 按「宿主实际能力」解析出该注册哪一侧（侧栏槽 / 设置页 section）；
		//   3. 提供两个控制面共用的 EntryChooser（面板 60 与插件页 76 都渲染它）。
		//
		// 旧接口（stale host：客户端已更新、宿主模块还是 2.6.0）没有 ui.entry，
		// 这时只能表达「侧栏开 / 关」，所以「只显示侧栏」置灰，保存退回 sidebarEntry。

		/** 三个合法模式；顺序就是界面里的顺序。 */
		const ENTRY_MODES = ["both", "sidebar", "settings"];

		/** 当前存储值（canonical）；apply 时从 getSettings 读入。 */
		let entryMode = "both";
		/** 宿主是否认识 ui.entry；false = stale host，只能写 sidebarEntry。 */
		let entryApiModern = true;
		/** 侧栏槽能力：null = 还没探测，true / false = 探测结果。 */
		let sidebarSupported = null;
		/** 设置页 section 能力：null = 还没注册过，true / false = 结果。 */
		let settingsSupported = null;
		/** settings.section 的注销句柄（null = 当前没注册）。 */
		let settingsSectionDispose = null;

		/** 合法模式原样返回，其余（含旧布尔）交给调用方回落。 */
		function normalizeEntryMode(value) {
			return ENTRY_MODES.indexOf(value) >= 0 ? value : null;
		}

		/** 从 getSettings 返回值里取模式：新字段优先，旧字段按 true→both / false→settings。 */
		function entryModeFromSettings(settings) {
			const ui = settings && settings.ui;
			const next = normalizeEntryMode(ui && ui.entry);
			if (next) return next;
			if (ui && typeof ui.sidebarEntry === "boolean") return ui.sidebarEntry ? "both" : "settings";
			return "both";
		}

		/** 宿主模块是不是 2.7.0：有 ui.entry 才算认识三选一。 */
		function hasModernEntryApi(settings) {
			return !!(settings && settings.ui && normalizeEntryMode(settings.ui.entry));
		}

		/** 选项文案（三处共用：折叠行状态、面板状态、radio label）。 */
		function entryStatusLabel(mode) {
			return t(mode === "sidebar" ? "entry.opt.sidebar" : mode === "settings" ? "entry.opt.settings" : "entry.opt.both");
		}

		/**
		 * 某宿主上「实际会显示哪一个」。
		 *
		 * - 存 sidebar 但侧栏不可用 → 回落 settings（绝不两个都不显示）；
		 * - 存 settings 但设置页不可用 → 回落 sidebar；
		 * - 两个都不可用（极旧宿主）→ 交给插件页卡片兜底，这里不抛错。
		 */
		function resolveEntryVisibility(mode, support) {
			const sidebarOk = support.sidebar !== false;
			const settingsOk = support.settings !== false;
			if (mode === "sidebar") {
				if (sidebarOk) return { sidebar: true, settings: false };
				return { sidebar: false, settings: settingsOk };
			}
			if (mode === "settings") {
				if (settingsOk) return { sidebar: false, settings: true };
				return { sidebar: sidebarOk, settings: false };
			}
			return { sidebar: sidebarOk, settings: settingsOk };
		}

		/** 界面上展示的模式：降级时把 sidebar 显示成 settings，避免控件与实际不符。 */
		function entryDisplayMode() {
			if (entryMode === "sidebar" && (sidebarSupported === false || entryApiModern === false)) return "settings";
			return entryMode;
		}

		/** 降级提示是否要出现（存了 sidebar、当前宿主却显示设置页）。 */
		function entryDegraded() {
			return entryMode === "sidebar" && (sidebarSupported === false || entryApiModern === false);
		}

		/** 「只显示侧栏」这一项能不能选：宿主支持侧栏，且认识 ui.entry。 */
		function sidebarEntryAvailable() {
			return sidebarSupported !== false && entryApiModern !== false;
		}

		/** 探测侧栏槽能力：真实注册一次，失败时 registerSidebarEntry 自己清干净半注册。 */
		function detectSidebarSupport() {
			if (sidebarSupported !== null) return sidebarSupported;
			sidebarSupported = !!registerSidebarEntry();
			return sidebarSupported;
		}

		/** 注册设置页 section（幂等）。失败返回 false —— 旧外壳 / 没有设置面的宿主。 */
		function registerSettingsSection() {
			if (settingsSectionDispose !== null) return true;
			if (!sidebarCtx) return false;
			const ctx = sidebarCtx;
			try {
				settingsSectionDispose = ctx.slots.inject("settings.section", function () {
					return ctx.slots.register({
						name: "settings.section",
						id: "sage-mem",
						order: 20,
						label: function () { return t("section.label"); },
						// 声明「记忆星图」子槽（沿用 1.8.0 的契约）：sage-starmap 之类的
						// 第三方插件向它注入视图。2.8.0 起 `Section` 真的调 `renderSlot` 了
						// （之前只声明、不渲染 —— 注进来的东西一个像素都不出现）。
						// ⚠️ 连带后果：注销这个 section 时子槽跟着没（「只显示侧栏」那一档），
						// 界面文案里已点明（`entry.sidebarHidesSlot`）。
						children: { "settings.memory.starmap": { kind: "list", scope: "root" } },
					}, function (props) {
						return react.createElement(Section, { ...props, ctx: ctx });
					});
				});
				return true;
			} catch (e) {
				settingsSectionDispose = null;
				return false;
			}
		}

		/** 注销设置页 section（反序不需要：只有一个 inject 句柄）。 */
		function disposeSettingsSection() {
			const stop = settingsSectionDispose;
			settingsSectionDispose = null;
			if (typeof stop !== "function") return;
			try { stop(); } catch (e) { /* 注销失败不能把设置卡死在「已注销」状态 */ }
		}

		/**
		 * 立即应用一个入口模式（改完槽位就变，不需要刷新）。
		 *
		 * 顺序：探测侧栏 → 解析可见性 → 按需注册 / 注销两侧。
		 * 设置页注册失败而侧栏又被要求隐藏时，强制把侧栏放回来 —— 这是最后一道门。
		 */
		function applyEntryMode(mode) {
			entryMode = normalizeEntryMode(mode) || "both";
			const sidebarOk = detectSidebarSupport();
			const visible = resolveEntryVisibility(entryMode, { sidebar: sidebarOk, settings: settingsSupported });

			if (visible.sidebar) {
				if (!registerSidebarEntry()) {
					sidebarSupported = false;
					visible.sidebar = false;
				}
			} else {
				setSidebarEntry(false);
			}

			if (visible.settings) {
				settingsSupported = registerSettingsSection();
				if (!settingsSupported && !visible.sidebar) {
					if (registerSidebarEntry()) {
						sidebarSupported = true;
						visible.sidebar = true;
					}
				}
			} else {
				disposeSettingsSection();
			}

			return {
				mode: entryMode,
				sidebar: visible.sidebar,
				settings: visible.settings,
				sidebarOk: sidebarSupported,
				settingsOk: settingsSupported,
			};
		}

		/**
		 * 保存一个入口模式：先写设置、成功后再动槽位。
		 *
		 * stale host 上没有 ui.entry，退回旧写法 sidebarEntry（true = 两个都显示，
		 * false = 只显示设置页）；若宿主真的拒绝了 entry，也自动重试一次旧写法。
		 */
		function saveEntryMode(remote, mode) {
			const next = normalizeEntryMode(mode) || "both";
			const writeModern = function () {
				return Promise.resolve(remote.setSettings({ ui: { entry: next } }));
			};
			const writeLegacy = function () {
				return Promise.resolve(remote.setSettings({ ui: { sidebarEntry: next !== "settings" } }));
			};
			const finish = function (out, retried) {
				if (out && out.ok === false) {
					// stale host 的报错形如 "unknown ui setting: entry"：自动退回旧写法再试一次。
					if (!retried && entryApiModern !== false && /unknown ui setting/i.test(String(out.error || ""))) {
						entryApiModern = false;
						return writeLegacy().then(function (legacyOut) { return finish(legacyOut, true); });
					}
					return { ok: false, error: out.error || t("ad.err.saveRejected") };
				}
				const settings = out && out.settings ? out.settings : null;
				// 服务端回传的形状就是事实：带 ui.entry 才是新接口。
				if (settings) entryApiModern = hasModernEntryApi(settings);
				const applied = settings ? entryModeFromSettings(settings) : next;
				applyEntryMode(applied);
				return { ok: true, settings: settings, mode: applied };
			};
			return (entryApiModern === false ? writeLegacy() : writeModern()).then(function (out) {
				return finish(out, entryApiModern === false);
			});
		}

		/** 读一次设置并同步全局模式；失败时返回 null（界面按默认渲染，不阻塞）。 */
		function readEntrySettings(remote) {
			if (!remote || typeof remote.getSettings !== "function") return Promise.resolve(null);
			return Promise.resolve(remote.getSettings()).then(function (out) {
				const settings = unwrap(out) || {};
				entryApiModern = hasModernEntryApi(settings);
				const mode = entryModeFromSettings(settings);
				applyEntryMode(mode);
				return { settings: settings, mode: mode };
			}, function () { return null; });
		}

		/**
		 * 三选一控件（受控）。
		 *
		 * 不自己读设置、不自己保存：两个控制面各自处理 busy / error，
		 * 这样插件页卡片与面板里的交互文案可以不同，而选项本身只有一份。
		 */
		function EntryChooser(props) {
			const mode = props && normalizeEntryMode(props.mode) ? props.mode : entryDisplayMode();
			const busy = !!(props && props.busy);
			const sidebarOk = !(props && props.sidebarOk === false);
			const modernApi = !(props && props.modernApi === false);
			const onPick = props && typeof props.onPick === "function" ? props.onPick : function () {};
			const labels = { both: "entry.opt.both", sidebar: "entry.opt.sidebar", settings: "entry.opt.settings" };
			return h("div", { className: "smem-entry-opts" }, ENTRY_MODES.map(function (value) {
				const blocked = value === "sidebar" && (!sidebarOk || !modernApi);
				const disabled = busy || blocked;
				const blockedWhy = !modernApi ? t("entry.legacyHost") : t("entry.sidebarUnsupported");
				return h("label", {
					className: "smem-check smem-entry-opt", key: value,
					title: blocked ? blockedWhy : undefined,
				}, [
					h("input", {
						type: "radio", key: "r", name: "smem-entry-mode",
						value: value, checked: mode === value, disabled: disabled,
						onChange: function () { if (!disabled) onPick(value); },
					}),
					h("span", { key: "l" }, t(labels[value])),
				]);
			}));
		}
		// ── 待办清单看板（2.11.0 · 实验性 / 2.11.1 勾选改「搬家」）─────────────
		//
		// 数据源**唯一**：`memory/project_session-state.md`（跨会话代办清单，baseline 每场注入）。
		// 面板只做**行级手术**：勾选 = 把那一行从原组删掉、搬进「已完成，待删除」块；
		// 新增 / 编辑 / 删除只动那几行，其余字节（frontmatter、引用块、空行、别的节）原样带走。
		//
		// 为什么勾选是**搬家**而不是加 `[x]`（2.11.1，用户反馈 2026-11-17）：完成项留在原组里，
		// 原组就越读越长，而「已完成」本来只该是**待清理的队列**。搬进单独一块之后，
		// agent 收尾时一眼就能看见该搬哪几条进 `session-log.md`、搬完从这块删掉。
		// 这也把「谁来删」从模型自觉变成了一个显式位置 —— 见 `skills/sage-mem/SKILL.md`。
		//
		// 为什么不建自己的存储：用户要的是「AI 直接在 md 里调试」—— 同一个文件是唯一真相，
		// 面板只是它的另一种视图。第二份状态一定会漂移，而漂移的代价是「看板说做完了、文件里还在」。
		//
		// 承载面走**官方**注册表（`sidebarRightTabs`）：
		//   1. 给 tab 类型 `sage-mem:todo` + 一条 guide 条目（开始页卡片自动出现，better-sidebar 也读这张表）；
		//   2. 正文注册进键控槽 `sidebar.right.pane.tab`，标题注册进 `sidebar.right.pane.tab.title`；
		//   3. **definition + body 常驻，只有 guide 随开关变** —— 关掉开关时已打开的页签不会变成孤儿，
		//      它只是切到「已关闭」态。热开关靠的就是这条：注销 → 下一拍重注册（Phase 0 已实测）。

		/** 看板认的那一个文件（唯一真相源：改这个名字只改这里）。 */
		const TODO_FILE = "project_session-state.md";
		const TODO_TAB_ID = "sage-mem-todo";
		const TODO_TAB_KIND = "sage-mem:todo";
		const TODO_GUIDE_ID = "sage-mem-todo";
		/** 轮询间隔：AI 用普通编辑工具改文件后，面板最多这么久就该跟上。 */
		const TODO_POLL_MS = 4000;
		/** 卡片正文折叠阈值（字符数；右栏很窄，两三行就够看了）。 */
		const TODO_DETAIL_CHARS = 150;
		/** 没有 `##` 节时条目落进这个兜底组。 */
		const TODO_SECTION_FALLBACK = "todo.fallbackSection";
		/** 「已完成，待删除」块：标题匹配它就算 done 组（`kind: "done"`）。 */
		const TODO_DONE_PATTERN = /已完成|待删除/;
		/**
		 * 文件里还没有这个块时，第一次勾选按这行标题建块。
		 * **字面量写进文件，不跟界面语言走** —— 它是文件格式的一部分，不是 UI 文案。
		 */
		const TODO_DONE_HEADING = "## 已完成，待删除";
		/**
		 * 撤销 / 重做步数（2.15.0 起可配 3–5，默认 5）。
		 * 栈本身**只在内存里**（关页面即失效）；落 localStorage 的只有「用户选了几步」这个偏好。
		 */
		const TODO_UNDO_DEFAULT = 5;
		const TODO_UNDO_MIN = 3;
		const TODO_UNDO_MAX = 5;
		/** 偏好键：撤销步数 / 各组展开状态。localStorage 本身就按 origin 隔离。 */
		const TODO_PREF_UNDO = "sage-mem.todo.undoDepth";
		const TODO_PREF_OPEN = "sage-mem.todo.openGroups";
		/** 筛选两档：默认只看未完成；`全部`才把旧文件里遗留的 `- [x]` 行也画出来。 */
		const TODO_FILTER_OPEN = "open";
		const TODO_FILTER_ALL = "all";
		/** 完成项留档的落点：跨会话流水（保留名，走 readRaw / writeRaw）。 */
		const TODO_LOG_FILE = "session-log.md";

		/** 开关状态（模块级：设置卡与页签共享）。 */
		let todoBoardEnabled = false;
		/** 当前 definition 是否带着 guide 卡片（避免每次 apply 都白重注册一次）。 */
		let todoBoardGuideShown = false;
		let todoBoardCtx = null;
		let todoBoardRegistryDispose = null;
		let todoBoardBodyDispose = null;
		let todoBoardTitleDispose = null;
		const todoBoardListeners = new Set();

		/** 无条件调用的钩子替身（宿主没给 `useTabInfo` 时用，避免条件调 hook）。 */
		function todoBoardNoTabInfo() { return null; }

		function todoBoardNotify() {
			todoBoardListeners.forEach(function (fn) {
				try { fn(); } catch (e) { /* 单个订阅者坏掉不影响别的 */ }
			});
		}

		/** 订阅开关变化（页签正文与设置卡都靠它重渲染）。 */
		function useTodoBoardEnabled() {
			const s = react.useState(todoBoardEnabled);
			const setV = s[1];
			react.useEffect(function () {
				const fn = function () { setV(todoBoardEnabled); };
				todoBoardListeners.add(fn);
				fn();
				return function () { todoBoardListeners.delete(fn); };
			}, []);
			return s[0];
		}

		// ── 本地偏好（2.15.0）：只存「用户怎么选的」，不存任何清单内容 ──────────
		//
		// 纪律与「不建自己的存储」一致：清单的唯一真相仍是那份 markdown。
		// 这里存的只有两件纯界面偏好 —— 撤销留几步、哪几组是展开的。
		// 读不到（隐私模式 / 配额满 / 无 DOM 的测试环境）一律按默认走，**不报错**。

		function todoStore() {
			try {
				if (typeof localStorage === "undefined" || localStorage === null) return null;
				return localStorage;
			} catch (e) { return null; }
		}

		function todoPrefGet(key) {
			const s = todoStore();
			if (!s || typeof s.getItem !== "function") return null;
			try { return s.getItem(key); } catch (e) { return null; }
		}

		function todoPrefSet(key, value) {
			const s = todoStore();
			if (!s || typeof s.setItem !== "function") return;
			try { s.setItem(key, value); } catch (e) { /* 偏好丢了不影响主流程 */ }
		}

		/**
		 * 撤销 / 重做现在还能不能做（2.15.3）。
		 *
		 * 判据：盘上的 revision 必须仍是我们**自己写出的那一版**。否则中间有人（AI、另一个页签）
		 * 改过文件，写回整份快照会把那些改动一起抹掉 —— 那比「撤销失败」严重得多。
		 * 拿不到 revision（老宿主 / 读失败）时按旧行为放行：没有判据可用时，宁可让用户能退回一步。
		 */
		function todoUndoAllowed(liveRevision, writtenRevision) {
			if (typeof writtenRevision !== "string" || writtenRevision === "") return true;
			if (typeof liveRevision !== "string" || liveRevision === "") return true;
			return liveRevision === writtenRevision;
		}

		/** 撤销步数归一：非数字 / 越界都收进 [3, 5]，坏值（含 null / 空串）回默认 5。 */
		function todoClampUndoDepth(n) {
			if (n === null || n === undefined || n === "") return TODO_UNDO_DEFAULT;
			const v = Math.round(Number(n));
			if (!Number.isFinite(v)) return TODO_UNDO_DEFAULT;
			return Math.min(TODO_UNDO_MAX, Math.max(TODO_UNDO_MIN, v));
		}

		/** 组展开偏好的键：就是节标题原文（空标题用同一个兜底键）。 */
		function todoGroupKey(title) {
			return String(title == null ? "" : title);
		}

		/**
		 * 解析 `{组标题: true|false}` 偏好。坏 JSON、数组、别的类型一律当「没有偏好」——
		 * 于是所有组回到默认（收起），而不是让整块看板因为一行坏数据打不开。
		 * @returns {Object<string, boolean>}
		 */
		function todoOpenMapParse(raw) {
			const out = Object.create(null);
			let value = null;
			try { value = JSON.parse(String(raw == null ? "" : raw)); } catch (e) { return out; }
			if (!value || typeof value !== "object" || Array.isArray(value)) return out;
			Object.keys(value).forEach(function (k) {
				if (value[k] === true || value[k] === false) out[k] = value[k];
			});
			return out;
		}

		/** 序列化展开偏好（只留布尔值，别的键丢掉）。 */
		function todoOpenMapSerialize(map) {
			const out = {};
			Object.keys(map || {}).forEach(function (k) {
				if (map[k] === true || map[k] === false) out[k] = map[k];
			});
			try { return JSON.stringify(out); } catch (e) { return "{}"; }
		}

		/**
		 * 筛选：`open` 档只留未完成（待删除块里的条目照旧显示 —— 它是**队列**，
		 * 不是「已完成的历史」，藏起来就没法清空 / 留档了）。
		 */
		function todoFilterItems(items, filter) {
			const list = items || [];
			if (filter === TODO_FILTER_ALL) return list;
			return list.filter(function (it) { return !it.done || it.inDone; });
		}

		/** 比较用的归一化正文：连续空白压成一个空格、去首尾。 */
		function todoLogKey(text) {
			return String(text == null ? "" : text).replace(/\s+/g, " ").trim();
		}

		/** 流水里已经记过的条目正文（归一化后）。用于「重复点一次不会写两遍」。 */
		function todoLogKeys(logText) {
			const set = new Set();
			String(logText == null ? "" : logText).split(/\r?\n/).forEach(function (line) {
				const m = /^\s*[-*+]\s+(.*)$/.exec(line);
				if (m && m[1].trim() !== "") set.add(todoLogKey(m[1]));
			});
			return set;
		}

		/** `YYYY-MM-DD HH:mm`（本地时区；流水的人读时间，不用 UTC）。 */
		function todoStamp(now) {
			const d = now instanceof Date ? now : new Date();
			const p = function (n) { return String(n).padStart(2, "0"); };
			return String(d.getFullYear()) + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate()) +
				" " + p(d.getHours()) + ":" + p(d.getMinutes());
		}

		/**
		 * 把待删除块里的条目拼成一段流水（纯函数，不碰 IO、不改入参）。
		 *
		 * **逐字照抄条目正文**，不改写成概括 —— 2.14.0 做归档时那条纪律同样适用：
		 * 概化过的流水半年后没人能据此复现。已经在流水里记过的（`existingKeys`）跳过，
		 * 于是「上次写了一半」的失败可以安全重试。
		 *
		 * @param {Array<object>} items 待删除块里的条目（`text` 已剥掉 `[x]`）
		 * @param {Date} now 时间戳
		 * @param {Set<string>} [existingKeys] 流水里已有的正文键
		 * @returns {{text: string, bodies: string[], count: number}}
		 */
		function todoArchiveBlock(items, now, existingKeys) {
			const keys = existingKeys || new Set();
			const seen = new Set();
			const bodies = [];
			(items || []).forEach(function (it) {
				const body = String(it && it.text != null ? it.text : "").trim();
				if (body === "") return;
				const key = todoLogKey(body);
				if (keys.has(key) || seen.has(key)) return;
				seen.add(key);
				bodies.push(body);
			});
			if (bodies.length === 0) return { text: "", bodies: [], count: 0 };
			const head = "## " + todoStamp(now) + " · 待办收尾（" + String(bodies.length) + " 条）";
			const lines = [
				head,
				"",
				// ⚠️ 这两处字面量进的是**文件内容**（流水），不跟界面语言走 —— 与 TODO_DONE_HEADING 同理。
				"**来源**：`" + TODO_FILE + "` 的「已完成，待删除」块，由待办看板搬入（正文照抄）。",
				"",
			].concat(bodies.map(function (b) { return "- " + b; }));
			return { text: lines.join("\n"), bodies: bodies, count: bodies.length };
		}

		/**
		 * 把一段流水接到已有内容末尾：保证「原有内容不动 + 空一行 + 新段 + 以换行结尾」。
		 *
		 * ⚠️ 按**行**拼，别在 `"\r\n"` 后面再补一个裸 `"\r"` —— CRLF 文件会被拼出
		 * `"\r\n\r"` 这种既不是 CRLF 也不是 LF 的东西（2.15.0 的第一版就踩了这条）。
		 */
		function todoSessionLogAppend(logText, blockText) {
			const src = String(logText == null ? "" : logText);
			const block = String(blockText == null ? "" : blockText);
			if (block === "") return src;
			const eol = todoEol(src);
			const out = src === "" ? [] : src.split("\n");
			// `split` 的末尾空串代表「文件以换行结尾」，不是一行内容。
			if (out.length > 0 && out[out.length - 1] === "") out.pop();
			const body = block.split("\n").filter(function (line, i, arr) {
				return !(line === "" && i === arr.length - 1);
			});
			if (out.length > 0) out.push(eol);
			body.forEach(function (line) { out.push(line + eol); });
			out.push("");
			return out.join("\n");
		}

		// ── 解析：markdown → 节 + 条目（纯函数，不碰 IO）────────────────────

		/**
		 * 条目标题：`**…**` 里的那一截；没有就用 null（渲染时不画标题行，正文自己说话）。
		 * @param {string} text 条目正文（`- ` 之后，已剥掉 `[x]`）
		 */
		function todoItemTitle(text) {
			const bold = /\*\*(.+?)\*\*/.exec(text);
			return bold ? bold[1].trim() : null;
		}

		/**
		 * 条目正文：去掉开头那段 `**标题**` 与紧随的分隔符 —— 标题已经在上面单独画了一行，
		 * 正文再带一遍就是同一句话说两次（第一次真机截图就是这么发现的）。
		 */
		function todoItemDetail(text) {
			const body = String(text == null ? "" : text);
			const m = /^\s*\*\*(?:.+?)\*\*/.exec(body);
			if (!m) return body.trim();
			return body.slice(m[0].length).replace(/^[\s—–\-:：、，,。]+/, "").trim();
		}

		/**
		 * 极简内联渲染：`**加粗**` / `` `代码` `` / `[[记忆]]`。其余原样。
		 * 不引 markdown 解析器：这里只显示，不需要块级语法。
		 */
		function todoInline(text) {
			const out = [];
			const re = /(\*\*[^*]+\*\*|`[^`]+`|\[\[[^\]]+\]\])/g;
			let last = 0;
			let m;
			let i = 0;
			while ((m = re.exec(text)) !== null) {
				if (m.index > last) out.push(text.slice(last, m.index));
				const tok = m[0];
				if (tok.startsWith("**")) out.push(h("strong", { key: "b" + i }, tok.slice(2, -2)));
				else if (tok.startsWith("[[")) out.push(h("span", { key: "l" + i, className: "smem-todo-ref" }, tok.slice(2, -2)));
				else out.push(h("code", { key: "c" + i, className: "smem-todo-code" }, tok.slice(1, -1)));
				last = m.index + tok.length;
				i += 1;
			}
			if (last < text.length) out.push(text.slice(last));
			return out;
		}

		/**
		 * 拆一份代办清单。**只读**：`lines` 原样保留，条目只记「行号 + 内容」，
		 * 写回时按行号替换，所以任何没被操作的字节都不会变。
		 *
		 * @param {string} text
		 * @returns {{lines: string[], sections: Array<object>, open: number, done: number}}
		 */
		function parseTodoList(text) {
			const lines = String(text == null ? "" : text).split("\n");
			const sections = [];
			let current = null;
			let lastItem = null;
			let inFront = false;
			let seenContent = false;
			let open = 0;
			let done = 0;
			for (let i = 0; i < lines.length; i++) {
				// 分析用去掉行尾 `\r`（CRLF 文件读得懂）；`lines` 本身原样留着，写回不动没碰过的行。
				const rawLine = lines[i];
				const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
				if (!seenContent && /^---\s*$/.test(line)) { inFront = true; seenContent = true; continue; }
				if (inFront) {
					if (/^---\s*$/.test(line)) inFront = false;
					continue;
				}
				if (line.trim() !== "") seenContent = true;
				const heading = /^##\s+(.*)$/.exec(line);
				if (heading) {
					const title = heading[1].trim();
					// 三档：done（「已完成，待删除」块，勾选搬进这里）/ constraint（长期约束，别删）/ 普通待办。
					const kind = TODO_DONE_PATTERN.test(title) ? "done" : (/长期约束|不是待办|别删/.test(title) ? "constraint" : "todo");
					current = { title: title, kind: kind, items: [], insertAt: i + 1, headingIndex: i };
					sections.push(current);
					lastItem = null;
					continue;
				}
				const bullet = /^(\s*)-\s+(.*)$/.exec(line);
				if (bullet && bullet[1] !== "" && lastItem !== null) {
					// 缩进的 `- ` 是上一条的子项（真文件里只有缩进续行）：并进 cont，**不**算新条目。
					let sub = bullet[2];
					const subBox = /^\[([ xX])\]\s*(.*)$/.exec(sub);
					if (subBox) sub = subBox[2];
					lastItem.cont += (lastItem.cont ? " " : "") + sub;
					continue;
				}
				if (bullet) {
					let body = bullet[2];
					let isDone = false;
					const box = /^\[([ xX])\]\s*(.*)$/.exec(body);
					if (box) { isDone = box[1].toLowerCase() === "x"; body = box[2]; }
					if (current === null) {
						current = { title: "", kind: "todo", items: [], insertAt: i, headingIndex: -1 };
						sections.push(current);
					}
					// 待删除块里的条目按语义就是「已完成」，不靠行首 `[x]` 自证（手写的也算）。
					const inDone = current.kind === "done";
					const item = {
						line: i, done: isDone || inDone, inDone: inDone,
						text: body, title: todoItemTitle(body), detail: todoItemDetail(body), cont: "",
					};
					current.items.push(item);
					// 插入点 = 本条之后：节尾最后一条的下方，不会被后面的空行 / 下一节吃掉。
					current.insertAt = i + 1;
					// 2.15.1：**「长期约束」不算未完成**。那一节的标题自己写着「不是待办」，
					// 把它计入「N 条未完成」既骗人又和标题冲突（真机截图里 30 条里有 8 条是约束）。
					// 已完成计数不受影响：待删除块里的条目本来就是 done。
					if (item.done) done += 1; else if (current.kind !== "constraint") open += 1;
					lastItem = item;
					continue;
				}
				// 续行（两个空格以上缩进、不是 `- `）：并进上一条的正文，只用于显示。
				if (lastItem !== null && /^\s{2,}\S/.test(line)) {
					lastItem.cont += (lastItem.cont ? " " : "") + line.trim();
				} else if (line.trim() !== "") {
					lastItem = null;
				}
			}
			return { lines: lines, sections: sections, open: open, done: done };
		}

		// ── 行级手术（纯函数：输入旧全文 → 输出新全文，不改入参）────────────

		/**
		 * 把一行拆成 `- ` 条目的三段。行不认识（不是 `- ` 开头）就回 null。
		 * ⚠️ 先把行尾 `\r` 摘掉再匹配：JS 的 `.` 与 `$` 都不吃 `\r`，
		 * 带着它匹配 `/^(\s*)-\s+(.*)$/` 一律不中 —— CRLF 文件会一条都认不出来。
		 * @returns {{indent: string, body: string, done: boolean}|null} body 已剥掉 `[x]`
		 */
		function todoBullet(line) {
			const raw = String(line == null ? "" : line).replace(/\r+$/, "");
			const m = /^(\s*)-\s+(.*)$/.exec(raw);
			if (!m) return null;
			let body = m[2];
			let done = false;
			const box = /^\[([ xX])\]\s*(.*)$/.exec(body);
			if (box) { done = box[1].toLowerCase() === "x"; body = box[2]; }
			return { indent: m[1], body: body.replace(/\s+$/, ""), done: done };
		}

		/** 文件用的行尾：CRLF 文件里插的新行也带 `\r`，免得一份文件两种换行。 */
		function todoEol(text) {
			return String(text == null ? "" : text).indexOf("\r\n") >= 0 ? "\r" : "";
		}

		/**
		 * 找「已完成，待删除」块的行区间。
		 * @returns {{start: number, end: number}|null} `[start, end)`：`start` 是标题行，`end` 是下一个 `##` 或文件尾
		 */
		function todoDoneRange(lines) {
			const heading = /^##\s+(.*)$/;
			for (let i = 0; i < lines.length; i++) {
				// 先摘 `\r`：CRLF 文件里带 `\r` 的行用 `.` / `$` 匹配不到（见 todoBullet 那条注释）。
				const m = heading.exec(String(lines[i]).replace(/\r+$/, ""));
				if (!m || !TODO_DONE_PATTERN.test(m[1].trim())) continue;
				let end = lines.length;
				for (let j = i + 1; j < lines.length; j++) {
					if (heading.exec(String(lines[j]).replace(/\r+$/, ""))) { end = j; break; }
				}
				return { start: i, end: end };
			}
			return null;
		}

		/**
		 * 勾选 = **搬家**：从原组删掉第 line 行，在「已完成，待删除」块末尾追加 `- [x] <正文>`。
		 *
		 * - 文件里还没有那个块时，在**文件末尾**追加 `\n## 已完成，待删除\n` 再写条目，其余字节不动。
		 * - 只搬**顶层**条目（缩进行是上一条的续行，跟着它自己留在原处，不在此处重构）。
		 * - 正文只带原正文：不带原行首 `- `，也剥掉已有的 `[x]` 前缀。
		 *
		 * @returns {string|null} 新全文；不认识的行 / 空正文回 null（调用方据此不写盘）
		 */
		function todoMoveToDone(text, line) {
			const src = String(text == null ? "" : text);
			const lines = src.split("\n");
			if (line < 0 || line >= lines.length) return null;
			const bullet = todoBullet(lines[line]);
			if (!bullet || bullet.indent !== "" || bullet.body === "") return null;
			const eol = todoEol(src);
			const next = lines.slice();
			next.splice(line, 1);
			const range = todoDoneRange(next);
			if (!range) {
				if (next.length > 0 && next[next.length - 1] === "") next.pop();
				const tail = next.length > 0 ? [""] : [];
				return next.concat(tail, [TODO_DONE_HEADING + eol, "- [x] " + bullet.body + eol, ""]).join("\n");
			}
			// 块末尾 = 块内**最后一条条目**的下一行；块里一条都没有就紧贴标题。
			let at = range.start + 1;
			for (let i = range.start + 1; i < range.end; i++) {
				if (todoBullet(next[i])) at = i + 1;
			}
			next.splice(at, 0, "- [x] " + bullet.body + eol);
			return next.join("\n");
		}

		/**
		 * 取消完成 = **反向搬家**：从待删除块删掉第 line 行，回到它原来所在组的末尾。
		 *
		 * 「原来在哪一组」只存在内存里（`rememberTodoOrigin`）—— 文件里不留标记，因为
		 * 那会把看板的私有状态写进用户的数据。记不住时（换了个页面 / 手写的条目）退而求其次：
		 * 第一个普通待办组的末尾，再不行就文件末尾。
		 *
		 * @param {string} originTitle 原组标题（空 = 不知道）
		 */
		function todoRestore(text, line, originTitle) {
			const src = String(text == null ? "" : text);
			const lines = src.split("\n");
			if (line < 0 || line >= lines.length) return null;
			const bullet = todoBullet(lines[line]);
			if (!bullet || bullet.indent !== "" || bullet.body === "") return null;
			const eol = todoEol(src);
			const next = lines.slice();
			next.splice(line, 1);
			const parsed = parseTodoList(next.join("\n"));
			const want = String(originTitle == null ? "" : originTitle).trim();
			const byTitle = want === "" ? null : parsed.sections.find(function (sec) {
				return sec.kind !== "done" && sec.title === want;
			});
			const fallback = byTitle || parsed.sections.find(function (sec) {
				return sec.kind === "todo" && sec.items.length > 0;
			}) || parsed.sections.find(function (sec) { return sec.kind === "todo"; });
			if (!fallback) {
				if (next.length > 0 && next[next.length - 1] === "") next.pop();
				return next.concat(["- " + bullet.body + eol, ""]).join("\n");
			}
			next.splice(fallback.insertAt, 0, "- " + bullet.body + eol);
			return next.join("\n");
		}

		/** 在第 at 行插入一条 `- <body>`。 */
		function todoInsert(text, at, body) {
			const lines = String(text).split("\n");
			const clean = String(body == null ? "" : body).replace(/\r?\n/g, " ").trim();
			if (clean === "") return null;
			const index = Math.max(0, Math.min(at, lines.length));
			lines.splice(index, 0, "- " + clean);
			return lines.join("\n");
		}

		/** 替换第 line 行的正文（保留 `[x]` 标记与缩进）。 */
		function todoReplace(text, line, body) {
			const lines = String(text).split("\n");
			const raw = lines[line];
			if (raw === undefined) return null;
			const m = /^(\s*)-\s+(.*)$/.exec(raw);
			if (!m) return null;
			const clean = String(body == null ? "" : body).replace(/\r?\n/g, " ").trim();
			if (clean === "") return null;
			const box = /^\[([ xX])\]\s*/.exec(m[2]);
			lines[line] = m[1] + "- " + (box ? box[0] : "") + clean;
			return lines.join("\n");
		}

		/** 删掉若干行（从大到小删，行号不互相错位）。 */
		function todoRemove(text, lineNumbers) {
			const lines = String(text).split("\n");
			const sorted = lineNumbers.slice().sort(function (a, b) { return b - a; });
			sorted.forEach(function (n) { if (n >= 0 && n < lines.length) lines.splice(n, 1); });
			return lines.join("\n");
		}

		/**
		 * 清空「已完成，待删除」块：删掉块内**全部条目行**，`## 标题` 留着（块还要继续接下一次勾选）。
		 * @returns {{next: string|null, count: number}} count=0 → next 为 null（不白写一次盘）
		 */
		function todoClearDoneBlock(text) {
			const src = String(text == null ? "" : text);
			const lines = src.split("\n");
			const range = todoDoneRange(lines);
			if (!range) return { next: null, count: 0 };
			const hits = [];
			for (let i = range.start + 1; i < range.end; i++) {
				if (todoBullet(lines[i])) hits.push(i);
			}
			if (hits.length === 0) return { next: null, count: 0 };
			return { next: todoRemove(src, hits), count: hits.length };
		}

		/**
		 * 「这条原来在哪一组」的内存账本 —— 取消完成要靠它把条目送回原组。
		 * 只活在这个页面里（不落盘）；键是正文归一化后的文本，最多留 200 条。
		 */
		const todoOrigins = new Map();

		function rememberTodoOrigin(text, title) {
			const key = String(text == null ? "" : text).trim();
			if (key === "") return;
			if (todoOrigins.size > 200) todoOrigins.clear();
			todoOrigins.set(key, String(title == null ? "" : title));
		}

		function recallTodoOrigin(text) {
			return todoOrigins.get(String(text == null ? "" : text).trim()) || "";
		}

		// ── 视图 ──────────────────────────────────────────────────────────

		/**
		 * 撤销 / 重做图标：**内联 SVG**（不引图标库、不外链、不靠字体）。
		 * 撤销 = 一条水平基线 + 从右上绕回的弧形箭头，箭头尖在左端；重做是它的左右镜像
		 * （x → 16-x，圆弧的 sweep 反过来）。
		 * @param {"undo"|"redo"} dir
		 */
		function todoArrowIcon(dir) {
			const paths = dir === "redo"
				? ["M13.5 6.5h-7a4 4 0 0 0 0 8h3", "M10.5 3.5l3 3-3 3"]
				: ["M2.5 6.5h7a4 4 0 0 1 0 8h-3", "M5.5 3.5l-3 3 3 3"];
			return h("svg", {
				viewBox: "0 0 16 16", width: 14, height: 14, fill: "none",
				stroke: "currentColor", strokeWidth: 1.6, strokeLinecap: "round", strokeLinejoin: "round",
				"aria-hidden": "true",
			}, paths.map(function (d, i) { return h("path", { key: "p" + i, d: d }); }));
		}

		/** 一条待办的卡片：勾选 + 标题 + 折叠正文 + 行内编辑（待删除块里还有「删除」）。 */
		function TodoItemRow(props) {
			const item = props.item;
			const sOpen = react.useState(false);
			const expanded = sOpen[0], setExpanded = sOpen[1];
			const sDraft = react.useState(null);
			const draft = sDraft[0], setDraft = sDraft[1];
			const editing = draft !== null;
			const body = item.detail + (item.cont ? " " + item.cont : "");
			const long = body.length > TODO_DETAIL_CHARS;
			const shown = long && !expanded ? body.slice(0, TODO_DETAIL_CHARS) + "…" : body;
			return h("div", { className: "smem-todo-item" + (item.done ? " smem-todo-item-done" : "") }, [
				h("button", {
					key: "box",
					type: "button",
					className: "smem-todo-box" + (item.done ? " smem-todo-box-on" : ""),
					title: item.done ? t("todo.action.uncheck") : t("todo.action.check"),
					disabled: props.busy,
					onClick: function () { props.onToggle(item, !item.done); },
				}, item.done ? "✓" : ""),
				h("div", { key: "body", className: "smem-todo-body" }, [
					item.title ? h("div", { key: "title", className: "smem-todo-title" }, todoInline(item.title)) : null,
					editing
						? h("textarea", {
							key: "edit",
							className: "smem-input smem-todo-edit",
							value: draft,
							rows: 3,
							onChange: function (e) { setDraft(e.target.value); },
						})
						: (shown ? h("div", { key: "text", className: "smem-todo-text" }, todoInline(shown)) : null),
					h("div", { key: "act", className: "smem-todo-actions" }, editing
						? [
							h("button", { key: "s", type: "button", className: "smem-btn smem-btn-primary smem-todo-mini", disabled: props.busy, onClick: function () { props.onEdit(item, draft); setDraft(null); } }, t("todo.action.save")),
							h("button", { key: "c", type: "button", className: "smem-btn smem-todo-mini", onClick: function () { setDraft(null); } }, t("todo.action.cancel")),
						]
						: [
							long ? h("button", { key: "m", type: "button", className: "smem-link smem-todo-mini", onClick: function () { setExpanded(!expanded); } }, expanded ? t("todo.less") : t("todo.more")) : null,
							h("button", { key: "e", type: "button", className: "smem-link smem-todo-mini", disabled: props.busy, onClick: function () { setDraft(item.text); } }, t("todo.action.edit")),
							// 「删除」只在待删除块里出现：别的位置删条目等于绕过「搬进流水」这一步。
							props.onDelete
								? h("button", { key: "d", type: "button", className: "smem-link smem-todo-mini smem-todo-del", disabled: props.busy, onClick: function () { props.onDelete(item); } }, t("todo.action.delete"))
								: null,
						]),
				]),
			]);
		}

		/** 一组（一个 `##` 节）：标题 + 计数 + 条目 + 新增框；待删除块另有「清空 / 搬进流水」。 */
		function TodoSectionGroup(props) {
			const sec = props.section;
			const isDone = sec.kind === "done";
			// 2.11.1（用户 2026-11-17 反馈）：**所有组默认收起**，一屏先看见「有几组、各组几条」，
			// 想看的组自己点开。原来只收「长期约束」，长清单照样一屏铺满。
			// 2.15.0：**记住用户点开过哪几组**（localStorage，按节标题）。默认仍收起。
			const key = todoGroupKey(sec.title);
			const sCollapsed = react.useState(function () {
				const map = props.openMap || {};
				return map[key] !== true;
			});
			const collapsed = sCollapsed[0], setCollapsed = sCollapsed[1];
			// 上层「全部展开 / 全部收起」：一次性动作，**不写偏好**（写了就变成「永远全展开」）。
			react.useEffect(function () {
				if (props.allOpen === null || props.allOpen === undefined) return;
				setCollapsed(!props.allOpen);
			}, [props.allOpen]);
			function toggleGroup() {
				// 点一下 = 把「收起」反过来；记进偏好的是**点击后的展开态**（不是「收起态」）。
				const nextOpen = collapsed;
				setCollapsed(!collapsed);
				if (typeof props.onGroupToggle === "function") props.onGroupToggle(key, nextOpen);
			}
			const sDraft = react.useState("");
			const draft = sDraft[0], setDraft = sDraft[1];
			// 2.15.1：「搬进流水」两步确认 —— 它不可撤销（流水那半撤不回来），
			// 点一下就把记忆流水写掉、清单行删掉，不该是一次误触就能完成的动作。
			const sConfirm = react.useState(false);
			const confirming = sConfirm[0], setConfirming = sConfirm[1];
			react.useEffect(function () {
				// 块被清空 / 换了一份文件时，别让确认态悬着。
				if (blockCountRaw() === 0) setConfirming(false);
			}, [props.doneCount, sec.items.length]);
			function blockCountRaw() {
				return typeof props.doneCount === "number" ? props.doneCount : sec.items.length;
			}
			const openCount = sec.items.filter(function (it) { return !it.done; }).length;
			const doneCount = sec.items.length - openCount;
			// 「清空全部」清的是**整个块**（不是当前筛出来的这几条），所以按钮上的数字要取块的真实条数。
			const blockCount = blockCountRaw();
			// 2.15.1：待删除块里没有「未完成」，别画那个永远是 0 的「0 / N」。
			const countText = isDone ? String(doneCount || blockCount) : String(openCount) + (doneCount > 0 ? " / " + String(doneCount) : "");
			return h("section", { className: "smem-todo-group" + (isDone ? " smem-todo-group-done" : "") }, [
				// 标题行是**行**不是按钮：右边还要放「清空全部」，按钮套按钮在浏览器里会互相吃掉。
				h("div", { key: "head", className: "smem-todo-group-head" }, [
					h("button", {
						key: "toggle",
						type: "button",
						className: "smem-todo-group-toggle",
						onClick: toggleGroup,
					}, [
						h("span", { key: "chev", className: "smem-todo-chev" }, collapsed ? "▸" : "▾"),
						h("span", { key: "t", className: "smem-todo-group-title" }, sec.title || (isDone ? t("todo.doneGroup") : t(TODO_SECTION_FALLBACK))),
						h("span", { key: "n", className: "smem-todo-count" }, countText),
					]),
					isDone && blockCount > 0
						? h("button", {
							key: "archive",
							type: "button",
							className: "smem-todo-mini smem-todo-archive",
							title: t("todo.action.archive", { count: blockCount, file: TODO_LOG_FILE }),
							// 2.15.5：进入确认态后**原位那颗按钮只变灰、不再响应**。
							// 之前是把确认按钮换到同一个位置 —— 双击的第二下正好落在确认上，
							// 一次误触就把不可逆动作做完了。确认按钮现在固定在**下面一行**。
							disabled: props.busy || confirming,
							onClick: function () { setConfirming(true); },
						}, t("todo.action.archive", { count: blockCount, file: TODO_LOG_FILE }))
						: null,
					isDone && blockCount > 0
						? h("button", {
							key: "clear",
							type: "button",
							className: "smem-todo-mini smem-todo-del",
							title: t("todo.action.clearDone", { count: blockCount }),
							disabled: props.busy,
							onClick: function () { props.onClearDone(sec); },
						}, t("todo.action.clearDone", { count: blockCount }))
						: null,
				]),
				// 确认条独占一行：位置与原按钮不同，双击打不到它。
				isDone && blockCount > 0 && confirming
					? h("div", { key: "confirm", className: "smem-todo-confirm" }, [
						h("button", {
							key: "yes",
							type: "button",
							className: "smem-btn smem-btn-primary smem-todo-mini smem-todo-archive",
							title: t("todo.action.archiveConfirm.title", { count: blockCount, file: TODO_LOG_FILE }),
							disabled: props.busy,
							onClick: function () { setConfirming(false); props.onArchive(sec); },
						}, t("todo.action.archiveConfirm", { count: blockCount })),
						h("button", {
							key: "no",
							type: "button",
							className: "smem-todo-mini",
							disabled: props.busy,
							onClick: function () { setConfirming(false); },
						}, t("todo.action.cancel")),
					])
					: null,
				collapsed ? null : h("div", { key: "list", className: "smem-todo-list" }, sec.items.length === 0
					? [h("div", { key: "empty", className: "smem-todo-empty" }, isDone ? t("todo.empty.done") : t("todo.empty.section"))]
					: sec.items.map(function (it) {
						return h(TodoItemRow, {
							key: "i" + it.line, item: it, busy: props.busy,
							onToggle: props.onToggle, onEdit: props.onEdit,
							onDelete: isDone ? props.onDelete : null,
						});
					})),
				// 待删除块不给「加一条」：那一块只能由勾选搬进来，手写进去等于无来源的条目。
				collapsed || isDone ? null : h("div", { key: "add", className: "smem-todo-add" }, [
					h("input", {
						key: "in",
						className: "smem-input smem-todo-add-input",
						placeholder: t("todo.add.placeholder"),
						value: draft,
						disabled: props.busy,
						onChange: function (e) { setDraft(e.target.value); },
						onKeyDown: function (e) {
							if (e.key === "Enter") {
								const body = String(draft).trim();
								if (body === "") return;
								props.onAdd(sec, body);
								setDraft("");
							}
						},
					}),
				]),
			]);
		}

		/**
		 * 检查点聚合（2.15.0）—— **只读**。
		 *
		 * 把 `<状态根>/tasks/<id>/WORKING.md` 的「未完成」节并到清单上方显示。
		 * **不合并写入**：那些条目在别的文件里、有自己的 revision 与写协议，
		 * 看板只负责让人看见「还有哪些任务没收尾」，动手改仍然回到那份检查点。
		 * 老宿主的 remote 上没有 `checkpoints`，于是整块不出现（不是显示一个空壳）。
		 */
		function TodoCheckpointBlock(props) {
			const sOpen = react.useState(false);
			const open = sOpen[0], setOpen = sOpen[1];
			const tasks = props.tasks || [];
			return h("section", { className: "smem-todo-group smem-todo-group-cp" }, [
				h("div", { key: "head", className: "smem-todo-group-head" }, [
					h("button", {
						key: "toggle",
						type: "button",
						className: "smem-todo-group-toggle",
						title: t("todo.cp.title"),
						onClick: function () { setOpen(!open); },
					}, [
						h("span", { key: "chev", className: "smem-todo-chev" }, open ? "▾" : "▸"),
						h("span", { key: "t", className: "smem-todo-group-title" }, t("todo.cp.title")),
						h("span", { key: "n", className: "smem-todo-count" }, String(props.count || 0)),
					]),
				]),
				open ? h("div", { key: "list", className: "smem-todo-list" }, tasks.map(function (task) {
					const id = String(task && task.taskId ? task.taskId : "");
					const label = task && task.project ? String(task.project) + " · " + id : id;
					return h("div", { key: "t" + id, className: "smem-todo-cp-task" }, [
						h("div", { key: "h", className: "smem-todo-cp-head" }, label),
						h("div", { key: "i", className: "smem-todo-cp-items" }, (task.items || []).map(function (txt, i) {
							return h("div", { key: "x" + i, className: "smem-todo-cp-item" }, todoInline(String(txt)));
						})),
					]);
				})) : null,
				open ? h("div", { key: "note", className: "smem-todo-cp-note" }, t("todo.cp.note")) : null,
				// 2.15.2：宿主说了「被截断 / 有任务读不出来」就必须说出来 ——
				// 只说「检查点里的未完成」而不提这两件事，等于把不完整的清单当完整的给。
				props.truncated ? h("div", { key: "trunc", className: "smem-todo-cp-note" }, t("todo.cp.truncated")) : null,
				props.skipped > 0 ? h("div", { key: "skip", className: "smem-todo-cp-note" }, t("todo.cp.skipped", { count: props.skipped })) : null,
			]);
		}

		/** 页签正文。承载全部读写状态（宿主只给 ctx / sessionId / 标准 hooks）。 */
		function TodoBoard(props) {
			const ctx = props.ctx;
			const remote = stableRemote(ctx, "remote.memory");
			const enabled = useTodoBoardEnabled();
			const useTabInfo = typeof props.useTabInfo === "function" ? props.useTabInfo : todoBoardNoTabInfo;
			const tabInfo = useTabInfo();
			const visible = !(tabInfo && tabInfo.tab && tabInfo.tab.visible === false);

			const sDoc = react.useState(null); const doc = sDoc[0], setDoc = sDoc[1];
			const sErr = react.useState(null); const err = sErr[0], setErr = sErr[1];
			const sNotice = react.useState(""); const notice = sNotice[0], setNotice = sNotice[1];
			const sBusy = react.useState(false); const busy = sBusy[0], setBusy = sBusy[1];
			// 「我们自己写出的那一版」的 revision：撤销 / 重做只在文件仍停在这一版时才允许，
			// 否则整份快照会连别人（AI、另一个页签）期间的改动一起抹掉（2.15.3）。
			const sWritten = react.useState(null);
			const writtenRev = sWritten[0], setWrittenRev = sWritten[1];
			// 撤销 / 重做：元素是写入前的 `{content, revision}`。栈**只在内存里**，
			// 深度 3–5 可配（偏好落 localStorage）；任何**新**写入都清空 redoStack —— 历史分叉了。
			const sDepth = react.useState(function () { return todoClampUndoDepth(todoPrefGet(TODO_PREF_UNDO)); });
			const undoDepth = sDepth[0], setUndoDepth = sDepth[1];
			const sUndo = react.useState([]); const undoStack = sUndo[0], setUndoStack = sUndo[1];
			const sRedo = react.useState([]); const redoStack = sRedo[0], setRedoStack = sRedo[1];
			// 「全部展开」是**一次性动作**而不是持久状态：默认 null（各组按自己的默认走）。
			const sAll = react.useState(null); const allOpen = sAll[0], setAllOpen = sAll[1];
			// 各组展开偏好（2.15.0）：`{节标题: true|false}`，点开/收起就写回 localStorage。
			const sOpenMap = react.useState(function () { return todoOpenMapParse(todoPrefGet(TODO_PREF_OPEN)); });
			const openMap = sOpenMap[0], setOpenMap = sOpenMap[1];
			// 筛选：默认只看未完成（旧文件里遗留的 `- [x]` 行要先点「全部」才出现）。
			const sFilter = react.useState(TODO_FILTER_OPEN); const filter = sFilter[0], setFilter = sFilter[1];
			// 搜索：只过滤**显示**，绝不改文件；有查询时匹配的组强制展开，没匹配的组整组隐掉。
			const sQuery = react.useState(""); const rawQuery = sQuery[0], setQuery = sQuery[1];
			const query = String(rawQuery).trim().toLowerCase();
			// 检查点聚合（2.15.0，只读）：老宿主没有 memory/checkpoints，读到就藏起来。
			const sCps = react.useState(null); const checkpoints = sCps[0], setCheckpoints = sCps[1];

			/** 读一次检查点（宿主没这个方法就保持 null，界面上整块不出现）。 */
			const loadCheckpoints = react.useCallback(function () {
				if (!remote || typeof remote.checkpoints !== "function") return;
				Promise.resolve(remote.checkpoints()).then(function (res) {
					const data = unwrap(res);
					if (!data || data.ok === false) { setCheckpoints(null); return; }
					// 2.15.2：把「被截断」与「读不出来被跳过」也带上 —— 否则面板说的「完整」是假的。
					setCheckpoints({
						tasks: Array.isArray(data.tasks) ? data.tasks : [],
						truncated: data.truncated === true,
						skipped: typeof data.skipped === "number" ? data.skipped : 0,
					});
				}, function () { /* 读不到就不显示，别在清单旁边堆一条错误 */ });
			}, [remote]);

			function toggleGroupPref(title, next) {
				const map = Object.assign({}, openMap);
				map[title] = next;
				setOpenMap(map);
				todoPrefSet(TODO_PREF_OPEN, todoOpenMapSerialize(map));
			}

			/** 改撤销步数：写偏好 + 立刻把两份栈裁到新深度（否则旧的深栈还能退回去）。 */
			function changeDepth(n) {
				const next = todoClampUndoDepth(n);
				setUndoDepth(next);
				todoPrefSet(TODO_PREF_UNDO, String(next));
				setUndoStack(function (prev) { return prev.slice(-next); });
				setRedoStack(function (prev) { return prev.slice(-next); });
			}

			/** 读一次文件。`quiet` = 轮询调用（出错不弹条，避免每 4 秒闪一次）。 */
			const load = react.useCallback(function (quiet) {
				if (!remote || typeof remote.readFile !== "function") {
					if (!quiet) setErr(t("todo.err.noRemote"));
					return;
				}
				return Promise.resolve(remote.readFile(TODO_FILE)).then(function (res) {
					const data = unwrap(res);
					if (data && data.ok === false) {
						setDoc({ missing: true, content: "", revision: null, parsed: parseTodoList("") });
						if (!quiet) setErr(data.error || t("todo.err.read", { error: String(data.code || "error") }));
						return;
					}
					const content = (data && data.content) || "";
					const revision = data && typeof data.revision === "string" ? data.revision : null;
					// quiet 轮询里 revision 没变就什么都不做 —— 否则每 4 秒整棵树重渲染一次。
					setDoc(function (prev) {
						if (quiet && prev && !prev.missing && prev.revision === revision) return prev;
						return { missing: false, content: content, revision: revision, parsed: parseTodoList(content) };
					});
				}, function (e) {
					if (!quiet) setErr(String((e && e.message) || e));
				});
			}, [remote]);

			react.useEffect(function () { load(false); }, [load]);

			// 轮询：只在页签可见时跑；切走（不可见）就停，别在后台白读盘。
			react.useEffect(function () {
				if (!visible || !enabled) return undefined;
				const id = setInterval(function () {
					if (typeof document !== "undefined" && document.hidden) return;
					load(true);
				}, TODO_POLL_MS);
				return function () { clearInterval(id); };
			}, [visible, enabled, load]);

			// 检查点聚合（只读）：进页签读一次；点刷新再读（别的会话可能刚写过 WORKING.md）。
			react.useEffect(function () { loadCheckpoints(); }, [loadCheckpoints]);

			/**
			 * 一次写入：带上读到的 revision（盘上变了宿主回 stale_revision，我们只重读、不覆盖）。
			 * @param {string} label 回执文案（已翻译）
			 * @param {string} next 新全文
			 */
			function mutate(label, next) {
				if (!next || next === doc.content) return;
				// 写入前的快照先抓住：新写入一律清空 redoStack（历史分叉了）。
				const snapshot = { content: doc.content, revision: doc.revision };
				setBusy(true); setErr(null); setNotice("");
				const revision = doc.revision;
				const opts = revision ? { expectedRevision: revision } : undefined;
				writeWithFallback(remote, "writeFile", [TODO_FILE, next], opts, null)
					.then(function (out) {
						const r = out.result;
						if (r && r.ok === false) {
							if (r.code === "stale_revision") {
								setNotice(t("todo.notice.stale"));
								return load(false);
							}
							setErr(r.error || t("todo.err.write", { error: String(r.code || "error") }));
							return;
						}
						setWrittenRev(typeof r.revision === "string" ? r.revision : null);
						setUndoStack(function (prev) { return prev.concat([snapshot]).slice(-undoDepth); });
						setRedoStack([]);
						setNotice(out.degraded ? t("todo.notice.degraded") : label);
						return load(false);
					}, function (e) { setErr(String((e && e.message) || e)); })
					.then(function () { setBusy(false); });
			}

			/**
			 * 写回一份历史快照（撤销 / 重做共用）。**只有写成功才动栈** ——
			 * 失败时界面不该显示「已经挪过一步」。
			 * @param {{content: string, revision: string|null}} target 要写回的快照
			 * @param {string} label 回执文案
			 * @param {function} onDone 成功后的栈操作
			 */
			function writeSnapshot(target, label, onDone) {
				if (!target || typeof target.content !== "string") return;
				// 2.15.3：盘上已经不是我们写出的那一版 → 撤销 / 重做作废（否则会抹掉别人的改动）。
				if (!todoUndoAllowed(doc.revision, writtenRev)) {
					setNotice(t("todo.notice.undoStale"));
					load(false);
					return;
				}
				const revision = doc.revision;
				setBusy(true); setErr(null); setNotice("");
				writeWithFallback(remote, "writeFile", [TODO_FILE, target.content], revision ? { expectedRevision: revision } : undefined, null)
					.then(function (out) {
						const r = out && (out.result || out);
						if (r && r.ok === false) {
							if (r.code === "stale_revision") { setNotice(t("todo.notice.stale")); return load(false); }
							setErr(r.error || t("todo.err.write", { error: String(r.code || "error") }));
							return;
						}
						if (typeof onDone === "function") onDone();
						setWrittenRev(typeof r.revision === "string" ? r.revision : null);
						setNotice(label);
						return load(false);
					}, function (e) { setErr(String((e && e.message) || e)); })
					.then(function () { setBusy(false); });
			}

			/** 当前盘上内容的快照（撤销 / 重做要把它推到另一侧的栈里）。 */
			function currentPoint() {
				return { content: doc.content, revision: doc.revision };
			}

			/**
			 * 勾选 / 取消完成：**搬家**与**反向搬家**。
			 * 勾选 → 从原组删行、追加到「已完成，待删除」块；取消 → 删掉、送回原组末尾。
			 */
			function onToggle(item, done, originTitle) {
				if (done) {
					const next = todoMoveToDone(doc.content, item.line);
					if (!next) return;
					// 记住它原来在哪一组，取消完成时靠这条回到原位（只在内存里）。
					rememberTodoOrigin(item.text, originTitle);
					mutate(t("todo.notice.movedToDone", { group: t("todo.doneGroup") }), next);
					return;
				}
				mutate(t("todo.notice.restored"), todoRestore(doc.content, item.line, recallTodoOrigin(item.text)));
			}

			function onAdd(section, body) {
				mutate(t("todo.notice.added"), todoInsert(doc.content, section.insertAt, body));
			}

			function onEdit(item, body) {
				mutate(t("todo.notice.edited"), todoReplace(doc.content, item.line, body));
			}

			/** 删掉待删除块里的一条（只删那一行）。 */
			function onDelete(item) {
				mutate(t("todo.notice.deleted"), todoRemove(doc.content, [item.line]));
			}

			/** 清空待删除块的**全部条目行**，`## 标题` 留着。 */
			function onClearDone() {
				const out = todoClearDoneBlock(doc.content);
				if (out.count === 0) return;
				mutate(t("todo.notice.cleared", { count: out.count }), out.next);
			}

			/**
			 * 「搬进流水」：把待删除块里的条目搬进跨会话流水（2.15.0）。
			 *
			 * 两次写盘，顺序是刻意的：**先追加流水、再从清单删行**。反过来做，第二步失败就真丢条目；
			 * 这样失败最多在流水里留一份重复，而重复由正文去重挡住（所以重试是安全的）。
			 * 也正因为流水那半没法撤回，搬完**清空撤销栈** —— 留着一个「撤销」只会骗人。
			 */
			async function onArchive(section) {
				const items = (section && section.items) || [];
				if (items.length === 0) return;
				if (!remote || typeof remote.readRaw !== "function" || typeof remote.writeRaw !== "function") {
					setErr(t("todo.err.noArchive"));
					return;
				}
				const revision = doc.revision;
				const fileContent = doc.content;
				setBusy(true); setErr(null); setNotice("");
				let logged = 0;
				try {
					let content = "";
					let logRev = null;
					const log = unwrap(await remote.readRaw(TODO_LOG_FILE));
					if (log && log.ok === false) {
						// 新库还没有流水：当空文件起头。别的读失败照旧报（别把「读坏了」当成「还没有」）。
						if (!/missing|not.?found|enoent/i.test(String(log.code || ""))) {
							throw new Error(log.error || String(log.code || "error"));
						}
					} else {
						content = (log && log.content) || "";
						logRev = log && typeof log.revision === "string" ? log.revision : null;
					}
					const block = todoArchiveBlock(items, new Date(), todoLogKeys(content));
					if (block.count > 0) {
						const next = todoSessionLogAppend(content, block.text);
						const out = await remote.writeRaw(TODO_LOG_FILE, next, logRev ? { expectedRevision: logRev } : undefined);
						const r = out && (out.result || out);
						if (r && r.ok === false) throw new Error(r.error || String(r.code || "error"));
						logged = block.count;
					}
					const nextTodo = todoRemove(fileContent, items.map(function (it) { return it.line; }));
					const out2 = await writeWithFallback(remote, "writeFile", [TODO_FILE, nextTodo], revision ? { expectedRevision: revision } : undefined, null);
					const r2 = out2 && (out2.result || out2);
					if (r2 && r2.ok === false) {
						if (r2.code === "stale_revision") {
							setNotice(t("todo.notice.archiveStale", { count: logged }));
							await load(false);
							return;
						}
						throw new Error(r2.error || String(r2.code || "error"));
					}
					setUndoStack([]); setRedoStack([]);
					setNotice(logged > 0
						? t("todo.notice.archived", { count: logged, file: TODO_LOG_FILE })
						: t("todo.notice.archivedDup", { file: TODO_LOG_FILE }));
					await load(false);
				} catch (e) {
					setErr(t("todo.err.archive", { error: String((e && e.message) || e) }));
				} finally {
					setBusy(false);
				}
			}

			function onUndo() {
				if (undoStack.length === 0) return;
				const target = undoStack[undoStack.length - 1];
				const point = currentPoint();
				writeSnapshot(target, t("todo.notice.undo"), function () {
					setUndoStack(function (prev) { return prev.slice(0, -1); });
					setRedoStack(function (prev) { return prev.concat([point]).slice(-undoDepth); });
				});
			}

			function onRedo() {
				if (redoStack.length === 0) return;
				const target = redoStack[redoStack.length - 1];
				const point = currentPoint();
				writeSnapshot(target, t("todo.notice.redone"), function () {
					setRedoStack(function (prev) { return prev.slice(0, -1); });
					setUndoStack(function (prev) { return prev.concat([point]).slice(-undoDepth); });
				});
			}

			if (!enabled) {
				return h("div", { className: "smem-todo-done-state" }, [
					h("div", { key: "t", className: "smem-todo-done-title" }, t("todo.disabled.title")),
					h("div", { key: "h", className: "smem-muted" }, t("todo.disabled.hint")),
				]);
			}

			const parsed = doc && doc.parsed ? doc.parsed : parseTodoList("");
			const missing = doc && doc.missing;
			// 两道过滤，顺序固定：先按「未完成 / 全部」筛条目，再按搜索词筛。都只影响**显示**。
			// 匹配口径：标题 + 正文 + 续行里任一处包含子串（大小写不敏感；不解释正则，免得用户被自己的输入坑）。
			const filtered = parsed.sections
				.map(function (sec) {
					const kept = todoFilterItems(sec.items, filter);
					const hit = query === "" ? kept : kept.filter(function (it) {
						const hay = ((it.title || "") + " " + it.text + " " + (it.cont || "")).toLowerCase();
						return hay.indexOf(query) >= 0;
					});
					return { sec: sec, kept: kept, hit: hit };
				})
				.filter(function (row) {
					// 空组：搜索时整组隐掉；只筛「未完成」时，普通组没剩条目也隐掉
					// （否则一屏「▸ 组名 0 / 3」的空壳），待删除块例外 —— 见 todoFilterItems 的注释。
					if (row.sec.kind === "done") return true;
					if (row.hit.length > 0) return true;
					return row.sec.items.length === 0 && query === "";
				})
				.map(function (row) { return Object.assign({}, row.sec, { items: row.hit }); });
			const sections = filtered;
			const matchCount = sections.reduce(function (n, sec) { return n + sec.items.length; }, 0);
			const stats = t("todo.stat", { open: parsed.open, done: parsed.done, sections: parsed.sections.length });
			// 「清空全部」清的是整个待删除块，数字取块的真实条数（搜索过滤后也一样）。
			const doneBlock = parsed.sections.find(function (sec) { return sec.kind === "done"; });
			const doneBlockCount = doneBlock ? doneBlock.items.length : 0;
			// 检查点区块的条目总数（只读，来自 tasks/*/WORKING.md）。
			const cpTasks = ((checkpoints && checkpoints.tasks) || []).filter(function (task) {
				return task && Array.isArray(task.items) && task.items.length > 0;
			});
			const cpCount = cpTasks.reduce(function (n, task) { return n + task.items.length; }, 0);
			const cpTruncated = !!(checkpoints && checkpoints.truncated);
			const cpSkipped = (checkpoints && checkpoints.skipped) || 0;

			return h("div", { className: "smem-todo" }, [
				h("div", { key: "head", className: "smem-todo-head" }, [
					h("span", { key: "s", className: "smem-todo-stat" }, query === "" ? stats : t("todo.search.count", { count: matchCount })),
					h("span", { key: "sp", "data-spring": "" }),
					h("button", {
						key: "u", type: "button", className: "smem-todo-icon-btn",
						title: t("todo.action.undoTitle", { depth: undoDepth }), "aria-label": t("todo.action.undo"),
						disabled: busy || undoStack.length === 0,
						onClick: onUndo,
					}, todoArrowIcon("undo")),
					h("button", {
						key: "d", type: "button", className: "smem-todo-icon-btn",
						title: t("todo.action.redo"), "aria-label": t("todo.action.redo"),
						disabled: busy || redoStack.length === 0,
						onClick: onRedo,
					}, todoArrowIcon("redo")),
					h("button", { key: "a", type: "button", className: "smem-link smem-todo-mini", onClick: function () { setAllOpen(allOpen === true ? false : true); } }, allOpen === true ? t("todo.collapseAll") : t("todo.expandAll")),
					h("button", { key: "r", type: "button", className: "smem-link smem-todo-mini", disabled: busy, onClick: function () { load(false); loadCheckpoints(); } }, t("todo.refresh")),
				]),
				// 第二行：筛选 + 撤销步数。右栏很窄，搜索框单独一行。
				h("div", { key: "tools", className: "smem-todo-tools" }, [
					h("button", {
						key: "f1", type: "button",
						className: "smem-todo-mini smem-todo-filter" + (filter === TODO_FILTER_OPEN ? " smem-todo-filter-on" : ""),
						title: t("todo.filter.openTitle"), "aria-pressed": filter === TODO_FILTER_OPEN,
						onClick: function () { setFilter(TODO_FILTER_OPEN); },
					}, t("todo.filter.open")),
					h("button", {
						key: "f2", type: "button",
						className: "smem-todo-mini smem-todo-filter" + (filter === TODO_FILTER_ALL ? " smem-todo-filter-on" : ""),
						title: t("todo.filter.allTitle"), "aria-pressed": filter === TODO_FILTER_ALL,
						onClick: function () { setFilter(TODO_FILTER_ALL); },
					}, t("todo.filter.all")),
					h("span", { key: "sp2", "data-spring": "" }),
					h("label", { key: "dep", className: "smem-todo-depth" }, [
						h("span", { key: "l", className: "smem-todo-depth-label" }, t("todo.undoDepth.label")),
						h("select", {
							key: "sel",
							className: "smem-select smem-todo-depth-select",
							value: String(undoDepth),
							disabled: busy,
							onChange: function (e) { changeDepth(e.target.value); },
						}, [TODO_UNDO_MIN, TODO_UNDO_MIN + 1, TODO_UNDO_MAX].map(function (n) {
							return h("option", { key: "o" + n, value: String(n) }, t("todo.undoDepth.option", { n: n }));
						})),
					]),
				]),
				// 搜索框放统计条下面一行：右栏很窄，塞进同一行会把按钮挤没。
				h("div", { key: "search", className: "smem-todo-search-row" }, [
					h("input", {
						key: "q",
						className: "smem-input smem-todo-search",
						type: "search",
						placeholder: t("todo.search.placeholder"),
						value: rawQuery,
						onChange: function (e) { setQuery(e.target.value); },
					}),
					rawQuery === "" ? null : h("button", { key: "x", type: "button", className: "smem-link smem-todo-mini", onClick: function () { setQuery(""); } }, t("todo.action.cancel")),
				]),
				err ? h("div", { key: "err", className: "smem-err" }, "⚠ " + err) : null,
				notice ? h("div", { key: "ok", className: "smem-ok" }, "✓ " + notice) : null,
				cpCount > 0
					? h(TodoCheckpointBlock, { key: "cp", tasks: cpTasks, count: cpCount, truncated: cpTruncated, skipped: cpSkipped })
					: null,
				missing
					? h("div", { key: "miss", className: "smem-todo-empty" }, t("todo.empty.file", { file: TODO_FILE }))
					: (query !== "" && sections.length === 0
						? h("div", { key: "nomatch", className: "smem-todo-empty" }, t("todo.search.none"))
						: h("div", { key: "groups", className: "smem-todo-groups" }, sections.map(function (sec, i) {
							return h(TodoSectionGroup, {
								key: "s" + i, section: sec, busy: busy, allOpen: query === "" ? allOpen : true,
								doneCount: doneBlockCount,
								openMap: openMap,
								onGroupToggle: toggleGroupPref,
								onToggle: function (it, d) { onToggle(it, d, sec.title); },
								onAdd: onAdd, onEdit: onEdit, onDelete: onDelete,
								onClearDone: onClearDone, onArchive: onArchive,
							});
						}))),
			]);
		}

		// ── 注册与热开关 ──────────────────────────────────────────────────

		/**
		 * 待办清单的图标（2.15.10）。
		 *
		 * 内联 SVG、`currentColor`、无外链：右栏页签只有 16px，栅格图（`icon.png` 是插件卡片
		 * 用的 35 KB 位图）在这里会糊。宿主给 guide 卡片传 `size`（22/26），页签标题按 14 传。
		 *
		 * @param {{size?: number, className?: string}} [props]
		 */
		function TodoGlyph(props) {
			const size = props && typeof props.size === "number" ? props.size : 14;
			return h("svg", {
				viewBox: "0 0 16 16", width: size, height: size, fill: "none",
				stroke: "currentColor", strokeWidth: 1.5, strokeLinecap: "round", strokeLinejoin: "round",
				className: props && typeof props.className === "string" ? props.className : undefined,
				"aria-hidden": "true",
			}, [
				h("rect", { key: "f", x: 2.75, y: 2.25, width: 10.5, height: 11.5, rx: 2 }),
				h("path", { key: "l1", d: "M5.25 6h3.5" }),
				h("path", { key: "l2", d: "M5.25 8.75h2" }),
				h("path", { key: "c", d: "M9.25 10.6l1.05 1.05 1.95-2.3" }),
			]);
		}
		/** guide 条目（开始页那张卡片）。关掉开关时整条不给 —— 卡片随之消失。 */
		function todoBoardGuideEntry() {
			return {
				id: TODO_GUIDE_ID,
				order: 30,
				title: function () { return t("todo.guide.title"); },
			// 2.15.10：开始页那张卡片也用同一个图标（宿主把 size 传进来）。
			icon: TodoGlyph,
				description: function () { return t("todo.guide.desc"); },
			};
		}

		/**
		 * 注册 / 重注册 tab 定义。**body 与 title 槽不在这里**（它们常驻，见 applyTodoBoard）。
		 * @param {boolean} withGuide 是否带开始页卡片
		 */
		function registerTodoBoardDefinition(withGuide) {
			const ctx = todoBoardCtx;
			const tabs = ctx && typeof ctx.get === "function" ? ctx.get("sidebarRightTabs") : null;
			if (!tabs || typeof tabs.register !== "function") return false;
			if (todoBoardRegistryDispose !== null) {
				try { todoBoardRegistryDispose(); } catch (e) { /* 已经注销过就忽略 */ }
				todoBoardRegistryDispose = null;
			}
			try {
				todoBoardRegistryDispose = tabs.register({
					id: TODO_TAB_ID,
					kind: TODO_TAB_KIND,
					priority: "extension",
					title: function () { return t("todo.tabTitle"); },
					guide: withGuide ? [todoBoardGuideEntry()] : undefined,
				});
				return true;
			} catch (e) {
				todoBoardRegistryDispose = null;
				return false;
			}
		}

		/** 打开一次页签（失败静默：宿主可能不支持程序化打开，用户点卡片也一样）。 */
		function openTodoBoardTab() {
			try {
				const nav = todoBoardCtx && typeof todoBoardCtx.get === "function" ? todoBoardCtx.get("sidebarRight") : null;
				if (nav && typeof nav.openTab === "function") nav.openTab(TODO_TAB_KIND);
			} catch (e) { /* 打不开不是错，卡片还在 */ }
		}

		/**
		 * 热开关的唯一入口：设置卡拨开关、apply 启动时都走这里。
		 *
		 * - 开：body / title 槽先注册好，再注册 definition（带 guide），最后试着开一次页签；
		 * - 关：**只**重注册 definition（不带 guide）—— body 常驻，已开的页签切到「已关闭」态，
		 *   不会变成孤儿页签，也不需要刷新页面。
		 * @param {boolean} on
		 */
		function applyTodoBoard(on) {
			const next = !!on;
			todoBoardEnabled = next;
			const ctx = todoBoardCtx;
			if (ctx === null) { todoBoardNotify(); return; }
			if (next) {
				if (todoBoardBodyDispose === null) {
					try {
						todoBoardBodyDispose = ctx.slots.inject("sidebar.right.pane.tab", function () {
							return ctx.slots.register({ name: "sidebar.right.pane.tab", key: TODO_TAB_ID }, function (props) {
								// 把 ctx 传进正文：正文只用标准 hooks + 我们自己的 remote，不额外依赖宿主内部。
								return react.createElement(TodoBoard, Object.assign({}, props, { ctx: ctx }));
							});
						});
						todoBoardTitleDispose = ctx.slots.inject("sidebar.right.pane.tab.title", function () {
							return ctx.slots.register({ name: "sidebar.right.pane.tab.title", key: TODO_TAB_ID }, function () {
							return h("span", { className: "smem-todo-tab-title" }, [
							// 2.15.10：页签标题带图标 —— 宿主只给一个 span 的位置，图标得自己画。
							h(TodoGlyph, { key: "i", size: 14 }),
							h("span", { key: "t" }, t("todo.tabTitle")),
						]);
							});
						});
					} catch (e) {
						// 第二个槽 inject 失败时，反序清掉第一个已注册的句柄，别留半套注册。
						for (const dispose of [todoBoardTitleDispose, todoBoardBodyDispose]) {
							if (typeof dispose === "function") {
								try { dispose(); } catch (inner) { /* 清理失败不掩盖原始错误 */ }
							}
						}
						todoBoardBodyDispose = null;
						todoBoardTitleDispose = null;
					}
				}
				if (!todoBoardGuideShown) {
					if (registerTodoBoardDefinition(true)) {
						todoBoardGuideShown = true;
						openTodoBoardTab();
					}
				}
			} else if (todoBoardBodyDispose !== null && todoBoardGuideShown) {
				// body 常驻、只摘掉 guide：已打开的页签留下，正文切到「已关闭」态。
				if (registerTodoBoardDefinition(false)) todoBoardGuideShown = false;
			}
			todoBoardNotify();
		}

		/** 宿主有没有右侧栏能力（设置卡据此置灰 / 解释）。 */
		function todoBoardHostSupported(ctx) {
			try {
				const tabs = ctx && typeof ctx.get === "function" ? ctx.get("sidebarRightTabs") : null;
				return !!(tabs && typeof tabs.register === "function");
			} catch (e) { return false; }
		}

		/** 实验性页里的那张卡：开关 + 三句话（这是什么 / 立刻生效 / 宿主不支持时置灰）。 */		function TodoBoardLabCard(props) {
			const ctx = props.ctx;
			const remote = stableRemote(ctx, "remote.memory");
			const supported = todoBoardHostSupported(ctx);
			const sOn = react.useState(todoBoardEnabled);
			const on = sOn[0], setOn = sOn[1];
			const sBusy = react.useState(false); const busy = sBusy[0], setBusy = sBusy[1];
			const sErr = react.useState(null); const err = sErr[0], setErr = sErr[1];
			const sNotice = react.useState(""); const notice = sNotice[0], setNotice = sNotice[1];

			// 初次挂载：以宿主设置里的值为准（模块加载时那份 + 待生效那份对 live 开关是一致的）。
			react.useEffect(function () {
				const m = stableRemote(ctx, "remote.memory");
				if (!m || typeof m.getSettings !== "function") return;
				Promise.resolve(m.getSettings()).then(function (res) {
					const d = unwrap(res) || {};
					const value = d.pendingExperimental && typeof d.pendingExperimental.todoBoard === "number"
						? d.pendingExperimental.todoBoard
						: (d.experimental && d.experimental.todoBoard) || 0;
					setOn(value > 0);
					applyTodoBoard(value > 0);
				}, function () { /* 读不到就按当前内存态显示 */ });
			}, [ctx]);

			function toggle() {
				const next = on ? 0 : 1;
				setBusy(true); setErr(null); setNotice("");
				Promise.resolve(remote.setSettings({ experimental: { todoBoard: next } })).then(function (out) {
					setBusy(false);
					// setSettings 自带 {ok, settings, restartRequired}：直接读，不要 unwrap。
					if (out && out.ok === false) { setErr(out.error || t("todo.lab.rejected")); return; }
					setOn(next > 0);
					applyTodoBoard(next > 0);
					setNotice(t(next > 0 ? "todo.lab.onNotice" : "todo.lab.offNotice"));
				}, function (e) { setBusy(false); setErr(String((e && e.message) || e)); });
			}

			return h("div", { className: "smem-todo-lab smem-module-card" }, [
				h("div", { className: "smem-modcard-head", key: "head" }, [
					h(Switch, {
						key: "sw",
						on: on,
						label: t("todo.lab.switch"),
						title: supported ? t("todo.lab.switch.title") : t("todo.lab.unsupported"),
						disabled: busy || !supported,
						onClick: toggle,
					}),
					h("span", { className: "smem-modcard-title", key: "t" }, t("todo.lab.title")),
					h("span", { className: "smem-modcard-status", key: "s" }, on ? t("todo.lab.status.on") : t("todo.lab.status.off")),
				]),
				h("div", { className: "smem-autodream-sec", key: "what" }, [
					h("div", { className: "smem-autodream-note", key: "p1" }, t("todo.lab.what")),
					h("div", { className: "smem-autodream-note", key: "p2" }, t("todo.lab.live")),
					supported ? null : h("div", { className: "smem-autodream-note", key: "p3" }, t("todo.lab.unsupported")),
				]),
				err ? h("div", { className: "smem-err", key: "err" }, "⚠ " + err) : null,
				notice ? h("div", { className: "smem-ok", key: "ok" }, "✓ " + notice) : null,
			]);
		}

		// 测试缝：解析与行级手术是纯函数，而在 factory 闭包里外面拿不到 ——
		// 只给 `test/todo-board-test.mjs` 用，运行期没有任何代码读它（宿主只认 apply / inject）。
		exports.todoBoardInternals = {
			FILE: TODO_FILE,
			LOG_FILE: TODO_LOG_FILE,
			TAB_KIND: TODO_TAB_KIND,
			DONE_HEADING: TODO_DONE_HEADING,
			UNDO_MIN: TODO_UNDO_MIN,
			UNDO_MAX: TODO_UNDO_MAX,
			UNDO_DEFAULT: TODO_UNDO_DEFAULT,
			FILTER_OPEN: TODO_FILTER_OPEN,
			FILTER_ALL: TODO_FILTER_ALL,
			PREF_UNDO: TODO_PREF_UNDO,
			PREF_OPEN: TODO_PREF_OPEN,
			clampDepth: todoClampUndoDepth,
			undoAllowed: todoUndoAllowed,
			filterItems: todoFilterItems,
			groupKey: todoGroupKey,
			openMapParse: todoOpenMapParse,
			openMapSerialize: todoOpenMapSerialize,
			logKey: todoLogKey,
			logKeys: todoLogKeys,
			stamp: todoStamp,
			archiveBlock: todoArchiveBlock,
			logAppend: todoSessionLogAppend,
			parse: parseTodoList,
			titleOf: todoItemTitle,
			bullet: todoBullet,
			doneRange: todoDoneRange,
			moveToDone: todoMoveToDone,
			restore: todoRestore,
			insert: todoInsert,
			replace: todoReplace,
			remove: todoRemove,
			clearDoneBlock: todoClearDoneBlock,
			rememberOrigin: rememberTodoOrigin,
			recallOrigin: recallTodoOrigin,
			arrowIcon: todoArrowIcon,
			glyph: TodoGlyph,
			isEnabled: function () { return todoBoardEnabled; },
			notify: todoBoardNotify,
		};
		// ⚠️ 不把 `layout` 写进 inject：它是**可选**依赖（官方 inspect：optional access =
		// `ctx.get("layout")` + 判空；hardDependency 才是 inject）。写进 inject 会让旧外壳
		// 缺这个服务时整个 client 插件不 apply —— 连带丢掉设置页。返回会话优先用宿主给的
		// `props.backToConversation`，layout 只是兜底。
		const inject = ["slots", "remote"];

		/**
		 * Client 插件：$mount strict remote contribution（第三方 remote 不在
		 * 宿主的固定 remote 清单里，必须自己挂），再注册设置页签 / 侧栏入口。
		 */
		/**
		 * 兜底红带（2.29.0；2.33.2 修热替换）。
		 *
		 * React 的错误边界只认 class，而本插件的分片里不写 class —— 测试 harness 直接调用
		 * 组件函数，class 组件在那里根本渲染不出来（2026-12-04 试过，`cannot be invoked without 'new'`）。
		 * 所以退一步：挂 window 的未捕获异常，一旦渲染炸了，至少在页顶摊一条红带并写出错误原文，
		 * 而不是让用户对着黑屏猜。
		 *
		 * ⚠️ **热替换必须换得掉旧监听器**（2.33.2）。原实现用 `window.__smemFatalHooked` 布尔守卫
		 * 「只挂一次」，而 DSH 的 client-hmr 走的是**模块热替换**（`entries.reload()`，不重载页面）：
		 * 新模块再 apply 一遍时这个守卫直接 return，**上一版注册的闭包继续挂在 window 上**。
		 * 后果是 2026-12-04 那次「代码已经改了、界面上还是旧文案」—— 2.30.0 的闭包一直报着
		 * 「sage-mem 面板渲染失败：ResizeObserver loop…」，直到用户整机重启桌面版才换掉。
		 * 现在把 handler 存进 `window.__smemFatalHandler`，先摘旧的再挂新的；顺带摘掉旧版留下的红带
		 * （它写的是旧代码的错误，留着只会误导）。
		 */
		function installFatalBanner() {
			if (typeof window === "undefined" || typeof document === "undefined") return;
			if (typeof window.addEventListener !== "function") return;
			const prev = window.__smemFatalHandler;
			if (typeof prev === "function" && typeof window.removeEventListener === "function") {
				window.removeEventListener("error", prev);
			}
			const handler = function (ev) {
				try {
					const msg = String((ev && ev.message) || "");
					// **良性警告名单**（2.32.0）。这条红带本意是「渲染炸了别让用户对着黑屏」，
					// 但 `window.onerror` 会把一些浏览器自己的警告也派发过来 —— 抓了就是假警报：
					//   · `ResizeObserver loop completed with undelivered notifications`
					//     ResizeObserver 回调里改了布局、同一帧又有新尺寸要通知。页面没坏，Chrome 明确说可忽略。
					// 只在名单里过滤，别扩大 —— 漏报一条真错误比多一条假警报更糟。
					if (/ResizeObserver loop/i.test(msg)) return;
					if (document.getElementById("smem-fatal-banner")) return;
					const bar = document.createElement("div");
					bar.id = "smem-fatal-banner";
					bar.style.cssText = "position:fixed;left:0;right:0;top:0;z-index:99999;padding:8px 12px;"
						+ "font:12px/1.5 system-ui,sans-serif;background:#7f1d1d;color:#fff;white-space:pre-wrap;";
					// 文案**不归因**给本插件：`window.onerror` 是全局的，抓到的是整个页面（宿主 +
					// 所有插件）的错误。写成「sage-mem 面板渲染失败」会把别人的锅扣在自己头上 ——
					// 2026-12-04 就是这么把宿主的 ResizeObserver 警告报成了「面板渲染失败」。
					// 处置建议也不能乱给：桌面版里「刷新页面」拿的是宿主**启动那一刻**的注入表
					// （Electron 主进程只收集一次），插件刚更新过时刷新反而可能拉不到旧批次的 bundle，
					// 让整批插件加载失败。真正可靠的是重开桌面版（新进程重新扫盘）。
					bar.textContent = "页面脚本报错：" + (msg || "未知错误")
						+ "（sage-mem 的全局兜底）—— 关掉并重开 DSH 可重试；与记忆面板无关的话可以忽略。";
					if (document.body) document.body.appendChild(bar);
				} catch (e) { /* 兜底自己出错就不再兜 */ }
			};
			window.__smemFatalHandler = handler;
			window.addEventListener("error", handler);
			// 旧版本留下的红带一并摘掉（热替换后它描述的已不是当前代码）。
			const stale = document.getElementById("smem-fatal-banner");
			if (stale && stale.parentNode) stale.parentNode.removeChild(stale);
		}

		async function apply(ctx) {
			installFatalBanner();
			await ctx.remote.$mount(TYPERT_REMOTE);
			// 样式注入（参照官方 client bundle 的 data-plugin-css 约定，幂等）
			const tagId = "sage-mem/settings.css";
			if (typeof document !== "undefined" && document.querySelector("style[data-plugin-css=" + JSON.stringify(tagId) + "]") === null) {
				const tag = document.createElement("style");
				tag.dataset.plugin = "sage-mem";
				tag.dataset.pluginCss = tagId;
				tag.textContent = CSS;
				document.head.appendChild(tag);
			}
			injectNativeTheme();
			installNativeStarFX();
			setupI18n(ctx);

			// ── 2.7.0 界面入口三选一 ────────────────────────────────────────────
			// 先读一次设置，决定注册哪一侧；读失败 / 旧宿主没有 ui.entry / 值坏掉
			// → 一律按「两个都显示」处理，绝不阻塞界面。
			// 设置页 section 不再无条件注册：只显示侧栏时它会被注销（78-entry-visibility）。
			sidebarCtx = ctx;
			let initialMode = "both";
			try {
				const mem = typeof ctx.get === "function" ? ctx.get("remote.memory") : null;
				if (mem && typeof mem.getSettings === "function") {
					const loaded = unwrap(await mem.getSettings()) || {};
					entryApiModern = hasModernEntryApi(loaded);
					initialMode = entryModeFromSettings(loaded);
				}
			} catch (e) {
				initialMode = "both";
			}
			applyEntryMode(initialMode);

			// ── 2.11.0 实验性「待办清单」看板 ────────────────────────────────
			// 开关住在设置页「实验性」，但**消费方是 client**（右侧栏注册）→ 启动读一次，
			// 之后由设置卡调 applyTodoBoard 热切换，不参与 restartRequired
			// （宿主 `EXPERIMENTAL_SPECS.todoBoard` 标了 `live: true`）。
			todoBoardCtx = ctx;
			try {
				const memBoard = typeof ctx.get === "function" ? ctx.get("remote.memory") : null;
				let boardOn = false;
				if (memBoard && typeof memBoard.getSettings === "function") {
					const loadedBoard = unwrap(await memBoard.getSettings()) || {};
					const lab = loadedBoard.pendingExperimental || loadedBoard.experimental || {};
					boardOn = typeof lab.todoBoard === "number" && lab.todoBoard > 0;
				}
				applyTodoBoard(boardOn);
			} catch (e) {
				applyTodoBoard(false);
			}

			// ── 1.8.2 / 2.7.0 插件详情页的「界面入口」折叠行 ────────────────────
			// `plugins.bundle.config` 是 keyed 槽，key = 本 bundle 的 **package name**（sage-mem）。
			// 宿主在插件页的 description 与「包含的组件」行之间渲染它；ownerProps 形如
			// `{ view: "summary" | "page" }`，卡片里自己再判一次（summary 返回 null）。
			//
			// ⚠️ 这个槽 0.1.7+ 才有。旧宿主上 inject 会**抛错**，所以必须整段 try/catch ——
			// 否则一个可选的插件页卡片会把设置页与侧栏入口一起拖垮（整个 client 插件不 apply）。
			// 放在 apply 最后：即使这里因宿主差异出问题，前面的界面已经挂上去了。
			try {
				if (ctx.slots && typeof ctx.slots.inject === "function") {
					ctx.slots.inject("plugins.bundle.config", function () {
						return ctx.slots.register({
							name: "plugins.bundle.config",
							key: "sage-mem",
						}, function (props) {
							return react.createElement(SidebarEntryConfigCard, { ...(props || {}), ctx });
						});
					});
				}
			} catch (e) {
				// 旧宿主没有这个槽 / 不接受注册：静默跳过，绝不影响其余界面。
			}
		}

		exports.apply = apply;
		exports.inject = inject;
		return module.exports;
	}
});
