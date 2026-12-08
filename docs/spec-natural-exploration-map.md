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
- **Map-scale Semantic Zoom & diff-aware camera navigation (P0):** Four conceptual zoom levels (`L1` Global Domain/Cluster Overview → `L2` Domain/Topic Clusters → `L3` Focused Exploration Branch & Cross-Links → `L4` Node Detail/Inspector) with hysteresis, bounded DOM rendering at global/cluster scales, upward propagation of unique `#6` diff counts across non-tree topologies, and a camera/context history stack (`Fit All`, `Focus on Node`, `Focus on Changes`, `Back to Context`) decoupled from layout persistence and `#6` revisions.

### 2.2 Scope & Multi-View Phasing

| Area | Delivered in `#8` | Coordinated / Follow-Up |
| --- | --- | --- |
| **Layout & stability** | Deterministic hybrid layout engine (chosen via 2-prototype benchmark), variable measured node bounds, collision-aware incremental placement, hard pin constraints, manual drag persistence, explicit **Tidy Local Branch** & **Tidy Full Map** actions, batch layout persistence (`PATCH /api/layout`) | — |
| **Visual hierarchy** | Compact rounded variable-size nodes, CJK/Latin unclipped typography, subtle type/status/frontier/`#3` attribution cues, perimeter-routed directional curves, distinct primary spine vs. cross-link styling, progressive edge labels | — |
| **Semantic zoom & scale** | 4-level map-scale semantic zoom (`L1`–`L4`) with hysteresis, real cluster/branch summary nodes derived from canonical graph data, bounded DOM projection (`>= 1,000` nodes without full detailed DOM at overview) | Server-side spatial tile indexing beyond ~10k nodes (not needed for 1k–5k workspaces) |
| **Diff aggregation & camera** | Upward deduplicated `#6` diff summaries on clusters & collapsed branches (including edge-only, historical removals, multi-parent, cross-domain, disconnected & unassigned domain), offscreen indicators, camera controls & `Back to Context` stack with disappeared-entity recovery | **`#7`**: Diff review panel, Before/Diff/After operation approval UI, Diff Navigator list, `last_seen` ack UI, P1 temporal range selector |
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
| **2. Spatial Layout (`#8`)** | Per-node canonical coordinates `x: number \| null`, `y: number \| null`, and lock flag `pinned: boolean` | SQLite / D1 (`nodes.{x, y, pinned}` from `0002_spatial_layout.sql`, included in `GET /api/graph` and `GET /api/export`) | **Never** — excluded from `#6` `NodeKnowledge` projection |
| **3. Ephemeral Camera & Projection (`#8`, `#7`)** | `camera: { x, y, zoom }`, `semanticLevel: L1..L4`, `viewMode`, `focusId`, `depth`, `expanded`, `collapsed`, `selection`, `#7` `comparisonMode` (`before\|diff\|after`), `#7` `lens` (`full\|changes_context\|changes_only`), `contextStack` | Route URL params (`focusId`, `domain`, `view`, `proposalId`) + per-workspace `localStorage`/`sessionStorage` camera & collapse snapshot (survives reload without DB churn) | **Never** — pure client projection; also never advances `#6` `last_seen` cursor |

### Core Invariants

- **I1 – Immovable established coordinates.** Any node with non-null `(x, y)` retains its exact `(x, y)` across imports, draft previews, patch commits, diff mode switches, lens toggles, expand/collapse, selection, and browser reloads. Only manual user drag or an explicit user-invoked **Tidy** action may update an unpinned node's coordinates.
- **I2 – Hard pin constraint.** A node with `pinned === true` is never moved by incremental placement, **Tidy Local Branch**, or **Tidy Full Map**, enforced in both the pure layout solver and the `PATCH /api/layout` SQL guard (`WHERE pinned = 0`).
- **I3 – Zero auto-overlap on measured bounds.** Auto-placed and explicitly tidied nodes never overlap any existing positioned/pinned node's or sibling's measured bounding box (`AABB + margin`). Only deliberate manual user drag may overlap two nodes.
- **I4 – Deterministic finite settle.** Given identical graph topology, persisted coordinates/pins, and node dimensions, layout produces bit-identical `(x, y)` coordinates in a single finite computation with zero `Math.random()` and zero continuous animation loop.
- **I5 – Directed graph completeness.** Every edge in the active projection—including second/third parents, cross-domain links, and cycle back-edges—is navigable and inspectable; cycle-breaking affects rank/angle hints only, never edge direction or presence.
- **I6 – Bounded DOM with lossless counts.** At `L1`/`L2` overview scales (and unfocused `L3` neighborhoods on `>= 1,000`-node graphs), unmounted subgraphs are represented by real data-derived cluster/branch summary nodes whose node, frontier, and unique `#6` diff counts reconcile 100% with the full canonical graph.
- **I7 – Layout & navigation never mutate knowledge or attribution.** Spatial writes and view/camera transitions never create `graph_revisions` or `node_revisions`, never bump `frontiers.last_explored_at`, never advance `graph_cursors.last_seen`, and never alter `#3` `claimAttribution`, `authorship`, or `approvedByHuman`.

## 4. High-Level Design: Hybrid Layout Engine & Incremental Stability

### 4.1 Two-Prototype Comparison Contract

Within the confirmed Hybrid Exploration Map direction, `#8` evaluates two pure, deterministic TypeScript layout candidates (`src/layout/`) inside React Flow against the canonical bilingual fixture (`30–50` and `100+` nodes) before locking final parameters:

| Dimension | Candidate A: Anchor-Constrained Directional Spine + Organic Fan | Candidate B: Radial / Sector Branch Fan + Chord Cross-Links |
| --- | --- | --- |
| **Local branch geometry** | Forward directional reasoning spine (top-down or gently angled LR flow) where child hypotheses/evidence fan out organically proportional to subtree height and measured card bounds | Focal/root questions occupy cluster centers; child branches radiate outward into angular sectors proportional to subtree leaf weight, with concentric depth rings |
| **Global cluster & cross-link structure** | Connected domain components pack into organic cluster islands separated by explicit routing corridors; cross-domain links, `similar_to`, and cycle back-edges route as long-arc curves outside local branch spines | Domain roots arrange on a macro ring/grid of radial islands; cross-domain links and multi-parent bridges route as curved chord arcs between sectors |
| **Multi-parent & cycle handling** | Deterministic feedback-arc cycle breaking (sorted by stable ID); multi-parent nodes align forward of `max(parentRank)` near the vertical/lateral median of parents | Deterministic BFS spanning backbone for sector assignment; secondary parent edges and cycle back-edges render as intra/inter-sector chord curves |
| **Primary tradeoffs to benchmark** | Keeps horizontal CJK/English text aligned with forward causal reading order across 8–12+ levels; requires explicit corridor spacing so long spines do not feel rigid | Maximizes compact cluster symmetry around a hub; risks inverted reading flow in leftward/upward sectors and angular crowding on deep (`10+` level) narrow chains |

**Selection gate (recorded in PR):** Both candidates are scored on (1) zero AABB overlap on measured bilingual cards, (2) incremental displacement of existing nodes (`must equal 0`), (3) edge-crossing count & causal path traceability across `8+` levels, and (4) deterministic compute time on `1,000+` nodes. The winner ships behind a clean `LayoutEngine` contract, with side-by-side comparison screenshots (`current Dagre` vs. `Candidate A` vs. `Candidate B`) included in the PR (`AC4`).

### 4.2 Variable Sizing & Two-Phase Collision-Free Incremental Placement

1. **Variable Node Sizing (`NodeDimensions`):**
   - Cards drop uniform `240×92` sizing in favor of content- and role-aware bounds (`min-width: 156px`, `max-width: 272px` at `L3`/`L4`, wrapping 1–3 lines cleanly without clipping CJK or long English words; compact pills for short claims, slightly stronger visual weight for root questions and active frontiers; dedicated capsule sizes for `L1`/`L2` summaries).
   - A deterministic pure estimator `estimateNodeBounds(node, level)` computes grapheme-width-aware `(width, height)` (distinguishing full-width CJK vs. narrow Latin characters) prior to first paint so initial placement already reserves realistic space.
   - Once React Flow reports DOM `node.measured`, a **single-shot post-measure verification pass** checks newly placed unpositioned nodes against measured AABBs (`padding >= 16px`). If a newly placed node intrudes on any measured bound, only that newly placed node is nudged once to the nearest valid slot and persisted—preventing both overlap and post-settle jitter.

2. **Incremental Placement of Unpositioned Nodes (`x == null || y == null`):**
   - **Cohesive new subgraphs** (e.g., an imported branch, `explore-next` draft tree, or `#9` patch adding several linked nodes): unpositioned nodes connected to each other are laid out internally as a mini-branch first, then anchored as a unit adjacent to their connected positioned parent(s)/neighbor(s), preserving internal reasoning structure while avoiding every existing positioned/pinned AABB.
   - **Single attached node:** searches deterministic candidate slots fanning forward along the parent branch's local direction vector, minimizing distance + edge crossings subject to zero AABB overlap.
   - **Multi-parent bridge node:** targets the centroid of connected positioned parents/children (offset forward of parents), resolved outward via deterministic spiral/fan search until collision-free.
   - **Disconnected nodes & pure cycles:** cycles among unpositioned nodes break back-edges deterministically by `(createdAt, id)` order (never `NaN`/`Infinity`); components with no path to any positioned node land in a deterministic lane of their domain cluster (or the `"Unassigned"` cluster lane when `domain === ""`).
   - **Historical removed ghosts (`#7` `Before`/`Diff`):** use `#6`'s `entry.before.{x, y}` when present (nudged slightly with a ghost tether only if an added node occupies the identical box); if `before.{x, y}` was `null`, place deterministically beside surviving historical neighbors from `entry.before` edges without mutating any live node's persisted coordinates.

3. **Intentional Re-Layout Actions:**
   - **Tidy Local Branch:** Recomputes clean branch spacing for unpinned descendants/local neighborhood of the focused or selected node while treating **all `pinned` nodes** and **all nodes outside the target branch** as fixed obstacle anchors.
   - **Tidy Full Map:** Recomputes global cluster and branch positions for all unpinned nodes across the workspace while holding **every `pinned` node** at its exact `(x, y)` as hard spatial anchors.
   - Both actions require explicit user click (with undoable/confirmable clarity) and persist updated coordinates in one `PATCH /api/layout` batch.

## 5. Visual Hierarchy, Directed Edges & Multi-View Projections

### 5.1 Low-Noise Card & Edge Hierarchy

- **Nodes (`L3`/`L4`):** Soft-rounded cards (`border-radius: 12–14px`) with generous canvas breathing room. `node.title` is primary; metadata is reduced to quiet, non-competing signals:
  - **Node type:** subtle leading color bar + accessible shape/glyph token (readable in both light and dark modes; never color-only).
  - **Frontier:** crisp accent beacon (`◎`) + subtle outer ring on unresolved frontiers; `nextAction` snippet deferred to `L4` / hover / Inspector.
  - **Epistemic status:** `validated` check accent, `rejected` muted strikethrough, `blocked` warning glyph, `parked`/`low_roi` reduced contrast.
  - **Claim attribution (`#3`):** low-noise perspective micro-indicator (e.g., external quote glyph, AI `✦`, mixed `✦·`, unknown `?` with accessible tooltip/legend—no bulky permanent badge on every card; full `Perspective`, `Source origin`, `Created by`, `Approval`, and `SourceAnchor` quote remain in Inspector).
  - **Draft vs. Accepted (`#6`/`#7`):** uncommitted draft nodes/edges always use dashed outlines + draft indicator and are never visually conflated with accepted knowledge.
- **Directed Edges:**
  - **Perimeter/multi-side routing:** edges attach to the cleanest directional side/perimeter anchor (`Top`, `Right`, `Bottom`, `Left` chosen deterministically from relative node vector) with smooth Bezier curves and clear arrowheads, eliminating rigid left-in/right-out spaghetti.
  - **Primary reasoning spine vs. cross-links:** local forward reasoning edges render as crisp primary curves; cross-domain links, cross-branch shortcuts, `similar_to`, `2..k`-th multi-parent edges, and cycle back-edges render as gentler higher-arc curves with subdued resting contrast (and distinct dash/hue for `contradicts` and `blocked_by`). Hovering or selecting a node/edge illuminates all its incoming/outgoing paths—including cross-links and multiple parents.
  - **Progressive labels:** relation labels (`supports`, `contradicts`, `requires`, etc.) stay hidden at `L1`/`L2` and resting `L3`, appearing on edge hover, edge selection, selected node's incident links, changed diff edges, and `L4` detail zoom. Full accessible keyboard/click edge selection and Inspector `Connections` editing remain active at all zoom levels.

### 5.2 Canonical Multi-View Projections

All views read from the single canonical `Graph` + `#6` `GraphRevision` store and share persisted `nodes.{x, y, pinned}`:

1. **Exploration View *(shipped in `#8`)*:** Default projection highlighting directed reasoning paths, branch expansion/collapse, frontier beacons, and cross-links.
2. **Diff View *(shipped in `#8` + `#7`)*:** Projects `#6` comparison state (`Before` / `Diff` / `After` + `#7` `Full Map` / `Changes + Context` / `Changes Only` lenses) directly onto canonical coordinates. Unchanged context dims softly; added/changed/merged/frontier-transition entities and edge-only links highlight with non-color-only badges; removed entities appear strictly as non-editable comparison ghosts.
3. **Frontier View *(functional projection shipped in `#8`; dedicated layout refinements follow-up)*:** Emphasizes active/blocked/reopenable frontiers and their immediate reasoning ancestry on the map (subduing closed dead-ends) synchronized with the Frontier list/sidebar, preserving selected node and camera context.
4. **Knowledge View *(switcher contract defined in `#8`; dedicated projection follow-up)*:** Architectural slot in `ViewMode` reserving cross-domain dependency and association emphasis without separate storage or graph duplication.

Switching between any supported views preserves canonical entity IDs, `#6` active revision/comparison baseline, and current node/edge selection where present, with zero writes to `graph_revisions`.

## 6. Map-Scale Semantic Zoom, Bounded Projection & Upward Diff Aggregation

### 6.1 Four Conceptual Zoom Levels with Hysteresis

Camera zoom `z` maps to four semantic levels via a hysteresis state machine (`enterUp = T + δ`, `enterDown = T - δ`, e.g., `T12 = 0.34`, `T23 = 0.60`, `T34 = 1.15`, `δ = 0.04`) so continuous wheel/trackpad zooming across any threshold never flickers:

| Level | Conceptual Scale | Mounted Canvas Projection (Bounded DOM) | Information Displayed (100% Data-Derived) |
| --- | --- | --- | --- |
| **`L1`** | **Global Domain / Cluster Overview** | Aggregated **Domain / Island Super-Nodes** (1 per domain + `"Unassigned"` bucket, split into connected macro-clusters when disjoint) + bundled inter-cluster cross-link arcs. **Zero detailed `NodeCard` DOM mounted** | Domain/cluster name, total node count, open frontier count, top root/frontier title preview, inter-domain link count, and deduplicated `#6` diff summary pills |
| **`L2`** | **Domain / Topic Clusters** | Major topic roots, high-degree synthesis hubs, active priority frontiers, and **Collapsed Branch Summary Capsules** (`+N nodes`) + spine & cross-cluster links. Deep leaf subtrees stay unmounted | Topic/anchor titles, branch node & frontier counts, cross-domain link indicators, and per-cluster / per-branch deduplicated `#6` diff badges |
| **`L3`** | **Focused Exploration Branch & Cross-Links** *(default working view)* | Focused neighborhood (`focusView` around `focusId` or active diff region, configurable `depth`, `expanded`, `collapsed`) + **Cross-Link Context Portals** (compact clickable stubs for distant cross-domain/multi-parent endpoints) + viewport-bounded culling for wide expansions | Full readable node titles, subtle type/status/frontier/`#3` attribution/diff cues, collapsed `+N` pills with hidden diff counts, directional curves, hover/selected/diff edge labels |
| **`L4`** | **Node Detail & Inspector** | Focused local branch (`L3` bounded set) at close inspection scale paired with right-hand `Inspector` | In-card frontier `nextAction`/`blockedBy`, stop-reason line, source/perspective micro-summary, local edge labels, diff op pill + Inspector full notes, `#7` field-level before/after, `#3` provenance & `SourceAnchor` quote |

### 6.2 Deterministic Upward Diff Aggregation (`aggregateDiffForMap`)

To guarantee that a single change in a `10+`-level peripheral branch is always discoverable on a `>= 1,000`-node non-tree graph without double-counting:

1. **Authoritative Change Identity:** Every change originates from `#6` `GraphDiff.entries` and carries a unique `changeId`. Global totals always equal `diff.summary` (`totalUniqueChanges === new Set(entries.map(e => e.changeId)).size`).
2. **Domain & Historical Resolution:**
   - Live node/frontier/anchor changes resolve to `normalizeDomain(node.domain)` (empty/whitespace domain → `"Unassigned"`).
   - Historical removals/merges (`node_removed`, `node_merged`) resolve domain, historical parent attachments, and fallback coordinates from `#6`'s `entry.before` snapshot and accompanying `edge_removed` entries—so a deleted branch or deleted leaf still rolls up into its true domain and parent branch!
   - Edge-only changes (`edge_added` with `betweenExisting: true`, `edge_changed`, `edge_removed`) resolve endpoints `(u, v)` from current or `entry.before` snapshots. Intra-domain edges roll up into `domain(u)`; cross-domain edges (`domain(u) !== domain(v)`) assign primary partition ownership to `domain(u)` while attaching an explicit cross-cluster reference badge (`↗ cross-link change`) to `domain(v)`—discoverable from both clusters, counted once globally via `Set<changeId>`.
   - Disconnected changed entities (0 incident edges in `before` and `after`) group deterministically into their domain's disconnected sub-cluster (or `"Unassigned"`).
3. **Non-Tree (Multi-Parent & Cycle) Branch Rollup:**
   - Given the currently mounted individual entities `V_rendered`, any `DiffEntry` not directly visible in `V_rendered` belongs to `hiddenChanges`.
   - Each collapsed or summarized anchor `a ∈ V_rendered` computes `reachableHiddenChangeIds(a)` via cycle-safe directed traversal (`visited: Set<string>`) over live + historical `before` outgoing edges, halting at other `V_rendered` anchors.
   - When a hidden changed node has **multiple collapsed parents** `p1, p2`, **both** `p1` and `p2` display its hidden-change indicator (marked with a shared-branch cue when sets intersect) so drilling down along *any* reasoning parent reaches the real change, while parent-cluster and global banners compute set unions (`|⋃ changeIds|`) so totals never inflate.
4. **Visible vs. Total & Offscreen Accounting:**
   - The map HUD distinguishes **Visible in viewport**, **Hidden (collapsed / zoomed-out / filtered by domain or lens)**, and **Total unique comparison changes**.
   - Mounted changes currently outside the camera frustum project directional **offscreen change pills** along the canvas edge that jump directly to that changed region on click.

## 7. Camera Navigation, Context History Stack & `#7` Coordination

Camera movement and spatial layout are strictly decoupled:

- **No unprompted camera jumps:** `GraphCanvas` remains mounted across focus, domain, view, diff-mode, and lens transitions (eliminating route-keyed remounts and mount-time `fitView`). Normal mutations (creating/editing/dragging/pinning a node, accepting/rejecting operations, toggling `Before/Diff/After` or `Graph Lens`) keep the current `{ x, y, zoom }` viewport unchanged. Per-workspace viewport state persists in `sessionStorage`/`localStorage` so reloading the page restores exact camera coordinates.
- **Intentional navigation controls** (animated over `240ms` ease-out; `0ms` when `prefers-reduced-motion: reduce` is active):
  - **Fit All (Global Overview):** Frames the full workspace and enters `L1`/`L2` overview without touching node coordinates.
  - **Focus on Node:** Frames the target node and its `L3` local branch neighborhood; clicking a cross-link context portal smoothly jumps across domains to that linked neighborhood.
  - **Focus on Changes & Region Stepping (shared with `#7` Diff Navigator):** Partitions changed entities into coherent spatial/topological regions (connected changed components + 1-hop context). Steps region-by-region at readable `L3` zoom instead of fitting two distant branches into one illegible zoomed-out frame. If a target change is hidden under collapsed ancestors or a filter, temporarily expands the path with a non-destructive explanation banner.
  - **Back to Context (`NavigationContextStack`):** Before any intentional jump (`Fit All`, `Focus on Node`, `Focus on Changes`, `Next/Prev Region`, `L1/L2` cluster drill-down, cross-link jump, search selection), pushes `{ camera: { x, y, zoom }, semanticLevel, viewMode, focusId, depth, expanded, collapsed, selection, lens, comparisonRef }`. **Back to Context** pops and restores the exact prior spatial state without undoing commits, draft selections, or manual drags/pins.
  - **Disappeared-entity recovery:** If a popped snapshot references an entity since deleted, merged, or discarded from a draft, recovery resolves deterministically (`#6` `mergedInto` target → nearest surviving ancestor in saved breadcrumb path → saved `{ x, y, zoom }` clamped to canvas bounds) and posts an explicit `Notice` explaining the fallback.

## 8. API, UI Contracts & Interaction with `#6` Patch/Commit Model

### 8.1 Backend API Contract (`worker/index.ts`, `worker/validation.ts`, `src/domain/repository.ts`)

No SQLite/D1 schema migration is required beyond `0002_spatial_layout.sql` (`nodes.x`, `nodes.y`, `nodes.pinned`) and `#6`'s `0004_graph_revisions.sql`:

| Endpoint | Contract | `#6` / `#3` Semantics |
| --- | --- | --- |
| `PATCH /api/layout` *(new)* | Body: `{ updates: Array<{ id: string; x: number; y: number; pinned?: boolean }>, respectPins?: boolean }` → `200 { updated: number }`. Validates finite numbers (`400` on `NaN`/`Infinity`). Chunks SQL statements inside a single atomic `db.batch()` (staying under D1's 100-bind-param limit). When `respectPins !== false`, enforces `AND pinned = 0` so auto-settle and Tidy actions cannot overwrite pinned nodes | **Zero** `graph_revisions`, **zero** `graph_revision_changes`, **zero** `node_revisions`, **zero** `frontiers.last_explored_at` updates, **zero** `last_seen` cursor changes. Works on both accepted (`proposal_id IS NULL`) and open-proposal draft nodes |
| `PATCH /api/nodes/:id` *(existing, aligned with `#6` §4.4)* | Single-node drag/pin (`{ x, y }` or `{ pinned }`) or mixed knowledge+layout edit | Pure `{ x, y, pinned }` patch writes coordinates without creating a `#6` revision, `node_revision`, or `touchFrontier` side-effect |
| `GET /api/graph` & `GET /api/graph?revision=:seq` (`#6`) | Returns canonical `nodes` (with persisted `x, y, pinned`), `edges`, and `frontiers` | Historical `graph_revision_changes` snapshots preserve last-known `(x, y, pinned)` for `#7`/`#8` removed ghosts while `#6`'s knowledge diff projection ignores layout fields |

### 8.2 Internal UI / Layout Module Contracts (High-Level Sketch)

```ts
export type SemanticZoomLevel = "L1_global" | "L2_cluster" | "L3_branch" | "L4_detail";
export type MapViewMode = "exploration" | "diff" | "frontier" | "knowledge";
export type GraphLens = "full" | "changes_context" | "changes_only";

export interface NodeBounds { width: number; height: number; }

export interface LayoutInput {
  graph: Graph;
  measuredBounds: ReadonlyMap<string, NodeBounds>;
  mode: "incremental" | "tidy_branch" | "tidy_full";
  branchRootId?: string; // required for tidy_branch
}

export interface LayoutResult {
  positions: Map<string, { x: number; y: number }>; // all nodes, finite 4px-aligned coords
  changedIds: string[];                              // subset needing PATCH /api/layout persistence
  spineEdgeIds: Set<string>;                         // primary local branch edges vs cross-links
}

export interface DiffRollupSummary {
  totalUnique: number;
  visibleUnique: number;
  hiddenUnique: number;
  byCluster: Map<string, ClusterDiffBadge>;          // includes crossClusterChangeIds
  byCollapsedAnchor: Map<string, AnchorDiffBadge>;   // cycle-safe DAG rollup + shared indicator
  regions: DiffNavigationRegion[];                   // deterministic region targets for Focus on Changes
}
```

### 8.3 Interaction with `#6` Patch/Commit Lifecycle

1. **Draft preview in place:** When `#6` creates a proposal (`import`, `explore-next`, `POST /api/patches`, or `#9`), draft `add_node` rows have stable IDs (`#6` I5). When previewed on the map, `LayoutEngine` (`mode: "incremental"`) places unpositioned draft nodes near their connected accepted parent/neighbors without modifying any accepted node (`#6` I2).
2. **Zero post-commit jump:** Coordinates persisted on draft rows (either from initial incremental settle or reviewer drag/pin during review) remain on those same node IDs when `POST /api/proposals/:id/decisions` flips `proposal_id → NULL`. Accepting a patch produces zero layout shift between preview and committed `After` state.
3. **Partial acceptance & rejection:** Rejected `add_node` draft rows disappear cleanly without shifting surviving accepted or newly committed nodes.
4. **Conflict & refresh (`#6` §4.5):** Re-validating or rebasing a proposal against a newer `head` keeps existing spatial coordinates intact.

## 9. Legacy Compatibility

- **Zero data loss & zero schema-migration blocker:** Existing workspaces migrated through `0001`–`0004` load unchanged. Nodes that already have user-arranged `(x, y)` and `pinned` flags from `0002_spatial_layout.sql` keep their exact persisted coordinates (`I1`, `I2`).
- **Legacy unpositioned graphs (`x: null, y: null`):** On first load of a legacy workspace where nodes have `null` coordinates, deterministic hybrid layout places them cleanly once and persists via `PATCH /api/layout` without creating a `#6` knowledge commit or altering `historyComplete` on the migrated baseline.
- **Empty / legacy `domain` values:** Nodes with `domain === ""` group deterministically under `"Unassigned"` (never dropped from `L1`/`L2` clusters or diff totals) while keeping their raw `domain: ""` field untouched in storage and export unless explicitly edited by the user.
- **Legacy `#3` `unknown` attribution:** Migrated nodes with `claimAttribution.origin === "unknown"` render without false personal markers and keep full Inspector provenance behavior.
- **Existing workflows & shortcuts preserved:** Pan/zoom, `/` search, single-key shortcuts (`N`, `F`, `Enter`, `Delete`/`Backspace`, `Escape`, `[`, `]`), drag-to-connect handles, branch collapse/expand, `ProposalPage` legacy endpoints, `SourcePage` line highlights, and `GET /api/export` (`version: 1`) all remain functional.

## 10. Risks & Mitigations

| Risk | Mitigation |
| --- | --- |
| Post-measurement `ResizeObserver` adjustments cause subtle card jitter or cascading shifts | Pre-paint CJK/ASCII-aware `estimateNodeBounds` + strict **one-shot** post-measure nudge restricted exclusively to newly placed unpositioned nodes; already-persisted nodes have infinite weight |
| Deep (`10+` level) narrow branches or dense multi-parent hubs crowd or cross excessively in one hybrid geometry | Mandatory 2-prototype benchmark (`Candidate A` vs. `Candidate B`) on real bilingual deep-chain + cross-link fixtures before locking layout parameters; explicit **Tidy Local Branch** escape hatch |
| Zooming near semantic level boundaries causes rapid DOM swap / visual flicker | Hysteresis deadband (`±δ`) between zoom-in and zoom-out thresholds + keeping `GraphCanvas` mounted without React key resets |
| Non-tree DAGs (shared multi-parent nodes, cross-domain edges, cycles) inflate diff counts or hide removed entities | Cycle-safe visited sets + `Set<changeId>` deduplication at every rollup boundary; removed nodes/edges anchored via `#6` `entry.before` snapshots; unit tests assert `visible + hidden === totalUnique === diff.entries.length` |
| Mounting `>= 1,000` React Flow custom cards + SVG labels degrades browser pan/zoom frame rate | `L1`/`L2` mount only aggregated cluster/topic/branch summary nodes (`O(clusters)` DOM nodes); `L3`/`L4` project bounded focused neighborhoods + cross-link portals |
| Batch coordinate persistence hits Cloudflare D1's 100-bound-parameter-per-statement limit on `1,000+` nodes | `PATCH /api/layout` chunks updates into multi-row/per-chunk statements within one atomic `db.batch()`, tested against `#6`'s `tests/d1Shim.ts` |

## 11. ACCEPTANCE CONTRACT

### 11.1 Global Gates, Shared Fixtures & Required PR Evidence

Every gate below must pass locally (with command outputs, timings, and screenshots included in the implementation PR):

| Gate | Exact Command / Check |
| --- | --- |
| **Typecheck** | `pnpm typecheck` |
| **Unit, Repository & API Tests** | `pnpm test` (Vitest, zero `.skip`/`.only`, including `tests/layoutEngine.test.ts`, `tests/semanticZoomProjection.test.ts`, `tests/layoutApi.test.ts`, plus all existing & `#6` suites green) |
| **Production Bundle Build** | `pnpm build` |
| **Local D1 Migration Check** | `pnpm db:migrate:local` (cleanly applies `0001`–`0004`; confirms `#8` needs no destructive schema changes) |
| **Scripted Local API & Layout Invariant Smoke** | `pnpm dev` + `node scripts/smoke-exploration-map.mjs http://localhost:5173` (seeds fixtures via HTTP, exercises `PATCH /api/layout` >100-node chunking, pin-lock enforcement, and asserts `GET /api/revisions/head` `seq` does not increment on layout writes; exits non-zero on failure) |
| **Headless Browser E2E & Perf Suite** | `npx playwright test tests/e2e/naturalExplorationMap.spec.ts` against the real running local Vite + Worker/D1 server (zero mocked visualization or static HTML) |

**Canonical Test Fixtures (`tests/fixtures/`):**
1. **`bilingualExplorationFixtures.ts`:**
   - **42-node bilingual fixture** (Chinese + English research across 3 domains + `"Unassigned"`, `9` exploration levels, directed cycles, multi-parent findings, cross-domain `contradicts`/`requires`/`similar_to` links, disconnected nodes, 4-char CJK to 110-char mixed titles, frontiers, stop reasons, and `#3` personal/external/AI/unknown attributions).
   - **120-node extended bilingual fixture** for medium-scale focused neighborhood navigation.
2. **`scale1000DiffFixture.ts` (Shared `#7` / `#8` Scale Fixture):**
   - Persisted graph of **`>= 1,050` nodes**, `6` domains + `"Unassigned"`, `>= 12` exploration levels, directed cycles, multi-parent hubs, cross-domain links, disconnected islands, and an authoritative `#6` diff touching **two distant initially offscreen/collapsed deep branches** (covering node additions, node content update, **edge-only link between existing nodes**, **historical node & edge removals**, **shared multi-parent changed node**, **cross-domain edge change**, and **frontier reopen**).

**Required Visual & Performance Artifacts in Implementation PR:**
- Side-by-side screenshots on the 42-node bilingual fixture: `current Dagre LR` vs. `Prototype A` vs. `Prototype B` / chosen hybrid, with written tradeoff evaluation (seeking feedback on visual polish, not re-litigating the confirmed hybrid direction).
- Screenshots across semantic zoom levels (`L1` Global Overview, `L2` Domain/Topic Clusters, `L3` Focused Branch, `L4` Detail + Inspector) in **both light and dark themes**, plus **before vs. after incrementally appending knowledge** around pinned/dragged nodes.
- Screenshots of `1,000+`-node navigation (`L1 Overview with diff totals` → `Distant Branch Region 1` → `Distant Branch Region 2` → `Back to Prior Context`) plus multi-view switching (`Exploration`, `Diff`, `Frontier`).
- Reproducible performance report table documenting OS/CPU/RAM, Chromium version, viewport resolution, total graph size, actual mounted `.react-flow__node` and `.react-flow__edge` DOM counts per level, and measured latencies (`ms`) for initial `L1` overview render, `L1 → L3` zoom/focus drill-down, and distant region switch.

### 11.2 Mapping to Every Issue #8 Acceptance Criterion

| # | Issue #8 Acceptance Criterion | Done When (Testable Pass Condition) | Exact Verification Command / Check |
| --- | --- | --- | --- |
| **AC1** | Actual running app with representative Chinese/English fixture: 30–50 nodes, multiple domains, 8+ levels, cycles, multiple parents, cross-links, disconnected nodes, varied title lengths; also 100+ nodes with focused navigation. Meaningful paths readable, no clipped/overlapping auto-placed nodes, directed edge types inspectable | On both the 42-node and 120-node bilingual fixtures in the running app: (1) pairwise DOM `getBoundingClientRect()` check across all visible auto-placed nodes finds **0 overlaps**; (2) `scrollHeight <= clientHeight + 1` and `scrollWidth <= clientWidth + 1` on title containers (0 clipped CJK/English titles); (3) `9`-level causal spine traces monotonically along branch flow while preserving multi-parent incoming edges and cycle back-edges; (4) hovering/selecting a directed edge reveals its relation label and opens `EdgeInspector` with editable `EdgeType` | `pnpm test -- tests/layoutEngine.test.ts -t "AC1"`, `npx playwright test tests/e2e/naturalExplorationMap.spec.ts -g "AC1"` |
| **AC2** | Append nodes/edges around an existing branch with pinned and manually moved nodes. New nodes do not overlap existing measured bounds (except user-intentional overlap); existing positions and viewport remain stable across incremental update, diff toggles and reload. No jitter after settle | Drag node `M` to `(x_M, y_M)` and pin node `P` at `(x_P, y_P)`, then append a 5-node branch + cross-link via import/patch: (1) all pre-existing positioned nodes keep `Δx === 0, Δy === 0`; (2) newly placed nodes have 0 AABB overlap with `M`, `P`, and all existing measured DOM bounds (while manually dragging `M` onto another node is preserved verbatim); (3) camera `{ x, y, zoom }` and node coordinates stay identical across commit, `Before/Diff/After` toggles, and full `page.reload()`; (4) sampling DOM rects at `t = settle`, `+250ms`, `+1000ms` records `0px` drift/jitter | `pnpm test -- tests/layoutEngine.test.ts -t "AC2"`, `npx playwright test tests/e2e/naturalExplorationMap.spec.ts -g "AC2"` |
| **AC3** | Expand/collapse and focus across cross-links, then return; preserve mental map and reveal hidden changed nodes. Explicit re-layout respects pins. Cycles and disconnected nodes never crash or produce invalid coordinates | (1) Collapse branch `B` containing a changed descendant → collapsed pill shows `+N nodes` and accurate hidden change count; expanding reveals the changed node without shifting ancestors. (2) Jump across a cross-domain link portal, then click `Back to Context` → exact prior camera, collapse state, and coordinates restore. (3) Trigger `Tidy Local Branch` and `Tidy Full Map` → all `pinned` nodes remain at exact `(x_P, y_P)` (verified in DOM and DB via `respectPins`). (4) Pure 2-node/5-node cycles, self-loop validation, and disconnected islands return finite numbers (`Number.isFinite(x) && Number.isFinite(y)`) with 0 exceptions | `pnpm test -- tests/layoutEngine.test.ts -t "AC3"`, `pnpm test -- tests/layoutApi.test.ts -t "AC3"`, `npx playwright test tests/e2e/naturalExplorationMap.spec.ts -g "AC3"` |
| **AC4** | Unit tests for deterministic incremental placement/collision constraints; browser tests for focus/zoom/drag/pin and screenshots at 3 zoom levels, both themes, before/after adding knowledge. Side-by-side current vs proposed screenshots & layout tradeoffs; validate against confirmed hybrid direction | (1) Repeated runs of `LayoutEngine` on identical inputs yield deep-equal coordinates (`expect(run1).toEqual(run2)`). (2) Playwright suite exercises focus, wheel/control zoom, manual drag persistence, and pin lock, and writes deterministic PNGs at >=3 semantic zoom levels (`L1`/`L2`, `L3`, `L4`) in `light` and `dark` color schemes, before & after appending knowledge, plus baseline vs. hybrid comparison screenshots. (3) PR body includes side-by-side comparison and Candidate A vs. Candidate B tradeoff table | `pnpm test -- tests/layoutEngine.test.ts -t "AC4"`, `npx playwright test tests/e2e/naturalExplorationMap.spec.ts -g "AC4"` + PR screenshot artifacts check |
| **AC5** | `pnpm test`, `pnpm typecheck`, `build`, and actual browser checks documented in PR. Do not ship a static mock, random positions, or a cosmetic-only redesign | All §11.1 commands pass with zero errors; grep check confirms zero `Math.random()` in `src/layout/` and `web/`; Playwright tests run against live persisted `/api/*` endpoints on D1/SQLite rather than fixture-hardcoded UI components; PR body pastes full command outputs | `pnpm typecheck && pnpm test && pnpm build && pnpm db:migrate:local`, `node scripts/smoke-exploration-map.mjs`, `npx playwright test` |
| **AC6** | Multi-view support: demonstrate local readable branches and global cross-links on the same real fixture; switching supported views preserves underlying graph, selected node/context where meaningful and revision identity. Layout changes do not create knowledge commits. Document delivered vs follow-up views | On the 42-node bilingual fixture: (1) local branch spine and global cross-domain links are both inspectable; (2) switching `Exploration ↔ Diff ↔ Frontier` (and `Knowledge` tab contract) keeps canonical node/edge counts, selected `node.id`, and `#6` `GET /api/revisions/head` `seq` unchanged; (3) drag, pin, `Tidy Local Branch`, and `Tidy Full Map` persist coordinates while `graph_revisions` row count increases by `0`; (4) docs/PR explicitly table delivered (`Exploration`, `Diff`, functional `Frontier`) vs. follow-up (`Knowledge` & advanced `Frontier` projections) | `pnpm test -- tests/layoutApi.test.ts -t "AC6"`, `npx playwright test tests/e2e/naturalExplorationMap.spec.ts -g "AC6"`, smoke step AC6 |
| **AC7** | Shared `#7` browser fixture: `>=1,000` nodes, multiple domains, `>=10` levels, two distant hidden changed branches, cycles, multiple parents, cross-links, disconnected nodes and historical removals. At every semantic level, discover change totals and drill down to the correct real change. Global overview remains readable; no full detailed graph DOM at overview scale | Seed `scale1000DiffFixture` (`>= 1,050` nodes) into real persisted DB: (1) at `L1` Global Overview, mounted `.react-flow__node` count is bounded (`<= 50`, asserting `0` detailed `.card` nodes mounted) with 0 overlapping cluster capsules; (2) `L1` domain badges, `L2` topic/branch summaries, `L3` branch pills, and `L4` detail/Inspector all expose the exact authoritative change totals and drill down click-by-click to **both** distant `>= 10`-level changed branches (including historical removed ghost and multi-parent node) without manual search or blind panning | `pnpm test -- tests/semanticZoomProjection.test.ts -t "AC7"`, `npx playwright test tests/e2e/naturalExplorationMap.spec.ts -g "AC7"` |
| **AC8** | Verify offscreen/collapsed indicators, aggregation uniqueness, edge-only/removal-only cases, and focus jumps after layout has settled. Zoom through thresholds without flicker; Fit All, focus on node/change, next region and Back restore spatial context and preserve pinned/manual coordinates. Switching comparison or lens does not recompute unrelated node positions | (1) Pure & browser tests verify edge-only (`nodesAdded === 0`), removal-only, multi-parent, cross-domain edge, disconnected, and `"Unassigned"` domain diffs reconcile uniquely (`visible + hidden === totalUnique`, 0 double-counts). (2) Offscreen and collapsed indicators appear when changes leave viewport/collapse and focus accurately after settle. (3) Incremental wheel-zoom sweep across `T12, T23, T34` (`±0.02` steps) transitions monotonically per direction with hysteresis (0 back-and-forth level oscillation). (4) `Fit All → Focus on Change → Next Region → Back to Context` (plus deleted/merged target fallback) restores saved `{ x, y, zoom }`, collapse state, and pinned/manual coordinates. (5) Toggling `Before/Diff/After` and `Full Map / Changes + Context / Changes Only` produces `Δx === 0, Δy === 0` on all unrelated positioned nodes | `pnpm test -- tests/semanticZoomProjection.test.ts -t "AC8"`, `npx playwright test tests/e2e/naturalExplorationMap.spec.ts -g "AC8"` |
| **AC9** | Measure and report actual rendering/interaction performance on the 1,000-node fixture (initial overview, focus/zoom, region switch); document device/browser and rendered-node counts. Provide screenshots across semantic levels and real browser tests. No arbitrary performance claims or mock visualization | Automated Playwright benchmark on `scale1000DiffFixture` records real browser `performance.now()` + post-`requestAnimationFrame` settle timings, OS/CPU/Chromium metadata, and exact mounted DOM node/edge counts across `L1` initial load, `L1 → L3` zoom/drill-down, and `Region 1 → Region 2` switch, outputting `artifacts/perf-1000-nodes.json` and semantic-level screenshots (`L1`–`L4`), all pasted verbatim in the PR | `npx playwright test tests/e2e/naturalExplorationMap.spec.ts -g "AC9"` + `artifacts/perf-1000-nodes.json` & PR screenshots check |

Each test block is prefixed with its criterion ID (`describe("AC1: ...")`, `test("AC7: ...")`) so Vitest `-t "ACn"` and Playwright `-g "ACn"` run it directly.

## 12. Authorization Limits

- **No production deployment and no remote D1 migration** (`pnpm deploy` and `pnpm db:migrate:remote` are not authorized). All database, API, and browser E2E verification runs strictly against local SQLite / local Wrangler D1.
- **No `agentaab` capability publishing and no paid/live LLM calls.** Any AI-assisted fixture path uses deterministic local test stubs, and existing runtime AI calls stay exclusively behind `agentaab`.
- **No changes to `.github/workflows`**, and no out-of-scope implementation of `#6`, `#7`, or `#9` in this design document.
