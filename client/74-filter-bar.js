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
