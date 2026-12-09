# Spec & TD: Attribution Completion — Correction, Filters, Batch Origins & Perspective-Safe Merge (#3 gaps)

- **Issue:** [jerryleooo/explorer#3](https://github.com/jerryleooo/explorer/issues/3)
- **Gap audit:** [#3 comment 7519849182](https://github.com/jerryleooo/explorer/issues/3#issuecomment-7519849182) (main @ `9c38d80`)
- **Builds on:** [`docs/spec-source-claim-attribution.md`](./spec-source-claim-attribution.md) (Slice 1, PR #4 / implemented in PR #5). Every Slice 1 invariant stays in force.
- **Depends on:** [`docs/spec-versioned-graph-diff.md`](./spec-versioned-graph-diff.md) (#6, implementation PR #14) for slices S3 and S4 only.
- **Coordinates with:** #8 (canvas cues), #9 (conversation ingestion), #16 (open format, import/export), #20 (retrieval filters). This document sets constraints for them. It does not take on their scope.

## 1. Goal and Boundary

Slice 1 delivered source classification, claim-level attribution through both extractors, acceptance and merge non-erasure, export and read-only Inspector rows. The audit found four gaps blocking #3:

| Gap | #3 requirement | Today |
| --- | --- | --- |
| **G1** Correction | "Correct attribution … at source and node level without rewriting source text; changes should be auditable". Also "optional author/publisher, URL and publication date" | `NodePatch` has no `claimAttribution`, and `PATCH /api/nodes/:id` silently ignores it (HTTP 200, unchanged). `PATCH /api/sources/:id` returns 404. There are no source detail fields, and `node_revisions.content` omits attribution |
| **G2** Filters | "Source/node attribution … can be used as a filter without cluttering the default map" | No attribution filter on the map, sidebar or search |
| **G3** Batch origins | "Support per-document overrides for batch import" | Every file dropped together gets the one panel origin |
| **G4** Distinct conflicting claims | "merge nodes without losing … distinct conflicting claims". "When a user synthesizes or endorses an external idea, record a separate stance/claim" | A merge across perspectives silently collapses two claims into one `mixed` node. There is no guided way to make a personal version of an external or AI claim |

**Already covered elsewhere (not redesigned here):**
- Attribution in revision history and every anchor kept after a merge (`node_source_anchors` with per-anchor claim attribution) come from #6 §3.2/§5.1 (PR #14).
- Edge and frontier provenance is already met through the shared `Attribution` type (`src/domain/types.ts:76-124`).
- Publishing the updated agentaab capability and running real hosted AI verification still need a production environment, which is not authorized yet. See §9.

**Non-goals:** AI-suggested source classification, which the issue makes optional ("may"); stance or argument tracking beyond "make my own version"; canvas badges (#8); server-side retrieval (#20); new storage architecture; canvas or sidebar redesign.

## 2. Slices, Dependency Order & Migration

| Slice | Gap | Depends on | D1 migration | Can start |
| --- | --- | --- | --- | --- |
| **S1** Per-document origin in batch import | G3 | none | **No** | immediately |
| **S2** Perspective filters + legend | G2 | none | **No** | immediately (parallel with S1) |
| **S3** Auditable correction + source details | G1 | **#6 merged (PR #14, migration `0004`)** | **Yes**, the next free number after `0004` (landed as `0006_attribution_corrections.sql`) | after PR #14 merges |
| **S4** Perspective-safe merge + "Make my own version" | G4 | S3 (`claim_basis`, correction UI) and #6 (merge candidates as pending ops, I2) | No (reuses S3 columns) | after S3 |

S1 and S2 are client-side and fit in one implementation PR or two. S3 and S4 may share one PR. Every slice keeps `pnpm typecheck`, `pnpm test` and `pnpm build` green and leaves existing tests unmodified except for additive assertions.

If another migration lands between `0004` and S3, S3 takes the next free number. It must apply after `0004` because S3 writes #6 manual revisions.

## 3. S1 — Per-Document Origin for Batch Import (G3)

`web/components/ImportPanel.tsx` only. No API change: each `POST /api/imports` already carries its own `origin`.

- **One file or pasted text:** unchanged. It uses the panel's `Source origin` select, which defaults to `Unspecified (unknown)`.
- **Two or more readable files** (picker or drop): files are staged instead of imported straight away. A compact list shows one row per file, with name, guessed kind and an origin `<select aria-label="Source origin for <name>">` that starts at the panel default. It also has an "Apply to all" control, and **Import N files** / **Cancel** buttons.
- Import runs sequentially as today. Each request sends that row's origin. Progress text stays as it is.
- **On failure:** files already imported stay imported (current behavior). The notice names the failed file and keeps its row staged for a retry with the same origin. Nothing is imported twice.
- No automatic origin guess. Even a `conversation`-kind file stays `unknown` until the user picks, matching #9's composer rule.

## 4. S2 — Perspective Filters + Legend (G2)

### 4.1 Shared semantics (`src/domain/attribution.ts`)

```ts
export const PERSPECTIVE_BUCKETS = ["personal", "external", "ai", "other"] as const; // other = mixed | unknown
export type PerspectiveBucket = (typeof PERSPECTIVE_BUCKETS)[number];
export function perspectiveBucket(a: ClaimAttribution): PerspectiveBucket;
export function sourcePerspectiveBucket(o: SourceOrigin): PerspectiveBucket; // personal|external → same; mixed|unknown → other
export function matchesPerspective(a: ClaimAttribution, filter: ReadonlySet<PerspectiveBucket> | null): boolean; // null = no filter
```

Labels: `My thinking`, `External perspectives`, `AI suggestions`, `Mixed / unknown`. These are pure functions. #8 (canvas cues) and #20 (server-side retrieval filters) **must** use the same bucket semantics so one filter means the same thing everywhere.

### 4.2 Map (`web/pages/GraphPage.tsx`, `web/components/MapSidebar.tsx`)

- **Default:** no filter. The map renders exactly as today, with no per-node badges.
- **Sidebar:** a new **Perspective** group next to the existing "Only frontiers" toggle. It has four toggle buttons (`aria-pressed`, text labels with counts scoped to the current domain), a one-line legend explaining each bucket, and **Show all**. Selecting buckets combines them with OR.
- **Visibility:** the filter is applied in the existing `visible` memo after domain, focus and frontier, following the `onlyFrontiers` pattern. The selected node always stays visible. Edges with a hidden endpoint are hidden, as today. Node positions never change, and filtering creates no revision (view state only, #6 I-rules and #8).
- **Status line:** when a filter is active, the existing "`N nodes · M frontiers`" line becomes "`Showing N of T nodes · Perspective: External, AI · Show all`". That makes clear the filter hides nodes and deletes nothing.
- **URL state:** `?perspective=external,ai` (unknown values ignored) keeps the filter across reload and sharing. Nothing is persisted on the server.
- **Sidebar sources list:** each source row shows its origin label in muted text. When a filter is active, the list shows sources whose `sourcePerspectiveBucket` is selected.

### 4.3 Search (`web/components/SearchBox.tsx`)

- Each result shows its perspective label as text.
- When a filter is active, results follow it, and a trailing row "`K more outside the current perspective filter`" clears the filter on click.

## 5. S3 — Auditable Correction + Source Details (G1)

### 5.1 Migration (`migrations/0006_attribution_corrections.sql` as merged; designed as "next after `0004`")

```sql
ALTER TABLE sources ADD COLUMN author TEXT;
ALTER TABLE sources ADD COLUMN publisher TEXT;
ALTER TABLE sources ADD COLUMN original_url TEXT;
ALTER TABLE sources ADD COLUMN published_at TEXT;
-- How a node's claim attribution was determined; decides what a source reclassification may re-derive.
ALTER TABLE nodes ADD COLUMN claim_basis TEXT NOT NULL DEFAULT 'legacy';
-- Only provably structural (HeuristicExtractor) rows become 'source'; everything else stays 'legacy'.
UPDATE nodes SET claim_basis = 'source'
  WHERE json_extract(provenance, '$.generationType') = 'import'
    AND json_extract(provenance, '$.sourceId') IS NOT NULL
    AND authorship = 'human'
    AND COALESCE(json_extract(provenance, '$.mergedCount'), 0) = 0
    AND (claim_evidence IN ('Inherited from personal source', 'Inherited from external source',
                            'Quoted line in external source', 'Unattributed blockquote')
         OR (claim_origin = 'unknown' AND claim_evidence IS NULL));
UPDATE nodes SET claim_basis = 'merge' WHERE COALESCE(json_extract(provenance, '$.mergedCount'), 0) > 0;

-- Source metadata audit trail and per-source compare-and-swap slot (see §5.2).
ALTER TABLE sources ADD COLUMN metadata_seq INTEGER NOT NULL DEFAULT 0;
CREATE TABLE source_metadata_changes (
  workspace_id TEXT NOT NULL,
  source_id TEXT NOT NULL REFERENCES sources (id),
  seq INTEGER NOT NULL,                -- = sources.metadata_seq read + 1; unique slot aborts a lost race
  before TEXT NOT NULL,                -- JSON {origin, author, publisher, originalUrl, publishedAt}
  after TEXT NOT NULL,
  reason TEXT,
  graph_revision_seq INTEGER,          -- the #6 manual revision written in the same batch, if any
  head_at_write INTEGER NOT NULL,      -- #6 head read before this batch (for snapshot-at-revision reads, §7)
  head_asserted INTEGER NOT NULL,      -- atomic head barrier: the insert supplies NULL (and fails) if head moved (§5.2)
  created_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, source_id, seq)
);
```

- SQLite and D1 common subset only: additive, nullable or defaulted columns.
- **Writer proof, not string match alone.** A row becomes `source` only when the writer is provably the structural importer: `generationType = 'import'` with a `sourceId`, human authorship and no merge. Evidence must also be one of the four strings Slice 1 `HeuristicExtractor` emits when there is no speaker cue (`src/import/heuristicExtractor.ts:191-205`), or `unknown` with null evidence (unknown fallback, or a pre-`0003` structural row).
  - Agentaab rows (`ai_extracted` / `ai_generated`) are never `source`, even when the model returned an identical evidence string. Model evidence is free text.
  - Manual rows (`generationType = 'human'`) are never `source`, including manual `unknown`/null rows.
  - Pre-`0003` agentaab rows stay `legacy`.
- The implementation adds a test that fails if those evidence strings drift without this backfill being updated.
- Every other existing row stays `legacy` and is never re-derived.
- **Source metadata baseline:** existing sources start at `metadata_seq = 0` with no `source_metadata_changes` row. Their current values are their baseline.

**`ClaimBasis`** = `"source" | "content" | "model" | "generated" | "human" | "merge" | "legacy"`. It is added to `ClaimAttribution` as `basis` (API, export, #6 node snapshots). It is assigned at write time:

| Writer | basis |
| --- | --- |
| Heuristic line with no speaker cue: inherited, quoted-in-external, unattributed blockquote, or unknown fallback | `source` |
| Heuristic line with a speaker cue, including the conflicting `> Me:` case | `content` |
| Agentaab node with a recognized `claimOrigin` | `model` |
| Agentaab node without `claimOrigin` (legacy output fallback) | `model` (the source-origin rule does not apply to model output, so it is never re-derived) |
| `ai_generated` (explore-next, unanchored follow-ups), after the sanitize guard | `generated` |
| `POST /api/nodes` manual create, or a node correction (§5.3) | `human` |
| `mergeNodes` result | `merge` |

### 5.2 Source correction: `PATCH /api/sources/:id`

Request (all fields optional, at least one required):

```ts
{ origin?: SourceOrigin; author?: string | null; publisher?: string | null; originalUrl?: string | null;
  publishedAt?: string | null; reapplyToNodes?: boolean; reason?: string; dryRun?: boolean }
```

**Validation** (`worker/validation.ts`; `400 ValidationError`):
- `origin` must be one of the enum values.
- `author` and `publisher` are trimmed, at most 200 characters, and an empty value becomes `null`.
- `originalUrl` is at most 2048 characters and must be `http:` or `https:`. It is **stored only and never fetched**, and rendered with `rel="noopener noreferrer"`.
- `publishedAt` must match `YYYY`, `YYYY-MM` or `YYYY-MM-DD` and be a valid calendar date.
- `reason` is at most 280 characters.

An unknown ID, or a source in another workspace, returns `404`. Source `content`, `kind` and `name` are not patchable, so source text is never rewritten.

**Reapply set** (only when `reapplyToNodes: true` and `origin` changes): accepted nodes whose `provenance.sourceId` is this source, with `claim_basis = 'source'` and `generationType = 'import'`. Each one is re-derived as:

```
deriveFromSourceOrigin(newOrigin, quoted = isQuotedLine(firstLine(anchor.quote)))
```

- **Shared parsing.** `isQuotedLine(raw)` is extracted from the structural splitter (`src/import/heuristicExtractor.ts:69-73`: trim, strip one list marker `-`/`*`/`+`/`1.`, then test `>`). `deriveFromSourceOrigin` is extracted from `resolveLineAttribution`'s no-speaker branch. The importer and the reapply both call these same functions, so `- > Evidence: …` counts as quoted in both. A node with no anchor is treated as not quoted.
- **Semantic no-op.** When the derived `{origin, speaker}` equals the node's current value, the node is **not written**. Its evidence is kept and it is not listed in `updatedNodeIds`.
- **Changed nodes.** `speaker` is kept, `basis` stays `source`, and evidence is the derived string plus `"; source reclassified by you"`.
- Nodes with any other basis are **never** changed. They are counted in the response under `skipped`.

**Open proposals:** draft nodes from this source are not rewritten. Their proposal shows "Source reclassified after extraction", and the user can discard and re-import. This keeps #6 I10 (an immutable input patch).

**Concurrency and auditing.** This follows #6 §4.4: guards are unique-slot inserts, so a lost race aborts the whole `db.batch()`.

1. **Read phase.** Read the source row (including `metadata_seq`), #6 `head`, and the reapply candidates with their current `claim_basis` and attribution. Compute the new source values and the node changes in memory.
2. **Expected state.** The request may carry `expected: { metadataSeq: number; headSeq?: number }`, which a dry run returns.
   - If `metadataSeq` differs from the read, return `409 STALE_SOURCE` with a fresh dry-run body.
   - If `reapplyToNodes` is true and `headSeq` differs from the read head, return `409 STALE_HEAD` with a fresh dry-run body.
   - So when the state has drifted since the dry run, the user is shown the new count instead of a silently different change.
   - Without `expected`, the server's own read is the expected state, and the slots below still guard it.
3. **Single batch.**
   - **First statement:** the `source_metadata_changes` insert with `seq = metadataSeq + 1` (source CAS slot). It carries before/after, `reason`, `graph_revision_seq` and `head_at_write = head`.
     - When `reapplyToNodes` is true, **even if zero nodes change**, `head_asserted` is supplied as `(SELECT CASE WHEN COALESCE(MAX(seq), 0) = :head THEN 1 END FROM graph_revisions WHERE workspace_id = :ws)`.
     - If anything committed after the read (for example, a draft with `source`-basis nodes from this source was accepted), the subquery yields `NULL`. The `NOT NULL` constraint then fails the statement, and the whole batch rolls back. This is an atomic head barrier that works without a #6 revision, in the SQLite/D1 common subset. It runs before this batch's own `graph_revisions` insert, so it compares against the head that was read.
     - Without reapply, `head_asserted` is the constant `1`, because metadata alone does not depend on graph state.
   - `UPDATE sources SET …, metadata_seq = metadataSeq + 1 WHERE id = ? AND metadata_seq = ?`.
   - When the node changes are non-empty: the #6 `graph_revisions` insert with `seq = head + 1` (#6 commit CAS). Any concurrent node correction, reapply or proposal commit advances head, so it aborts this batch and the stale reapply set is never written.
   - The node updates. Each is also guarded in SQL with `WHERE id = ? AND claim_basis = 'source' AND claim_origin = ? AND claim_speaker IS ?` (defence in depth).
   - The matching `graph_revision_changes` rows. They come from the same in-memory computation, so each history row corresponds to an actual write.
   - One `session_events` `updated` event with `entityType: "source"` (`EntityType` gains `"source"`), plus one `updated` node event per changed node.
4. **Retry.** On a slot conflict or a failed head barrier, the server re-reads and returns `409 STALE_SOURCE` or `409 STALE_HEAD` with a fresh dry-run body. It never retries the write on its own.

A metadata-only change (details, or origin without reapply) writes the source slot, the `sources` update, the `source_metadata_changes` row (`graph_revision_seq = null`) and the event. It writes no #6 revision. Authorship, generation type, approval and anchors never change. A request that changes nothing writes nothing.

**Response:** `{ source, updatedNodeIds: string[], skipped: { content, model, generated, human, merge, legacy, unchanged }, expected: { metadataSeq, headSeq } }`. `unchanged` counts the semantic no-ops. With `dryRun: true` the same shape comes back and nothing is written. The UI uses it to show "Also update N nodes whose perspective came only from this source's classification (M others keep their own attribution)", and sends `expected` back with the real request.

`GET /api/sources/:id/history` returns the `source_metadata_changes` rows in order.

### 5.3 Node correction: `PATCH /api/nodes/:id`

- `parseNodePatch` accepts `claimAttribution: { origin, speaker?, evidence? }` and `attributionReason?: string` (at most 280 characters). An unknown origin returns `400`.
- **Guard (`422 ATTRIBUTION_NOT_ALLOWED`):** `origin: "personal"` on a node with `generationType: "ai_generated"`. AI-invented ideas cannot become the user's existing knowledge (#3). The error tells the client to use "Make my own version" (§6.2). Correcting an `ai_extracted` node to any origin is allowed, because that fixes an extraction error about text that exists in the source. The guard is the shared invariant in §5.3.1, not a check local to this endpoint.
- **Concurrency:** the correction is a #6 manual revision and uses the #6 commit CAS. It may carry `expectedAttribution` (the value the user saw). A mismatch returns `409 STALE_ATTRIBUTION` with the current value.
- **Effect:** `claim_basis = 'human'`. Evidence becomes `"Corrected by you"` plus `": <reason>"` when given, unless the request supplies its own evidence. Speaker and evidence are bounded by the existing sanitize limits.
  - `authorship`, `generationType`, `approvedByHuman`, `provenance` and anchors are unchanged. Correcting attribution is not editing content, so `ai` does not become `mixed`.
- **Audit:**
  - the existing `updated` event (before/after);
  - a #6 `manual` revision with `claimAttribution` change rows;
  - `contentOf` (`src/storage/sqlGraphRepository.ts`) additively includes `claimAttribution`, so `GET /api/nodes/:id/revisions` shows attribution history too.
- **#6 anchor rows** (`node_source_anchors.claim_*`) are the as-extracted record and are never rewritten by a correction.
- A no-op correction (same values) writes nothing.

#### 5.3.1 Shared invariant: AI-generated claims are never personal

`assertAttributionAllowed(node: { generationType }, attribution)` in `src/domain/attribution.ts` throws `ATTRIBUTION_NOT_ALLOWED` when `generationType === "ai_generated"` and `origin === "personal"`. It is the single server-side rule. Every path that can create or change a node's `claimAttribution` calls it:

| Path | Behavior on violation |
| --- | --- |
| Extractor output (`sanitizeExtraction` → `sanitizeClaimAttribution`) | Coerced to `ai`, as in Slice 1. Extractor output is untrusted model text, not a request to label something personal |
| `POST /api/nodes` (manual create is `generationType: human`, so it can never trigger) and `PATCH /api/nodes/:id` (§5.3) | `422`, nothing written |
| Source reapply (§5.2) | Cannot trigger: only `generationType = 'import'` nodes are in the set |
| #6 patch ops carrying attribution (`add_node` snapshot, `update_node.set.claimAttribution`, `attach_source.claimAttribution`) from `POST /api/patches`, review op edits, or any other producer | Checked by #6 §4.2 validation at creation, on edit, on refresh and again at commit. Creation and edit return `422` with a per-op reason, and the op is never stored as `pending`. At commit the same check runs inside `applyPatch`, so the preview (same function) shows the op as invalid and the commit returns `422` with nothing written |
| `mergeNodes` / `merge_nodes` | Cannot produce `personal` on an `ai_generated` survivor. Distinct origins yield `mixed` (Slice 1 rule); the invariant is still asserted on the result |
| #16 archive restore and snapshot import | The **current** state of every restored node must satisfy the invariant, otherwise the archive is rejected with a validation error naming the nodes. It is never silently coerced. Historical change rows and events are restored verbatim as records of the past and are not re-validated. They are history, not a new mutation |

### 5.4 UI

- **Inspector Perspective row:** a **Correct** link opens an inline form with an origin select (`personal` disabled with an explanatory tooltip for `ai_generated` nodes), a speaker field, an optional reason, and Save / Cancel. When `basis` is `human` and the primary anchor's attribution (#6 anchors) differs, the row adds "Originally extracted as: External · Analyst (SemiAnalysis)".
- **Source details:**
  - The Inspector shows the source's author, publisher, URL and published date (when set) under Source origin.
  - `SourcePage` gets **Edit source details**: origin select, author, publisher, URL and date. The reapply checkbox (default off) appears with its dry-run count when the origin changes.
- Labels reuse `SOURCE_ORIGIN_LABEL` / `CLAIM_ORIGIN_LABEL`.

### 5.5 Export

`GET /api/export` (`version: 1`) adds `sources[].author/publisher/originalUrl/publishedAt` and `nodes[].claimAttribution.basis`. Correction history is already exported through `events` and #6 revisions.

## 6. S4 — Perspective-Safe Merge & "Make My Own Version" (G4)

### 6.1 Merge guard

`attributionConflict(a, b)` (in `src/domain/attribution.ts`) is true when both origins are not `unknown` and either:
- the origins differ (e.g. `external` vs `personal`, `ai` vs `personal`); or
- both are `external` with distinct non-null speakers.

`mixed` against anything other than `mixed` counts as different.

- **Confirmation is bound to a specific pair and to what the user saw:**

  ```ts
  interface MergeConflictConfirmation {
    fromId: string; intoId: string;
    opId?: string;                          // required on #6 decision requests
    from: { origin: ClaimOrigin; speaker: string | null };
    into: { origin: ClaimOrigin; speaker: string | null };
  }
  ```

  **Ordered, per-op evaluation.** The check runs **inside** `applyPatch` (#6 §4.4 step 5), which applies the selected ops in their dependency order to the in-memory accepted subgraph.
  - Immediately before each `merge_nodes` op is applied, `attributionConflict` is computed from the **simulated state at that point**, i.e. after every earlier op in the same request.
  - The same holds for manual merges, which are single-op, and for any `update_node` that changes `claimAttribution` before a later merge in the same request.
  - A conflicting pair passes only if there is a confirmation with the same `fromId`/`intoId` (and `opId`), and its `from`/`into` equal the attributions in that **pre-op simulated state**.
  - **Chains.** If an earlier op in the same request changed either side's attribution (e.g. external A merged into personal B, so B becomes `mixed`, then B → personal C), the pre-op state differs from what the review UI showed. The later pair then fails with `reason: "chained"`, and the 409 body returns the simulated pre-op attributions. To proceed, the user either confirms with those values, or accepts the ops in separate requests (each later request reads the new head).
  - Because preview and commit both use `applyPatch` (#6), the preview shows the same per-op conflicts.
  - If any conflicting pair has no matching confirmation, or its confirmed attributions are stale, the whole request returns `409 ATTRIBUTION_CONFLICT { pairs: [{ fromId, intoId, opId?, from, into, reason: "unconfirmed" | "stale" | "chained" }] }` (`from`/`into` are the pre-op simulated values). Nothing is written, including other ops selected in the same request.
  - Confirmations for pairs that do not conflict (or are not in the request) are ignored.
  - Merges without a conflict are unchanged, so existing tests stay green. The result follows Slice 1's `mergeClaimAttribution` with `basis: "merge"`.
- **Entry points, all through the same check:**
  - **Manual merge of accepted nodes** (`POST /api/nodes/:id/merge`): body `{ intoId, confirm?: MergeConflictConfirmation }`. It is a #6 manual revision and keeps the #6 commit CAS.
  - **#6 decisions** (`POST /api/proposals/:id/decisions`): `confirmMergeConflicts?: MergeConflictConfirmation[]`, each with `opId`. The check runs inside `applyPatch` (step 5), after #6's staleness and conflict checks (step 4) and before the batch is built (step 6). A mixed selection with any unconfirmed or stale conflicting `merge_nodes` op fails as a whole.
  - **Import merge candidates** (`POST /api/proposals/:id/merge-candidates`). These are **not** `merge_nodes` ops. Under #6 a candidate is advisory metadata on a draft `add_node` (#6 §4.1), and PR #14's `planMergeCandidate` resolves it as a **review edit** under the review CAS. `decision: "merge"` rewrites the `add_node` op into a pending `attach_source` op on the existing node and re-points the draft edges. `decision: "keep"` only drops the candidate. S4 guards both, as follows:
    - **"merge" (review edit).** `planMergeCandidate` computes `attributionConflict(draftNode.claimAttribution, existing.claimAttribution)` against the head it reads.
      - If they conflict, the request must carry `confirm: MergeConflictConfirmation` (`fromId = proposedNodeId`, `intoId = existingNodeId`, the two attributions as shown). Otherwise it returns `409 ATTRIBUTION_CONFLICT` and the review edit writes nothing.
      - A matching confirmation is stored on the rewritten op's `decision.attributionConfirmation` (alongside the existing `editedFrom`), in the same review-CAS batch.
    - **Commit of that `attach_source` op.** `applyPatch` runs the same ordered per-op check for every `attach_source`. It compares the op's `claimAttribution` with the target node's **pre-op simulated** attribution.
      - If they conflict, the op needs a `decision.attributionConfirmation` equal to the pre-op values. Otherwise the whole decision fails with `409 ATTRIBUTION_CONFLICT` (`unconfirmed` / `stale` / `chained`).
      - **Recovery when the target changes after the rewrite** (e.g. the existing node is corrected or merged). This follows #6's existing order and adds no shortcut:
        1. **First accept → `409 STALE_CONFLICT`.** The correction advanced head and touched the op's target, so #6 step 4 rejects the decision before step 5 (the attribution check) runs. Nothing is written. The original candidate no longer exists, because the rewrite removed it, so it cannot be re-sent.
        2. **`POST /api/proposals/:id/refresh`** (review CAS). The surviving `attach_source` op becomes `conflict`, carrying #6's `{ entityType, entityId, changedInSeq, before, after }`.
           - In the same refresh batch, S4 **clears** `decision.attributionConfirmation` on every `attach_source` / `merge_nodes` op whose target or source node attribution changed in `(review_base, head]`. The cleared values move into `decision.attributionConfirmationHistory[]`, which keeps them for audit.
           - A confirmation can therefore never authorize a different attribution pair than the one it was given for.
        3. **Explicit re-selection with re-confirmation.** `POST /api/proposals/:id/decisions` names the op (#6's explicit re-selection after refresh) and supplies `confirmMergeConflicts: [{ opId, fromId: proposedNodeId, intoId: existingNodeId, from: <anchor attribution>, into: <target's current attribution> }]`.
           - Step 4 passes, because the review base is now head.
           - Step 5 checks the confirmation against the pre-op simulated attribution. A stale or old confirmation fails with `409 ATTRIBUTION_CONFLICT (stale)`, and a missing one with `(unconfirmed)`.
        4. **Commit.** The anchor row is written with the op's original `claimAttribution`, unchanged by refresh or confirmation. The target node's `claimAttribution` is unchanged.
      - The UI walks this path: a "Changed since review — refresh" banner, then the op shown with the new target perspective and an **Attach anyway** confirmation, then accept.
      - Producer-created `attach_source` ops never conflict, because #6 §4.1 attaches only on the same origin and speaker. So the check only bites on candidate rewrites and typed patches.
    - **What "merge" means for attribution here.** The existing node's `claimAttribution` is unchanged. The draft claim survives as an anchor whose own claim attribution says `external · Analyst …` (a #6 anchor row). Inspector therefore lists it under "Attached evidence with a different perspective". That is why the confirmation dialog for this path says "attach as evidence with a different perspective", not "merge into Mixed".
    - **"keep" (review edit).** It is recorded under the review CAS. The returned and stored `proposal_review_log.result` is `{ decision: "keep", proposedNodeId, existingNodeId, proposedAttribution, existingAttribution }` (an additive change to PR #14's `{ decision }` result). This row is the durable, recoverable Keep separate record. The draft `add_node` op stays pending, and the draft node keeps its ID when accepted.
- **Proposal merge candidates (`web/pages/ProposalPage.tsx`):**
  - A conflicting candidate shows "Different perspectives: External · Analyst (SemiAnalysis) vs My thinking".
  - Its primary action is **Keep separate** (`decision: "keep"`, recorded as above).
  - **Attach anyway** asks for confirmation, stating that the claim will be attached to the existing node as evidence with a different perspective, that the existing node's perspective is unchanged, and that the original stays in history. It sends `decision: "merge"` with the confirmation shown.
  - Typed `merge_nodes` ops (e.g. from `POST /api/patches`) use the `MergeConflictConfirmation` flow above, with the label "Merge anyway (result: Mixed)".
  - **Link as…** (`contradicts` / `supports` / `similar_to`) only ever connects **two accepted nodes**, as a manual `POST /api/edges` (a #6 manual revision with commit CAS). It never creates a cross-proposal dependency on a draft node, which #6 does not support: an unaccepted endpoint must be created by an op in the same proposal (`src/domain/patch.ts` endpoint validation in PR #14).
    - **Candidate where the proposed node is still a draft:** the candidate offers only **Keep separate** and **Attach anyway**. Link as is not offered on it.
    - **After Keep separate:** once the draft node is accepted, Inspector on either node shows "Kept separate from ⟨other⟩ — Link as…". The offer is derived from `proposal_review_log` rows whose `result.decision = "keep"` and whose two node IDs are both accepted now. It disappears if either node is deleted or merged, or if the proposal is discarded (the draft never becomes accepted). The same derivation applies to rejected typed `merge_nodes` ops.
    - **Retry and idempotency:** Link as is one manual edge creation. A failed call changes nothing and can simply be retried. An existing edge of the same type between the pair is reported, not duplicated. If the draft is discarded, nothing is offered.
- **Inspector manual merge:** shows the same confirmation when the target conflicts.
- No path auto-merges across perspectives. This matches #6 §4.1, where duplicate normalization already requires the same origin and speaker.

### 6.2 "Make my own version"

- **Inspector action** on nodes whose origin is `external`, `ai`, `mixed` or `unknown`. It opens the existing create-node flow prefilled with the original's type and title, which the user can edit.
- **On save:** `POST /api/nodes` with `claimAttribution: { origin: "personal" }` (basis `human`) and `parent: { nodeId: original, edgeType: "derived_from" }`, so the new node sits beneath the original. The original node's attribution, anchors and status are untouched.
- This is the issue's "separate stance/claim … preserve external evidence" for the MVP. Richer stance tracking stays deferred.

## 7. Constraints on In-Flight Work (no scope transfer)

- **#6 / PR #14:** no change to its scope.
  - S3 relies on manual revisions carrying `claimAttribution`, which is already in #6 §5.1.
  - `claimAttribution.basis` travels inside node snapshots as part of `claimAttribution`. It is not a separate change type.
  - S4's confirmation check runs per op inside #6 `applyPatch` (decision protocol step 5, after the step 4 staleness checks) for `merge_nodes`. The §5.3.1 invariant runs in #6 §4.2 validation and in `applyPatch`.
  - S3 reuses the #6 commit CAS for node writes and adds its own source CAS slot (`source_metadata_changes`).
- **#9 conversation ingestion:**
  - Conversation-produced nodes **must** set `basis` per §5.1 (speaker-turn cue → `content`, per-occurrence source origin only → `source`, model claim → `model`, `ai_generated` → `generated`).
  - #9 producers never emit attribution corrections or `merge_nodes`, which #9 already forbids. Reclassification stays human-only through §5.2/§5.3.
  - A reapply on a conversation source touches only `source`-basis nodes.
  - #9's composer keeps its own per-attachment origin. S1 covers only the standalone `ImportPanel`, using the same labels and the same `unknown` default.
- **#16 open format / import-export:**
  - **Field coverage (Snapshot and Archive):** a Graph Snapshot at revision `r` carries each node's `claimAttribution` including `basis` as of `r` (from #6 node snapshots).
  - **Source metadata in a Snapshot (fixed per revision, never drifting):** source metadata state at revision `r` is the baseline plus every `source_metadata_changes` row with `graph_revision_seq <= r`, or with `graph_revision_seq IS NULL AND head_at_write < r`. Applying them in `seq` order gives the state at the moment revision `r` was committed.
    - A metadata-only change written while head is `h` therefore first appears at `h + 1`. Later writes at the same head never change an existing historical Snapshot.
    - **Which semantics applies is decided by the request, not by whether `r` happens to be head:**
      - A **fixed-revision Snapshot** names a numeric revision (`revision=<seq>`), even when that revision is the current head. It always uses the rule above and excludes metadata-only rows with `head_at_write = r`, so its source details are the same whenever it is taken.
      - A **live Snapshot** is taken with `revision=head` or with no `revision`. It is taken at the current head and includes every `source_metadata_changes` row, i.e. the current values. It is labelled `sourceMetadata.mode: "live"`.
    - **Reproducing a live Snapshot: knowledge and source details only.** This uses the #16 contract as implemented in PR #43 (`docs/spec-open-graph-format.md` §4.2.1 and §5.1, `docs/egf/README.md` "Replay boundary", `src/interchange/export.ts` and `src/interchange/snapshot.ts`).
      - Every Snapshot records `revision` and `sourceMetadata: { mode, cutoff: { [sourceId]: correctionNumber }, history: "from-baseline", replayable }`.
      - Passing back `revision=<seq>` together with the query parameter `sourceMetadataCutoff=<JSON of sourceMetadata.cutoff>` rebuilds source metadata from the baseline plus rows with `seq <= cutoff[sourceId]`; the cutoff replaces the fixed-revision rule.
      - A cutoff that does not exist, or one that includes a correction written after revision `r` (`head_at_write > r` or `graph_revision_seq > r`), is rejected with `400`. `sourceMetadataCutoff` together with `revision=head` is also `400`.
      - **Byte-for-byte replay is guaranteed only when the original export has `sourceMetadata.replayable: true`, both exports use `deterministic=1`, and the replay repeats the same scope and filter options (`root`, `depth`, `domain`, edge types) and the same `layout` option.** Without `deterministic=1`, `generatedAt` differs between the two exports.
      - **Live layout is excluded.** An export taken at `head` with `layout=1` declares `features: ["layout:live"]`, and #16 sets `replayable: false` (`replayable = layout !== "live"`), because live placements are mutable view state that is not versioned. Replaying such an export reproduces the knowledge records and source details exactly. With `layout=1`, the replay carries the recorded hints (`features: ["layout:historical-hint"]`) instead of the live positions, so the two files are not byte-identical. This design guarantees nothing about layout beyond what #16 states.
    - A Snapshot carries no correction history.
  - **History coverage (Archive only):** the Workspace Archive carries `source_metadata_changes`, events and #6 revisions/changes losslessly. This document places no history requirement on Snapshots.
  - Revisions before the S3 migration (`0006_attribution_corrections.sql` on `main`) read sources at their baseline values. Every Snapshot states this uniformly with `sourceMetadata.history: "from-baseline"`: a source's details before its first recorded correction are its baseline values, not a recorded history. There is no per-revision "incomplete" label.
  - Importing an archive never re-derives, upgrades or defaults attribution to `personal`. A missing `basis` imports as `legacy`, and a missing origin as `unknown`.
  - An attribution change inside an externally supplied Graph Patch is not a human correction. It must either go through review as a proposal or be reported as unsupported. It must never be applied as basis `human` without explicit user action.
- **#20 retrieval:** any perspective filter uses `perspectiveBucket` / `matchesPerspective`, and returned entities include `claimAttribution` (with `basis`).
- **#8 natural map:** canvas attribution cues, if added, use the same buckets and labels, stay subtle and are not color-only. S2 adds no canvas chrome.

## 8. Acceptance Contract

Global gates for every slice's PR: `pnpm typecheck`, `pnpm test` and `pnpm build` pass, with output pasted in the PR. Existing tests stay green and unmodified except for additive assertions.

Verification runs locally only: `node:sqlite` tests plus local Wrangler D1 (`--persist-to` temp dir) and `wrangler dev` / Vite. No remote D1, no deployment, no hosted agentaab calls.

| # | Slice | Scenario | Pass condition | Evidence |
| --- | --- | --- | --- | --- |
| **C1** | S1 | Drop three `.md` files. Set origins personal / external / leave unknown. Import. Then repeat with one file failing validation (e.g. empty content) | The three sources persist with exactly those origins (`GET /api/sources`, reload, export). In the failure run, the failed file stays staged with its chosen origin, the others are imported once, and there are no duplicates | Component/unit test + local HTTP output |
| **C2** | S2 | Import the canonical 7-line mixed sample (`origin: mixed`) plus a personal note and an external report, then accept. Toggle each perspective bucket and combinations. Reload with `?perspective=external,ai` | Default: all nodes visible and no new canvas chrome. Each bucket shows exactly the nodes with matching `perspectiveBucket` (L5 under AI, L6/L7 under Mixed / unknown), and the selected node stays visible. The status line shows "Showing N of T". Positions are unchanged and no revision or event is written. The URL filter survives reload. Search follows the filter and shows the "more outside" row | Unit tests for `perspectiveBucket`/`matchesPerspective` + local UI screenshots or recording |
| **C3** | S3 | Migrate a DB seeded at `0004` with: structural nodes for each of the four evidence strings and for unknown/null; an `ai_extracted` node whose evidence is exactly `Inherited from external source`; a pre-`0003` agentaab node (`unknown`/null); a manual `unknown`/null node; a manual `personal` node; a merged node | Only the structural rows become `source`. The `ai_extracted` same-string node, the pre-`0003` agentaab node and both manual nodes stay `legacy`. The merged node is `merge`. Existing sources have `metadata_seq = 0` and no history rows. The evidence-string drift test exists and passes | Migration test output |
| **C4** | S3 | `PATCH /api/sources/:id` on the mixed sample source: origin → `personal`, `dryRun` then real with `reapplyToNodes: true`. Also set author, URL and date. Invalid inputs: bad origin, `javascript:` URL, `2026-13-01`, other-workspace ID | The reapply set is L6 and L7, the only `source`-basis nodes. L2–L5 are reported under `skipped.content`. L7 becomes `personal`. L6 (`> Evidence:`) re-derives to `unknown` (quoted in a non-external source), so it is not written or listed in `updatedNodeIds`, and is counted under `skipped.unchanged`. The dry run and the real run (sent with the dry run's `expected`) report the same IDs. Source content is byte-identical. One `source` event, one `source_metadata_changes` row (seq 1, with `graph_revision_seq` set) and one #6 manual revision exist, and the revision diff shows only L7's `claimAttribution` change. A fixture line `- > Evidence: …` is treated as quoted both at import and on reapply. **Concurrency:** after the dry run, correct L7 to `human` and then send the real request. It returns `409 STALE_HEAD` with a fresh body that no longer lists L7, and nothing is written. Two racing metadata-only PATCHes: exactly one succeeds, and the other gets `409 STALE_SOURCE`. **Zero→non-zero barrier:** source X has an open proposal with structural draft nodes. Dry-run `origin → external` with reapply, which reports zero accepted nodes to change. Accept the proposal. Then send the real request with the dry run's `expected`. It returns `409 STALE_HEAD`, and the head barrier also aborts the batch when `expected` is omitted and the accept lands between read and write (injected in the repository test). Nothing is written. A retry re-derives the newly accepted nodes. **Metadata-only:** setting author, URL and date writes a history row with `graph_revision_seq = null` and no #6 revision. The values persist across reload and in export. Invalid inputs return `400`, and the cross-workspace ID returns `404` | Repository + HTTP test output, revision diff JSON, `GET /api/sources/:id/history` |
| **C5** | S3 | Correct L3 (`external`) to `personal` with a reason. Try `personal` on an `ai_generated` node | L3 becomes `personal`, basis `human`, with evidence including the reason. Authorship, generation, approval and anchors are unchanged. `GET /api/nodes/:id/revisions` and #6 history show before/after attribution, and the #6 anchor row still says `external · Analyst (SemiAnalysis)`. The Inspector shows "Originally extracted as". The `ai_generated` case returns `422 ATTRIBUTION_NOT_ALLOWED` and nothing changes. The same rule is checked through review: a `POST /api/patches` with `update_node.set.claimAttribution = personal` on an `ai_generated` node, and an `add_node` snapshot with `ai_generated` + `personal`, are rejected at creation with `422`. An op edited during review to that value is rejected on edit. The commit and preview paths (`applyPatch`) reject a seeded invalid op. A test archive whose current state has such a node is rejected on restore | Test output + Inspector screenshot |
| **C6a** | S3/S4 | Snapshot cutoff: commit revision `r`, then two metadata-only corrections of one source at head `r`, then commit `r+1` | A fixed Snapshot with `revision = r`, taken before, between and after the corrections (while `r` is still head), shows the pre-correction origin every time. A fixed Snapshot at `r+1` shows the second correction. A live Snapshot (`revision=head`) taken between the corrections shows the first correction.<br>**Replayable** (no layout, `deterministic=1`, `replayable: true`): replaying it with the same scope and options plus its `revision` and `sourceMetadata.cutoff` (as `sourceMetadataCutoff`) after the second correction returns it byte-for-byte.<br>**Not replayable** (`layout=1`, `features: ["layout:live"]`, `replayable: false`): the replay's `sources`, node knowledge fields and `sourceMetadata.cutoff` match the original, its layout is `layout:historical-hint`, and no byte equality is asserted.<br>An invalid cutoff, a cutoff with `revision=head`, or a cutoff including a correction with `head_at_write > r` or `graph_revision_seq > r` returns `400` | Repository test output |
| **C6** | S4 | Analyst report "HBM supply will be constrained" (external) and personal note "HBM demand may be overestimated" (personal). Manual-merge external into personal without a confirmation, then with one. Exercise conflicting merge candidates **produced by a real import** (import the personal note, accept, then import the analyst report so the heuristic or fixture extractor yields the candidate): `merge` without confirmation; `merge` with confirmation, then correct the existing node, then accept; `keep`. Then run a #6 decision that selects two `merge_nodes` ops (one conflicting, one not) and confirms only the non-conflicting one. Then confirm, correct one side's attribution, and resend the old confirmation. Then a chained selection: A (external) → B (personal) confirmed, plus B → C (personal) unconfirmed, in one decision. Then a draft candidate: Keep separate, partially accept the proposal (draft not yet accepted), accept the rest, then Link as, and retry the same Link as | No confirmation: `409 ATTRIBUTION_CONFLICT` (`unconfirmed`) and the graph is unchanged. With a matching confirmation: `mixed`, basis `merge`, and both originals recoverable (events + #6 anchors). The mixed selection returns `409` for the whole request, and neither op is applied. The stale confirmation returns `409` (`stale`) with nothing written. The chained selection returns `409` (`chained`, B shown as `mixed`) and writes nothing. Confirming with the returned values then commits both ops. For the imported candidate: unconfirmed `merge` returns `409` with nothing written. A confirmed `merge` stores the confirmation on the rewritten `attach_source` op. After the existing node is corrected (e.g. `personal` → `mixed`), the full recovery path holds:<br>Accepting that op returns `409 STALE_CONFLICT` (#6 step 4) with nothing written.<br>`refresh` marks the op `conflict` and moves the old confirmation into `attributionConfirmationHistory`.<br>Re-selecting with the **old** confirmation (`into: personal`) returns `409 ATTRIBUTION_CONFLICT (stale)`, and with none returns `(unconfirmed)`. Nothing is written in either case.<br>Re-selecting with a new confirmation (`into: mixed`) commits. The anchor's attribution is still the original `external · …`, and the existing node's `claimAttribution` stays `mixed`. `keep` writes a review-log result with both IDs and attributions. The candidate UI defaults to Keep separate. Link as is not offered while the node is a draft. After the node is accepted, Inspector offers Link as from the `keep` review-log row. `contradicts` creates exactly one manual edge with both nodes intact, and the retry reports the existing edge without duplicating it. Everything is verified through the real repository/API. A same-perspective merge behaves exactly as before | Test + local HTTP/UI output |
| **C7** | S4 | "Make my own version" from the external analyst node | A new node with origin `personal` and basis `human`, linked `derived_from` beneath the original. The original's attribution, anchors and status are unchanged | Test + UI screenshot |

When C1–C7 pass locally and are merged, #3 can be closed. The closing comment lists the §9 production-only checks as "pending production". They run after the Access-protected deployment, which happens only once all issues pass acceptance.

## 9. Production Premise, Authorization Limits & Pending-Production Items

**Production premise (decided 2026-12-08).**
- Production will be a new `explorer` Worker with its own D1 database.
- Cloudflare Access in front of the Worker restricts every route (UI and `/api/*`) to Jerry's own identity.
- It is deployed only after all Explorer issues pass acceptance. No resources exist or are created now.

This design relies on that premise and adds no auth of its own:
- "You" in UI copy and evidence (`Corrected by you`, `source reclassified by you`), and `actor: human` in events and #6 manual revisions, mean the single Access-authenticated owner. No per-user identity is stored or needed.
- The `PATCH /api/sources/:id`, `PATCH /api/nodes/:id` and merge endpoints are owner-only by virtue of Access. They must not be reachable through any route that bypasses Access. Cross-workspace IDs still return `404` (the existing workspace scoping).
- Local verification (C1–C7) runs without Access. Access itself is not part of this acceptance.

**Limits:**
- No production deployment, no remote D1 migration, no Cloudflare resource creation. `wrangler.jsonc` still has a placeholder `database_id`.
- Applying the S3 migration to the future production D1 is part of the deployment after all issues pass acceptance, not of this work.
- No publishing of `capability/extract-exploration-graph.json` to hosted agentaab and no paid or live LLM calls.

**Waiting on the production environment.** This checklist runs after the Access-protected deployment, which happens only once all issues pass acceptance. Each step that writes data needs Jerry's explicit authorization and uses only test data he approves.
- **(a) Hosted AI extraction.** Publish the updated capability to agentaab, then re-run the #3 criteria 2–3 scenarios (mixed sample, personal vs external after accept) against the hosted path. So far this path is verified only against local contract fixtures.
- **(b) Migrations and schema.**
  - The new production D1 is created empty and receives the repository's migrations in order from `0001`, through the release commit's actual last file. S3's file name is provisional: it is whatever number follows #6's `0004` at merge time.
  - Check that `d1_migrations` lists every file in order, and that the schema has the S3 columns and `source_metadata_changes`.
  - The backfill scenario (C3) is **not** re-run in production. It applies to legacy databases and stays verified on an isolated database.
- **(c) Access.**
  - Jerry's identity can load the UI and call `/api/*`.
  - A request without Access credentials, and one from any other identity, is refused on both the UI and `/api/*`.
  - No alternative entry point bypasses Access: `*.workers.dev` and preview URLs are disabled or also behind Access.
- **(d) Write smoke tests** (C4, C5, C7 on approved test data; C2 is read-only): run them behind Access through the UI and API, then delete the test sources and nodes, or leave them only if Jerry approves.
