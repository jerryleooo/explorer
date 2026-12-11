# Spec & TD: Map-first UX — focused intents, one context panel, read-first Inspector (#61, P0)

- **Issue:** [jerryleooo/explorer#61](https://github.com/jerryleooo/explorer/issues/61) (body as of 2026-12-10)
- **Status:** design for review, 2026-12-11. **Docs only.** Nothing is implemented. No API, schema or migration change is proposed (§12). No deployment.
- **Baseline:** measured in a real browser on `main` @ `3fcab830` (§2). The artifacts are in [`docs/acceptance/61-map-first/baseline/`](./acceptance/61-map-first/baseline/), produced by [`measure-layout.mjs`](./acceptance/61-map-first/measure-layout.mjs). Each slice re-runs the same script for its "after" numbers.
- **Builds on (on `main`):** #6 revisions, proposals and decisions ([spec](./spec-versioned-graph-diff.md)); #7 Diff Workspace and Review Bar ([spec](./spec-graph-diff-workspace.md)); #9 conversation slices 1–4b ([spec](./spec-conversation-map-ingestion.md)); #3 attribution; #29 slice 1 activation; #65 Inspector keeps unsaved input.
- **Coordinates with (not on `main`):** #8 natural map (PR #53 = 8C; 8C.1 evidence command; 8D map integration; [spec](./spec-natural-exploration-map.md) §8.4, §13.1); #29 pilot measurement ([design](./design-pilot-measurement.md), #66 merged, #67 open); #42 agent capture (PR #68, [spec](https://github.com/jerryleooo/explorer/blob/docs/42-agent-capture-spec/docs/spec-agent-capture.md) §8).

This is a UI and interaction architecture task. It adds no graph engine, layout algorithm, review semantics, storage or runtime. Every number called a *target* below is a design target. Only §2 holds measurements.

---

## 1. Goal and non-goals

**Goal.** Make the map the workspace. A fresh desktop session shows the map at ≥ 80% of the workspace width, a compact navigation bar and no open side panels. Detail, capture and review open in **one** context region when the user asks for them, and close back to the same map. All the depth stays: manual editing, sources and evidence, frontiers, merge, history, semantic diff and explicit review.

**Non-goals.** No change to approval, authorization, data authority, revision or `last_seen` semantics. No feature removal to hit the width target. No new layout engine, semantic zoom or camera stack (those are #8's). No change to the canonical schema for cosmetics. No new inbox for #42 captures. No dependence on AI, DSL or Git for editing. No production verification claims from local runs.

---

## 2. Baseline (measured, `main` @ `3fcab830`)

**How.** `node docs/acceptance/61-map-first/measure-layout.mjs --out docs/acceptance/61-map-first/baseline`. It starts the real app (`vite dev` + Worker + a fresh local D1, the dev entry), seeds the shared #7 small fixture through the public API (`seedSmall`: 10 nodes, 8 edges, two domains, Chinese and English titles, three seeded inputs), and measures each state in a **fresh browser context** (no saved panel width, collapse flag or camera). Environment: macOS (darwin 27.0.0), Apple M6, Chromium 159.0.8154.6, device scale factor 1, measured 2026-12-11. Raw data: [`measurements.json`](./acceptance/61-map-first/baseline/measurements.json). Light and dark gave identical bounds; both are screenshotted.

"Workspace" is `main.workspace`, the area below the top bar. It is as wide as the viewport in every state. "Canvas share" is the canvas column width ÷ the workspace width.

### 2.1 Canvas width by state and viewport

| Viewport | Explore (`/map`) | Review one input (`view=diff&compare=input:…`) | Changes (`compare=last_seen`) | Import dialog open |
| --- | --- | --- | --- | --- |
| 1440×900 | **580 px — 40.3%** (220 + 580 + 340 + 300) | 600 px — 41.7% (220 + 600 + 340 + 280) | 600 px — 41.7% | 580 px — 40.3% (modal over it) |
| 1280×800 | **420 px — 32.8%** (220 + 420 + 340 + 300) | 440 px — 34.4% | 440 px — 34.4% | 420 px — 32.8% |
| 1024×768 | 164 px — 16.0% | 480 px — 46.9% (conversation collapses to a 44 px rail) | 480 px — 46.9% | 164 px — 16.0% |
| 768×1024 | **0 px**, page scrolls sideways by 92 px | 304 px — 39.6% | 304 px — 39.6% | 0 px |
| 390×844 | **0 px**, page scrolls sideways by 470 px | 0 px, 74 px sideways scroll | 0 px, 74 px sideways scroll | 0 px |

Column order is Navigator (`MapSidebar` or `DiffNavigator`) + canvas + Conversation + Inspector. At ≤ 1500 px the CSS already uses the narrower 220 px / 300 px variant, so 1440 is that variant.

### 2.2 Panel defaults and chrome on a fresh session

| Item | Measured default |
| --- | --- |
| Conversation panel | **Expanded, 340 px.** The first load writes `explorer.convo.collapsed = "0"` and `explorer.convo.width = "340"` to `localStorage`. Below 1240 px it becomes a 44 px rail, but only in Review/Changes (`DIFF_PANEL_MIN_VIEWPORT`). |
| Inspector column | **Always present**, 300 px (280 px in Review). With no selection it shows the generic shortcut help (`ShortcutHelp`). |
| Navigator (`MapSidebar`) | Always present, 220 px: maps, frontiers, materials, Frontier-only, perspective, Import. |
| Selection | None. `GraphPage` intends to preselect a frontier, but its effect runs before the graph has loaded (`[nodeId, mapDomain]` deps), so a fresh `/map` opens with nothing selected. |
| Top bar | 4 controls: Map, Search, Start session, Export JSON. |
| Map toolbar | 5 controls in Explore (pending pill, Changes, History, + Node, Explore next layer); 17 in Review plus the 5-button Review Bar. |
| Pending entry | The "✦ 2 pending review →" pill opens **only `proposals[0]`**. Other pending inputs are on Home or in the Conversation thread. The Conversation header says "Pending drafts · 0" at the same time, because it counts only conversation drafts. |
| Canvas chrome | Minimap on; every edge labelled; 240×92 Dagre cards (#8's to change). |
| Horizontal overflow | 0 at ≥ 1024. 92 px at 768 and 470 px at 390 in Explore. |

### 2.3 Reach today (from a fresh `/map` at 1440)

| Task | Actions today | Note |
| --- | --- | --- |
| Review the latest pending input | 1 (pill) | Only the first input; the others take 2–3 (Home or the thread). |
| Since-last-visit Graph Diff | 1 (Changes) | |
| History / compare two revisions | 1 (History) + choose | |
| Capture: paste text | 0 | Composer always open; this is what costs 340 px. |
| Capture: import a file | 1 (+ Import material) | A second entry with its own form. |
| Read a node | 1 (click node) | Opens straight into an edit form. |

Screenshots: `map-{default,review,changes,import}-{1440,1280,1024,768,390}-{light,dark}.png` in the baseline folder (40 files).

---

## 3. Target layout

### 3.1 Shell anatomy

```
┌ Top bar (48 px) ─────────────────────────────────────────────────────────────────────┐
│ ◇ Explorer  [Explore | Capture | Review ·3]   [ Search… / ]        [Map|List]  [⋯]   │
├──┬───────────────────────────────────────────────────────────────┬──────────────────┤
│R │  map-local HUD: scope · counts · ← Back to context             │ Context panel    │
│a │                                                                │ (closed by       │
│i │                     CANVAS                                     │  default; one of │
│l │                                                                │  Node · Capture ·│
│  │  zoom/fit · Focus/Collapse/Depth (map-local)   What's changed  │  Change)         │
└──┴───────────────────────────────────────────────────────────────┴──────────────────┘
```

- **Top bar** (`web/App.tsx` + new `web/shell/`): brand; the **intent switch** Explore · Capture · Review (Review shows the count of open inputs); Search; a Map | List view switch once #53 has merged (D5); an **overflow menu** `⋯` with Start/Stop session, Export JSON, History, Keyboard shortcuts, Language. Nothing is removed, only moved. Every control keeps a visible text label or an `aria-label`.
- **Rail** (48 px, `web/shell/Rail.tsx`): icon buttons with counts that open the **Navigator drawer** (today's `MapSidebar` content: maps, frontiers, materials, Frontier-only, perspective). Fresh default: closed (D3).
- **Map toolbar → map-local HUD.** The scope label and counts (or breadcrumbs in focus mode), the perspective status and "← Back to context" sit in a slim strip over the top-left of the canvas. Focus, Collapse and Depth move to map-local controls beside zoom/fit and to the node reader's actions. The keyboard equivalents (`↵`, `[`, `]`) stay. "+ Node" moves into the canvas empty-area action and the `N` shortcut; "Explore next layer" moves to the node reader and Capture (§6, §7).
- **Context panel** (`web/shell/ContextPanel.tsx`): **one** right-side region, closed by default. It hosts exactly one of: *Node* (read-first Inspector, §6), *Capture* (§7), *Change* (the #7 Change Inspector in Review, §8). Conversation history is a tab of Capture, not a column of its own. User-resizable 320–560 px (the existing range), width remembered; closing it never discards content (§5).
- **Review intent** keeps #7's layout of Comparison Bar + Review Bar on top and the Diff Navigator on the left, but the Navigator and the Context panel are the only side regions. **Never three expanded side regions.**

### 3.2 Width targets (design targets, to be measured by each slice)

| State | 1440 | 1280 | 1024 |
| --- | --- | --- | --- |
| Fresh Explore (rail + canvas) | 1392 px — **96.7%** | 1232 px — **96.3%** | 976 px — 95.3% |
| Node selected (panel docked, 360 px) | 1032 px — 71.7% | 872 px — 68.1% | overlay drawer, canvas stays 976 px |
| Navigator drawer open (240 px) | 1152 px — 80.0% | 992 px — 77.5% | overlay |
| Review one input (Diff Navigator 240 replaces the rail + panel 360) | 840 px — 58.3% (baseline 41.7%) | 680 px — 53.1% (baseline 34.4%) | Navigator and panel are overlays: 976 px while closed (baseline 46.9%) |

The ≥ 80% contract (AC-W1) applies to **fresh default Explore** at 1280 and 1440. Panels the user opens on purpose may reduce map space. The table shows they still leave more map than today.

### 3.3 Breakpoints

| Width | Behaviour |
| --- | --- |
| ≥ 1280 | Context panel docked (D2). Navigator is a docked drawer when opened. |
| 768–1279 | Context panel and Navigator are **overlay drawers** (`role="dialog"`, focus trapped, `Esc` closes, focus returns to the invoker). The canvas never shrinks below the viewport minus the rail. |
| < 768 | Rail moves to a bottom bar (Explore · Capture · Review · Navigator). Panels open full-screen with a visible "Back to map" control. The intent switch and overflow collapse into the bottom bar. **No sideways page scroll** (AC-W3). |

No control depends on hover alone. Everything is reachable by keyboard and works in light and dark (`prefers-color-scheme`, as today).

---

## 4. Intents and navigation model

### 4.1 Intents

| Intent | What the user sees | URL |
| --- | --- | --- |
| **Explore** (default) | Map; the Context panel opens to the Node reader on selection (D2) | `/map`, `/map/:domain`, `/graph/:nodeId` (unchanged) |
| **Capture** | Map plus the Context panel's Capture content (§7) | same path + `?intent=capture` |
| **Review** | The **Review menu** first (§4.2), then #7's Diff Workspace for the chosen comparison | `view=diff&compare=…` (unchanged #7 URLs) |

`intent` is a new **replace-mode** key in `DiffViewState` (`src/domain/viewState.ts`), because `serializeViewState` drops unknown keys. It is additive and never written by #7 code. `/?intent=capture`, the deep link #42 uses, redirects to `/map?intent=capture` (or to Home's Capture, depending on D1). Existing deep links (`/proposals/:id`, `/graph/:id`, `/sources/:id`, `/claims/:id/at/:seq`, every `view=diff` URL) keep working unchanged.

### 4.2 Two-step reach (AC-R1)

From a fresh desktop Explore map, excluding sign-in and processing time:

| Target | Step 1 | Step 2 |
| --- | --- | --- |
| **Graph Diff — since last visit** | Review (top bar, or `G` then `R`) | "Since last visit · N changes" in the Review menu |
| **Explicit review of any pending input** | Review | the input's row in the menu (**every** open input, not just the latest, with its status: pending / partly accepted / stale / no-op / failed and its origin, including #42's "from agent capture" badge) |
| **History compare** | Review | "History…" (opens the existing History panel) |
| **Capture (paste / attach / import / from an agent)** | Capture | — the composer is focused |
| **Node detail** | click or `↵` on a node | — |

The Review menu is a keyboard-navigable `menu` anchored to the Review button. It is **not** a review surface: opening it, hovering or leaving it decides nothing and acknowledges nothing. If nothing is pending and there are no changes since the last visit, it says so ("Nothing to review") and still offers History. The What's Changed chip and its Review / Mark as seen buttons stay exactly as #7 defines them.

### 4.3 Keyboard

The existing shortcuts are kept (`N`, `F`, `↵`, `⌫`, `[`, `]`, `/`, and #7's `J/K`, `Shift+J/K`, `B`, `Space`). Added: `Esc` closes the innermost drawer, panel or menu and returns focus; `G E` / `G C` / `G R` switch intent; `?` opens the shortcut sheet (it moves from the always-on Inspector help to the overflow menu and `?`). Shortcuts never fire while typing in an input.

---

## 5. Preservation contract (switching never changes knowledge)

Switching intent or view, opening or closing a panel or drawer, resizing, or reloading **is not** an edit, a decision or an acknowledgment.

| # | Invariant | How it holds | Proved by |
| --- | --- | --- | --- |
| P1 | No knowledge write | Shell code calls no mutating API. Only explicit buttons in the Node editor, Capture and Review Bar do, unchanged. | E2E counts every non-GET request during switching: **0** (`watchWrites`), and `GET /api/revisions/head` `seq` is unchanged. |
| P2 | No acknowledgment | `last_seen` moves only through Mark as seen (`POST /cursors/last_seen/ack`), as in #6/#7. Opening the Review menu or a comparison never calls it. | `GET /api/cursors/last_seen` unchanged after switching. |
| P3 | Pending state unchanged | Proposals keep status and decisions; the shell never calls decisions/discard. | Proposal list and each proposal's decision log byte-equal before/after. |
| P4 | Camera kept | `GraphCanvas` is **not remounted** by intent switches or panel open/close: its `key` does not include intent or panel state, and the Explore→Review swap keeps the same per-view camera key (#7 §4.5, #8 §7). Docking a panel changes the canvas width only; the viewport transform `{x, y, zoom}` (anchored top-left) is unchanged. | E2E compares `.react-flow__viewport` transform before/after. |
| P5 | Selection kept | Explore→Review carries the selected canonical ID into `sel` if it resolves there (#8 §8.4 "View switching"); Review→Explore restores the Explore selection. "Back to context" works as today. | E2E. |
| P6 | Draft, attachments, in-flight turn kept | The conversation composer is **mounted once**, in the shell, for the whole map route, and is hidden (`hidden` + `inert`) rather than unmounted when the panel closes or the intent changes. The draft is still persisted to IndexedDB (`composerStore`), so it also survives reload. A turn in flight continues; the client never resubmits on remount. | E2E: type + attach, switch Explore→Review→Capture and reload: text and attachment present; the number of `POST /api/conversation/turns` requests equals the number of clicks on Send. |
| P7 | Review selection kept | The per-operation checkboxes of an open review (`selectedOps`) are stored in `sessionStorage` keyed by proposal ID **and** preview identity (head seq + review-log seq). Leaving and coming back restores them; if the preview changed they are dropped and the user is told so. Open confirmations (dependencies, perspective, conflict) close as "Nothing was applied" when the user leaves. (D4) | E2E. |
| P8 | Unsaved Node edit kept | The Node editor keeps #65's behaviour. Closing the panel or switching intent with a dirty form asks "Discard changes?"; Cancel keeps the form; nothing is saved implicitly. | E2E. |

---

## 6. Read-first Inspector

`NodeInspector` today opens straight into a form with every section expanded (§2.2). It splits into a **reader** (default) and the existing **editor** (unchanged behaviour).

**Reader** (`web/components/NodeReader.tsx`, new):
1. Type glyph · status · domain · perspective as one read-only line; Draft / Historical badges.
2. Title and body (rendered Markdown, as SourcePage does).
3. **Next**: the frontier's next action, with Continue / Edit frontier, or "Mark as frontier".
4. **Evidence**: source name, origin and one anchor quote, "N sources", Open source.
5. Primary actions: **Edit**, **Add branch**, **Focus**, **Explore** (AI; disabled with the real reason when AI is off, as today's capability flags say).
6. **More** (`<details>` sections, keyboard-operable, closed by default; open state remembered per section): Connections, Frontier details, Provenance & perspective correction, Merge duplicate / My own version / Kept separate, Position, History, and Delete (with its existing confirmation).

**Editor**: the existing form, opened by Edit or by starting to type in a field of the reader's More sections. Same API calls, same `⌘↵`, same Revert. `Esc` or Cancel returns to the reader (P8). Edge selection uses the same pattern (`EdgeInspector` reader: relation, endpoints, evidence; Edit for type/label; Delete).

**Rules.** Every manual command available today stays available in ≤ 2 actions from a selected node (AC-M1). Historical nodes (claims at a revision, ghosts) show no Edit and say "Historical — read only". Draft nodes route Accept/Reject to Review. No selection shows **no** panel: the shortcut help moves to `?`. The evidence edit UI from #8's 8C.1 command lands in the editor's Evidence section (§11).

---

## 7. Capture intent (with #42)

The Capture panel is the **only** Capture entry. It has three tabs, the same three #42 §8.1 specifies:

1. **Paste / upload**: today's composer (Add to map / Ask, AI vs Structural, origin, attachments) and today's Import panel (file drop, Paste text, domain) in one place. Behaviour is unchanged; only placement moves. The separate "+ Import material" and the always-open conversation column go away as *entries*, not as features.
2. **From an agent**: a mount point (`web/shell/CaptureIntent.tsx` renders `<AgentCaptureSection/>` when it exists). The content is #42's (`web/capture/*`, PR #68 S2). Until #42 S2 lands, the tab is absent, not a placeholder that pretends to work.
3. **Recent**: the conversation thread with turn status, plus #42's Recent captures list later. It links to Review; it is a list of receipts, not a review surface.

Truthful states: processing, no-op ("Nothing new to add"), failed with Retry, rejected attachment with the reason, and AI unavailable. A submitted input shows "Draft ready — Review" which opens that input (two actions from Capture). Closing Capture never discards or submits.

---

## 8. Review intent (with #7 and #29)

Review is #7's Diff Workspace with less chrome around it, not a new review UI.

- **Kept exactly** (#7 §4.4, #35/#54 invariants): Comparison Bar labels and counts, Before/Diff/After, lenses and layers, the Review Bar's "N selected of M approvable", Accept selected / Accept all / Reject selected / Discard input, dependency prompt, perspective confirmation (the #54 retry fix), conflict and "changed since you opened it" banners with Refresh & re-review, Retry, hidden-change counts, evidence, Edit before accept, blocked operations list.
- **Changed**: the Conversation column is gone from Review; conversation is reachable through Capture. The Change Inspector renders in the Context panel. The Diff Navigator is a 240 px drawer, open by default **only in Review**, collapsible. Unrelated Explore controls (Navigator drawer, + Node, Explore) are hidden in Review; safety controls are never hidden.
- **#29 instrumentation**: #67 records `reviewOpened()` when the Diff Workspace *opens the since-last-visit comparison*, and the visit header `X-Explorer-Client: web` lives in `web/api.ts`. #61 keeps that comparison opening in one place (Diff Workspace mount with `compare=last_seen`), and the Review menu's row navigates there instead of rendering its own summary. Opening the Review menu is not `reviewOpened()`, and neither is the What's Changed chip's summary fetch. #61 never edits `web/api.ts` headers.

---

## 9. Quiet canvas (with #8)

The canvas itself is #8's: §5.1 already specifies low-noise cards, progressive edge labels (hidden at rest, shown on hover, selection, changed diff edges and L4), and §7 the camera stack and no remounts. #61 **does not edit `GraphCanvas.tsx`** before 8D merges and does not add a layout algorithm. #61's only canvas asks, filed for 8D or for a small post-8D #61 slice with the #8 owner's agreement: minimap off by default with a toggle in the map-local controls, and a legend reachable from `?`. Until 8D, Explore keeps today's canvas; the width win comes from the shell alone.

---

## 10. Change boundaries and file ownership

"Owner" is the task that writes the file in that area. Any other task needs the owner's agreement in its PR thread before touching it. **No task edits another task's branch.**

| File | Owner after this design | What #61 may change | What #61 must not change |
| --- | --- | --- | --- |
| `web/App.tsx` (top bar, routes) | **#61** (top bar); routes shared | Top bar contents, overflow, intent switch, `/?intent=capture` redirect | Route paths, `ProposalRedirect`, `Notice` |
| `web/pages/GraphPage.tsx` | **#61** shell composition; **#8 (8D)** the `canvas={…}` subtree | Toolbar → HUD, MapSidebar → drawer, modals → panel, conversation hoist, intent wiring | The `GraphCanvas` element, its props and key, camera/runs wiring (8D's) |
| `web/components/Workspace.tsx` | **#61** | Grid, slots (`rail`, `contextPanel`), drawers; slot API change needs a note to the #7/#8 owners | — |
| `web/components/Inspector.tsx` + new `NodeReader.tsx` | **#61** (structure); **#8 8C.1/8D** the Evidence section content; **#3** provenance rows | Reader/editor split, disclosure | Mutation calls, confirmations, attribution semantics |
| `web/diff/ReviewBar.tsx` | **#7** | Nothing in S1–S3. If a compact layout is needed, one additive `layout` prop via a PR the #7 owner reviews | Buttons, labels, disabled logic, alerts, counts |
| `web/diff/DiffWorkspace.tsx` | **#7** | The `conversation` prop removal and the `inspector` → Context panel slot, in S2 | Comparison, review, decisions, Mark as seen, `reviewOpened()` location (#29) |
| `web/conversation/ConversationPanel.tsx` | **#9** (content); **#61** (layout) | Remove `usePanelLayout`/rail/`drawer` layout code; export the composer and thread as content for the Capture panel | Composer state, draft persistence, submit/retry/cancel, i18n |
| `web/components/MapSidebar.tsx` | **#61** | Becomes Navigator drawer content | Perspective filter semantics |
| `web/components/GraphCanvas.tsx` | **#8** | Nothing (§9) | — |
| `web/pages/HomePage.tsx`, `web/components/FirstRun.tsx` | **#29** (activation) | Only what D1 decides, with #29's activation E2E green | Empty state, sample workspace, getting-started |
| `web/api.ts` | shared | Nothing | `X-Explorer-Client` header (#29) |
| `src/domain/viewState.ts` | **#7** | Add one replace-mode key `intent` (S1), reviewed by the #7 owner | Existing keys and history modes |
| `web/styles.css` | shared | Own `/* shell */` block; replace the `.workspace` 3/4-column rules | Other tasks' blocks (#53's list styles, #7's diff styles beyond the grid) |
| New `web/shell/*` | **#61** | Everything | — |
| `web/capture/*` | **#42** | Nothing; #61 mounts its exported sections | — |
| `web/list/*`, `web/commands.ts`, `src/projection/*` | **#8 (8C)** | Nothing | — |

---

## 11. Coordination rules and merge order

**#8 (task `6fd6f036-…`, PR #53 = 8C, then 8C.1, then 8D).**
- #61 respects #8 §8.4: both renderers use the same commands; view switching passes the comparison and selected canonical ID; navigation and reload never touch head, decisions or `last_seen`. #61 adds no read model or command.
- #61 respects §13.1: 8D owns the canvas, camera stack and offscreen indicators; #61 builds no second camera or review UI.
- **Order:** #53 (8C) merges before #61 S1 starts editing `App.tsx`/`styles.css`. #61 S1 then rebases on it and puts List into the Map | List switch. 8C.1 (evidence command) is independent; its Inspector UI goes into the Evidence section #61 S3 creates: if 8C.1 lands first, S3 moves its control there; if S3 lands first, 8C.1/8D add to that section. 8D rebases onto #61 S1/S2. #61 does not touch the `canvas={…}` subtree, so the conflict is limited to imports and props threading.

**#7 (Review Bar and canvas encodings).** Review Bar and Change Inspector semantics, diff encodings and URL keys stay #7's. #61 S2's DiffWorkspace edits are layout-only and are reviewed against #7 §4.4. The existing #7 E2E suite (`e2e/diff-*.spec.ts`) stays green; where only a selector changes because a column moved, the PR says so line by line, and no assertion is weakened.

**#29 (task `2d04943d-…`).** Pilot hooks per #66/#67: #61 keeps the since-last-visit comparison opening in one place (§8) and never touches `web/api.ts` headers. The activation suites (`pnpm e2e:activation`, `tests/e2e/activation.*`) stay green in every slice. The #61 before/after task comparison (§13 AC-U1) is a developer measurement; real user validation stays #29's.

**#42 (task `15c66fe5-…`, PR #68).** #42 owns the content of the Capture "From an agent" and "Recent captures" sections and the "from agent capture" badge; #61 owns the mount point, tabs, panel and the `/?intent=capture` mapping. **Order:** #61 S4 (Capture panel) merges before #42 S2, which then mounts into it. If #42 S2 is ready first, #42 §13.1's fallback applies (sections exposed from the existing import entry, no new route) and #61 S4 moves them.

**#9.** ConversationPanel content stays #9's; #61 removes only its layout code (S1) with no behaviour change, proven by `tests/e2e/conversation*.app.spec.ts`.

**General.** One PR per slice. A slice touching a file owned by another task links the owner's acknowledgment. Whoever merges second rebases; no force-push to someone else's branch; no merge without Jerry's go-ahead.

---

## 12. API, data and migration

- **No D1 migration.** No new table, column or index.
- **No API change.** Shell state lives in the browser: the intent in the URL (`intent`), panel width/open state and disclosure state in `localStorage`, camera and review selection in `sessionStorage` (as today's camera). The one domain-level edit is the additive `intent` key in `src/domain/viewState.ts`.
- No new dependency.

---

## 13. Implementation slices

| Slice | Scope | Depends on | Exit gate |
| --- | --- | --- | --- |
| **S1 Shell** | Top bar + overflow + intent switch (Explore/Capture only), rail + Navigator drawer, single Context panel (Node reader placeholder = today's Inspector), HUD replacing the map toolbar, ConversationPanel layout hoist (mounted once), breakpoints, `intent` URL key, preservation P1–P6 | #53 merged | AC-W1–W4, AC-P1–P6, existing suites green, `after-S1` measurements |
| **S2 Review intent** | Review menu (all inputs + since last visit + History), Diff Workspace in the shell (no conversation column, Change Inspector in the panel), P7 | S1 | AC-R1–R3, AC-F1–F4 |
| **S3 Read-first Inspector** | NodeReader, editor split, disclosure, Evidence section slot, edge reader | S1 (parallel with S2 after S1; serial merge) | AC-M1–M3, AC-F2, AC-F3 |
| **S4 Capture intent** | Capture panel with Paste/upload + Recent, truthful states, #42 mount point | S1 | AC-C1–C3, AC-P6 |
| **S5 Quiet canvas asks** | Minimap toggle / legend, if #8 agrees | 8D merged | AC-Q1 |
| **S6 Landing, docs, after-report** | D1 outcome, README/getting-started/shortcuts, final measurements at all viewports, 100/1,000-node runs, before/after task table | S1–S4 | AC-S1–S2, AC-U1, all suites |

---

## 14. Acceptance

### 14.1 Fixtures (real persisted data through the public API; no mocks, no static HTML)

| Fixture | Built from | Contents |
| --- | --- | --- |
| **F100** (`e2e/fixtures/mapFirst.ts`, S1) | #8's `extended()` 120-node bilingual graph (`tests/fixtures/bilingualExplorationFixtures.ts`) written via `POST /api/patches` + accept, then #7's small B1/B2 patches and one structural import | ≥ 100 nodes, 3+ domains, Chinese/English titles, 9-level spine, cross-links, cycles, `contradicts`, frontiers, sources with anchors, external/AI perspectives, ≥ 3 open inputs (one stale, one partly accepted), one no-op input |
| **F1000** (S6) | #7/#8's shared `seedLarge` (`scripts/seed-diff-fixture.mjs`, 1,085 nodes, 5 domains, 12 levels, distant changed branches, ghosts) + two pending inputs | Shared with #7/#8 scale runs, so all three measure the same graph |

### 14.2 Browser E2E scenarios

All in `e2e/map-first*.spec.ts` (workspace project: one fresh dev server and D1 per file, as the #7 suites).

| ID | Scenario | Pass condition |
| --- | --- | --- |
| AC-W1 | Fresh context, `/map`, 1280×800 and 1440×900, F100 | canvas ÷ workspace ≥ 0.80; Context panel and Navigator closed; no side column with generic help |
| AC-W2 | Same at 1024, 768, 390 | no sideways page scroll (`scrollWidth ≤ clientWidth`); every critical control (intent switch, Review count, Search, overflow) visible and operable; drawers open/close and return focus |
| AC-W3 | Open Node panel, Navigator, Review | at most two expanded side regions at any width |
| AC-W4 | Light and dark, axe | no serious/critical axe violations in each state (`@axe-core/playwright`, already a dev dependency) |
| AC-R1 | From fresh Explore, count clicks | Since-last-visit diff in 2; each of ≥ 3 pending inputs in 2 (menu lists all); History in 2 |
| AC-R2 | Review an input: select ops, accept selected with source evidence visible, reject one, edit one, accept with dependencies | decisions applied exactly as today; head advances once per decision batch; nothing auto-approved |
| AC-R3 | Leave Review mid-selection, switch to Explore and Capture, return | selection restored (P7); open confirmations show "Nothing was applied"; `last_seen` unchanged |
| AC-F1 | **Stale review 409**: open an input, change a node it touches through `PATCH /api/nodes/:id` from the test's API context, Accept selected | 409 conflict banner, **no write** (head seq and proposal decisions unchanged), Refresh & re-review restores a reviewable state; perspective-confirmation retry (#54) still required where it applies |
| AC-F2 | **Validation error, no write**: Node editor with an empty title; Capture with an unsupported `.pdf` attachment and an over-limit file | inline error; input preserved; zero accepted writes (`watchWrites` records the rejected request only); head seq unchanged |
| AC-F3 | **Cancel writes nothing**: + Node dialog Cancel; Editor Cancel/`Esc`; Delete confirm dismissed; Merge confirm cancelled; perspective "Keep separate"; dependency "Cancel"; Discard-changes prompt Cancel | zero non-GET requests; head seq, proposals and `last_seen` unchanged; form text still there |
| AC-F4 | Network failure while opening Review (route the comparison GET to fail once) | explicit error with Retry; decisions stay disabled until it loads; nothing written |
| AC-P1–P6 | Switch Explore ↔ Capture ↔ Review, open/close panels, resize, reload | P1–P6 of §5, each asserted as listed there, including exactly one turn request per Send |
| AC-M1 | AI disabled (dev entry): create on empty canvas, add branch, edit fields, connect, retype and remove relation, delete with confirm, merge with impact confirm, set/clear frontier, perspective correction, inspect sources/history, drag/pin, reload | all succeed via the new UI in ≤ 2 actions from a selected node; positions persist |
| AC-M2 | Historical node (`/claims/:id/at/:seq`) and a ghost in Review | no Edit control; "Historical — read only" |
| AC-M3 | Keyboard only: select, read, edit, save, `Esc`, all intents | every action reachable; focus visible and returned |
| AC-C1 | Capture: paste text → draft ready → Review in 2 | proposal created once; review reached |
| AC-C2 | Capture no-op and failed input | "Nothing new to add" / failed with Retry; no duplicate proposal |
| AC-C3 | `/?intent=capture` deep link | Capture opens with composer focused |
| AC-S1 | F100 and F1000 at 1440: overview, focus a deep branch, open a distant change from the Review menu, Back to context | readable titles; camera restored; hidden-change counts visible; record mounted `.react-flow__node`/`__edge` counts and latencies (first render, intent switch, panel open, Review open) |
| AC-S2 | F1000 intent switch and panel toggle | no `GraphCanvas` remount (instance marker unchanged); p95 panel open < 100 ms and intent switch < 200 ms on the recorded machine (design target, reported, not a CI gate) |
| AC-Q1 | (S5) minimap toggle | default off; toggle persists |
| AC-U1 | Developer before/after: find topic, read node, capture, review, manual edit, resume frontier | steps and time recorded for baseline vs after; labelled developer measurement, not a user study (#29) |

### 14.3 Exact commands

| Gate | Command |
| --- | --- |
| Typecheck | `pnpm typecheck` |
| Unit | `pnpm test` (adds `tests/viewState.test.ts` cases for `intent`, `tests/shellState.test.ts` for panel/drawer state and the P7 key) |
| Build | `pnpm build` |
| Layout & width (AC-W1–W4) | `pnpm exec playwright test --project workspace e2e/map-first-shell.spec.ts` |
| Review & failure paths (AC-R*, AC-F*) | `pnpm exec playwright test --project workspace e2e/map-first-review.spec.ts` |
| Preservation (AC-P*) | `pnpm exec playwright test --project workspace e2e/map-first-preserve.spec.ts` |
| Manual editing, AI off (AC-M*) | `pnpm exec playwright test --project workspace e2e/map-first-manual.spec.ts` |
| Capture (AC-C*) | `pnpm exec playwright test --project workspace e2e/map-first-capture.spec.ts` |
| Scale (AC-S*) | `pnpm exec playwright test --project workspace e2e/map-first-scale.spec.ts` (writes `e2e/artifacts/map-first-perf.json`) |
| One scenario | add `-g "AC-F1"` (each test title starts with its ID) |
| Measurements and screenshots | `node docs/acceptance/61-map-first/measure-layout.mjs --out docs/acceptance/61-map-first/after-S<n>` |
| No regression: #7 | `pnpm exec playwright test --project workspace` (all `e2e/diff-*.spec.ts`) |
| No regression: #9, #3, Inspector, merge | `pnpm e2e:app` |
| No regression: #29 activation | `pnpm e2e:activation` |
| No regression: #8 (once 8C/8D are on main) | `pnpm exec playwright test tests/e2e/naturalExplorationMap.spec.ts` |

Each implementation PR pastes the command outputs, the measurement table for its slice, and the screenshots.

---

## 15. Risks

| Risk | Mitigation |
| --- | --- |
| Hot-file conflicts with #53 (`App.tsx`, `styles.css`), 8D (`GraphPage.tsx`), #42 S2 (Capture), #29 slice 3 (`DiffWorkspace`, `api.ts`) | §10 ownership, §11 order, #61 stays out of `canvas={…}`, `api.ts` and review semantics |
| Hoisting the composer creates two live instances or a resubmit | Mounted once in the shell; AC-P6 counts turn requests per Send |
| Moving columns breaks existing #7/#9 E2E selectors | Change selectors only, listed per line in the PR; never weaken assertions |
| Docked panel hides the selected node at the canvas edge | No auto-pan (camera invariant); the reader offers "◎ Center" as today |
| ≥ 80% holds only for the fresh default | Stated as such (§3.2); active panels are measured and reported, not hidden |
| Activation measurement drift if the landing route changes | D1 recommendation keeps first run on Home; `pnpm e2e:activation` gate |
| 1,000-node runs are slow or flaky | Share #7/#8's `seedLarge`; perf numbers are reported targets, not CI gates |
| Disclosure hides something a user relied on | Every command ≤ 2 actions (AC-M1); section state remembered |

---

## 16. Decisions for Jerry (open; recommendations, not decisions)

| # | Question | Options | Recommendation |
| --- | --- | --- | --- |
| **D1** | Default landing route | (a) Keep Home at `/`; map-first applies to `/map`. (b) `/` redirects to `/map`; Home's cards (continue exploring, what changed, pending inputs) move into the Navigator and Review menu. (c) Empty workspace or first run lands on Home (#29 activation unchanged); a workspace with ≥ 1 node lands on `/map`. | **(c)**: returning users get the map; first-run activation and its measurements stay valid. |
| **D2** | What selecting a node does | (a) Opens the docked Context panel with the reader (canvas narrows, ~72% at 1440). (b) A small peek card on the canvas; "Details" opens the panel. (c) The panel always overlays the canvas. | **(a) at ≥ 1280, overlay below**: one consistent place for detail, accessible, no camera move. |
| **D3** | Navigator (maps, frontiers, materials, perspective) default | (a) Closed rail with counts on a fresh session; remembers the user's choice. (b) Open by default: 80.0% at 1440 but **77.5% at 1280**, so it misses AC-W1 there. (c) Open only on the first visit (then the first visit misses AC-W1 at 1280). | **(a)**: compact navigation, meets AC-W1 at both widths, and the frontier count stays visible on the rail. (b) would need the 1280 target relaxed. |
| **D4** | Leaving Review mid-review | (a) Restore the per-op selection on return within the session if the preview is unchanged. (b) Always start fresh. | **(a)**: no lost work; stale previews are dropped and said so. |
| **D5** | Where Map/List (from #53) lives | (a) Map \| List switch in the top bar. (b) In the overflow menu. (c) In the Navigator. | **(a)**: List is #8's accessible equivalent of the map and should be one action away. |

---

## 17. Authorization limits

Docs only. No implementation, no deployment, no `pnpm deploy`, no `--remote` migration, no paid model run. The baseline used only the local dev entry with its always-failing stand-in AI.
