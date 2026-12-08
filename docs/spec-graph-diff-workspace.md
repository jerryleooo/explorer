# Spec & TD: Graph Diff Workspace — In-Place Change Review, Per-Input & Since-Last-Visit Comparison, Diff-Aware Navigation

- **Issue:** [jerryleooo/explorer#7](https://github.com/jerryleooo/explorer/issues/7)
- **Foundation:** [#6](https://github.com/jerryleooo/explorer/issues/6) — [`docs/spec-versioned-graph-diff.md`](./spec-versioned-graph-diff.md) (PR #10). #6 is authoritative for revisions, patches, decisions, diffs and the last-seen cursor. #7 is a **consumer and UI**; it never computes its own knowledge diff.
- **Coordinates with:** [#8](https://github.com/jerryleooo/explorer/issues/8) (natural map: stable incremental layout, semantic zoom, camera primitives, multi-view projections), [#9](https://github.com/jerryleooo/explorer/issues/9) (conversation input; depends on #7)
- **Product PRD:** [jerryleooo/business#97](https://github.com/jerryleooo/business/issues/97) — "Graph First, Chat as Input, Diff as Feedback"
- **Attribution principles:** [#3](https://github.com/jerryleooo/explorer/issues/3), [`docs/spec-source-claim-attribution.md`](./spec-source-claim-attribution.md)
- **Status:** Design Review (Stage 1)

## 1. Product Boundary & Goal

Per business#97, the **map itself** is the primary way to understand change. Right after each input, and whenever the user returns, they should see in place what is new, what changed and why. A separate imported subgraph or a textual activity log does not meet this bar.

Today (`main` @ `6bb4a44`, with #6 specified but not yet implemented):

- `web/pages/ProposalPage.tsx` shows a proposal as a **separate route and subgraph**: draft rows plus "existing" context, a `Review Graph Diff` modal with checkboxes over **draft nodes only**, and `acceptProposal(id, nodeIds?)`. It cannot show updates, removals, merges, frontier transitions or a link between two existing nodes. After acceptance it navigates away, so the user never sees the actual resulting change.
- `web/pages/GraphPage.tsx` has no notion of a revision, a baseline or a change. `HomePage` "Continue exploring" knows nothing about what changed since the last visit.
- `web/components/GraphCanvas.tsx` has two stability hazards. (a) Dagre fallback positions are computed over the **currently shown** subset (`layout(shownNodes, shownEdges)`, line 134), so filtering or changing the visible set can move unpinned nodes that have no persisted `x/y`. (b) `fitView` on mount (line 207) re-fits the whole graph whenever the canvas remounts, for example on a route change.
- Nothing in the UI distinguishes draft state from accepted state beyond a "draft" card class.

**Goal of #7:**

1. One **Diff Workspace** built into the existing `GraphPage` / `GraphCanvas` / `Workspace` / `Inspector`. It offers **Before / Diff / After** modes over an explicit comparison (base → target), and it is the default after an input.
2. **Two required comparisons, always kept distinct and labelled:**
   - *per-input*: this input's recorded pre-input revision → its proposed draft or its accepted result;
   - *since last visit*: the persisted last-seen accepted revision → the current accepted head.
   Selected historical revisions are a third, secondary comparison.
3. **In-place review:** select, accept, reject or edit individual #6 patch operations, with their dependencies and conflicts. After commit the workspace shows the actual committed result. Rejected changes never appear in the accepted map.
4. **Diff-aware navigation (P0):** Focus on Changes, a Diff Navigator organised by region, three Graph Lenses, offscreen and collapsed aggregates, and Back to Context. Every change is discoverable on a 1,000+ node map without manual search or panning.
5. **Return experience:** a compact "What's changed since your last visit" entry with Review, an explicit Mark-as-seen action, frontier continuation, and history reachable from the map.

## 2. Core Concepts (UI state over #6 data)

| Concept | Definition | Source of truth | Persisted? |
| --- | --- | --- | --- |
| **Comparison** | An explicit `(base, target)` pair with a kind and a human label. Kinds: `input-proposed`, `input-accepted`, `since-last-seen`, `revisions` | #6 `GraphDiff` (`from`, `to`, `label`, `historyComplete`) | Identity lives in the URL (§4.1). Data comes from #6 |
| **Change** | One `DiffEntry` from #6, identified by a stable **`changeId`** (see §5.1) | #6 `GET /api/diff` / `GET /api/proposals/:id/diff` | Server-derived, never stored by #7 |
| **Mode** | `before` \| `diff` \| `after` — which state of the comparison is drawn | UI | URL |
| **Lens** | `full` \| `context` (Changes + Context, default in Diff) \| `changes` (Changes Only) — which entities are drawn | UI | URL |
| **Region** | A deterministic group of changes that share a local branch/domain neighbourhood (§5.3) | Pure projection over the diff and graph | Derived, never stored |
| **Visited** | The user has navigated to or inspected a change. A reading aid only | Client | `localStorage`, keyed by comparison identity |
| **Decision** | accept / reject / edit of a patch operation | #6 `POST /api/proposals/:id/decisions`, `PATCH …/operations/:opId` | Server (#6) |
| **Acknowledgement** | Explicit "Mark as seen up to rev N" | #6 `POST /api/cursors/last_seen/ack` | Server (#6) |
| **Camera context** | `{ x, y, zoom, focusId, selection, lens, collapsed/expanded, semantic level (when #8 lands) }` | Client | In-memory history stack, per tab |

**Invariants (in addition to #6 I1–I3):**

- **W1 – Three separate verbs.** *Visited* (navigation), *decided* (approval) and *acknowledged* (last-seen cursor) are independent. Zooming, panning, changing lens or mode, dismissing an indicator, visiting every change or loading a page never decides an operation or advances the cursor. Only the explicit Accept/Reject buttons call `decisions`, and only the explicit Mark-as-seen button calls `ack`.
- **W2 – Draft is never shown as accepted.** Anything from a pending operation carries a draft encoding (§6) and a "Draft" text label wherever it appears: canvas, list, inspector and counts. A proposed comparison is never labelled as accepted. Per-input totals report *proposed* and *accepted* counts separately.
- **W3 – Positions are a function of the comparison, not of the mode or lens.** One position map is resolved per comparison (§5.4). Mode and lens only change styling and visibility. Switching them never moves an existing node or changes the viewport.
- **W4 – Counts come from #6.** Totals equal the number of unique `changeId`s in the authoritative diff. Visible and filtered counts are derived from those totals and shown separately. No count comes from client-side extraction or LLM output.
- **W5 – No mutation from viewing.** Mode, lens, view, camera, history browsing and navigation never write. The only writes are explicit decisions, explicit edits, explicit acknowledgements and the existing manual graph edits (which create #6 `manual` revisions, as today).
- **W6 – Removed entities are comparison-only.** Ghosts exist only in comparisons. They are read-only: no drag, connect, edit, delete or frontier toggle, and the Inspector shows historical values with "Removed in rev N".

## 3. Scope & Non-Goals

| Area | In #7 (P0) | Coordinated / deferred |
| --- | --- | --- |
| Comparisons | per-input (proposed + accepted result), since-last-seen, any two revisions picked from history | **P1:** temporal range presets (this input / since last visit / last week / last month / custom) resolved to explicit revision boundaries, plus a domain filter over the same diff. Core P0 comparisons do not wait for P1 |
| Canvas | Before/Diff/After on the existing `GraphCanvas`, union graph with ghosts, change encodings, aggregates on collapsed nodes, offscreen indicators, no forced fit | **#8:** layout algorithm, incremental placement of new nodes, semantic-zoom levels, node visual redesign, Fit All / Focus primitives at map scale |
| Navigation | Focus on Changes, Diff Navigator (overview, regions, list, prev/next), three lenses, Back to Context, camera history | **#8** owns the shared camera/semantic-zoom implementation. #7 defines the contract it needs (§4.4) and ships a minimal implementation on the current canvas if #8 has not landed |
| Review | op-level accept/reject/edit, accept all, dependencies, conflicts/refresh, discard, post-commit result | — |
| Return | "What's changed" card on Home and in the map, Mark as seen, frontier continuation, revision history panel | — |
| Multi-view | Diff is a projection of the canonical graph. Switching between Exploration (map) and Diff preserves selection and comparison | **#8:** dedicated Knowledge / Frontier projections |
| Input | Reuses existing producers (`ImportPanel`, explore-next) and opens their result in the Diff Workspace | **#9:** composer, conversation, Q&A. #9 embeds the #7 workspace for each input |

**Non-goals:** a generic activity dashboard on the canvas; Git branching; automatic commit of anything; a new graph library or graph DB; diff computation in the client; layout redesign; new extractor capability or agentaab changes; new knowledge semantics beyond #6.

## 4. High-Level Design

### 4.1 Routes & state model

The comparison and view state live in the **URL**, so a reload, the back button or a shared link restores the same comparison. Ephemeral state (visited set, camera stack) stays on the client.

| Route | Meaning |
| --- | --- |
| `/map?compare=input:<proposalId>&target=proposed\|accepted&mode=diff&lens=context&change=<changeId>` | Per-input comparison. `target` defaults to `proposed` while ops are pending, otherwise `accepted` |
| `/map?compare=last_seen` | Last-seen cursor → head (labels always show the resolved seqs, e.g. "Since your last visit · rev 4 → 9") |
| `/map?compare=rev:<from>..<to>` | Any two accepted revisions (from the history panel) |
| `/proposals/:proposalId` | Kept for links and legacy navigation. It renders the same Diff Workspace with `compare=input:<id>` instead of a separate subgraph page |
| `/map`, `/map/:domain`, `/graph/:nodeId` | Unchanged Exploration view. Adding `compare=…` turns on Diff without leaving the page. Removing it returns to Exploration with the same selection and camera |

`DiffWorkspace` is a state layer (`useComparison(compareSpec)`) composed into `GraphPage`. It is not a new page. It loads:

- **Diff:** `GET /api/proposals/:id/diff` (`preview` and `committed`) for inputs, `GET /api/diff?from&to` otherwise.
- **Before graph:** `GET /api/graph?revision=<from>`.
- **After graph:** for accepted targets, `GET /api/graph?revision=<to>` (or the current graph when `to = head`). For `input-proposed`, `GET /api/proposals/:id`, which is the accepted head plus materialized draft rows.

From these it derives a **union graph**: After entities, plus Before-only entities marked as ghosts, plus the change annotations. Before, Diff and After are three styled projections of that one union graph.

### 4.2 Interaction with the #6 patch/commit model

| User action | #6 call | UI result |
| --- | --- | --- |
| Import / explore-next completes | existing producers → proposal with `base_revision_seq` | Navigate to `compare=input:<id>&target=proposed&mode=diff`. For `status: no_change` (Q&A-only or no-op), show a genuine "No knowledge changes from this input" state, with no commit and no fake list |
| Select ops, then Accept selected / Accept all | `POST …/decisions { accept, reject?, idempotencyKey }` | `422 DEPENDENCY_REQUIRED` → inline "Also requires: …" with a confirm that retries with `includeDependencies: true` and lists the added ops. On success, switch to `target=accepted` and show the **actual committed diff** (`committed`). Remaining pending ops stay visible as Draft |
| Reject op(s) | `decisions { accept: [], reject }` | The op leaves the proposed overlay. Dependents are flagged "blocked by rejected op" until it is restored. No revision is created |
| Edit an op | `PATCH …/operations/:opId` | The change is re-rendered from the returned op. `editedFrom` is shown in the inspector |
| Commit races / stale base | `409 STALE_CONFLICT` / `HEAD_MOVED` | A conflict banner names the entities and `changedInSeq`. The user can **Refresh & re-review** (`POST …/refresh`). Nothing is applied silently. Conflict ops carry a "Conflict" label and are not selectable until re-reviewed |
| Discard | legacy `POST …/discard` (rejects all pending ops) | The accepted graph is unchanged. The workspace shows that the input resolved with 0 accepted changes |
| Retry after a network error | same `idempotencyKey` (one per Accept click, reused on retry) | `replayed: true` is treated as success, with no duplicate revision |
| Mark as seen | `POST /api/cursors/last_seen/ack { revisionSeq: <comparison.to> }` | The cursor moves to the **displayed** target seq, not a newer head that appeared later. Forward-only: a `422` is surfaced, never swallowed |
| Manual edit while in Diff | existing endpoints (#6 `manual` revision) | Allowed on live entities in the After/Diff modes of an accepted comparison. The comparison label becomes stale ("head moved to rev N — update comparison"), and the user decides when to re-target. No silent re-baseline |

### 4.3 UI contracts (components)

| Component | Contract |
| --- | --- |
| **ComparisonBar** (toolbar) | Explicit base → target label, e.g. "Input · notes.md · rev 4 → proposed (draft)", "Input · notes.md · rev 4 → accepted rev 5", "Since your last visit · rev 4 → 9", "rev 2 → 7". It also shows `historyComplete: false` labelling ("from baseline snapshot; earlier history not reconstructable"), the Before/Diff/After segmented control, the lens selector, a comparison switcher (this input ↔ since last visit ↔ history), and a total vs visible counts summary, e.g. "12 changes · 9 shown · 3 hidden by lens". All controls are keyboard-operable |
| **Change Summary** | Counts by type from #6 `summary` (`nodesAdded`, `nodesChanged`, `nodesRemoved`, `nodesMerged`, `edgesAdded`, `linksBetweenExisting`, `edgesChanged`, `edgesRemoved`, frontier opened/reopened/resolved/changed, `sourcesAttached`). Zero types are omitted. A comparison with only `linksBetweenExisting` reads, for example, "1 new link between existing nodes" |
| **Diff Navigator** (left sidebar, reusing the `Workspace.leftSidebar` slot) | **Overview** (regions with per-region counts and domain), a **change list** grouped by region and then by change type, previous/next region and previous/next change, a visited marker, and an approval status (Draft / Accepted / Rejected / Conflict) as a separate column. Selecting an item focuses its target (§4.4) and selects the entity. The list is a `listbox`/`tree` with roving focus. `J/K` move to the next/previous change, `Shift+J/K` to the next/previous region, `Enter` focuses, `Space` toggles selection for review |
| **Change Inspector** (the `Inspector` gains a change section) | For the selected changed entity: operation kind and `opId`, field-level before → after, the source quote and anchor with the "Open source" link, `claimAttribution` / authorship / generation / approval as separate rows (as in #3), revision seq(s), dependencies (`dependsOn` and dependents), conflict info, and Accept/Reject/Edit for pending ops. Ghosts get a read-only historical view. Merged entries show "merged into X" with re-pointed and dropped edges |
| **Review Bar** (input-proposed only) | "N selected of M pending", Accept selected, Accept all, Reject selected, Discard input. It never auto-commits. The Accept button is disabled while a decision request is in flight, to prevent double submission |
| **What's Changed card** | Shown on `HomePage` (above "Continue exploring") and as a compact, dismissible chip on the map when `diff(last_seen, head)` is non-empty. It shows the resolved rev range, short type counts, **Review** (opens `compare=last_seen`), **Mark as seen**, and up to three frontier transitions with "Continue →" (the existing frontier navigation). Dismissing it hides it for the session and **does not** acknowledge. When there are no changes it renders nothing, or a single muted line in the map |
| **History panel** | Revision list (`GET /api/revisions`) from the map toolbar: seq, kind, actor, time, input/source label, summary counts, and the baseline label. Picking two revisions opens `compare=rev:a..b`. Picking one opens `rev:(n-1)..n` |

### 4.4 Diff-aware navigation & camera contract (coordinated with #8)

#7 needs these camera primitives. #8 owns their map-scale implementation. If #8 has not landed, #7 ships them on the current React Flow canvas with the same signatures, so #8 can replace the internals without changing #7.

```ts
interface MapCamera {
  current(): CameraContext;                        // x, y, zoom, focusId, selection, lens, collapsed/expanded, level?
  push(): void;                                    // save the current context before an intentional jump
  back(): CameraContext | null;                    // restore the previous context (closest valid one if entities vanished, with an explanation)
  focusBounds(ids: string[], opts?: { padding?: number; maxZoom?: number }): void;  // region-only fit, animated unless reduced-motion
  reveal(ids: string[]): RevealResult;             // expand collapsed/filtered ancestors needed to show ids; returns what was revealed, for the visible explanation
}
```

- **Focus on Changes.** After an input, the initial camera focuses the **first region** (§5.3) at a readable zoom, with nearby unchanged context. If the user is actively navigating or editing when the result arrives (for example a long-running explore-next), show a non-disruptive "Focus on changes" action instead of moving the camera. On return (`compare=last_seen`), the same navigation applies.
- **Never** force-fit the whole graph on a revision, a mode or lens switch, or a remount. `fitView` on mount is replaced by an explicit initial-camera policy: restore the saved camera, else focus the region or selection, else fit the focused neighbourhood.
- **Distant regions** are focused one at a time. Next region calls `push()` and then `focusBounds(region)`. All regions are never fitted into one unreadable viewport.
- **Reveal.** If a change is under a collapsed branch, outside the domain or focus subset, or filtered by a lens, then `reveal()` expands only the necessary ancestors. A visible note explains what was revealed, for example "Expanded 'Cross-chain' to show 2 changes".
- **Back to Context** restores the context saved before the first jump of the current navigation run. It works with a single click and keyboard (`Backspace`/`Alt+←` outside text fields; the exact binding is an implementation choice). It never undoes decisions.
- **Aggregates and indicators.** A collapsed node or hidden branch with changes beneath it shows a change badge with unique counts by type (for example "+3 · Δ1 · −1"), drawn alongside the existing `+N nodes` toggle. Changes outside the viewport produce edge-of-viewport indicators with direction and count, each clickable to its region. Domain chips in the sidebar carry their change counts. All of them are computed from unique `changeId`s (§5.3).
- **Lenses.** `full` draws the whole current scope with the change encoding. `context` draws the changes, their endpoints, and k-hop unchanged context (default k=1, subdued). `changes` draws the changes plus the minimum structure needed to read them: the endpoints of changed edges, and labelled **context stubs** ("3 unchanged links to 'Solver latency'") where a connecting path is elided. A persistent hint says "Filtered view — unchanged knowledge hidden, not deleted". Lenses keep positions, comparison, selection and review state.

### 4.5 Multi-view

Exploration and Diff are projections of the same canonical graph and history. The view switch preserves the selected entity, the comparison identity (when switching back into Diff), the camera and the collapsed state. It writes nothing. Knowledge and Frontier projections follow #8's phasing. #7 exposes `compare` and `change` as URL parameters any projection can honour, so those projections can display diff state later without new API.

## 5. Data Derivation (client-side projections over #6 data)

All of these are **pure functions in `src/domain/`**, shared by the web app and the tests, so they can be unit-tested without a browser. None of them creates or alters a count; they only group and locate #6 entries.

### 5.1 Requirements on #6's diff response (already in #6's "Confirmed extension"; restated as #7's dependency)

- Every `DiffEntry` carries a **stable `changeId`**. It is deterministic for the same `(from, to, entityType, entityId)` comparison, and unique within the comparison.
- Entries carry `before`/`after` snapshots including **domain**, **historical coordinates**, **edge endpoints at both revisions**, `opId` (for drafts), `revisionSeq`s, attribution metadata, anchors and `betweenExisting`.
- Draft comparisons (`preview`) and committed comparisons (`committed`) are separate objects with their own summaries.

If the #6 implementation lands without `changeId` or domain/endpoint fields, the #7 PR adds them **additively in #6's `src/domain/diff.ts`**, with tests in #6's `tests/graphDiff.test.ts`. They are not recomputed in the client. #7 introduces **no migration**.

### 5.2 Union graph & status derivation — `src/domain/diffView.ts`

`buildDiffView(before, after, diff)` returns:

- union nodes and edges, each tagged `unchanged | added | changed | removed | merged-away | frontier-transition`, with `draft: boolean`;
- removed and merged entities as ghosts, drawn at their historical coordinates;
- the per-mode visibility:
  - **Before** = the Before state, without draft encoding;
  - **After** = the After state (draft-encoded when `target=proposed`);
  - **Diff** = the union, with unchanged entities subdued.

An edge-only comparison yields zero node changes and ≥1 edge change, and both endpoints stay drawn and navigable.

### 5.3 Regions & visibility — `src/domain/diffRegions.ts`

**Location.** Each change is anchored to one or more location nodes:

- a node change → the node itself;
- an edge change → both endpoints, taken from the revision where the edge exists;
- a removed or merged entity → its historical position and its historical endpoints or parents;
- a frontier transition → its node;
- `source_attached` → the claim node.

**Grouping** is deterministic and context- and domain-based, not by count:

1. Each location node resolves to `(domain, branch anchor)`. The branch anchor is its ancestor at a bounded depth along the reasoning edges (`led_to`, `derived_from`, `requires`) in the union graph. Unknown domain → "General"; disconnected → its own region.
2. Changes with the same `(domain, branch anchor)` form a region. Regions whose location nodes are within a small hop distance merge.
3. Ordering is stable: domain, then depth, then anchor title, then id.

**Multi-region changes.** A change with several location nodes in different regions (a multi-parent node, or a cross-domain edge) gets one deterministic **primary** region and is listed as a **cross-reference** in the others ("also in: AI Agents › Memory"). Totals count it once.

**Visibility.** `computeVisibility(regions, renderedIds, collapsed, lens, scope)` returns, per change: `visible | offscreen | collapsed-under:<id> | filtered-by:<lens|domain|focus>`. It also returns the reconciliation `total = visible + offscreen + collapsed + filtered` over unique `changeId`s, which the ComparisonBar and the tests assert.

### 5.4 Stable positions (W3)

The position for each union entity is resolved once per comparison, in this precedence:

1. persisted `x/y` of the live node;
2. the historical `x/y` from the #6 snapshot (ghosts and Before-only nodes);
3. the position already held in this session;
4. the #8 incremental placement near connected neighbours, once #8 lands. Until then, Dagre computed over the **full union graph of the scope** — never over the lens- or mode-filtered subset — and cached.

Mode, lens, visited state and navigation reuse the cached map. A new revision adds positions only for new entities. Layout and camera changes never create revisions (per #6).

## 6. Visual Encoding (restrained, not colour-only; light and dark mode)

| Status | Shape / line | Text label / glyph | Colour (secondary cue) |
| --- | --- | --- | --- |
| Unchanged (in Diff) | normal card, reduced emphasis | — | muted |
| Added — accepted | solid accent outline | `+ Added` | green-family accent |
| Added — **draft** | **dashed** outline, hatched corner | `+ Draft` | same hue, lower saturation |
| Changed | solid outline with a side bar | `Δ Changed` (field names on hover/select) | amber-family |
| Removed (ghost) | dotted outline, ~40% opacity, title struck through, no handles | `− Removed` | neutral/red-family |
| Merged away (ghost) | dotted outline with an arrow to the survivor | `⇢ Merged into …` | neutral |
| Frontier transition | existing `◎ frontier` pill plus a transition word | `◎ Reopened` / `Opened` / `Resolved` | existing frontier colour |
| Edge added / between existing | thicker solid line with a mid-edge `+` marker (`+ link` when `betweenExisting`) | label on hover/select | accent |
| Edge removed | dashed ghost line | `−` marker | neutral |
| Edge retyped | solid line with a `Δ` marker | before → after type in the inspector | amber-family |
| Conflict | double outline | `! Conflict` | red-family |

All pairs meet WCAG AA contrast in both `prefers-color-scheme` themes, extending `web/styles.css`. Every status is readable in grayscale through its glyph and label. Labels are exposed through `aria-label`/`title` on the cards and through the change list. Animation follows `prefers-reduced-motion`.

## 7. Legacy Compatibility

- **Legacy proposals.** Open legacy drafts appear as `add_node`/`add_edge` ops, as synthesized by #6, and are reviewed in the same workspace. Accepted or discarded legacy proposals return `{ available: false, reason: "pre-revision input" }`. The workspace shows "History not available for this input (created before revision tracking)" and never fabricates a diff.
- **Migrated baseline.** A since-last-seen comparison starting at the migrated baseline shows #6's baseline label ("Since baseline snapshot of {date}; earlier history is not reconstructable").
- **`/proposals/:id` links** keep working (§4.1). The legacy `accept`/`discard` endpoints remain in place for any external caller, but the UI uses `decisions`.
- **Existing workflows are unchanged in the Exploration view:** focus/depth `[ ]`, expand/collapse, search `/`, drag with persisted coordinates, pin, connect, `N`/`F`/`⌫` shortcuts, the Inspector with #3 attribution rows, frontier dashboard, sessions and export.
- **Existing tests stay green** unmodified, except for additive assertions.

## 8. Risks & Mitigations

| Risk | Mitigation |
| --- | --- |
| #8 not landed: no map-scale semantic zoom or incremental placement | The `MapCamera` contract (§4.4) is implemented minimally on the current canvas. The position precedence (§5.4) fixes the filtered-subset Dagre hazard locally. #8 replaces the internals behind the same interface. The PR states which navigation pieces are #7-minimal and which are #8-final |
| 1,000+ node map overloads React Flow DOM | Diff defaults to the `context` lens (bounded render). Regions focus one at a time. Counts come from the diff, not from rendered nodes. The PR measures and reports render and interaction timings and rendered-node counts. Global-overview DOM bounds are #8's acceptance; #7 does not claim them |
| Ghosts overlap newly placed nodes at historical coordinates | Ghosts render beneath live nodes and are non-interactive for drag/connect. #8's collision-aware placement treats ghost bounds as soft obstacles |
| Region grouping feels arbitrary | Deterministic, explained ("grouped by domain › branch"). The flat list grouped by type is always available. Correctness is asserted by reconciliation, not by aesthetics |
| Users confuse visited, accepted and seen | Three separate controls and labels (W1). Tests assert that no navigation path calls `decisions`/`ack` |
| Stale comparison after a manual edit or a concurrent commit | An explicit stale label and a re-target action. #6's 409 is surfaced with refresh, never silently re-based in the UI |
| Proposal route behaviour change surprises users | Same URL, same accept semantics. The diff modal is replaced by the in-place list and Review Bar |
| Hardcoded demo data creeping into the UI | All fixtures are created through the real API by a seed script. The E2E suite asserts that UI counts equal API counts fetched in the same test |

## 9. ACCEPTANCE CONTRACT

### 9.1 Global gates (all must pass; outputs pasted in the implementation PR)

| Check | Command |
| --- | --- |
| Types | `pnpm typecheck` |
| Unit / repository / API tests | `pnpm test` (all files, no `.skip`/`.only`), including the #6 suites and the new #7 files below |
| Build | `pnpm build` |
| Local migrations | `pnpm db:migrate:local` on a fresh isolated local state (#7 adds no migration; this proves #6's migrations are applied) |
| Fixture seeding (real API) | `pnpm dev`, then `node scripts/seed-diff-fixture.mjs --base http://localhost:5173 --profile small` and `--profile large`. Both profiles are created **only through HTTP API calls** (`/api/nodes`, `/api/edges`, `/api/patches`, `/api/proposals/:id/decisions`, `/api/imports`) on isolated local D1. The script prints the created revision seqs, proposal ids and expected `changeId` sets as JSON, and exits non-zero on any API error |
| Browser E2E | `pnpm test:e2e`. This is a new script running Playwright (`@playwright/test`, a devDependency) in headless Chromium against `pnpm dev` with isolated local D1 state. It seeds through the script above. No remote calls, no mocks of `/api/*`, no route interception of API responses |

**New unit test files:**

- `tests/diffView.test.ts` — union graph, per-mode visibility, status and draft tagging, ghosts read-only, edge-only and no-op;
- `tests/diffRegions.test.ts` — deterministic grouping, multi-parent and cross-domain primary/cross-reference, unknown domain, disconnected nodes, unique-ID reconciliation, ≥1,000-node synthetic graph completeness;
- `tests/diffVisibility.test.ts` — visible/offscreen/collapsed/filtered partition sums to the total;
- `tests/diffPositions.test.ts` — position precedence; lens/mode switches yield an identical position map; a filtered subset never moves unpinned nodes;
- `tests/mapCamera.test.ts` — push/back stack, closest valid context when an entity vanishes, reveal result;
- `tests/diffWorkspaceApi.test.ts` — drives the Hono app via the #6 D1 shim to cover the API sequences the UI relies on: decisions with an idempotency retry, `DEPENDENCY_REQUIRED`, `STALE_CONFLICT`, and `ack` being forward-only and never advanced by reads.

**New E2E files (under `e2e/`):** `diff-input.spec.ts`, `diff-review.spec.ts`, `diff-last-seen.spec.ts`, `diff-stability.spec.ts`, `diff-regression.spec.ts`, `diff-navigator-scale.spec.ts`. Every test is named with its AC prefix, so `pnpm test -- -t "ACn"` and `pnpm test:e2e -g "ACn"` select it.

**Fixtures (seeded via API; Chinese and English content):**

- **small**: accepted graph A — a question, a hypothesis, evidence, a parked frontier node R, an unrelated context branch in another domain, and a node X to be merged and a node Y to be removed. Then:
  - Input **B1** (typed patch): new evidence node; new edge between two existing nodes; `update_node` on the hypothesis; `merge_nodes X→…`; `remove_node Y` (with its incident `remove_edge`); `set_status`/`set_frontier` reopening R; `attach_source`.
  - Input **B2**: an edge-only patch.
  - Input **B3**: identical re-import → `no_change`.
- **large**: ≥1,000 accepted nodes; ≥4 domains; ≥10 levels of reasoning depth; cycles; cross-links; disconnected nodes; a shared multi-parent node. A last-seen ack at a known seq is followed by changes in **two distant, initially offscreen and collapsed deep branches**: additions, an edge-only change between existing nodes, a removed entity, a change on the shared multi-parent node, and a cross-domain edge. Finally a pending input draft with ops in both branches.

**Screenshots and recording** are saved by Playwright to `e2e/artifacts/` and attached to the PR, light and dark:

- Before / Diff / After for B1, both `target=proposed` and `target=accepted`;
- the edge-only B2 and the no-op B3 states;
- the "What's changed" card, and the since-last-seen Diff;
- the history panel with two revisions selected;
- the three lenses on the same region;
- a ghost inspector;
- a dependency prompt and a conflict banner;
- a short recording (`.webm`): global overview → distant deep branch → second region → Back to original context.

`e2e/artifacts/perf.json` records the large-fixture measurements: initial load to first-region focus, region switch, lens switch, mode switch, and rendered React Flow node count in each state. It also records browser version, OS, CPU and viewport. The PR reports these numbers verbatim.

### 9.2 Mapping to issue #7 acceptance criteria

| # | Issue criterion | Done when (testable) | Verified by |
| --- | --- | --- | --- |
| **AC1** | Real E2E fixture: import A then B (new node, new edge between existing nodes, modified hypothesis, deleted/merged entity, new/reopened frontier, unrelated context). Before/Diff/After show correct states and exact counts, incl. edge-only and no-op | After B1 is submitted, the workspace opens `compare=input:B1&target=proposed&mode=diff` with the first region focused. The ComparisonBar label shows base rev and "proposed (draft)". Rendered summary counts **equal** `GET /api/proposals/B1/diff` `preview.summary`, fetched in the same test, type by type. Before shows A exactly: no draft or ghost elements, and the merged/removed nodes are live. Diff shows the new node, `+ link` between existing nodes, `Δ` hypothesis, `− Removed` Y ghost, `⇢ Merged` X ghost, `◎ Reopened` R, and subdued unrelated context. After shows A+B with draft encoding. B2 shows "0 nodes · 1 new link between existing nodes" with both endpoints rendered. B3 shows the "No knowledge changes" empty state, with no revision created (`GET /api/revisions/head` unchanged) | `pnpm test -- tests/diffView.test.ts -t "AC1"`; `pnpm test:e2e -g "AC1"` (`e2e/diff-input.spec.ts`); screenshots listed in §9.1 |
| **AC2** | Changes can be located in the graph and inspected with evidence; approve a subset, reload and verify the accepted graph and history exactly match the backend. Discard leaves accepted state unchanged | Clicking each list item selects and focuses its entity (asserted via the selected-node id and the entity's bounding box inside the viewport). The Inspector shows op kind, before → after fields, the source quote/anchor and the #3 attribution rows. Accept a subset that needs a dependency → "Also requires" prompt → confirm → `target=accepted` shows the committed diff, which **deep-equals** `GET /api/proposals/B1/diff` `committed`. After `page.reload()`, the rendered accepted graph (node and edge ids, titles, statuses) equals `GET /api/graph`, and the history panel equals `GET /api/revisions`. Rejected ops are absent from the accepted map. For a second input, Discard → `GET /api/graph` and head are deep-equal to before | `pnpm test -- tests/diffWorkspaceApi.test.ts -t "AC2"`; `pnpm test:e2e -g "AC2"` (`e2e/diff-review.spec.ts`) |
| **AC3** | Reload on another visit and compare from the persisted last-seen baseline; prior revision selectable; explicit acknowledgment updates the baseline, not simply loading the page | In a new browser context (new visit), Home shows the What's Changed card with the range `last_seen → head` from `GET /api/cursors/last_seen`. Loading Home, the map, Review, every change, all lenses and modes, and dismissing the card → `GET /api/cursors/last_seen` is unchanged (asserted after each step, and no `POST …/ack` request appears in the network log). History panel: picking two revisions shows `rev:a..b` counts equal to `GET /api/diff?from=a&to=b`. Mark as seen → the cursor equals the displayed `to`, and after a reload the card is gone until a new revision exists | `pnpm test -- tests/diffWorkspaceApi.test.ts -t "AC3"`; `pnpm test:e2e -g "AC3"` (`e2e/diff-last-seen.spec.ts`) |
| **AC4** | Switching comparison modes keeps node locations and viewport stable except for intentional navigation; no hidden changed items silently omitted; removed items comparison-only and not editable | Switch Before→Diff→After→Diff and through all three lenses. The bounding boxes of every live node present in both states, and the React Flow viewport transform, are identical within 1px. A `MutationObserver`/transform log shows no `fitView`. Accepting a decision and receiving a new revision does not move existing nodes or the viewport. In every lens, the ComparisonBar "hidden" count equals the total minus visible, and each hidden change is reachable from the list. Ghosts have no drag handles or connect handles; `⌫`/`F`/Inspector edit controls are absent or disabled; ghosts are absent in Exploration view and in `GET /api/graph` | `pnpm test -- tests/diffPositions.test.ts tests/diffVisibility.test.ts -t "AC4"`; `pnpm test:e2e -g "AC4"` (`e2e/diff-stability.spec.ts`) |
| **AC5** | Existing focus/expand/collapse, search, drag, inspector and attribution workflows continue; keyboard-accessible change list; statuses not colour-only | A regression E2E in the Exploration view and inside Diff covers: focus node and `[ ]` depth; expand/collapse toggle; `/` search → select; drag persists `x/y` with no new revision; connect two nodes; frontier toggle; Inspector attribution rows (#3). Change list keyboard-only: `Tab` into the list, `J/K`, `Shift+J/K`, `Enter` focus, `Space` select, Accept via keyboard. Axe scan (`@axe-core/playwright`) reports no serious/critical violations on ComparisonBar, Navigator and Inspector in both themes. A grayscale screenshot (CSS `filter: grayscale(1)`) still shows each status glyph/label. All existing `pnpm test` suites pass | `pnpm test:e2e -g "AC5"` (`e2e/diff-regression.spec.ts`); `pnpm test` |
| **AC6** | Browser E2E against the real persisted API with Chinese/English content, plus screenshots/recording of actual Before/Diff/After and the return flow; run pnpm test/typecheck/build and E2E; PR includes results. No hardcoded demonstration data | All E2E specs use fixtures seeded through the API with mixed 中文/English titles, bodies and quotes, and assert UI ↔ API equality. Implementation code contains no fixture identifiers: `git grep` for fixture titles under `web/` and `src/` returns nothing. The PR body contains the outputs of every §9.1 gate and attaches the artifacts | §9.1 gates; `git grep -n -e "<fixture title>" -- web src` returns nothing; artifacts |
| **AC7** | After two successive inputs and a partial approval, the per-input diff and the since-last-visit cumulative diff show the correct distinct results. Switching views preserves the selected entity and revision/baseline, with no graph mutation. No Git branching or automatic commit | Ack at seq s0. B1 is partially accepted (→ s1). B4 (a new input on s1) is fully accepted (→ s2). B1's input diff shows `committed` = only the s1 changes and `preview` = B1's remaining pending ops, labelled Draft. B4's diff shows only its own changes. `since-last-seen` shows net `s0 → s2` (equal to `GET /api/diff?from=s0&to=s2`), contains **no** draft entries, and its counts differ from either input's diff as expected. Toggling Exploration ↔ Diff ↔ Exploration keeps the selected node id, the `compare` param and the viewport. Head and the cursor are unchanged by the toggles. No revision appears without an Accept click (head count is checked around every non-decision action) | `pnpm test -- tests/diffWorkspaceApi.test.ts -t "AC7"`; `pnpm test:e2e -g "AC7"` (`e2e/diff-last-seen.spec.ts`) |
| **AC8** | Browser E2E with a real persisted fixture (≥1,000 nodes, multiple domains, ≥10 levels, two distant offscreen/collapsed changed branches; additions, edge-only, removed, shared multi-parent). From a global or unrelated local view, discover every change through overview/aggregates and the navigator without manual search or panning; inspect evidence/context, selectively approve/reject drafts, then return to prior camera/focus | With the large profile, start at `/map` focused on an unrelated node. The test uses **only** the What's Changed card, aggregate badges, offscreen indicators and Navigator controls; it never calls `page.mouse.wheel`/drag on the canvas or the search box. It reaches every `changeId` from `GET /api/diff?from=last_seen&to=head` and from the pending draft. It inspects one change per region (quote shown), accepts one op and rejects one op in different regions, then clicks Back to Context → the viewport transform and focus/selection equal the values captured at the start | `pnpm test:e2e -g "AC8"` (`e2e/diff-navigator-scale.spec.ts`); recording |
| **AC9** | Previous/next and list selection reach all changes exactly as in the authoritative diff; aggregates reconcile to unique change IDs incl. shared/cross-domain; zero-change comparison shows a genuine empty state; changes hidden by filters are counted and revealable | Iterating next-change from the first to the wrap-around visits a set equal to the API `changeId` set: no missing items, and duplicates are only allowed as labelled cross-references. The sum of the per-region primary counts equals the total. Collapsed/domain badge counts equal the unique ids beneath them. A comparison with `from = to` shows the empty state with zero list items and no indicators. With the `changes` lens and a collapsed branch, the "hidden" count is > 0 and "Reveal" makes the affected changes visible, with the expansion explanation shown | `pnpm test -- tests/diffRegions.test.ts tests/diffVisibility.test.ts -t "AC9"`; `pnpm test:e2e -g "AC9"` |
| **AC10** | Verify the three lenses, per-input vs last-visit baselines, Before/Diff/After, and both draft/accepted review paths preserve accurate counts, provenance, stable positions, camera history and explicit approval semantics. Acknowledgment is a separate deliberate action | A matrix test over {full, context, changes} × {input-proposed, input-accepted, since-last-seen} × {before, diff, after}. Each cell checks: total count = the API total; the Inspector provenance of a fixed changed node equals the API entry; live-node positions are unchanged versus the first cell; Back to Context returns to the matrix start camera; no `decisions` or `ack` request in the network log. Afterwards, ack only through Mark as seen | `pnpm test:e2e -g "AC10"` (`e2e/diff-stability.spec.ts`); `pnpm test -- tests/mapCamera.test.ts` |
| **AC11** | Screenshots/recording of global overview → distant deep branch → second region → original context, using the actual application and fixture; report fixture size, browser/device, performance and test results. No hardcoded markers, fake aggregation or static mock | The AC8 run produces the `.webm` recording and the step screenshots, plus `perf.json` (§9.1). The PR body reports the fixture node/edge/domain/depth counts (as printed by the seed script), browser/OS/CPU, the timings, the rendered-node counts and all gate outputs. The aggregates under test are asserted equal to API-derived counts (AC9), so no marker can be hardcoded | artifacts + PR body; `pnpm test:e2e -g "AC8\|AC11"` |

## 10. Authorization Limits

- **No production deployment and no remote D1 migration** (`pnpm deploy` and `pnpm db:migrate:remote` are not authorized). All verification runs against local, isolated state.
- **No changes to `.github/workflows`.** `pnpm test:e2e` runs locally, and its results are pasted into the PR. Adding E2E to CI is a separate, explicitly authorized change.
- **No agentaab capability publishing and no paid/live LLM calls.** AI paths use the existing deterministic fixtures. The #9 composer and Q&A are out of scope.
- **No layout algorithm or visual redesign** beyond the change encodings (#8), and no change to #6 semantics beyond the additive diff fields in §5.1.
