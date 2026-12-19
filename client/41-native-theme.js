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
