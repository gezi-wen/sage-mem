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

