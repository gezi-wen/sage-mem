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
