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
