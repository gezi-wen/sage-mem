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
