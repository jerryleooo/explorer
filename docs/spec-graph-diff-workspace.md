# Spec & TD: Graph Diff Workspace — In-Place Change Review, Per-Input & Since-Last-Visit Comparison, Diff-Aware Navigation

- **Issue:** [jerryleooo/explorer#7](https://github.com/jerryleooo/explorer/issues/7) (body as of 2026-12-08 09:16 UTC)
- **Foundation:** [#6](https://github.com/jerryleooo/explorer/issues/6) — [`docs/spec-versioned-graph-diff.md`](./spec-versioned-graph-diff.md) (PR #10). #6 is authoritative for revisions, patches, decisions, diffs, change identity and the last-seen cursor. #7 is a **consumer and UI**. It never computes its own semantic diff, and it depends only on the #6 *contracts* listed in §5.1, not on details that #6 is still revising (the change-ID derivation, the non-adjacent comparison algorithm, refresh internals).
- **Coordinates with:** [#8](https://github.com/jerryleooo/explorer/issues/8) (natural map: stable incremental layout, semantic zoom, camera primitives, multi-view projections), [#9](https://github.com/jerryleooo/explorer/issues/9) (conversation input; depends on #7)
- **Product PRD:** [jerryleooo/business#97](https://github.com/jerryleooo/business/issues/97) — "Graph First, Chat as Input, Diff as Feedback"
- **Attribution principles:** [#3](https://github.com/jerryleooo/explorer/issues/3), [`docs/spec-source-claim-attribution.md`](./spec-source-claim-attribution.md)
- **Status:** Design Review (Stage 1), revision 2 (addresses the review in PR #11)

## 1. Product Boundary & Goal

Per business#97, the **map itself** is the primary way to understand change. Right after each input, and whenever the user returns, they should see in place what is new, what changed and why. A separate imported subgraph or a textual activity log does not meet this bar.

Today (`main` @ `6bb4a44`, with #6 specified but not yet implemented):

- `web/pages/ProposalPage.tsx` shows a proposal as a **separate route and subgraph**: draft rows plus "existing" context, a `Review Graph Diff` modal with checkboxes over **draft nodes only**, and `acceptProposal(id, nodeIds?)`. It cannot show updates, removals, merges, frontier transitions or a link between two existing nodes. After acceptance it navigates away, so the user never sees the actual resulting change.
- `web/pages/GraphPage.tsx` has no notion of a revision, a baseline or a change. `HomePage` "Continue exploring" knows nothing about what changed since the last visit.
- `web/components/GraphCanvas.tsx` has two stability hazards. (a) Dagre fallback positions are computed over the **currently shown** subset (`layout(shownNodes, shownEdges)`, line 134), so filtering can move unpinned nodes that have no persisted `x/y`. (b) `fitView` on mount (line 207) re-fits the whole graph whenever the canvas remounts.
- Nothing distinguishes draft from accepted state beyond a "draft" card class.

**Goal of #7:**

1. One **Diff Workspace** built into the existing `GraphPage` / `GraphCanvas` / `Workspace` / `Inspector`, with **Before / Diff / After** modes over an explicit, server-assembled comparison (§4.2). It is the default view after an input.
2. **Two required comparisons, always kept distinct and labelled.** *Per-input* shows only this input's own changes against its recorded pre-input base, with separate accepted and pending layers. *Since last visit* is the net accepted change from the persisted last-seen revision to head. Selected historical revisions are a third, secondary comparison.
3. **In-place review.** Accept, reject or edit individual #6 patch operations, with dependencies and conflicts, from any per-input view while pending operations remain. After commit, show the actual committed result. Rejected changes never appear in the accepted map.
4. **Diff-aware navigation (P0).** Focus on Changes, a Diff Navigator organised by region, three Graph Lenses, offscreen and collapsed aggregates, and Back to Context. Every change is discoverable on a 1,000+ node map without manual search or panning.
5. **Return experience.** A compact "What's changed since your last visit" entry with Review and an explicit Mark-as-seen action, plus frontier continuation and history reachable from the map.

## 2. Core Concepts

| Concept | Definition | Source of truth | Persisted? |
| --- | --- | --- | --- |
| **Comparison** | An explicit comparison with kind `input` \| `since-last-seen` \| `revisions` and a human label showing its exact revision boundaries | #6 comparisons, assembled by the read-only projection endpoint (§4.2) | Identity lives in the URL (§4.6) |
| **Recorded base** | The accepted revision an input was created against. Immutable for the life of the input. A #6 refresh never rewrites it; any later review head is a separate value | #6 proposal | Server (#6) |
| **Context snapshot** | The accepted graph that a comparison is drawn on (§4.2). It is **not** a change set: unrelated content in it is never annotated | Projection endpoint | Derived |
| **Layer** (per-input only) | `accepted`: this input's committed changes. `pending`: its undecided operations (draft). Each layer has its own entries and totals | #6 per-input comparison, committed and preview parts | Server (#6) |
| **Change** | One #6 diff entry, identified by #6's **stable change identity** (`changeId`; its derivation is #6's concern) | #6 | Server-derived, never stored by #7 |
| **Mode** | `before` \| `diff` \| `after` | UI | URL |
| **Lens** | `full` \| `context` (Changes + Context, the default in Diff) \| `changes` (Changes Only) | UI | URL |
| **Region** | A deterministic group of changes that share a local branch or domain neighbourhood (§5.3) | Pure projection | Derived |
| **Coordinate time** | Which layout a comparison uses: `live` (current persisted layout) or a fixed revision seq (historical layout) (§5.4) | Projection endpoint | Derived |
| **Visited** | The user has navigated to or inspected a change. A reading aid only | Client | `localStorage`, keyed by comparison identity |
| **Decision** | Accept, reject or edit a patch operation | #6 decisions / operation edit | Server (#6) |
| **Acknowledgement** | Explicit "Mark as seen up to rev N" | #6 cursor ack | Server (#6) |
| **Camera context** | `{ view, compare, layer, mode, lens, selection, x, y, zoom, focusId, collapsed/expanded, semantic level (#8) }` | Client | `sessionStorage` (§4.5) |

**Invariants (in addition to #6 I1–I3):**

- **W1 – Three separate verbs.** *Visited* (navigation), *decided* (approval) and *acknowledged* (last-seen cursor) are independent of each other. None of the following ever decides an operation or advances the cursor: zooming, panning, changing lens, mode, layer or view, dismissing an indicator, visiting every change, reloading, or using browser back/forward. Only the explicit Accept/Reject buttons call decisions, and only the explicit Mark-as-seen button calls ack.
- **W2 – Draft is never shown as accepted.** Every element from a pending operation carries the draft encoding (§6) and a "Draft" label: on the canvas, in the list, in the inspector and in the counts. Pending and accepted totals are always shown separately. The since-last-seen and revisions comparisons never contain draft entries.
- **W3 – Positions are a function of the comparison and its coordinate time** (§5.4), not of mode, lens, layer or visibility. Mode, lens and layer only change styling and visibility. Switching them never moves a node or changes the viewport.
- **W4 – Counts come from #6.** Totals are the number of unique `changeId`s in the authoritative #6 comparison for that layer. Visible and filtered counts are derived from those totals and shown separately. No count comes from client extraction or LLM output.
- **W5 – Knowledge and layout are separate writes; viewing writes nothing.** Mode, lens, layer, view, camera, history browsing and navigation never write. A knowledge edit (title, type, status, edge, frontier, …) creates a #6 `manual` revision. A layout edit (drag, pin, `x/y`) is persisted as layout only and **never** creates a revision, per #6 AC4. Both kinds of edit are allowed only on live entities in a comparison whose coordinate time is `live`.
- **W6 – Removed entities exist only in comparisons.** Ghosts are read-only: no drag, connect, edit, delete or frontier toggle. The Inspector shows their historical values with "Removed in rev N".
- **W7 – A per-input comparison is input-scoped.** Only this input's own entries (accepted layer plus pending layer) are annotated or counted. Revisions committed by other inputs or by manual edits, including ones interleaved between this input's commits, are never shown as part of this input's delta (§4.2).

## 3. Scope & Non-Goals

| Area | In #7 (P0) | Coordinated / deferred |
| --- | --- | --- |
| Comparisons | per-input (accepted + pending layers), since-last-seen, any two revisions picked from history | **P1:** temporal range presets (this input / since last visit / last week / last month / custom) resolved to explicit revision boundaries, plus a domain filter over the same diff. Core P0 comparisons do not wait for P1 |
| Backend | one additive **read-only** projection endpoint that assembles Before/After snapshots from #6 primitives (§4.2). No migration | All revision, patch, diff and cursor semantics stay in #6 |
| Canvas | Before/Diff/After on the existing `GraphCanvas`, union graph with ghosts, change encodings, aggregates on collapsed nodes, offscreen indicators, no forced fit | **#8:** layout algorithm, incremental placement, semantic-zoom levels, node visual redesign, map-scale Fit All / Focus |
| Navigation | Focus on Changes, Diff Navigator, three lenses, Back to Context, camera persistence | **#8** owns the shared camera/semantic-zoom implementation. #7 defines the contract (§4.5) and ships a minimal version if #8 has not landed |
| Review | op-level accept/reject/edit, accept all, dependencies, conflicts/refresh, discard, post-commit result, dual-layer per-input view | — |
| Return | "What's changed" card on Home and in the map, Mark as seen, frontier continuation, revision history panel | — |
| Multi-view | Exploration ↔ Diff round trip that preserves comparison, selection and camera (§4.6) | **#8:** dedicated Knowledge / Frontier projections |
| Input | Existing producers (`ImportPanel`, explore-next) open their result in the Diff Workspace | **#9:** composer, conversation, Q&A. #9 embeds the #7 workspace for each input |

**Non-goals:** a generic activity dashboard on the canvas; Git branching; automatic commit; a new graph library or graph DB; semantic diff computation outside #6; layout redesign; extractor or agentaab changes; new knowledge semantics beyond #6.

## 4. High-Level Design

### 4.1 Overview

`DiffWorkspace` is a state layer (`useComparison`) composed into `GraphPage`, not a separate page. It reads view state from the URL (§4.6). It loads one **ComparisonView** from the projection endpoint (§4.2), turns it into a union graph with change annotations (§5.2), and renders it with `GraphCanvas`, `Workspace`, the Navigator and the `Inspector`. Writes go only to #6's decision, operation-edit, refresh, ack and manual-edit endpoints, and to the existing layout endpoint.

### 4.2 Comparison semantics & the projection endpoint

The browser cannot rebuild a proposed graph from proposal rows. #6 materializes draft rows only for `add_node` and `add_edge`, so updates, removals, merges, frontier changes and source attachments exist only as typed operations. The browser must also never mix revision baselines. For both reasons, #7 adds one **read-only** endpoint:

`GET /api/comparisons/view?compare=<spec>[&layer=all|accepted|pending][&select=<opId,…>]`

It returns:

```ts
interface ComparisonView {
  comparison: {
    kind: "input" | "since-last-seen" | "revisions";
    label: string;                       // exact boundaries, e.g. "Input · notes.md · recorded base rev 4 · drawn on rev 7"
    recordedBaseSeq?: number;            // input only; immutable
    contextSeq: number;                  // accepted revision the snapshots are built on
    fromSeq?: number; toSeq?: number;    // net comparisons
    historyComplete: boolean;
    unrelatedRevisions?: number[];       // input only: revisions in (recordedBase, contextSeq] that are not this input's
  };
  before: Graph;                         // complete snapshot
  after: Graph;                          // complete snapshot (proposed for the pending layer)
  layers: {                              // input: both layers; net comparisons: `accepted` only
    accepted: { entries: DiffEntry[]; summary: DiffSummary };
    pending?: { entries: DiffEntry[]; summary: DiffSummary;
                blocked: { opId: string; reason: "rejected_dependency" | "conflict" | "invalid" }[];
                requiredBySelection?: string[] };   // dependency closure added for `select`
  };
  coordinateTime: "live" | { seq: number };
}
```

**Construction rule.** The endpoint only *assembles*. Its entries and summaries are passed through unchanged from #6's per-input (committed and preview) and net comparisons. Its snapshots come only from #6 primitives:

- the accepted graph at a revision;
- #6's `applyPatch` over pending operations, which is the same pure function #6 uses for its preview and its commit, so the preview equals the result;
- #6's per-entity before/after snapshots.

It writes nothing and never touches the cursor. Implementation sits in `src/domain/comparisonView.ts` (pure, takes graphs and #6 comparison results) plus one route in `worker/index.ts`.

**Snapshots per comparison kind:**

| Comparison | Context snapshot C | Before | After | Annotated entries |
| --- | --- | --- | --- | --- |
| **Input, pending ops remain** | current head H (pending ops apply to H, as #6 defines) | C with **this input's** accepted effects reverted to the pre-input values from #6's per-input committed comparison. No other entity is altered | `applyPatch(C, pending ops not blocked)`, or `select` plus its dependency closure when previewing a selection | accepted layer (solid) + pending layer (draft) |
| **Input, fully resolved** | the accepted graph at the input's **last commit revision** Rlast (or H if nothing was accepted) | C with this input's accepted effects reverted, as above | C | accepted layer only |
| **Since last seen** | head H | accepted graph at the last-seen seq | accepted graph at H | #6 net comparison (no drafts) |
| **Revisions a..b** | b | accepted graph at a | accepted graph at b | #6 net comparison (any two available revisions, as #6 provides) |

**Interleaving, staleness, multi-commit and rebase:**

- **No unrelated revisions** (`recordedBase` → C consists only of this input's revisions): Before deep-equals the accepted graph at the recorded base. A test asserts this.
- **Unrelated revisions exist** (another input committed, or a manual edit, between the base and C, including between two partial commits of this input): those changes appear as **unannotated context**, identical in Before and After, so toggling modes never reveals them as "this input's" change. A banner states it, e.g. "2 other revisions (rev 5, rev 6) since this input's base are shown as context, not as changes from this input", with a link to `compare=rev:<base>..<C>`.
- **Entities touched by both** the input and an unrelated revision get an "Also changed by rev N" marker. The Inspector shows the input's own before/after and the unrelated value separately. #7 reads which revisions touched an entity from #6's revision detail; it does not infer them.
- **Rebased or conflicting commits** follow #6: conflict ops land in `pending.blocked` with reason `conflict` and are shown with the Conflict encoding, and Refresh is an explicit action. The recorded base label never changes on refresh. If #6 exposes a separate review head, it is shown next to the recorded base.
- **Blocked dependencies.** Pending ops that depend on a rejected or conflict op are excluded from the After snapshot and listed as blocked, with the reason, in the list and the inspector. They are never silently dropped from the totals: blocked ops are counted in the pending layer and labelled as blocked.

### 4.3 Interaction with the #6 patch/commit model

| User action | #6 call | UI result |
| --- | --- | --- |
| Import or explore-next completes | existing producers → a proposal with a recorded base | Navigate to `view=diff&compare=input:<id>` (layer `all`, mode `diff`) with the first region focused. For a `no_change` input (no-op or Q&A-only): a genuine "No knowledge changes from this input" state, no commit and no list |
| Accept selected / Accept all | decisions with a client idempotency key | `422 DEPENDENCY_REQUIRED` → inline "Also requires: …", with a confirm that retries including the dependencies and lists the added ops. On success the view stays on layer `all`. The committed ops move to the accepted layer, which shows the **actual committed changes** as #6 reports them. Remaining pending ops stay in the pending layer and stay reviewable |
| Reject op(s) | decisions with a reject list | The op leaves the pending overlay. Dependents become `blocked: rejected_dependency` until the reject is reversed or the op is edited. No revision is created |
| Edit an op | #6 operation edit | Re-fetch the ComparisonView. `editedFrom` is shown in the inspector |
| Stale or conflicting commit | `409 STALE_CONFLICT` / `HEAD_MOVED` | A conflict banner names the entities and their revisions. **Refresh & re-review** is explicit. Nothing is applied silently |
| Discard input | legacy discard (rejects all pending) | The accepted graph is unchanged. The input resolves with its current accepted layer (empty if nothing was accepted) |
| Network retry | same idempotency key per Accept click | A replayed response is treated as success, with no duplicate revision |
| Mark as seen | cursor ack with the **displayed** `toSeq` | The cursor moves to the displayed target, not a newer head. A forward-only `422` is surfaced, never swallowed |
| Knowledge edit while in Diff | existing endpoints → #6 `manual` revision | Live coordinate time only. The comparison label becomes stale ("head moved to rev N — update comparison"), and re-targeting is the user's choice |
| Drag / pin while in Diff | existing layout `PATCH` (x/y/pinned) | Live coordinate time only. Layout-only, **no revision**. Only the dragged node moves |

### 4.4 UI contracts (components)

| Component | Contract |
| --- | --- |
| **ComparisonBar** (toolbar) | Shows the exact boundary label from `comparison.label` (recorded base, context seq, target; "proposed (draft)" vs "accepted"), the `historyComplete: false` label, the unrelated-revisions banner, the Before/Diff/After control, the lens selector, the layer selector (input only: All / Accepted / Pending, with independent counts, e.g. "Accepted 5 · Pending 3 (draft) · Blocked 1"), a comparison switcher (this input ↔ since last visit ↔ history) and total vs visible counts ("12 changes · 9 shown · 3 hidden by lens"). Every control is keyboard-operable |
| **Change Summary** | Per-layer counts by type from #6 summaries (nodes added/changed/removed/merged, edges added, links between existing nodes, edges changed/removed, frontier opened/reopened/resolved/changed, sources attached). Zero-count types are omitted. An edge-only comparison reads, for example, "1 new link between existing nodes" |
| **Diff Navigator** (left sidebar, reusing the `Workspace.leftSidebar` slot) | Overview of regions with per-region counts and domain. A change list grouped by region and then by type. Previous/next region and change. A visited marker. Status as a separate column (Accepted / Draft / Rejected / Blocked / Conflict). Selecting an item focuses its target (§4.5) and selects the entity. Built as a `listbox`/`tree` with roving focus: `J/K` change, `Shift+J/K` region, `Enter` focus, `Space` toggle review selection |
| **Change Inspector** (the `Inspector` gains a change section) | Operation kind and `opId`; field-level before → after; source quote, anchor and "Open source"; `claimAttribution`, authorship, generation and approval as separate rows (#3); revision seq(s); "Also changed by rev N"; dependencies and dependents; blocked or conflict reason; Accept/Reject/Edit for pending ops. Ghosts get a read-only historical view. Merges show "merged into X" with re-pointed and dropped edges |
| **Review Bar** | Shown in **every** per-input view (any layer, any mode) while pending ops are > 0: "N selected of M pending", Accept selected, Accept all, Reject selected, Discard input. In the Accepted layer it stays visible with a "Show pending" shortcut. Disabled while a decision is in flight. Never auto-commits |
| **What's Changed card** | On `HomePage` above "Continue exploring", and as a compact dismissible chip in the map, when the since-last-seen comparison is non-empty. Shows the rev range, type counts, **Review**, **Mark as seen**, up to three frontier transitions with "Continue →", and "N inputs awaiting review" (a link, never counted as changes). Dismissing it does not acknowledge |
| **History panel** | The revision list from the map toolbar (seq, kind, actor, time, input label, counts, baseline label). Choosing two revisions opens `compare=rev:a..b`; choosing one opens its own revision's change |

### 4.5 Diff-aware navigation, camera & Back to Context (coordinated with #8)

#8 owns the map-scale implementation of these primitives. If #8 has not landed, #7 ships them on the current React Flow canvas with the same signatures.

```ts
interface MapCamera {
  current(): CameraContext;
  beginRun(): string;                              // saves the origin context, returns its ctx id (idempotent within a run)
  backToContext(): RestoreResult;                  // restores the run origin; reports substitutions, if any
  focusBounds(ids: string[], opts?: { padding?: number; maxZoom?: number }): void;  // region-only fit; animated unless reduced motion
  reveal(ids: string[]): RevealResult;             // expands only the needed collapsed/filtered ancestors; returns them for the explanation
}
```

**Focus on Changes.**

- After an input, the initial camera focuses the **first region** (§5.3) at a readable zoom, with nearby unchanged context.
- If the user is navigating or editing when the result arrives, a non-disruptive "Focus on changes" action appears instead.
- The since-last-seen comparison uses the same navigation.
- Nothing ever force-fits the whole graph. `fitView` on mount is replaced by an initial-camera policy, in this order: restore the saved camera (§4.6), else focus the URL `change`/`sel`, else the first region, else the focused neighbourhood.

**Navigation runs and Back to Context.**

- A *run* starts at the first programmatic jump (Navigator item, prev/next, indicator, Focus on Changes, Reveal) after any user-driven camera state.
- `beginRun()` stores the **origin context** (the full camera context, including collapsed/expanded state and view/compare/layer/mode/lens/selection) in a `sessionStorage` stack and writes `ctx=<id>` into the URL with `replace`.
- Distant regions are focused one at a time. All regions are never fitted into one view.
- A single **Back to Context** (button and keyboard) restores the origin of the current run, undoes the run's Reveal expansions, and ends the run. It never undoes decisions.
- **After a reload** in the same tab, `ctx` resolves from `sessionStorage`, so Back still works. A shared link or new tab has no stored origin, so the button is hidden rather than guessing.
- **Invalidated entities.** If the origin's selected or focused entity no longer exists (it was removed by an accepted op, by a refresh, or by a comparison change), the camera is restored and selection goes to the nearest surviving ancestor (or none). A notice explains, e.g. "'X' no longer exists in this comparison; restored nearby context".

**Aggregates, indicators and lenses.**

- Collapsed nodes or hidden branches with changes beneath them carry a badge of unique counts by type (for example "+3 · Δ1 · −1"), drawn alongside the existing `+N nodes` toggle.
- Offscreen changes show edge-of-viewport indicators with direction and count; each indicator jumps to its region.
- Domain chips show their change counts.
- Reveal shows its explanation, e.g. "Expanded 'Cross-chain' to show 2 changes".
- `full` draws the whole scope. `context` draws changes, their endpoints and k-hop unchanged context (default k=1, subdued). `changes` draws changes plus the endpoints of changed edges and labelled **context stubs** where paths are elided, together with a persistent "Filtered view — unchanged knowledge hidden, not deleted" hint.

### 4.6 View state, URL round trip & multi-view

**URL contract.** Exploration and Diff share the map routes (`/map`, `/map/:domain`, `/graph/:nodeId`). These query parameters define the view state:

| Param | Values | Browser history |
| --- | --- | --- |
| `view` | `map` (Exploration, default) \| `diff` | **push** |
| `compare` | `input:<proposalId>` \| `last_seen` \| `rev:<a>..<b>` | **push** |
| `layer` | `all` \| `accepted` \| `pending` (input only) | replace |
| `mode`, `lens` | as in §2 | replace |
| `sel` | `node:<id>` \| `edge:<id>` | replace |
| `change` | `changeId` | replace |
| `ctx` | Back-to-Context origin id | replace |

**Round trip.**

- Switching Diff → Exploration sets `view=map` and **keeps** `compare`, `layer`, `mode`, `lens` and `sel` in the URL. Exploration ignores the comparison params for rendering.
- Switching back to Diff (`view=diff`) restores the same comparison, layer, mode, lens and selection. Exploration ↔ Diff ↔ Exploration ↔ Diff is lossless.
- Browser back/forward walks the pushed entries: view switches and comparison changes.
- `last_seen` is resolved to concrete seqs when the view opens, and the label shows them. It is **not** re-resolved on view toggles or browser back/forward. Re-targeting is explicit.

**Camera persistence.**

- The camera context per `(view, compare)` is saved to `sessionStorage`, debounced and on `pagehide`. A reload in the same tab restores the exact camera.
- A shared link or new tab falls back to the initial-camera policy using `change`/`sel`.

**Legacy route.** `/proposals/:proposalId` redirects (`replace`) to `/map?view=diff&compare=input:<id>`. Old links keep working.

**Multi-view.** Exploration and Diff are projections of the same canonical graph. Switching between them writes nothing. Knowledge and Frontier projections follow #8's phasing and can honour the same `compare` and `sel` params later without new API.

## 5. Data Derivation

### 5.1 Contracts #7 relies on from #6 (abstract; not tied to details under revision)

| # | Contract | Used for |
| --- | --- | --- |
| D1 | A stable change identity per diff entry, unique within a comparison and the same when the same comparison is re-requested | Navigator, visited set, `change` URL param, reconciliation |
| D2 | Entries carry before/after entity snapshots, including domain, edge endpoints at both sides, last recorded layout coordinates, attribution, anchors, `betweenExisting`, `opId` (drafts) and the revision seq(s) | Ghosts, regions, inspector, historical coordinates |
| D3 | A per-input comparison split into **committed** changes (this input's revisions only, possibly non-contiguous) and **preview** of pending ops; plus `applyPatch` as the shared pure function behind preview and commit | Layers and the After snapshot (§4.2) |
| D4 | Accepted graph at any available revision, and a net comparison between any two available revisions, with unavailable-history results for pre-migration gaps | Before/After for net comparisons and history |
| D5 | An immutable recorded base per input, never overwritten by refresh; op statuses including conflict; dependency information | Labels, banners, blocked ops |
| D6 | Revision detail listing the entities each revision touched | "Also changed by rev N" (W7) |
| D7 | A forward-only, explicit-ack last-seen cursor that reads never advance | Return flow |

If the #6 implementation lacks D1, D2 or D6 fields, #7 adds them **additively inside #6's diff module and its tests**. They are never recomputed in the browser. #7 adds **no migration**.

### 5.2 Union graph & status — `src/domain/diffView.ts`

`buildDiffView(view: ComparisonView)` takes the server snapshots and entries and returns:

- the union of `before` and `after`;
- for each entity: its status (`unchanged | added | changed | removed | merged-away | frontier-transition`), its `layer` (`accepted | pending`), `blocked`, and `alsoChangedBy`;
- removed and merged entities as ghosts;
- per-mode visibility: **Before** = `before` with no annotations; **After** = `after` (pending-layer entities draft-encoded); **Diff** = the union with unchanged entities subdued.

Annotations come only from `layers.*.entries`; snapshot differences that have no entry (unrelated context) are never annotated. An edge-only comparison keeps both endpoints drawn and navigable.

### 5.3 Regions & visibility — `src/domain/diffRegions.ts`

**Location.** Each change is anchored to one or more location nodes:

- a node change → the node itself;
- an edge change → both endpoints, taken from the side where the edge exists;
- a removed or merged entity → its historical position and endpoints or parents;
- a frontier transition → its node;
- a source attachment → the claim node.

**Grouping** is deterministic and based on context and domain, not counts:

1. Each location node resolves to `(domain, branch anchor)`. The branch anchor is its ancestor at a bounded depth along the reasoning edges (`led_to`, `derived_from`, `requires`) in the union graph. Unknown domain → "General"; disconnected → its own region.
2. Location nodes with the same key form a region. Regions within a small hop distance merge.
3. Ordering is stable: domain, then depth, then anchor title, then id.

**Multi-region changes.** A multi-parent or cross-domain change has one deterministic **primary** region and labelled **cross-references** elsewhere. Totals count it once.

**Visibility.** `computeVisibility` classifies each change as `visible | offscreen | collapsed-under:<id> | filtered-by:<lens|domain|focus>`, and reconciles `total = visible + offscreen + collapsed + filtered` over unique `changeId`s.

### 5.4 Positions & coordinate time (W3)

Coordinate time is set by the projection endpoint:

- **`live`** when the comparison's target is the current head or the pending layer (per-input with pending ops, since-last-seen, `rev:a..head`, or a resolved input whose Rlast = head).
- **`{ seq: target }`** for historical targets (`rev:a..b` with b < head, or a resolved input whose Rlast < head).

**Position precedence per entity, resolved once per `(comparison, coordinate time)` and cached:**

| | `live` | historical `{seq}` |
| --- | --- | --- |
| entity in `after` | current persisted `x/y` | `x/y` in the `after` snapshot (the layout as recorded in #6 snapshots at or before `seq`) |
| ghost / Before-only | `x/y` in the `before` snapshot | `x/y` in the `before` snapshot |
| no recorded coordinates (e.g. new draft node) | #8 incremental placement near neighbours once landed; until then a deterministic fallback (Dagre over the **full union of the comparison**, ordered by id — never over the lens- or mode-filtered subset) | same deterministic fallback |

**Consequences:**

- Historical comparisons are **immutable**: later drags never change them, and a reload reproduces identical positions. Their canvas is read-only for layout and knowledge ("Historical layout — open live map to arrange").
- Live comparisons reflect deliberate drags and pins. Those are layout-only and create no revision (W5), and only the dragged node moves.
- Mode, lens, layer, visited state and navigation reuse the cached map.
- A newly committed revision only *adds* positions for new entities. Existing ones never move.

#6 snapshots record layout as of each entity's last knowledge change. Historical coordinates are therefore "layout as of the last recorded knowledge change at or before `seq`". This is deterministic and documented in the UI tooltip. Exact historical layout tracking would need layout history, which is out of scope (#8).

## 6. Visual Encoding (restrained, not colour-only; light and dark mode)

| Status | Shape / line | Text label / glyph | Colour (secondary cue) |
| --- | --- | --- | --- |
| Unchanged (in Diff) | normal card, reduced emphasis | — | muted |
| Added — accepted | solid accent outline | `+ Added` | green-family accent |
| Added — **draft** | **dashed** outline, hatched corner | `+ Draft` | same hue, lower saturation |
| Changed (accepted / draft) | outline with a side bar (dashed when draft) | `Δ Changed` / `Δ Draft` | amber-family |
| Removed (ghost) | dotted outline, ~40% opacity, title struck through, no handles | `− Removed` (`− Draft removal` when pending) | neutral/red-family |
| Merged away (ghost) | dotted outline with an arrow to the survivor | `⇢ Merged into …` | neutral |
| Frontier transition | existing `◎ frontier` pill plus a transition word | `◎ Reopened` / `Opened` / `Resolved` | existing frontier colour |
| Edge added / between existing | thicker line (dashed when draft) with a mid-edge `+` marker (`+ link` when between existing nodes) | label on hover/select | accent |
| Edge removed | dashed ghost line | `−` marker | neutral |
| Edge retyped | solid line with a `Δ` marker | before → after type in the inspector | amber-family |
| Blocked / Conflict | double outline | `⊘ Blocked` / `! Conflict` | red-family |
| Also changed elsewhere | small corner mark | `↻ rev N` | neutral |

All pairs meet WCAG AA contrast in both `prefers-color-scheme` themes (extending `web/styles.css`). Every status is readable in grayscale through its glyph and label, and is exposed through `aria-label` and the change list. Animation follows `prefers-reduced-motion`.

## 7. Legacy Compatibility

- **Legacy proposals.** Open legacy drafts appear as `add_node`/`add_edge` ops synthesized by #6 and are reviewed in the same workspace. Resolved legacy proposals show "History not available for this input (created before revision tracking)" and never a fabricated diff.
- **Migrated baseline.** Comparisons that start at it carry #6's baseline label and `historyComplete: false`.
- **`/proposals/:id`** redirects to the workspace (§4.6). The legacy accept/discard endpoints remain for external callers; the UI uses decisions.
- **Exploration view behaviour is unchanged:** focus/depth `[ ]`, expand/collapse, search `/`, drag with persisted coordinates (no revision), pin, connect, the `N`/`F`/`⌫` shortcuts, the Inspector with #3 attribution rows, frontier dashboard, sessions and export.
- **Existing tests stay green** unmodified, except for additive assertions.

## 8. Risks & Mitigations

| Risk | Mitigation |
| --- | --- |
| #6 revisions (change identity, non-adjacent comparison, refresh) change details | #7 depends only on the D1–D7 contracts (§5.1). The projection endpoint is a thin assembler, so adapting to #6 details touches one module and its tests |
| Projection endpoint drifts from #6's preview and commit | It uses #6's own `applyPatch` and passes #6's entries through unchanged. Tests assert that the After snapshot equals the committed graph after accept-all when nothing interleaves, and that UI counts equal #6 counts |
| Reverting the input's effects for Before is wrong when entities were also touched elsewhere | Those entities are flagged "Also changed by rev N", and the inspector shows both values. Without interleaving, Before is asserted equal to the graph at the recorded base |
| #8 not landed | The `MapCamera` contract is implemented minimally on the current canvas, and position precedence fixes the filtered-subset Dagre hazard. The PR states which pieces are #7-minimal |
| 1,000+ node map overloads the React Flow DOM | The default `context` lens is bounded, regions are focused one at a time, and counts come from #6, not from rendered nodes. The PR reports timings and rendered-node counts. Global-overview DOM bounds are #8's acceptance |
| Ghosts overlap new nodes | Ghosts render beneath live nodes and are non-interactive. #8 placement treats ghost bounds as soft obstacles |
| Users confuse visited, accepted and seen | Separate controls and labels (W1). Tests assert that no navigation path issues decision or ack requests |
| Historical layout is approximate | Deterministic, immutable, and labelled in a tooltip (§5.4) |
| Hardcoded demo data | Fixtures are created only via the API seed script, and E2E asserts UI ↔ API equality |

## 9. ACCEPTANCE CONTRACT

### 9.1 Global gates (all must pass; outputs pasted in the implementation PR)

| Check | Command |
| --- | --- |
| Types | `pnpm typecheck` |
| Unit / repository / API tests | `pnpm test` (all files, no `.skip`/`.only`), including the #6 suites and the new #7 files below |
| Build | `pnpm build` |
| Local migrations | `pnpm db:migrate:local` on a fresh isolated local state (#7 adds no migration) |
| Fixture seeding (real API) | `pnpm dev`, then `node scripts/seed-diff-fixture.mjs --base http://localhost:5173 --profile small` and `--profile large`. Both profiles are created **only through HTTP API calls** on isolated local D1. The script prints the created seqs, proposal ids and fixture stats as JSON, and exits non-zero on any API error. `--print-titles` prints the fixture titles one per line, without seeding |
| Browser E2E | `pnpm test:e2e`: a new script running Playwright (`@playwright/test`, a devDependency) in headless Chromium against `pnpm dev` with isolated local D1. It seeds through the script above. No remote calls; no mocking or interception of `/api/*` |

**New unit and API test files:**

- `tests/comparisonView.test.ts` — the pure assembler. Covers:
  - Before equals the graph at the recorded base when no unrelated revisions exist;
  - After equals the committed graph after accept-all;
  - all B1 op kinds reflected in After;
  - blocked dependencies;
  - interleaved, multi-commit and rebased inputs;
  - entries passed through unchanged from #6.
- `tests/diffView.test.ts` — union, statuses, layers, ghosts read-only, unannotated context, edge-only, no-op.
- `tests/diffRegions.test.ts` — grouping determinism, multi-parent and cross-domain primary/cross-references, unknown domain, disconnected nodes, unique-ID reconciliation on a ≥1,000-node synthetic graph.
- `tests/diffVisibility.test.ts` — the visibility partition sums to the total.
- `tests/diffPositions.test.ts` — precedence per coordinate time; mode/lens/layer switches leave the map identical; filtered subsets never move nodes; historical coordinates ignore later drags.
- `tests/mapCamera.test.ts` — run origin, back-to-context, reload via stored `ctx`, invalidated-entity substitution, reveal undo.
- `tests/viewState.test.ts` — URL parse/serialize round trip; push vs replace policy; Exploration ↔ Diff keeps params.
- `tests/diffWorkspaceApi.test.ts` — the projection endpoint and the UI's API sequences via the #6 D1 shim:
  - decisions with an idempotent retry, dependency-required responses and stale conflicts;
  - ack is forward-only and never advanced by reads;
  - the projection endpoint performs no writes (row counts and head unchanged).

**New E2E files (`e2e/`):** `diff-input.spec.ts`, `diff-review.spec.ts`, `diff-last-seen.spec.ts`, `diff-stability.spec.ts`, `diff-regression.spec.ts`, `diff-navigator-scale.spec.ts`, `diff-view-state.spec.ts`. Tests are named with AC prefixes, so `pnpm test -- -t "ACn"` and `pnpm test:e2e -g "ACn"` select them.

**Fixtures (seeded via API; mixed 中文 / English content):**

- **small**: accepted graph A — question, hypothesis, evidence, a parked frontier node R, an unrelated context branch in another domain, a node X to merge and a node Y to remove. Then:
  - **B1**, a typed patch: new evidence node; new edge between existing nodes; `update_node` on the hypothesis; `merge_nodes X→…`; `remove_node Y` with its incident edge removals; reopen R; `attach_source`.
  - **B2**: edge-only.
  - **B3**: identical re-import → `no_change`.
  - **P1 / P2**: two inputs created on the same base, used for interleaving.
- **large**: ≥1,000 accepted nodes, ≥4 domains, ≥10 levels, cycles, cross-links, disconnected nodes, a shared multi-parent node. A last-seen ack at a known seq is followed by changes in **two distant, initially offscreen and collapsed deep branches**: additions, an edge-only change, a removed entity, a change on the shared node and a cross-domain edge. A pending input draft has ops in both branches.

**Artifacts** (`e2e/artifacts/`, attached to the PR, light and dark themes):

- Before/Diff/After of B1 (layers all, accepted and pending, after a partial accept);
- B2 edge-only and B3 no-op;
- the interleaving banner;
- the What's Changed card and the since-last-seen Diff;
- the history panel;
- the three lenses;
- the ghost inspector;
- the dependency prompt and the conflict banner;
- a historical comparison next to the live map after a drag;
- a `.webm` recording: global overview → distant deep branch → second region → Back to original context;
- `perf.json`: load to first-region focus, region/lens/mode switch timings, rendered node counts per state, browser/OS/CPU/viewport.

### 9.2 Mapping to issue #7 acceptance criteria

| # | Issue criterion (current body) | Done when (testable) | Verified by |
| --- | --- | --- | --- |
| **AC1** | Real E2E fixture: import A then B (new node, new edge between existing nodes, modified hypothesis, deleted/merged entity, new/reopened frontier, unrelated context). Before/Diff/After show correct states and exact counts, incl. edge-only and no-op | After B1, the workspace opens `view=diff&compare=input:B1` with the first region focused, labelled with the recorded base and "proposed (draft)". **Before**: the rendered entity ids, titles and statuses deep-equal `GET /api/graph?revision=<base>` (no unrelated revisions here). **After**: equal to the ComparisonView `after`, which contains the **updated hypothesis, the removal of Y, the merge of X, reopened R and the attached source**, not just the new rows. In `tests/comparisonView.test.ts`, that `after` equals the accepted graph after accept-all (knowledge projection). **Diff**: new node, `+ link`, `Δ` hypothesis, `−` Y ghost, `⇢` X ghost, `◎ Reopened` R, subdued unrelated context. Per-type counts equal #6's preview summary fetched in the test. B2 reads "1 new link between existing nodes" with both endpoints drawn. B3 shows the "No knowledge changes" state, and the head is unchanged | `pnpm test -- tests/comparisonView.test.ts tests/diffView.test.ts -t "AC1"`; `pnpm test:e2e -g "AC1"` (`e2e/diff-input.spec.ts`); screenshots |
| **AC2** | Changes can be located and inspected with evidence; approve subset, reload and verify accepted graph/history exactly match backend. Discard leaves accepted state unchanged | Every list item selects and focuses its entity (selected id + bounding box in the viewport). The Inspector shows the op, before → after, quote/anchor and #3 rows. **Dual-layer flow:** (1) accept a subset that needs a dependency → "Also requires" → confirm; (2) the view stays on layer `all`, the accepted layer equals #6's committed part and the pending layer equals the remaining preview, and the Review Bar is still present; (3) reload: same layers and counts, the rendered accepted graph equals `GET /api/graph`, the history panel equals `GET /api/revisions`; (4) edit one pending op and reject another (its dependent shows `⊘ Blocked`); (5) accept the edited op → it moves to the accepted layer with its edited values and the pending total drops accordingly. Rejected ops are absent from the accepted map. For another input, Discard → `GET /api/graph` and head deep-equal their previous values | `pnpm test -- tests/diffWorkspaceApi.test.ts -t "AC2"`; `pnpm test:e2e -g "AC2"` (`e2e/diff-review.spec.ts`) |
| **AC3** | Reload on another visit and compare from persisted last-seen baseline; prior revision selectable; explicit acknowledgment updates baseline, not simply loading the page | In a new browser context, Home shows the card with `last_seen → head` from the cursor API. Loading Home, the map, Review, every change, all lenses, modes and views, dismissing the card, reloading and browser back/forward all leave the cursor unchanged (checked after each step; no ack request in the network log). History: picking two revisions shows counts equal to #6's net comparison for that pair. Mark as seen → the cursor equals the displayed `toSeq`; after a reload the card is gone until a new revision exists | `pnpm test -- tests/diffWorkspaceApi.test.ts -t "AC3"`; `pnpm test:e2e -g "AC3"` (`e2e/diff-last-seen.spec.ts`) |
| **AC4** | Switching modes keeps node locations and viewport stable except intentional navigation; no hidden changed items silently omitted; removed items comparison-only and not editable | Cycle through Before/Diff/After × the three lenses × the layers: every common live node's bounding box and the viewport transform stay identical within 1px, with no `fitView` call. A new revision from a decision adds nodes without moving existing ones or the viewport. **Coordinate time:** drag node N (head unchanged, so no revision), then open `rev:a..b` with b before the drag: N sits at its snapshot coordinates, a reload gives identical positions, and layout dragging is disabled there. In every lens, hidden = total − visible, and every hidden change is reachable. Ghosts have no handles or edit controls, and they are absent from Exploration and from `GET /api/graph` | `pnpm test -- tests/diffPositions.test.ts tests/diffVisibility.test.ts -t "AC4"`; `pnpm test:e2e -g "AC4"` (`e2e/diff-stability.spec.ts`) |
| **AC5** | Existing focus/expand/collapse, search, drag, inspector and attribution workflows continue; keyboard-accessible change list; statuses not colour-only | Regression in Exploration and in Diff (live coordinate time): focus and `[ ]` depth; expand/collapse; `/` search; drag persists `x/y` with no revision; connect; frontier toggle (creates a manual revision); Inspector #3 rows. Keyboard-only list: `Tab`, `J/K`, `Shift+J/K`, `Enter`, `Space`, Accept. `@axe-core/playwright` reports no serious or critical violations in either theme. A grayscale screenshot still shows every glyph and label. All existing suites pass | `pnpm test:e2e -g "AC5"` (`e2e/diff-regression.spec.ts`); `pnpm test` |
| **AC6** | Browser E2E against real persisted API, Chinese/English content, screenshots/recording of Before/Diff/After and return flow; run test/typecheck/build and E2E; PR includes results; no hardcoded demo data | All E2E runs use API-seeded mixed-language fixtures and assert UI ↔ API equality. `git grep` for any fixture title (taken from the seed script's JSON output) under `web/` and `src/` returns nothing. The PR body contains every §9.1 gate output and the artifacts | §9.1 gates; `node scripts/seed-diff-fixture.mjs --print-titles \| xargs -I{} git grep -nF {} -- web src` returns nothing; artifacts |
| **AC7** | After two successive inputs and a partial approval, per-input and since-last-visit diffs show correct distinct results. Switching views preserves selected entity and revision/baseline, no mutation. No Git branching or auto-commit | **Sequential:** ack at s0; B1 partially accepted (→ s1); B4 created on s1 and accepted (→ s2). B1's accepted layer equals only its s1 changes and its pending layer equals its remaining ops (Draft). B4 shows only its own changes. Since-last-seen equals #6's net `s0→s2` and contains no draft entries. **Interleaving:** P1 and P2 are created on the same base s; part of P1 is accepted (r1), P2 is accepted (r2), the rest of P1 is accepted (r3). P1's accepted layer = the r1 and r3 changes only, P2's changes are drawn unannotated with the "rev r2 shown as context" banner, entities touched by both carry `↻ rev r2`, and P1's counts equal #6's committed summary for P1. **Views:** Exploration → Diff → Exploration → Diff keeps `sel`, `compare`, `layer`, `mode`, `lens` and the camera; reload and browser back/forward restore the same state. Head and cursor are unchanged by all of these, and no revision appears without an Accept click | `pnpm test -- tests/comparisonView.test.ts tests/viewState.test.ts tests/diffWorkspaceApi.test.ts -t "AC7"`; `pnpm test:e2e -g "AC7"` (`e2e/diff-last-seen.spec.ts`, `e2e/diff-view-state.spec.ts`) |
| **AC8** | ≥1,000-node persisted fixture (multiple domains, ≥10 levels, two distant offscreen/collapsed changed branches; additions, edge-only, removed, shared multi-parent): discover every change via overview/aggregates and navigator without manual search or panning; inspect; selectively approve/reject drafts; return to prior camera/focus | Large profile, starting at `/map` focused on an unrelated node. The test uses **only** the What's Changed card, aggregate badges, offscreen indicators and Navigator controls; no wheel/drag on the canvas and no search box. It reaches every `changeId` of the since-last-seen comparison and of the pending draft, inspects one change per region (quote shown), accepts one op and rejects one op in different regions, then uses Back to Context once → the viewport transform, focus, selection and collapsed state equal the captured origin | `pnpm test:e2e -g "AC8"` (`e2e/diff-navigator-scale.spec.ts`); recording |
| **AC9** | Prev/next and list reach all changes exactly as the authoritative diff; aggregates reconcile to unique IDs incl. shared/cross-domain; zero-change empty state; changes hidden by filters counted and revealable | Next-change iteration up to the wrap-around visits exactly the API `changeId` set; duplicates appear only as labelled cross-references. Per-region primary counts sum to the total. Badge counts equal the unique ids beneath them. A `from = to` comparison shows the empty state with no items and no indicators. In the `changes` lens with a collapsed branch, hidden > 0 and Reveal shows the changes along with the explanation | `pnpm test -- tests/diffRegions.test.ts tests/diffVisibility.test.ts -t "AC9"`; `pnpm test:e2e -g "AC9"` |
| **AC10** | Three lenses, per-input vs last-visit baselines, Before/Diff/After, and draft/accepted review paths preserve counts, provenance, stable positions, camera history and explicit approval; acknowledgment separate | A matrix over {full, context, changes} × {input layer pending, input layer accepted, since-last-seen} × {before, diff, after}. Each cell checks: total = the API total; the inspector provenance of a fixed changed node = the API entry; common live-node positions unchanged; no decision or ack requests. Then: Back to Context returns to the matrix origin, **including after a reload** (stored `ctx`). When the origin's selected node is removed by an accepted op, Back restores the camera with the substitution notice. A shared-link context has no Back button. Ack happens only via Mark as seen | `pnpm test -- tests/mapCamera.test.ts -t "AC10"`; `pnpm test:e2e -g "AC10"` (`e2e/diff-stability.spec.ts`, `e2e/diff-view-state.spec.ts`) |
| **AC11** | Screenshots/recording of global overview → distant deep branch → second region → original context with actual app and fixture; report fixture size, browser/device, performance, test results; no hardcoded markers, fake aggregation or static mock | The AC8 run produces the `.webm`, step screenshots and `perf.json`. The PR body reports the fixture stats (from the seed script), browser/OS/CPU, timings, rendered-node counts and all gate outputs. Aggregates are asserted equal to API-derived counts (AC9), so no marker can be hardcoded | artifacts + PR body; `pnpm test:e2e -g "AC8\|AC11"` |

## 10. Authorization Limits

- **No production deployment and no remote D1 migration** (`pnpm deploy` and `pnpm db:migrate:remote` are not authorized). Verification is local and isolated.
- **No changes to `.github/workflows`.** `pnpm test:e2e` runs locally, and its results go into the PR. Adding E2E to CI requires separate authorization.
- **No agentaab capability publishing and no paid/live LLM calls.** AI paths use the existing deterministic fixtures. The #9 composer and Q&A are out of scope.
- **No layout algorithm or visual redesign** beyond the change encodings (#8). No change to #6 semantics beyond the additive D1/D2/D6 fields (§5.1).
