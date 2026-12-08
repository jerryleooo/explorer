# Spec & TD: Natural Exploration Map — Stable Incremental Layout, Organic Branches & Map-Scale Semantic Zoom

- **Issue:** [jerryleooo/explorer#8](https://github.com/jerryleooo/explorer/issues/8)
- **Product PRD:** [jerryleooo/business#97](https://github.com/jerryleooo/business/issues/97) (local-first exploration, frontiers, semantic zoom, diff-aware map navigation)
- **Foundation (#6):** [jerryleooo/explorer#6](https://github.com/jerryleooo/explorer/issues/6), [`docs/spec-versioned-graph-diff.md`](./spec-versioned-graph-diff.md) ([PR #10](https://github.com/jerryleooo/explorer/pull/10))
- **Coordinated with:** [jerryleooo/explorer#7](https://github.com/jerryleooo/explorer/issues/7) (Graph Diff workspace, Diff Navigator & Graph Lens), [jerryleooo/explorer#9](https://github.com/jerryleooo/explorer/issues/9) (conversation-driven ingestion)
- **Attribution principles:** [jerryleooo/explorer#3](https://github.com/jerryleooo/explorer/issues/3), [`docs/spec-source-claim-attribution.md`](./spec-source-claim-attribution.md)
- **Status:** Design Review (Stage 1)

## 1. Product Context & Current Code Evidence

Per [business#97](https://github.com/jerryleooo/business/issues/97), Explorer is a **map of how reasoning and uncertainty evolve**—directed chains of questions, hypotheses, evidence, experiments, findings, opportunities, cross-branch dependencies, and unresolved **Frontiers**—not a workflow diagram editor or a flat card board. With the updated core loop (*Graph First, Chat as Input, Diff as Feedback*), the map itself is where users orient, inspect proposed/committed `#6` patches in place (`#7`), trace cross-domain bottlenecks, and resume exploration weeks later.

Today (`main` @ `1645637`, stacked on `docs/spec-versioned-graph-diff` @ `6bb4a44`), `web/components/GraphCanvas.tsx`, `web/pages/GraphPage.tsx`, and `src/domain/graph.ts` exhibit five structural gaps:

1. **Rigid workflow-editor geometry.** `layout()` runs global `@dagrejs/dagre` with `rankdir: "LR", nodesep: 28, ranksep: 90`, hardcoded uniform `240×92` rectangles, and single `Position.Left` / `Position.Right` ports. Reasoning branches look like ETL pipelines rather than organic lines of inquiry.
2. **Broken incremental mental map & overlaps.** `GraphCanvas` resolves coordinates as `persisted (x, y) > prior session position > global Dagre fallback`, while `createProposal` leaves imported nodes at `x: null, y: null` (unless `attachTo` uses `positionNear`, which only tests fixed `260×110` centers around a single point). Because Dagre runs globally without locking preserved nodes or measuring variable card heights, newly arriving nodes routinely land directly on top of existing or manually arranged nodes.
3. **Unintended camera resets.** `<ReactFlow fitView>` runs on mount, and `GraphPage` keys `<GraphCanvas key={nodeId ? ... : ...}>` by focus/domain route, remounting the canvas and resetting the viewport across focus transitions and reloads.
4. **Metadata & edge-label clutter.** Every edge permanently renders its `EDGE_TYPE_LABEL` string, and `.card-meta` stacks type dot, type label, authorship mark, `existing` tag, status badge, `◎ frontier` pill, and `⌖` pin icon above every title—competing with the claim itself.
5. **Cosmetic-only zoom & unbounded DOM.** Current "semantic zoom" (`transform[2] < 0.55`) merely hides `.card-meta` and enlarges `.card-title` while keeping every detailed card and SVG edge mounted in the DOM, which neither summarizes domains/branches at overview scale nor scales to `>= 1,000`-node workspaces.

## 2. Confirmed Direction, Scope & Non-Goals

### 2.1 Confirmed Product Decisions (Jerry, 2026-12-08)

These product decisions are confirmed and binding on `#8`:

- **Hybrid Exploration Map:** Local neighborhoods read as natural, directional exploration branches; the wider map forms organic topic/domain clusters connected by distinct cross-branch and cross-domain links. Directed reasoning semantics, multiple parents (DAGs), and cycles are preserved—never flattened into a tree. Default entry frames a focused readable neighborhood rather than a giant global hairball.
- **Prototype-driven layout selection:** Compare at least **two real-data layout prototypes** within the confirmed hybrid direction on the same bilingual fixture; choose by readability and incremental stability rather than library popularity. Retain **React Flow (`@xyflow/react`)** unless prototype evidence proves a blocker. Zero continuous physics motion after settling.
- **Multi-view projections over one canonical graph:** `Exploration`, `Diff`, `Frontier`, and `Knowledge` are projections over the same canonical graph, stable entity IDs, shared spatial baseline, and `#6` revision history. Switching views never creates knowledge commits.
- **Map-scale Semantic Zoom & diff-aware camera navigation (P0):** Four conceptual zoom levels (`L1` Global Domain/Cluster Overview → `L2` Domain/Topic Clusters → `L3` Focused Exploration Branch & Cross-Links → `L4` Node Detail/Inspector) with hysteresis, hard-capped bounded DOM rendering at global/cluster scales, total upward reachability of unique `#6` diff counts across non-tree topologies and historical removals, and a camera/context history stack (`Fit All`, `Focus on Node`, `Focus on Changes`, `Back to Context`) decoupled from layout persistence and `#6` revisions.

### 2.2 Scope & Multi-View Phasing

| Area | Delivered in `#8` | Coordinated / Follow-Up |
| --- | --- | --- |
| **Layout & stability** | Deterministic hybrid layout engine (chosen via 2-prototype benchmark), measurement-gated finite batch de-overlap for variable CJK/Latin bounds, collision-aware incremental placement, strict automatic vs. manual pin permissions with stale-state concurrency checks, explicit **Tidy Local Branch** & **Tidy Full Map** actions | — |
| **Visual hierarchy** | Compact rounded variable-size nodes, CJK/Latin unclipped typography, subtle type/status/frontier/`#3` attribution cues, perimeter-routed directional curves, distinct primary spine vs. cross-link styling, progressive edge labels | — |
| **Semantic zoom & scale** | 4-level map-scale semantic zoom (`L1`–`L4`) with hysteresis + explicit overview intent, real data-derived cluster/branch/overflow summary nodes, hard-capped bounded DOM projection (`<= 32` nodes at `L1`, `<= 120` at `L2` even on `>= 1,000`-node or zero-edge graphs) | Server-side spatial tile indexing beyond ~10k nodes (not needed for 1k–5k workspaces) |
| **Diff reachability, ghosts & camera** | Total `changeId` → clickable summary/region/ghost locator across all levels, lenses & filters (over live + historical ghost union graph `G_union`), terminal removal/merge coordinate capture & both-endpoints-removed ghost fallback, offscreen/filter-escape indicators, `Fit All` overview override & `Back to Context` stack | **`#7`**: Diff review panel, Before/Diff/After operation approval UI, Diff Navigator list, `last_seen` ack UI, P1 temporal range selector |
| **Exploration View** | **Delivered now** (default hybrid map projection emphasizing reasoning paths & cross-links) | — |
| **Diff View** | **Delivered now** (shared canonical map projection rendering `#6`/`#7` Before/Diff/After & Graph Lenses in place without moving unchanged nodes) | **`#7`** owns patch decision workflows & review chrome |
| **Frontier View** | **Functional projection delivered now** (in-map frontier emphasis projection + preserved sidebar/home frontier navigation over canonical coordinates) | Follow-up: dedicated spatial priority-lane / readiness matrix projection refinements |
| **Knowledge View** | **View contract & switcher architecture defined now** (canonical ID/context/revision preservation guaranteed) | Follow-up: dedicated cross-domain association & constraint-centrality synthesis projection (`business#97`) |

### 2.3 Explicit Non-Goals

- **No 3D canvas**, **no new graph database**, **no mandatory global force-directed hairball**, and **no continuous physics simulation** or post-settle drift.
- **No flattening of directed graphs into trees** (secondary parents, cross-links, and cycles are never discarded).
- **No knowledge commits from layout, zoom, view, lens, or camera actions** (`#6` Invariant I4).
- **No re-implementation of `#6` diff storage, `#7` patch approval UX, or `#9` chat composer/extractor contracts.**

## 3. Data & State Model: Strict Separation of Knowledge, Layout & Camera

Explorer maintains three strictly orthogonal state layers:

| Layer | Contents | Persistence | `#6` Knowledge Revision? |
| --- | --- | --- | --- |
| **1. Canonical Knowledge (`#6`, `#3`)** | `nodes` (`type`, `title`, `body`, `status`, `stopNote`, `confidence`, `domain`, `claimAttribution`, `sourceRefs`), `edges`, `frontiers`, `node_source_anchors`, `graph_revisions`, `proposals` | SQLite / D1 (`0001`, `0003`, `0004`) | **Yes** — every accepted knowledge change creates one `graph_revisions` commit |
| **2. Spatial Layout (`#8`)** | Per-node settled coordinates `x: number \| null`, `y: number \| null`, and lock flag `pinned: boolean` | SQLite / D1 (`nodes.{x, y, pinned}` from `0002_spatial_layout.sql`, included in `GET /api/graph` and `GET /api/export`) | **Never** — excluded from `#6` `NodeKnowledge` projection |
| **3. Ephemeral Camera & Projection (`#8`, `#7`)** | `camera: { x, y, zoom }`, `effectiveLevel: L1..L4`, `scaleMode: "auto" \| "overview_override"`, `viewMode`, `focusId`, `depth`, `expanded`, `collapsed`, `domainFilter`, `selection`, `#7` `comparisonMode` (`before\|diff\|after`), `#7` `lens` (`full\|changes_context\|changes_only`), `contextStack` | Route URL params (`focusId`, `domain`, `view`, `proposalId`) + per-workspace `localStorage`/`sessionStorage` camera & collapse snapshot (survives reload without DB churn) | **Never** — pure client projection; also never advances `#6` `last_seen` cursor |

### Core Invariants

- **I1 – Immovable settled coordinates.** Any node with **settled, persisted** non-null `(x, y)` retains its exact `(x, y)` across imports, draft previews, patch commits, diff mode switches, lens toggles, expand/collapse, post-settle title edits, selection, and browser reloads. Unpositioned nodes (`x == null || y == null`) remain in an unpersisted `pending_settle` cohort until DOM measurement settles (§4.2) so provisional pre-measurement estimates are never locked prematurely. Only deliberate manual drag or an explicit user-invoked **Tidy** action may update an unpinned settled node's coordinates.
- **I2 – Non-bypassable pin lock & permission separation.** Automatic/batch layout (`PATCH /api/layout`: `incremental`, `tidy_branch`, `tidy_full`) and deliberate single-node manual spatial edits (`PATCH /api/nodes/:id/layout`) use separate permission rules (§8.1). Automatic/Tidy operations **unconditionally** enforce `WHERE pinned = 0` with no caller bypass flag and cannot mutate `pinned`. A pinned node (`pinned === true`) cannot be dragged or moved until explicitly unpinned by a deliberate human action.
- **I3 – Provable zero auto-overlap on measured bounds.** Every newly settled (`pending_settle`) cohort and every explicit `Tidy` cohort resolves against **actual measured DOM bounding boxes** (`AABB + 16px margin`) via a finite deterministic batch solver with guaranteed termination (§4.2), yielding `0` pairwise AABB overlaps across `(Movable × Fixed) ∪ (Movable × Movable)`. Only deliberate manual user drag may overlap two nodes.
- **I4 – Deterministic finite settle.** Given identical graph topology, persisted coordinates/pins, and measured node dimensions, layout produces bit-identical `(x, y)` coordinates in finite bounded steps with zero `Math.random()` and zero post-settle animation loop.
- **I5 – Directed graph completeness.** Every edge in the active projection—including second/third parents, cross-domain links, and cycle back-edges—is navigable and inspectable; cycle-breaking affects rank/angle hints only, never edge direction or presence.
- **I6 – Hard-capped DOM with lossless counts & total diff reachability.** Mounted canvas element counts are strictly bounded (`<= 32` summary nodes at `L1`, `<= 120` at `L2`, bounded neighborhood slices at `L3`/`L4`) regardless of disconnected island count, while node, frontier, and unique `#6` diff counts reconcile 100%, and **every** `changeId` maps to `>= 1` clickable drill-down target at every semantic level, filter, and lens (§6.2–§6.3).
- **I7 – Layout & navigation never mutate knowledge or attribution.** Spatial writes and view/camera transitions never create `graph_revisions` or `node_revisions`, never bump `frontiers.last_explored_at`, never advance `graph_cursors.last_seen`, and never alter `#3` `claimAttribution`, `authorship`, or `approvedByHuman`.

## 4. High-Level Design: Hybrid Layout, Batch De-Overlap & Ghost Geometry

### 4.1 Two-Prototype Comparison Contract

Within the confirmed Hybrid Exploration Map direction, `#8` evaluates two pure, deterministic TypeScript layout candidates (`src/layout/`) inside React Flow against the canonical bilingual fixture (`30–50` and `100+` nodes) before locking final parameters:

| Dimension | Candidate A: Anchor-Constrained Directional Spine + Organic Fan | Candidate B: Radial / Sector Branch Fan + Chord Cross-Links |
| --- | --- | --- |
| **Local branch geometry** | Forward directional reasoning spine (top-down or gently angled LR flow) where child hypotheses/evidence fan out organically proportional to subtree height and measured card bounds | Focal/root questions occupy cluster centers; child branches radiate outward into angular sectors proportional to subtree leaf weight, with concentric depth rings |
| **Global cluster & cross-link structure** | Connected domain components pack into organic cluster islands separated by explicit routing corridors; cross-domain links, `similar_to`, and cycle back-edges route as long-arc curves outside local branch spines | Domain roots arrange on a macro ring/grid of radial islands; cross-domain links and multi-parent bridges route as curved chord arcs between sectors |
| **Multi-parent & cycle handling** | Deterministic feedback-arc cycle breaking (sorted by `(createdAt, id)`); multi-parent nodes align forward of `max(parentRank)` near the lateral median of parents | Deterministic BFS spanning backbone for sector assignment; secondary parent edges and cycle back-edges render as intra/inter-sector chord curves |
| **Primary tradeoffs to benchmark** | Keeps horizontal CJK/English text aligned with forward causal reading order across 8–12+ levels; requires explicit corridor spacing so long spines do not feel rigid | Maximizes compact cluster symmetry around a hub; risks inverted reading flow in leftward/upward sectors and angular crowding on deep (`10+` level) narrow chains |

**Selection gate (recorded in PR):** Both candidates are scored on (1) `0` measured AABB overlaps on bilingual cards, (2) incremental displacement of settled existing nodes (`must equal 0`), (3) edge-crossing count & causal path traceability across `8+` levels, and (4) deterministic compute time on `1,000+` nodes. The winner ships behind `LayoutEngine`, with side-by-side comparison screenshots (`current Dagre` vs. `Candidate A` vs. `Candidate B`) included in the PR (`AC4`).

### 4.2 Variable Sizing, Measurement Settle Boundary & Finite Batch Conflict Resolution

1. **Variable Node Sizing & `pending_settle` Lifecycle (No Premature `I1` Lock):**
   - Cards drop uniform `240×92` boxes for content- and role-aware bounds (`min-width: 156px`, `max-width: 272px` at `L3`/`L4`, wrapping multi-line CJK and long English tokens cleanly without clipping; dedicated summary capsules at `L1`/`L2`).
   - Unpositioned nodes (`x == null || y == null` in DB) enter a client-side **`pending_settle`** cohort. Prior to DOM measurement, `estimateNodeBounds(node)` (grapheme-width estimator distinguishing full-width CJK vs. narrow ASCII) provides **provisional, unpersisted** mount coordinates solely so React Flow can render and measure the cards. Provisional coordinates are **never** written via `PATCH /api/layout`, so reloading before measurement completes leaves `x: null, y: null` in DB and cleanly re-runs measured settlement on reload.

2. **Font & Measurement Settle Gate:**
   - A `pending_settle` cohort (or explicit `tidy_branch` / `tidy_full` cohort) cannot finalize until:
     1. `document.fonts?.ready` resolves (or a deterministic `1500ms` font-timeout elapses, falling back to the live DOM fallback font metrics actually rendered); **and**
     2. Every mounted fixed obstacle and movable cohort node reports finite `node.measured.width > 0 && node.measured.height > 0` via React Flow's `ResizeObserver` batch that remains unchanged (`Δwidth === 0, Δheight === 0`) across **two consecutive `requestAnimationFrame` ticks**.
   - Once settled and persisted, passive `ResizeObserver` fluctuations are ignored (`0px` post-settle jitter). If a user later edits an already-settled node's title so its card grows taller, `I1` keeps all settled coordinates stationary (never silently scrambling neighbors) and offers a one-click `Tidy Local Branch` hint if the expanded card touches an unpinned neighbor.

3. **Three-Phase Finite Deterministic Batch Conflict Resolver (Guaranteed Non-Overlap):**
   Let `F` be all fixed obstacles (`pinned` nodes + settled nodes outside the movable cohort, padded by `margin = 16px`), and `M = [m_1, …, m_k]` be the movable cohort (`pending_settle` nodes, or unpinned target nodes in `tidy_branch`/`tidy_full`), sorted deterministically by `(topologicalRank, domain, createdAt, id)`:
   - **Phase 1 — Measured Target Placement:** Compute desired anchor coordinates `(x_i^*, y_i^*)` for `M` using **actual measured `NodeBounds`**: cohesive new subgraphs lay out internally as a mini-branch first and anchor beside their connected parent(s); multi-parent bridge nodes target the forward-biased centroid of connected positioned neighbors; cycles break back-edges deterministically by `(createdAt, id)`; disconnected components target their domain's island lane (`"Unassigned"` when `domain === ""`).
   - **Phase 2 — Bounded Iterative Sweeping Separation (`<= 64` passes):** Each pass sweeps pairs in deterministic ID order. Against `f ∈ F` (`weight = ∞`, `Δf = 0`), overlapping `m_i ∈ M` shifts by the minimum-translation vector (ties broken along forward branch flow, `4px`-grid snapped). Overlapping movable pairs `(m_i, m_j)` separate symmetrically with forward rank bias and monotonically damped anchor pull so oscillation is impossible. Terminates early as soon as a pass records `0` overlaps across `(M × F) ∪ (M × M)`.
   - **Phase 3 — Exact Outer-Corridor / Expanding-Ring Fallback (Strict Termination):** If any residual subset `M_rem ⊆ M` still overlaps after `64` passes (e.g., boxed inside a dense ring of pinned nodes), remove `M_rem` and place each `m ∈ M_rem` sequentially in deterministic `(topologicalRank, id)` order on the nearest unoccupied `4px`-aligned slot along expanding rectangular rings around `(x_i^*, y_i^*)`—guaranteed to succeed at or before `bbox(F ∪ placed).max + margin` because `|F ∪ M|` is finite in `ℝ²`. Each placed node immediately joins `placed` obstacles. Before persisting, `assertZeroOverlap(M, F)` verifies `0` measured AABB collisions (throwing `LayoutInvariantError` with zero DB write on any internal bug).

4. **Intentional Re-Layout Actions:**
   - **Tidy Local Branch:** Runs Phases 1–3 with `M` = unpinned nodes in the focused/selected branch neighborhood and `F` = **all `pinned` nodes** plus **all nodes outside the branch**.
   - **Tidy Full Map:** Runs Phases 1–3 across all clusters with `M` = all unpinned nodes and `F` = **all `pinned` nodes** held at exact `(x, y)`.
   - Both persist in one atomic `PATCH /api/layout` (`mode: "tidy_branch" | "tidy_full"`) carrying per-node `expectX, expectY` concurrency guards (§8.1).

### 4.3 Historical & Ghost Coordinate Resolution Policy (`#6` & `#7` Coordination)

Because layout-only moves (`PATCH /api/layout`, manual drag) intentionally write no `#6` `graph_revision_changes` rows (`I7`), `#8` and `#6` enforce an explicit contract so removed/merged ghosts and historical comparisons always have accurate, deterministic geometry:

1. **Terminal Coordinate Capture at Removal & Merge:**
   - When `deleteNode`/`remove_node` or `mergeNodes`/`merge_nodes` executes, `#6` reads the live `nodes` row immediately prior to deletion/merge and writes that full row—including its **latest post-move `(x, y, pinned)`**—into the `deleted` or `merged` change row's `before` snapshot (and draft `applyPatch` reads live `acceptedAtHead.{x, y}`).
   - In multi-revision diffs `(fromSeq, toSeq]`, knowledge `before` fields still come from the entity's first change row in `(fromSeq, toSeq]`, but **`ghostLastKnownPos` is extracted from the terminal `deleted`/`merged` change row's `before.{x, y}`** (falling back to the latest non-null `{x, y}` across change rows in `[0, toSeq]`). Thus `create → move → delete`, `edit → move → delete`, and `move → merge` always preserve the node's final pre-removal position rather than an earlier `null` or pre-drag coordinate.

2. **Canonical Spatial Frame Across Comparisons (`resolveComparisonGeometry`):**
   - **Surviving live nodes** (present in current workspace `nodes` with settled `x, y`): **always render at their current canonical `(x, y)`** across `Before`, `Diff`, `After`, and historical `rev A → rev B` comparisons—keeping common landmarks completely stationary (`Δpos === 0`) even if layout was tidied or dragged after `toSeq`.
   - **Removed & Merged Ghost Nodes (`node_removed`, `node_merged`)** resolve deterministically in topological/ID order (reproducible across reloads without DB writes):
     1. *Captured terminal position:* Use `ghostLastKnownPos` when non-null. If a live/added node's measured AABB now occupies that exact box, apply a deterministic local ghost-offset vector with a subtle tether line to `ghostLastKnownPos` (never moving the live node).
     2. *Merge-chain target:* If `ghostLastKnownPos` is `null` and merged, follow `mergedInto` (`A → B → …`) to the surviving target (or already-resolved ghost target) and place collision-free beside it.
     3. *Historical neighbor anchor:* If `ghostLastKnownPos` is `null` (e.g., migrated `0004` baseline node with `x: null, y: null` deleted before canvas settlement), collect historical neighbors from `edge_removed` / `graphAt(fromSeq)` incident edges and place beside resolved live or ghost neighbor(s) via Phase 1–3 collision avoidance (`F` = all live nodes + already-placed ghosts).
     4. *Historical domain lane:* If `ghostLastKnownPos` is `null` and no historical neighbor has coordinates, place in the deterministic ghost/island lane of `normalizeDomain(before.domain)` (`"Unassigned"` if empty).
   - **Both-Endpoints-Removed Ghost Edges (`edge_removed` where neither `sourceId` nor `targetId` survives):** Both endpoints are materialized first in `G_ghost` as a connected ghost subgraph via steps `1–4` above, guaranteeing every removed edge has two finite, non-overlapping, clickable ghost endpoint coordinates.

## 5. Visual Hierarchy, Directed Edges & Multi-View Projections

### 5.1 Low-Noise Card & Edge Hierarchy

- **Nodes (`L3`/`L4`):** Soft-rounded cards (`border-radius: 12–14px`) with generous canvas whitespace. `node.title` is primary; metadata uses restrained, accessible non-color-only signals:
  - **Node type:** subtle leading color bar + semantic glyph token (legible in light and dark themes).
  - **Frontier:** crisp accent beacon (`◎`) + subtle outer halo on unresolved frontiers; `nextAction` snippet deferred to `L4` / hover / Inspector.
  - **Epistemic status:** `validated` check accent, `rejected` muted strikethrough, `blocked` blocker glyph, `parked`/`low_roi` reduced contrast.
  - **Claim attribution (`#3`):** low-noise perspective micro-indicator (external quote mark, AI `✦`, mixed `✦·`, unknown `?` with tooltip/legend—no bulky permanent badge on every card; full `Perspective`, `Source origin`, `Created by`, `Approval`, and `SourceAnchor` quote remain in Inspector).
  - **Draft vs. Accepted (`#6`/`#7`):** uncommitted draft entities always render with dashed borders + draft badge, never as accepted knowledge; removed ghosts render with muted dashed ghost styling and are comparison-only (non-editable).
- **Directed Edges:**
  - **Perimeter/multi-side routing:** edges attach to the cleanest directional side (`Top`, `Right`, `Bottom`, `Left` from relative node vector) with smooth Bezier curves and clear arrowheads.
  - **Primary reasoning spine vs. cross-links:** local forward reasoning edges render as crisp primary curves; cross-domain links, cross-branch shortcuts, `similar_to`, `2..k`-th multi-parent edges, and cycle back-edges render as gentler higher-arc curves with subdued resting contrast (and distinct dash/hue for `contradicts` and `blocked_by`), illuminating all incident paths on hover or selection.
  - **Progressive labels:** relation labels stay hidden at `L1`/`L2` and resting `L3`, appearing on edge hover, edge selection, selected node's incident edges, changed diff edges, and `L4` detail zoom. Keyboard/click edge selection and Inspector `Connections` editing remain active at all zoom levels.

### 5.2 Canonical Multi-View Projections

All views project the single canonical `Graph` + `#6` `GraphRevision` store over shared `nodes.{x, y, pinned}`:

1. **Exploration View *(shipped in `#8`)*:** Default projection highlighting directed reasoning paths, branch expansion/collapse, frontier beacons, and cross-links.
2. **Diff View *(shipped in `#8` + `#7`)*:** Projects `#6` comparison state (`Before` / `Diff` / `After` + `#7` `Full Map` / `Changes + Context` / `Changes Only` lenses) directly onto canonical coordinates + §4.3 ghost placements.
3. **Frontier View *(functional projection shipped in `#8`; dedicated layout refinements follow-up)*:** Emphasizes active/blocked/reopenable frontiers and their reasoning ancestry on the map synchronized with the Frontier list/sidebar.
4. **Knowledge View *(switcher contract defined in `#8`; dedicated projection follow-up)*:** Reserved `MapViewMode` slot preserving entity selection, camera context, and revision identity with zero separate storage.

## 6. Map-Scale Semantic Zoom, Hard-Capped DOM & Total Diff Reachability

### 6.1 Four Conceptual Zoom Levels & Hysteresis

In continuous zoom (`scaleMode: "auto"`), camera zoom `z` transitions across four semantic levels using a hysteresis deadband (`enterUp = T + δ`, `enterDown = T - δ`, e.g., `T12 = 0.34`, `T23 = 0.60`, `T34 = 1.15`, `δ = 0.04`) so wheel/pinch zooming near a threshold never oscillates. Explicit overview actions (`Fit All`) set `scaleMode: "overview_override"` (§7) so overview level selection is deterministic across both compact and massive workspaces:

| Level | Conceptual Scale | Mounted Canvas Projection (Hard-Capped DOM, §6.3) | Information Displayed (100% Data-Derived) |
| --- | --- | --- | --- |
| **`L1`** | **Global Domain / Cluster Overview** | **Hard cap `<= 32` summary super-nodes:** grouped domain-first (`normalizeDomain`, including `"Unassigned"` and ghost-only historical domains) + `"More Domains (+D)"` overflow capsule when domains `> 31` + bundled inter-domain cross-link arcs. **Zero detailed `NodeCard` DOM mounted** | Domain/overflow title, total node count, branch & isolated-node counts, open frontier count, top root/frontier preview, inter-domain link count, and deduplicated `#6` diff pills |
| **`L2`** | **Domain / Topic Clusters** | **Hard cap `<= 120` mounted nodes:** ranked topic roots, high-degree hubs, changed/active-frontier anchors, **Collapsed Branch Capsules** (`+N`), and **Island Group / Residual Catch-All Capsules** + spine & cross-cluster links | Topic/anchor titles, branch/bucket node & frontier counts, cross-domain link indicators, and per-capsule deduplicated `#6` diff badges covering 100% of domain changes |
| **`L3`** | **Focused Exploration Branch & Cross-Links** *(default working view)* | Bounded focused neighborhood (`<= 160` mounted nodes around `focusId` or active diff region, configurable `depth`, `expanded`, `collapsed`, with paginated slice control for wide zero-edge buckets) + **Cross-Link Context Portals** + ghost overlay in `Before`/`Diff` | Full readable node titles, subtle type/status/frontier/`#3` attribution/diff cues, collapsed `+N · ΔM` pills, directional curves, hover/selected/diff edge labels |
| **`L4`** | **Node Detail & Inspector** | Focused local branch (`L3` bounded set) at close inspection scale paired with right-hand `Inspector` | In-card frontier `nextAction`/`blockedBy`, stop-reason line, source/perspective micro-summary, local edge labels, diff op pill + Inspector full notes, `#7` field-level before/after, `#3` provenance & `SourceAnchor` quote |

### 6.2 Total Change Locator & Upward Diff Reachability (`aggregateDiffForMap`)

Every authoritative `#6` `DiffEntry` (`changeId`) is guaranteed **both** globally deduplicated counts (`totalUnique === diff.entries.length`) **and** at least one clickable drill-down path to its real live or ghost target at every semantic level, focus state, domain filter, and Graph Lens:

1. **Total `ChangeLocator` Function (`locateChange(entry)`):**
   - **Live node / frontier / anchor change:** `targetKind: "node"`, `primaryEntityId: node.id`, `coords: pos(node.id)`, `domains: [normalizeDomain(node.domain)]` (if `node_changed` moved across domains, `domains: [normalizeDomain(after.domain), normalizeDomain(before.domain)]`, primary = `after.domain`, cross-ref on `before.domain`).
   - **Removed / merged node (`node_removed`, `node_merged`):** `targetKind: "ghost_node"`, `primaryEntityId: entry.entityId`, `coords: resolvedGhostPos(entry.entityId)` (§4.3 — always finite), `domains: unique([normalizeDomain(entry.before.domain), ...(intoNode ? [normalizeDomain(intoNode.domain)] : [])])`.
   - **Edge change (`edge_added`, `edge_changed`, `edge_removed` — including `betweenExisting` edge-only and both-endpoints-removed):** Endpoints `(u, v)` resolve to live or §4.3 ghost coordinates `(pos(u), pos(v))`. `targetKind: entry.kind === "edge_removed" ? "ghost_edge" : "edge"`, `primaryEntityId: entry.entityId`, `endpoints: [u, v]`, `bounds: unionAABB(pos(u), pos(v))`, `domains: unique([domain(u), domain(v)])` (using `before.domain` for removed endpoints). Cross-domain edges assign primary partition count to `domain(u)` and attach an explicit clickable `crossClusterChangeIds` badge (`↗ cross-link Δ`) to `domain(v)`—reachable from **both** domains, counted once globally via `Set<changeId>`.

2. **Rollup Over Augmented Union Graph (`G_union = G_live ∪ G_ghost`) & Residual Catch-All:**
   - Rollup traverses **`G_union`**, which unions live nodes/edges with removed/merged ghost nodes and `edge_removed` historical edges. Detached historical branches (whose connecting edge was deleted in the diff) and deleted leaf subtrees therefore stay connected to their surviving or ghost ancestors during rollup.
   - **At `L1`:** Every `locator.domains` entry maps to its mounted domain super-node—or to the `"More Domains (+D · ΔM)"` overflow super-node (§6.3)—covering `100%` of `changeId`s.
   - **At `L2`:** Within each domain `d`, cycle-safe directed traversal (`visited: Set<string>`) over `G_union` rolls hidden descendants into mounted `L2` topic anchors (if a multi-parent node is reachable from `p1` and `p2`, **both** display its hidden-change badge with a shared-branch marker while domain/global totals take `|⋃ changeIds|`). Any changed entity or ghost edge in domain `d` **not** reached forward from a mounted `L2` topic anchor (e.g., an added/deleted root, upstream parent, isolated node, or detached ghost island) is deterministically captured by its component's `Island Group Capsule` or domain `d`'s **`"Independent / Unanchored Branches (+N · ΔM)"` catch-all capsule**—guaranteeing `⋃_{el ∈ L2(d)} el.changeIds ⊇ changesTouchingDomain(d)`.
   - **At `L3` / `L4` (Across Focus Windows, Collapsed Branches, Domain Filters & Lenses):** Every `changeId` appears on `>= 1` rendered clickable surface:
     1. *Directly mounted in-viewport entity* (live or ghost node/edge);
     2. *Collapsed anchor badge (`+N · ΔM`)* traversed over `G_union` (clicking expands the ancestor path and frames `locator.bounds`);
     3. *Directional Offscreen Region Pill* on the viewport perimeter for changes in the active scope outside the camera frustum; or
     4. *Always-present Map Diff HUD / Filter- & Focus-Escape Pill* (`"Showing V of T changes · H outside focus/filter — [Next Region / Reveal]"`), wired to `#7`'s Diff Navigator. Clicking a hidden/filtered change or region pushes current context onto `Back to Context`, temporarily widens/clears the blocking domain filter, focus window, or `Changes Only` filter (showing an explicit banner, e.g., `"Revealed filtered domain 'Packaging' for cross-domain edge change"`), and frames `locator.bounds` at `L3`.

### 6.3 Bounded DOM Hierarchy & Overflow Capping (Disconnected & Many-Domain Workspaces)

To guarantee bounded DOM elements (`<= 32` at `L1`, `<= 120` at `L2`) even on pathological inputs (e.g., `1,000+` zero-edge isolated nodes, `300+` disconnected islands, or `100+` distinct domains):

- **`L1` Cap (`MAX_L1_NODES = 32`):** Disconnected components within a domain are **never** split into unbounded `L1` nodes; they aggregate inside their domain's super-node (reporting `{ totalNodes, connectedBranches, isolatedNodes, frontiers, diffSummary }`). Only when total distinct domains `< 12` may domains with `>= 2` large connected sub-clusters (`>= 25` nodes each) optionally surface up to `2` sub-cluster capsules within the `<= 32` global cap. When distinct domains exceed `31`, domains sort deterministically by `(hasDiff desc, frontierCount desc, nodeCount desc, domain asc)`: the top `31` mount individually and the tail aggregates into one clickable **`"More Domains (+D domains · N nodes · F frontiers · ΔM)"`** overflow capsule that drills down to a paginated/filterable domain list.
- **`L2` Cap (`MAX_L2_NODES = 120`):** Within an expanded domain, candidate roots/components sort deterministically by `(hasReachableDiff desc, frontierCount desc, componentSize desc, createdAt desc, id asc)`. Up to `119` top anchors/changed components mount individually; all remaining isolated singletons and minor islands pack into deterministic **Island Group Capsules** (bucketed up to `<= 120` total mounted `L2` elements, keeping exact node/frontier/diff totals). Drilling into an Island Group Capsule opens a bounded `L3` slice (`<= 80` nodes per page with `[Next slice]` pagination and filter/search).

## 7. Camera Navigation, Overview Intent & Context History Stack

Camera state and spatial layout are strictly decoupled:

- **Zero unprompted camera jumps:** `GraphCanvas` stays mounted across focus, domain, view, diff-mode, and lens transitions (no route-keyed remounts, no mount-time `fitView`). Normal mutations (add/edit/drag/pin node, commit/reject ops, toggle `Before/Diff/After` or `Graph Lens`) leave `{ x, y, zoom }` untouched. Per-workspace camera + `scaleMode` persist in `sessionStorage`/`localStorage` so browser reload restores the exact viewport.
- **`Fit All (Global Overview)` & Threshold / Clamp Relationship:**
  - Triggering `Fit All` pushes the current `NavigationContextSnapshot` onto `NavigationContextStack`, sets **`scaleMode = "overview_override"`**, and deterministically enters **`L1_global`** (when `>= 2` domains exist or total nodes `> 40`) or **`L2_cluster`** (compact single-domain `<= 40`-node graph, with an inline `L1 / L2` level switch)—**even on a compact 6-node graph where geometric fit zoom `z` exceeds `T23` (`z ≈ 0.9–1.1`)**, preventing `Fit All` from ever accidentally landing in `L3`/`L4` card detail.
  - **Large-canvas framing without `minZoom` clipping:** At `L1`, the `<= 32` domain super-nodes arrange in a **direction-preserving normalized macro-frame** (preserving relative centroid bearings from canonical layout while compressing multi-ten-thousand-pixel voids so capsules render at legible scale without mutating `nodes.{x, y}`). In addition, React Flow's `minZoom` floor adapts dynamically as `min(0.15, max(0.01, requiredFitZoom * 0.85))` so `Fit All` frames `100%` of active overview capsules inside the viewport frustum on arbitrarily wide canvases.
  - **Releasing `overview_override`:** Clicking any `L1`/`L2` summary capsule drills down (`L1 → L2` or `L2 → L3`) and resets `scaleMode` to `"auto"`; deliberate user zoom-in (`> +15%` above settled `Fit All` zoom) transitions smoothly back to `"auto"` hysteresis without threshold flicker.
- **Intentional focus & `Back to Context` (`NavigationContextStack`):**
  - Animated over `240ms` ease-out (`0ms` under `prefers-reduced-motion: reduce`).
  - Before any intentional jump (`Fit All`, `Focus on Node`, `Focus on Changes`, `Next/Prev Region`, `L1/L2` capsule drill-down, cross-link portal jump, filter-escape reveal, search jump), pushes `{ camera: { x, y, zoom }, effectiveLevel, scaleMode, viewMode, focusId, depth, expanded, collapsed, domainFilter, selection, lens, comparisonRef }`.
  - **Back to Context** pops and restores the exact prior camera `{ x, y, zoom }`, `effectiveLevel`, `scaleMode`, collapse/filter state, and selection without undoing commits, draft decisions, or drags/pins.
  - **Disappeared-entity fallback:** If a popped snapshot's `focusId` or selected entity was deleted, merged, or discarded, restoration resolves deterministically (`#6` `mergedInto` chain → nearest surviving ancestor in saved breadcrumb path → saved `{ x, y, zoom }` clamped to valid bounds) and surfaces an explanatory `Notice`.

## 8. API, UI Contracts & Interaction with `#6` Patch/Commit Model

### 8.1 Backend Spatial API Contract (`worker/index.ts`, `worker/validation.ts`, `src/domain/repository.ts`)

No SQLite/D1 schema migration is required beyond `0002_spatial_layout.sql` (`nodes.{x, y, pinned}`) and `#6`'s `0004_graph_revisions.sql`. Automatic batch layout and deliberate human spatial actions are strictly separated:

| Endpoint | Permission & Validation Contract | Pin, Concurrency & `#6` / `#3` Semantics |
| --- | --- | --- |
| `PATCH /api/layout` *(new — automatic & Tidy batch only)* | Body: `{ mode: "incremental" \| "tidy_branch" \| "tidy_full", updates: Array<{ id: string; x: number; y: number; expectX?: number \| null; expectY?: number \| null }> }`. Rejects `NaN`/`Infinity` (`400`) and rejects any `pinned` or `respectPins` field (`400`). Chunks SQL statements inside one atomic `db.batch()` (< 100 D1 bind params/stmt) | **Unconditional `WHERE pinned = 0` on every statement.**<br>• `incremental`: `WHERE workspace_id = ? AND id = ? AND pinned = 0 AND x IS NULL AND y IS NULL` — never overwrites pinned or concurrently placed/dragged nodes; returns `200 { updatedIds, skippedCurr }` so client adopts authoritative coordinates.<br>• `tidy_branch` / `tidy_full`: requires `expectX, expectY` per item; pre-batch check rejects with **`409 STALE_LAYOUT { conflicts }`** (`0` writes) if any target has `pinned = 1` or `(x, y) !== (expectX, expectY)`, and batch `UPDATE` enforces `AND pinned = 0 AND x IS ? AND y IS ?`.<br>• **Zero** `graph_revisions`, `node_revisions`, `touchFrontier`, or `last_seen` writes |
| `PATCH /api/nodes/:id/layout` *(new — deliberate manual drag / pin / unpin)* | Body: `{ x?: number; y?: number; pinned?: boolean; expect?: { x: number \| null; y: number \| null; pinned: boolean } }`. `x` and `y` must both be finite numbers or both omitted (`400`). Web client always sends `expect`; mismatch with DB row aborts with **`409 STALE_LAYOUT { current }`** (`0` writes) | Atomic single-row state machine:<br>1. **Drag (`{ x, y }`):** requires DB `pinned = 0` (`WHERE pinned = 0`), else **`409 NODE_PINNED`**.<br>2. **Pin-only (`{ pinned: true }`):** requires DB `x IS NOT NULL AND y IS NOT NULL` (else **`422 CANNOT_PIN_UNPOSITIONED`**); sets `pinned = 1` preserving `(x, y)` (idempotent).<br>3. **Move + Pin (`{ x, y, pinned: true }`):** requires DB `pinned = 0` (or already pinned at identical `x, y`); atomically writes `x, y, pinned = 1` (`WHERE pinned = 0`), else **`409 NODE_PINNED`**.<br>4. **Unpin-only (`{ pinned: false }`):** atomically sets `pinned = 0`, preserving `(x, y)`.<br>5. **Unpin + Move (`{ x, y, pinned: false }`):** disabled in single UI gesture; API requires matching `expect: { x, y, pinned: true }` (else `409 STALE_LAYOUT`).<br>• **Zero** `#6` revisions, `node_revisions`, `touchFrontier`, or `last_seen` writes |
| `PATCH /api/nodes/:id` *(existing legacy compatibility)* | Accepts knowledge fields and/or `{ x, y, pinned }` | Spatial fields route through the exact same `PATCH /api/nodes/:id/layout` pin/unpin ordering guards above. Pure `{ x, y, pinned }` updates write **zero** `#6` revisions, `node_revisions`, or `touchFrontier` side-effects (`#6` §4.4) |

### 8.2 Internal UI / Layout Module Contracts (High-Level Sketch)

```ts
export type SemanticZoomLevel = "L1_global" | "L2_cluster" | "L3_branch" | "L4_detail";
export type ScaleMode = "auto" | "overview_override";
export type MapViewMode = "exploration" | "diff" | "frontier" | "knowledge";
export type GraphLens = "full" | "changes_context" | "changes_only";

export interface NodeBounds { width: number; height: number; }

export interface LayoutInput {
  graph: Graph;
  measuredBounds: ReadonlyMap<string, NodeBounds>; // post-fonts & 2-rAF stable bounds
  movableIds: ReadonlySet<string>;                 // pending_settle cohort or unpinned Tidy scope
  mode: "incremental" | "tidy_branch" | "tidy_full";
  branchRootId?: string;
}

export interface LayoutResult {
  positions: Map<string, { x: number; y: number }>; // finite 4px-aligned, 0 pairwise AABB overlaps
  movedIds: string[];                               // subset of movableIds (pinnedIds ∩ movedIds === ∅)
  spineEdgeIds: Set<string>;
}

export interface ChangeLocator {
  changeId: string;
  targetKind: "node" | "ghost_node" | "edge" | "ghost_edge";
  primaryEntityId: string;
  endpoints?: [string, string];
  bounds: { x: number; y: number; width: number; height: number }; // guaranteed finite (§4.3)
  primaryDomain: string;
  allDomains: string[]; // includes cross-domain endpoint / pre-move / merge-target domains
}

export interface DiffRollupSummary {
  totalUnique: number;
  visibleInViewportUnique: number;
  hiddenOrFilteredUnique: number;
  locators: Map<string, ChangeLocator>;            // total map: keys === all diff.entries changeIds
  byL1Capsule: Map<string, ClusterDiffBadge>;      // <= 32 capsules (incl. More Domains overflow)
  byL2Capsule: Map<string, AnchorDiffBadge>;       // G_union rollup + Residual Catch-All capsule
  byCollapsedAnchor: Map<string, AnchorDiffBadge>; // G_union cycle-safe DAG rollup + shared marker
  regions: DiffNavigationRegion[];                 // total cover for Focus on Changes / HUD reveal
}
```

### 8.3 Interaction with `#6` Patch/Commit Lifecycle

1. **Draft preview in place:** Draft `add_node` rows keep stable IDs (`#6` I5). When previewed on the map, unpositioned draft nodes enter `pending_settle`, measure DOM bounds, resolve via the 3-phase batch solver against fixed accepted obstacles (`#6` I2), and persist to their draft rows via `PATCH /api/layout` (`mode: "incremental"`).
2. **Zero post-commit jump:** Settled or manually dragged/pinned coordinates on draft rows survive `POST /api/proposals/:id/decisions` (`proposal_id → NULL`) on the identical IDs, producing zero layout shift between preview and committed `After` state.
3. **Removal & merge snapshots:** Committing `remove_node`/`merge_nodes` (or manual delete/merge) captures the live pre-removal `nodes.{x, y, pinned}` in the terminal `graph_revision_changes.before` snapshot (§4.3).
4. **Partial acceptance, rejection & refresh (`#6` §4.5):** Rejected `add_node` drafts disappear without shifting surviving nodes; proposal refresh/rebase preserves all settled coordinates and pins.

## 9. Legacy Compatibility

- **Zero data loss & zero schema-migration blocker:** Workspaces migrated through `0001`–`0004` load unchanged. Existing user-arranged `(x, y)` and `pinned` values from `0002_spatial_layout.sql` are honored as settled `I1`/`I2` constraints.
- **Legacy unpositioned graphs & baselines (`x: null, y: null`):** Legacy unplaced nodes enter `pending_settle` on first render, settle once after font/DOM measurement with `0` overlaps, and persist via `PATCH /api/layout` (`mode: "incremental"`) without creating a `#6` revision or altering `historyComplete` on the migrated baseline. Legacy nodes deleted before ever being laid out resolve deterministic ghost coordinates via §4.3 tiers `2–4`.
- **Empty / legacy `domain` values:** Nodes with `domain === ""` group under `"Unassigned"` across `L1`/`L2` capsules and diff locators while preserving raw `domain: ""` in DB and `GET /api/export`.
- **Legacy `#3` `unknown` attribution & existing workflows:** `"unknown"` attribution never renders as personal thinking; pan/zoom, `/` search, keyboard shortcuts (`N`, `F`, `Enter`, `Delete`/`Backspace`, `Escape`, `[`, `]`), drag-to-connect, collapse/expand, `ProposalPage` legacy endpoints, `SourcePage` highlights, and `GET /api/export` (`version: 1`) remain intact.

## 10. Risks & Mitigations

| Risk | Mitigation |
| --- | --- |
| Delayed web-font swap, simultaneous multi-card CJK/Latin wrapping, or mid-load refresh causes overlaps or freezes unmeasured estimates | `pending_settle` keeps DB `x/y = null` until `document.fonts.ready` + 2-rAF `ResizeObserver` stability gate completes, followed by the 3-phase finite batch conflict resolver (with Phase 3 outer-corridor termination guarantee) |
| Automatic layout or stale tab overwrites a pinned or concurrently dragged node | `PATCH /api/layout` has no bypass flag and unconditionally enforces `WHERE pinned = 0` (`AND x IS NULL` for incremental; `expectX/Y` + `409 STALE_LAYOUT` for Tidy); manual drag/pin uses `PATCH /api/nodes/:id/layout` with atomic pin state machine & `expect` guard |
| Deleted/merged nodes lose post-drag coordinates because layout moves write no `#6` revisions, or removed edges have no surviving endpoints | Terminal `deleted`/`merged` change snapshots capture live `nodes.{x, y}`; multi-revision diffs read terminal `before.{x, y}`; §4.3 4-tier ghost cascade materializes both removed endpoints in `G_ghost` |
| Non-tree DAGs, detached historical branches, cross-domain removals, or active domain/lens filters leave a `changeId` counted but unreachable | `ChangeLocator` maps 100% of `DiffEntry`s across `G_union = G_live ∪ G_ghost` + `L2` Residual Catch-All capsule + `L3/L4` Filter/Focus-Escape HUD Reveal pill; verified by `assertEveryChangeReachable` |
| Workspaces with hundreds of disconnected singletons/islands or dozens of domains blow past `L1`/`L2` DOM bounds | Domain-first `L1` grouping + `"More Domains"` overflow cap (`<= 32` nodes) and `L2` Island Group Capsules (`<= 120` nodes) with paginated `L3` slice drill-down (§6.3) |
| `Fit All` lands in `L3`/`L4` on a small graph or clips against `minZoom` on a huge `30,000px` workspace | Explicit `scaleMode: "overview_override"` forces `L1`/`L2` overview on `Fit All`; `L1` normalized macro-frame + dynamic `minZoom` floor frames 100% of capsules; `Back` restores exact snapshot |
| Batch coordinate persistence hits D1's 100-bind-param limit | `PATCH /api/layout` chunks statements inside one atomic `db.batch()`, tested on `#6`'s `tests/d1Shim.ts` |

## 11. ACCEPTANCE CONTRACT

### 11.1 Global Gates, Shared Fixtures & Required PR Evidence

Every gate below must pass locally (with command outputs, timings, and screenshots included in the implementation PR):

| Gate | Exact Command / Check |
| --- | --- |
| **Typecheck** | `pnpm typecheck` |
| **Unit, Repository & API Tests** | `pnpm test` (Vitest, zero `.skip`/`.only`, including `tests/layoutEngine.test.ts`, `tests/semanticZoomProjection.test.ts`, `tests/layoutApi.test.ts`, plus all existing & `#6` suites green) |
| **Production Bundle Build** | `pnpm build` |
| **Local D1 Migration Check** | `pnpm db:migrate:local` (cleanly applies `0001`–`0004`; confirms `#8` needs no destructive schema changes) |
| **Scripted Local API & Concurrency Smoke** | `pnpm dev` + `node scripts/smoke-exploration-map.mjs http://localhost:5173` (seeds fixtures via HTTP, exercises >100-node D1 chunked `PATCH /api/layout`, unconditional pin-lock & `409 STALE_LAYOUT` / `409 NODE_PINNED` guards, move→delete ghost coordinate capture, and confirms `GET /api/revisions/head` `seq` never increments on layout/pin writes; exits non-zero on failure) |
| **Headless Browser E2E & Perf Suite** | `npx playwright test tests/e2e/naturalExplorationMap.spec.ts` against the real running local Vite + Worker/D1 server (zero mocked visualization or static HTML) |

**Canonical Test Fixtures (`tests/fixtures/`):**
1. **`bilingualExplorationFixtures.ts`:**
   - **8-node compact bilingual fixture** (single-domain & 2-domain variants whose geometric fit zoom exceeds `T23`, exercising `Fit All` overview override on small maps).
   - **42-node representative bilingual fixture** (Chinese + English across 3 domains + `"Unassigned"`, `9` exploration levels, directed cycles, multi-parent findings, cross-domain `contradicts`/`requires`/`similar_to` links, disconnected nodes, 4-char CJK to 110-char mixed multi-line titles, frontiers, stop reasons, and `#3` attributions) + **120-node extended bilingual fixture**.
2. **`scale1000DiffFixture.ts` (Shared `#7` / `#8` Scale & Edge-Case Fixtures):**
   - **Primary `>= 1,050`-node persisted workspace** (`6` domains + `"Unassigned"`, `>= 12` levels, wide `> 25,000px` `L3` coordinate span, cycles, multi-parent hubs, cross-domain links, disconnected islands) + authoritative `#6` diff covering **two distant hidden `>= 10`-level changed branches**, **move→delete** and **edit→move→delete** ghosts, **move→merge** ghost, **both-endpoints-removed ghost edge** & detached historical branch, **pre-layout `null`-coord baseline deletion**, **edge-only change between existing nodes**, **cross-domain edge addition & removal**, and **reopened frontier**.
   - **Disconnected / Many-Domain stress variants:** `1,000`-node zero-edge graph, `300`-island disconnected graph, and `80`-domain graph for `L1`/`L2` DOM cap verification.

**Required Visual & Performance Artifacts in Implementation PR:**
- Side-by-side screenshots on the 42-node bilingual fixture: `current Dagre LR` vs. `Prototype A` vs. `Prototype B` / chosen hybrid, with written tradeoff evaluation (seeking feedback on visual polish, not re-litigating the confirmed hybrid direction).
- Screenshots across semantic zoom levels (`L1` Global Overview, `L2` Domain/Topic Clusters, `L3` Focused Branch, `L4` Detail + Inspector) in **both light and dark themes**, plus **before vs. after incrementally appending a multi-line CJK/English batch** around pinned/dragged nodes.
- Screenshots of `1,000+`-node navigation (`L1 Overview with diff totals` → `Distant Branch Region 1` → `Distant Branch Region 2 (incl. ghost removal / edge-only change)` → `Back to Prior Context`) plus multi-view switching (`Exploration`, `Diff`, `Frontier`).
- Reproducible performance report table documenting OS/CPU/RAM, Chromium version, viewport resolution, total graph size, actual mounted `.react-flow__node` and `.react-flow__edge` DOM counts per level, and measured latencies (`ms`) for initial `L1` overview render, `L1 → L3` zoom/focus drill-down, and distant region switch.

### 11.2 Mapping to Every Issue #8 Acceptance Criterion

| # | Issue #8 Acceptance Criterion | Done When (Testable Pass Condition) | Exact Verification Command / Check |
| --- | --- | --- | --- |
| **AC1** | Actual running app with representative Chinese/English fixture: 30–50 nodes, multiple domains, 8+ levels, cycles, multiple parents, cross-links, disconnected nodes, varied title lengths; also 100+ nodes with focused navigation. Meaningful paths readable, no clipped/overlapping auto-placed nodes, directed edge types inspectable | On both the 42-node and 120-node bilingual fixtures (including delayed font/measurement settle): (1) pairwise DOM `getBoundingClientRect()` check across all visible auto-placed nodes finds **0 overlaps**; (2) `scrollHeight <= clientHeight + 1` and `scrollWidth <= clientWidth + 1` on title containers (0 clipped CJK/English titles); (3) `9`-level causal spine traces monotonically along branch flow while preserving multi-parent incoming edges and cycle back-edges; (4) hovering/selecting a directed edge reveals its relation label and opens `EdgeInspector` with editable `EdgeType` | `pnpm test -- tests/layoutEngine.test.ts -t "AC1"`, `npx playwright test tests/e2e/naturalExplorationMap.spec.ts -g "AC1"` |
| **AC2** | Append nodes/edges around an existing branch with pinned and manually moved nodes. New nodes do not overlap existing measured bounds (except user-intentional overlap); existing positions and viewport remain stable across incremental update, diff toggles and reload. No jitter after settle | Drag node `M` to `(x_M, y_M)` and pin node `P` at `(x_P, y_P)`, then append a simultaneous batch of `12` variably-sized multi-line CJK/Latin nodes + cross-links (and test pathological pinned-ring enclosure + artificial delayed font/`ResizeObserver` callbacks + reload mid-settle and post-settle): (1) 3-phase batch solver terminates in finite steps with **0 measured DOM AABB overlaps** while `M`, `P`, and all pre-existing settled nodes keep `Δx === 0, Δy === 0` (user-intentional drag overlap preserved verbatim); (2) provisional pre-measure estimates are never locked in DB before settle; (3) camera `{ x, y, zoom }` and settled positions remain identical across commit, `Before/Diff/After` toggles, and `page.reload()`; (4) DOM rect sampling at `settle`, `+250ms`, `+1000ms` records `0px` drift | `pnpm test -- tests/layoutEngine.test.ts -t "AC2"`, `pnpm test -- tests/layoutApi.test.ts -t "AC2"`, `npx playwright test tests/e2e/naturalExplorationMap.spec.ts -g "AC2"` |
| **AC3** | Expand/collapse and focus across cross-links, then return; preserve mental map and reveal hidden changed nodes. Explicit re-layout respects pins. Cycles and disconnected nodes never crash or produce invalid coordinates | (1) Collapse branch `B` hiding changed/ghost descendants → collapsed pill shows `+N · ΔM` and reveals them on expand without moving ancestors. (2) Jump across a cross-domain portal, then `Back to Context` → exact camera, collapse state, and coordinates restore. (3) `Tidy Local Branch` and `Tidy Full Map` hold all `pinned` nodes at `(x_P, y_P)` (`PATCH /api/layout` rejects any `pinned`/`respectPins` field with `400`, enforces unconditional `WHERE pinned = 0`, and returns `409 STALE_LAYOUT` on concurrent pin/drag; `PATCH /api/nodes/:id/layout` passes all 5 manual cases: drag unpinned vs `409 NODE_PINNED`, pin-only positioned vs `422` unpositioned, atomic move+pin vs already-pinned `409`, unpin-only, and stale `expect` `409`). (4) Pure cycles and disconnected islands produce finite `(x, y)` with 0 crashes | `pnpm test -- tests/layoutEngine.test.ts -t "AC3"`, `pnpm test -- tests/layoutApi.test.ts -t "AC3"`, `npx playwright test tests/e2e/naturalExplorationMap.spec.ts -g "AC3"` |
| **AC4** | Unit tests for deterministic incremental placement/collision constraints; browser tests for focus/zoom/drag/pin and screenshots at 3 zoom levels, both themes, before/after adding knowledge. Side-by-side current vs proposed screenshots & layout tradeoffs; validate against confirmed hybrid direction | (1) Repeated runs of `LayoutEngine` (including Phases 1–3 batch conflict resolution) on identical measured inputs yield deep-equal coordinates (`expect(run1).toEqual(run2)`). (2) Playwright suite exercises focus, wheel/control zoom, manual drag persistence, pin/unpin lock enforcement, and captures PNGs across semantic zoom levels (`L1`, `L2`, `L3`, `L4`) in `light` and `dark` themes, before & after appending knowledge, plus baseline Dagre vs. hybrid comparison screenshots. (3) PR body documents Candidate A vs. Candidate B benchmark metrics and tradeoffs | `pnpm test -- tests/layoutEngine.test.ts -t "AC4"`, `npx playwright test tests/e2e/naturalExplorationMap.spec.ts -g "AC4"` + PR screenshot artifacts check |
| **AC5** | `pnpm test`, `pnpm typecheck`, `build`, and actual browser checks documented in PR. Do not ship a static mock, random positions, or a cosmetic-only redesign | All §11.1 commands pass (`NodeSqliteDatabase` + `D1SqlDatabase(d1Shim)` + real local Worker/Vite Playwright E2E); grep check confirms zero `Math.random()` in `src/layout/` and `web/`; PR body includes full command outputs | `pnpm typecheck && pnpm test && pnpm build && pnpm db:migrate:local`, `node scripts/smoke-exploration-map.mjs`, `npx playwright test` |
| **AC6** | Multi-view support: demonstrate local readable branches and global cross-links on the same real fixture; switching supported views preserves underlying graph, selected node/context where meaningful and revision identity. Layout changes do not create knowledge commits. Document delivered vs follow-up views | On the 42-node bilingual fixture: (1) local branch spine and global cross-domain links are both inspectable; (2) switching `Exploration ↔ Diff ↔ Frontier` (and `Knowledge` tab contract) preserves canonical node/edge counts, selected entity ID, active comparison baseline, and `#6` `GET /api/revisions/head` `seq`; (3) drag, pin/unpin, incremental settle, `Tidy Local Branch`, and `Tidy Full Map` create `0` `graph_revisions`, `0` `node_revisions`, `0` `touchFrontier` mutations, and `0` `last_seen` cursor advances; (4) §2.2 & PR explicitly document delivered vs. follow-up views | `pnpm test -- tests/layoutApi.test.ts -t "AC6"`, `npx playwright test tests/e2e/naturalExplorationMap.spec.ts -g "AC6"`, smoke step AC6 |
| **AC7** | Shared `#7` browser fixture: `>=1,000` nodes, multiple domains, `>=10` levels, two distant hidden changed branches, cycles, multiple parents, cross-links, disconnected nodes and historical removals. At every semantic level, discover change totals and drill down to the correct real change. Global overview remains readable; no full detailed graph DOM at overview scale | On `scale1000DiffFixture` (`>= 1,050` nodes) **plus** the `1,000`-node zero-edge, `300`-island, and `80`-domain variants: (1) at `L1` Global Overview, mounted `.react-flow__node` count is **always `<= 32` (`<= 50`)** with `0` detailed `.card` DOM nodes mounted and `0` capsule overlaps (and `<= 120` at `L2` via Island Group / `"More Domains"` overflow capsules with exact lossless counts); (2) `assertEveryChangeReachable` passes at every level (`L1`–`L4`), discovering exact totals and drilling down click-by-click to **both** distant `>= 10`-level changed branches, overflowed/unanchored capsules, and historical removed ghosts without manual search or panning | `pnpm test -- tests/semanticZoomProjection.test.ts -t "AC7"`, `npx playwright test tests/e2e/naturalExplorationMap.spec.ts -g "AC7"` |
| **AC8** | Verify offscreen/collapsed indicators, aggregation uniqueness, edge-only/removal-only cases, and focus jumps after layout has settled. Zoom through thresholds without flicker; Fit All, focus on node/change, next region and Back restore spatial context and preserve pinned/manual coordinates. Switching comparison or lens does not recompute unrelated node positions | (1) Verify **total reachability** (every `changeId` maps to a clickable control whose drill-down lands its live/ghost target inside viewport DOM) and unique count reconciliation across: edge-only (`nodesAdded === 0`), **move→delete**, **edit→move→delete**, **move→merge**, **both-endpoints-removed ghost edge** & detached deleted branch, **removed cross-domain link**, **`null`-coord migrated baseline deletion**, **source-domain-filtered change** (via HUD Reveal escape), disconnected nodes, `"Unassigned"` domain, and reload. (2) Wheel-zoom sweep across `T12, T23, T34` transitions without flicker. (3) **`Fit All` on both the compact 8-node graph (`fitZoom > T23`) and wide `1,050`-node graph (`> 25,000px` span)** enters `L1`/`L2` `overview_override` with `100%` of overview capsules inside viewport frustum (no `minZoom` clipping), and `Fit All → Focus on Change → Next Region → Back to Context` (incl. deleted/merged fallback) restores exact `{ x, y, zoom, effectiveLevel, scaleMode }` and pins. (4) Switching `Before/Diff/After` (live or historical `rev A→B` after later moves) or `Graph Lens` yields `Δx === 0, Δy === 0` on all surviving positioned nodes | `pnpm test -- tests/semanticZoomProjection.test.ts -t "AC8"`, `pnpm test -- tests/layoutApi.test.ts -t "AC8"`, `npx playwright test tests/e2e/naturalExplorationMap.spec.ts -g "AC8"` |
| **AC9** | Measure and report actual rendering/interaction performance on the 1,000-node fixture (initial overview, focus/zoom, region switch); document device/browser and rendered-node counts. Provide screenshots across semantic levels and real browser tests. No arbitrary performance claims or mock visualization | Automated Playwright benchmark on `scale1000DiffFixture` records real browser `performance.now()` + post-`requestAnimationFrame` settle timings, OS/CPU/Chromium metadata, and exact mounted DOM node/edge counts across `L1` initial load, `L1 → L3` zoom/drill-down, and `Region 1 → Region 2` switch, outputting `artifacts/perf-1000-nodes.json` and semantic-level screenshots (`L1`–`L4`), all pasted verbatim in the PR | `npx playwright test tests/e2e/naturalExplorationMap.spec.ts -g "AC9"` + `artifacts/perf-1000-nodes.json` & PR screenshots check |

Each test block is prefixed with its criterion ID (`describe("AC1: ...")`, `test("AC7: ...")`) so Vitest `-t "ACn"` and Playwright `-g "ACn"` run it directly.

## 12. Authorization Limits

- **No production deployment and no remote D1 migration** (`pnpm deploy` and `pnpm db:migrate:remote` are not authorized). All database, API, and browser E2E verification runs strictly against local SQLite / local Wrangler D1.
- **No `agentaab` capability publishing and no paid/live LLM calls.** Any AI-assisted fixture path uses deterministic local test stubs, and existing runtime AI calls stay exclusively behind `agentaab`.
- **No changes to `.github/workflows`**, and no out-of-scope implementation of `#6`, `#7`, or `#9` in this design document.
