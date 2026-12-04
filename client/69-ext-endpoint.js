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
					time: new Date(status.lastExportAt).toLocaleTimeString(),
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
