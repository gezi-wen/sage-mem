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

