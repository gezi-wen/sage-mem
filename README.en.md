# sage-mem · file-based memory for DeepSeek Harness _(sage-mem)_

> Chinese version: [README.md](https://github.com/gezi-wen/sage-mem/blob/main/README.md)

[![npm version](https://img.shields.io/npm/v/sage-mem?color=blue)](https://www.npmjs.com/package/sage-mem)
[![npm downloads](https://img.shields.io/endpoint?url=https%3A%2F%2Fraw.githubusercontent.com%2Fgezi-wen%2Fsage-mem%2Fbadges%2Fnpm-downloads.json)](https://www.npmjs.com/package/sage-mem)
[![tests](https://img.shields.io/github/actions/workflow/status/gezi-wen/sage-mem/test.yml?label=tests)](https://github.com/gezi-wen/sage-mem/actions/workflows/test.yml)
[![node](https://img.shields.io/badge/node-%E2%89%A5%2018-3c873a)](#compatibility)
[![DSH](https://img.shields.io/badge/DSH-%E2%89%A5%200.1.2--rc.1-8a2be2)](#compatibility)
[![license](https://img.shields.io/npm/l/sage-mem)](https://github.com/gezi-wen/sage-mem/blob/main/LICENSE)
[![guarantees](https://img.shields.io/badge/guarantees-assertion--backed-2ea44f)](https://github.com/gezi-wen/sage-mem/blob/main/docs/1.0.0-contract.md)

**Cross-session memory for DeepSeek Harness — plain markdown files, no database, no worker.**

**Current release: `3.6.5`** — the npm badge above is the dynamic source of truth. **Contract baseline: `1.0.0`** — the first stable release, whose public commitments, the capability boundaries and the list of things it explicitly cannot do are frozen in the
[frozen contract](https://github.com/gezi-wen/sage-mem/blob/main/docs/1.0.0-contract.md).

If it is useful to you, a Star is the most direct feedback.

## Table of Contents

- [What This Is](#what-this-is)
- [Why Files, Not a Database](#why-files-not-a-database)
- [Core Features](#core-features)
- [Quick Start](#quick-start)
- [UI Preview](#ui-preview)
- [Memory File Format](#memory-file-format)
- [Retrieval and Injection](#retrieval-and-injection)
- [Write Safety](#write-safety)
- [Size Governance: What to Do When a Memory Grows Too Big](#size-governance-what-to-do-when-a-memory-grows-too-big)
- [Autodream](#autodream)
- [Migrating from Claude Code](#migrating-from-claude-code)
- [Memory Reminder Before Compaction](#memory-reminder-before-compaction-2170)
- [Timeline Stage Reminder](#timeline-stage-reminder-352)
- [To-do Board](#to-do-board-experimental--since-2111-wrapped-up-in-2150)
- [Initial memory](#initial-memory-scaffold-the-library-with-an-agent-2120)
- [External access](#external-access-let-other-agents-read-a-copy-2250)
- [Incoming submissions](#incoming-submissions-other-agents-can-submit-only-you-let-them-in-2260)
- [Cross-device check](#cross-device-check-see-clearly-before-touching-anything-2270)
- [Cross-device pull](#cross-device-pull-fetch-it-in-one-ssh-round-trip-2280)
- [Cross-device push](#cross-device-push-send-what-changed-locally-300)
- [Cross-device differences](#cross-device-differences-arbitration-300)
- [Cross-device panel](#cross-device-panel-three-steps-in-one-card-310)
- [Configuration Reference](#configuration-reference)
- [Stability and Versioning Policy](#stability-and-versioning-policy)
- [Permissions and Privacy](#permissions-and-privacy)
- [Compatibility](#compatibility)
- [Architecture](#architecture)
- [Contributing](#contributing)
- [FAQ](#faq)
- [Uninstall](#uninstall)
- [Maintainer](#maintainer)
- [Credits](#credits)
- [Related Projects](#related-projects)
- [Legacy](#legacy)
- [License](#license)

## What This Is

DSH has no native memory system. Every new session is a blank sheet: it does not remember who you are, where you got to yesterday, or what stage the project is at, so you have to brief it again every time.

sage-mem adds that layer, like this: **write down the things worth remembering as cards, and store them on your own computer**. Before DSH hands the question to the model, the plugin picks out the few most relevant passages and **puts them in front of the model**.

So the accurate statement is not "the model remembers you", but "**before it opens its mouth, somebody has handed it the relevant slips of paper**". Take the slips away and it is that amnesiac colleague again.

What else comes with it:

- **Passive and active**: besides picking memories and injecting them automatically, the model can go through the library itself — `search_memory` to search, `read_memory` to read a file line by line, `trim_memory` to cut a stale section into the archive. It judges which memory to trust by **freshness and citation discipline**, and lexical overlap is enough to reach one.
- **The library shrinks itself**: while idle it tidies up (dreams), **trimming stale sections into the archive instead of deleting them**; writes go through a safety check and the library has a size policy. An outdated memory does not disappear, it just sinks into the archive.
- **White box**: one `.md` file per memory (YAML frontmatter + body), openable, editable and deletable in an editor, and manageable with git directly. Four kinds (user / feedback / project / reference) plus custom tags (e.g. `#writing` `#release` `#research`, up to 20 per file). **This memory stays in your own hands the whole time, not in some database.**
- **No extra services**: no database, no long-running worker, no port. On first use you can generate a memory-skeleton checklist and have the agent build it.

## Why Files, Not a Database

Most memory schemes take the "SQLite + a long-running worker" route: once memories are written into a database they are **opaque** (to see what is stored you have to go query tables), capturing every event **inflates** the store (even "the user said hello" counts as a row), and you have to keep an extra process and an extra port alive.

| | File-based (sage-mem) | Database + worker |
|---|---|---|
| Seeing what is stored | Open the directory | Query tables / write a script |
| Editing one by hand | Edit it in an editor | Go through an API or SQL |
| Migration / backup | Copy the directory (travels with git) | Export tooling |
| Extra process and port | None | Usually yes |
| Who decides what gets stored | The agent judges by rules | Commonly indiscriminate capture of everything |

## Core Features

| Feature | Description |
|---|---|
| **File-based storage** | One `.md` per memory: frontmatter holds metadata, the body holds content. No database, no hidden format |
| **Automatic injection** | Every new question rescans the memory directory and re-picks the most relevant few for that question, injecting them into context before the model speaks — no file reading needed |
| **The model can look things up too** | Three tools are also given to the model (`search_memory` / `read_memory`, plus the disk-writing `trim_memory`), so it can go through memories on its own, read the original text by line, and cut a stale section out into the archive |
| **Writes are not overwritten** | While you are editing and the model is changing things at the same time, the later write does not silently clobber the earlier one; the conflict is left as a pending record for you to decide which side to keep |
| **Zero extra services** | No worker, no SQLite, no port, no long-running process, and no extra API key or cloud service (the only runtime dependency is the ordinary npm library `zod`) |
| **Anti-bloat** | Rules guide the model in judging "is this worth storing": nothing without substance is stored, nothing derivable by reading the code / git is stored; the ones that did grow are flagged and dealt with along the 16 KB / 40 KB lines (see [size governance](#size-governance-what-to-do-when-a-memory-grows-too-big)) |
| **Tidyable** | The optional "autodream" reads your memories through once: merges duplicates, fixes the index and broken links, and creates a rollback point before changing anything |
| **Migration from Claude Code** | The persona (`CLAUDE.md` → `AGENTS.md`) is copied as-is; memories just need organizing into `.md` files under four types (see [the next section](#migrating-from-claude-code)) |
| **Ships its own usage guide** | The package carries a skill (`skills/sage-mem/`): what a memory looks like, the four types, what not to store, the frontmatter pitfalls, how retrieval actually works, how to audit and fix a broken index. Installing the plugin is enough — the agent gets the instructions, no manual setup |

The UI also carries four more capabilities (all of them optional): the memory management page, type and tag filtering, the timeline (an entries list by default, with an optional star-map view), and audit & archiving.

**Since 2.7.0 the interface entry is a three-way choice**: show both (default), sidebar only, or settings only — **at least one entry always stays on**.
The sidebar entry (1.8.0) switches the central panel to this page with one click (with a "back to conversation" control at the top); the settings entry is 「设置 → 记忆管理」.
The switch lives in the 「界面入口」 disclosure on the plugin's detail page (「插件 → sage-mem」), and the same options are in the panel under 「自动整理 → 设置」; changes apply immediately, no restart.
When the host does not support the sidebar slot, "sidebar only" is disabled and the plugin falls back to the settings entry; old settings files migrate automatically (sidebar on → both, off → settings only).
Since 1.8.2 the plugin also ships its own icon (a golden stack of memory cards) instead of the generic square.

The memory management page's file list also has an **Open memory folder** button: it opens the
memory directory in the system file manager (Explorer / Finder / the Linux file manager) through a
detached host-side process and returns without waiting for the window.

While the memory directory is empty, the empty state carries a **Create index skeleton** button: one
click writes a starter `MEMORY.md` (index format plus the four memory categories). When `MEMORY.md`
already exists it only says so and changes nothing; it uses the existing reserved-file read/write
calls rather than a new remote.

## Quick Start

Requires **DSH `0.1.2-rc.1` or higher** (see [Compatibility](#compatibility)) and **Node.js `>= 18`**.

```bash
# replace web with your own profile name
dsh plugin --profile web add sage-mem
```

`dsh plugin add` puts the package into this profile and registers its bundle — no hand-editing `package.json` (manual install below).

After installing, restart DSH and confirm it is in:

```bash
dsh plugin --profile web list
```

Then **open a new session** and try three steps:

1. Tell the model "remember: my cat is called Zhima, and it likes sunbathing" — it writes this into the memory directory by its rules
2. Open another **new session** and ask "what is my cat called"
3. Its first reply should answer "Zhima" — the memory was retrieved and injected automatically by the plugin; the model did not go and read files itself

<details>
<summary>Manual install (if you do not want the CLI, or want to install a local development build)</summary>

Add the dependency to the profile's `package.json` and write the package name into `dsh.profile.bundles`:

```json
{
  "dependencies": {
    "sage-mem": "^1.0.0"
  },
  "dsh": {
    "profile": {
      "bundles": ["sage-mem"]
    }
  }
}
```

For local development, use the cloned source:

```json
{
  "dependencies": {
    "sage-mem": "link:../sage-mem"
  }
}
```

Then run `pnpm install` and restart DSH.

</details>

### Where Memory Lives

By default `~/.sage-mem/memory`. To put it somewhere else (inside a project repository, so it travels with git, for example), set the environment variable:

```bash
SAGE_MEM_DIR=/path/to/your/memory
```

The state directory (configuration, ledger, rollback points, conflict queue) defaults to `.sage-mem` under the parent of the memory directory: `<parent of the memory directory>/.sage-mem` (with neither variable set, that is `~/.sage-mem/.sage-mem`). **Setting only `SAGE_MEM_DIR` moves the state directory too**; if you also use a backup or migration tool, set `SAGE_MEM_STATE_DIR` explicitly to the actual state directory so the tool can find both.

sage-mem declares both directories under `dsh.dataDirs` in `package.json`, so backup, migration and sync tools that support that declaration can discover them automatically. All environment variables are in [Configuration Reference](#configuration-reference).

## UI Preview

Every image below is **rendered from the UI code in this repository** (the same CSS, the same component tree; the data is demo data for illustration, not a real memory directory).

Since 3.4.0 the UI uses the DSH native look: the six tabs sit in a bottom dock with icons and a selected state; the header spans two rows and the toolbar one. Light and dark skins follow the host appearance. The default status filter is Active (the order is Active → Archived → All) — pick All to see archived items alongside active ones.

Since 2.5.0 the panel has four tabs: Files | Timeline | Automation | Health; 2.9.0 adds a fifth, **Lab**, and 2.25.0 a sixth, **External access** — split by what you want to do, not by which data source feeds it: autodream and auto-archive are two cards on one "Automation" screen, conflicts and the audit are two cards on one "Health" screen; since 3.6.0 the Automation screen also carries three reminder switch cards after them, in the order they fire: Post-write check, Timeline stage reminder, Memory reminder before compaction. Editing opens a right-hand drawer, and every action that touches a file on disk asks in a modal dialog.

Since 1.9.0 the memory-management surface follows the harness language (**Settings → General → Language**); memory content itself stays in whatever language it was written in, 2.1.0 extended that to the autodream (run / settings / records) and auto-archive cards; the timeline / star-map screen is the only panel still Chinese until the next i18n batch.

![File list: one Markdown file per memory, active memories shown by default](https://raw.githubusercontent.com/gezi-wen/sage-mem/main/docs/images/files-list.png)

*File list — the header always shows 「体检 N 个问题」(audit: N issues) and 「待重启生效」(restart to apply), so you know whether you should deal with it without opening anything; only active memories are shown by default, and greyed archived rows appear when the status filter is set to Archived — they can be restored at any time, or deleted for good with 「彻底删除」(irreversible, asks once more).*

![Tools drawer: archive candidates / reserved-name editing, zero footprint when closed](https://raw.githubusercontent.com/gezi-wen/sage-mem/main/docs/images/tools-drawer.png)

*Tools drawer — closed it takes up a single button; expanded, each of the two items carries its own status.*

![Lock: the button sits between 「编辑」(edit) and 「归档」(archive), archiving is disabled once locked](https://raw.githubusercontent.com/gezi-wen/sage-mem/main/docs/images/lock-card.png)

*Lock — one click locks an important memory: **it no longer appears among the automatic archive candidates; the archive button in the UI is disabled, and even if you bypass the UI, the archive implementation refuses explicitly with `locked`**. The lock lives in the state directory and is not written into the memory's own frontmatter — that would be rewritten by automatic consolidation, and once the lock is lost it would be back among the candidates.*

![Edit a memory: a right-hand drawer, the list is no longer pushed down](https://raw.githubusercontent.com/gezi-wen/sage-mem/main/docs/images/edit-drawer.png)

*Edit a memory — editing is a right-hand drawer now. Same fields, same validation; the only difference is that it no longer pushes the list down. Three ways out: 「取消」(cancel), clicking the scrim, or Escape.*

![Dangerous actions: one modal, the two-stage design unchanged](https://raw.githubusercontent.com/gezi-wen/sage-mem/main/docs/images/confirm-modal.png)

*Destructive confirmations — archiving, purging an archived memory, deleting a memory, rolling back, archiving candidates (one or a batch), invalidating a conflict, undoing that invalidation, and removing a conflict record all ask in this one dialog. **The two-stage design is unchanged**: the trigger button is stage one, the modal is stage two, and they are never merged.*

![Health: conflicts that need your call on top, machine-scanned structural problems below](https://raw.githubusercontent.com/gezi-wen/sage-mem/main/docs/images/audit.png)

*Health — one screen answers "is anything wrong with this library": the **conflict queue on top** (a finite list that needs your decision: which of two contradictory statements is void) and the **audit below** (dangling index entries, missing index entries, broken links and the rest, reported in red by category). "Points to an archived memory" is only a hint — it does not count as a problem, and there is **no one-click fix**: which one to change is your call. The audit only reports and never modifies. Since 2.10.1 it has two size categories: **over-size memories** (40 KB or more counts as a problem; 16–40 KB is only a hint — 2.10.2 raised both lines from 8/16 KB) and an **over-long index** (report only, see [size governance](#size-governance-what-to-do-when-a-memory-grows-too-big)). Since 2.14.0 it adds two more **hints** (neither counts as a problem): **orphaned archive pieces** (the memory a slice came from is gone, or two archived files are byte-identical) and **index slimming proposals** (dangling entries and over-long lines pinned to a line number — whether to change them is your call); it also fills in two categories that used to count as problems without any place to render — **multiple index variants** and **over-size memories**. When there is really something to deal with, the badge gets a **「复制修复提示词」(copy fix prompt)** button next to it (2.6.0): it turns what this screen needs into one prompt in your clipboard — **the audit problems and the pending conflicts are written as two separate sections** (fix these / only advise on those), so you can paste it to the agent and let it work. A receipt appears at the bottom afterwards — it closes itself in 10 seconds, closes as soon as you switch tabs, and you can dismiss it by hand.*

*Lab (2.9.0, sits after Health) — left for experimental items not yet promoted, all off by default. Today it holds **MMR de-duplication**. When one topic takes every injection slot, it subtracts each candidate's similarity to what is already picked before choosing. It only changes **which items are picked** (never the score, never a file, never a pinned baseline memory) and returns candidates as-is when they fit the slots. Why it is off by default: in the offline comparison it never fired (the IDF gate already keeps candidates under 10), and in a stress run with the gate disabled duplication fell only 4.5% while wrong picks rose 24% — it knows "different", not "irrelevant". Read the three notes on that page before turning it on; **if memories seem to go missing, switch it off and restart**. This page also still holds the To-do board switch and the Initial memory card; since 3.6.0 the three reminder cards — Post-write check, Timeline stage reminder and Memory reminder before compaction — moved to the Automation screen (their config keys remain `experimental.*` and their defaults are still off).

![Update notice: a single banner, only when there really is a new version](https://raw.githubusercontent.com/gezi-wen/sage-mem/main/docs/images/update-banner.png)

*Update notice — a single banner appears only when there **really is a new version**, naming the new version and the current one; 「看更新内容」(see what's new) opens a new tab, and "×" just means not this time.*

![Archive candidates: each states "why archiving is suggested", executed only after confirmation](https://raw.githubusercontent.com/gezi-wen/sage-mem/main/docs/images/archive-candidates.png)

*Archive candidates — each states "why archiving is suggested" (idle days vs the threshold for that type); files are touched only after you confirm one by one or select all. Archiving moves a file into `archive/`, it **does not delete**; to actually delete an archived entry, click 「彻底删除」(delete permanently) in the archive view and confirm once more.*

![Timeline (default view): entries sorted newest-first](https://raw.githubusercontent.com/gezi-wen/sage-mem/main/docs/images/starmap-list.png)

*Timeline — **this is what the tab opens on**: a list of entries sorted newest-first, most recently changed at the top. Want the picture? Switch to 「星空」(star map) in the top-right corner.*

![Timeline · star-map view: dark stars are archived memories](https://raw.githubusercontent.com/gezi-wen/sage-mem/main/docs/images/starmap-archive.png)

*After switching to the star-map view — colour maps to type, size to volume, brightness to freshness; dark stars are archived memories, and opening one shows the archive time and reason.*

![Autodream · settings](https://raw.githubusercontent.com/gezi-wen/sage-mem/main/docs/images/autodream-settings.png)

*Autodream · settings — run / settings / history as secondary groups; the five injection parameters laid out in two columns, with both 「当前生效」(currently in effect) and 「重启后」(after restart) written out. Since 2.10.1 this page ends with a **「不参与整理的文件」(files excluded from tidying)** block: you check names from the files that actually exist in the memory directory (no more typing them by hand), and a checked file is never trimmed or compressed by size governance — it is not counted as over the line either; the two built-in names (index / session log) cannot be unchecked, and **a save takes effect only after restarting DSH**.*

![Auto-archive: the second card on the Automation screen — its own run / settings segments, one switch, two modes](https://raw.githubusercontent.com/gezi-wen/sage-mem/main/docs/images/archive-settings.png)

*Auto-archive — it is not the same thing as autodream: archiving is a **deterministic rule** (computed from idle days in the access ledger, no model call), which is why it is its own card. Since 2.5.0 it has a **switch**, and that switch is the only way to turn it off (the old third mode 「关闭」 is gone); the mode is either 「只出报告」(report only) or 「满足条件自动跑」(run when the threshold is hit). The card has its own 「运行 / 设置」 segments, same shape as autodream: the run segment explains what it does and holds the mode, the settings segment holds the three idle thresholds. Turning it off stops the running, not the settings — thresholds and history stay editable. Thresholds take effect on save, no restart needed.*

![Timeline · star-map view](https://raw.githubusercontent.com/gezi-wen/sage-mem/main/docs/starmap.png)

*The star-map view in full — the canvas draws only relations and distribution; the file name of a single memory appears only when you hover over or open that star. Rendering is redrawn on demand; no drawing is initiated while the view is static.*

## Memory File Format

````markdown
---
name: optional short name
description: one sentence saying exactly what this memory is (retrieval depends on it, so write it accurately)
metadata:
  type: user        # user / feedback / project / reference
tags: [project, todo]   # optional, for filtering on the list page (at most 20, 40 characters each)
aliases: [todo, backlog] # optional: an alternative wording that also retrieves it
baseline: true      # optional: injected unconditionally on a new session's first step (limit 8)
baselinePriority: 10 # optional: among several baseline memories, which is injected first (higher = earlier)
---

The memory body.
````

The four memory types:

| Type | What it stores |
|---|---|
| `user` | who the user is |
| `feedback` | guidance on how to work (recommended to carry `**Why:**` and `**How to apply:**` lines, to make the boundaries easy to judge) |
| `project` | work in progress and its state |
| `reference` | pointers to where external information can be found |

Single-file limit 512 KB, **validated on both the read and the write side** (on reading, the size is checked first; if it is over, the file is not read in).

## Retrieval and Injection

Something transparent deserves a clear account of how it selects its material, because that directly determines how many tokens get injected.

**Two-stage retrieval: summary first, then body.** The first stage scores by `description` + file name + `aliases`, taking at most **10 candidates**; the second stage runs **body paragraph retrieval** over those candidates (BM25, with Chinese tokenized as two-character units) and injects the most relevant paragraph. What is compared is a **paragraph**, not a whole file, so one file contributes at most one paragraph, and a long file cannot hog candidate slots through sheer paragraph count.

**What the summary does not cover, the body can find again.** The summary is one precise sentence, at the cost that body details are inherently unretrievable by it; when not a single summary hits, body retrieval takes over as the fallback. Body retrieval only runs when the question is **at least 4 characters** long — a two-character question like `继续` ("continue") fed into body matching hits nothing but the word `继续` itself.

**A different wording hits too:** scoring is **lexical overlap**, not semantic — ask "我有什么待办" ("what todos do I have") while the file says "代办清单" ("todo list") and one differing character means no hit at all. Adding a line `aliases: [待办, todo]` to such a memory covers it.

**What gets injected is the matching paragraph, not the start of the file.** A matching paragraph is labelled `### 项目_部署.md:40-52`, so the model can jump straight to those lines to check the source; a line with that memory's `description` is prepended, saying which memory the passage was cut from. `baseline` memories and files with no body hit are still injected from the start; a single body over the character limit (1500 characters by default) is truncated and marked `…（截断）`.

**Adjacent repeated questions are not injected twice** (only one signature is kept per session), so asking twice in a row does not append it again. Note that this is **not** "the same question is given once for the whole session": ask A → ask B → ask A, and the third one injects again — when recall is requested again, supplying the evidence again is not necessarily a bad thing.

**A single session has a budget cap** (60 KB by default), split into two ledgers: the **body pool** = the total cap − the **status-card reservation** (5%, clamped between 1 and 4 KB). Hitting the top does not mean "not a single character is injected"; the body is simply not injected as before while the gap status card is still sent, telling you what was left out and how to look it up next. **After the context is compacted or cleared, both ledgers and the card signatures reset to zero together**, and injection can happen again.

> ⚠️ **This cap is soft, not a hard gate.** `baseline` memories matched by the question are injected regardless and take no part in the degradation, so the cumulative body over one session **may exceed the body pool** (9.6% overrun was measured in evaluation, all of it from this kind of memory). This is a deliberate tradeoff: the semantics of that kind of memory are "it should be present every session". Do not read it as "a clean cut-off at 60 KB".

**The gap status card speaks only when there really is a gap**: it appears only when there are candidates that were not read, or candidates omitted by the budget, and it states the scope, the count, the best clue and **one action you can take**; when not a single thing matched, it speaks only if you **asked about your own history**, or this task **has a checkpoint** (otherwise the hint would be ignored as noise). A single card is capped at 512 bytes and deduplicated by content signature.

**"This claim no longer holds" becomes a fact you can check in the file (from 2.0.0).** A memory's frontmatter may carry three optional fields: `valid_at` (when the claim starts to hold), `invalid_at` (when it stops counting), and `superseded_by` (which memory holds the current wording). **The injection side reads them**: a memory whose `invalid_at` has passed is no longer injected as body text (reason `expired_source`); an **unresolved contradiction** (an open record with `kind: contradiction`) keeps **both sides** out of the body (`conflict_pending`) until you resolve it on the 「记忆管理 → 冲突」(Memory management → Conflicts) tab. **Write-failure conflicts are not suppressed** (stale version / the file was changed elsewhere / a half-finished merge) — what is on disk is still the current content, and hiding it too would report "this write did not land" as "this memory is untrustworthy".

**Suppression is never silent.** While contradictions are pending, the status card adds a line — "另有 N 条矛盾待裁决，相关记忆本轮未注入正文" (N contradictions are pending; the related memories were not injected this round) — with the concrete count, so a change in the count can send a fresh card, and the panel header carries a permanent badge. **The tools are unaffected**: `search_memory` / `read_memory` still find and read invalid memories, marking them "已失效" and carrying `invalidAt` / `supersededBy` — when you ask about history, the old wording is evidence, not noise. To go back to the old behaviour temporarily, set `SAGE_MEM_VALIDITY=0` (that disables only this filter; the rest of this release stays).

**There is a relevance threshold on the summary side too.** In Chinese, units like "怎么" and "什么" appear in a great many `description`s, so an unrelated "今天天气怎么样" can hit a dozen memories off a single "怎么". The threshold is normalized against **the corpus's own IDF scale**, which brings the candidate count for unrelated questions down to about one seventh; what gets cleared out is mainly the weak summary candidates that should have lost anyway.

The comparison on the offline evaluation set (before and after the threshold): **Recall@5 84.1% → 87.0%, spurious injection (memories injected that are unrelated to the question) 14.1% → 5.6%**.

> ⚠️ **These are measurements, not promises**: what transfers is the **relative improvement**; the absolute level **cannot be extrapolated** to a real memory directory — the summaries of that 30-item corpus were written by hand precisely so as to "be retrievable", whereas real memories' summaries are often written casually or are missing entirely. Method and limitations are in the [evaluation report](https://github.com/gezi-wen/sage-mem/blob/main/docs/1.0.0-eval-report.md).

**Intent detection never suppresses repetition on three kinds of explicit request**: "we settled on A last time, right?" (verification), "we are not using A any more" (correction), "why did we not pick A before" (asking for the basis) must be given the original text; if it cannot be judged, it does not judge, and it does not guess.

### The Model Can Browse Memories Too: Three Tools

The trigger right for retrieval is split in two: half with the plugin (automatic injection — it guesses what you want to see), half with the model (the three tools below — it looks things up on its own, and tidies them too).

| Tool | Purpose |
|---|---|
| `search_memory(query, scope?, limit?, cursor?)` | Compares summaries first, then searches bodies by paragraph; returns candidates, matching passages, line numbers, and **coverage information** (how many files were scanned, how many paragraphs were filtered out for insufficient relevance, whether there is a next page) |
| `read_memory(name, startLine?, startByte?, maxBytes?, revision?)` | Reads the body by line, paginated. Pass the `revision` you last read, and if the content has been changed by someone it returns `revision_changed`, **and does not return the content** — otherwise you would read the wrong thing with stale line numbers |
| `trim_memory(file, heading?, startLine?, endLine?, reason)` | Cuts one stale section out of a memory and archives it to `archive/`, leaving a single pointer line at the original spot. **It writes to disk**, it is **not safe to run concurrently** (two cuts at once would step on each other's revision, so the host queues them), and it **only cuts, never deletes**; `MEMORY.md` / `session-log.md` / protected names are refused, and both the cut segment and the remaining body need ≥ 1 KB |

The first two tools go through **the same** safe read path (file name checks → symlink and reserved-name identity checks → size gate); no separate entrance that bypasses the gate was opened for the tools. `trim_memory` goes through the **single** cut-and-archive write order (lock table → name gate → snapshot → recompute → write the archived file first → revision-guarded write of the main file, see [size governance](#size-governance-what-to-do-when-a-memory-grows-too-big)) — there is no second implementation of it either. They register through the tool service the host provides — that is **not a hard dependency**: when the host does not provide that service, the plugin works as normal, only the status card switches to a "read the memory directory directly" wording.

### Relaying the Baton on Long Tasks: Task Checkpoints

When the host compacts context is not something the plugin controls — so it **does not promise "save before compaction"**. What it can do is: if `<state directory>/tasks/<task id>/WORKING.md` exists, a short handle is appended to the injection, stating the task, the revision and where to read it. **After compaction the ledgers reset to zero and that clears the deduplication along with them**, so the handle reappears — that is the recovery path.

The task id comes from `SAGE_MEM_TASK_ID` (for the same task across sessions), otherwise the session id is used. **Your raw question text is never used to decide which directory to read.** If a "done" item in a checkpoint carries no evidence marker at all (path, command, test result), parsing reports it as such — handover material that is perfectly formatted but factually wrong is still wrong.

## Write Safety

Memories are **files**, so "you are editing" and "the model is changing things" can perfectly well happen at the same time. The default behaviour is **the later write wins and the earlier one quietly disappears** — the worst kind, because you never find out.

sage-mem adds a **version guard** to writes into the memory directory: the current version is noted before writing, and the write requires that the version has not changed. If it has, the write is **explicitly refused** instead of being clobbered — turning "a silent bad result" into "an explicit failure".

The guard has two paths, with **different** coverage, spelled out:

| Who is writing | How it is protected | When refused |
|---|---|---|
| The model changing a memory with the **built-in `write` / `edit`** | The plugin supplies the "current version" in a pre-event, and the host refuses stale overwrites on that basis | The host refuses outright (reporting `FS_STALE_VERSION`). **A refusal on this path leaves no conflict record** — the write gate only supplies the version, it does not perform refusals |
| **The plugin itself** writing (autodream consolidation) | The caller passes the version it read at write time | A pending record `<state directory>/conflicts/<id>.json` is written, keeping **the version on disk** and **the version it wanted to write** — with only one side there is nothing to judge |

- **Conflicts are not merged automatically**; which side to keep is your decision (the record is JSON, open it directly when you need to). Silent retry and silent abandonment both decide on your behalf.
- **From 2.0.0 the injection side does read this queue**: only the **two sides of a `contradiction`** (status `open`) are suppressed; the three write-failure kinds (`stale_version` / `external_change` / `unresolved_merge`) are still injected — what is on disk there is the current content. The resolution entry and the suppression ship together, so there is no longer a state where "suppression is wired but there is no entry point".
- **Resolution lives on the 「记忆管理 → 库健康」(Memory management → Health) tab** (the conflict queue sits at the top of that screen, with a permanent badge in the panel header): you look at both bodies one by one, and the actions are "mark this one invalid", "undo invalidation" and "delete record", with two-step confirmation for the dangerous ones. "Mark invalid" only adds one line `invalid_at` to the memory's frontmatter (optionally plus `superseded_by`) — **the file stays in place, the body does not change by a single byte, and `updated` is not touched**; the write is idempotent (clicking twice does not rewrite), it can be undone, and a failure returns an explicit error while the record stays pending.
- **Conflict records only ever gain fields**: 2.0.0 appends `otherFile` / `decision` / `decidedAt` / `appliedVersion` / `invalidatedFile` at the tail, and the record version stays 1; 1.9.x readers ignore keys they do not know, so no migration is needed in either direction.
- **Manual edits are outside the guard**: editing the file directly takes effect too (delete `invalid_at` and the memory is injected again); the plugin does not police hand edits — that is the tradeoff of file-based memory, see boundary C11.
- **The same conflict is not duplicated**: if a failure matches an unresolved record field for field (same file, both bodies, both versions), no extra copy is appended.
- **The host file sandbox**: autodream runs **outside any session**, so it cannot inherit a session workspace. On a `workspace-write` host the plugin passes a per-call sandbox policy **narrowed to the memory directory** (narrower than the fallback root); on a `read-only` host it passes nothing, the write is still refused, and the run is recorded as a **failure** (not "success, nothing changed").
- Known boundary: **editing memories in a shell does not go through this path**. The write gate guards "memory writes that go through the tools", not "all modifications to files"; redirection and the like inside `pwsh` are not recognized. If it cannot be sure, it does not claim it — so that "cannot see it" is not mistakenly recorded as fact.

### Access Ledger: Three Kinds of "Used" Recorded Separately

`<state directory>/access.json` records three things:

| Field | Meaning |
|---|---|
| `injected` | the plugin **passively** injected this memory |
| `read` | the model **actively** read it |
| `use` | the number of times it was explicitly adopted (self-reported) |

They are recorded separately because the three mean completely different things: **being injected** only says the plugin thought it was relevant, **being actively read** only says the model picked it, and neither means the content was useful, let alone that it was correct. Merge them into one "heat" score and they can never be separated again.

**This ledger is currently used only for diagnostics and the auto-archive threshold; it takes no part in retrieval ranking.** The observation has known blind spots: reading memories in a shell is not recognized, so it is not claimed.

### Freshness and Citation Discipline

Every memory's heading carries its freshness: `（保存于 N 天前）`, and **the frontmatter's `updated:` takes priority, falling back to the file mtime only when it is missing** — a hand-written timestamp is authoritative; filesystem times get changed wholesale by copying / restoring from a backup / checkout.

The reason is: when a stale memory is cited as fact, the act of "citing" itself makes it look more authoritative rather than more suspect. So the injected text also opens with a **citation discipline** section (confirm a path exists before mentioning it, grep before mentioning a function, verify the current code before acting), and it is **a section of its own** — what it constrains is how this batch of content is to be used, and compressing it into one list item makes it easy to skip over together with the content.

**Memories with `baseline: true` are injected unconditionally on the first step of every session**, at most 8 — for memories like "who you are" and "the todo list" that ought to be present at every opening. ⚠️ **"Not subject to paragraph replacement" does not mean the whole file**: it is equally truncated by the single-item character limit (1500 characters by default), **so key content that falls at the tail will not be seen**. baseline suits short summaries; leave the full body for the tools to read. The order among several baseline memories is decided by `baselinePriority` (higher number = earlier, default 0), not by file name.

If the memory directory cannot be read, or permissions are wrong → **it degrades to no injection and writes a log**; it does not fail silently. Broken frontmatter is **handled leniently**: fields that cannot be parsed fall back to defaults (`type` missing is recorded as `reference`), and the file itself is still readable — one wrong line does not make a whole memory disappear.

## Size Governance: What to Do When a Memory Grows Too Big

Memories are files, and files only ever grow — so "too big" needs a way out, and it cannot rely on anyone remembering to take it.

**First, a correction to something the previous version got wrong.** The 2.10.1 notes said injection only reads the first 1500 characters, so whatever is written past that cap is, for your future self, as good as absent. That holds in exactly two cases: `baseline` memories (they never go through paragraph replacement, so they are still read from the start and still cut off at the single-item character limit), and an injection that only hits the summary and never the body. Otherwise the body is injected **in 600-character blocks**, selected by relevance — the relevant passage of a large file is still picked, so **size does not affect what gets matched** (the mechanism is in [Retrieval and Injection](#retrieval-and-injection)).

What size does affect is three other things:

- **Reading the full text means putting all of it into the context.** `read_memory` has no paging, so a large file arrives in one piece.
- **Autodream costs more.** The more over-line entries a run has to read through, the more time and tokens that run spends.
- **Editing gets riskier.** The longer the file, the greater the chance a trim or a compression changes the wrong place or drops a fact that is still in force.

And one more thing that is not a cost but is in itself a signal: **the longer a memory is, the more likely it is an un-tidied pile.**

So the point of the lines is not "letting the tail into the context" — the relevant part of the tail gets in anyway. The point is those three costs, and that signal. 2.10.2 raising them to 16 KB / 40 KB uses the same reasoning: at 8 KB, an ordinary long memory trips the warning on nearly every write, and that is not a hint, it is noise.

**Three lines** (defined in exactly one place, `lib/shared/limits.js`; the UI, the audit and the tools all read that one copy):

| Quantity | Value | Who acts on it |
|---|---|---|
| Warning line | **16 KB** per memory | one line in the write log, one `ℹ` line in the `read_memory` receipt, listed as a hint by the audit |
| Force line | **40 KB** per memory | counts as an audit problem; autodream has to deal with it in that run |
| Index line | `MEMORY.md` **240 characters** per line / **24 KB** whole file | **report only**: the index should be slimmed, but which entry to drop is your decision |

**Two remedies, both leaving a trail**:

- **Segment archiving** (split when it splits) — move one stale section into `archive/<original>-<slice>-<date>.md` and leave **one pointer line with keywords at the original spot** in the main file ("this old content was archived to archive/…"). The archive is not part of retrieval, so those keywords are the only lead back to the details — write them so they can be searched for. The archived file's frontmatter carries `archived_at` / `archived_reason` / `archived_from` / `archived_slice`, so half a year later it still tells you why it was cut and from where. The cut segment and the remaining body each need ≥ 1 KB.
- **Compression** (compress when it does not split) — shorten in place: conclusion first, de-duplicate, drop what has been overturned. The frontmatter gains `compressed_at` / `compressed_reason` / `compressed_from_bytes` automatically (the autodream path has the host add them; when you compress through the file tools yourself there is no interception point, so write that line by hand).

**Three hard rules**:

1. **The index and the session log are out of scope.** `MEMORY.md` is report-only; `session-log.md` is a reserved name served by the "raw read/write" path (4 MB cap), and no size rule nags an append-only log.
2. **The protection list is not touched.** Files checked under 「自动整理 → 设置 → 不参与整理的文件」(Automation → Settings → files excluded from tidying) are skipped by both autodream and `trim_memory`, and **are not counted as over the line either**. The list reuses the existing `reserved` names: once a file is on it, the memory tools refuse to write it (that is what "protected" has always meant), so edit it with the file tools.
3. **Nothing is ever deleted.** Archiving is the strongest thing this feature can do: a cut only moves, and when writing the main file fails the archived copy is renamed for safekeeping (`archive/.retired-*`) — still not deleted.

**Three entry points, one set of rules**: the main agent's `trim_memory` (writes to disk, not concurrency-safe, cut-only-never-delete); autodream's "stage 3.5 — size governance" plus `archive_segment` (unattended; it checks afterwards whether the number of force-line entries actually went down and says so if it did not); and on the human side, the two new audit categories under Health plus the protection block above.

**Explicitly not done**: physical compression (gz/zip — archived files stay `.md`, readable and recoverable), automatic deletion, trimming `session-log.md`, a switchable "not searchable", and making these thresholds a setting.

⚠️ **Two known boundaries**: ① when the main agent compresses with the file tools, the plugin has **no interception point** — compression trails are added automatically only on the autodream path, and the audit cannot verify a hand-written one; ② **cutting the same section twice on the same day reports a name clash (`exists`)** — archive names carry the date, so pick another heading or use compression instead.

## Autodream

The optional memory-consolidation feature (identifier `autodream`): it reads through the memory directory once — merging duplicates, deleting the overturned, fixing the index and broken links, converting relative dates into absolute dates — so that the next session can find its bearings quickly.

**Off by default**; turn it on in the settings page under 「记忆管理 → 自动做梦」(Memory management → Autodream). Three things are each optional:

| Option | Values | Description |
|---|---|---|
| Trigger | Manual only / run automatically when conditions are met | Automatic mode goes through three levels of gating, **checking the cheapest first**: time gate (≥ N hours since last time, one read/write) → session gate (≥ M sessions with updates in between, one directory scan) → lock (against concurrency). A 10-minute scan throttle is sandwiched in between, so that while "the time gate passed but the session gate did not" it does not rescan for nothing every turn |
| Mode of change | Report only / rewrite directly | In "report only" mode **the write tools are simply not attached for the model at all** — it is not constrained by a sentence saying "please do not write", it has no hands |
| Input source | Memory directory only / memory + session records | The latter decompresses session records (zstd) for a targeted keyword search (not a full index: at most the **40** most recent v4 sessions enter the queue, and the first line of every result states how much was actually covered); the cost is that private conversations enter the model context, and the token cost is higher too |

Automatic triggering runs on the plugin's own timer (checks the gates every 30 minutes by default). Consolidation **deliberately does not run through your session** — the tool set is given by the plugin, the step count is capped, and it is not written into your session records.

### Reconciliation: checking old memories against sessions (2.18.0)

When the input source is "memory + session records", consolidation first picks at most 5 memories **most likely to disagree with the present**. Two criteria must both hold:

- **Still being injected recently** (it appeared in your context within the last 7 days) — so it is in service, not a dead file;
- **But the content has not changed for a long time** (the file has not been written for 14+ days) — so the wording may be stale.

"Still in use + long unchanged" is the dangerous combination: new facts cannot get in, while the old statement keeps showing up in every injection. For those 5, the model uses session records to check whether what they say still lines up:

- **It lines up** → do nothing. **All five passing with not a single edit is a normal outcome of that run.**
- **It does not line up** → fix the old wording at its source (not by appending "actually it is not like that")
- **The whole entry is obsolete** → archiving is an option, but a reason is required
- **It is merely missing new progress** → merge into the existing file, do not open a new one

So it may occasionally touch an entry you never asked it to change — **that is reconciliation, not random editing**. This is also the first time the feature can notice "this was recorded wrong / has gone stale"; before this it could only notice "something is missing".

**With "memory directory only" this whole stage disappears** (there are no sessions to check against, and a list without sessions would only make it guess). The list itself carries only file names and day counts, never the body text.

### Session search now states how much it looked at (2.19.0)

The `search_sessions` tool that consolidation holds is a **targeted keyword search**, not a full index. **The first line of every result is the coverage**:

- **How much is reachable**: how many session transcripts it recognises, how many actually entered the queue (**40 is the queue cap**, not "always exactly 40"; nor does entering the queue guarantee being fully read — the first line is the authoritative number), and how many were fully searched / only partly readable / unreadable / not looked at because of the cap / never started because the output budget ran out.
- **Each snippet is at most 500 characters and is centred on the keyword**: for an ordinary hit (the keyword itself no longer than the snippet cap) the match point is always inside the snippet; if the keyword is close to or longer than 500 characters, the window starts at the keyword. The old version cut 500 characters from the start of the line, so a keyword past the window produced a snippet that did not contain it at all.
- **8000 is the character budget for the matching snippets** — not a hard cap on the whole output including that first line.
- **Two axes are reported separately**: *input coverage* (did it look everywhere) and *output truncation* (were the snippets clipped). "Everything was read but each snippet was cut" and "only a few sessions were read" are different things, and `complete` / `truncated` each say one of them.
- **A zero result has two phrasings**: only with complete coverage may it say "searched all N sessions, found nothing"; with incomplete coverage it must say "found nothing among the M sessions it actually read, with … remaining", and state plainly that **this does not mean the sessions do not mention it**.
- **Old formats are reported, not read**: v3 and unversioned session transcripts are counted and appear in the coverage, but this version does not read them (that is left to a separate release).

So reconciliation has one discipline: **with incomplete coverage, "found nothing" must not be used as counter-evidence that a memory is stale or should be archived**; explicit contrary evidence (a session stating another address or another conclusion) is still acted on as before.

### The Consolidation Model Can Be Specified Separately

Consolidation is a background batch job and need not be the same model as the one used for chatting. The settings page under 「高级设置 → 模型」(Advanced settings → Model) lets you pick one from **the model routes currently configured** (the options come from the same catalog as in 「模型选择」/ model selection).

- Once chosen, **only that one is accepted**: if the route does not exist in the host, **it errors before starting work** (it compares only against the host's registered catalog and sends no request at all), so it does not fail halfway through, and it **does not silently fall back to the default model**.
- The panel always shows **which one is actually in effect**; if the route named in the configuration happens to disappear from the catalog, the dropdown still shows it rather than quietly jumping back to the default.
- When the model catalog cannot be obtained (host differences), it degrades to typing `provider` and `model` by hand.

### When the Report Does Not Fit

The consolidation report is written by the model in one go, and a single output has a length cap. **The cap, the retry and the truncated label** all have defined behaviour:

- **The single-output cap is configurable**: Settings → Autodream → Settings → Advanced → "single output cap" (default 32768 tokens, range 1024–131072). For reasoning models the reasoning and the body **share** that budget; when the closing turn spends it all on reasoning, no body is left — raise the cap and run again.
- **Retry when the body is empty**: if an output hits the cap with **no body at all** (reasoning only), one retry asks for "the body directly, do not re-analyse"; up to 2 times, and only then is the report marked truncated. When there is a partial body, the loop asks it to continue from where it stopped (up to 3 rounds).
- **Truncation is stated**: the report's first screen, the consolidation manifest, the machine-readable record and the Settings → Autodream "last run" line all say "report truncated (fragment)" — a half report is never reported as "success". If the closing step produced no text, the report says "the model gave no textual summary" instead of reusing narration from an earlier step.

### Rollback Points

**Whenever this run is a "direct rewrite", a rollback point is created before work starts** (a full snapshot of the top-level `.md` files in the memory directory, each with a sha256), and after the run you can see it in the settings page and roll back to it in one click.

- The rollback point is **bound** to that run: the report carries the runId, the rollback directory has the same name, and the two match up.
- **A rollback can itself be rolled back**: before acting, it first saves "now" once more as a **protection snapshot** (not part of the normal snapshot rotation).
- **Scope is selectable**: restore only the files that run touched, or take the whole directory back to that point in time.
- **No file is deleted at any point**: files that "should not exist" during a rollback are all moved into `archive/`, recoverable by hand; on a name collision it skips and counts, and never overwrites.
- Every rollback leaves a trace: a rollback report is written into the report directory, and a record is appended to the state directory.

### Consolidation Manifest: What Changed and Why

Every consolidation leaves a **manifest** behind, in two forms: the human-readable `memory/autodream/<runId>.md` (embedded in the report) and the machine-readable `.sage-mem/autodream/runs/<runId>/manifest.json`.

It records item by item: **file / operation (create · rewrite · archive) / reason / byte change**, plus a structural audit comparison before and after the run.

**Since 2.4.0 the manifest also lists the facts that were deleted, one by one.** A rewrite or an archive can make a few facts that used to be written down stop existing, and the structural audit (dangling links / formatting / index) **cannot see a lost fact** — every check it runs can be green. So whenever something is removed, the manifest gets a section of its own listing the **exact original lines that no longer exist in the active memories**, with their original line numbers (so you can check them against the snapshot), and a rewrite also states the line-count change. Files taken by the auto-archive policy are listed too. The facts are computed by the host by diffing "the body before the write" against "the body written in" — **not self-reported by the model**: a model can miss things, a diff cannot. One real lesson: on 2026-11-05 a consolidation pass compressed away an entry that was still in effect — 「到期 2027-10-03、不自动续费」— and the run reported "audit 2 problems → 0 problems", all green.

- **`reason` should be filled in.** A `write_memory` without `reason` **will not be refused** — the change takes effect all the same, but the manifest marks it as 「未自述」(not self-described) and attaches what the host can trace (which turn / what operation / byte change). The reason: losing an otherwise correct correction over one missing explanation is the greater cost.
- **`archive_memory`'s `reason` is still required**; without it the action is refused outright, and refused actions get a section of their own, 「未能落地的改动」(changes that could not land), rather than disappearing silently.

### Three Safety Nets

1. **The safety boundary is in the tool set, not in the prompt** — during autodream the host gives the model only read-only tools, and only rewrite mode adds the rewriting tools; and **there is no "delete" capability at all** — archiving moves a file into `archive/`, recoverable by hand.
2. **A rollback point is created automatically before rewriting**, under `<parent of the memory directory>/.sage-mem/autodream/snapshots/<runId>/`, keeping the most recent N. The reason: the memory directory is **not under any version control** and deletion has no recycle bin, so "rollback-ability" has to be built by hand.
3. **An audit runs automatically at the end** — dangling index entries, missing index entries, `type` disagreeing with the file name prefix, CRLF, broken wikilinks, "space + #" swallowed as a YAML comment inside frontmatter, missing frontmatter, temporary files left behind by an interrupted archive, plus "unreadable" as a category of its own, and the result and the before/after comparison are written into the report. Since 2.14.0 it also reports **orphaned archive pieces** (the memory a slice came from is gone, or two archived files are identical) and **index slimming proposals** (dangling entries and over-long lines pinned to a line number) — same rule: report only, never counted as problems. It **only reports, it does not change**. The index `MEMORY.md` is a list, not a memory, so it takes part in **neither** the "type vs prefix" check nor the "missing frontmatter" check (since 1.9.1).

### Rename Note

This feature was originally called "dream" (identifier `dream`) and has been called **autodream** since 0.7.0. Old data is not dropped: the old configuration `.sage-mem/dream.json` is read out and migrated to `.sage-mem/autodream.json` (**the old file is left untouched**), old reports under `memory/dream/` are still listed in the panel and marked 「旧版」(legacy), and old snapshots can still be rolled back to.

## Migrating from Claude Code

If you have already raised an agent in Claude Code (CC), sage-mem is part of a "CC → DSH" migration path. **Our own memories were migrated exactly this way** — at the time the memories on both sides were already Markdown files, so they could simply be copied over.

The two things are moved **differently**, spelled out:

| What | From | To | How |
|---|---|---|---|
| **Persona** | CC's `CLAUDE.md` | DSH's `AGENTS.md` | Both are plain text loaded natively by DSH; copy the content as-is |
| **Memories** | cross-session material accumulated in CC | sage-mem's `memory/` directory | One `.md` per memory, with frontmatter, filed under the four types `user` / `feedback` / `project` / `reference` |

⚠️ **The premise is that the shape matches.** The four-type division and the frontmatter are sage-mem's own conventions: if your memories in CC were already "one Markdown file per memory + frontmatter" (which is what ours were at the time), just copy them over; **if they were not** (if they were all piled into a single `CLAUDE.md`, say), you need to organize them first — and that job can perfectly well be handed to an agent: have it read the old material and lay it out as files under the four types.

## Memory Reminder Before Compaction (2.17.0)

Late in a session the host condenses earlier turns into a summary — and the details it drops are gone for good. This switch makes sage-mem drop a reminder **before** that happens, so the model can write down what deserves to survive while it still remembers.

Where: Settings → Memory management → Automation → "Memory reminder before compaction". **Off by default.**

### The trigger is computed, not guessed

The host exposes no "about to compact" event, but its criterion is public — and the plugin uses the **same metering service**:

```
trigger = min( window × thresholdRatio , window − headroomTokens )
```

The window comes from `ctx.tokenMeter.contextPressure()` (when `session.requestContext()` proves it is for the same route as this step, its matching capacity wins); **no output reservation is subtracted**. `thresholdRatio` and `headroomTokens` come from the active agent preset's compaction-basic configuration (in DSH 0.4.1-alpha.1 it lives in an isolated group, so it is read through the active preset definition exposed by `agentPresets`; older hosts fall back to `ctx.compaction.config`), with engine defaults of 32768 / 0.9 when unset. `modelPolicies` match provider/model by strict equality and override only the `thresholdRatio` / `headroomTokens` used here; a model-switch step prices the newly selected route.

For example: window `1048576`, defaults `0.9 / 32768` → `min(floor(1048576 × 0.9), 1048576 − 32768) = 943718` = **90.0%** (`943718 / 1048576`). So a lead of 8 reminds at **82%** — the same trigger as the auto-compaction engine in DSH 0.4.1-alpha.1, rather than two competing estimates.

### Lead time

Default **8** (percentage points), configurable 3–20. The default trigger is 90% of the window, so a lead of 8 reminds at 82%; on smaller windows the headroom dominates (for a 100,000 window: 100,000 − 32,768 = 67,232, 67.2%), which is why the setting is "how many points early" rather than "remind at some absolute percentage" — the latter necessarily drifts once you switch models or windows.

### It only reminds, it never writes

What to keep, and whether to keep anything, stays the model's call. The reminder says plainly that it can be ignored; if compaction happens on the very same step, the wording changes ("the details are already gone; if you cannot recall them, do not invent them").

Each tier fires once per session and re-arms after a compaction; **subagent sessions are skipped** (their writes would pollute the main memory, and they rarely outlive the turn).

**Cost**: when off it does nothing at all — it does not even measure the context. When on, each step reads a switch and a window projection (cheap); only after the cheap gate that follows the trigger line (half the window by default) does it take one precise measurement (on the same waterfall as the compaction engine, where the cache is already warm). **It cannot make the model comply** — it is a reminder, not a guarantee.

## Timeline Stage Reminder (3.5.2)

When a stage is marked done in the official Timeline plugin, sage-mem gives the main agent one very short line:

> 【阶段完成】有值得记进长期记忆的吗？有就记。

Where: Settings → Memory management → Automation → "Timeline stage reminder". **Off by default; takes effect immediately. Requires the official Timeline plugin** — without it installed and enabled, turning the switch on does nothing.

- Only a completed leaf in a successful `timeline_tasks` update counts (`status: 'done'`, or a full `done` count when no status is given). Retitling, notes, partial progress and failed tool calls do not trigger; one tool call produces at most one note, and subagents are skipped.
- The model reads it on the next step — no extra turn and nothing after the final report. It only reminds, it never writes; what to keep is the main agent's call.
- While off it adds only one cheap read and does nothing else; older hosts without `agent.inject` are skipped silently.

## Post-write Check (since 3.2.0)

Right after the model writes a memory through write/edit, sage-mem re-reads it from disk: whether frontmatter parses, whether type/description are missing, suspicious YAML, size hints, near-duplicates and a missing index entry. Clear-cut findings appear once as an independent `sage-mem:hygiene` context on the next step and are recorded in `hygiene.json` under the state directory.

Where: Settings → Memory management → Automation → "Post-write check". **Off by default; takes effect immediately.** It never edits memory bodies, merges or deletes; a missing index entry only appends one line to `MEMORY.md`, and while off it writes nothing, shows nothing and touches no index. Near-duplicate hints use high-confidence literal evidence only, with no fuzzy scoring.

## To-do Board (experimental · since 2.11.1; wrapped up in 2.15.0)

`project_session-state.md` in the memory directory has always been a to-do list you keep for yourself: injected into every session, but you still have to open the file to see what is left. 2.11.1 puts it in the **right sidebar**: Settings → Memory management → Lab → enable "To-do board", and the sidebar's Start page gains a card that opens a tab.

- **Ticking = moving**: a finished item is removed from its group and appended to the "Done, pending deletion" block (created at the end of the file on first use); un-ticking moves it back to the end of its original group. "Clear all" is what actually deletes rows.
- **Edit it**: add an item at the end of a group, edit one in place, undo / redo **3–5 steps** (5 by default).
- **See only what is open**: the default filter is "Open" (legacy `- [x]` lines appear under "All"; the pending-deletion block always shows, since it is a queue). Each group remembers whether it was expanded.
- **Wrap-up has a button**: **"Move to log"** on the pending-deletion block appends the rows to `session-log.md` and removes them from the list — log first, list second, verbatim text, already-logged rows skipped, **not undoable**.
- **See work owed elsewhere**: the 未完成 (open-work) section of `tasks/*/WORKING.md` is aggregated into a **read-only** block (never merged back).
- **The file is still the only truth**: the board does line-level surgery only; edit the file with any tool and the board follows within 4 seconds.
- **Hot**: flipping the switch takes effect immediately, no restart (unlike MMR).
- **Off by default**; no drag-and-drop ordering. Details in `docs/todo-board.md`.

## Initial memory: scaffold the library with an agent (2.12.0; moved to Lab in 2.12.1)

A freshly installed library is empty, and the agent has no idea how your memories should start — it either writes a diary or writes nothing at all.

The **Initial memory** card at the top of Settings → Memory management → **Lab** holds a prompt you can execute directly: **copy** it (or **download the .md**), paste it to the agent in the conversation. It first looks at what your library already contains, then creates the `MEMORY.md` index, the `session-log.md` log and three starter memories (memory discipline / library layout / wrap-up routine).

![Initial memory: copy this prompt to the agent and it scaffolds the library around what you already have](https://raw.githubusercontent.com/gezi-wen/sage-mem/main/docs/images/initial-guide.png)

- **The plugin writes no file at all**: the card only hands over text, and the agent does the writing — so "will this overwrite the memories I already have" simply cannot happen, and the prompt itself tells the agent to only add to existing files and to ask when unsure.
- The prompt only says what to do this time; the mechanics (frontmatter, the four prefixes, retrieval and injection) live in the bundled skill `skills/sage-mem/SKILL.md` and are not repeated.
- It starts expanded on an empty library and collapsed on a full one; copying pops a reminder — the next step is yours.
- Why this is not an install-time generator: see `docs/decisions.md` D46.

## External access: let other agents read a copy (2.25.0)

You probably run other agents on this machine (Claude Code, Cursor, Codex, Cline and friends). They cannot see your memories, so every session starts with you re-explaining the background. This release ships the **read side**: whitelisted memories are incrementally exported into a copy under `<state dir>/mirror/`, and a **read-only** endpoint hands that copy out. Your library itself is never touched by them - they read the copy, and the copy can be rebuilt at any time.

It is **off** by default. Once enabled, point your local MCP config at `http://127.0.0.1:7461/mcp` (port configurable) - no token needed:

```json
{
  "mcpServers": {
    "sage-mem": { "url": "http://127.0.0.1:7461/mcp" }
  }
}
```

It exposes three tools: `memory_search` (keyword search over the copy), `memory_read` (read one entry in full), `memory_list` (what is in there). The endpoint binds to `127.0.0.1` only, returns no absolute paths, and has **no write tool at all**.

### Whitelist: project and reference only, by default

The exposed surface starts at its smallest setting: **`project_*` and `reference_*` only**. `user_*` (about you) and `feedback_*` (how I should work) stay private. Four granularities stack: prefix groups, `frontmatter.tags`, forced per-file include, forced per-file exclude. **The order is exclude > include > prefix > tag**, so unchecking one row in the panel wins over an enabled prefix group.

Export is incremental and self-healing: unchanged content is not rewritten, entries that leave the whitelist or disappear from the library are deleted from the copy, and a copy that some outside process mangled is overwritten on the next round. The copy has its own `MEMORY.md` that is **regenerated** rather than copied from your index - the real index lists the names of files you are not sharing. When the library cannot be read (disk offline, no permission, directory missing) the copy is left **byte for byte untouched** and the failure is reported, so one failed scan is never mistaken for an empty library.

Triggering is a 45 second poll plus a 10 second debounce on directory events, so the semantics are **eventual consistency**: an edit shows up in the copy after 10 to 55 seconds. The switch, the whitelist and the port are read on every round - changes take effect immediately, no restart.

| Setting | Default | Description |
|---|---|---|
| `external.enabled` | `0` (off) | Master switch. While off there is no watcher, no timer and no open port |
| `external.prefixes` | `["project_", "reference_"]` | Whole prefix groups; the panel shows four chips (`project_` / `reference_` / `user_` / `feedback_`) |
| `external.tags` | `[]` | Expose by `frontmatter.tags`; empty means no tag-based exposure |
| `external.port` | `7461` (1024-65535) | Read-only endpoint port, bound to `127.0.0.1`. If it is taken the endpoint reports why instead of drifting to another port |

### Integration snippet: tell other agents when to look things up

MCP is **client-driven**: an endpoint has no way at all to push memory into someone else's context, it can only answer when it is called. So the discipline of "when to look" has to be pasted into that agent's own rules file. The External access page has a **Copy integration snippet** button (since 2.31.0) that copies a ready-made block to the clipboard, through the same fallback path as "copy fix prompt" - so it also works over plain http on a LAN, where there is no secure context.

Paste it into `CLAUDE.md`, `AGENTS.md` or `.cursorrules`. The block states the endpoint URL, the four tools it offers, and **when to use them**: `memory_list` before starting work, `memory_search` when a proper noun comes up, `memory_submit` once a conclusion settles - plus the rule "if the library does not have it, say so; never invent content from a filename".

The `instructions` the endpoint returns on `initialize` now carries the same three rules (they are read on every connection). Those two are the **only** passive channels available - beyond them, whether to read at all is still the other model's call.

**Out of scope on purpose**: the write side (an `intake/` area and a merger for incoming submissions) belongs to 2.26.0; there is no per-agent tiered permission model (ACLs are useless under one OS user, so visibility replaces permissions); there is no endpoint auth and no cross-machine access - use an SSH port forward if you need that.

## Incoming submissions: other agents can submit, only you let them in (2.26.0)

The read side solved "they cannot see your memories"; this release solves the other direction: **how what they want to tell you gets in**. The answer is a queue, and you approve it entry by entry.

The endpoint gains one tool, `memory_submit` (the only write entry point it has). It does **not** write your library: the submission lands in `<state dir>/intake/agents/<source>/pending/` and shows up in the **Incoming submissions** card on the External access page. It is **off** by default: with `external.acceptSubmissions = 0` submissions are rejected outright - "can read the copy" and "can put things in" are two separate switches.

```jsonc
// roughly what they send to memory_submit
{ "kind": "new", "source": "claude-code",
  "name": "project_tile-cache", "description": "Tile cache hit-rate findings",
  "type": "project", "tags": ["tiles"], "body": "...markdown..." }
```

Two kinds: `kind=new` is a complete new memory (`type` is limited to `project` / `reference`); `kind=patch` is an edit suggestion for an existing entry. Malformed submissions are rejected **at the entry point** and never reach the queue.

### Only a new entry can be approved into the library

Each pending item carries a proposal in one of four states: **approvable** (a new name), **name conflict** (the library already has that name; reject it or ask for a rename), **needs a human** (an edit suggestion - you get a snippet to copy over), **not applicable** (a suggestion pointing at a memory that does not exist). Approval is an **exclusive create**: if the name is taken it reports a conflict and overwrites nothing.

`kind=patch` **never writes the library automatically** - a half-finished patch would destroy the target file. The panel offers a "Copy suggestion" button that copies just the "suggested" section, not the whole patch.

Rejecting **does not delete**: the original stays in `intake/agents/<source>/rejected/`, and the reason goes into the report and the audit log (`intake/audit.jsonl`, one line each).

| Setting | Default | Description |
|---|---|---|
| `external.acceptSubmissions` | `0` (off) | Whether submissions are accepted. While off `memory_submit` is rejected; anything already queued can still be reviewed |
| Submission size | body <= 32 KB / whole item <= 64 KB | Larger is rejected at the entry point; the body may not carry its own frontmatter |
| Allowed types | `project` / `reference` | Other agents cannot write `user_*` or `feedback_*` - those are about you, only the main session writes them |
| After a rejection | original kept in `rejected/` | Never deleted; an approved original is removed, but its full text is already in the report |

**Out of scope on purpose**: model-driven auto-merging, automatic rename deduplication, bulk approval (clicking one at a time is the physical guarantee behind "approve first, write later"); `intake/devices/` (cross-device) belongs to 4.0.0.

## Cross-device check: see clearly before touching anything (2.27.0)

`memory_sync_check` runs a **read-only** three-way comparison: the remote memory directory's sha256 manifest against your local manifest and the **last sync baseline**.

It tells these apart - **only "one side changed, the other did not" is safe to carry over**:

| Class | Meaning |
|---|---|
| remote changed only / local changed only | the other side is untouched, safe to move |
| **both sides changed** ⚠️ | which one wins is a human decision; the tool will not pick |
| remote new / local new | an entry that exists on one side only |
| remote deleted / local deleted | safe only if the other side did not change it |
| **one deleted, one changed** ⚠️ | likewise a human decision |

**This release writes nothing**: no moving, no merging, no overwriting. It only answers "what differs".

Configure it in `settings.json`, or pass the values per call:

```json
{ "sync": { "host": "my-remote-host", "remotePath": "/home/you/memory" } }
```

The remote side runs a single `find … -exec sha256sum {} +`; transport uses the ssh you already have - no new resident process.

The **baseline** lives in `<state root>/sync/base.json`, **local only, never synced**. Without it you can only compare two sides blindly, which cannot tell "I changed it" from "it was always different". Once the differences are handled, run with `updateBase: true` to record the current state as the new baseline.

## Cross-device pull: fetch it in one ssh round trip (2.28.0)

`memory_sync_pull` moves files where **one side changed and the other did not** into the local main library. It **defaults to a dry run** - omit `apply` and nothing is touched:

```
memory_sync_pull({})               // dry run: report only, no content fetched, no writes, baseline untouched
memory_sync_pull({ apply: true })  // execute
```

| Class | What happens |
|---|---|
| remote new | created, plus one index line |
| remote changed only | local original **backed up first**, then overwritten under a version guard |
| both changed / both added with different content / locally deleted but remotely changed | **nothing is overwritten**: both bodies go into one conflict record, the remote body is kept in `<state root>/sync/incoming/` |
| local new / remote deleted / local deleted / inconsistent | reported only - **deletion is never automated** |

Three hard limits:

- **At most 50 files per run.** When the local library is nearly empty every remote file classifies as "remote new", which amounts to a first full migration - use `scp -r` explicitly for that.
- **Conflict items never advance the baseline.** Otherwise the next check would classify them as "local changed only" and the difference would become invisible. The cost is that the same conflict keeps being reported; the queue does not grow a duplicate (deduplicated by "is this the same conflict").
- **Pulled files get a fresh mtime.** They just arrived from the other machine, so counting them as fresh is fair.

Remote bodies are fetched in **a single ssh call** (`length line + raw bytes`, split by byte count), not one round trip per file - on a slow link that is the difference between "usable" and "timed out". Remote paths starting with `~` work as written.

## Cross-device push: send what changed locally (3.0.0)

`memory_sync_push` is the mirror image of pull: it pushes files where **the local side changed and the remote did not**. It **defaults to a dry run** as well:

```
memory_sync_push({})                              // dry run: report only, not a single byte sent
memory_sync_push({ confirm: true, apply: true })  // the first push to this device
memory_sync_push({ apply: true })                 // afterwards no confirmation needed
```

| Class | What happens |
|---|---|
| local new | **exclusive create** on the remote - a name collision turns into a conflict instead of an overwrite |
| local changed only | the remote's current revision is re-checked, the old file is backed up to `<state root>/backup/<ts>/` on the remote, then overwritten |
| both changed / both added with different content | **not a single byte is written remotely**; both bodies go into one conflict record |
| remote new / remote changed / any deletion | left alone - remote-side changes belong to pull, and **deletion is never automated in either direction** |

Three gates stand in front of every write: a `.sage-mem/` state root **next to** the remote memory directory (that is what sage-mem creates, not just any markdown folder), an `instance.json` inside it whose `deviceId` can be read, and **this device being confirmed**. The first push (or a remote that was reinstalled or swapped libraries) must pass `confirm: true` explicitly; the confirmation lives in the **local** `<state root>/sync/push-baseline.json` and is never written to the remote - writing to the remote is exactly what that gate exists to prevent.

The whole batch goes over a single ssh call (`STAGE n` + interleaved headers/bodies + `COMMIT`), bodies on stdin, the script on the command line. The remote stages everything into `incoming/` and verifies each sha256 first; only after `COMMIT` does it touch the memory directory - a dropped connection means nothing landed.

**Since 3.1.9 (unreleased)**: every push gets its own remote staging slot `$SD/incoming/<runId>` (exclusive `mkdir`; a colliding runId fails with `FATAL run_exists`; the shared `incoming/*` sweep is gone) and backups go to `$SD/backup/<runId>-<TS>`. Leftover staging debris is handled by the `memory_sync_cleanup` tool - dry-run by default (manifest only); `apply:true` requires the `expectedDeviceId` from the dry-run manifest, removes only `*.tmp` / `.plan` then rmdirs, and keeps any directory that holds anything else.

## Cross-device differences: arbitration (3.0.0)

When pull or push finds "both sides changed", neither picks a winner - it leaves a record instead. Those records now have one home: **External access -> Cross-device differences** (only cross-device origins are listed; conflicts created by autodream stay under "Library health -> Conflict queue", the two are never mixed).

Each record shows which remote, which file, and a **line-by-line comparison** (single column, line granularity, 3 lines of context around each block; above 2000 lines on either side no diff is attempted and it tells you to read the file directly). Three actions:

| Action | What gets written | Baseline |
|---|---|---|
| Keep local | the local version is pushed to the remote (backup first; a mismatched remote revision is refused) | advanced to the local version |
| Keep remote | the remote version is written locally (under a version guard) | advanced to the remote version |
| Merge by hand | **nothing at all**, the record is just marked resolved | untouched |

`Keep local` / `Keep remote` both overwrite a real file, so both ask for confirmation. If arbitration fails (the remote moved again, the write is refused) the record stays open and the baseline does not move - the next check still reports it instead of pretending it is fixed.

## Cross-device panel: three steps in one card (3.1.0)

`memory_sync_check` / `memory_sync_pull` / `memory_sync_push` used to be callable only from the conversation. One card under **External access -> Cross-device sync** now wraps all three:

- **Host**: type an SSH alias, or hit "see which devices exist" and pick one from Tailscale. That step is **candidate listing only, never authentication** - seeing a peer proves it passed an ACL, not that the machine is yours; what actually gates writes is the three gates described above.
- **Remote memory directory**: fill it once, **saved on blur** (no save button).
- **Three buttons**: check (read-only) - pull - push. Both pull and push **preview first**, so you see the plan and the byte count before hitting "execute", which then asks for confirmation (both directions overwrite real files).
- **The first push gets one extra step**: confirm the remote's identity, then "confirm and push". Once only - unless the remote was reinstalled and the library changed.

No Tailscale installed, not logged in, or an empty peer list - all of that just means no candidates; the host stays typeable and **nothing depends on it**. The last run's result (the raw markdown) stays in the card; it is more honest than any progress bar.

![Cross-device sync: host and remote directory on top, check / pull / push each previewing first; the awaiting-arbitration differences below](https://raw.githubusercontent.com/gezi-wen/sage-mem/main/docs/images/sync-arbitration.png)

## Configuration Reference

### Environment Variables

| Variable | Default | Description |
|---|---|---|
| `SAGE_MEM_DIR` | `~/.sage-mem/memory` | memory directory |
| `SAGE_MEM_STATE_DIR` | `<parent of the memory directory>/.sage-mem` | state directory (configuration, ledger, locks, conflict queue, rollback points) |
| `SAGE_MEM_MAX_SESSION_BYTES` | `61440` (60 KiB, 4096–524288) | total injection cap per session |
| `SAGE_MEM_MAX_RESULTS` | `10` (1–30) | cap on the number of candidate items injected per turn |
| `SAGE_MEM_MAX_CHARS` | `1500` (200–20000) | character cap for a single memory's injection |
| `SAGE_MEM_MAX_BASELINE` | `8` (1–50) | number of `baseline` slots |
| `SAGE_MEM_STALE_DAYS` | `1` (0–365) | threshold for marking a heading 「保存于 N 天前」(saved N days ago); 0 = mark every one |
| `SAGE_MEM_TASK_ID` | empty | scope of task checkpoints; empty falls back to the session id |
| `SAGE_MEM_DEBUG` | off | debug logging; when on, the panel's **工具 ▾ → 注入调试** shows the last 8 injection attempts (read-only, never written to disk; it also lists any memory kept out of the body by an expired `invalid_at` or an unresolved contradiction, with the reason and the conflict id) |
| `SAGE_MEM_VALIDITY` | on | master switch for invalidity filtering and contradiction suppression. **Only `0` / `false` / `off` turn it off** (empty or misspelled values count as on); off restores the 1.9.x injection behaviour |
| `SAGE_MEM_EXTERNAL` | `0` (off) | external access (read side) master switch: `1` exports the copy and opens the read-only endpoint |
| `SAGE_MEM_EXTERNAL_PORT` | `7461` (1024-65535) | read-only MCP endpoint port, bound to `127.0.0.1` |
| `SAGE_MEM_EXTERNAL_SUBMIT` | `0` (off) | whether submissions are accepted (`memory_submit`); a separate switch from the one above |

Value semantics: **out-of-range values are clamped to the boundary, illegal values (including pure whitespace) fall back to the default.**

**Scope of the state root, and migration (spelled out since 2.1.13).** `SAGE_MEM_STATE_DIR` is the **single** state root: settings, autodream configuration and reports, the lock table, the access ledger, the conflict queue, task checkpoints, rollback snapshots and its index all live under it, and every module (including the autodream engine and the lock table) resolves it from the same value instead of re-deriving `<parent of the memory directory>/.sage-mem`. **Changing the state root does not migrate old data**: the new root wins, the old `.sage-mem` is left untouched but no longer read, and startup prints one line naming what is still in the old root. Move it by hand if you want to keep it.

### What the Settings Page Can Change

The panel can change the five caps above (written to `<state directory>/settings.json`, precedence **settings page > environment variable > built-in default**), as well as reserved names (file names that are protected and that the settings page may not write or delete, written to `<state directory>/reserved.json`). **Some items take effect only after restarting DSH**, and the panel writes out both the value in effect now and the value after restart.

Since 2.10.1 the reserved names have a second role — **files excluded from tidying** (Automation → Settings): you check names from the files that actually exist in the memory directory, and a checked file is never trimmed or compressed by size governance and **is not counted as over the line either**. The two built-in names (index / session log) cannot be unchecked; **a save takes effect only after restarting DSH** (the list is read into memory when DSH starts).

### Files in the State Directory

| File | Purpose |
|---|---|
| `access.json` | access ledger (`injected` / `read` / `readRev`) |
| `conflicts/<id>.json` | pending conflicts: a failed write, or a pair of contradictions awaiting resolution |
| `tasks/<task id>/WORKING.md` | task checkpoints |
| `settings.json` / `reserved.json` / `locked.json` | settings, reserved names, locks |
| `autodream.json`, `autodream/` | autodream configuration, snapshots, run records |
| `dream.json` | the legacy name, read once only during migration |

Apart from `access.json`, `conflicts/` and `tasks/`, the rest is internal implementation state, and its **format may change in minor versions**; do not depend on it.

## Stability and Versioning Policy

**1.0.0 is this project's stability line.** From this version on, "what you can rely on" is no longer a piece of self-assessment but **a list that can be refuted by a machine**:

- **[Frozen contract](https://github.com/gezi-wen/sage-mem/blob/main/docs/1.0.0-contract.md)** — the public surface is characterized item by item, with only four wordings: **guaranteed** (backed by an assertion; regressions go red) / **best-effort** (designed that way with empirical basis, but with no regression assertion that would go red) / **explicitly cannot do** (a capability boundary, a tradeoff rather than a defect) / **unverified** (we do not know).
- **Every "guaranteed" item can point to one concrete assertion** (one entry in some test suite), and `test/contract-binding-test.mjs` checks on every `npm test` that "this assertion really ran". A commitment that cannot point to an assertion can only be marked "best-effort" or "unverified".
- The **[capability boundaries table](https://github.com/gezi-wen/sage-mem/blob/main/docs/1.0.0-boundaries.md)** is **cross-referenced line by line** with the contract, and `test/doc-consistency-test.mjs` checks that both sides characterize things the same way.

**How version numbers go up** (semantic versioning):

| Change | Version |
|---|---|
| Changing any item marked "guaranteed" in the contract, changing a tool name or a required parameter, dropping read compatibility with the old ledger format, changing an injection section name | **major** |
| Changing wording, changing ordering details, changing internal state file formats, changing the panel, adding a new environment variable, changing performance | minor / patch |

**Upgrading from 0.9.x to 1.0.0**: **there are no breaking changes** — not one of the tool names, parameters, environment variable names and defaults, injection section names, or ledger format changed. The only **behaviour change** is: an integer environment variable filled with **pure whitespace** now falls back to the default (previously it was treated as 0 and clamped to the lower bound). The item-by-item list is in the 1.0.0 section of the [CHANGELOG](https://github.com/gezi-wen/sage-mem/blob/main/CHANGELOG.md).

**Review material** (for those who want to dig in):

| File | Content |
|---|---|
| [1.0.0-contract.md](https://github.com/gezi-wen/sage-mem/blob/main/docs/1.0.0-contract.md) | public commitments characterized item by item + the assertion each guarantee points to |
| [1.0.0-boundaries.md](https://github.com/gezi-wen/sage-mem/blob/main/docs/1.0.0-boundaries.md) | 38 capabilities characterized item by item (with basis and means of verification) |
| [1.0.0-eval-report.md](https://github.com/gezi-wen/sage-mem/blob/main/docs/1.0.0-eval-report.md) | quantified results for retrieval quality and budget, and what these numbers **cannot** measure |
| [review-findings.md](https://github.com/gezi-wen/sage-mem/blob/main/docs/review-findings.md) | the permanent ledger of what external review found: each finding, its disposition, and **which assertion watches over it** |
| [release-checklist.md](https://github.com/gezi-wen/sage-mem/blob/main/docs/release-checklist.md) | release discipline (the four sanitization checks, evaluation exit codes, probes, the four anchors) |

## Permissions and Privacy

sage-mem does three things only, all of them on your own machine:

| What it does | Concrete scope |
|---|---|
| **Reading memories** | reads only the top-level `*.md` under `SAGE_MEM_DIR` (default `~/.sage-mem/memory`), 512 KB per file |
| **Writing memories** | writes to the same directory through the model's file tools or the settings page; reserved names such as `MEMORY.md` and `session-log.md` are protected and the settings page cannot touch them. Since 2.10.1 there is one more kind of write: segment archiving moves a stale section into `archive/` and leaves a single pointer line in the main file (**move only, never delete**) |
| **Injection** | hands the selected memories to the model as context (at most 10 relevant + 8 `baseline`, 60 KB cumulative per session — ⚠️ this cap is **soft**, see [Retrieval and Injection](#retrieval-and-injection)) |

**What it does not do**: it opens no port, starts no long-running process, and needs no API key; it **does not capture every event** (whether to store is judged by the model according to rules; it is not "everything you say gets recorded").

**Two places where it goes out to the network / reads beyond its bounds, spelled out**:

1. **Version check**: opening the 「记忆管理」(Memory management) page silently makes one request to
   `https://api.github.com/repos/gezi-wen/sage-mem/releases/latest` (10-second timeout; any failure is reported nowhere).
   The request carries only the plugin's own `User-Agent`; **it contains no memory content, file path or usage statistics**. When `GITHUB_TOKEN` / `GH_TOKEN` is present in the environment it is attached (raising GitHub's unauthenticated 60/hour to 5000). This is the **only** network request.
2. **Session records**: when "autodream"'s input source is set to "memory + session records", it additionally **reads** the session records under `$DSH_HOME/sessions` for targeted search — that decompresses your raw conversation text (including private content) and sends it into the model context. **Off by default**.

**The only feature that calls a model is "autodream", and it is off by default.** Its model follows the current session's default model by default, and can also be specified separately in the settings page — once specified, only that one is accepted, with no silent fallback.

Your memories are the files in that directory, openable at any time for confirmation — which is also why file-based was chosen.

**Trust boundary for the memory directory.** Anyone who can write the memory directory can change what gets injected into the model — that is **inside** the trust model, not a vulnerability in the plugin. The read path rejects symlinks, reserved-name aliases and files over 512 KB at check time, and re-verifies file identity when reading (a file swapped in after the check is refused instead of injected); it cannot defend against a writer who is already allowed to modify your memories. Keep the directory's permissions to your own account.

## Compatibility

sage-mem is a pure DSH plugin and declares its host requirement through **`engines.dsh`** in `package.json`: `>=0.1.2-rc.1` — **a one-sided open interval with no upper bound**, so no future DSH version will be blocked by this declaration. `engines.node` requires `>= 18`.

**Verified on DSH Go (the Android client).** After installing from the in-app plugin market, the settings section and sidebar panel render normally and the `sidebar.panellist` island opens; the memory directory keeps sage-mem's default `~/.sage-mem/memory`, no extra adaptation needed. 2.1.1 fixes the invisible primary-button label on the phone host (foreground token fallback).

Version-by-version compatibility record (**historical list, not a declaration** — since 2.17.1 `package.json` no longer carries `dsh.compatibility`: hosts after 0.2.1-alpha.4 only read `engines.dsh`, so a row in this table cannot make the plugin compatible; adding one only makes people believe "one row = one verified run"):

| DSH version | Status |
| --- | --- |
| 0.1.2-rc.1 | compatible |
| 0.1.3-alpha.1 | compatible |
| 0.1.3-alpha.2 | compatible |
| 0.1.5-rc.1 | compatible |
| 0.1.6-alpha.1 | compatible |
| 0.1.6-alpha.2 | compatible |
| 0.1.7-rc.1 | compatible |
| 0.1.7-rc.2 | compatible |
| 0.2.0-rc.1 | compatible |
| 0.2.0-rc.2 | compatible |
| 0.2.1-rc.1 | compatible |
| 0.2.1-rc.3 | compatible |
| 0.2.1-rc.4 | compatible |
| 0.2.1-rc.5 | compatible |

**How to read `compatible`.** It means this plugin's codec and manifest contract has been checked against that host generation (code-level comparison plus the unit/contract suite), **not** that an end-to-end probe was run on that exact host build. The table is a declaration; how each claim was checked is summarized here. Real-host probes so far: `headless` (2026-10-15), `web` (2026-10-16), `web` on **0.2.1-rc.3** for the 2.0.0 release (2026-10-27: client activation, conflict panel arbitration, injection suppression, rollback to 1.9.2 — 23/23 checks), and the **DSH Go mobile engine on 0.2.1-rc.4** (2026-10-31: installed from the in-app plugin market, sidebar panel and settings section rendered by the app, `sidebar.panellist` island opened); `0.2.1-rc.5` was checked on a local web instance the same day (composed config, boot, panel walk-through). The `desktop` profile has **not** been probed yet (see [release-checklist.md](https://github.com/gezi-wen/sage-mem/blob/main/docs/release-checklist.md) §4b). CI runs on Ubuntu against **Node 18.x / 20.x / 24.x**; the core peer `@deepseek-ai/cordis` is `^4.0.2` (dev pinned to `4.1.0`), and the other DSH packages use the `>=0.1.2-rc.1` generation; macOS and Windows are not CI-covered, and there is no desktop-host probe yet.

Two points worth spelling out:

- **A single build covers both the `0.1.x` and the `0.2.x` line.** Since DSH `0.1.6-alpha.2` the TypertCodec contract changed from "read `schema`" to "read the `create()` factory", and a plugin that still writes only `schema:` throws directly during registration and drags down the whole plugin tree. Every codec in this plugin carries both `schema` and `create: () => schema`, so DSH from both eras can load it. The ranges of the peer dependencies `@deepseek-ai/dsh-typert-protocol` and `@deepseek-ai/dsh-client-locale` drop their upper bound, so that some future major version is not mistakenly blocked by this declaration (between `0.1.7-rc.2` and `0.2.0-rc.1` these two packages added and removed zero exported symbols; compared byte by byte).
- **One layer of defensive tracing is included.** The event names and fields the injection chain depends on have been very stable across everyday upgrades; if DSH ever changes them to asynchronous or renames them, the plugin will **raise an alarm in the log**, rather than silently stopping injecting memories.

## Architecture

```
DSH (Cordis plugin host)
  └─ sage-mem plugin (retrieval by question + injection) ← this repository
       │  direct Node fs read / write
       ▼
memory/ directory (markdown files, 4 types)
  ├── user_*.md
  ├── feedback_*.md
  ├── project_*.md
  ├── reference_*.md
  └── MEMORY.md          ← index
```

No worker, no SQLite, no HTTP port, no long-running process.

Module boundaries (since 1.2.0):

- `lib/index.js` — the **composition root** plus the three gateways. The typert manifest pins `sourceLocation` to this file, so the gateway classes stay here (moving them would be a contract drift)
- `lib/recall/` — the injection chain: selection (`select`) / rendering and budget (`compose`) / text (`text`) / session state (`state`)
- `lib/assembly/` — the four mounts: autodream / retrieval tools / observation / write gate
- `lib/memory/` — pure memory-layer functions and file operations. Size governance is three separate things inside it: `memory/size-policy` (the **pure verdict**: three tiers + advice + that one sentence of plain language), `memory/trim-plan` (the **pure split**: turning a selection into "archived file + remaining body + pointer", with six invariants), and `memory/trim-archive` (the **single** place that writes a cut: exclusive write of the archived file first, then a revision-guarded write of the main file, and if that fails the archived copy is retired to `.retired-*` rather than deleted); `lib/autodream/` — the autodream engine, where `autodream/size-tools` is the thin model-facing adapter (it only forwards `archive_segment` to `trim-archive` and never re-implements the disk order)
- `lib/shared/` — zero-dependency cross-layer rules: file-name rule / local timestamps / the size lines (the 512 KB hard ceiling plus the three governance lines: 16 KB, 40 KB, and the index's 240 characters / 24 KB. **Exactly one copy each**; `test/duplication-test.mjs` turns red otherwise)
- UI side: `client/*.js` is split per screen (`05-shared.js` holds the cross-screen primitives and type tables); `npm run build:client` concatenates them into `lib/client.js`
- Dependency direction: `memory` never imports `autodream`, `recall` depends only on `memory`, `assembly` never imports the composition root (`test/structure-test.mjs` turns red if that changes)

## Contributing

```bash
git clone https://github.com/gezi-wen/sage-mem
cd sage-mem
node scripts/install-dev.mjs   # install from package-lock.json (npm ci)
npm test                       # all assertions (including the three guards)
```

- The assertion scripts depend only on `node:` built-in modules and **introduce no test framework**; each script hand-writes `ok()` and ends with a summary line.
- **There is exactly one install entry point**: `scripts/install-dev.mjs`. CI and the publish workflow run the same command, so "the tree you installed locally" and "the tree CI tested" are the same tree. `npm ci` **recreates `node_modules`** — that is where its reproducibility comes from.
- **`package-lock.json` is the authoritative dependency tree**; it is committed and reviewed like code. `package.json` only carries ranges plus the four dsh packages that share instances with the host (declared in **both** `devDependencies` and `peerDependencies`, which is the two-sided mirroring the official docs ask for). Do not hand-write `npm install <pkg>@<version>` — that is how a second source of truth appears.
- **Refresh the lock only when you meant to change dependencies**: `node scripts/install-dev.mjs --refresh-lock` (rewrites the lock only — it does not touch `node_modules` and does not edit `package.json`), and commit the lock diff with the change.
- **Three guards** watch over "whether the tests themselves hold up": `suite-registry-test.mjs` (is there a suite that was written but never runs), `contract-binding-test.mjs` (is there a commitment that was made but never verified), `doc-consistency-test.mjs` (do the two documents characterize things identically line by line).
- CI runs twice on `ubuntu-latest` (the second time with `TZ=UTC`) — a case-sensitive volume catches defects that are invisible on Windows.
- When you change **user-visible behaviour**, please also update the corresponding line in the [contract](https://github.com/gezi-wen/sage-mem/blob/main/docs/1.0.0-contract.md) and the CHANGELOG; a commitment you cannot write an assertion for can only be marked "best-effort".

**Questions and suggestions**: open an [Issue](https://github.com/gezi-wen/sage-mem/issues). Small, well-defined fixes are welcome as direct PRs; for changes with a larger surface, open an Issue first to align on direction, so that the work is not wasted.

## FAQ

**What changes in injection behaviour after upgrading to 2.0.0?**
2.0.0 is a **behaviour-changing release** (hence MAJOR): ① a memory whose `invalid_at` has passed is **no longer injected as body text**; ② a memory with an unresolved contradiction keeps **both sides out of the body** until you resolve it on the 「记忆管理 → 冲突」(Memory management → Conflicts) tab; ③ **unlabelled old memories behave exactly as before** — no migration is needed, and there is no migration script. **Downgrading to 1.9.x is safe**: no data is damaged, but the old version ignores the invalid markers (invalid memories are injected again) and the conflicts tab disappears — that is **functionality disappearing, not data corruption**. If you only want to turn this filter off while keeping the rest of this release, use `SAGE_MEM_VALIDITY=0` (only `0` / `false` / `off` count as off).

**What do I do if my memories are not being injected?**
First confirm the memory directory is right (`SAGE_MEM_DIR`, default `~/.sage-mem/memory`), then check whether the files have frontmatter (broken frontmatter is **handled leniently** — the file is still read, with fields falling back to defaults). The 「体检」(audit) page in the panel reports structural problems such as dangling index entries, missing index entries and broken links.

**Why can it not find something when I phrase it differently?**
Retrieval is **lexical overlap**, not semantic. Add a line `aliases: [another wording]` to that memory. This is a deliberate tradeoff, not a defect waiting to be fixed.

**Will it record every word I say?**
No. Whether to store is judged by the model according to rules: nothing without substance is stored, nothing derivable by reading the code / git is stored.

**I want to see what it actually stored.**
Open the memory directory; it is all Markdown. The 「记忆管理」(Memory management) page in the GUI can also browse, edit and delete.

**Is it safe for several DSH instances to share one memory directory?**
Three layers. ① **Individual memory-file writes are atomic and version-guarded** — a save that finds the file changed since it was read stops instead of silently overwriting the newer version. ② **sage-mem's own state files** (the lock table and access ledger) have their read-modify-write serialized since 2.20.0 by a short lease under the same state root, so two instances locking files or recording access no longer overwrite each other; this lock protects only sage-mem's own writes. ③ **This is not a transaction**: multi-file operations such as archiving and conflict arbitration can still stop mid-way; external editors, sync clients and git are outside the plugin's control, and lock exclusivity on network volumes is not promised. See `docs/decisions.md` D52 for the exact residual windows.

**Can I do without autodream?**
Yes, it is off by default. It and archiving are two different things: archiving is a deterministic rule (by idle days), calls no model and costs nothing.

**What do I do when a memory file keeps growing?**
Start with the **over-size memories** section under Health: 40 KB or more must be dealt with, 16–40 KB is only a hint. There are exactly two remedies — if it splits, **archive a segment** (the stale section moves into `archive/` and the main file keeps one pointer line with the reason at the original spot, recoverable at any time); if it does not split, **compress** it (conclusion first, de-duplicate, drop what has been overturned). The model has `trim_memory` to cut directly, and autodream handles anything over 40 KB on every run. If you do not want certain files touched, check them under 「自动整理 → 设置 → 不参与整理的文件」(Automation → Settings → files excluded from tidying). The index `MEMORY.md` is report-only and never rewritten automatically; `session-log.md` is out of scope. Details in [size governance](#size-governance-what-to-do-when-a-memory-grows-too-big).

**The plugin market says "the registry's latest is older than the installed version, updating would downgrade"?**
That is a **stale `/latest` cache on the download-region mirror**, not a mis-published package: the mirror's full metadata (the document pnpm reads) already has the new version, while the `/<pkg>/latest` shortcut still serves an old one. Retry after a minute or two; if it persists, temporarily switch the market's download region to "Global" (the origin registry, registry.npmjs.org), update, then switch back. To check what is actually published: `npm view sage-mem dist-tags`.

**Why is the downloads badge an endpoint badge instead of `npm/dm`?**
npm's own `downloads/point/last-month` API has returned 0 for every package since July 2026, which made `npm/dm` render a red `0/month`. The badge is now computed from the still-working `downloads/range` API by a daily GitHub Actions job and published to the `badges` branch as a [shields.io endpoint badge](https://shields.io/badges/endpoint-badge). If the number has not moved for more than ~2 days, it is usually a delayed scheduled run (or an npm API outage, in which case the last good value is kept on purpose).

## Uninstall

```bash
dsh plugin --profile web remove sage-mem
```

Or manually delete the `sage-mem` dependency from the profile's `package.json` and remove `"sage-mem"` from `dsh.profile.bundles`; then `pnpm install` and restart DSH.

**The memory Markdown files stay in their original directory, unaffected.**

## Maintainer

[@gezi-wen](https://github.com/gezi-wen)

## Credits

- [@bjvgukv25842-cmyk](https://github.com/bjvgukv25842-cmyk) (LITMUS) — the earliest Web memory management UI: pagination, type badges, expandable bodies, two-step delete confirmation, and the `get_observations` read path. **No build tooling was added to the repository** — it was hand-written to match the host's artifact format, and that trade-off still shapes the project.
- [@miztizm](https://github.com/miztizm) (mjztjzm) — i18n for the memory panel: the dictionary shard plus the `ctx.locale` wiring, so three screens follow the harness language (1.9.0). It became the template for every later i18n batch.
- [@DDDMUC](https://github.com/DDDMUC) — three fixes, each closing a failure that looked random:
  - **`interpolate: false` on the recall context** (2.4.2): a memory body containing double braces made the host throw `malformed prompt variable reference` while assembling the prompt, so the turn failed before the model even started — it looked like "sometimes it chats, sometimes any question fails", depending on which memories that turn happened to recall.
  - **A short-circuit gate in the recall chain** (2.4.3): `system-prompt/assemble` fires on every step, and the old implementation ran the whole "scan → summary scoring → body BM25 → signature" chain before deduplicating. The decision inputs are all available before scoring.
  - **The "open memory folder" entry** (2.4.0): no more hunting for the path in a file manager.
- **[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)** — the host; everything is a plugin.

The list above follows the order in which each contribution entered the repository. Corrections and omissions are welcome — please open an issue.

## Related Projects

- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) — DSH itself, everything is a plugin
- [awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin) — a catalog of the DSH plugin ecosystem

## Legacy

This repository was originally a SQLite + worker architecture, now archived on the [`sqlite-worker`](https://github.com/gezi-wen/sage-mem/tree/sqlite-worker) branch. The file-based version is the successor implementation.

## License

Apache-2.0 · see [LICENSE](https://github.com/gezi-wen/sage-mem/blob/main/LICENSE)
