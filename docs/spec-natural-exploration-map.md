# Spec & TD: Natural Exploration Map — Stable Incremental Layout, Organic Branches & Map-Scale Semantic Zoom

- **Issue:** [jerryleooo/explorer#8](https://github.com/jerryleooo/explorer/issues/8), body updated 2026-12-08 18:19:44 SGT
- **Product PRD:** [jerryleooo/business#97](https://github.com/jerryleooo/business/issues/97) (local-first exploration, frontiers, semantic zoom, diff-aware map navigation)
- **Foundation (#6):** [jerryleooo/explorer#6](https://github.com/jerryleooo/explorer/issues/6), [`docs/spec-versioned-graph-diff.md`](./spec-versioned-graph-diff.md) (merged [PR #10](https://github.com/jerryleooo/explorer/pull/10))
- **Coordinated with:** [jerryleooo/explorer#7](https://github.com/jerryleooo/explorer/issues/7) ([merged Diff Workspace spec](./spec-graph-diff-workspace.md), Diff Navigator & Graph Lens; implementation in [PR #19](https://github.com/jerryleooo/explorer/pull/19)), [jerryleooo/explorer#9](https://github.com/jerryleooo/explorer/issues/9) (conversation-driven ingestion; design in [PR #12](https://github.com/jerryleooo/explorer/pull/12)), [jerryleooo/explorer#15](https://github.com/jerryleooo/explorer/issues/15) (P1 World Map experiment over the canonical graph)
- **#6 implementation:** [PR #14](https://github.com/jerryleooo/explorer/pull/14) (adds `migrations/0004_graph_revisions.sql`)
- **Implementation order, D1 migration and release prerequisites:** §13
- **Attribution principles:** [jerryleooo/explorer#3](https://github.com/jerryleooo/explorer/issues/3), [`docs/spec-source-claim-attribution.md`](./spec-source-claim-attribution.md)
- **Status:** Design Review (Stage 1)

## 1. Product Context & Current Code Evidence

Per [business#97](https://github.com/jerryleooo/business/issues/97), Explorer is a **map of how reasoning and uncertainty evolve**—directed chains of questions, hypotheses, evidence, experiments, findings, opportunities, cross-branch dependencies, and unresolved **Frontiers**—not a workflow diagram editor or a flat card board. With the updated core loop (*Graph First, Chat as Input, Diff as Feedback*), the map itself is where users orient, inspect proposed/committed `#6` patches in place (`#7`), trace cross-domain bottlenecks, and resume exploration weeks later.

Today (code baseline `main` @ `1645637`, design dependency #6 @ `b1c2ce9`), `web/components/GraphCanvas.tsx`, `web/pages/GraphPage.tsx`, and `src/domain/graph.ts` exhibit five structural gaps:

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
- **Multi-view projections over one canonical graph:** `Exploration`, `Diff`, `Frontier`, and `Knowledge` are projections over the same canonical graph, stable entity IDs, independent presentation state, and `#6` revision history. Switching views never creates knowledge commits.
- **Replaceable UI projections (P0):** Hybrid Map and a functional Compact List use the same bounded read model and validated commands (§8.4). World Map (#15) is a separate P1 experiment. Later first-party interfaces can evolve from real consumers. Declarative custom views and sandboxed extensions are future work.
- **Map-scale Semantic Zoom & diff-aware camera navigation (P0):** Four conceptual zoom levels (`L1` Global Domain/Cluster Overview → `L2` Domain/Topic Clusters → `L3` Focused Exploration Branch & Cross-Links → `L4` Node Detail/Inspector) with hysteresis, hard-capped bounded DOM rendering at global/cluster scales, total upward reachability of unique `#6` diff counts across non-tree topologies and historical removals, and a camera/context history stack (`Fit All`, `Focus on Node`, `Focus on Changes`, `Back to Context`) decoupled from layout persistence and `#6` revisions.

### 2.2 Scope & Multi-View Phasing

| Area | Delivered in `#8` | Coordinated / Follow-Up |
| --- | --- | --- |
| **Layout & stability** | Deterministic hybrid layout engine (chosen via 2-prototype benchmark), measurement-gated finite batch de-overlap for variable CJK/Latin bounds, collision-aware incremental placement, strict automatic vs. manual pin permissions with stale-state concurrency checks, explicit **Tidy Local Branch** & **Tidy Full Map** actions | — |
| **Visual hierarchy** | Compact rounded variable-size nodes, CJK/Latin unclipped typography, subtle type/status/frontier/`#3` attribution cues, perimeter-routed directional curves, distinct primary spine vs. cross-link styling, progressive edge labels | — |
| **Semantic zoom & scale** | 4-level map-scale semantic zoom (`L1`–`L4`) with hysteresis + explicit overview intent, real data-derived cluster/branch/overflow summary nodes, hard-capped bounded DOM projection (`<= 32` nodes at `L1`, `<= 120` at `L2` even on `>= 1,000`-node or zero-edge graphs) | Server-side spatial tile indexing beyond ~10k nodes (not needed for 1k–5k workspaces) |
| **Diff reachability, ghosts & camera** | Total `changeId` → clickable summary/region/ghost locator across all levels, lenses & filters (over live + historical ghost union graph `G_union`), retained removal/merge placements & both-endpoints-removed ghost fallback, offscreen/filter-escape indicators, `Fit All` overview override & `Back to Context` stack | **`#7`**: Diff review panel, Before/Diff/After operation approval UI, Diff Navigator list, `last_seen` ack UI, P1 temporal range selector |
| **Compact List** | Functional second renderer with keyboard navigation, evidence and change inspection, and explicit review through §8.4 | — |
| **Exploration View** | **Delivered now** (default hybrid map projection emphasizing reasoning paths & cross-links) | — |
| **Diff View** | **Delivered now** (shared canonical map projection rendering `#6`/`#7` Before/Diff/After & Graph Lenses in place without moving unchanged nodes) | **`#7`** owns patch decision workflows & review chrome |
| **Frontier View** | **Functional projection delivered now** (in-map frontier emphasis projection + preserved sidebar/home frontier navigation over Hybrid Map coordinates) | Follow-up: dedicated spatial priority-lane / readiness matrix projection refinements |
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
| **2. Spatial Layout (`#8`)** | Settled positions, pins, measured card envelopes and a layout version | SQLite / D1 presentation tables keyed by `(workspaceId, viewId, nodeId)` for placement and `(workspaceId, viewId)` for version (migration in §13.2). Initial Hybrid Map modes share `hybrid-map` geometry. Compact List uses no spatial rows. | **Never** |
| **3. View State (`#8`, `#7`)** | Camera/zoom, semantic level, focus, selection, collapse, lens, filters, context stack or list expansion/scroll | Browser persistence keyed by authenticated user, workspace and view. URL links may explicitly override saved focus. The active comparison and revision/baseline are carried across view switches. | **Never** |

### Core Invariants

- **I1 – Immovable settled coordinates.** Any node with **settled, persisted** non-null `(x, y)` retains its exact `(x, y)` across imports, draft previews, patch commits, diff mode switches, lens toggles, expand/collapse, post-settle title edits, selection, and browser reloads. Unpositioned nodes (`x == null || y == null`) remain in an unpersisted `pending_settle` cohort until DOM measurement settles (§4.2) so provisional pre-measurement estimates are never locked prematurely. Only deliberate manual drag or an explicit user-invoked **Tidy** action may update an unpinned settled node's coordinates.
- **I2 – Non-bypassable pin lock & permission separation.** Automatic/batch layout (`PATCH /api/layout`: `incremental`, `tidy_branch`, `tidy_full`) and deliberate single-node manual spatial edits (`PATCH /api/nodes/:id/layout`) use separate permission rules (§8.1). Automatic/Tidy operations **unconditionally** enforce `WHERE pinned = 0` with no caller bypass flag and cannot mutate `pinned`. A pinned node (`pinned === true`) cannot be dragged or moved until explicitly unpinned by a deliberate human action.
- **I3 – Collision-free automatic placement.** Every incoming or Tidy card clears the measured or conservatively reserved AABB of every settled obstacle in the placement scope, plus the 16px margin, regardless of viewport, collapse, filter or lens. The solver also checks all pairs in the movable cohort. Existing intentional overlaps remain as arranged. Persisted outer envelopes keep subsequent rendering within the checked geometry (§4.2).
- **I4 – Deterministic finite settle.** Identical topology, placement snapshot, font choice and measured bounds produce identical coordinates in finite steps. Late fonts and passive resizes never trigger coordinate writes. Measurement failure leaves the cohort pending with an explicit retry path.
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

2. **Font selection, card envelopes and complete obstacle measurement:**
   - **Lock the actual font before measuring.** Request the map card stylesheet’s fixed set of Latin and CJK face assets and styles, including faces needed by later additions. Enable only faces confirmed loaded at the lock. For glyphs outside those faces, use the same local/system stack. After 1,500 ms, lock the map instance to a local/system font stack that contains no late-arriving web faces if any required face is still pending. Apply the chosen stack explicitly to both visible cards and measurement cards. Loading events after the lock cannot change that stack, including for later additions to the same map instance. On reload a different face may be selected. Previously settled cards still use their saved outer width and height (§3), so switching fonts can change internal wrapping without changing collision geometry.
   - **Measure the outer card in layout units.** Use the real detail card style at a fixed content width and unit zoom in a hidden, inert measurement surface. Require positive finite border-box dimensions stable across two animation frames. Round the envelope outward and include any collision-relevant decoration. Store the measured width and height with the placement in the atomic write. Summary cards use separate geometry. Detail cards at all zoom levels stay within the saved envelope.
   - **Use an obstacle snapshot independent of the rendered projection.** Before incremental placement or either Tidy, page every eligible settled accepted or active-preview placement, including pinned, offscreen, filtered and collapsed cards. For fixed cards, use their persisted envelopes, which bound what the renderer is allowed to occupy. Measure missing legacy envelopes and all movable cards with the same real card component in batches of at most 32 on the hidden surface. Wait for the full snapshot and all required dimensions before solving. The version guard also covers writes that initialize or change an envelope. An unavailable measurement leaves the cohort pending with a visible retry action and zero spatial writes. Provisional cards can be measured without appearing as settled nodes.
   - **Handle subsequent resize explicitly.** Treat the saved envelope as a fixed outer box. A `ResizeObserver` watches the content as well as the border box. If a new title, font on reload or changed text metrics exceeds the available space, keep position and envelope and expose the full title/content through an accessible scroll region and the inspector, with a visible overflow affordance. Offer explicit Tidy to grow unpinned envelopes after measuring and rechecking collisions. Pinned cards keep their envelope until deliberately unpinned. Display-only changes never move established coordinates or obscure how to read the full content.

3. **Three-Phase Finite Deterministic Batch Conflict Resolver (Guaranteed Non-Overlap):**
   Let `F` be all fixed obstacles in the complete snapshot (pinned nodes and settled nodes outside the movable cohort, padded by `margin = 16px`), and `M = [m_1, …, m_k]` be the movable cohort (`pending_settle` nodes, or unpinned target nodes in `tidy_branch`/`tidy_full`), sorted deterministically by `(topologicalRank, domain, createdAt, id)`:
   - **Phase 1 — Measured Target Placement:** Compute desired anchor coordinates `(x_i^*, y_i^*)` for `M` using **actual measured `NodeBounds`**: cohesive new subgraphs lay out internally as a mini-branch first and anchor beside their connected parent(s); multi-parent bridge nodes target the forward-biased centroid of connected positioned neighbors; cycles break back-edges deterministically by `(createdAt, id)`; disconnected components target their domain's island lane (`"Unassigned"` when `domain === ""`).
   - **Phase 2 — Bounded Iterative Sweeping Separation (`<= 64` passes):** Each pass sweeps pairs in deterministic ID order. Against `f ∈ F` (`weight = ∞`, `Δf = 0`), overlapping `m_i ∈ M` shifts by the minimum-translation vector (ties broken along forward branch flow, `4px`-grid snapped). Overlapping movable pairs `(m_i, m_j)` separate symmetrically with forward rank bias and monotonically damped anchor pull so oscillation is impossible. Terminates early as soon as a pass records `0` overlaps across `(M × F) ∪ (M × M)`.
   - **Phase 3 — Exact Outer-Corridor / Expanding-Ring Fallback (Strict Termination):** If any residual subset `M_rem ⊆ M` still overlaps after `64` passes (e.g., boxed inside a dense ring of pinned nodes), remove `M_rem` and place each `m ∈ M_rem` sequentially in deterministic `(topologicalRank, id)` order on the nearest unoccupied `4px`-aligned slot along expanding rectangular rings around `(x_i^*, y_i^*)`—guaranteed to succeed at or before `bbox(F ∪ placed).max + margin` because `|F ∪ M|` is finite in `ℝ²`. Each placed node immediately joins `placed` obstacles. Before persisting, `assertZeroOverlap(M, F)` verifies `0` measured AABB collisions (throwing `LayoutInvariantError` with zero DB write on any internal bug).

4. **Intentional Re-Layout Actions:**
   - **Tidy Local Branch:** Runs Phases 1–3 with `M` = unpinned nodes in the focused/selected branch neighborhood and `F` = **all `pinned` nodes** plus **all nodes outside the branch**.
   - **Tidy Full Map:** Runs Phases 1–3 across all clusters with `M` = all unpinned nodes and `F` = **all `pinned` nodes** held at exact `(x, y)`.
   - Both persist in one atomic `PATCH /api/layout` (`mode: "tidy_branch" | "tidy_full"`) carrying the layout version and per-node `expectX, expectY` concurrency guards (§8.1).

### 4.3 Historical & Ghost Coordinate Resolution Policy (`#6` & `#7` Coordination)

Read historical membership, merge targets, provenance and both edge endpoints from #6's two-sided locators and revision reads (§5.4–5.5 of the #6 spec). Locator positions are optional revision-time hints. The map's presentation store owns last-settled positions and retains them by stable node ID when a node leaves the graph. There is no cascading deletion from the knowledge row and no removal callback or extra field required from #6.

1. **Last position in the current map frame:** Resolve a removed/merged entity's final position from its retained map placement in the live comparison frame (including a pending removal preview, where the placement is still live). Layout writes validate live or authorized pending membership inside their batch. A move that wins before a removal is retained, and a move after removal fails. For a historical comparison, use the locator's position as of that side and the historical fallbacks below. A later placement must not masquerade as a revision-time position.
2. **Shared map frame across comparisons (`resolveComparisonGeometry`):**
   - **Shared positions within a comparison:** Use #7’s fixed coordinate-time policy. Live comparisons use current Hybrid Map placement for surviving entities. Explicit historical selections use recorded #6 position hints and deterministic fallbacks for a fixed union frame. Before/Diff/After and lens changes reuse the selected frame. Later drags do not change a historical frame, including on reload.
   - **Removed & Merged Ghost Nodes (`node_removed`, `node_merged`)** resolve deterministically in topological/ID order (reproducible across reloads without DB writes):
     1. *Captured terminal position:* Use the retained removal position or historical locator hint from step 1 when present. If a live/added node's measured AABB now occupies that exact box, apply a deterministic local ghost-offset vector with a subtle tether line to the resolved position (never moving the live node).
     2. *Merge-chain target:* If no position is available and the node was merged, follow `mergedInto` (`A → B → …`) to the surviving target (or already-resolved ghost target) and place collision-free beside it.
     3. *Historical neighbor anchor:* If neither position nor merge anchor resolves, collect historical neighbors from `edge_removed` / `graphAt(fromSeq)` incident edges and place beside resolved live or ghost neighbor(s) via Phase 1–3 collision avoidance (`F` = all live nodes + already-placed ghosts).
     4. *Historical domain lane:* If no preceding tier resolves, place in the deterministic ghost/island lane of `normalizeDomain(before.domain)` (`"Unassigned"` if empty).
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

All views read the same persisted graph, review and revision state through §8.4. The map modes share one layout namespace.

1. **Exploration View *(shipped in `#8`)*:** Default projection highlighting directed reasoning paths, branch expansion/collapse, frontier beacons, and cross-links.
2. **Diff View *(shipped in `#8` + `#7`)*:** Projects `#6` comparison state (`Before` / `Diff` / `After` + `#7` `Full Map` / `Changes + Context` / `Changes Only` lenses) directly onto Hybrid Map coordinates + §4.3 ghost placements.
3. **Frontier View *(functional projection shipped in `#8`; dedicated layout refinements follow-up)*:** Emphasizes active/blocked/reopenable frontiers and their reasoning ancestry on the map synchronized with the Frontier list/sidebar.
4. **Knowledge View *(switcher contract defined in `#8`; dedicated projection follow-up)*:** Reserved `MapViewMode` slot preserving entity selection, camera context, and revision identity using the shared read model.
5. **Compact List *(shipped in `#8`)*:** A paged, keyboard-navigable list of entities and typed relationship links with expandable neighbors and a change list. A row opens the same canonical entity, comparison entry and source evidence as the map. The review panel shows pending op IDs and dependencies, submits an explicit selected accept/reject decision, and refreshes from the API. Cycles and multiple parents remain navigable through links.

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

The map adapter derives its visual node/edge categories from #6’s `entityType`, `kind`, facets and two-sided locators. Local names such as `node_removed` describe map categories. Every authoritative `#6` `DiffEntry` (`changeId`) is guaranteed **both** globally deduplicated counts (`totalUnique === diff.entries.length`) **and** at least one clickable drill-down path to its real live or ghost target at every semantic level, focus state, domain filter, and Graph Lens:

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

- **Zero unprompted camera jumps:** `GraphCanvas` stays mounted across focus, domain, map-mode, comparison and lens transitions (no route-keyed remounts, no mount-time `fitView`). Normal mutations (add/edit/drag/pin node, commit/reject ops, toggle `Before/Diff/After` or `Graph Lens`) leave `{ x, y, zoom }` untouched. Per-workspace, per-view camera + `scaleMode` persist in `sessionStorage`/`localStorage` so browser reload restores the exact viewport.
- **`Fit All (Global Overview)` & Threshold / Clamp Relationship:**
  - Triggering `Fit All` pushes the current `NavigationContextSnapshot` onto `NavigationContextStack`, sets **`scaleMode = "overview_override"`**, and deterministically enters **`L1_global`** (when `>= 2` domains exist or total nodes `> 40`) or **`L2_cluster`** (compact single-domain `<= 40`-node graph, with an inline `L1 / L2` level switch)—**even on a compact 6-node graph where geometric fit zoom `z` exceeds `T23` (`z ≈ 0.9–1.1`)**, preventing `Fit All` from ever accidentally landing in `L3`/`L4` card detail.
  - **Large-canvas framing without `minZoom` clipping:** At `L1`, the `<= 32` domain super-nodes arrange in a **direction-preserving normalized macro-frame** (preserving relative centroid bearings from Hybrid Map layout while compressing multi-ten-thousand-pixel voids so capsules render at legible scale without mutating saved node placements). In addition, React Flow's `minZoom` floor adapts dynamically as `min(0.15, max(0.01, requiredFitZoom * 0.85))` so `Fit All` frames `100%` of active overview capsules inside the viewport frustum on arbitrarily wide canvases.
  - **Releasing `overview_override`:** Clicking any `L1`/`L2` summary capsule drills down (`L1 → L2` or `L2 → L3`) and resets `scaleMode` to `"auto"`; deliberate user zoom-in (`> +15%` above settled `Fit All` zoom) transitions smoothly back to `"auto"` hysteresis without threshold flicker.
- **Intentional focus & `Back to Context` (`NavigationContextStack`):**
  - Animated over `240ms` ease-out (`0ms` under `prefers-reduced-motion: reduce`).
  - Before any intentional jump (`Fit All`, `Focus on Node`, `Focus on Changes`, `Next/Prev Region`, `L1/L2` capsule drill-down, cross-link portal jump, filter-escape reveal, search jump), pushes `{ camera: { x, y, zoom }, effectiveLevel, scaleMode, viewMode, focusId, depth, expanded, collapsed, domainFilter, selection, lens, comparisonRef }`.
  - **Back to Context** pops and restores the exact prior camera `{ x, y, zoom }`, `effectiveLevel`, `scaleMode`, collapse/filter state, and selection without undoing commits, draft decisions, or drags/pins.
  - **Disappeared-entity fallback:** If a popped snapshot's `focusId` or selected entity was deleted, merged, or discarded, restoration resolves deterministically (`#6` `mergedInto` chain → nearest surviving ancestor in saved breadcrumb path → saved `{ x, y, zoom }` clamped to valid bounds) and surfaces an explanatory `Notice`.

## 8. API, UI Contracts & Interaction with `#6` Patch/Commit Model

### 8.1 Backend Spatial API Contract (`worker/index.ts`, `worker/validation.ts`, `src/domain/repository.ts`)

The spatial endpoints use the presentation store in §3. Authenticate and authorize workspace, view and target access before planning the write. An omitted view on a legacy route means Hybrid Map. Automatic and deliberate human actions use separate permission rules.

| Endpoint | Permission & Validation Contract | Pin, Concurrency & `#6` / `#3` Semantics |
| --- | --- | --- |
| `PATCH /api/layout` | Body contains `viewId`, an obstacle snapshot token, `mode` (`incremental`, `tidy_branch` or `tidy_full`) and a nonempty array of unique `{ id, x, y, width, height, expectX, expectY }` targets. Expectations are nullable and required. Reject nonfinite coordinates, nonpositive or nonfinite dimensions, duplicates, `pinned` or `respectPins` with `400`. | On success, `200 { updatedIds, layoutVersion }` for the complete batch. Incremental targets must be unplaced. Every write requires `pinned = 0`. Any stale target or version returns `409 STALE_LAYOUT` for the whole batch. |
| `PATCH /api/nodes/:id/layout` *(new — deliberate manual drag / pin / unpin)* | Body: `{ x?: number; y?: number; pinned?: boolean; expect?: { x: number \| null; y: number \| null; pinned: boolean } }`. `x` and `y` must both be finite numbers or both omitted (`400`). New manual route requires `expect`; mismatch with DB row aborts with **`409 STALE_LAYOUT { current }`** (`0` writes) | Atomic single-row state machine:<br>1. **Drag (`{ x, y }`):** requires DB `pinned = 0` (`WHERE pinned = 0`), else **`409 NODE_PINNED`**.<br>2. **Pin-only (`{ pinned: true }`):** requires DB `x IS NOT NULL AND y IS NOT NULL` (else **`422 CANNOT_PIN_UNPOSITIONED`**); sets `pinned = 1` preserving `(x, y)` (idempotent).<br>3. **Move + Pin (`{ x, y, pinned: true }`):** atomically writes `x, y, pinned = 1` with `WHERE pinned = 0`. An already-pinned node at identical coordinates is an idempotent success. A pinned node at different coordinates returns **`409 NODE_PINNED`**.<br>4. **Unpin-only (`{ pinned: false }`):** atomically sets `pinned = 0`, preserving `(x, y)`.<br>5. **Unpin + Move (`{ x, y, pinned: false }`):** disabled in single UI gesture; API requires matching `expect: { x, y, pinned: true }` (else `409 STALE_LAYOUT`).<br>• **Zero** `#6` revisions, `node_revisions`, `touchFrontier`, or `last_seen` writes |
| `PATCH /api/nodes/:id` *(existing legacy compatibility)* | Accepts knowledge fields and/or `{ x, y, pinned }` | Spatial fields route through the exact same `PATCH /api/nodes/:id/layout` pin/unpin ordering guards above. Pure `{ x, y, pinned }` updates write **zero** `#6` revisions, `node_revisions`, or `touchFrontier` side-effects (`#6` §4.4) |

**Atomic batch CAS (SQLite and D1).** One repository `db.batch()` contains the checks and all writes. Before changing coordinates, insert a guard result into a dedicated table with `CHECK (ok = 1)`. Check the snapshot token’s workspace/view layout version, accepted head and active preview version, and, for each distinct ID, exactly one eligible placement with matching nullable coordinates, `pinned = 0`, and current authorized live/pending membership. Model unplaced rows with nullable coordinates and initialize them conditionally in the same batch if missing. Incremental also checks the unplaced predicate. Chunk checks and updates below D1's bind limit inside that batch. The checks and updates run without an interleaving writer. Keep the same predicates in the updates, save new envelopes and fill measured legacy envelopes in the same guarded batch without moving or unpinning those fixed obstacles, increment the layout version and delete the transient guard rows within the batch. Any failed guard raises a SQL error and rolls back every statement, including initialization, earlier writes and the version increment. Translate only the dedicated guard failure to `409 STALE_LAYOUT` and reread the current version and conflicting target state for the response. Other database errors roll back and propagate as errors. The client refetches and reruns settlement or asks the user to retry Tidy from current geometry.

Every successful spatial mutation, including manual and legacy edits, updates the same layout version atomically with its write. The manual route checks `expect` and current membership within the write transaction using the same guard approach. Legacy mixed knowledge/spatial requests compose both sets of validations and writes in one repository batch. Legacy callers without a client expectation use the state read by the server for that request as their CAS expectation. The compatibility path cannot bypass pin rules or #6 knowledge validation.

### 8.2 Internal UI / Layout Module Contracts (High-Level Sketch)

```ts
export type SemanticZoomLevel = "L1_global" | "L2_cluster" | "L3_branch" | "L4_detail";
export type ScaleMode = "auto" | "overview_override";
export type MapViewMode = "exploration" | "diff" | "frontier" | "knowledge";
export type GraphLens = "full" | "changes_context" | "changes_only";

export interface NodeBounds { width: number; height: number; }

export interface LayoutInput {
  graph: LayoutTopology;                         // canonical IDs and typed adjacency
  placements: ReadonlyMap<string, NodePlacement>; // view-specific positions and pins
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

1. **Draft preview in place:** Position pending additions from the authorized #6 pending comparison using stable draft IDs. Settle those IDs in the map layout namespace against accepted obstacles. The immutable original-input comparison uses read-only historical hints and transient placement for draft-only entities.
2. **Zero post-commit jump:** Accepted additions keep their canonical IDs and reuse their map placements. Reject, discard and refresh affect membership via the authoritative proposal read. A rejected ID no longer renders in the pending view. Surviving nodes keep their placements.
3. **Removals and merges:** The retained placement and #6 locator are joined by canonical ID (§4.3). Pending reviews, amendments and acceptance use existing #6 operations. View changes never rewrite proposal state.

### 8.4 Shared Projection and Command Boundary (P0)

**Dependency direction.** Hybrid Map and Compact List depend on a renderer-neutral application contract. Its server read handlers compose the graph, retrieval/evidence, #6 revision/diff services and the shared #7 comparison assembler. The bounded projection preserves #7’s comparison layers and coordinate-time semantics for both renderers. Command handlers invoke the authorized graph and review services. Domain, diff and retrieval can depend on canonical types and repository ports. They have no dependency on projection UI, layout algorithms, React Flow/Dagre, viewport types or renderer adapters. Map-only code joins placement and camera after the read model. An import-graph test checks production transitive imports including type-only imports and aliases.

**Read model.** `GET /api/workspaces/:workspaceId/projection` authenticates the caller and authorizes the workspace before resolving any IDs, including proposal, source and anchor IDs. The request supplies an accepted revision (concrete seq or `head`), and optionally a #6 accepted comparison (`from`/`to`, including `last_seen`) or a proposal ID and diff part (`proposed`, `pending`, `committed`). It selects Before/Diff/After, an optional canonical focus ID, domain/entity/change filters, and one bounded scope (overview groups, neighborhood, entity/evidence detail, or changes). Focus and filters scope the read without changing the comparison. The server resolves aliases once, returns the concrete revision/comparison identity, and pins opaque page tokens to that identity, workspace, scope and filters. Pending pages also bind to #6’s pending comparison references, which include the preview head and review-log sequence. Reauthorize every page and return `409` when that pending view changes. Unknown/reversed revisions or mismatched tokens return `422`. Preserve #6's explicit unavailable-history result for pre-migration dates.

Responses carry canonical IDs, typed edges with endpoint references, status (`accepted`, `draft` or `historical`) and authorized source/anchor references with provenance and paged quotes. Change pages carry #6 change IDs, before/after locators, authoritative unfiltered totals and deduplicated filtered totals from the full matching set. Paged overview summaries derive from real graph membership. A historical entity remains inspectable as of the comparison. Missing focus returns an explicit unavailable target with the comparison preserved. Reads never write revision, review or cursor state.

Use deterministic ordering and opaque continuation for up to 120 entities/groups, 240 edges, 100 changes and 20 evidence excerpts per response. Cap neighborhood traversal to two hops per request with continuation and typed endpoint stubs when further detail is outside the window. Page long content in detail scope. Overview receives grouped counts and drill-down keys, and map navigation can fold authoritative change pages into summaries without mounting their details. Both incremental settlement and Tidy also use an authorized, paged map-placement read (§4.2) that carries canonical IDs, coordinates, pins and saved envelopes. It ignores visibility filters and includes accepted placements and placements in the authorized active pending preview. The first page returns a snapshot token bound to workspace, view, layout version, accepted head and any active #6 pending comparison identity. Legacy cards needing measurement use content from that same canonical read point. Each page checks these versions. A stale token aborts collection or the guarded write (§8.1), and the client discards measurements and retries from a fresh snapshot. Release measuring DOM between batches. Visible viewport counts are local to the map. Canonical totals remain complete when entries are unloaded, collapsed or filtered out.

**Commands.** Both renderers call the same application commands backed by the established HTTP routes. Manual edits route through validated graph mutations. AI patch creation only creates a draft. Review/refresh/edit and legacy proposal routes delegate to the #6 command services. The server derives actor and workspace from authenticated access, verifies mutation-specific permissions and target ownership, validates schemas and graph invariants, and uses #6's base comparison, review/commit CAS, dependency checks and idempotency. Conflicting stale selections or review/commit races return the documented `409` without partial writes. Non-conflicting rebases follow #6 and are reported to the reviewer. Selected accepted operations, revision, proposal state and audit events commit atomically in one batch. Clients show the conflict and reload the preview for explicit re-review. Only a deliberate acknowledged revision submitted through the #6 monotonic `last_seen` command can advance that cursor. View state and layout use their own validated presentation writes. Existing API callers, imports and exports use the same authorized services and preserve their established wire formats.

**View switching.** Pass the active comparison/reference and selected canonical ID to the incoming renderer if it resolves there. Restore that renderer's own camera or list expansion/scroll and saved focus when valid. If a selection no longer resolves, use the saved valid context or show the missing-entity notice (§7). Navigation, reload and source inspection leave graph head, pending decisions and `last_seen` untouched.

## 9. Legacy Compatibility

- **Layout migration:** Backfill the Hybrid Map namespace from existing workspace/node coordinates and pins verbatim, including unplaced rows and pending additions. Initialize it before switching writes to the new store. Retry with insert-if-absent semantics so retries cannot overwrite newer placements. Keep legacy fields for compatibility and serve current Hybrid Map placement through existing graph/export payloads. Import legacy spatial fields into Hybrid Map only. Adopt the old workspace camera snapshot as Hybrid Map state once, leaving Compact List state independent. Migration creates no knowledge revision.
- **Legacy unpositioned graphs & baselines (`x: null, y: null`):** Legacy unplaced nodes enter `pending_settle` on first render, settle with the font lock and full obstacle measurement in §4.2, and persist via `PATCH /api/layout` (`mode: "incremental"`) without creating a `#6` revision or altering `historyComplete` on the migrated baseline. Legacy nodes deleted before ever being laid out resolve deterministic ghost coordinates via §4.3 tiers `2–4`.
- **Empty / legacy `domain` values:** Nodes with `domain === ""` group under `"Unassigned"` across `L1`/`L2` capsules and diff locators while preserving raw `domain: ""` in DB and `GET /api/export`.
- **Legacy `#3` `unknown` attribution & existing workflows:** `"unknown"` attribution never renders as personal thinking; pan/zoom, `/` search, keyboard shortcuts (`N`, `F`, `Enter`, `Delete`/`Backspace`, `Escape`, `[`, `]`), drag-to-connect, collapse/expand, `ProposalPage` legacy endpoints, `SourcePage` highlights, and `GET /api/export` (`version: 1`) remain intact.

## 10. Risks & Mitigations

| Risk | Mitigation |
| --- | --- |
| Delayed web font or later wrapping would grow a saved card | Map instance locks the selected font stack before measuring. Saved envelopes contain later reflow, with accessible overflow and explicit Tidy for unpinned cards (§4.2). |
| An unmounted pinned or settled node blocks the preferred placement | Both incremental and Tidy use a complete paged obstacle snapshot, bounded batches for missing measurements, and a write-time version guard (§§4.2, 8.1, 8.4). |
| Automatic layout or stale tab overwrites a pinned or concurrently dragged node | `PATCH /api/layout` has no bypass flag and unconditionally enforces `WHERE pinned = 0` (unplaced guard for incremental, layout version and coordinate CAS for all batches); manual drag/pin uses `PATCH /api/nodes/:id/layout` with atomic pin state machine & `expect` guard |
| Deleted/merged nodes lose post-drag coordinates because layout moves write no `#6` revisions, or removed edges have no surviving endpoints | Retained map placements and the #6 historical locators preserve the current and historical frames; §4.3 4-tier ghost cascade materializes both removed endpoints in `G_ghost` |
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
| **Local D1 Migration Check** | `pnpm db:migrate:local` (applies `0001`–`0004`, any merged `0005`, and the #8 presentation migration of §13.2 on fresh and seeded databases), plus `tests/mapPresentationMigration.test.ts` on both drivers (§13.2) |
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

### 11.3 Renderer-Neutral Acceptance Gates

These implementation gates extend AC1–AC9.

| Criterion | Named test and pass conditions | Verification |
| --- | --- | --- |
| **AC10 — Dependency direction and bounded reads** | `AC10 shared projection contract`. Check transitive imports of domain/diff/retrieval. From the same persisted bilingual fixture query both renderer scopes at an explicit revision/baseline and compare canonical IDs, evidence and authoritative diff totals. Walk pages to prove stable completeness and response caps. Cover historical and missing IDs, unknown/reversed revisions, stale pending pagination, and foreign-workspace reads and evidence requests. | `pnpm test -- tests/projectionApi.test.ts tests/projectionImports.test.ts -t AC10` |
| **AC11 — Independent renderers and shared validation** | `AC11 review from either renderer`. Run twice on reset persisted fixtures, once submitting from Hybrid Map and once from Compact List. In both, navigate directed relationships, inspect the same source quote and change details, then selectively accept/reject actual pending operations. Reload the other renderer and compare IDs, revision, op outcomes and evidence. Exercise unauthorized and stale conflicting writes through the same commands from each renderer, including a mixed multi-op approval. Assert no partial revision, op, audit or cursor writes on failure. | `npx playwright test tests/e2e/naturalExplorationMap.spec.ts -g AC11` and `pnpm test -- tests/projectionApi.test.ts -t AC11` |
| **AC12 — Independent state and migration** | `AC12 view state survives reload`. Migrate real legacy coordinates/pins and test migration retry after a new placement write. Set different map and list state, switch repeatedly, reload, and check workspace isolation, exact map layout/pins and each view's restored context. Check valid selection and missing-target fallback. Compare head, pending proposals and last-seen before and after navigation. Explicit approval and explicit acknowledgment are exercised as separate commands. | `pnpm test -- tests/layoutApi.test.ts -t AC12` and `npx playwright test tests/e2e/naturalExplorationMap.spec.ts -g AC12` |
| **AC13 — Existing behavior and evidence** | `AC13 full map regression and evidence`. Run AC1–AC12 including the persisted ≥1,000-node browser fixture and existing navigation, layout and diff flows. Include implementation boundary documentation, build/typecheck/test results, browser captures and measured performance with browser/device and mounted counts in the implementation PR. | `pnpm test`, `pnpm typecheck`, `pnpm build`, local migration checks in §11.1, and `npx playwright test tests/e2e/naturalExplorationMap.spec.ts` |

**AC1/AC2 late font and resize regression.** In Playwright, delay an actual web font request for a mixed CJK/Latin fixture past the 1,500 ms deadline. Settle and persist the new cards on system metrics, then release the request at 2–5 seconds and confirm the font loads. Check that mounted cards retain the locked computed font, measured AABBs remain disjoint and titles fit. Reload with the intended faces available and assert the same persisted coordinates, envelopes, pins and camera. Exercise longer wrapping after an edit or reload and verify the visible overflow control exposes the full text by keyboard, outer bounds stay fixed, and explicit Tidy grows only eligible unpinned cards. Run `npx playwright test tests/e2e/naturalExplorationMap.spec.ts -g "AC1|AC2"`.

**AC2/AC7 unmounted obstacle regression.** In the persisted scale fixture, pin a variable-height established card at the deterministic preferred placement of an incoming card. Keep the obstacle unmounted by a filter and outside the focus/viewport when the incoming cohort settles. Run once with a saved envelope and once with a legacy missing envelope. Reveal the obstacle to measure the real pair of AABBs, then reload and measure again. Assert disjoint boxes, unchanged established pins/positions/camera, and no more than 32 hidden measurement cards alongside the existing canvas DOM caps. Force an unavailable measurement and confirm the cohort stays pending with no writes. Race a drag between snapshot collection and submission and verify `409 STALE_LAYOUT`, no partial writes, and successful recomputation from fresh bounds. Run `npx playwright test tests/e2e/naturalExplorationMap.spec.ts -g "AC2|AC7"` and `pnpm test -- tests/layoutApi.test.ts -t "AC2"`.

**AC3 atomic layout regression.** In `tests/layoutApi.test.ts`, run `AC3 stale Tidy rolls back the whole batch` against both the SQLite driver and D1 shim. Pause a multi-node Tidy after its pre-read and before submitting the batch. From a second tab/client, pin or drag the final target, then release the stale Tidy. Assert the winner succeeds and Tidy returns `409 STALE_LAYOUT`. Compare every coordinate, pin and layout version with the state immediately after the winner and assert zero partial writes. Repeat with a stale incremental cohort, and inject a failure after an early coordinate UPDATE to exercise rollback across chunks. Run with `pnpm test -- tests/layoutApi.test.ts -t AC3`.

## 12. Authorization Limits

- **No production deployment and no remote D1 migration** (`pnpm deploy` and `pnpm db:migrate:remote` are not authorized). All database, API, and browser E2E verification runs strictly against local SQLite / local Wrangler D1.
- **No `agentaab` capability publishing and no paid/live LLM calls.** Any AI-assisted fixture path uses deterministic local test stubs, and existing runtime AI calls stay exclusively behind `agentaab`.
- **No changes to `.github/workflows`**, and no out-of-scope implementation of `#6`, `#7`, or `#9` in this design document.

## 13. Implementation Order, D1 Migration & Release Prerequisites

### 13.1 Dependencies and Order

Status on 2026-12-08: #6 implementation [PR #14](https://github.com/jerryleooo/explorer/pull/14) and #7 implementation [PR #19](https://github.com/jerryleooo/explorer/pull/19) (stacked on #14) are open. The #9 design is [PR #12](https://github.com/jerryleooo/explorer/pull/12). #15 has no design yet.

| Item | Relationship to #8 | Rule |
| --- | --- | --- |
| **#6** (PR #14, migration `0004`) | **Hard prerequisite.** #8 reads revisions, diffs, two-sided locators, pending comparisons and review commands, and its layout guard binds the accepted head and pending preview identity. Tests reuse `tests/d1Shim.ts`. | No #8 slice that touches the API, repository or migrations merges before #14 is on `main`. |
| **#7** (PR #19, no migration) | **Prerequisite for the shared read model and canvas.** #7 owns the comparison assembler (`GET /api/comparisons/view`), coordinate-time policy, review chrome, Diff Navigator and ack. #8 owns the layout engine, placement store, layout endpoints, semantic zoom, map camera implementation and the `GraphCanvas` remount/`fitView` removal. #8 keeps the camera signatures in #7 §4.5 and replaces the minimal #7 versions. | #8 slices that edit `GraphCanvas`, `GraphPage`, `web/api.ts` or comparison reads branch from `main` after #19 merges. #8 does not edit #19's branch. |
| **#9** (PR #12, migration `0005`) | **Peer consumer.** #9 depends on #7 and requests Focus on Changes and draft placement from #8 through the contracts in §§7 and 8.3. Neither feature reads the other's tables. | No ordering between #8 and #9. Each takes the next free migration number when it merges (§13.2). |
| **#15** (World Map, P1) | **Downstream.** Uses the §8.4 read model and commands. Its geometry is either derived or stored as presentation rows under its own `view_id` in the §13.2 tables, so it needs no new canonical schema. | Starts after slice 8C merges. It never blocks #8 or edits the Hybrid Map namespace. |

**#8 implementation slices**, each a separate PR with its own tests:

1. **8A – Layout engine and prototypes.** Pure `src/layout/` (Candidates A and B, the three-phase resolver, `assertZeroOverlap`) with unit tests and the benchmark (§4.1). It has no API, schema or canvas dependency, so it can start immediately.
2. **8B – Presentation store and layout API.** After #14 merges: migration (§13.2), repository port, `PATCH /api/layout`, `PATCH /api/nodes/:id/layout`, the legacy route, the paged placement snapshot and guarded batches (§8.1), with `tests/layoutApi.test.ts` on both drivers.
3. **8C – Shared projection and Compact List.** After #19 merges: `GET /api/workspaces/:workspaceId/projection`, the import-graph test and Compact List (§8.4, AC10–AC11).
4. **8D – Map integration.** After 8A–8C: canvas wiring, measurement and font lock, semantic zoom, camera stack, views and the AC1–AC13 browser runs.

### 13.2 D1 Migration (Required)

The placement store needs **one additive migration**. Use the next free number after `0004` when 8B merges. It is `0005_map_presentation.sql` if #9's `0005` has not merged, otherwise `0006_map_presentation.sql`. It must sort after `0004`. View state is browser-only and needs no schema.

```sql
CREATE TABLE map_placements (
  workspace_id TEXT NOT NULL,
  view_id TEXT NOT NULL,             -- 'hybrid-map'; other first-party views use their own ID
  node_id TEXT NOT NULL,             -- canonical or draft ID; no FK, rows outlive removal (§4.3)
  x REAL,
  y REAL,
  width REAL,
  height REAL,
  pinned INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, view_id, node_id),
  CHECK ((x IS NULL) = (y IS NULL)),
  CHECK ((width IS NULL) = (height IS NULL)),
  CHECK (width IS NULL OR (width > 0 AND height > 0)),
  CHECK (pinned IN (0, 1)),
  CHECK (pinned = 0 OR x IS NOT NULL)
);

CREATE TABLE map_layout_versions (
  workspace_id TEXT NOT NULL,
  view_id TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (workspace_id, view_id)
);

-- Transient guard rows for the atomic batch CAS (§8.1); emptied inside each batch.
CREATE TABLE map_layout_guards (
  batch_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  ok INTEGER NOT NULL CHECK (ok = 1),
  PRIMARY KEY (batch_id, seq)
);

-- Backfill Hybrid Map from legacy columns, including drafts and unplaced rows.
INSERT OR IGNORE INTO map_placements
  (workspace_id, view_id, node_id, x, y, width, height, pinned, updated_at)
SELECT workspace_id, 'hybrid-map', id,
       CASE WHEN x IS NOT NULL AND y IS NOT NULL THEN x END,
       CASE WHEN x IS NOT NULL AND y IS NOT NULL THEN y END,
       NULL, NULL,
       CASE WHEN x IS NOT NULL AND y IS NOT NULL AND pinned = 1 THEN 1 ELSE 0 END,
       strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
FROM nodes;

INSERT OR IGNORE INTO map_layout_versions (workspace_id, view_id, version)
SELECT DISTINCT workspace_id, 'hybrid-map', 0 FROM nodes;
```

- **Additive only.** It creates three tables and inserts rows. It does not alter, drop or rewrite `nodes`, `edges` or any #6 table, and it creates no revision. A coordinate with only one axis set becomes unplaced, and a pin without a position is cleared. The test asserts both.
- **Cutover.** After the migration, layout reads and writes use only `map_placements` and `map_layout_versions`. Graph and export payloads serve Hybrid Map placement in their existing `x`, `y` and `pinned` fields. A node created later gets its unplaced row inside the same guarded batch on first layout or initialization (§8.1), using insert-if-absent. Legacy `nodes.x/y/pinned` columns stay in place and are no longer written.
- **Rollback.** Code rollback is safe because nothing existing is removed. An older build reads `nodes.x/y/pinned`, which are frozen at cutover. Before rolling back, copy current Hybrid Map placement back with one documented `UPDATE nodes SET x, y, pinned FROM map_placements WHERE view_id = 'hybrid-map'` statement. The schema rollback drops the three tables and is for local databases only. No remote rollback runs without the release decision in §13.3.
- **Tests.** `tests/mapPresentationMigration.test.ts` runs on `node:sqlite` and the D1 shim. It covers a fresh database, a seeded legacy database (placed, unplaced, half-null, pinned-unplaced and draft rows), a second application of the backfill after a newer placement write (no overwrite), workspace isolation and zero `graph_revisions` rows. `pnpm db:migrate:local` must apply cleanly on fresh and seeded local state.

### 13.3 Deployment and Release Prerequisites

This design and its implementation slices are verified locally only. The following must exist before any release, and none is created by #8:

1. **Production target.** The current Cloudflare account has no `explorer` Worker and no D1 database. The production target is an open question for Jerry.
2. **D1 binding.** `wrangler.jsonc` still has the placeholder `database_id` `00000000-0000-0000-0000-000000000000`.
3. **Authentication and authorization.** The Worker API has no authentication today. §§8.1 and 8.4 require server-side workspace and actor checks before any read or write. Implementation routes every new endpoint through one access seam that resolves workspace and actor. Locally the seam resolves the single development principal, and tests cover foreign-workspace refusal through the seam. Real production authentication is a separate release prerequisite and is not part of #8.
4. **Release order once decided.** Create resources, set the binding, enable authentication, apply migrations `0001` onward in order to the new database, then deploy. Each step needs Jerry's explicit approval.

Until then: no `pnpm deploy`, no `pnpm db:migrate:remote`, no Cloudflare resource creation and no production data writes (§12).
