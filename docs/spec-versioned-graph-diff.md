# Spec & TD: Versioned Graph Diff — Semantic Patches, Atomic Knowledge Commits & Historical Comparison

- **Issue:** [jerryleooo/explorer#6](https://github.com/jerryleooo/explorer/issues/6)
- **Product PRD:** [jerryleooo/business#97](https://github.com/jerryleooo/business/issues/97) (proposed diffs, timeline, portable SQLite/D1)
- **Attribution principles:** [jerryleooo/explorer#3](https://github.com/jerryleooo/explorer/issues/3), [`docs/spec-source-claim-attribution.md`](./spec-source-claim-attribution.md)
- **Built on by:** #7 (Graph Diff workspace UI), #8 (natural exploration map / layout), #9 (conversation-driven ingestion)
- **Status:** Design Review (Stage 1)

## 1. Product Boundary & Goal

Per business#97, Explorer must show **how the map changed after each input and since the previous visit**. A Graph Diff is a core product primitive, not an import preview or an LLM-reported count of "new nodes".

Today (`main` @ `1645637`):

- `src/domain/types.ts` has per-node `NodeRevision`s and an append-only `GraphEvent` log (`session_events`), but **no graph-wide ordered revision** and **no typed patch**. Edges, frontiers, merges and deletes have events but no revision, and old events are not guaranteed complete enough to rebuild a past graph exactly.
- `GraphRepository.acceptProposal(id, nodeIds?)` (`src/domain/repository.ts`) flips draft rows (`proposal_id IS NOT NULL`) into the accepted graph. Draft rows can only **add** nodes and edges. They cannot update, remove, retype, reopen or link existing entities. Nothing records which accepted state a draft was reviewed against.
- `resolveMergeCandidate(..., "merge")` calls `mergeNodes` **immediately**, so it changes the accepted target node (`sourceRefs`, `claimAttribution`, re-pointed edges) before the user approves anything.
- `importSource` / `exploreNextLayer` build an `Extraction` of new local nodes plus lexical merge candidates. They do not validate a patch against the accepted graph.
- The only "diff" is client-side chips in `web/pages/ProposalPage.tsx` that count draft nodes by type.

**Goal of #6 (backend foundation, no new UI):**

1. **Knowledge commits.** Every accepted knowledge change produces exactly one durable, ordered, graph-wide **revision** (`seq` = 0, 1, 2, …). The revision is written atomically with its change records and audit events.
2. **Typed, validated patches.** AI and import flows (`import`, `explore-next`, and #9 later) produce a **draft patch**: operations with stable IDs, a recorded base revision, source refs/anchors, provenance and dependencies. Every operation needs an explicit human decision before it is applied (one at a time, a selection, or accept all). Nothing is applied automatically.
3. **Semantic diff.** Diffs are computed from **actual recorded state transitions** and are never supplied by an LLM. They cover added, changed, removed, merged, new links and frontier/status transitions. Net no-ops are coalesced, and visual-only changes are excluded.
4. **Historical comparison.** An API for the current revision, the revision list and detail, the diff between any two revisions, the accepted graph at a revision, per-input diffs (draft and committed) and a since-last-visit diff. The since-last-visit diff uses a persisted **last-seen cursor** that only moves on explicit acknowledgement.
5. **Safe migration.** Existing databases keep all nodes, sources, drafts and audit history. The first revision on a migrated workspace is a clearly labelled **baseline** that never claims history it cannot prove.

Confirmed product decisions (Jerry, 2026-12-08) are binding here:

- every AI-proposed mutation needs explicit approval;
- both per-input and since-last-visit comparisons are required;
- an input's base revision and resulting revision are persisted separately from the last-seen cursor;
- submitting or committing never advances last-seen;
- manual edits remain deliberate, direct actions;
- one canonical graph/revision history backs every view, and switching views never creates knowledge changes.

## 2. Core Concepts

| Concept | Definition | Persisted as |
| --- | --- | --- |
| **Accepted graph** | Nodes/edges/frontiers with `proposal_id IS NULL` (unchanged meaning) | `nodes`, `edges`, `frontiers` |
| **Revision** (knowledge commit) | One atomic, ordered change to the accepted graph. `seq` is dense per workspace. Kinds: `baseline`, `manual`, `proposal` | `graph_revisions` |
| **Change record** | Full before/after entity snapshot for one entity touched by a revision. This is the source of truth for diffs and historical state | `graph_revision_changes` |
| **Input** | One submission that may change knowledge: an import, an explore-next request, or later a #9 message. It is represented by its `Proposal` | `proposals` (+ `base_revision_seq`, `input_kind`) |
| **Patch / operation** | A typed operation in a proposal, with a stable `opId`, `dependsOn`, preconditions (`expect`) and a decision status | `proposal_operations` |
| **Head** | `MAX(seq)` for the workspace | derived |
| **Last-seen cursor** | The accepted revision the user last explicitly acknowledged. Separate from "last input" and "last commit" | `graph_cursors` (`name = 'last_seen'`) |
| **Knowledge projection** | The fields of an entity that count as knowledge (§5.1). Layout fields are excluded | pure function in `src/domain/diff.ts` |

**Invariants**

- **I1 – Approval ≠ authorship (from #3).** A commit never changes `authorship`, `generationType`, `claimAttribution` or `provenance.anchor` unless the reviewed operation explicitly edits them. Accepting an operation sets `approvedByHuman = true` and `approvedAt` and nothing else.
- **I2 – Drafts never touch accepted rows.** Before approval, no statement may modify a row with `proposal_id IS NULL`. This includes merge-candidate decisions (§7.4).
- **I3 – Revisions are append-only and gapless.** `UNIQUE (workspace_id, seq)` is the concurrency guard (§4.4).
- **I4 – Every accepted knowledge mutation has a revision.** Layout-only writes (`x`, `y`, `pinned`) never create one.
- **I5 – Stable IDs.** Draft node/edge IDs are minted once when the proposal is created and survive acceptance. Edits, refreshes and retries never re-mint them.
- **I6 – Conflicting claims stay separate.** A contradictory claim is added as its own attributed node, usually linked by `contradicts`. It never overwrites a node with a different claim origin unless a human explicitly revises or synthesizes (§4.3).

## 3. Data Model, Migration & Legacy Compatibility

### 3.1 Migration `migrations/0004_graph_revisions.sql`

This migration stays inside the portable SQLite/D1 subset: plain tables, `TEXT` JSON, table-level `UNIQUE`, no triggers, no `CHECK` on enums (enums are validated in code, as in 0001–0003), no JSON1 dependency.

```sql
-- Graph-wide ordered knowledge commits. seq is dense per workspace; UNIQUE(workspace_id, seq) is the optimistic-concurrency guard.
CREATE TABLE graph_revisions (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  parent_seq INTEGER,                 -- head at commit time (NULL only for baseline)
  base_seq INTEGER,                   -- proposal base the reviewer saw (differs from parent_seq after a non-conflicting rebase)
  kind TEXT NOT NULL,                 -- baseline | manual | proposal
  actor_type TEXT NOT NULL,           -- who committed (always human for proposal commits)
  proposal_id TEXT REFERENCES proposals (id),
  session_id TEXT,
  idempotency_key TEXT,               -- client-supplied for proposal decisions; NULLs do not collide
  history_complete INTEGER NOT NULL DEFAULT 1,  -- 0 only on a migrated baseline
  summary TEXT NOT NULL DEFAULT '{}', -- derived counts (cache; always recomputable from changes)
  created_at TEXT NOT NULL,
  UNIQUE (workspace_id, seq),
  UNIQUE (workspace_id, idempotency_key)
);
CREATE INDEX idx_revisions_proposal ON graph_revisions (proposal_id);

-- One row per entity touched by a revision; full entity snapshots (including layout, ignored by the knowledge projection).
CREATE TABLE graph_revision_changes (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  revision_id TEXT NOT NULL REFERENCES graph_revisions (id),
  ord INTEGER NOT NULL,
  op_id TEXT,                         -- proposal operation that caused it (NULL for manual/baseline)
  entity_type TEXT NOT NULL,          -- node | edge | frontier | anchor
  entity_id TEXT NOT NULL,
  change_kind TEXT NOT NULL,          -- baseline | created | updated | deleted | merged
  before TEXT,
  after TEXT,
  UNIQUE (revision_id, ord)
);
CREATE INDEX idx_revision_changes_entity ON graph_revision_changes (workspace_id, entity_id);

-- Typed draft patch operations; add_node/add_edge ops reference their materialized draft rows by stable id.
CREATE TABLE proposal_operations (
  id TEXT PRIMARY KEY,                -- opId, stable
  workspace_id TEXT NOT NULL,
  proposal_id TEXT NOT NULL REFERENCES proposals (id),
  ord INTEGER NOT NULL,
  kind TEXT NOT NULL,
  payload TEXT NOT NULL,              -- JSON, includes target ids, values, anchors, claim attribution
  expect TEXT NOT NULL DEFAULT '{}',  -- JSON preconditions (knowledge-projection values at base)
  depends_on TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'pending',  -- pending | accepted | rejected | conflict
  decision TEXT,                      -- JSON { at, editedFrom?, reason? }
  committed_revision_id TEXT REFERENCES graph_revisions (id),
  created_at TEXT NOT NULL,
  UNIQUE (proposal_id, ord)
);
CREATE INDEX idx_operations_proposal ON proposal_operations (proposal_id, status);

-- Additional evidence anchors attached to an existing claim (no duplicate claim node).
CREATE TABLE node_source_anchors (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  source_id TEXT NOT NULL REFERENCES sources (id),
  line_start INTEGER,
  line_end INTEGER,
  quote TEXT,
  claim_origin TEXT NOT NULL DEFAULT 'unknown',
  claim_speaker TEXT,
  claim_evidence TEXT,
  revision_id TEXT REFERENCES graph_revisions (id),
  created_at TEXT NOT NULL
);
CREATE INDEX idx_anchors_node ON node_source_anchors (node_id);

-- Named per-workspace revision cursors (only 'last_seen' in #6).
CREATE TABLE graph_cursors (
  workspace_id TEXT NOT NULL,
  name TEXT NOT NULL,
  revision_seq INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, name)
);

ALTER TABLE proposals ADD COLUMN base_revision_seq INTEGER;          -- NULL = legacy (pre-0004) proposal
ALTER TABLE proposals ADD COLUMN input_kind TEXT NOT NULL DEFAULT 'import';  -- import | explore_next | patch
ALTER TABLE sources ADD COLUMN content_hash TEXT;                    -- SHA-256 of normalized content; NULL on legacy rows
ALTER TABLE session_events ADD COLUMN revision_id TEXT;              -- links audit events to the commit that produced them
```

`proposals.status` gains a new value, `no_change`. It is stored as `TEXT`, so this needs no schema change.

**Why explicit change rows instead of replaying `session_events`:** legacy events were never written as a complete, ordered state log. For example, `touchFrontier` side effects and the edge re-points during `acceptProposal` produce no event. Replaying them could invent history. From 0004 onward, the change rows hold full before/after snapshots, written in the same batch as the mutation, so the state at any revision since the baseline can be rebuilt exactly.

### 3.2 Baseline Revision (Lazy, Labelled, Never Over-Claiming)

The baseline cannot be created in SQL because `workspace_id` is application-level and the snapshot is JSON built in code. Instead, the repository creates it with an idempotent `ensureBaseline()` before the first revision-aware read or write in a workspace:

- When no revision exists, the repository writes `seq = 0`, `kind = 'baseline'`, plus one `baseline` change row per accepted node, edge and frontier, with `after` set to the current snapshot. All of this happens in one batch.
  - **Migrated workspace** (any accepted node/edge, legacy proposal or legacy event exists): `history_complete = 0`. The API labels the baseline *"Baseline — snapshot taken {createdAt}; earlier history is not reconstructable"*.
  - **Fresh workspace** (empty graph, no events): `history_complete = 1`. Seq 0 is a true empty origin.
- If two first requests race, `UNIQUE (workspace_id, seq)` makes one batch fail. The loser re-reads and continues.
- The `last_seen` cursor is initialized to the baseline seq. The first since-last-visit comparison after migration is therefore explicitly *"since baseline"*.
- Writes made by old code between `pnpm db:migrate:*` and the new code's deploy are folded into the baseline. No history is fabricated for them.
- Legacy `node_revisions` and `session_events` are kept unchanged and stay in the audit and export. They are never promoted to graph revisions.

### 3.3 Legacy Records

| Legacy record | After 0004 |
| --- | --- |
| Accepted nodes/edges/frontiers | Unchanged rows, captured in the baseline snapshot |
| Sources | `content_hash = NULL`. The hash is computed lazily the first time duplicate detection compares against the source |
| **Open** proposals (draft rows, `base_revision_seq NULL`) | On first access, the repository synthesizes `add_node` / `add_edge` operations from the existing draft rows, in a single batch: same IDs, `decision.legacy = true`, base = baseline seq. Draft content, anchors and attribution are untouched. The existing `merge_candidates` JSON is kept as advisory metadata |
| Accepted / discarded proposals | Untouched. Per-input diff returns `{ available: false, reason: "pre-revision input" }` and never a fabricated diff |
| `session_events`, `node_revisions` | Untouched and still exported. New events carry `revision_id` |
| `GET /api/export` | Stays `version: 1` and adds `graphRevisions`, `revisionChanges`, `proposalOperations`, `sourceAnchors` and `cursors`. The existing key `revisions` (node revisions) keeps its meaning |

### 3.4 Domain Types (high level, `src/domain/types.ts`, new `src/domain/patch.ts`, `src/domain/diff.ts`)

```ts
type RevisionKind = "baseline" | "manual" | "proposal";
interface GraphRevision {
  id: string; seq: number; parentSeq: number | null; baseSeq: number | null;
  kind: RevisionKind; actorType: ActorType; proposalId: string | null; sessionId: string | null;
  historyComplete: boolean; summary: DiffSummary; createdAt: string;
}

type PatchOp =
  | { kind: "add_node"; nodeId: string }                                   // content lives on the draft row
  | { kind: "add_edge"; edgeId: string }                                   // endpoints may be accepted or draft nodes
  | { kind: "update_node"; nodeId: string; set: Partial<NodeKnowledge>; expect: Partial<NodeKnowledge> }
  | { kind: "remove_node"; nodeId: string; expect: Partial<NodeKnowledge> } // incident edges removed explicitly (no orphans)
  | { kind: "update_edge"; edgeId: string; set: { type: EdgeType }; expect: { type: EdgeType } }
  | { kind: "remove_edge"; edgeId: string; expect: { type: EdgeType } }
  | { kind: "merge_nodes"; fromId: string; intoId: string }
  | { kind: "attach_source"; nodeId: string; sourceId: string; anchor: SourceAnchor | null; claimAttribution: ClaimAttribution }
  | { kind: "set_frontier"; nodeId: string; set: FrontierKnowledge; expect: FrontierKnowledge | null }
  | { kind: "clear_frontier"; nodeId: string; expect: FrontierKnowledge }
  | { kind: "set_status"; nodeId: string; status: NodeStatus; stopNote: string | null; expect: { status: NodeStatus } };

interface PatchOperation { id: string; ord: number; op: PatchOp; dependsOn: string[];
  status: "pending" | "accepted" | "rejected" | "conflict"; conflict?: ConflictInfo; committedRevisionSeq: number | null; }
```

`Proposal` gains `baseRevisionSeq: number | null`, `inputKind`, and `status: ProposalStatus | "no_change"`. `ProposalView` gains `operations`, `head` and `stale`. The names are suggestions.

## 4. Patches: Creation, Validation, Review & Commit

### 4.1 Producing a Patch

Extractors keep returning an `Extraction`, so the agentaab contract is unchanged in #6; contextual extraction is #9. A deterministic adapter, `extractionToPatch(extraction, acceptedGraph, baseSeq, opts)` in `src/import/`, converts it:

1. Each extracted node becomes `add_node`. Each extracted edge becomes `add_edge` with `dependsOn` on its endpoint `add_node`s. `attachTo` (explore-next) becomes `add_edge` from an accepted node, which is a **new link to an existing node**.
2. **Duplicate-claim normalization (no fabricated deltas).** Suppose an extracted node matches an accepted node on normalized `(type, title)` **and** claim origin. Then:
   - If its source/anchor is new, the node becomes `attach_source` on the existing node.
   - If that source content hash and anchor quote are already attached, the node is dropped.
   - Edges that pointed to the dropped node are re-pointed to the existing ID, or dropped if they already exist.
   - A match on title but a **different** claim origin stays a separate `add_node` (I6).
3. Lexical/AI merge candidates stay **advisory metadata** on the `add_node` op. "Accept all" never merges implicitly.
4. Identical source content (same `content_hash`) reuses the existing `sources` row instead of inserting a duplicate.
5. If no operations remain, the proposal is stored with `status = 'no_change'`, `base_revision_seq = head` and zero ops. The input is still recorded and its per-input diff is empty. **No revision is created.**

`createProposal` (and a new `createPatchProposal` for typed patches, used by tests and later by #9) persists, in one batch:

- the source;
- the proposal with `base_revision_seq` = the head read at validation time, and `input_kind`;
- materialized draft rows for `add_node`/`add_edge` (unchanged draft semantics, so `GET /api/graph` still excludes them);
- the operation rows;
- a `created` proposal event.

### 4.2 Validation (at creation, on edit, on refresh and again at commit)

This is a pure function, `validatePatch(ops, acceptedGraphAtHead, draftIds)`. It returns per-op errors and never throws on the first problem.

- **Dangling references.** Every referenced ID must be an accepted node/edge, a draft entity from an `add_*` op in the same proposal (then `dependsOn` is required), or a valid `sourceId`. Invalid ops are rejected at creation and never stored as `pending`. A typed `POST /api/patches` returns `422` with per-op reasons.
- **Dependency closure.** The selection must contain every `dependsOn` op, or that op must already be accepted. Otherwise the response is `422 DEPENDENCY_REQUIRED { missing: [{ opId, requiredBy }] }`, unless the request sets `includeDependencies: true`, in which case the added ops are reported back. Rejecting an op returns `dependents` that become unacceptable until it is restored.
- **No orphans.** `remove_node` requires `remove_edge` ops (auto-generated as dependents) for every incident accepted edge. `merge_nodes` re-points or drops edges with the same dedupe rule as `mergeNodes` today.
- **Preconditions.** `expect` values must equal the knowledge projection at the current head. Otherwise the op is in conflict (§4.4).
- **Domain rules.** Enum, title and confidence validation reuse the existing `ValidationError` rules. The `sanitizeClaimAttribution` AI-generated guard from #3 applies to every op carrying attribution.

### 4.3 Conflicting Claims & Personal Belief

An AI- or import-produced `update_node` / `set_status` that changes `title`, `body`, `claimAttribution` or `status` of a node whose claim origin differs from the producing claim is **invalid**. Typical case: an external or unknown claim against a `personal` node. The adapter expresses it as `add_node` (the external claim, with attribution and anchor) plus `add_edge contradicts|supports`.

A human can still revise the node deliberately, either through a manual edit or by editing the op, which records `decision.editedFrom`. Edited AI text follows the existing rule (`authorship: ai → mixed`), and attribution is never erased.

### 4.4 Commit: Atomicity, Concurrency, Idempotency (SQLite + D1)

D1 has no interactive transactions, but `db.batch()` is atomic: if any statement fails, the whole batch rolls back. The test driver (`tests/nodeSqlite.ts`) provides the same semantics. The commit protocol relies only on that:

1. **Read phase (no locks).** Read the proposal, its ops, `head`, the accepted entities the ops touch, and any existing revision with this `idempotencyKey`.
2. **Idempotent retry.** If a revision with the same `(workspace_id, idempotency_key)` exists, return it with `200` and `replayed: true`. Nothing is written.
3. **Staleness.**
   - If `head == base`, proceed.
   - If `head > base`, load the change rows in `(base, head]`. An op is **conflicting** if any of those rows touches an entity the op reads or writes (targets, edge endpoints, merge pair, attach target) or breaks its `expect`.
   - Any conflict in the selection returns `409 STALE_CONFLICT { head, base, conflicts: [{ opId, entityId, changedInSeq, before, after }] }`. Nothing is written and the reviewer sees the conflict.
   - A non-conflicting stale selection commits with `base_seq = base` and `parent_seq = head`, and the response sets `rebased: true`. No overwrite is possible, because no touched entity changed.
4. **Apply in memory.** `applyPatch(acceptedSubgraph, selectedOps)` (pure, `src/domain/patch.ts`) returns the exact row mutations and the change records. **The preview, the committed result and the diff come from this same function.**
5. **Single batch.** The batch contains:
   - `INSERT graph_revisions (seq = head + 1, idempotency_key)`;
   - the entity mutations;
   - `graph_revision_changes`;
   - `node_source_anchors`;
   - op status updates (`accepted` with `committed_revision_id`, or `rejected` with decision);
   - the proposal status update;
   - `session_events` with `revision_id`.

   A concurrent commit that took `head + 1` first makes the `INSERT` fail on `UNIQUE (workspace_id, seq)`. The whole batch rolls back and the repository returns `409 HEAD_MOVED`. The client refreshes and re-reviews. A duplicate idempotency key races the same way and is resolved as a replay.
6. **Reject-only decisions** write op statuses, the proposal status and an event. They create **no revision**, because accepted knowledge did not change.

**Manual edits** (`createNode`, `updateNode`, `deleteNode`, `mergeNodes`, `createEdge`, `updateEdge`, `deleteEdge`, `setFrontier`, `clearFrontier`) follow the same steps 4–5 with `kind = 'manual'` and `actor_type = 'human'`. They are deliberate and need no review.

- On `HEAD_MOVED` the repository re-reads and retries once, because a manual edit is validated against fresh state.
- `updateNode` with only `x`/`y`/`pinned` writes no revision. A mixed patch commits only the knowledge part and persists layout in the same batch.
- `touchFrontier`'s `lastExploredAt` bump is not knowledge, so it alone never creates a revision.

**D1 limits.** Statements stay under D1's bound-parameter limit (100 per statement) by chunking `IN (...)` lists into several statements **inside the same batch**. The current `acceptProposal` `IN (${marks})` must also be chunked.

### 4.5 Refresh / Re-review

`POST /api/proposals/:id/refresh` re-validates pending and conflict ops against the current head:

- Ops still valid → `pending`, with the new `expect` captured.
- Ops whose target changed or vanished → `conflict`, with `{ entityId, changedInSeq, before, after }`.

The proposal's `base_revision_seq` moves to head, and the original base is recorded in an event. Conflict ops can only be committed after the reviewer explicitly edits them or re-selects them (accepting them as-is is allowed after refresh, because the preconditions are re-captured). Drafts are never silently merged.

## 5. Semantic Diff

### 5.1 Knowledge Projection (what counts as knowledge)

| Entity | Knowledge fields | Excluded (never a knowledge change) |
| --- | --- | --- |
| Node | `type`, `title`, `body`, `status`, `stopNote`, `confidence`, `domain`, `claimAttribution`, `sourceRefs`, attached anchors | `x`, `y`, `pinned`, `updatedAt`, `approvedAt`, `approvedByHuman`, `proposalId` |
| Edge | `sourceId`, `targetId`, `type` | `metadata`, `approvedAt` |
| Frontier | presence, `potential`, `uncertainty`, `nextAction`, `blockedBy`, `reopenCondition` | `lastExploredAt` |

`authorship`, `generationType` and provenance travel with every entry as **attribution metadata**. They are shown next to a change, but they are not themselves a change type.

### 5.2 Diff Computation

`diff(fromSeq, toSeq)` loads the change rows in `(from, to]`, groups them by entity, takes the **first `before`** and the **last `after`**, and compares their knowledge projections:

- Absent → present: added. Present → absent: removed or merged (merged if a `merged` change exists). Present → present with differing fields: changed, with field-level `{ field, before, after }`.
- Equal projections (for example edit-then-revert, add-then-remove, or a move/pin) are **dropped**. Revisions with no remaining entries appear in the list but contribute nothing.
- Edge entries carry `betweenExisting: true` when both endpoints existed at `from`. This is how a new link with zero added nodes stays visible.
- **Frontier/status transitions** are derived from `(frontier present, status)` at `from` and `to`:

| Transition | Rule |
| --- | --- |
| `opened` | the node existed at `from` without a frontier and has one at `to` |
| `reopened` | `status` changed from a stop reason to `open`, or a frontier reappeared after one was cleared |
| `resolved` | `status` changed from `open` to a stop reason, or the frontier was cleared |
| `changed` | the frontier fields changed |

- `source_attached` entries come from new `node_source_anchors` rows and new `sourceRefs`. Each entry has `sourceId`, `anchor` and `claimAttribution`, and the claim is never duplicated.
- Removed and merged entries keep their **historical `before` snapshot**, including attribution, anchors and last known coordinates, so #7 can draw ghosts. Merge entries list the re-pointed and dropped edges.
- `summary` counts are **computed from the entries**: `nodesAdded`, `nodesChanged`, `nodesRemoved`, `nodesMerged`, `edgesAdded`, `linksBetweenExisting`, `edgesChanged`, `edgesRemoved`, `frontierOpened`, `frontierReopened`, `frontierResolved`, `frontierChanged`, `sourcesAttached`. LLM-supplied counts are never used.

**Draft preview** = `applyPatch(acceptedAtHead, pendingOps)` projected through the same diff. **Accepted state at revision N** = baseline snapshot + forward application of change `after`s up to N. This feeds #7's *Before* view.

### 5.3 Response Shape (sketch)

```ts
interface GraphDiff {
  from: RevisionRef; to: RevisionRef | { kind: "draft"; proposalId: string; baseSeq: number; headSeq: number };
  historyComplete: boolean;        // false if `from` is a migrated baseline
  label: string;                   // e.g. "Since last seen (rev 4 → 9)", "Input: notes.md (base rev 4)"
  summary: DiffSummary;
  entries: DiffEntry[];            // node_added | node_changed | node_removed | node_merged | edge_added | edge_changed
                                   // | edge_removed | frontier_transition | source_attached
                                   // each with ids, before/after, revisionSeq(s), opId, attribution metadata
}
```

## 6. API Contract (Hono, `worker/index.ts`; validation in `worker/validation.ts`)

| Method & path | Purpose | Notes |
| --- | --- | --- |
| `GET /api/revisions/head` | Current revision | `{ seq, revision }` |
| `GET /api/revisions?beforeSeq=&limit=` | Revision list, newest first | includes `kind`, `actorType`, `proposalId`, `summary`, `historyComplete` |
| `GET /api/revisions/:seq` | Revision detail | change records with before/after and the derived entries |
| `GET /api/graph?revision=:seq` | Accepted graph at a revision | the current `GET /api/graph` is unchanged when `revision` is omitted |
| `GET /api/diff?from=:seq\|baseline\|last_seen&to=:seq\|head` | Diff between revisions | `422` if `from > to` or a seq is unknown. Baseline-based diffs set `historyComplete` |
| `GET /api/cursors/last_seen` | Persisted last-seen cursor | `{ revisionSeq, updatedAt, head }`. **A read never advances it** |
| `POST /api/cursors/last_seen/ack` | Explicit acknowledgement | body `{ revisionSeq }`. Must be ≤ head and ≥ the current value (forward-only), else `422` |
| `POST /api/patches` | Create a draft proposal from a typed patch | `201 { proposal, preview }`. Zero effective ops → `status: "no_change"`. Never commits |
| `GET /api/proposals/:id` | Existing view, extended | `+ operations, baseRevisionSeq, head, stale` |
| `GET /api/proposals/:id/diff` | Per-input comparison | `{ base, preview: GraphDiff (pending ops vs head), committed: GraphDiff (composed revisions with proposal_id = id) }`. Legacy resolved proposals → `{ available: false }` |
| `PATCH /api/proposals/:id/operations/:opId` | Edit a pending/conflict op | re-validated. Records `editedFrom` |
| `POST /api/proposals/:id/decisions` | Accept/reject a selection or all | body `{ accept: opId[] \| "all", reject?: opId[], includeDependencies?, idempotencyKey }` → `200 { proposal, revision \| null, rebased, replayed }`. Errors: `409 STALE_CONFLICT` / `HEAD_MOVED`, `422 DEPENDENCY_REQUIRED` |
| `POST /api/proposals/:id/refresh` | Explicit re-validation against head | §4.5 |
| `POST /api/proposals/:id/accept` *(legacy)* | Maps to `decisions` | `nodeIds` → their `add_node` ops plus `add_edge` ops whose endpoints are then accepted (today's behaviour). Server-generated idempotency key |
| `POST /api/proposals/:id/discard` *(legacy)* | Rejects all pending ops | no revision |
| `POST /api/proposals/:id/merge-candidates` | Merge decision | now **rewrites the op** (`add_node` → `attach_source`/`merge_nodes` pending) instead of mutating accepted rows (I2) |

A new `ConflictError` in `src/domain/repository.ts` maps to `409` in `app.onError`. The `GraphRepository` port gains `getHead`, `listGraphRevisions`, `getGraphRevision`, `getGraphAt`, `diffRevisions`, `getProposalDiff`, `createPatchProposal`, `decideOperations`, `editOperation`, `refreshProposal`, `getCursor` and `ackCursor`. D1 and SQLite share `SqlGraphRepository`, and no binding leaks into the domain.

## 7. How Existing Flows Produce & Consume Patches

1. **Import (`POST /api/imports`).** `importSource` reads `head` and the accepted graph, then runs the extractor (agentaab or heuristic, unchanged). After that it calls `sanitizeExtraction`, then `extractionToPatch` (§4.1), then `createProposal`. The response is the `Proposal` plus `baseRevisionSeq`, an `operations` count and `status` (`open` or `no_change`). `ImportPanel` keeps navigating to `/proposals/:id`. For a `no_change` proposal, a minimal existing-UI notice replaces navigation (one string; no redesign).
2. **Explore next (`POST /api/nodes/:id/explore`).** The same adapter runs with `attachTo`. It produces `add_node` ops plus `add_edge` from the accepted parent (`betweenExisting` is false; the parent is an existing endpoint). The AI path still goes through agentaab only.
3. **Diff review (`ProposalPage`).** It keeps working unchanged through the legacy `accept`/`discard` endpoints and the materialized draft rows. Per-node accept maps to op decisions. The existing chips may switch to `preview.summary` counts. Before/Diff/After rendering, op-level review UI, conflict display and since-last-visit UI belong to #7.
4. **Merge candidates.** These now produce pending ops (I2). The accepted target changes only when the reviewer accepts.
5. **Manual graph editing** (`GraphPage`, `Inspector`, canvas drag/pin) keeps the same endpoints and payloads. Each knowledge edit is a `manual` revision. Drag and pin create none.
6. **Sessions/events** are unchanged. `endSession` summaries keep working from events.
7. **Export** is extended additively (§3.3).

## 8. Scope Boundaries

| Area | In #6 | Deferred |
| --- | --- | --- |
| Persistence | 0004 tables, lazy baseline, revisions for all accepted knowledge mutations, cursor | Snapshot checkpoints for very long histories (§10) |
| Patch | typed ops, validation, dependencies, edit/accept/reject/accept all, refresh, idempotency | Undo/revert commits, cherry-picking across proposals |
| Producers | adapter for the existing import + explore-next extractions, typed `POST /api/patches` | **#9**: contextual extractor contract (update/link existing IDs via agentaab), conversation inputs, Q&A |
| Diff | revision↔revision, draft preview, per-input, since-last-seen, graph-at-revision | **#7**: Before/Diff/After canvas, change list, ghosts, ack UI, history browser |
| Layout | excluded from knowledge, independently persisted, historical coords kept in snapshots | **#8**: incremental placement, re-layout |
| UI | no new UI; existing pages keep working; optional summary-count swap | #7 |

**Non-goals (from the issue):** Git-style branches or merges of histories, a graph DB rewrite, autonomous research, arbitrary LLM writes (every AI mutation remains a reviewed draft), auto-commit, and new extractor capabilities or publishing in agentaab.

**What #7–#9 rely on:**

- stable IDs and `opId`s;
- `GET /api/graph?revision`, `GET /api/diff` and `GET /api/proposals/:id/diff` (Before/Diff/After, edge-only and no-op cases, ghosts with historical coordinates);
- op decisions with dependencies and conflicts;
- a forward-only, explicit-ack cursor;
- `no_change` inputs, multiple pending drafts per base, and refresh (#9);
- layout never creating revisions (#8);
- one canonical history for every view (multi-view decision).

## 9. Legacy & Compatibility Summary

- No data loss. All rows in `nodes`, `edges`, `frontiers`, `sources`, `proposals`, `node_revisions`, `session_events` and `exploration_sessions` are kept. Migration 0004 only adds tables and columns.
- Open legacy drafts remain reviewable with the same IDs (operations synthesized). Resolved legacy proposals report "pre-revision input" and no diff.
- The baseline is labelled, and `historyComplete: false` propagates to every diff and label that starts at a migrated baseline.
- Existing endpoints keep their request/response shapes and only gain additive fields. `isSchemaMigrationError` keeps covering "run `pnpm db:migrate:local`".
- Attribution: all #3 behaviour (`claimAttribution`, anchors, `mergedCount`, dual-side merge events) is unchanged. Change snapshots carry it, so historical attribution is recoverable from revisions too.
- Non-AI workflows (structural import, manual editing) are fully supported and produce revisions the same way.

## 10. Risks & Mitigations

| Risk | Mitigation |
| --- | --- |
| Optimistic CAS on `seq` causes `HEAD_MOVED` under concurrency | Single user and low contention. Manual edits retry once. Proposal commits require refresh, which is the desired visible behaviour |
| Every manual edit makes open drafts stale | Staleness is only a **conflict** when touched entities overlap (§4.4). Otherwise the commit rebases with `rebased: true` |
| Change-row growth and slow `graph-at-revision` replay | Full snapshots per touched entity only. Index on entity. Snapshot checkpoints are a follow-up once measured |
| D1 limits (bound params, batch size, no interactive tx) | Chunked statements in one batch. All reads happen before the batch. Tests use an atomic-batch driver without `BEGIN` exposed to the repository |
| Duplicate-claim normalization hides a genuinely new claim | Exact normalized match + same claim origin only. Converts to `attach_source` (visible in the diff), never silently drops new anchors |
| Legacy `merge-candidates` "merge" behaviour changes (no longer immediate) | Documented API change. The existing UI calls it the same way and the result is visible as a pending op |
| Old code writing after migration but before deploy | Folded into the lazy baseline. Deploy order: migrate → deploy (deployment itself is out of scope here) |
| Diff semantics drift between preview and commit | A single `applyPatch` + projection is used for both. A test asserts preview == committed diff when `head == base` |

## 11. ACCEPTANCE CONTRACT

### 11.1 Global gates (all must pass, with output pasted in the implementation PR)

| Check | Command |
| --- | --- |
| Types | `pnpm typecheck` |
| Unit/repository/API tests | `pnpm test` (all files, including the new ones below, with no `.skip`/`.only`) |
| Build | `pnpm build` |
| Migration on local D1 | `pnpm db:migrate:local` applies `0004_graph_revisions.sql` cleanly on a fresh local state **and** on a local state previously migrated to 0003 with data |
| Local API smoke (D1 via Miniflare) | `pnpm dev` and, in another shell, `node scripts/smoke-graph-diff.mjs http://localhost:5173`. The script runs AC1→AC6 over HTTP, prints `PASS`/`FAIL` per step and exits non-zero on failure. No remote calls |

New test files: `tests/graphPatch.test.ts` (pure validation/apply), `tests/graphDiff.test.ts` (pure projection/diff/coalescing), `tests/graphRevisions.test.ts` (repository on `node:sqlite`), `tests/graphRevisionsMigration.test.ts` (0001–0003 seeded → 0004), and `tests/graphDiffApi.test.ts`. The last one drives the Hono app via `app.request(url, init, env)` with a D1 shim, `tests/d1Shim.ts`, that implements `prepare/bind/first/all/batch` over `node:sqlite` with atomic batches and no interactive transactions, so `D1SqlDatabase` and the routing are exercised. Existing `tests/attribution.test.ts`, `tests/import.test.ts` and `tests/sqlGraphRepository.test.ts` must stay green unmodified, except for additive assertions.

Shared fixture **Graph A**, in `tests/fixtures/graphA.ts`: question Q (personal), hypothesis H (personal, `led_to` from Q), evidence E1 (external, anchored, `supports` H), and frontier F on node R with status `parked`. **Input B**, a typed patch:

- `add_node` E2 (evidence, external, anchored);
- `add_edge` E2 `supports` H (link to an existing node, depends on E2);
- `add_edge` Q `led_to` E1 (a new link **between existing nodes**);
- `update_node` H body/confidence;
- `set_status` R `parked → open` plus `set_frontier` R (reopen);
- `attach_source` on E1 (extra evidence for an existing claim).

### 11.2 Mapping to issue #6 acceptance criteria

| # | Issue criterion | Done when (testable) | Verified by |
| --- | --- | --- | --- |
| **AC1** | Seed A; input B adds evidence + link to existing node, updates hypothesis, reopens frontier; preview shows exact semantic changes; accepted A unchanged before approval | `createPatchProposal(B)` stores `base_revision_seq = head(A)`. `GET /proposals/:id/diff` `preview.summary` equals exactly `{ nodesAdded: 1, edgesAdded: 2, linksBetweenExisting: 1, nodesChanged: 1, frontierReopened: 1, sourcesAttached: 1 }` with field-level before/after for H. `getGraph()`, `head` and the `graph_revisions` count are byte-identical (deep-equal) to before B | `pnpm test -- tests/graphRevisions.test.ts -t "AC1"`, `pnpm test -- tests/graphDiffApi.test.ts -t "AC1"`, smoke step AC1 |
| **AC2** | Accept selected ops with dependency checks; exact committed state & diff A→B; stable IDs, attribution, anchors, rejected ops unchanged; reload & compare | Accepting `add_edge E2→H` without `add_node E2` → `422 DEPENDENCY_REQUIRED`. With `includeDependencies` → one revision `seq = head + 1`. Accept {E2, E2→H, H update} and reject {Q→E1} → committed graph deep-equals the expected fixture. E2/edge IDs equal the draft IDs. `authorship`/`generationType`/`claimAttribution`/`anchor` are unchanged and `approvedByHuman = true`. The rejected op has `status = rejected` and its edge is absent from accepted. `diff(A, head)` equals the preview restricted to accepted ops. A **new repository instance on the same DB** (reload) returns identical graph, revisions and diff | `pnpm test -- tests/graphRevisions.test.ts -t "AC2"`, `tests/graphDiffApi.test.ts -t "AC2"`, smoke step AC2 |
| **AC3** | Identical reimport/no-op → no fabricated delta; extra evidence attached without duplicating claim; contradictory external claim never overwrites personal belief | Re-importing the same content (structural + agentaab fixture extractor) → proposal `status = no_change`, 0 ops, no new revision, no new `sources` row (`content_hash` reuse). Same claim from a new source → a single `attach_source` op; after accept, the node count is unchanged and `node_source_anchors` has the new anchor. External patch `update_node` on personal H → `422`. The adapter turns the same input into `add_node` (external) + `contradicts` edge, and H's title/body/claimAttribution are unchanged after accept | `pnpm test -- tests/graphRevisions.test.ts -t "AC3"`, `tests/import.test.ts -t "no-op reimport"`, smoke step AC3 |
| **AC4** | Delete/merge/retype edge and remove node: diff retains historical values, no orphan edges; visual-only moves/pins never count | Patch and manual paths each: `remove_edge`, `update_edge` retype, `merge_nodes`, `remove_node`. Diff entries carry the full `before` (title, attribution, anchor, last coordinates). After commit, `SELECT` finds no edge whose endpoint is missing. Merge entries list re-pointed/dropped edges. `updateNode(x,y,pinned)` and drag/pin via `PATCH /nodes/:id` → no new revision and an empty `diff(prev, head)`. Edit-then-revert across two revisions → the composed diff drops the entity | `pnpm test -- tests/graphDiff.test.ts`, `tests/graphRevisions.test.ts -t "AC4"`, smoke step AC4 |
| **AC5** | Two drafts on the same base, concurrent acceptance, retry, injected write failure: no lost updates, duplicate commits, partial apply or silent overwrite; conflict visible | (a) Drafts P1, P2 on the same base both update H. Commit P1, then P2 → `409 STALE_CONFLICT` naming H and `changedInSeq`. `refresh` → op `conflict`; after explicit re-accept, H reflects both reviewed changes in order. (b) Non-overlapping P2 → commits with `rebased: true`. (c) A barrier driver interleaves two accepts after the read phase → exactly one revision, the other gets `409 HEAD_MOVED`. (d) Retry with the same `idempotencyKey` → `replayed: true`, revision count +1 only. (e) A fault-injecting driver throws on the N-th batch statement for every N → revision, change, op-status, entity and event row counts are all unchanged, and a later retry succeeds once. All run on both the `node:sqlite` driver and the D1 shim | `pnpm test -- tests/graphRevisions.test.ts -t "AC5"`, `tests/graphDiffApi.test.ts -t "AC5"` |
| **AC6** | Compare each input vs recorded pre-input revision (drafts, partial acceptance, no-op), and current vs persisted last-seen across reloads; migrated records keep data, no unsupported history | Inputs B1 (partially accepted across two decision calls → two revisions), B2 (draft only) and B3 (no-op): `GET /proposals/:id/diff` gives each its own `base`. `committed` composes only that proposal's revisions, `preview` covers its pending ops, and B3 is empty. The cursor is not advanced by `GET /graph`, `GET /diff`, import, decisions or `GET /cursors/last_seen`. Only `ack` moves it, and moving backwards → `422`. After reload, `diff(last_seen, head)` is stable. Migration: seed 0001–0003 (accepted nodes, open proposal with drafts, accepted proposal, events, node revisions), apply 0004. Then all rows are present, the baseline has `seq 0` and `historyComplete: false`, the open draft is reviewable with the same IDs, the legacy accepted proposal returns `{ available: false }`, `GET /diff?from=baseline` is labelled as baseline, and export contains old and new sections | `pnpm test -- tests/graphRevisions.test.ts -t "AC6"`, `tests/graphRevisionsMigration.test.ts`, `pnpm db:migrate:local`, smoke step AC6 |
| **AC7** | Automated repository/API tests against SQLite and D1-compatible transaction semantics; run test/typecheck/build/migration and include results in PR | All of §11.1 pass. AC1–AC6 repository suites are parameterized over `NodeSqliteDatabase` and `D1SqlDatabase(d1Shim)`. The PR body contains the outputs of `pnpm typecheck`, `pnpm test`, `pnpm build`, `pnpm db:migrate:local` and the smoke script. Real UI integration is explicitly deferred to #7 | §11.1 commands |

Each test is named with its AC prefix (for example `describe("AC5: concurrency, idempotency and fault injection", …)`) so `-t "ACn"` selects it.

## 12. Authorization Limits

- **No production deployment and no remote D1 migration** (`pnpm deploy` and `pnpm db:migrate:remote` are not authorized). Verification is local only.
- **No agentaab capability publishing and no paid/live LLM calls.** Agentaab paths use the existing deterministic fixtures, and AI calls stay behind agentaab.
- **No changes to `.github/workflows`**, no UI redesign (#7/#8), and no extractor contract changes (#9).
