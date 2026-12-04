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
