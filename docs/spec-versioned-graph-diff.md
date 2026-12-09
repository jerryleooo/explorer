# Spec & TD: Versioned Graph Diff — Semantic Patches, Atomic Knowledge Commits & Historical Comparison

- **Issue:** [jerryleooo/explorer#6](https://github.com/jerryleooo/explorer/issues/6), current body (updated 2026-12-08 09:16 UTC), including the *Confirmed extension: spatial and temporal diff navigation*
- **Product PRD:** [jerryleooo/business#97](https://github.com/jerryleooo/business/issues/97) (proposed diffs, timeline, portable SQLite/D1)
- **Attribution principles:** [jerryleooo/explorer#3](https://github.com/jerryleooo/explorer/issues/3), [`docs/spec-source-claim-attribution.md`](./spec-source-claim-attribution.md)
- **Built on by:** #7 (Graph Diff workspace UI), #8 (natural exploration map / layout), #9 (conversation-driven ingestion)
- **Status:** Implemented in [PR #14](https://github.com/jerryleooo/explorer/pull/14) (`main` @ `15e073e`). This document is synced to that code: §4.4.1 review precondition, §4.5 blocked operations, §3.1 `cause` and DDL, §6 API and errors.

## 1. Product Boundary & Goal

Per business#97, Explorer must show **how the map changed after each input and since the previous visit**. A Graph Diff is a core product primitive, not an import preview or an LLM-reported count of "new nodes".

Today (`main` @ `1645637`):

- `src/domain/types.ts` has per-node `NodeRevision`s and an append-only `GraphEvent` log (`session_events`), but **no graph-wide ordered revision** and **no typed patch**.
  - Edges, frontiers, merges and deletes have events but no revision.
  - Old events are not guaranteed complete enough to rebuild a past graph exactly.
- `GraphRepository.acceptProposal(id, nodeIds?)` (`src/domain/repository.ts`) flips draft rows (`proposal_id IS NOT NULL`) into the accepted graph.
  - Drafts can only **add** nodes and edges. They cannot update, remove, retype, reopen or link existing entities.
  - Nothing records which accepted state a draft was reviewed against.
- `resolveMergeCandidate(..., "merge")` calls `mergeNodes` **immediately**. This changes the accepted target node (`sourceRefs`, `claimAttribution`, re-pointed edges) before anything is approved.
- `importSource` / `exploreNextLayer` build an `Extraction` of new local nodes plus lexical merge candidates. They do not validate a patch against the accepted graph.
- The only "diff" is a set of client-side chips in `web/pages/ProposalPage.tsx` that count draft nodes by type.

**Goal of #6 (backend foundation, no new UI):**

1. **Knowledge commits.** Every accepted knowledge change produces exactly one durable, ordered, graph-wide **revision** (`seq` = 0, 1, 2, …). The revision is written atomically with its change records and audit events.
2. **Typed, validated patches.** AI and import flows (`import`, `explore-next`, and later #9) produce a **draft patch**.
   - Each patch has operations with stable IDs, an **immutable input base revision**, a separate mutable review base, source refs/anchors, provenance and dependencies.
   - The patch as originally proposed is stored as an **immutable, self-contained snapshot** (full entity content for every added node, edge and anchor). It is kept apart from the mutable, editable draft rows, so the original proposal can always be rebuilt exactly.
   - Every operation needs an explicit human decision before it is applied: one at a time, a selection, or accept all. Nothing is applied automatically.
3. **Semantic diff.** Diffs are computed from **actual recorded state transitions**, never supplied by an LLM.
   - They cover: added, changed, removed, merged, new links, cross-domain moves, frontier/status transitions and source attachments.
   - Net no-ops are coalesced.
   - Visual-only changes are excluded.
4. **Canonical, navigable change set (spatial extension).**
   - Every comparison returns the **complete authoritative** set of entries, each with a **deterministic stable change ID**.
   - Each entry carries typed before/after values plus **old/new locators**: endpoints, domain membership, historical context and last known position.
   - Together these let #7/#8 find any change in *either* revision, including deleted, merged, hidden or offscreen entities.
   - The set does not depend on camera, focus, domain filter or collapsed state.
5. **Historical & temporal comparison.** An API covers:
   - the current revision and the revision list/detail;
   - diffs between **any two** accepted revisions (adjacent or not);
   - the accepted graph at a revision;
   - per-input diffs (proposed, pending, committed) against the input's recorded pre-input revision. The committed part attributes **only this input's own changes**, even when other commits touch the same entities in between;
   - a since-last-visit diff against a persisted **last-seen cursor** that only moves on explicit acknowledgement;
   - deterministic **timestamp → revision boundary** resolution for week/month/custom ranges, with an explicit **unavailable-history** result for pre-migration gaps.
6. **Safe migration.** Existing databases keep all nodes, sources, drafts and audit history. The first revision on a migrated workspace is a clearly labelled **baseline** that never claims history it cannot prove.

Confirmed product decisions (Jerry, 2026-12-08) are binding here:

- Every AI-proposed mutation needs explicit approval.
- Both per-input and since-last-visit comparisons are required.
- The input's base revision and its resulting revision(s) are persisted separately from the last-seen cursor.
- Submitting, committing, zooming, filtering or reviewing a subset never advances last-seen.
- Manual edits stay deliberate, direct actions.
- One canonical graph/revision history backs every view. Switching views, and grouping or filtering in the UI, never creates knowledge changes or a second source of truth.

## 2. Core Concepts

| Concept | Definition | Persisted as |
| --- | --- | --- |
| **Accepted graph** | Nodes, edges, frontiers and source anchors with `proposal_id IS NULL` (unchanged meaning) | `nodes`, `edges`, `frontiers`, `node_source_anchors` |
| **Revision** (knowledge commit) | One atomic, ordered change to the accepted graph. `seq` is dense per workspace. `createdAt` never decreases as `seq` increases. Kinds: `baseline`, `manual`, `proposal` | `graph_revisions` |
| **Change record** | Full before/after snapshot of one entity `(entity_type, entity_id)` touched by a revision. This is the source of truth for diffs and historical state | `graph_revision_changes` |
| **Input** | One submission that may change knowledge: an import, an explore-next request, or later a #9 message. It is represented by its `Proposal` | `proposals` |
| **Input base** | The accepted head when the input was submitted. **Immutable** | `proposals.input_base_revision_seq` |
| **Review base** | The head the current operations were last validated against. Moves only on refresh | `proposals.review_base_revision_seq` |
| **Result revisions** | Revisions committed from this input (zero, one, or several after partial acceptance) | `graph_revisions.proposal_id` |
| **Patch / operation** | A typed operation in a proposal, with a stable `opId`, `dependsOn`, preconditions (`expect`) and a decision status | `proposal_operations` |
| **Original input patch** | The ordered operations exactly as proposed at input time. Each one is **self-contained**: `add_node` / `add_edge` / `attach_source` carry the full entity content. Written once and never updated | `proposal_operations.original_payload`, sealed by `proposals.input_patch_hash` |
| **Materialization** | The mutable working copy that review acts on: the current `payload` plus the draft rows it materializes (`nodes` / `edges` / `node_source_anchors` with `proposal_id` set). Edits change it, and acceptance turns its rows into accepted rows | `proposal_operations.payload` + draft rows |
| **Creation receipt** | Durable result of a keyed proposal submission, including successful no-op submissions | `proposal_creation_requests` |
| **Review log** | Ordered, idempotent record of every review mutation of a proposal (decide, edit, refresh). This is the proposal-level concurrency guard | `proposal_review_log` |
| **Head** | `MAX(seq)` for the workspace | derived |
| **Last-seen cursor** | The accepted revision the user last explicitly acknowledged. Separate from the input base, the result revisions and the last commit | `graph_cursors` (`name = 'last_seen'`) |
| **Diff entry** | Net change to one entity within a comparison. It has a deterministic `changeId`, a primary kind, and before/after locators | computed (§5) |
| **Knowledge projection** | The fields of an entity that count as knowledge (§5.1). Layout fields are excluded | pure function in `src/domain/diff.ts` |

**Invariants**

- **I1 – Approval ≠ authorship (from #3).** A commit never changes `authorship`, `generationType`, `claimAttribution` or anchors unless the reviewed operation explicitly edits them. Accepting sets only `approvedByHuman = true` and `approvedAt`.
- **I2 – Drafts never touch accepted rows.** Before approval, no statement may modify a row with `proposal_id IS NULL`. This includes merge-candidate decisions (§7.4).
- **I3 – Revisions are append-only and gapless.** `UNIQUE (workspace_id, seq)` is the commit concurrency guard (§4.4).
- **I4 – Every accepted knowledge mutation has a revision.** Layout-only writes (`x`, `y`, `pinned`) never create one.
- **I5 – Stable IDs.** Draft node, edge and anchor IDs are minted once when the proposal is created and survive acceptance. Edits, refreshes and retries never re-mint them.
- **I6 – Conflicting or distinct claims stay separate.** A contradictory or materially different claim becomes its own attributed node. It never overwrites another claim, and it is never folded into one, unless a human explicitly revises or synthesizes (§4.1, §4.3).
- **I7 – Proposal review is at-most-once.** Each operation moves from `pending`/`conflict` to a terminal decision at most once. Every review mutation takes a unique review-log slot (§4.4).
- **I8 – Input base is immutable.** `input_base_revision_seq` is written once, when the proposal is created.
- **I9 – Diff is canonical.** For a given `(from, to)` pair, the entry set, change IDs and summary are a pure function of the persisted change records. They are identical across calls, pages, filters and UI state.
- **I10 – The original input patch is immutable.** `original_payload` and `input_patch_hash` are written only in the proposal-creation batch, or once in the legacy backfill batch. No edit, refresh, merge-candidate rewrite, decision or acceptance statement may write them. `proposed` (§6.1) is computed only from `graphAt(input_base)` and `original_payload`; it never reads draft rows, `payload` or accepted rows.
- **I11 – Per-input attribution.** The `committed` part of a per-input diff is built only from change rows whose revision has `proposal_id` = this input. A field that no proposal row changed never appears, and no single before/after value ever spans a write made by another revision to the same field (§6.1).

## 3. Data Model, Migration & Legacy Compatibility

### 3.1 Migration `migrations/0004_graph_revisions.sql`

This migration stays inside the portable SQLite/D1 subset:

- plain tables, `TEXT` JSON, and table-level `UNIQUE`;
- no triggers, and no `CHECK` constraints on enums (enums are validated in code, as in 0001–0003);
- no dependency on the JSON1 extension.

```sql
-- Graph-wide ordered knowledge commits. seq is dense per workspace; UNIQUE(workspace_id, seq) is the commit CAS.
CREATE TABLE graph_revisions (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  parent_seq INTEGER,                 -- head at commit time (NULL only for baseline)
  review_base_seq INTEGER,            -- review base the reviewer approved against (may be < parent_seq after a non-conflicting rebase)
  kind TEXT NOT NULL,                 -- baseline | manual | proposal
  actor_type TEXT NOT NULL,
  proposal_id TEXT REFERENCES proposals (id),
  review_log_id TEXT,                 -- review-log entry that produced it (proposal commits)
  session_id TEXT,
  history_complete INTEGER NOT NULL DEFAULT 1,  -- 0 only on a migrated baseline
  summary TEXT NOT NULL DEFAULT '{}', -- cache; always recomputable from changes
  created_at TEXT NOT NULL,           -- max(now, previous head created_at): non-decreasing with seq
  UNIQUE (workspace_id, seq)
);
CREATE INDEX idx_revisions_proposal ON graph_revisions (proposal_id);
CREATE INDEX idx_revisions_time ON graph_revisions (workspace_id, created_at, seq);

-- One row per (entity_type, entity_id) touched by a revision; full snapshots incl. layout (ignored by the knowledge projection).
CREATE TABLE graph_revision_changes (
  id TEXT PRIMARY KEY,                -- "<revisionId>:<ord>"
  workspace_id TEXT NOT NULL,
  revision_id TEXT NOT NULL REFERENCES graph_revisions (id),
  seq INTEGER NOT NULL,               -- denormalized revision seq for range scans
  ord INTEGER NOT NULL,
  op_id TEXT,                         -- proposal operation that caused it (NULL for manual/baseline)
  entity_type TEXT NOT NULL,          -- node | edge | frontier | anchor
  entity_id TEXT NOT NULL,
  change_kind TEXT NOT NULL,          -- baseline | created | updated | deleted | merged
  cause TEXT,                         -- JSON, e.g. {"mergedInto":"n2"} on edges re-pointed or anchors moved by a merge;
                                      -- a net row combining several ops adds {"opIds":[…]} and, for nodes, {"statusOpIds":[…]} (§3.2)
  before TEXT,
  after TEXT,
  UNIQUE (revision_id, ord),
  UNIQUE (revision_id, entity_type, entity_id)   -- one net row per entity per revision
);
CREATE INDEX idx_revision_changes_entity ON graph_revision_changes (workspace_id, entity_type, entity_id, seq);
CREATE INDEX idx_revision_changes_range ON graph_revision_changes (workspace_id, seq);

-- Typed draft patch operations. Every payload is self-contained (add_* ops carry full entity content);
-- draft rows are a materialization of `payload`, never the source of `original_payload`.
CREATE TABLE proposal_operations (
  id TEXT PRIMARY KEY,                -- opId, stable
  workspace_id TEXT NOT NULL,
  proposal_id TEXT NOT NULL REFERENCES proposals (id),
  ord INTEGER NOT NULL,
  kind TEXT NOT NULL,                 -- current kind (a merge-candidate decision may rewrite add_node → merge_nodes/attach_source)
  payload TEXT NOT NULL,              -- current (possibly edited) self-contained payload; kept in sync with draft rows
  original_kind TEXT NOT NULL,        -- kind as proposed at input time (never changes)
  original_payload TEXT NOT NULL,     -- full self-contained payload as proposed at input time (never changes, I10)
  expect TEXT NOT NULL DEFAULT '{}',  -- preconditions at review base
  depends_on TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'pending',  -- pending | conflict | accepted | rejected
  conflict TEXT,                      -- JSON { entityType, entityId, changedInSeq, before, after } while status = conflict
  decision TEXT,                      -- JSON { at, reviewLogId, editedFrom?, reason? }
  committed_revision_id TEXT REFERENCES graph_revisions (id),
  created_at TEXT NOT NULL,
  UNIQUE (proposal_id, ord)
);
CREATE INDEX idx_operations_proposal ON proposal_operations (proposal_id, status);

-- Durable creation receipt. Key scope is shared by creation endpoints within a workspace.
CREATE TABLE proposal_creation_requests (
  workspace_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  proposal_id TEXT NOT NULL REFERENCES proposals (id),
  response_status INTEGER NOT NULL,
  response_body TEXT NOT NULL,        -- serialized successful creation response
  PRIMARY KEY (workspace_id, idempotency_key)
);

-- Ordered, idempotent proposal review mutations (decide / edit / refresh). UNIQUE(proposal_id, seq) is the review CAS.
CREATE TABLE proposal_review_log (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  proposal_id TEXT NOT NULL REFERENCES proposals (id),
  seq INTEGER NOT NULL,
  action TEXT NOT NULL,               -- decide | edit | refresh | legacy_backfill
  idempotency_key TEXT,               -- client key; NULLs do not collide
  request_hash TEXT NOT NULL,         -- SHA-256 of the normalized request (detects key reuse with a different body)
  result TEXT NOT NULL,               -- JSON response replayed on retry
  revision_id TEXT REFERENCES graph_revisions (id),
  created_at TEXT NOT NULL,
  UNIQUE (proposal_id, seq),
  UNIQUE (workspace_id, idempotency_key)
);

-- Evidence anchors attached to an existing claim (no duplicate claim node). Lifecycle is recorded as 'anchor' change rows.
CREATE TABLE node_source_anchors (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  proposal_id TEXT REFERENCES proposals (id),   -- non-NULL while the attachment is a draft
  node_id TEXT NOT NULL,
  source_id TEXT NOT NULL REFERENCES sources (id),
  line_start INTEGER,
  line_end INTEGER,
  quote TEXT,
  claim_origin TEXT NOT NULL DEFAULT 'unknown',
  claim_speaker TEXT,
  claim_evidence TEXT,
  revision_id TEXT REFERENCES graph_revisions (id),   -- commit that accepted the anchor; NULL while draft or legacy
  created_at TEXT NOT NULL
);
CREATE INDEX idx_anchors_node ON node_source_anchors (workspace_id, node_id);

-- Named per-workspace revision cursors (only 'last_seen' in #6).
CREATE TABLE graph_cursors (
  workspace_id TEXT NOT NULL,
  name TEXT NOT NULL,
  revision_seq INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, name)
);

ALTER TABLE proposals ADD COLUMN base_revision_seq INTEGER;         -- compatibility alias: set with the review base at creation and refresh; drives `stale`
ALTER TABLE proposals ADD COLUMN input_base_revision_seq INTEGER;   -- immutable; NULL = legacy (pre-0004) proposal
ALTER TABLE proposals ADD COLUMN input_base_kind TEXT NOT NULL DEFAULT 'recorded';  -- recorded | migrated_baseline
ALTER TABLE proposals ADD COLUMN review_base_revision_seq INTEGER;  -- mutable; moved only by refresh
ALTER TABLE proposals ADD COLUMN input_patch_hash TEXT;             -- SHA-256 of canonical JSON [(opId, ord, original_kind, original_payload)…]; written once (I10)
ALTER TABLE proposals ADD COLUMN input_kind TEXT NOT NULL DEFAULT 'import';  -- import | explore_next | patch
ALTER TABLE sources ADD COLUMN content_hash TEXT;                   -- SHA-256 of normalized content; NULL on legacy rows
ALTER TABLE session_events ADD COLUMN revision_id TEXT;             -- links audit events to their commit
```

`proposals.status` gains a new value, `no_change`. It is stored as `TEXT`, so this needs no schema change.

**Why explicit change rows instead of replaying `session_events`:** legacy events were never written as a complete, ordered state log. For example, `touchFrontier` side effects and edge flips during `acceptProposal` produce no event. Replaying them could invent history. From 0004 onward, change rows hold full before/after snapshots and are written in the same batch as the mutation. The state at any revision since the baseline can therefore be rebuilt exactly.

### 3.2 Entities & Change-Row Lifecycle (incl. anchors)

Each `(entity_type, entity_id)` is a distinct identity. A node, its frontier (`entity_id = nodeId`, type `frontier`) and its anchors never share a grouping key.

| Entity | `before` / `after` snapshot contains | Created by | Removed by |
| --- | --- | --- | --- |
| `node` | full node row incl. attribution, `sourceRefs`, `provenance.anchor` (primary anchor), `domain`, `x/y/pinned` | add/manual create | delete, or `merged` (after = `{ mergedInto }`) |
| `edge` | `sourceId`, `targetId`, `type`, attribution, plus endpoint `domain`/`title` at that revision | add/link/manual | delete; merge dedupe |
| `frontier` | frontier fields | set_frontier | clear_frontier; node delete; merge |
| `anchor` | `node_source_anchors` row (node, source, lines, quote, claim attribution) | `attach_source`; merge (see below) | node delete (anchor rows deleted, `deleted` change rows written) |

Anchor lifecycle rules (no orphan anchors, no lost attribution):

- **Attach.** An accepted `attach_source` op inserts an anchor row and writes an `anchor/created` change row in the same revision.
- **Merge.** All of `from`'s anchor rows are re-pointed to `into`; each gets an `anchor/updated` row with `cause.mergedInto`. If `from` has a primary `provenance.anchor`, it is materialized as a new anchor row on `into` (`anchor/created` with `cause.mergedInto`). After a merge, every quote, line range and attribution from both sides can be read from the anchors of `into`. The existing dual-side merge events from #3 are kept.
- **Node delete.** All anchor rows of the node are deleted, each with an `anchor/deleted` change row that keeps the full `before`. No anchor row may reference a missing node; tests check this with SQL.
- **Historical read.** The anchors of node *N* at revision *r* are the anchor rows reconstructed by replay (§3.3) whose `node_id = N` at *r*, plus the node snapshot's primary anchor. Export includes the anchor rows and the anchor change rows.

**Net rows and contributing operations.** A revision stores one net row per entity (`UNIQUE (revision_id, entity_type, entity_id)`). When several operations of one commit touch the same entity, the rows are coalesced (`coalesceChanges` in `src/domain/diff.ts`). The first `before` and last `after` are kept, and `op_id` holds the last contributing op. When more than one op contributed, the stored `cause` is the last non-null `cause` among the coalesced rows (for example `mergedInto`) with `opIds` added, listing **all** contributing ops in order. Two different cause objects are not merged field by field. For node rows, `statusOpIds` is added only in that same multi-op case and only when at least one op changed `status` or `stopNote`. A frontier entry reports those ops together with its own. Readers use `contributingOpIds(row)`, which is `cause.opIds` when present, otherwise `[op_id]`, or `[]` when there is no `op_id` (manual and baseline rows). They never read `op_id` alone. `statusOpIds(row)` falls back to the contributing ops when the row itself changed status or stopNote. `DiffEntry.opIds` is the union over the entry's rows.

### 3.3 Baseline Revision & Replay

The baseline cannot be created in SQL because `workspace_id` is application-level and the snapshot is JSON built in code. Instead, the repository creates it with an idempotent `ensureBaseline()` before the first revision-aware read or write in a workspace:

- When no revision exists, the repository writes `seq = 0`, `kind = 'baseline'`, plus one `baseline` change row for every accepted node, edge, frontier and anchor, with `after` set to the current snapshot. All of this happens in one batch.
  - **Migrated workspace** (any accepted entity, legacy proposal or legacy event exists): `history_complete = 0`. The API labels the baseline *"Baseline — snapshot taken {createdAt}; earlier history is not reconstructable"*.
  - **Fresh workspace** (empty graph, no events): `history_complete = 1`. Seq 0 is a true empty origin.
- If two first requests race, `UNIQUE (workspace_id, seq)` makes one batch fail. The loser re-reads and continues.
- The `last_seen` cursor is initialized to the baseline seq.
- Writes made by old code between `pnpm db:migrate:*` and the new code's deploy are folded into the baseline, so no history is fabricated for them.
- Legacy `node_revisions` and `session_events` are kept unchanged and stay in the audit and export. They are never promoted to graph revisions.

**Replay.** `graphAt(r)` = baseline `after` snapshots, then for each change row with `0 < seq ≤ r`, in `(seq, ord)` order, set the entity's state to `after` (or remove it if `after` is null or a `merged` marker). Because there is one net row per entity per revision, replay is order-independent within a revision.

### 3.4 Legacy Records

| Legacy record | After 0004 |
| --- | --- |
| Accepted nodes/edges/frontiers | Unchanged rows, captured in the baseline snapshot |
| Sources | `content_hash = NULL`. Computed lazily the first time duplicate detection compares against the source |
| **Open** proposals (draft rows, `input_base_revision_seq NULL`) | On first access, one batch (`proposal_review_log.action = legacy_backfill`) synthesizes self-contained `add_node` / `add_edge` ops from the existing draft rows. They keep the same IDs. `original_payload` is a full snapshot of those rows **at backfill time**, `input_patch_hash` is sealed in the same batch, and `input_base_kind = 'migrated_baseline'`. Any change to the drafts before 0004 cannot be reconstructed, which is covered by `historyComplete: false`. Both input and review base are set to the baseline seq. Every per-input diff for these drafts reports `historyComplete: false` and the label *"Submitted before revision tracking; compared against migration baseline"*. Draft content, anchors, attribution and `merge_candidates` are untouched |
| Accepted / discarded proposals | Untouched. Per-input diff returns `{ available: false, reason: "pre_revision_input" }` and never a fabricated diff |
| `session_events`, `node_revisions` | Untouched and still exported. New events carry `revision_id` |
| `GET /api/export` | Stays `version: 1` and adds `graphRevisions`, `revisionChanges`, `proposalOperations`, `proposalReviewLog`, `sourceAnchors` and `cursors`. The existing key `revisions` (node revisions) keeps its meaning |

### 3.5 Domain Types (high level; names are suggestions)

```ts
type RevisionKind = "baseline" | "manual" | "proposal";
interface GraphRevision {
  id: string; seq: number; parentSeq: number | null; reviewBaseSeq: number | null;
  kind: RevisionKind; actorType: ActorType; proposalId: string | null; sessionId: string | null;
  historyComplete: boolean; summary: DiffSummary; createdAt: string;
}

type PatchOp =
  | { kind: "add_node"; nodeId: string; node: DraftNodeSnapshot }          // full content; the draft row materializes it
  | { kind: "add_edge"; edgeId: string; sourceId: string; targetId: string; type: EdgeType; attribution: Attribution } // endpoints may be accepted or draft nodes
  | { kind: "update_node"; nodeId: string; set: Partial<NodeKnowledge>; expect: Partial<NodeKnowledge> }  // incl. domain moves
  | { kind: "remove_node"; nodeId: string; expect: Partial<NodeKnowledge> } // incident edges/anchors removed explicitly
  | { kind: "update_edge"; edgeId: string; set: { type: EdgeType }; expect: { type: EdgeType } }
  | { kind: "remove_edge"; edgeId: string; expect: { type: EdgeType } }
  | { kind: "merge_nodes"; fromId: string; intoId: string }
  | { kind: "attach_source"; anchorId: string; nodeId: string; sourceId: string; anchor: SourceAnchor | null; claimAttribution: ClaimAttribution }
  | { kind: "set_frontier"; nodeId: string; set: FrontierKnowledge; expect: FrontierKnowledge | null }
  | { kind: "clear_frontier"; nodeId: string; expect: FrontierKnowledge }
  | { kind: "set_status"; nodeId: string; status: NodeStatus; stopNote: string | null; expect: { status: NodeStatus } };
```

`DraftNodeSnapshot` holds everything needed to rebuild the node without its draft row:

- the knowledge projection (§5.1): `type`, `title`, `body`, `status`, `stopNote`, `confidence`, `domain`, `claimAttribution`, `sourceRefs` and the primary anchor;
- attribution: `authorship`, `generationType`, `provenance`;
- an optional initial frontier;
- the initial layout hint `x`/`y`, which is not knowledge.

`attach_source` already carries its full anchor content.

**Original vs materialized.** At creation, `payload = original_payload` and the draft rows are written from `payload`. Afterwards:

- An op edit (`PATCH …/operations/:opId`) or a merge-candidate rewrite changes `payload`, `kind` and the matching draft rows **in one batch**. `original_payload` and `original_kind` are never in the `SET` list.
- Acceptance turns draft rows into accepted rows. Later manual edits or deletes change those rows. None of this reaches `original_payload`.
- `sources` rows are immutable once written, so a `sourceId` in an original payload always resolves.

`Proposal` gains:

- `inputBaseRevisionSeq` and `inputBaseKind`;
- `inputPatchHash`;
- `reviewBaseRevisionSeq`;
- `resultRevisionSeqs: number[]`;
- `inputKind`;
- `status: ProposalStatus | "no_change"`.

`ProposalView` gains `operations`, `head`, `stale` and `conflictCount`.

## 4. Patches: Creation, Validation, Review & Commit

### 4.1 Producing a Patch

Extractors keep returning an `Extraction`, so the agentaab contract is unchanged in #6; contextual extraction is #9. A deterministic adapter, `extractionToPatch(extraction, acceptedGraph, headSeq, opts)` in `src/import/`, converts it:

1. **Adds and links.**
   - Each extracted node becomes `add_node`.
   - Each extracted edge becomes `add_edge` with `dependsOn` on its endpoint `add_node`s.
   - `attachTo` (explore-next) becomes `add_edge` from an accepted node, i.e. a new link to an existing node.
2. **Duplicate-claim normalization (strict proposition equivalence, no fabricated deltas).** An extracted node is treated as *the same claim* as an accepted node only when **all** of these hold:
   - same `type`;
   - equal normalized title **and** equal normalized body (NFKC, case-folded, whitespace-collapsed, trailing punctuation stripped);
   - same `claimAttribution.origin` **and** same `speaker` (`null` = `null`);
   - equal validated `confidence` (exact numeric equality, with `null` equal only to `null`) **and** equal `status` enum. Compare the values that would be persisted for the draft after sanitization and defaults. Both are knowledge fields (§5.1), so an attachment alone would lose a difference in either.

   If it is the same claim:
   - a new source or anchor becomes one `attach_source` op on the existing node;
   - a source content hash and anchor quote that are already attached cause the node to be dropped;
   - edges to a dropped node are re-pointed to the existing ID, or dropped if they already exist.

   Anything weaker never becomes `attach_source` and never disappears. This covers same title with a different body, a different speaker, a different origin, or a differing confidence or status. Such a node stays a separate `add_node` carrying an advisory `possibleDuplicateOf: { nodeId, reason }`. The reviewer can explicitly convert it with the merge-candidate decision (§7.4), which is the human-synthesis path. The match is deliberately conservative: false negatives show up as reviewable duplicates, while false positives would hide a distinct claim (I6).
3. **Merge candidates.** Lexical/AI merge candidates stay **advisory metadata** on the `add_node` op. "Accept all" never merges implicitly.
4. **Identical sources.** Identical source content (same `content_hash`) reuses the existing `sources` row.
5. **No-op inputs.** If no operations remain, the proposal is stored with `status = 'no_change'`, `input_base = review_base = head` and zero ops. The input is still recorded, its per-input diff is empty, and **no revision is created**.

`createProposal` (and `createPatchProposal` for typed patches, used by tests and later #9) persists, in one batch:

- the source;
- the proposal (`input_base_revision_seq = review_base_revision_seq` = the head read at validation time);
- materialized draft rows for `add_node` / `add_edge` / `attach_source`, written from the self-contained payloads (draft semantics are unchanged, so `GET /api/graph` still excludes them);
- the operation rows, with `original_kind = kind` and `original_payload = payload` (full content);
- `proposals.input_patch_hash` over the original ops;
- a `created` proposal event;
- for keyed submissions, the creation receipt with the original response (§4.1.1).

#### 4.1.1 Durable creation and replay

`POST /api/patches` requires a client-supplied, nonempty `idempotencyKey` in the body. Existing import and explore endpoints can opt into the same protocol with the `Idempotency-Key` header. Each client reuses its key for retries of one submission and picks a fresh key for a new submission, even for identical input. Unkeyed import and explore requests keep their existing behavior, including content dedupe and recording separate submissions.

1. Authenticate and authorize the workspace, then parse the request and compute the SHA-256 of canonical JSON containing the endpoint identity, path parameters and all submitted creation inputs (including the explicit base, if supplied, and any source or extraction options). Exclude the key itself. Sort object keys, preserve array order, and represent uploaded bytes by their SHA-256 digest. Omit server-derived values such as current head, generated IDs, timestamps, defaults that depend on state, and extraction output.
2. Look up `(workspace_id, idempotency_key)` before head-dependent validation, extraction or ID allocation. A matching hash returns the stored status and body, including the original proposal, preview (where applicable) and IDs, with `Idempotency-Replayed: true`. A different hash returns `422 IDEMPOTENCY_KEY_REUSED`. Neither path writes anything. The client can GET the proposal for its current state.
3. On a miss, validate and prepare the proposal at its recorded base. Precompute its creation response, then insert the receipt in the same atomic batch as the source, proposal, draft rows, ops, hashes and creation event. Use a plain unique insert after the proposal row exists. The same batch applies to `no_change` results. Only committed successes reserve keys. Keep the receipt for the lifetime of the proposal, including after acceptance or discard.
4. If preparation fails after the initial lookup, or if the batch fails, look up the receipt again. A concurrent winner may have committed even if the losing batch failed at another statement before it reached the receipt insert. Apply the same hash check and replay rule if a receipt exists. Otherwise surface the failure. A failed batch is fully rolled back, and the failed attempt does not reserve a key. Concurrent keyed imports/explores may run extraction more than once, but only a winning batch persists a submission. Lazy workspace baseline initialization (§3.3) is independent of the creation batch; creation itself writes no accepted revision.

### 4.2 Validation (at creation, on edit, on refresh and again at commit)

Validation is a pure function, `validatePatch(ops, acceptedGraphAtHead, draftIds)`. It returns per-op errors and never throws on the first problem.

- **Dangling references.** Every referenced ID must be one of:
  - an accepted node or edge;
  - a draft entity from an `add_*` op in the same proposal (then `dependsOn` is required);
  - a valid `sourceId`.

  Invalid ops are rejected at creation and never stored as `pending`. A typed `POST /api/patches` returns `422` with per-op reasons.
- **Dependency closure.**
  - The selection must contain every `dependsOn` op, or that op must already be accepted. Otherwise the response is `422 DEPENDENCY_REQUIRED { missing: [{ opId, requiredBy }] }`.
  - With `includeDependencies: true`, the missing ops are added and reported back instead.
  - Rejecting an op reports its `dependents`, which cannot be accepted until it is restored.
- **No orphans.**
  - `remove_node` requires dependent `remove_edge` ops (auto-generated) for every incident accepted edge. It also implies anchor and frontier deletion (§3.2).
  - `merge_nodes` re-points or drops edges using the same dedupe rule as today's `mergeNodes`.
- **Preconditions.** `expect` values must equal the knowledge projection at the current head. Otherwise the op is in conflict (§4.5).
- **Domain rules.** Enum, title and confidence validation reuse the existing `ValidationError` rules. The #3 `sanitizeClaimAttribution` guard against labelling AI-generated nodes as personal applies to every op that carries attribution.

### 4.3 Conflicting Claims & Personal Belief

An AI- or import-produced `update_node` / `set_status` is **invalid** if it changes `title`, `body`, `claimAttribution` or `status` of a node whose claim origin or speaker differs from the producing claim. The typical case is an external or unknown claim against a `personal` node.

The adapter expresses this as `add_node` (the external claim, with its attribution and anchor) plus `add_edge contradicts|supports`.

A human can still revise deliberately: through a manual edit, or by editing the op (`decision.editedFrom` is recorded). Edited AI text follows the existing rule (`authorship: ai → mixed`), and attribution is never erased.

### 4.4 Commit & Review Concurrency, Idempotency (SQLite + D1)

D1 has no interactive transactions, but `db.batch()` is atomic: any failing statement rolls back the whole batch. The test drivers have the same semantics. All guards are **unique-slot inserts** inside the batch, so a lost race always aborts the whole batch.

| Guard | Slot | Protects |
| --- | --- | --- |
| Commit CAS | `graph_revisions UNIQUE (workspace_id, seq)` with `seq = headRead + 1` | Accepted graph: no lost update or interleaved apply between two commits (manual or proposal) |
| Review CAS | `proposal_review_log UNIQUE (proposal_id, seq)` with `seq = lastReviewSeqRead + 1` | Proposal state: two decide/edit/refresh calls on the same proposal (accept vs reject, reject vs reject, edit vs accept) cannot both apply. Covers **reject-only** decisions that create no revision |
| Creation idempotency | `proposal_creation_requests PRIMARY KEY (workspace_id, idempotency_key)` | One persisted submission and replayable response per creation key (§4.1.1) |
| Review idempotency | `proposal_review_log UNIQUE (workspace_id, idempotency_key)` | Retries of any review mutation, including reject-only |

**Request identity (stable across retries).** A retry must carry the same key as the original request, whatever happened in between:

- **Review endpoints** (`decisions`, `refresh`, op `PATCH`): the client supplies `idempotencyKey` and reuses it for every retry of one intent. Creation uses its own key scope and protocol (§4.1.1).
- **Legacy endpoints** (`accept`, `discard`), whose callers send no key: the server uses the `Idempotency-Key` header when present. Otherwise it derives the key **only from the request itself**:
  - `legacy-accept:<proposalId>:<sha256(canonical sorted unique nodeIds, or "*" when nodeIds is omitted)>`;
  - `legacy-discard:<proposalId>`.

  The key never includes the current review sequence, head or any other state that a successful first attempt changes. A retry with an unchanged body therefore always hits the stored row. The only addition is a client-sent `expectedReviewSeq`, which is part of the body: the accept key then ends in `@<expectedReviewSeq>` (§4.4.1).
- **Only successful mutations are stored.** Errors (`409`, `422`) write no review-log row. A retry after an error is a fresh attempt, not a replay.
- **Why replay is not ambiguous for legacy calls.** Legacy proposals never gain ops after creation. Once a legacy accept succeeds, every op it named is terminal, so sending the same body again cannot mean a new action. The only correct response is the original result. A **different** body naming an already-accepted node still gets `409 ALREADY_DECIDED`.

In addition, op updates are written as `UPDATE … WHERE id = ? AND status IN ('pending','conflict')`. This is redundant with the review CAS and acts as a defence in depth.

**Decision protocol** (`POST /api/proposals/:id/decisions`; the idempotency key is required):

1. **Read phase (no locks).** Read the proposal, its ops, the last review seq, `head`, the touched accepted entities, and any review-log row with this key.
2. **Replay.**
   - If a row with the same key exists and the same `request_hash`, return its stored `result` (`200`, `replayed: true`) and write nothing.
   - If the key exists with a different hash, return `422 IDEMPOTENCY_KEY_REUSED`.
3. **Terminal-state check.** An op that is already terminal and named in the request returns `409 ALREADY_DECIDED { opId, status, reviewLogId }`. Nothing is overwritten.
4. **Staleness and conflicts (accepts only).**
   - If `head > review_base`, load the change rows in `(review_base, head]`.
   - An op is **conflicting** if any of those rows has an `(entity_type, entity_id)` that the op reads or writes (targets, edge endpoints, merge pair, attach target, anchors) or breaks its `expect`.
   - If any selected op conflicts, return `409 STALE_CONFLICT { head, reviewBase, conflicts: [{ opId, entityType, entityId, changedInSeq, before, after }] }` and write nothing. The reviewer sees the conflict.
   - A non-conflicting stale selection commits with `review_base_seq` recorded and `rebased: true`. No overwrite is possible, because no touched entity changed.
5. **Apply in memory.** `applyPatch(acceptedSubgraph, selectedOps)` (pure, `src/domain/patch.ts`) returns the row mutations and change records. **The preview, the commit and the diff all come from this same function.**
6. **Single batch.** The batch contains:
   - the `proposal_review_log` insert (review CAS + key + result);
   - if anything is accepted, the `graph_revisions` insert (commit CAS);
   - the entity, anchor and frontier mutations;
   - `graph_revision_changes`;
   - the op status updates;
   - the proposal status update;
   - `session_events` with `revision_id`.

   A unique violation (`seq` on revisions, `seq` on the review log, or the key) aborts everything. The repository then re-reads:
   - same key → replay;
   - the review slot was taken → `409 REVIEW_CONFLICT` (with the now-terminal op states, so the reviewer sees what happened);
   - the commit slot was taken → `409 HEAD_MOVED` (refresh and re-review).
7. **Reject-only and edit decisions** write the review-log row, the op updates and an event, but **no revision**. They are guarded by the same review CAS and key.

**Manual edits** (`createNode`, `updateNode`, `deleteNode`, `mergeNodes`, `createEdge`, `updateEdge`, `deleteEdge`, `setFrontier`, `clearFrontier`) use steps 5–6 with `kind = 'manual'` and the commit CAS only. They are deliberate and need no review.

- On `HEAD_MOVED`, a manual edit re-reads and retries once, because it is validated against fresh state.
- `updateNode` with only `x`/`y`/`pinned` writes no revision. A mixed patch commits only the knowledge part and persists layout in the same batch.
- `touchFrontier`'s `lastExploredAt` bump never creates a revision on its own.

#### 4.4.1 Review precondition `expectedReviewSeq`

The review CAS protects against two writers racing inside one batch window. It does not tell a reviewer that the proposal changed **after they loaded it**, for example when another tab edited an op. Every review mutation therefore accepts an optional precondition:

- **Field.** `expectedReviewSeq`: a non-negative safe integer in the JSON body of `decisions`, op `PATCH`, `refresh`, legacy `accept`, legacy `discard` and `merge-candidates`. Any other value returns `400`. When it is omitted, behaviour is unchanged and unconditional.
- **Where the client gets it.** It is `pending.to.reviewLogSeq` of the pending preview the reviewer is looking at (`GET /api/proposals/:id/diff`). Clients read that field. `toRef` is only an internal input to change IDs. The preview reads the review sequence **before** any content, so a review that lands during the read yields an older sequence, which then fails the precondition. It never yields a newer sequence than the content shown.
- **Known gap (legacy open proposals).** For an open proposal created before `0004`, the first read currently captures the sequence before the one-time `legacy_backfill` (§3.4) writes its review-log row in that same read. Submitting that response's `expectedReviewSeq` therefore returns `REVIEW_CHANGED` once, with no other writer involved. Reloading the preview fixes it. The intended fix in code is to finish the backfill first, then capture the review sequence, then read the content. Until then, clients treat this like any other `REVIEW_CHANGED`.
- **Check order** (`reviewMutation`):
  1. Idempotent replay first. A stored result for the same key and request hash is returned even if the review has moved on since. The precondition is not part of the request hash.
  2. Read the last review seq. If `expectedReviewSeq` is present and differs, return **`409 REVIEW_CHANGED { reviewSeq }`** with the current sequence. The requested review action is not applied. Only the one-time legacy backfill (§3.4), which runs before this check, may already have been written.
  3. Plan and batch as in §4.4. If another review takes the slot after step 2, the unique slot still aborts the batch and the caller gets `409 REVIEW_CONFLICT` as before.
- **Legacy accept key.** When the server derives the legacy accept key (no `Idempotency-Key` header), it appends `@<expectedReviewSeq>` if a precondition was sent: `legacy-accept:<proposalId>:<hash>@<seq>`. Accepting again after seeing a newer review is therefore a new request, while a retry of the same request still replays. The derived discard key does not include it.
- **Client handling.** On `REVIEW_CHANGED`, reload the preview and ask for an explicit re-review. Never retry automatically with the new sequence.

**D1 limits.** Statements stay under D1's bound-parameter limit (100 per statement) by chunking `IN (...)` lists into several statements **inside the same batch**. Very large patches (the ≥1,000-node test) are chunked the same way, and the batch stays atomic.

### 4.5 Refresh, Stale Preview & Re-review

`POST /api/proposals/:id/refresh` (review CAS + idempotency key) re-validates `pending` and `conflict` ops against the current head:

- Ops that are still valid → `pending`, with `expect` re-captured at head.
- Ops whose target changed or vanished → `conflict`, with `{ entityType, entityId, changedInSeq, before, after }`.
- **Only the review base moves to head:** `review_base_revision_seq` and its compatibility alias `base_revision_seq` (§3.1). `input_base_revision_seq`, `original_payload`, `original_kind` and `input_patch_hash` never change (I8, I10).** The old and new review base are recorded in the review log.

Conflict ops can only be committed after an explicit edit or an explicit re-selection following refresh. Drafts are never silently merged.

**Preview states.** The pending preview always states its bounds, `{ reviewBaseSeq, headSeq, reviewLogSeq }`, and a `state`:

| State | When | Preview content | Approvable |
| --- | --- | --- | --- |
| `current` | `head == review_base` | `applyPatch(graphAt(head), pending ops)` | yes |
| `rebasable` | `head > review_base`, no overlap | `applyPatch(graphAt(head), pending ops)` (computed on head, so it shows what would really be committed) | yes (`rebased: true`) |
| `conflicted` | overlap exists | non-conflicting ops applied on head; conflicting ops listed in `blocked[]` with conflict info, **excluded from entries and summary** | only non-conflicting ops; `approvable: false` for blocked ops until refresh/edit |

A conflicted op is never shown as an approvable change.

**Blocked operations (`blocked[]`).** Each entry is a `BlockedOp`:

```ts
interface BlockedOp {
  opId: string;
  reason: string;                     // human-readable
  entityType?: string; entityId?: string; changedInSeq?: number | null; before?: unknown; after?: unknown; // stale conflicts
  code?: "rejected_dependency" | "blocked_dependency";  // set only when blocked solely by dependencies
  dependencyOpIds?: string[];         // the direct dependencies that cause the block
}
```

The preview builds the list in this order, keeping the first entry per op:

1. **`rejected_dependency`.** Active ops (`pending` or `conflict`) that depend, directly or transitively, on a rejected op. Refresh cannot repair these. The reviewer must reject them or edit the dependency. Because this step runs first, it also takes the entry for an op that has its own conflict, and that op shows the dependency `code` instead of its conflict details.
2. Ops in `conflict` status, with their stored conflict info and no `code`.
3. Fresh stale conflicts against head (`STALE_CONFLICT` shape) and validation failures (`reason` only), with no `code`.
4. **`blocked_dependency`.** Active ops (`pending` or `conflict`) not already listed that depend, directly or transitively, on any op blocked by steps 1–3. They become approvable once that op is repaired.

`dependencyOpIds` lists the op's own `dependsOn` entries that are blocked or rejected. The preview state is `conflicted` when there is a stored `conflict` op, a current stale conflict or a validation error, even if that op's entry carries a dependency `code` from step 1. Blocked ops are excluded from `entries` and summaries in every case.

## 5. Semantic Diff

### 5.1 Knowledge Projection (what counts as knowledge)

| Entity | Knowledge fields | Excluded (never a knowledge change) |
| --- | --- | --- |
| Node | `type`, `title`, `body`, `status`, `stopNote`, `confidence`, `domain`, `claimAttribution`, `sourceRefs`, primary anchor | `x`, `y`, `pinned`, `updatedAt`, `approvedAt`, `approvedByHuman`, `proposalId` |
| Edge | `sourceId`, `targetId`, `type` | `metadata`, `approvedAt` |
| Frontier | presence, `potential`, `uncertainty`, `nextAction`, `blockedBy`, `reopenCondition` | `lastExploredAt` |
| Anchor | `nodeId`, `sourceId`, lines, `quote`, claim attribution | `created_at` |

`authorship`, `generationType` and provenance travel with every entry as **attribution metadata**. They are not a change type.

### 5.2 Canonical Diff Computation

`diff(from, to)` for any `from ≤ to` (adjacent or not):

1. Load the change rows with `from < seq ≤ to`. Group them by **`(entity_type, entity_id)`**.
2. Per group, take the state at `from` (`graphAt(from)`, or equivalently the first row's `before`) and the state at `to` (the last row's `after`). Compare their knowledge projections. **Intervening states are ignored**, so the net change is not the sum of the intervening commits.
3. **Primary kind.** Exactly one per entry, so nothing is double counted. For an entity present at `from` and absent at `to`, the kind is decided by the entity's **own last in-range row**, i.e. how it left the graph:

| Condition | Kind |
| --- | --- |
| absent at `from`, present at `to` | `added` |
| present → absent, own last in-range row is `merged` | `merged` (even if the merge target was later deleted or merged again within the range) |
| present → absent, own last in-range row is `deleted` | `removed` |
| present → present with differing projection | `changed` |
| absent → absent (added then removed or merged within the range) | **dropped** (net no-op) |
| equal projections (edit→revert, move/pin only) | **dropped** |

   Revisions whose entries all coalesce away still appear in the revision list, but they contribute no entries.
4. **Facets** (flags, never extra entries):
   - `movedDomain: { from, to }` for a node whose `domain` differs;
   - `endpointsChanged` for an edge whose source or target differs (re-pointed by a merge);
   - `betweenExisting` for an `added` edge whose endpoints both existed at `from`;
   - `crossDomain` for an edge whose endpoints are in different domains on that side;
   - `frontierTransition` for frontier entries:

| Transition | Rule |
| --- | --- |
| `opened` | the node existed at `from` without a frontier and has one at `to` |
| `reopened` | status went from a stop reason to `open`, or a frontier reappeared after being cleared |
| `resolved` | status went from `open` to a stop reason, or the frontier was cleared |
| `changed` | the frontier fields changed |

5. **Merge mapping.** A `merged` entry carries:
   - `mergeChain: [{ fromId, intoId, seq, revisionChangeId }]`. It starts at the entity's own `merged` row and follows each target's later `merged` rows with `seq ≤ to`.
   - `mergedInto`: the **terminal** ID of the chain. It is historical, so it need not exist at `to`.
   - `mergeTerminal: { entityKey, presentAtTo, removedAtSeq | null, removedRevisionChangeId | null, entryChangeId | null, locator }`:
     - `locator` is the terminal node's locator at `to` if it is present there. Otherwise it is the locator at its last revision before removal (`removedAtSeq − 1`), so the terminal's title, domain, anchors and provenance stay resolvable.
     - `entryChangeId` points to the terminal's own entry in this comparison (for example its `removed` entry). It is `null` when the terminal has no entry: it was added and removed inside the range, or it is present and unchanged.
   - `repointedEdgeChangeIds` and `movedAnchorChangeIds`: the entries of the edges and anchors the merge re-pointed, whatever their final kind (`changed`, or `removed` if later deleted);
   - the `before` locator of the absorbed node.

   The surviving node gets its own entry only if it has one under rule 3: `changed` if its projection changed, `removed` if it was deleted later. A chain A→B→C inside one range gives A and B `merged` entries with `mergedInto = C`. If C is then deleted, A and B are still `merged` (with `mergeTerminal.presentAtTo = false`) and C is `removed`. Nothing is silently relabelled as a plain removal.
6. **Transitions.** Every entry lists `transitions: [{ seq, revisionChangeId, changeKind, cause }]`, the in-range change rows of that entity in order. They are references for provenance and navigation only. They never affect kind, counts or `changeId`. For example, an edge re-pointed by a merge and later deleted is `removed`, its `before` locator shows the original endpoints, and its transitions show the `cause.mergedInto` hop.

### 5.3 Stable Change Identity

```
changeId = "<entityType>:<entityId>@<fromRef>..<toRef>"
  accepted: fromRef = "r<fromSeq>", toRef = "r<toSeq>"
  proposed: fromRef = "r<inputBaseSeq>", toRef = "d<proposalId>.original"
  pending:  fromRef = "r<headSeq>", toRef = "d<proposalId>.<reviewLogSeq>"
```

- Deterministic and readable. Equal for every call, page and filter of the same comparison (I9). There is one entry per `(entityType, entityId)` per comparison, so a change cannot appear twice.
- Changing the bounds changes the ID by design, because a different comparison has a different net change. Each entry also includes `entityKey = "<entityType>:<entityId>"` and `revisionChangeIds` (the underlying `graph_revision_changes.id`s, `"<revisionId>:<ord>"`), which are stable across all comparisons. #7 uses `entityKey` to follow one entity across comparisons, and `changeId` to dedupe within one.
- The original reference is fixed at creation (or legacy backfill). The pending reference changes when the review log advances, and its accepted-side reference changes when the preview head moves. Before any review mutation, use review-log sequence zero.
- Draft entries use the draft entity IDs, which are the same IDs the entities keep after acceptance (I5). An entry from a draft preview and the corresponding committed entry therefore share `entityKey`.

### 5.4 Two-Sided Locators (spatial navigation)

Every entry carries `before: Locator | null` (state at `from`) and `after: Locator | null` (state at `to`). At least one is non-null.

```ts
interface NodeLocator {
  nodeId: string; type: NodeType; title: string; domain: string;
  status: NodeStatus; hasFrontier: boolean;
  claimAttribution: ClaimAttribution; provenance: Provenance; anchors: AnchorRef[];
  context: { parentIds: string[]; childIds: string[]; incidentEdgeIds: string[] }; // at that revision, bounded (≤ 20 each + counts)
  position: { x: number; y: number; capturedAtSeq: number } | null;               // last layout snapshotted at or before that revision
  existsAtHead?: boolean;                                                       // omitted from immutable proposed locators
}
interface EdgeLocator {
  edgeId: string; type: EdgeType; attribution: Attribution;
  source: NodeRef; target: NodeRef;    // NodeRef = { nodeId, title, domain, position, existsAtHead? } at that revision
}
interface AnchorLocator { anchorId: string; nodeId: string; sourceId: string; lineStart: number | null; lineEnd: number | null; quote: string | null; claimAttribution: ClaimAttribution }
interface FrontierLocator { nodeId: string; frontier: FrontierKnowledge | null; status: NodeStatus }
```

- **Deleted, merged or absent-at-head entities** are located through their `before` locator: historical position, domain, neighbours and endpoints, all as of `from`. A removed edge keeps both historical endpoints even if those nodes were removed too.
- **Positions are a hint, not knowledge.** Layout moves create no revisions, so the position is the one captured in the latest change-row snapshot at or before that revision (`capturedAtSeq`). For entities that still exist, #8 may prefer the current layout. `x`/`y` never affect entry kinds or counts.
- **Domain membership** appears on both sides. A cross-domain move is visible from either domain.

### 5.5 Completeness, Filters & Pagination

- **Authoritative set.** `GET /api/diff` returns *all* entries for `(from, to)`. The API has **no viewport, camera, focus or collapse parameters**, so UI state cannot influence the set.
- **Filters** (`domain=`, `kinds=`, `entityTypes=`) are read-only projections.
  - A filtered response returns the matching subset with **identical `changeId`s**.
  - It always includes `totalSummary` (unfiltered) and `filteredSummary`. Hidden changes stay counted in `totalSummary`.
  - A domain filter matches an entry if **either** side's locator is in that domain, so cross-domain moves and cross-domain edges appear under both domains.
- **Ordering & pagination.**
  - Entries are ordered by `(entityType, entityId)`.
  - Pages use `limit` (default 200, max 1000) and an opaque `cursor` (the last `entityKey`).
  - `to=head` is resolved to a concrete seq in the first response, and later pages are pinned to it. Revisions are immutable, so concatenated pages equal the unpaged set exactly.
- **Summary.** Counts are derived from the entries: one primary kind per entry, with facets counted separately. Never from LLM output.
  - `nodesAdded`, `nodesChanged`, `nodesRemoved`, `nodesMerged`, `nodesMovedDomain`;
  - `edgesAdded`, `linksBetweenExisting`, `edgesChanged`, `edgesRemoved`;
  - `frontierOpened`, `frontierReopened`, `frontierResolved`, `frontierChanged`;
  - `anchorsAdded`, `anchorsRemoved`.

### 5.6 Temporal Boundary Resolution

- Revision `createdAt` never decreases as `seq` increases: on commit, `createdAt = max(now, head.createdAt)`. Revision lists expose `seq` and `createdAt` in order.
- `GET /api/revisions/at?time=<ISO-8601 instant>` resolves to the **last revision with `createdAt ≤ time`**. If several revisions share that timestamp, the tie is broken by the highest `seq`.
- A range `fromTime..toTime` (the client turns week/month/custom ranges in its own timezone into two UTC instants) is **half-open `[fromTime, toTime)`**:
  - `fromSeq` = the last revision with `createdAt < fromTime`, i.e. the state at the start of the range;
  - `toSeq` = the last revision with `createdAt < toTime`.

  The response echoes `{ fromTime, toTime, fromSeq, toSeq, rule: "half-open" }`.
- **Empty range** (no commits in range): `fromSeq == toSeq`, `entries: []`, `empty: true`. This is not an error.
- **Pre-baseline times.**
  - In a **migrated** workspace (`historyComplete = false`), a `time`/`fromTime` earlier than the baseline `createdAt` returns `200 { available: false, reason: "pre_migration_history", earliestAvailable: { seq: 0, createdAt } }`. It never silently clamps.
  - In a **fresh** workspace, a time before seq 0 resolves to seq 0 (the empty origin), because that history is complete.
- **Draft baselines are distinct.** Time and seq queries only ever resolve to accepted revisions. Draft comparisons are addressed only through `/proposals/:id/diff`.

### 5.7 Response Shape (sketch)

```ts
interface GraphDiff {
  from: RevisionRef;                      // { seq, createdAt, kind, historyComplete }
  to: RevisionRef | DraftRef;             // DraftRef = { kind: "draft", proposalId, baseSeq, headSeq, reviewLogSeq?, part?, state? }
  historyComplete: boolean;               // false if `from` is a migrated baseline
  label: string;                          // "Since last seen (rev 4 → 9)", "Input notes.md: proposed vs rev 4"
  totalSummary: DiffSummary; filteredSummary?: DiffSummary;
  entries: DiffEntry[];                   // { changeId, entityKey, entityType, entityId, kind, facets, fields: [{field, before, after}],
                                          //   before: Locator|null, after: Locator|null, revisionChangeIds, transitions, opIds, attribution,
                                          //   mergeChain?, mergedInto?, mergeTerminal?, repointedEdgeChangeIds?, movedAnchorChangeIds? }
  blocked?: BlockedOp[];                  // draft previews only; shape and order in §4.5
  page: { limit: number; nextCursor: string | null; total: number };
}
```

## 6. API Contract (Hono, `worker/index.ts`; validation in `worker/validation.ts`)

| Method & path | Purpose | Notes |
| --- | --- | --- |
| `GET /api/revisions/head` | Current revision | `{ seq, revision }` |
| `GET /api/revisions?beforeSeq=&limit=` | Ordered revision list | newest first; `seq`, `createdAt`, `kind`, `actorType`, `proposalId`, `summary`, `historyComplete` |
| `GET /api/revisions/:seq` | Revision detail | change rows with before/after plus derived entries (`diff(seq-1, seq)`) |
| `GET /api/revisions/at?time=` | Timestamp → revision | §5.6. Pre-migration → `available: false` |
| `GET /api/graph?revision=:seq` | Accepted graph at a revision | replay (§3.3). Omitting `revision` keeps today's behaviour |
| `GET /api/diff?from=&to=` | Diff between **any** two accepted revisions | `from`/`to`: `<seq>` \| `baseline` \| `last_seen` \| `head`, or `fromTime`/`toTime` (§5.6). Plus `domain`, `kinds`, `entityTypes`, `limit`, `cursor`. `422` if `from > to` or a seq is unknown |
| `GET /api/cursors/last_seen` | Persisted last-seen cursor | `{ revisionSeq, updatedAt, head }`. **No read, filter, page or diff call advances it** |
| `POST /api/cursors/last_seen/ack` | Explicit acknowledgement | body `{ revisionSeq }`. Must be ≤ head and ≥ the current value (forward-only), else `422 INVALID_CURSOR` (outside `0..head`) or `422 CURSOR_BACKWARD` |
| `POST /api/patches` | Create a draft proposal from a typed patch | `201 { proposal, preview }`. Requires body `idempotencyKey`; matches replay the original `201`, mismatches return `422 IDEMPOTENCY_KEY_REUSED` (§4.1.1). Zero effective ops → `no_change`. Never commits |
| `GET /api/proposals/:id` | Existing view, extended | `+ operations, head, stale, conflictCount`; `proposal` gains `baseRevisionSeq` (= review base, drives `stale`), `inputBaseRevisionSeq, inputBaseKind, reviewBaseRevisionSeq, inputPatchHash, resultRevisionSeqs, inputKind, operationCount`. The review sequence is read from the pending diff (§4.4.1) |
| `GET /api/proposals/:id/diff?part=` | Per-input comparison; `part` = `proposed` \| `pending` \| `committed` \| `all` (default) | See below |
| `PATCH /api/proposals/:id/operations/:opId` | Edit a pending/conflict op | review CAS + `idempotencyKey`, optional `expectedReviewSeq` (§4.4.1). Re-validated. Updates `payload` and its draft rows in one batch, and records `editedFrom`. `original_payload` / `input_patch_hash` are never written (I10) |
| `POST /api/proposals/:id/decisions` | Accept/reject a selection or all | body `{ accept?: opId[] \| "all", reject?: opId[], includeDependencies?, idempotencyKey, expectedReviewSeq?, reason? }`. At least one op must be accepted or rejected, otherwise `400`. Reject-only is a normal decision, for example `{ "reject": ["op3"], "idempotencyKey": "k1" }`, which writes the review log and op statuses with `revision: null` → `200 { proposal, revision \| null, rebased, replayed, includedDependencies?, rejectedDependents? }`. Errors: `409 STALE_CONFLICT` / `HEAD_MOVED` / `REVIEW_CONFLICT` / `REVIEW_CHANGED` / `ALREADY_DECIDED`, `422 DEPENDENCY_REQUIRED { missing }` / `IDEMPOTENCY_KEY_REUSED` |
| `POST /api/proposals/:id/refresh` | Explicit re-validation against head | §4.5. Moves the review base only. Key from body `idempotencyKey` or the `Idempotency-Key` header (required); optional `expectedReviewSeq`. → `200 { proposal, operations, head, previousReviewBaseSeq, conflicts, replayed? }` |
| `POST /api/proposals/:id/accept` *(legacy)* | Maps to `decisions` | `nodeIds` → their `add_node` ops plus `add_edge` ops whose endpoints are then accepted (today's behaviour). Request identity is stable across retries (§4.4): `Idempotency-Key` header, else `legacy-accept:<proposalId>:<hash(sorted nodeIds \| "*")>`. A retry with the unchanged body after a lost success response returns `200` with the stored proposal view (`replayed: true`, additive) |
| `POST /api/proposals/:id/discard` *(legacy)* | Rejects all pending ops | review CAS, no revision. Key `legacy-discard:<proposalId>` unless a header is sent; a retry is replayed. Optional body `expectedReviewSeq` |
| `POST /api/proposals/:id/merge-candidates` | Merge decision | now **rewrites the op** (`add_node` → pending `merge_nodes`/`attach_source`) instead of mutating accepted rows (I2). Review CAS (`action = edit`); key only from the `Idempotency-Key` header; optional body `expectedReviewSeq` |

### 6.1 Per-input diff parts

Each part has explicit, distinct bounds:

| Part | Meaning | Notes |
| --- | --- | --- |
| `proposed` | `graphAt(inputBase)` → `applyPatch(graphAt(inputBase), original ops)`. The original ops are the ops in `ord` order, each with `original_kind` + `original_payload` | What the input originally proposed. It reads **only** the immutable replay and the self-contained original payloads, never draft rows, `payload` or accepted rows (I10). It is unaffected by edits, merge-candidate rewrites, refresh, decisions, acceptance, later manual edits or deletion of the accepted entities, and reload. The response echoes `inputPatchHash` and uses `r<inputBaseSeq>..d<proposalId>.original`. Both sides derive locator context from the original comparison graphs and use only position snapshots at or before the input base. Omit live fields such as `existsAtHead` (including nested endpoint refs) and current review/head metadata from the proposed part |
| `pending` | review preview (§4.5) | `r<headSeq>..d<proposalId>.<reviewLogSeq>`, `state`, `blocked` |
| `committed` | proposal-only composition of this input's own change rows (below) | `segments` are always exact. The composed `entries` never attribute another revision's write to this input (I11) |

**`committed` algorithm.** Let *R* be this proposal's result revisions, in `seq` order. Every row of a revision in *R* is caused by this proposal, because a revision has exactly one `proposal_id`. Rows of any other revision are **foreign**.

1. **`segments`** — one per revision *r* in *R*: `{ seq, revisionId, entries: diff(r − 1, r) }`. Each segment is exactly what that commit did, with no composition.
2. **Composed `entries`** — one per `(entity_type, entity_id)` touched by rows in *R*. Let *P₁ … Pₖ* be this entity's proposal rows in order.
   - **Kind** comes from the proposal rows only:
     - `added` if *P₁* created the entity;
     - `removed` or `merged` if *Pₖ* deleted or merged it;
     - otherwise `changed`.
     - If *P₁* created it and *Pₖ* removed it, the entry is a net no-op and is dropped.
   - **Fields.** For each knowledge field *f*, take the proposal rows that change *f* (projection of `before` ≠ projection of `after`). A field that no proposal row changes is **never reported**, even if a foreign revision changed it.
     - **Unbroken chain.** For each consecutive pair, the earlier row's `after.f` equals the later row's `before.f` (nothing foreign wrote *f* in between, or a foreign write netted to zero). The field is reported once as `{ field, before: first.before.f, after: last.after.f, composed: true }`. It is dropped if the two values are equal.
     - **Broken chain** (a foreign revision wrote *f* between two proposal writes). The field is reported as `{ field, composed: false, segments: [{ seq, before, after }…] }`, one segment per proposal write. There is no single fabricated before/after.
   - **Locators.**
     - `before` is the entity at *P₁.seq − 1*.
     - `after` is the **attributed state**: *P₁.after*, overlaid only with the fields each later proposal row changed. Neighbour context and position come from *Pₖ.seq*. The locator is marked `attributed: true`.
   - **`interleavedChanges: [{ seq, revisionChangeId, fields }]`** lists foreign rows on the same entity with `P₁.seq < seq < Pₖ.seq`. **`supersededBy`**, with the same shape, lists foreign rows on the entity after *Pₖ*, up to head (for example a later manual revert). Both are references only: they contribute no field values and no counts.
3. The response also lists `interleavedRevisionSeqs`: foreign revisions between the first and last revision in *R*.
4. **Summary** counts the composed entries, one primary kind per entity. A field with a broken chain still counts its entity once as `changed`.

Worked example (AC6): P1 changes `H.title` A→B at r5. A manual edit changes `H.title` B→C at r6. P1 changes `H.confidence` 0.5→0.7 at r7.

- P1's composed entry for H is `changed` with `title: A→B` and `confidence: 0.5→0.7`.
- C never appears as a P1 value, and r6 is listed only in `interleavedChanges`.
- If r6 had instead reverted B→A, P1 would still show `title: A→B`. The revert does not cancel P1's change, and r6 appears as `supersededBy`.
- If r7 had also set the title C→D, the title chain would be broken: `composed: false` with segments `[A→B @r5, C→D @r7]`.

The `all` envelope includes `{ inputBaseSeq, resultRevisionSeqs, reviewBaseSeq, headSeq }`. The standalone `proposed` response and the nested `proposed` part carry only their immutable bounds. Legacy resolved proposals return `{ available: false, reason: "pre_revision_input" }`.

### 6.2 Errors & Repository Port

A new `ConflictError` (with a `code`) in `src/domain/repository.ts` maps to `409` in `app.onError`. `UnprocessableError` maps to `422`. Both bodies are flat: `{ error, code, ...details }`, for example `{ error, code: "REVIEW_CHANGED", reviewSeq }`. Details marked optional are present only on the paths noted.

| Code | Status | Details | Meaning |
| --- | --- | --- | --- |
| `REVIEW_CHANGED` | 409 | `reviewSeq` (current) | `expectedReviewSeq` differs from the current review sequence; the requested action is not applied (§4.4.1) |
| `REVIEW_CONFLICT` | 409 | `reviewSeq`, `operations: [{ opId, status }]` | Another review took the slot during this batch |
| `HEAD_MOVED` | 409 | `expectedHead?` (review paths only; manual edits send no details) | Another commit took the revision slot |
| `STALE_CONFLICT` | 409 | `head, reviewBase, conflicts` | Selected op conflicts with changes since the review base |
| `ALREADY_DECIDED` | 409 | `opId, status, reviewLogId` | Named op is terminal |
| `DEPENDENCY_REQUIRED` | 422 | `missing` | Selection lacks dependencies and `includeDependencies` is false |
| `IDEMPOTENCY_KEY_REUSED` / `IDEMPOTENCY_KEY_REQUIRED` | 422 | — | Key reused with a different request / required key missing |
| `INVALID_CURSOR` / `CURSOR_BACKWARD` | 422 | — | Cursor ack outside `0..head` / below the stored value |

The `GraphRepository` port gains:

- `getHead`, `listGraphRevisions`, `getGraphRevision`, `resolveRevisionAt`;
- `getGraphAt`, `diffRevisions`, `getProposalDiff`;
- `createPatchProposal`, `decideOperations`, `editOperation`, `refreshProposal`;
- `getCursor`, `ackCursor`.

D1 and SQLite share `SqlGraphRepository`, and no binding leaks into the domain.

## 7. How Existing Flows Produce & Consume Patches

1. **Import (`POST /api/imports`).**
   - `importSource` reads `head` and the accepted graph, then runs the extractor (agentaab or heuristic, unchanged).
   - The extraction then goes through `sanitizeExtraction`, `extractionToPatch` (§4.1) and `createProposal`.
   - Import and explore support optional keyed creation replay (§4.1.1).
   - The response is the `Proposal` plus `inputBaseRevisionSeq`, an `operations` count and `status` (`open` or `no_change`).
   - `ImportPanel` keeps navigating to `/proposals/:id`. A `no_change` result shows a one-line notice instead (no redesign).
2. **Explore next (`POST /api/nodes/:id/explore`).** Uses the same adapter with `attachTo`: `add_node` ops plus `add_edge` from the accepted parent. The AI path still goes through agentaab only.
3. **Diff review (`ProposalPage`).**
   - It keeps working unchanged through the legacy `accept`/`discard` endpoints and the materialized draft rows. Per-node accept maps to op decisions.
   - The existing chips may switch to `pending.totalSummary`.
   - Before/Diff/After, op-level review UI, conflicts and since-last-visit UI belong to #7.
4. **Merge candidates** become pending ops (I2). The accepted target changes only when the op is accepted.
5. **Manual graph editing** (`GraphPage`, `Inspector`, canvas drag/pin) keeps the same endpoints. Each knowledge edit is a `manual` revision; drag and pin create none.
6. **Sessions/events** are unchanged. `endSession` summaries keep working from events.
7. **Export** is extended additively (§3.4).

## 8. Scope Boundaries

| Area | In #6 | Deferred |
| --- | --- | --- |
| Persistence | 0004 tables, lazy baseline, revisions for all accepted knowledge mutations incl. anchors, review log, cursor | Snapshot checkpoints for very long histories (§10) |
| Patch | typed ops, validation, dependencies, edit/accept/reject/accept all, refresh, idempotency, review CAS | Undo/revert commits, cherry-picking across proposals |
| Producers | adapter for the existing import + explore-next extractions, typed `POST /api/patches` | **#9**: contextual extractor contract (update/link existing IDs via agentaab), conversation inputs, Q&A |
| Diff | any-to-any revision diff, draft preview states, per-input proposed/pending/committed, since-last-seen, graph-at-revision, stable change IDs, two-sided locators, complete paged set, temporal resolution | **#7**: Before/Diff/After canvas, change list, ghosts, ack UI, history/time-range picker |
| Layout | excluded from knowledge, independently persisted, historical positions kept in snapshots as hints | **#8**: incremental placement, re-layout |
| UI | no new UI; existing pages keep working; optional summary-count swap | #7 |

**Non-goals (from the issue):**

- Git-style branches or merging of histories;
- a graph DB rewrite;
- autonomous research;
- arbitrary LLM writes (every AI mutation remains a reviewed draft);
- auto-commit;
- new extractor capabilities, or publishing in agentaab.

**What #7, #8 and #9 rely on:**

- stable entity IDs, `opId`s, `changeId`s and `entityKey`s;
- two-sided locators for ghosts and offscreen or hidden changes;
- `GET /api/graph?revision`, `GET /api/diff` (any pair, time ranges, filters, pages) and `GET /api/proposals/:id/diff`;
- op decisions with dependencies, conflicts and blocked previews;
- a forward-only, explicit-ack cursor;
- `no_change` inputs, multiple pending drafts per base, and refresh with an immutable input base (#9);
- layout never creating revisions (#8);
- a single canonical history.

## 9. Legacy & Compatibility Summary

- **No data loss.** 0004 only adds tables and columns. All existing rows are kept.
- **Open legacy drafts** stay reviewable with the same IDs. They are compared against the labelled migration baseline (`inputBaseKind: "migrated_baseline"`, `historyComplete: false`). Resolved legacy proposals report `pre_revision_input`. Times before the baseline report `pre_migration_history`.
- **Existing endpoints** keep their request/response shapes; new fields are additive only. `isSchemaMigrationError` keeps pointing users to `pnpm db:migrate:local`.
- **Attribution.** All #3 behaviour (`claimAttribution`, anchors, `mergedCount`, dual-side merge events) is unchanged. Node and anchor change snapshots carry attribution, so it can be recovered at any revision.
- **Non-AI workflows** (structural import, manual editing) are fully supported and produce revisions the same way.

## 10. Risks & Mitigations

| Risk | Mitigation |
| --- | --- |
| CAS slots cause `409`s under concurrency | Single user and low contention. Manual edits retry once. Proposal conflicts are surfaced, which is the desired behaviour |
| Every manual edit makes open drafts stale | Staleness is only a conflict when `(entity_type, entity_id)` sets overlap. Otherwise the preview is `rebasable` and the commit is `rebased: true` |
| Change-row growth, slow `graphAt` replay / diff on large graphs | One net row per entity per revision, a range index, and diffs that only read rows in `(from, to]` plus the locators they touch. The ≥1,000-node test sets a budget (§11). Snapshot checkpoints are a follow-up once measured |
| D1 limits (bound params, batch size, no interactive transactions) | Chunked statements in one batch; all reads before the batch; tests use an atomic-batch D1 shim |
| Strict dedupe yields visible near-duplicates | They are intended: flagged `possibleDuplicateOf` for explicit human merge, never silently folded |
| Legacy `merge-candidates` "merge" no longer immediate | Documented API change. The UI calls it the same way and the result is a pending op |
| Old code writing after migration but before deploy | Folded into the lazy baseline. Deploy order: migrate, then deploy (deployment itself is out of scope here) |
| Preview vs commit drift | A single `applyPatch` + projection is used for both. A test asserts preview == committed diff when `head == review_base` |
| Original proposal lost through draft edits or acceptance | Self-contained `original_payload` plus `input_patch_hash` (I10). `proposed` never reads draft or accepted rows. AC6 recomputes the hash and byte-compares `proposed` after edits, partial acceptance, manual deletion and reload |
| Per-input diff blaming an input for another revision's write | Proposal-only field-chain composition, with exact per-revision `segments` and `composed: false` for broken chains (I11, §6.1) |
| Legacy clients retrying after a lost response | The request-derived key never includes mutable state (§4.4), so a retry replays the stored success |
| Clock skew producing out-of-order timestamps | `createdAt = max(now, head.createdAt)` keeps timestamps monotonic with `seq`. Ties are resolved by `seq` |

## 11. ACCEPTANCE CONTRACT

### 11.1 Global gates (all must pass, with output pasted in the implementation PR)

| Check | Command |
| --- | --- |
| Types | `pnpm typecheck` |
| Unit/repository/API tests | `pnpm test` (all files, including the new ones below, with no `.skip`/`.only`) |
| Build | `pnpm build` |
| Migration on local D1 | `pnpm db:migrate:local` applies `0004_graph_revisions.sql` cleanly on a fresh local state **and** on a local state previously migrated to 0003 with data |
| Local API smoke (D1 via Miniflare) | `pnpm dev`, then in another shell `node scripts/smoke-graph-diff.mjs http://localhost:5173`. Runs AC1–AC9 over HTTP, prints `PASS`/`FAIL` per step and exits non-zero on failure. No remote calls |

**New test files:**

| File | Covers |
| --- | --- |
| `tests/graphPatch.test.ts` | pure validation/apply, dedupe adapter |
| `tests/graphDiff.test.ts` | pure projection, grouping, coalescing, change IDs, locators, temporal resolution |
| `tests/graphRevisions.test.ts` | repository on `node:sqlite` |
| `tests/graphRevisionsMigration.test.ts` | 0001–0003 seeded → 0004 |
| `tests/graphDiffNonAdjacent.test.ts` | AC8 |
| `tests/graphDiffScale.test.ts` | AC9 |
| `tests/graphDiffApi.test.ts` | Hono app via `app.request(url, init, env)` |

The API tests use `tests/d1Shim.ts`, which implements `prepare/bind/first/all/batch` over `node:sqlite` with atomic batches and no interactive transactions, so `D1SqlDatabase` and the routing are exercised.

Every repository suite (`graphRevisions*`, `graphDiffNonAdjacent`, `graphDiffScale`) is parameterized over **both** `NodeSqliteDatabase` and `D1SqlDatabase(d1Shim)`. Fault-injection and barrier drivers wrap either one.

Existing `tests/attribution.test.ts`, `tests/import.test.ts` and `tests/sqlGraphRepository.test.ts` must stay green unmodified, except for additive assertions.

**Shared fixture Graph A** (`tests/fixtures/graphA.ts`):

- question Q (personal);
- hypothesis H (personal, `led_to` from Q);
- evidence E1 (external, anchored, `supports` H);
- frontier node R with status `parked`.

**Input B** (typed patch):

- `add_node` E2 (evidence, external, anchored);
- `add_edge` E2 `supports` H (depends on E2);
- `add_edge` Q `led_to` E1 (a new link **between existing nodes**);
- `update_node` H body/confidence;
- `set_status` R `parked → open` plus `set_frontier` R (reopen);
- `attach_source` on E1 (extra evidence for an existing claim, with proposition equivalence satisfied).

### 11.2 Mapping to issue #6 acceptance criteria (current body)

Each criterion below gives what must be true when it is done, and how that is verified.

**AC1 — Seed A; input B adds evidence + link to existing node, updates hypothesis, reopens frontier; preview shows exact semantic changes; accepted A unchanged before approval.**

Done when:

- `createPatchProposal(B)` stores `input_base = review_base = head(A)`.
- `pending` (state `current`) `totalSummary` equals exactly `{ nodesAdded: 1, edgesAdded: 2, linksBetweenExisting: 1, nodesChanged: 1, frontierReopened: 1, anchorsAdded: 1 }`, with field-level before/after for H and `changeId`s of the form `node:<H>@r<n>..d<P>.<k>`.
- `proposed` equals `pending`.
- `getGraph()`, `head`, the `graph_revisions` count and the anchor rows with `proposal_id IS NULL` all deep-equal their values before B.

Verified by:

- `pnpm test -- tests/graphRevisions.test.ts -t "AC1"`
- `pnpm test -- tests/graphDiffApi.test.ts -t "AC1"`
- smoke step AC1

**AC2 — Accept selected ops with dependency checks; exact committed state and A→B diff; stable IDs, attribution, anchors, rejected ops unchanged; reload and compare.**

Done when:

- Accepting `add_edge E2→H` without `add_node E2` → `422 DEPENDENCY_REQUIRED`.
- With `includeDependencies`, accepting {E2, E2→H, H update, attach E1} and rejecting {Q→E1} produces one revision `seq = head + 1`.
- The committed graph deep-equals the expected fixture. Entity and anchor IDs equal the draft IDs.
- `authorship`, `generationType`, `claimAttribution` and anchors are unchanged, and `approvedByHuman = true`.
- The rejected op has `status = rejected`, and its edge is absent from the accepted graph.
- `diff(A, head)` entries equal the `proposed` entries restricted to the accepted ops, with the same `entityKey`s.
- A **new repository instance on the same DB** (reload) returns an identical graph, revisions, diff and `changeId`s.

Verified by:

- `pnpm test -- tests/graphRevisions.test.ts -t "AC2"`
- `pnpm test -- tests/graphDiffApi.test.ts -t "AC2"`
- smoke step AC2

**AC3 — Identical reimport / no-op → no fabricated delta; extra evidence attached without duplicating the claim; a contradictory external claim never overwrites personal belief.**

Done when:

- **Identical reimport.** Re-importing the same content (structural extractor and agentaab fixture extractor) gives `no_change`, 0 ops, no new revision and no new `sources` row.
- **Equivalent claim from a new source.** A claim with the same type, normalized title and body, origin, speaker, confidence and status from a new source becomes exactly one `attach_source` op. After acceptance the node count is unchanged and the new anchor row exists.
- **Distinct claims stay separate.** None of the following become `attach_source`; each stays a separate `add_node` with `possibleDuplicateOf`:
  - same title with a **different body**;
  - same text with a **different speaker**;
  - same text with a **different origin**;
  - a claim differing **only in confidence**, including a `null` vs numeric case;
  - a claim differing **only in status**.

  Verify the draft retains the differing confidence or status and the accepted claim remains unchanged.
- **Contradictory external claim.** An external patch `update_node` on personal H → `422`. The adapter turns the same input into `add_node` (external) + a `contradicts` edge, and after acceptance H's title, body and `claimAttribution` are unchanged.

Verified by:

- `pnpm test -- tests/graphRevisions.test.ts -t "AC3"`
- `pnpm test -- tests/graphPatch.test.ts -t "dedupe"`
- `pnpm test -- tests/import.test.ts -t "no-op reimport"`
- smoke step AC3

**AC4 — Delete/merge/retype edge and remove node: diff keeps historical values, no orphan edges; visual-only moves/pins never count as knowledge.**

Done when, on both the patch path and the manual path:

- `remove_edge`, `update_edge` (retype), `merge_nodes` and `remove_node` produce entries with full `before` locators (title, domain, attribution, anchors, endpoints, position, context).
- SQL finds no edge and no anchor whose node is missing.
- Merge entries list the re-pointed edges and moved anchors.
- **Anchor lifecycle.** For a node with an attached anchor that is merged and then deleted, `graphAt(r)` at each intermediate revision returns the exact anchors and attribution for that revision.
- `PATCH /nodes/:id` with only `{x, y, pinned}` creates no revision and leaves `diff(prev, head)` empty.

Verified by:

- `pnpm test -- tests/graphDiff.test.ts`
- `pnpm test -- tests/graphRevisions.test.ts -t "AC4"`
- smoke step AC4

**AC5 — Two drafts on the same base, concurrent acceptance, retry, injected write failure: no lost updates, duplicate commits, partial apply or silent overwrite; conflict visible to the reviewer.**

Done when each scenario behaves as stated:

| Scenario | Expected |
| --- | --- |
| (a) Drafts P1 and P2 on the same base both update H; commit P1 | P2's `pending` becomes `conflicted`, with H in `blocked`. Accepting P2 → `409 STALE_CONFLICT`. After `refresh` and explicit re-accept, H reflects both reviewed changes in order, and P2's `input_base` is unchanged |
| (b) Non-overlapping P2 | `rebasable`, then commits with `rebased: true` |
| (c) Barrier driver interleaves two **accepts** of different proposals | exactly one revision; the other gets `HEAD_MOVED` |
| (d) Barrier: **accept vs reject** of the same op | exactly one review-log row; the other gets `REVIEW_CONFLICT`; final op status matches the winner |
| (e) Barrier: **reject vs reject** | one review-log row, one event |
| (f) Retry of accept **and** of reject-only with the same key | `replayed: true`; review-log, revision and event counts unchanged |
| (g) Same key, different body | `422` |
| (h) Fault driver throws at the N-th statement for every N, for accept and for reject-only | revision, change, review-log, op-status, entity, anchor and event row counts all unchanged; a later retry succeeds exactly once |
| (i) **Legacy endpoint, lost response.** `POST /api/proposals/:id/accept` with `{ nodeIds: [E2] }` (no key header) commits, and the driver discards the response. The caller retries the **unchanged** body. The same is done for body-less accept-all and for `discard` | the retry returns `200` with the same proposal view and `replayed: true`. Revision, review-log, op-status and event counts are unchanged, and there is no `409`. A different body naming E2 (`{ nodeIds: [E2, X] }`) → `409 ALREADY_DECIDED` |
| (j) Legacy accept that first fails with `409 STALE_CONFLICT`, then succeeds after refresh with the same body | the failed attempt wrote no review-log row. The second attempt commits once, and is not treated as a replay |
| (k) **Creation, lost response.** Drop the successful `POST /api/patches` response, edit or accept the proposal, then retry with the same key and body using a new repository instance | Replay returns the original `201` body and IDs with `Idempotency-Replayed: true`, even after head moves. The retry changes no source, proposal, draft, op, event, receipt, revision or cursor rows. Repeat with a `no_change` proposal |
| (l) **Creation, concurrent requests.** Barrier both requests after the same-key lookup misses | For identical bodies, both return the same `201` body and exactly one creation batch persists. With different bodies, one returns `201` and the other returns `422 IDEMPOTENCY_KEY_REUSED`, with no loser rows. A subsequent mismatched retry also returns `422`. The same body under a fresh key records a separate submission |
| (m) **Creation, injected failure.** Fail each statement in the atomic batch in turn, including the receipt insert, on an initialized workspace | No source, proposal, draft, op, event or receipt from the failed attempt survives. Accepted revisions and the cursor remain unchanged. The same key can then succeed once and replay |
| (n) **Keyed import and explore.** Replay each successful submission with the unchanged header and request, then change an input (or explore's node path) under that key | Same original status/body and IDs on replay, without another extractor call or write. Changed input returns `422 IDEMPOTENCY_KEY_REUSED`. Unkeyed callers continue to work |

Verified by:

- `pnpm test -- tests/graphRevisions.test.ts -t "AC5"`
- `pnpm test -- tests/graphDiffApi.test.ts -t "AC5"`

**AC6 — Compare each input to its recorded pre-input revision (drafts, partial acceptance, no-op) and the current graph to the persisted last-seen revision across reloads; migrated records keep data and cannot claim unsupported history.**

Done when:

- **Three inputs.**
  - B1 is partially accepted across two decision calls (r5, r7). Between them, a manual commit (r6) changes the **same entity** H.
  - B1 is then refreshed after another commit.
  - B2 is a draft only.
  - B3 is a no-op.
- **Per-input diffs.** For each input:
  - `inputBaseRevisionSeq` never changes through refresh, edit, decision or reload;
  - B2 shows only `proposed` and `pending`;
  - B3 is empty everywhere.
- **`proposed` is immutable (I10).** Snapshot B1's and B2's `proposed` responses (entries, `changeId`s, summary) and `inputPatchHash` right after creation. Then, in order:
  1. edit a pending `add_node`'s title and body;
  2. edit a pending `add_edge`'s endpoints;
  3. edit a pending `attach_source`'s anchor lines and quote;
  4. rewrite an `add_node` through the merge-candidate decision;
  5. partially accept;
  6. manually edit, and then delete, an accepted node that B1 added;
  7. refresh;
  8. decide the remaining operations to finish review;
  9. reload with a new repository instance.

  After **each** step, assert the exact ordered `changeId` list and byte-for-byte `proposed` response match the original snapshot. Check that each ID ends in `@r<inputBaseSeq>..d<proposalId>.original` and the recomputed `input_patch_hash` matches. While a pending entry still exists, assert that it shares the original `entityKey` and uses the current head and review-log sequence in its distinct ID. An SQL check also confirms that `original_payload` is unchanged for every op.
- **`committed` attributes only B1 (I11).**
  - (a) r5 sets `H.title` A→B, manual r6 sets `H.title` B→C, r7 sets `H.confidence`. B1 shows `title A→B` and `confidence`, never C. r6 appears only in `interleavedChanges` and `interleavedRevisionSeqs`.
  - (b) Variant where r6 reverts B→A: B1 still shows `title A→B`, and r6 appears in `supersededBy`.
  - (c) Variant where r7 also sets the title C→D: the title field has `composed: false` with segments `[A→B @r5, C→D @r7]`.
  - (d) In every variant, `segments[i].entries == diff(rᵢ − 1, rᵢ)`. No composed entry contains a field that only a foreign revision changed. Each composed entry's `revisionChangeIds` belong only to B1's revisions.
- **Cursor.** The cursor is not advanced by `GET /graph`, `GET /diff` (any filter or page), import, decisions, refresh or `GET /cursors/last_seen`. Only `ack` moves it, and moving backwards → `422`. `diff(last_seen, head)` is identical after reload.
- **Migration.** Seed 0001–0003 data (accepted nodes, an open proposal with drafts, an accepted proposal, events, node revisions), then apply 0004:
  - all rows are present;
  - the baseline has `seq 0` and `historyComplete: false`;
  - the open draft is reviewable with the same IDs and `inputBaseKind: "migrated_baseline"`;
  - the legacy accepted proposal returns `pre_revision_input`;
  - export contains the old and new sections.

Verified by:

- `pnpm test -- tests/graphRevisions.test.ts -t "AC6"`
- `pnpm test -- tests/graphRevisionsMigration.test.ts`
- `pnpm db:migrate:local`
- smoke step AC6

**AC7 — Automated repository/API tests on SQLite and D1-compatible transaction semantics; run test/typecheck/build/migration; include results in the PR.**

Done when:

- all of §11.1 passes;
- every repository suite runs on both drivers;
- the PR body contains the outputs of `pnpm typecheck`, `pnpm test`, `pnpm build`, `pnpm db:migrate:local` and the smoke script;
- real UI integration is deferred to #7.

Verified by the §11.1 commands.

**AC8 (additional criterion 1) — Compare non-adjacent revisions with add-then-remove, edit-then-revert, merges, cross-domain moves, deleted edges/nodes and edge-only changes; no double counts; historical endpoints and provenance remain resolvable.**

The fixture `tests/fixtures/timeline.ts` builds revisions r1–r14 over two domains (`Arbitrage`, `AI`):

| Revision | Change |
| --- | --- |
| r2 | add X |
| r3 | remove X |
| r4 | edit H.title |
| r5 | revert H.title |
| r6 | merge M1→M2 (with anchors and edges re-pointed) |
| r7 | move node D from `Arbitrage` to `AI` |
| r8 | delete edge e1 and node N (with anchor) |
| r9 | add an edge between two existing nodes only |
| r10 | retype edge e2 |
| r11 | merge P→Q (P has an anchor and an edge to K) |
| r12 | add node Y |
| r13 | merge Q→S and Y→S |
| r14 | delete S (its anchors, incl. P's re-pointed anchor, and incident edges, incl. P's re-pointed edge, are deleted) |

Done when:

- `diff(r1, r10)` has **exactly** one entry each for M1 (`merged`, `mergedInto = M2`), D (`changed`, `movedDomain`), e1 (`removed`), N (`removed`), N's anchor (`removed`), the r9 edge (`added`, `betweenExisting`), e2 (`changed`), and the re-pointed edges (`changed`, `endpointsChanged`).
- X and H produce **no entries**.
- The summary equals the entry counts, and no `entityKey` repeats.
- `diff(r1, r10) ≠` the sum of the adjacent diffs (asserted).
- Every removed or merged entry's `before` locator resolves its endpoints, domain, anchors and provenance as of r1. `GET /graph?revision=1` contains them; `head` does not.
- A domain filter for `Arbitrage` and for `AI` each includes D and the cross-domain edges, with identical `changeId`s.
- **Merge chain ending in deletion.** For `diff(r1, r14)`:
  - P is `merged` with `mergeChain = [P→Q @r11, Q→S @r13]`, `mergedInto = S`, and `mergeTerminal = { entityKey: node:S, presentAtTo: false, removedAtSeq: 14, entryChangeId: <S's entry> }`.
  - Q is `merged` with chain `[Q→S @r13]` and the same terminal.
  - S is `removed`.
  - Y has **no entry**, because it was absent at r1 and absent at r14 (net no-op).
  - P's edge to K and P's anchor are each `removed`. Their `before` locators show P as endpoint or `nodeId` as of r1, and their `transitions` show the `cause.mergedInto` hops. They are listed in P's `repointedEdgeChangeIds` / `movedAnchorChangeIds`.
  - `mergeTerminal.locator` resolves S's title, domain, provenance and anchors as of r13. `GET /graph?revision=13` contains S with P's re-pointed anchor; `GET /graph?revision=14` does not.
  - No `entityKey` repeats, and the summary counts P and Q in `nodesMerged` and S in `nodesRemoved`.
  - For contrast, `diff(r1, r13)` gives P and Q `merged` with `mergeTerminal.presentAtTo = true`, and S `changed`.
- **Temporal (extension P1):**
  - week, month and custom ranges resolve to the documented half-open boundaries;
  - same-timestamp revisions tie-break by `seq`;
  - an empty interval gives `empty: true`;
  - a pre-baseline time on a migrated DB gives `available: false, reason: "pre_migration_history"`;
  - on a fresh DB it resolves to seq 0.

Verified by:

- `pnpm test -- tests/graphDiffNonAdjacent.test.ts`
- `pnpm test -- tests/graphDiff.test.ts -t "temporal"`
- `pnpm test -- tests/graphDiffApi.test.ts -t "AC8"`
- smoke step AC8

**AC9 (additional criterion 2) — A persisted graph of at least 1,000 nodes with multiple domains and deep branches; diff completeness and identity independent of viewport and filters; no hidden changes dropped.**

The deterministic generator `tests/fixtures/largeGraph.ts` (seeded) creates **1,200 nodes, 6 domains, branches ≥ 12 deep, cross-domain edges and cycles**. They are persisted through one accepted patch, which exercises chunked D1-safe statements. The generator then applies 15 revisions containing a known set of 80 changes: some in collapsed subtrees, some at offscreen positions (|x|, |y| > 10⁵), some cross-domain, and some edge-only.

Done when:

- the full `diff` entry set **equals** the expected set exactly: same `changeId`s, and counts equal to the expected summary;
- the result is identical across repeated calls and after reload;
- paging with `limit = 25` concatenates to the same set;
- every domain filter returns a subset with identical `changeId`s and an unchanged `totalSummary`;
- moving or pinning 500 nodes in between (the layout-only path) leaves revision, entries and IDs unchanged and does not move the cursor;
- the full diff completes within the default 5 s Vitest timeout on both drivers (timing recorded in the PR).

Verified by:

- `pnpm test -- tests/graphDiffScale.test.ts`
- `pnpm test -- tests/graphDiffApi.test.ts -t "AC9"`

Each test is named with its AC prefix (for example `describe("AC5: concurrency, idempotency and fault injection", …)`) so `-t "ACn"` selects it.

## 12. Authorization Limits

- **No production deployment and no remote D1 migration** (`pnpm deploy` and `pnpm db:migrate:remote` are not authorized). Verification is local only.
- **No agentaab capability publishing and no paid/live LLM calls.** Agentaab paths use the existing deterministic fixtures, and AI calls stay behind agentaab.
- **No changes to `.github/workflows`**, no UI redesign (#7/#8), and no extractor contract changes (#9).
