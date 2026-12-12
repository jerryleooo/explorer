# Spec & TD: Map-first UX — focused intents, one context panel, read-first Inspector (#61, P0)

- **Issue:** [jerryleooo/explorer#61](https://github.com/jerryleooo/explorer/issues/61) (body as of 2026-12-10)
- **Status:** design for review, 2026-12-11. **Docs only.** Nothing is implemented. No API, schema or migration change is proposed (§12). No deployment.
- **Baseline:** measured in a real browser on `main` @ `3fcab830` (§2), before #53 added the List link (so today's top bar has one more link than §2.2 records; S1's after-run reports it). The artifacts are in [`docs/acceptance/61-map-first/baseline/`](./acceptance/61-map-first/baseline/), produced by [`measure-layout.mjs`](./acceptance/61-map-first/measure-layout.mjs). Each slice re-runs the same script for its "after" numbers.
- **Builds on (on `main`):** #6 revisions, proposals and decisions ([spec](./spec-versioned-graph-diff.md)); #7 Diff Workspace and Review Bar ([spec](./spec-graph-diff-workspace.md)); #9 conversation slices 1–4b ([spec](./spec-conversation-map-ingestion.md)); #3 attribution; #29 slice 1 activation; #65 Inspector keeps unsaved input; #42 agent-capture design ([spec](./spec-agent-capture.md) §8, merged as #68; its implementation slices are not on `main`); #21 tool API (#56); #8 8C shared projection + Compact List (#53, merged as `d9713b47`: `/list`, a top-bar List link, `web/list/*`).
- **Coordinates with (not on `main`):** #8 natural map (8C.1 evidence command; 8D map integration; [spec](./spec-natural-exploration-map.md) §8.4, §13.1); #29 pilot measurement ([design](./design-pilot-measurement.md), #66 merged, #67 open; slice 3 is design-only, nothing is implemented); #42 implementation slices S1–S5.

This is a UI and interaction architecture task. It adds no graph engine, layout algorithm, review semantics, storage or runtime. Every number called a *target* below is a design target. Only §2 holds measurements.

---

## 1. Goal and non-goals

**Goal.** Make the map the workspace. A fresh desktop session shows the map at ≥ 80% of the workspace width, a compact navigation bar and no open side panels. Detail, capture and review open in **one** context region when the user asks for them, and close back to the same map. All the depth stays: manual editing, sources and evidence, frontiers, merge, history, semantic diff and explicit review.

**Non-goals.** No change to approval, authorization, data authority, revision or `last_seen` semantics. No feature removal to hit the width target. No new layout engine, semantic zoom or camera stack (those are #8's). No change to the canonical schema for cosmetics. No new inbox for #42 captures. No dependence on AI, DSL or Git for editing. No production verification claims from local runs.

---

## 2. Baseline (measured, `main` @ `3fcab830`)

**How.** `node docs/acceptance/61-map-first/measure-layout.mjs --out docs/acceptance/61-map-first/baseline`. It starts the real app (`vite dev` + Worker + a fresh local D1, the dev entry), seeds the shared #7 small fixture through the public API (`seedSmall`: 10 nodes, 8 edges, two domains, Chinese and English titles, three seeded inputs: patches B1 and B2 and the B3 structural import, B3 resolves to `no_change`, recorded as `fixture.b3ImportStatus`, so `GET /api/proposals` returns **2** open inputs (`fixture.proposalsFromApi`) and the pill reads "✦ 2 pending review →" (`pendingPillText`). Re-run 2026-12-11 with these fields added: all 40 records' bounds, columns, overflow, control counts, rendered counts and storage are identical to the first run), and measures each state in a **fresh browser context** (no saved panel width, collapse flag or camera). Environment: macOS (darwin 27.0.0), Apple M6, Chromium 159.0.8154.6, device scale factor 1, measured 2026-12-11. Raw data: [`measurements.json`](./acceptance/61-map-first/baseline/measurements.json). Light and dark gave identical bounds; both are screenshotted.

"Workspace" is `main.workspace`, the area below the top bar. It is as wide as the viewport in every state. "Canvas share" is the canvas column width ÷ the workspace width.

### 2.1 Canvas width by state and viewport

| Viewport | Explore (`/map`) | Review one input (`view=diff&compare=input:…`) | Changes (`compare=last_seen`) | Import dialog open |
| --- | --- | --- | --- | --- |
| 1440×900 | **580 px — 40.3%** (220 + 580 + 340 + 300) | 600 px — 41.7% (220 + 600 + 340 + 280) | 600 px — 41.7% | 580 px — 40.3% (modal over it) |
| 1280×800 | **420 px — 32.8%** (220 + 420 + 340 + 300) | 440 px — 34.4% | 440 px — 34.4% | 420 px — 32.8% |
| 1024×768 | 164 px — 16.0% | 480 px — 46.9% (conversation collapses to a 44 px rail) | 480 px — 46.9% | 164 px — 16.0% |
| 768×1024 | **0 px**, page scrolls sideways by 92 px | 304 px — 39.6% | 304 px — 39.6% | 0 px |
| 390×844 | **0 px**, page scrolls sideways by 470 px | 0 px, 74 px sideways scroll | 0 px, 74 px sideways scroll | 0 px |

Column order is Navigator (`MapSidebar` or `DiffNavigator`) + canvas + Conversation + Inspector. At ≤ 1500 px the CSS already uses the narrower variant (Explore: 220 px navigator / 300 px inspector; Review and Changes: 220 / 280), so 1440 is that variant. Review and Changes narrow further at 768 and 390 (180 px navigator, 44 px conversation rail, 240 px inspector), and Explore keeps 220 / 340 / 300 at every width, which is why its canvas reaches 0 px. Exact `gridTemplateColumns` per record are in `measurements.json`.

### 2.2 Panel defaults and chrome on a fresh session

| Item | Measured default |
| --- | --- |
| Conversation panel | **Expanded, 340 px.** The first load writes `explorer.convo.collapsed = "0"` and `explorer.convo.width = "340"` to `localStorage`. Below 1240 px it becomes a 44 px rail, but only in Review/Changes (`DIFF_PANEL_MIN_VIEWPORT`). |
| Inspector column | **Always present**, 300 px (280 px in Review). With no selection it shows the generic shortcut help (`ShortcutHelp`). |
| Navigator (`MapSidebar`) | Always present, 220 px: maps, frontiers, materials, Frontier-only, perspective, Import. |
| Selection | None. `GraphPage` intends to preselect a frontier, but its effect runs before the graph has loaded (`[nodeId, mapDomain]` deps), so a fresh `/map` opens with nothing selected. |
| Top bar | 4 links/buttons (brand link, Map, Start session, Export JSON; the baseline before #61 moved it to Import / Export) plus the Search `<input>` (`topbarControls` counts `button, a.btn, a[href]`; `topbarInputs` counts inputs). |
| Map toolbar | Explore: 5 (pending pill, Changes, History, + Node, Explore next layer). Changes (`compare=last_seen`): 9. Review one input: 17, which **include** the Review Bar's 4 decision buttons (Accept selected, Accept all, Reject selected, Discard input); they are not additional. |
| Pending entry | The "✦ 2 pending review →" pill (text recorded as `pendingPillText`) opens **only `proposals[0]`**. Other pending inputs are on Home or in the Conversation thread. The Conversation header says "Pending drafts · 0" at the same time, because it counts only conversation drafts. |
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
│R │  Map HUD (#61, DOM overlay): scope · counts · [camera slot]    │ Context panel    │
│a │                                                                │ (closed by       │
│i │                     CANVAS                                     │  default; one of │
│l │                                                                │  Node · Capture ·│
│  │  React Flow zoom/fit (#8, unchanged)           What's changed  │  Change)         │
└──┴───────────────────────────────────────────────────────────────┴──────────────────┘
```

- **Top bar** (`web/App.tsx` + new `web/shell/`): brand; the **intent switch** Explore · Capture · Review (Review shows the count of open inputs); Search; a Map | List view switch replacing #53's top-bar List link (D5); an **overflow menu** `⋯` with Start/Stop session, Import / Export (the `/data` page, which also offers the legacy JSON), History, Keyboard shortcuts, Language. Nothing is removed, only moved. Every control keeps a visible text label or an `aria-label`.
- **Rail** (48 px, `web/shell/Rail.tsx`): icon buttons with counts that open the **Navigator drawer** (today's `MapSidebar` content: maps, frontiers, materials, Frontier-only, perspective). Fresh default: closed (D3).
- **Map toolbar → Map HUD** (`web/shell/MapHud.tsx`, owned by #61). A pure-DOM overlay positioned over the top-left of the `.canvas` container as a **sibling** of the canvas element; it does not render inside `GraphCanvas` and does not edit it. It shows the scope label and counts (or breadcrumbs in focus mode) and the perspective status. It has one **camera slot**: until 8D merges, #61 puts today's existing "← Back to context" button there, with today's handler (`runs.back` in `GraphPage`) unchanged; after 8D, 8D fills the slot with its `NavigationContextStack` Back to Context (#8 §7) and any offscreen pills (#8 §13.1), and #61 does not touch the slot's content. React Flow's zoom/fit controls stay where #8 puts them. Depth (focus mode only) sits in the HUD next to the breadcrumbs. The keyboard equivalents (`↵`, `[`, `]`) stay. (Resolves review SD3.)
- **Where today's toolbar actions go, per slice (resolves review SD5).** Nothing is removed before its replacement exists, and no step needs a `GraphCanvas` change:

  | Control today | S1 | S2 | S3 | Later |
  | --- | --- | --- | --- | --- |
  | + Node | HUD button | HUD | HUD | A canvas empty-area action is an ask for 8D (§9); the HUD button stays either way |
  | Explore next layer | HUD button (acts on the selection, as today) | HUD | Node reader action; the HUD keeps it only with no selection in focus mode | — |
  | Focus, Collapse | HUD buttons, shown with a selection, as today | HUD | Node reader actions; removed from the HUD in the same PR | — |
  | Depth | HUD (focus mode) | HUD | HUD | — |
  | Pending pill, Changes | HUD, unchanged behaviour | Replaced by the Review intent and menu | — | — |
  | History | HUD (A1 pending) | Overflow + Review menu (A1) | — | — |
  | Arrival banner (#7 `ArrivalBanner`) | HUD, unchanged behaviour | HUD | HUD | — |

  The HUD is a pure-DOM sibling of the canvas, so S1 keeps every current action reachable with today's handlers.

  **HUD layout and narrow widths.** One row, at most 40 px high, never wrapping, with two groups: the *context* group on the left (scope label or breadcrumbs, counts, perspective status, Depth, the camera slot) and the *actions* group on the right (pending pill, Changes, History, + Node, Explore next layer, Focus, Collapse, arrival banner). The row measures itself (`ResizeObserver`); action buttons that do not fit move, from the right, into a "Map actions ⋯" menu button that always stays in the row, in the same order and with the same labels and handlers. Breadcrumbs truncate from the middle with the full path in the accessible name. The pending pill and the camera slot are never moved into the menu. Below 768 px every **other** action is in the menu, so the row holds exactly: the scope label (truncated), the camera slot, the pending pill (compact form "✦ N", same accessible name) and "Map actions ⋯". Of the context group, Depth (focus mode) moves into "Map actions ⋯" as its first item (− / value / + with the same labels); the node and frontier counts and the perspective status are not shown in the row but become the scope label's accessible description and the first lines of "Map actions ⋯" (read-only text, with the perspective's "Show all" as a menu item), and the Navigator drawer keeps its own counts. While **any filter that hides nodes** is active (a perspective filter or "Frontier only"), the scope label shows a visible "Filtered" marker (text, not colour only, e.g. "All maps · Filtered") and "Map actions ⋯" carries a dot with the same meaning in its accessible name, which also names the active filters ("Filtered: perspective, frontier only"). The existing `role="status"` announcement of the perspective status stays as a visually hidden live region, and turning "Frontier only" on or off is announced there too; from S2 the pending pill's role passes to the Review button in the bottom bar (§3.3) and the HUD keeps only the scope, camera slot and menu. The HUD covers only its own row of the canvas (top-left to top-right, transparent between groups, `pointer-events` only on controls), so the map stays pannable underneath and React Flow's own controls (bottom-left) and the What's Changed chip are not overlapped; AC-W2 checks no overlap between the HUD's controls and those elements at each width.
- **Context panel** (`web/shell/ContextPanel.tsx`): **one** right-side region, closed by default. It hosts exactly one of: *Node* (read-first Inspector, §6), *Capture* (§7), *Change* (the #7 Change Inspector in Review, §8). Conversation history is a tab of Capture, not a column of its own. User-resizable 320–560 px (the existing range), width remembered; closing it never discards content (§5).
- **Review intent** keeps #7's layout of Comparison Bar + Review Bar on top and the Diff Navigator on the left, but the Navigator and the Context panel are the only side regions. **Never three expanded side regions.**

### 3.2 Width targets (design targets, to be measured by each slice)

| State | 1440 | 1280 | 1024 |
| --- | --- | --- | --- |
| Fresh Explore (rail + canvas; the HUD overlays the canvas and takes no width) | 1392 px — **96.7%** | 1232 px — **96.3%** | 976 px — 95.3% |
| Node selected (panel docked, 360 px) | 1032 px — 71.7% | 872 px — 68.1% | overlay drawer, canvas stays 976 px |
| Navigator drawer open (240 px) | 1152 px — 80.0% | 992 px — 77.5% | overlay |
| Review one input, Navigator drawer + panel open (240 + 360, A2) | 840 px — 58.3% (baseline 41.7%) | 680 px — 53.1% (baseline 34.4%) | Navigator and panel are overlays: 976 px while closed (baseline 46.9%) |
| Review one input, Navigator open, panel closed (A2) | 1200 px — 83.3% | 1040 px — 81.3% | overlay |
| Review one input **without A2** (#7's docked 220 px Navigator and 280 px Change Inspector column kept; only the Conversation column leaves) | 940 px — 65.3% | 780 px — 60.9% | as today minus the 44 px rail: 524 px — 51.2% |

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

**`/list` (resolves review SD6).** `/list` renders inside the shell: the same top bar (intent switch, Search, Map | List, overflow), no rail and no Map HUD; the List page's body, including its own detail and `ReviewPanel`, stays #8's and is not restyled by #61. Both renderers already share `compare` and `sel` through `useViewState`, so the switch carries them (P9). On `/list`: Explore is the list itself; Capture opens the Context panel's Capture content over the list's right edge as an overlay (the List's own panes keep their width); Review opens the same Review menu, and **every row navigates to the map Diff Workspace** (`/map?view=diff&compare=…`, carrying `sel`), exactly as from the map (resolves review SD7). That keeps one place where the since-last-visit comparison opens, which is where #29's `reviewOpened()` is designed to fire (§8), and needs no #29 hook in `web/list/*`. The List's own review of an input (#8 §8.4, `ReviewPanel`) stays reachable inside the List page through #8's own controls; #61 adds no entry to it. If #29 later wants List-side review counted, that is #29's change in #8's file, with the 8C owner's ack, not #61's. #61 does not edit `web/list/*`; if mounting Capture over the list needs a slot there, that is an 8C-owner ack (A6).

**Precedence.** The main view is decided by `view` alone, as today: `view=diff` is the Diff Workspace (the Review intent), anything else is the map. `intent` only says what the Context panel holds and takes one value, `capture`; it never switches the main view. So `view=diff&compare=…&intent=capture` is Review with the Capture panel open in place of the Change Inspector, and a reload restores exactly that. Opening Capture from Review adds `intent=capture` and keeps `view`, `compare` and `sel`; closing Capture removes it and the Change Inspector returns. The intent switch highlights Review whenever `view=diff`, and Capture as a secondary highlight when `intent=capture`. Switching to Explore from Review removes `view`, `compare` and `intent` (P5/P7 restore what is needed on return).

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

**Knowledge writes vs presentation writes (resolves review SD2).** A raw "zero non-GET requests" cannot hold: #29's `POST /api/pilot/review-opened` (#67, once implemented) fires when the Diff Workspace opens `compare=last_seen`, and #8 8B's layout/pin and view-state writes are non-GET too. The E2E helper therefore classifies every non-GET `/api/` request (new `watchKnowledgeWrites` in `e2e/helpers.ts`, next to today's `watchWrites`):

- **Allowed presentation/measurement writes** (an explicit allowlist of exact method + route patterns, kept in the helper, each naming its owning issue): `PATCH /api/layout` and `PATCH /api/nodes/:id/layout` (#8, on `main`, `worker/app.ts`); `POST /api/pilot/review-opened` (#29, added to the list in the PR that implements it). A further #8 view-state or pin route is added by exact route in the PR that introduces it, never by prefix. These never move revision head, decisions or `last_seen`; #8 §8.1 already asserts that for layout.
- **Everything else is a knowledge write**, fail-closed: any non-GET under `/api/` that is not on the allowlist counts, including `POST /api/cursors/last_seen/ack`, so a new route is a knowledge write until someone deliberately allowlists it.

The state checks below are the primary proof; the request watcher is the early signal.

| # | Invariant | How it holds | Proved by (AC) |
| --- | --- | --- | --- |
| P1 | No knowledge write | Shell code calls no mutating API. Only explicit buttons in the Node editor, Capture and Review Bar do, unchanged. | `watchKnowledgeWrites` records **0** entries during switching; `GET /api/revisions/head` `seq` unchanged. (AC-P1) |
| P2 | No acknowledgment | `last_seen` moves only through Mark as seen (`POST /api/cursors/last_seen/ack`), as in #6/#7. Opening the Review menu or a comparison never calls it. | `GET /api/cursors/last_seen` body unchanged; no `.../ack` request. (AC-P2) |
| P3 | Pending state unchanged | Proposals keep status and decisions; the shell never calls decisions, discard, refresh, accept or merge-candidates. | `GET /api/proposals` and, for each open input, `GET /api/proposals/:id` and `GET /api/proposals/:id/diff` are deep-equal before and after (operation decision states, review-log sequence and preview head included). (AC-P3) |
| P4 | Camera kept (resolves review SD1, option a) | **Within a view** (Explore ↔ Capture, panel or drawer open/close, resize): `GraphCanvas` is not remounted, because Capture is the same route and the panel only changes the canvas container width; its `key` does not include intent or panel state. **Across the Explore ↔ Review swap**, a canvas instance swap still happens, exactly as today (`GraphPage` renders `DiffWorkspace`, which owns its own canvas); #61 does **not** hoist one shared canvas, because that is a change to 8D's canvas subtree and to #7's `DiffWorkspace` internals. Instead the camera `{x, y, zoom}` is restored per view: Review already persists its camera by comparison key (#7 §4.5); Explore today persists only while a comparison is in the URL (`cameraId` is `null` on plain `/map`), so S2 sets `cameraId = map.explore.<pathname>` for plain Explore too, a one-line change to camera wiring that needs the 8D owner's ack (§10). After 8D, #8 §7's per-view camera replaces it. | Viewport transform equal after panel toggle and Explore↔Capture, plus the same React Flow root still mounted: the test holds an `ElementHandle` to `.react-flow` taken before the switch and asserts `isConnected` after it; a remount replaces the element (no source marker needed) (AC-P4a); transform restored after Explore→Review→Explore and Review→Explore→Review (AC-P4b). |
| P5 | Selection kept | Explore→Review carries the selected canonical ID into `sel` if it resolves there (#8 §8.4 "View switching"); Review→Explore restores the Explore selection. If it no longer resolves, the existing missing-entity notice shows. | AC-P5 |
| P6 | Draft, attachments, in-flight turn kept | The conversation composer is **mounted once**, in a shell layout route that wraps `/map`, `/map/:domain`, `/graph/:nodeId` and `/list` (so Map ↔ List does not remount it either), and is hidden (`hidden` + `inert`) rather than unmounted when the panel closes or the intent changes. The draft is still persisted to IndexedDB (`composerStore`), so it also survives reload. A turn in flight continues; the client never resubmits on remount. | Type + attach, switch Explore→Review→Capture and reload: text and attachment present; `POST /api/conversation/turns` count equals Send clicks. (AC-P6) |
| P7 | Review selection kept | The per-operation checkboxes of an open review (`selectedOps`) are stored in `sessionStorage` keyed by proposal ID **and** preview identity (head seq + review-log seq). Leaving and coming back restores them; if the preview changed they are dropped and the user is told so. Open confirmations (dependencies, perspective, conflict) close as "Nothing was applied" when the user leaves. (D4) | AC-P7 (and AC-R3 for the confirmations) |
| P8 | Unsaved Node edit kept | The Node editor keeps #65's behaviour. Closing the panel, switching intent or switching Map↔List with a dirty form asks "Discard changes?"; Cancel keeps the form and stays; Discard drops only the local form; nothing is saved implicitly. On reload a dirty form is not persisted, as today. **New behaviour (S3, in `Inspector.tsx`, #61's):** while the editor is dirty, a `beforeunload` handler asks the browser to confirm leaving; `web/` has none today. S1 asserts only the in-app legs of P8 against today's Inspector. | AC-P8: dirty form × {close panel, switch to Capture, switch to Review, switch to List, reload}, each with Cancel and Discard; zero knowledge writes. |
| P9 | Map ↔ List switch (#8 §8.4 "View switching") | Map → List passes the active comparison reference and selected canonical ID to `/list`; List → Map passes them back. Each renderer restores its own state: the map its camera (P4), the List its expansion and scroll (#53's `listState`). An ID that does not resolve shows the missing-entity notice. Neither direction writes. | AC-P9 (once #53 is on `main`) |
| P10 | Navigation context kept | Focus node (`/graph/:id`), domain filter (`/map/:domain`), depth, expanded and collapsed branches, and the Back-to-context stack (today `runs`, after 8D #8 §7's `NavigationContextStack`) survive panel open/close, drawer open/close and Explore ↔ Capture (same mount). Across Explore ↔ Review they survive as today: path and URL keys are kept, `runs` lives above the swap. #61 adds no second stack. | AC-P10: Back to context after a Review round trip returns to the pre-jump camera and selection. |
| P11 | Navigator filters kept | The perspective filter (`usePerspective`, URL) and "Frontier only" survive drawer close/reopen, intent switches and reload. "Frontier only" is local state today; S1 moves it to `localStorage` (`explorer.nav.frontierOnly`) because the drawer now unmounts when closed. | AC-P11 |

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
2. **From an agent**: a mount point (`web/shell/CaptureIntent.tsx` renders `<AgentCaptureSection/>` when it exists). The content is #42's (`web/capture/*`, #42 slice S2 per its §13.1). Until #42 S2 lands, the tab is absent, not a placeholder that pretends to work. *(#95 note: #42 S2 is on `main`, so S4 includes this tab. It mounts `AgentConnect`, the capture upload and Recent as they are after #95 O2, and honours the `captureTab`/`focus` router state from [#42 §16.3](./spec-agent-capture.md#163-entry-fix-verificationuri-and-agentsmd).)*
3. **Recent**: the conversation thread with turn status, plus #42's Recent captures list later. It links to Review; it is a list of receipts, not a review surface.

Truthful states: processing, no-op ("Nothing new to add"), failed with Retry, rejected attachment with the reason, and AI unavailable. A submitted input shows "Draft ready — Review" which opens that input (two actions from Capture). Closing Capture never discards or submits.

---

## 8. Review intent (with #7 and #29)

Review is #7's Diff Workspace with less chrome around it, not a new review UI.

- **Kept exactly** (#7 §4.4, #35/#54 invariants): Comparison Bar labels and counts, Before/Diff/After, lenses and layers, the Review Bar's "N selected of M approvable", Accept selected / Accept all / Reject selected / Discard input, dependency prompt, perspective confirmation (the #54 retry fix), conflict and "changed since you opened it" banners with Refresh & re-review, Retry, hidden-change counts, evidence, Edit before accept, blocked operations list.
- **Changed**: the Conversation column is gone from Review; conversation is reachable through Capture. The Change Inspector renders in the Context panel. The Diff Navigator is a 240 px drawer, open by default **only in Review**, collapsible. Unrelated Explore controls (Navigator drawer, + Node, Explore) are hidden in Review; safety controls are never hidden.
- **#29 instrumentation** (designed in #66/#67, not implemented yet): #67 will record `reviewOpened()` when the Diff Workspace *opens the since-last-visit comparison*, and the visit header `X-Explorer-Client: web` will be added in `web/api.ts` by #29 slice 3. #61 keeps that comparison opening in one place (Diff Workspace mount with `compare=last_seen`), and the Review menu's row navigates there instead of rendering its own summary. Opening the Review menu is not `reviewOpened()`, and neither is the What's Changed chip's summary fetch. #61 never edits `web/api.ts` headers. Because that beacon is a non-GET, #61's E2E allowlists it explicitly (§5) instead of asserting zero requests.

---

## 9. Quiet canvas (with #8)

The canvas itself is #8's: §5.1 already specifies low-noise cards, progressive edge labels (hidden at rest, shown on hover, selection, changed diff edges and L4), and §7 the camera stack and no remounts. #61 **does not edit `GraphCanvas.tsx`** before 8D merges and does not add a layout algorithm. The Map HUD (§3.1) sits beside the canvas, not in it, and its camera slot is 8D's to fill. #61's only canvas asks, filed for 8D or for a small post-8D #61 slice with the #8 owner's agreement: minimap off by default with a toggle in the map-local controls, and a legend reachable from `?`. Until 8D, Explore keeps today's canvas; the width win comes from the shell alone.

---

## 10. Change boundaries and file ownership

"Owner" is the task that writes the file in that area. Any other task needs the owner's agreement in its PR thread before touching it. **No task edits another task's branch.**

| File | Owner after this design | What #61 may change | What #61 must not change |
| --- | --- | --- | --- |
| `web/App.tsx` (top bar, routes) | **#61** (top bar); routes shared | Top bar contents, overflow, intent switch, `/?intent=capture` redirect | Route paths, `ProposalRedirect`, `Notice` |
| `web/pages/GraphPage.tsx` | **#61** shell composition; **#8 (8D)** the `canvas={…}` subtree | Toolbar → Map HUD, MapSidebar → drawer, modals → panel, conversation hoist, intent wiring. **One exception, needs the 8D owner's ack:** S2 sets the Explore `cameraId` on plain `/map` (P4) | The `GraphCanvas` element, its props and key, `runs`/Back-to-context logic (8D's) |
| New `web/shell/MapHud.tsx` | **#61** (frame, scope, counts, perspective status, Depth); **#8 (8D)** the camera slot's content | The HUD frame and its non-camera content; before 8D, mounting today's Back-to-context button in the slot | The slot content after 8D; React Flow controls |
| `web/components/Workspace.tsx` | **#61** | Grid, slots (`rail`, `contextPanel`), drawers; slot API change needs a note to the #7/#8 owners | — |
| `web/components/Inspector.tsx` + new `NodeReader.tsx` | **#61** (structure); **#8 8C.1/8D** the Evidence section content; **#3** provenance rows | Reader/editor split, disclosure | Mutation calls, confirmations, attribution semantics |
| `web/diff/ReviewBar.tsx` | **#7** | Nothing in S1–S3. If a compact layout is needed, one additive `layout` prop via a PR the #7 owner reviews | Buttons, labels, disabled logic, alerts, counts |
| `web/diff/DiffWorkspace.tsx` | **#7** | The `conversation` prop removal and the `inspector` → Context panel slot, in S2. Its own `GraphCanvas` stays (P4, SD1) | Its canvas element, comparison, review, decisions, Mark as seen, the future `reviewOpened()` location (#29) |
| `web/conversation/ConversationPanel.tsx` | **#9** (content); **#61** (layout) | Remove `usePanelLayout`/rail/`drawer` layout code; export the composer and thread as content for the Capture panel | Composer state, draft persistence, submit/retry/cancel, i18n |
| `web/components/MapSidebar.tsx` | **#61** | Becomes Navigator drawer content | Perspective filter semantics |
| `web/components/GraphCanvas.tsx` | **#8** | Nothing (§9) | — |
| `web/pages/HomePage.tsx`, `web/components/FirstRun.tsx` | **#29** (activation) | Only what D1 decides, with #29's activation E2E green | Empty state, sample workspace, getting-started |
| `web/api.ts` | shared | Nothing | The future `X-Explorer-Client` header (#29 slice 3) |
| `e2e/helpers.ts`, new `e2e/fixtures/` | **#7** (helpers); **#61** (new `e2e/fixtures/mapFirst.ts`, a new directory) | Add `watchKnowledgeWrites` next to `watchWrites`; existing helpers unchanged | Existing helpers' behaviour |
| `src/domain/viewState.ts` | **#7** | Add one replace-mode key `intent` (S1), reviewed by the #7 owner | Existing keys and history modes |
| `web/styles.css` | shared | Own `/* shell */` block; replace the `.workspace` 3/4-column rules | Other tasks' blocks (#53's list styles, #7's diff styles beyond the grid) |
| New `web/shell/*` (except the HUD camera slot) | **#61** | Everything | — |
| `web/capture/*` | **#42** | Nothing; #61 mounts its exported sections | — |
| `web/list/*`, `web/commands.ts`, `src/projection/*` | **#8 (8C)** | Nothing | — |

**Owner acknowledgments required (resolves review SD4).** These are prerequisites of the slice named, recorded as a comment by the owning task in that slice's PR (or in the owner's PR thread, linked). This design PR does not claim them.

| Ack | From | Needed before | Fallback if refused |
| --- | --- | --- | --- |
| A1: History moves from the map toolbar to the overflow menu and the Review menu (#7 §4.4 lists it as a map-toolbar control) | #7 owner | S1 merge | Keep a History button in the Map HUD; AC-R1 still holds |
| A2: Diff Navigator becomes a collapsible drawer (#7 §4.4 slot `Workspace.leftSidebar`), Change Inspector moves into the Context panel | #7 owner | S2 merge | Keep #7's docked 220 px Navigator and 280 px Change Inspector column in Review; only the Conversation column leaves. Canvas 940 px (65.3%) at 1440 and 780 px (60.9%) at 1280 (§3.2) |
| A3: `intent` key in `src/domain/viewState.ts` | #7 owner | S1 merge | Keep `intent` in a shell-local URL parser that preserves unknown keys |
| A4: Explore `cameraId` on plain `/map` (P4) and the HUD camera slot (§3.1) | #8 owner (8D) | S2 merge | AC-P4b is deferred to 8D, which delivers #8 §7's per-view camera |
| A5: merge order between #61 S1/S2 and 8D (§11) | #8 owner | S1 start | Whichever merges second rebases; see §11 |
| A6: `/list` inside the shell top bar; the top-bar List link becomes the Map \| List switch; a Capture overlay over `/list` (§4.1) | #8 owner (8C) | S1 merge (top bar); S4 merge (Capture on `/list`) | `/list` keeps its own page under the shell top bar, and Capture from `/list` navigates to `/map?intent=capture` carrying `sel` |

---

## 11. Coordination rules and merge order

**#8 (task `6fd6f036-…`, PR #53 = 8C, then 8C.1, then 8D).**
- #61 respects #8 §8.4: both renderers use the same commands; view switching passes the comparison and selected canonical ID; navigation and reload never touch head, decisions or `last_seen`. #61 adds no read model or command.
- #61 respects §13.1: 8D owns the canvas, camera stack and offscreen indicators; #61 builds no second camera or review UI.
- **Order:** #53 (8C) is on `main` (`d9713b47`), so S1 starts from it and replaces its top-bar List link with the Map | List switch (A6). 8C.1 (evidence command) is independent; its Inspector UI goes into the Evidence section #61 S3 creates: if 8C.1 lands first, S3 moves its control there; if S3 lands first, 8C.1/8D add to that section.
- **#61 S1/S2 vs 8D (needs the #8 owner's ack, A5).** #8 §13.1 lets 8D start after 8A–8C and says nothing about #61, so #61 does not impose an order. **Proposed:** whichever of #61 S1 and 8D is ready first merges first, and the other rebases. If 8D is first, #61 S1 builds the Map HUD around 8D's controls and fills the camera slot with 8D's Back to Context from the start. If #61 S1 is first, 8D moves its Back to Context and offscreen pills into the HUD slot. #61 does not touch the `canvas={…}` subtree, so either way the conflict is limited to imports, props threading and the HUD slot.

**#7 (Review Bar and canvas encodings).** Review Bar and Change Inspector semantics, diff encodings and URL keys stay #7's. #61 S2's DiffWorkspace edits are layout-only and are reviewed against #7 §4.4; the moves that change #7 §4.4's placement (History, Diff Navigator, Change Inspector, the `intent` key) need A1–A3. The existing #7 E2E suite (`e2e/diff-*.spec.ts`) stays green; where only a selector changes because a column moved, the PR says so line by line, and no assertion is weakened.

**#29 (task `2d04943d-…`).** Pilot hooks per #66/#67: #61 keeps the since-last-visit comparison opening in one place (§8) and never touches `web/api.ts` headers. The activation suites (`pnpm e2e:activation`, `tests/e2e/activation.*`) stay green in every slice. The #61 before/after task comparison (§13 AC-U1) is a developer measurement; real user validation stays #29's.

**#42 (task `15c66fe5-…`; design merged as #68).** #42 owns the content of the Capture "From an agent" and "Recent captures" sections and the "from agent capture" badge; #61 owns the mount point, tabs, panel and the `/?intent=capture` mapping. **Order:** #61 S4 (Capture panel) merges before #42 S2, which then mounts into it. If #42 S2 is ready first, #42 §13.1's fallback applies (sections exposed from the existing import entry, no new route) and #61 S4 moves them. **#95 (first-run memory, [#42 §16](./spec-agent-capture.md#16-first-run-bring-in-memory-from-your-ai-tool-95))** sets the order for the shared files: #95 O1 (`Landing`, `AgentConnect`) and O2 (`CapturePanel`, the first-memory card on empty Home) merge before S4, and S4 rebases on them. S6 rebases on O1–O3 and keeps the card as the empty-workspace landing content.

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
| **S1 Shell** | Top bar + overflow + intent switch (Explore/Capture only), rail + Navigator drawer, single Context panel (Node reader placeholder = today's Inspector), Map HUD replacing the map toolbar, ConversationPanel layout hoist (mounted once), breakpoints, `intent` URL key, `watchKnowledgeWrites`, F100 fixture, measure-script states; HUD keeps today's pending pill, Changes and History (SD5); preservation | #53 (on `main`); A1, A3, A5, A6 | **Explore/Capture legs only**, because the Review intent and menu arrive in S2: AC-W1, AC-W2; AC-W3 and AC-W4 for Explore, node-selected, Navigator-open and Capture states; AC-P1–P3 and AC-P4a over Explore ↔ Capture, panel/drawer toggles and reload; AC-P6 (Explore ↔ Capture ↔ today's Changes entry, Map → List → Map, reload); AC-L1; AC-P8 in-app legs against today's Inspector (close panel, Capture, List); AC-P9; AC-P11; existing suites green; `after-S1` measurements and the axe baseline |
| **S2 Review intent** | Review menu (all inputs + since last visit + History), Diff Workspace in the shell (no conversation column, Change Inspector in the panel), Explore `cameraId`, P4b, P7 | S1; A2, A4 | AC-R1–R3, AC-F1–F4, AC-L2, AC-P4b, AC-P5, AC-P7, AC-P10, and the **Review legs** of AC-W3, AC-W4, AC-P1–P3 and AC-P8 |
| **S3 Read-first Inspector** | NodeReader, editor split, disclosure, Evidence section slot, edge reader | S1 (parallel with S2 after S1; serial merge) | AC-M1–M3, AC-F2, AC-F3 |
| **S4 Capture intent** | Capture panel with Paste/upload + Recent, truthful states, #42 mount point | S1 | AC-C1–C3, AC-L3, AC-P6 |
| **S5 Quiet canvas asks** | Minimap toggle / legend, if #8 agrees | 8D merged | AC-Q1 |
| **S6 Landing, docs, after-report** | D1 outcome, README/getting-started/shortcuts, final measurements at all viewports, 100/1,000-node runs, before/after task table | S1–S4 | AC-S1–S2, AC-U1, all suites |

---

## 14. Acceptance

### 14.1 Fixtures (real persisted data through the public API; no mocks, no static HTML)

| Fixture | Built from | Contents |
| --- | --- | --- |
| **F100** (`seedMapFirst100(api)` in new `e2e/fixtures/mapFirst.ts`, S1; `e2e/fixtures/` is a new directory) | #8's `extended()` 120-node bilingual graph (`tests/fixtures/bilingualExplorationFixtures.ts`, an in-memory `Graph`) converted by the builder, plus explicit state steps (below) | ≥ 100 nodes, 3+ domains, Chinese/English titles, 9-level spine, cross-links, cycles, `contradicts`, frontiers, sources with anchors, external/AI perspectives, ≥ 3 open inputs (one stale, one partly accepted, one plain pending), one `no_change` input |
| **F1000** (S6) | #7/#8's shared `seedLarge` (`scripts/seed-diff-fixture.mjs`, 1,085 nodes, 5 domains, 12 levels, distant changed branches, ghosts) + two pending inputs | Shared with #7/#8 scale runs, so all three measure the same graph |

**F100 builder steps** (all through the public API with the existing `httpApi`/`createPatch`/`acceptAll` helpers from `scripts/seed-diff-fixture.mjs`; the builder is `.ts` because the `workspace` project compiles `e2e/` with `tsconfig.e2e.json`):

1. **Graph.** Map every `extended()` node to an `add_node` op (id, type, title, body, domain, frontier, position) with `claimAttribution` carried over (personal by default; the builder sets `external` on one domain's evidence nodes and `ai` on another's hypotheses so both perspectives exist) and every edge, including `contradicts`, to an `add_edge` op with `dependsOn` its endpoints. One `POST /api/patches`, then `acceptAll`.
2. **Sources with anchors.** One `POST /api/imports` (`kind: "markdown"`, `extractor: "structural"`, `origin: "external"`) whose headings match three existing nodes, accepted with `acceptAll`, so those nodes gain a source and an anchor quote.
3. **Plain pending input.** `createPatch` with three `add_node` ops under existing nodes; left open.
4. **Partly accepted input.** `createPatch` with four ops; `POST /api/proposals/:id/decisions` with `accept: [first op id]`; left open.
5. **Stale input.** `createPatch` with an `update_node` on node X; then `PATCH /api/nodes/X` directly, so the input's base is behind for that node.
6. **`no_change` input.** Repeat step 2's import with identical content; it resolves to `no_change` (#9 §4.5), as `seedSmall`'s B3 does.
7. **Self-check.** The builder reads `GET /api/proposals` and each `GET /api/proposals/:id/diff` and throws unless it sees ≥ 3 open inputs including one with an accepted decision and one reported stale, plus the `no_change` one; and `GET /api/graph` has ≥ 100 nodes. The fixture fails loudly instead of silently seeding something weaker.

### 14.2 Browser E2E scenarios

All in `e2e/map-first*.spec.ts` (workspace project: one fresh dev server and D1 per file, as the #7 suites).

| ID | Scenario | Pass condition |
| --- | --- | --- |
| AC-W1 | Fresh context, `/map`, 1280×800 and 1440×900, F100 | canvas ÷ workspace ≥ 0.80; Context panel and Navigator closed; no side column with generic help |
| AC-W2 | Same at 1024, 768, 390 | no sideways page scroll (`scrollWidth ≤ clientWidth`); every critical control **visible, or operable through a visible menu** (S1: intent switch, Search, overflow, Map | List, the HUD's pending pill and "Map actions ⋯" always visible; Changes, History, + Node and the other HUD actions visible at ≥ 768 and reachable through "Map actions ⋯" below; S2 adds the Review button and its count, always visible); drawers open/close and return focus |
| AC-W3 | Open Node panel and Navigator (S1); then in Review, Navigator and Change panel (S2) | at most two expanded side regions at any width |
| AC-W4 | Light and dark, axe (`@axe-core/playwright`, already a dev dependency) | (1) **no** serious/critical violations whose target is inside the new shell regions (`[data-shell]`: top bar, rail, Map HUD, Context panel, drawers, Review menu); (2) elsewhere, **no new** serious/critical violations compared with a baseline axe run that S1's first commit records, before any UI change, against its merge-base with `measure-layout.mjs --axe` (rule id + target, committed as `docs/acceptance/61-map-first/baseline-axe/axe.json`). No axe baseline exists today, so pre-existing violations outside the shell are reported, not gating |
| AC-R1 | From fresh Explore, count clicks | Since-last-visit diff in 2; each of ≥ 3 pending inputs in 2 (menu lists all); History in 2 |
| AC-R2 | Review an input: select ops, accept selected with source evidence visible, reject one, edit one, accept with dependencies | decisions applied exactly as today; head advances once per decision batch; nothing auto-approved |
| AC-R3 | Leave Review mid-selection, switch to Explore and Capture, return | selection restored (P7); open confirmations show "Nothing was applied"; `last_seen` unchanged |
| AC-F1 | **Stale review 409**: open an input, change a node it touches through `PATCH /api/nodes/:id` from the test's API context, Accept selected | 409 conflict banner, **no write** (head seq and proposal decisions unchanged), Refresh & re-review restores a reviewable state; perspective-confirmation retry (#54) still required where it applies |
| AC-F2 | **Validation error, no write**: Node editor with an empty title; Capture with an unsupported `.pdf` attachment and an over-limit file | inline error; input preserved; `watchKnowledgeWrites` records at most the one rejected request and its response is 4xx; head seq unchanged |
| AC-F3 | **Cancel writes nothing**: + Node dialog Cancel; Editor Cancel/`Esc`; Delete confirm dismissed; Merge confirm cancelled; perspective "Keep separate"; dependency "Cancel"; Discard-changes prompt Cancel | `watchKnowledgeWrites` records 0; head seq, proposals (P3 endpoints) and `last_seen` unchanged; form text still there |
| AC-F4 | Network failure while opening Review (route the comparison GET to fail once) | explicit error with Retry; decisions stay disabled until it loads; nothing written |
| AC-P1–P3 | Switch Explore ↔ Capture ↔ Review, open/close panels and drawers, resize, reload (F100) | P1–P3 of §5: `watchKnowledgeWrites` = 0; head seq, `last_seen` and the P3 endpoints deep-equal before/after |
| AC-P4a | Panel open/close, drawer open/close, Explore ↔ Capture | `.react-flow__viewport` transform equal; `data-canvas-instance` unchanged |
| AC-P4b | Pan/zoom, Explore → Review → Explore; and Review → Explore → Review | each view's transform restored (±1 px, zoom ±0.001) |
| AC-P5 | Select in Explore, open Review of an input that contains it, back | `sel` carried and restored; a non-resolving ID shows the missing-entity notice |
| AC-P6 | Type + attach, switch intents, Map → List → Map, reload | text and attachment present; `POST /api/conversation/turns` count = Send clicks |
| AC-P7 | Tick ops, leave Review, return; then change the input via API and return | ticks restored; after the change they are dropped with a notice |
| AC-P8 | Dirty Node form × {close panel, Capture, Review, List, reload} × {Cancel, Discard} | Cancel keeps text and stays; Discard drops only the form; `watchKnowledgeWrites` = 0 |
| AC-P9 | Select in Map, switch to List and back, with and without a comparison | comparison and selection carried; List expansion/scroll and map camera restored; 0 knowledge writes |
| AC-P10 | Focus a deep node, set depth, collapse a branch, jump via the Review menu, Back to context | camera, focus, depth, collapse and selection as before the jump |
| AC-P11 | Set perspective filter and Frontier only, close/reopen drawer, switch intents, reload; repeat at 390 px with each filter alone and both together | both filters still applied; at 390 the scope label shows "Filtered" for perspective only, Frontier only only, and both, the menu's accessible name lists the active filters, and the live region announces each change; with no filter the marker is absent |
| AC-M1 | AI disabled (dev entry): create on empty canvas, add branch, edit fields, connect, retype and remove relation, delete with confirm, merge with impact confirm, set/clear frontier, perspective correction, inspect sources/history, drag/pin, reload | all succeed via the new UI in ≤ 2 actions from a selected node; positions persist |
| AC-M2 | Historical node (`/claims/:id/at/:seq`) and a ghost in Review | no Edit control; "Historical — read only" |
| AC-M3 | Keyboard only: select, read, edit, save, `Esc`, all intents | every action reachable; focus visible and returned |
| AC-C1 | Capture: paste text → draft ready → Review in 2 | proposal created once; review reached |
| AC-C2 | Capture no-op and failed input | "Nothing new to add" / failed with Retry; no duplicate proposal |
| AC-C3 | `/?intent=capture` deep link | *Superseded by #95 ([#42 §16.3](./spec-agent-capture.md#163-entry-fix-verificationuri-and-agentsmd) E2, AC-O1):* with ≥ 1 node, Capture opens on *From an agent* with the code box focused; with 0 nodes, it goes to Home's first-memory card. In-app Capture entries still focus the composer |
| AC-L1 | (S1) Keyboard only on `/list`: Tab to the intent switch, Search, Map \| List and overflow; switch List → Map → List with a selection and a comparison | top bar reachable and operable by keyboard; `compare` and `sel` carried both ways; on arrival focus is inside the List tree with a visible focus indicator (which row gets it is #8's roving-focus behaviour, `ListTree`; #61 does not change it), and on the map focus lands on the selected node; 0 knowledge writes |
| AC-L2 | (S2) Keyboard only on `/list` with a selected row: open the Review menu, choose since-last-visit and then a pending input | each row opens `/map?view=diff&compare=…` with `sel` carried; since-last-visit is the same Diff Workspace opening as from the map (the one place #29's `reviewOpened()` will fire); `last_seen` unchanged; 0 knowledge writes |
| AC-L3 | (S4) Keyboard only on `/list`: open Capture, type, close, reopen | with A6: Capture overlays the List, focus trapped, `Esc` returns focus to the invoker, draft kept, List panes keep their width; without A6 (fallback): Capture navigates to `/map?intent=capture` carrying `sel`, draft kept |
| AC-S1 | F100 and F1000 at 1440: overview, focus a deep branch, open a distant change from the Review menu, Back to context | readable titles; camera restored; hidden-change counts visible; record mounted `.react-flow__node`/`__edge` counts and latencies (first render, intent switch, panel open, Review open) |
| AC-S2 | F1000 panel toggle, Explore ↔ Capture, Explore ↔ Review | no canvas remount within a view (AC-P4a's marker); camera restored across the Review swap (AC-P4b); p95 panel open < 100 ms and intent switch < 200 ms on the recorded machine (design target, reported, not a CI gate) |
| AC-Q1 | (S5) minimap toggle | default off; toggle persists |
| AC-U1 | Developer before/after: find topic, read node, capture, review, manual edit, resume frontier | steps and time recorded for baseline vs after; labelled developer measurement, not a user study (#29) |

### 14.3 Exact commands

| Gate | Command |
| --- | --- |
| Typecheck | `pnpm typecheck` |
| Unit | `pnpm test` (adds `tests/viewState.test.ts` cases for `intent` and its precedence with `view` (§4.1), `tests/shellState.test.ts` for panel/drawer state, the P7 key and the `watchKnowledgeWrites` allowlist classification) |
| Build | `pnpm build` |
| Layout & width (AC-W1–W4) | `pnpm exec playwright test --project workspace e2e/map-first-shell.spec.ts` |
| Review & failure paths (AC-R*, AC-F*) | `pnpm exec playwright test --project workspace e2e/map-first-review.spec.ts` |
| Preservation (AC-P*) | `pnpm exec playwright test --project workspace e2e/map-first-preserve.spec.ts` |
| Manual editing, AI off (AC-M*) | `pnpm exec playwright test --project workspace e2e/map-first-manual.spec.ts` |
| Capture (AC-C*) | `pnpm exec playwright test --project workspace e2e/map-first-capture.spec.ts` |
| List in the shell (AC-L*) | `pnpm exec playwright test --project workspace e2e/map-first-list.spec.ts` |
| Scale (AC-S*) | `pnpm exec playwright test --project workspace e2e/map-first-scale.spec.ts` (writes `e2e/artifacts/map-first-perf.json`) |
| One scenario | add `-g "AC-F1"` (each test title starts with its ID) |
| Measurements and screenshots | `node docs/acceptance/61-map-first/measure-layout.mjs --out docs/acceptance/61-map-first/after-S<n>` (S1 extends the script: states `capture`, `node-selected`, `navigator-open`, `review-menu`; `--fixture small\|f100`; `--axe`. The before/after comparison table always uses `--fixture small`, the same `seedSmall` data as the baseline; F100 numbers are reported in a separate table and never compared with the baseline) |
| No regression: #7 | `pnpm exec playwright test --project workspace 'e2e/diff-.*\.spec\.ts'` (the filter excludes the new `map-first-*` specs) |
| No regression: #9, #3, Inspector, merge | `pnpm e2e:app` |
| No regression: #29 activation | `pnpm e2e:activation` |
| No regression: #8 | `pnpm exec playwright test tests/e2e/naturalExplorationMap.spec.ts` (8C's spec, on `main` since #53; 8D extends it) |

Each implementation PR pastes the command outputs, the measurement table for its slice, and the screenshots.

---

## 15. Risks

| Risk | Mitigation |
| --- | --- |
| Hot-file conflicts with 8C's code on `main` (`App.tsx` List link, `styles.css`, `web/list/*`), 8D (`GraphPage.tsx`), #42 S2 (Capture), #29 slice 3 (`DiffWorkspace`, `api.ts`) | §10 ownership, §11 order, #61 stays out of `canvas={…}`, `api.ts` and review semantics |
| Hoisting the composer creates two live instances or a resubmit | Mounted once in the shell; AC-P6 counts turn requests per Send |
| Moving columns breaks existing #7/#9 E2E selectors | Change selectors only, listed per line in the PR; never weaken assertions |
| Docked panel hides the selected node at the canvas edge | No auto-pan (camera invariant); the reader offers "◎ Center" as today |
| ≥ 80% holds only for the fresh default | Stated as such (§3.2); active panels are measured and reported, not hidden |
| Activation measurement drift if the landing route changes | D1 recommendation keeps first run on Home; `pnpm e2e:activation` gate |
| 1,000-node runs are slow or flaky | Share #7/#8's `seedLarge`; perf numbers are reported targets, not CI gates |
| Disclosure hides something a user relied on | Every command ≤ 2 actions (AC-M1); section state remembered |

---

## 16. Review rounds 1–3: spec decisions taken in this document

The first review ([round 1](https://github.com/jerryleooo/explorer/pull/70#pullrequestreview-6293342255)) raised four spec decisions the second ([round 2](https://github.com/jerryleooo/explorer/pull/70#pullrequestreview-6293600006)) two more, and the third ([round 3](https://github.com/jerryleooo/explorer/pull/70#pullrequestreview-6293635217)) one. They are design choices inside #61's scope, so this document takes them and says where; the owner acknowledgments they depend on are listed in §10 (A1–A6) and are prerequisites of the named slices, not of this PR.

| SD | Question | Taken | Where |
| --- | --- | --- | --- |
| SD1 | P4/AC-S2: one shared canvas vs camera preserved | **Camera and selection preserved per view**; no canvas hoist, because a shared canvas would rewrite 8D's subtree and #7's `DiffWorkspace`. No remount only within a view | §5 P4, AC-P4a/b, AC-S2 |
| SD2 | "0 non-GET" vs pilot beacon and layout writes | **Fail-closed allowlist** of presentation/measurement writes; everything else is a knowledge write; state checks are primary | §5, `watchKnowledgeWrites` |
| SD3 | HUD and Back-to-context ownership | **#61 owns a DOM HUD beside the canvas; 8D owns its camera slot**; React Flow controls untouched | §3.1, §9, §10 |
| SD4 | #8 order and #7 History placement | **Owner acks A1–A5 with fallbacks**; no imposed order with 8D | §10, §11 |
| SD5 (round 2) | Where + Node, Explore next layer, Focus, Collapse go between S1 and S3 | **HUD buttons from S1, with today's handlers**; Focus/Collapse/Explore move to the Node reader in S3; + Node stays in the HUD; a canvas empty-area action is only an ask for 8D | §3.1 table |
| SD6 (round 2) | Is `/list` inside the shell | **Yes for the top bar and intents; the List body stays #8's** (A6 with fallback) | §4.1, §10 |
| SD7 (round 3) | Where Review rows go from `/list` | **Always to the map Diff Workspace**, keeping #29's `reviewOpened()` in one place; the List's own review stays #8's | §4.1 |

---

## 17. Decisions for Jerry (open; recommendations, not decisions)

| # | Question | Options | Recommendation |
| --- | --- | --- | --- |
| **D1** | Default landing route | (a) Keep Home at `/`; map-first applies to `/map`. (b) `/` redirects to `/map`; Home's cards (continue exploring, what changed, pending inputs) move into the Navigator and Review menu. (c) Empty workspace or first run lands on Home (#29 activation unchanged); a workspace with ≥ 1 node lands on `/map`. | **(c)**: returning users get the map; first-run activation and its measurements stay valid. |
| **D2** | What selecting a node does | (a) Opens the docked Context panel with the reader (canvas narrows, ~72% at 1440). (b) A small peek card on the canvas; "Details" opens the panel. (c) The panel always overlays the canvas. | **(a) at ≥ 1280, overlay below**: one consistent place for detail, accessible, no camera move. |
| **D3** | Navigator (maps, frontiers, materials, perspective) default | (a) Closed rail with counts on a fresh session; remembers the user's choice. (b) Open by default: 80.0% at 1440 but **77.5% at 1280**, so it misses AC-W1 there. (c) Open only on the first visit (then the first visit misses AC-W1 at 1280). | **(a)**: compact navigation, meets AC-W1 at both widths, and the frontier count stays visible on the rail. (b) would need the 1280 target relaxed. |
| **D4** | Leaving Review mid-review | (a) Restore the per-op selection on return within the session if the preview is unchanged. (b) Always start fresh. | **(a)**: no lost work; stale previews are dropped and said so. |
| **D5** | Where Map/List (from #53, today a top-bar List link) lives | (a) Map \| List switch in the top bar. (b) In the overflow menu. (c) In the Navigator. | **(a)**: List is #8's accessible equivalent of the map and should be one action away. |

---

## 18. Authorization limits

Docs only. No implementation, no deployment, no `pnpm deploy`, no `--remote` migration, no paid model run. The baseline used only the local dev entry with its always-failing stand-in AI.
