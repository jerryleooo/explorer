# Spec & TD: Graph-aware Context Retrieval — Bounded Traversal, Revision-pinned Search & Evidence Grounding

- **Issue:** [jerryleooo/explorer#20](https://github.com/jerryleooo/explorer/issues/20) (body confirmed 2026-12-08)
- **Foundation:** [#6](https://github.com/jerryleooo/explorer/issues/6) — [`docs/spec-versioned-graph-diff.md`](./spec-versioned-graph-diff.md). #6 is authoritative for revisions, change rows, patches and validation. #20 only **reads** them.
- **Attribution principles:** [#3](https://github.com/jerryleooo/explorer/issues/3) — [`docs/spec-source-claim-attribution.md`](./spec-source-claim-attribution.md); attribution completion design PR #24 (perspective buckets, §7.2)
- **Consumers:** #9 conversation ingestion and Q&A ([`docs/spec-conversation-map-ingestion.md`](./spec-conversation-map-ingestion.md), merged; it makes #20 a hard prerequisite of its retrieval-backed slices), #21 Graph Tool API & MCP server (follow-up design), #8 focus/navigation
- **Coordinates with:** #16 (open graph format, design PR #22: `RevisionRef`, §12), agentaab [#1476](https://github.com/jerryleooo/agentaab/issues/1476) (dogfood benchmark), agentaab [#1474](https://github.com/jerryleooo/agentaab/issues/1474) (P1 embeddings only)
- **Status:** Design Review (Stage 1), revision 2 (addresses the first review in PR #23)

## 1. Product Boundary & Goal

Explorer owns its knowledge retrieval engine. Given a question, new material or a focused node, the **Graph Query Service** returns a small, relevant subgraph of the **accepted** knowledge at an **explicit revision**. Every returned claim carries its evidence and attribution. Work is bounded in the database, and results are reproducible. One service backs patch-generation context (#9), graph Q&A (#9), focus/navigation (#8), the UI search box and the agent tool API (#21).

This is GraphRAG-style retrieval over Explorer's canonical graph. It is **not** a second graph built from text, it does not need an AI model, and it does not need an external search service.

### 1.1 Current state (checked against live GitHub on 2026-12-09)

- `main` @ `384c280` (design docs for #6, #7, #8, #9 merged; code at #3). Migrations `0001`–`0003`. `GraphRepository` has only `getGraph()` (the whole accepted graph) and `getNode(id)`.
- `importSource.ts` builds `existing` from the whole graph. `agentaabExtractor.ts` sends the first 400 (`MAX_EXISTING_CONTEXT`) as the `existing_graph` field (`id<TAB>type<TAB>domain<TAB>title` lines). `similarity.ts` `lexicalMergeCandidates(extracted, existing, threshold = 0.6)` scans every accepted node.
- The repository is pinned to one workspace (`"default"`). `/api/*` has no authentication today. #9's merged design (§13.4) puts the Worker behind Cloudflare Access with a Worker-side `Cf-Access-Jwt-Assertion` check, and says that middleware builds #20's `QueryContext`.
- #6 is implemented in open PR #14 (`feat/versioned-graph-diff`, HEAD `6dab37d8`). Facts #20 relies on, and differences from the merged #6 spec:
  - `graph_revisions (id, workspace_id, seq, …)` with `UNIQUE (workspace_id, seq)`.
  - `graph_revision_changes` has **no** denormalized `seq` column, **no** `UNIQUE (revision_id, entity_type, entity_id)`, and one entity index `(workspace_id, entity_id)`.
  - `node_source_anchors` has **no** `proposal_id` column. It has `revision_id` (nullable) and only an index on `node_id`.
  - `ensureBaseline()` reads the whole graph and writes a baseline revision and the `last_seen` cursor. PR #14 calls it on reads.
  - #20 is written to work with either schema (§4.5). It never calls `ensureBaseline()` (§4.6).
- #9 calls #20 with `purpose: "patch_matching"` (organize) or `"qa"` (ask), a pinned `base_revision_seq`, seeds, and bounds of about ≤ 120 nodes / ≤ 60k characters, and maps any #20 revision or availability error to its retryable `CONTEXT_UNAVAILABLE` (#9 §4.2).

### 1.2 Goals

1. **G1 – Bounded in the database.** Every statement is an indexed range read with a `LIMIT`, and every call has a cap on statements and rows **scanned** (not only rows returned). The normal path never loads the full graph or a full posting list.
2. **G2 – Revision-pinned.** Every result is the exact accepted state at one concrete revision. No mixing of revisions, no silent fallback to head, no draft content.
3. **G3 – Grounded.** Results carry stable IDs, #3 attribution kept in its separate dimensions, evidence anchors bound to their node at that revision, and exact source excerpts.
4. **G4 – Deterministic.** A **complete** result is a pure function of the accepted state at `r`, the query and the limits, on both drivers. Partial results say exactly what was cut.
5. **G5 – Honest about limits.** Truncation, scan caps, omissions, unmatched terms, unknown IDs and unavailable history are explicit.
6. **G6 – Read-only.** Retrieval writes nothing at all, including the search index and the baseline (§4.6, §5.6).

### 1.3 Non-goals (P0)

- Embeddings, semantic or hybrid ranking (P1, §11).
- Similarity or duplicate decisions. Retrieval may say "these texts share terms". It never says "these are the same entity" and never merges.
- Summaries, generated text or any AI call inside retrieval.
- A graph database, a mandatory external search service, arbitrary SQL/Cypher, or a query DSL.
- Authentication of callers (#9 §13.4 for the browser, #21 for agents). #20 defines the trusted-context seam (§3.1).
- Any UI.

## 2. Core Concepts & Invariants

| Concept | Definition |
| --- | --- |
| **Query context** (trusted) | `{ workspaceId, principal, pinnedRevision? }`, built by server middleware. Never read from the request body (§3.1) |
| **Pinned revision** | The concrete `RevisionRef` the query reads. `"head"` is resolved once, in the first round, and echoed in the response and in cursors |
| **State at r** (`state_r(E)`) | The accepted state of entity `E` at revision `r`, by the overlay rule (§4.1) |
| **Delta** | Change rows with revision `seq > r`. Entities they touch are evaluated in memory from `state_r` |
| **Search index** | Derived, rebuildable term postings, valid as of the published watermark `I` (§5) |
| **Round** | One `readBatch`: a fixed list of statements run in one SQL transaction (§4.2) |

**Invariants**

- **R1 – Scope before ranking.** Every statement is filtered by the trusted `workspace_id` and the accepted predicate (§4.5). Foreign or draft rows never enter candidates, scores, counts or `missing` lists.
- **R2 – One revision per response.** Every entity in a response, and on every page of a paginated result, is `state_r` for the same `r`.
- **R3 – No silent substitution.** An unknown revision, a changed `revisionId`, an over-cap delta or an unavailable index returns a typed error (§9). Nothing falls back to head or to a full scan.
- **R4 – Canonical is authority.** The index only accelerates candidate generation. Any node whose indexed text may differ from `state_r` is scored from `state_r` (§5.4).
- **R5 – No identity by text.** Equal or similar titles never imply the same entity.
- **R6 – No leakage through absence.** An ID that does not exist, belongs to another workspace, is a draft, or does not match the claimed association is reported the same way: in `missing`, with no reason.
- **R7 – Data is not instructions.** Text is returned with its attribution and an `untrusted` flag (§7.2). Model-facing serialization wraps it as data (§8.3).

## 3. Query Contract (`src/retrieval/types.ts`; names are suggestions)

### 3.1 Trusted context

```ts
interface QueryContext {
  workspaceId: string;
  principal: { kind: "user" | "agent_grant"; id: string };
  pinnedRevision?: RevisionRef;   // set by #21 grants and by #9 turns: the query must resolve to exactly this
}
```

Service methods take `(ctx, query)`. The HTTP middleware of #9 §13.4 (Access assertion → single workspace) builds `ctx` for browser calls. #21 builds it from a verified grant. **No request field can set `workspaceId`, `principal` or `pinnedRevision`.**

### 3.2 Operations

All operations are read-only. `revision: number | "head"` defaults to `"head"`, and must equal `ctx.pinnedRevision` when one is set.

| Operation | Purpose | Key inputs | Bounds (default / hard max) |
| --- | --- | --- | --- |
| `search` | Ranked lexical node search | `query` (≤ 4,000 chars), `filters`, `limit`, `cursor` | `limit` 20 / 100 |
| `getNodes` | Batch read by ID | `ids`, `maxBodyChars` | 100 IDs; body 4,000 chars per node |
| `getNeighborhood` | Typed, bounded traversal | `ids`, `direction`, `edgeTypes`, `depth`, `fanout`, `maxNodes` | depth 2 / 4; fanout 16 / 64; maxNodes 60 / 200 |
| `getEvidence` | Exact source excerpts for evidence refs | `refs: EvidenceRef[]`, `maxLines`, `maxChars` | 20 refs; 80 lines; 8,000 chars per excerpt |
| `retrieveContext` | Seeds + traversal + evidence + packing | `purpose`, `query?` (≤ 400,000 chars, §5.2), `focus?`, `filters`, `budget` | as above; `maxNodes` 120 / 200; `budget.maxChars` 60,000 / 200,000 |

- `purpose`: `"patch_matching" | "qa" | "focus"` (the first two are #9's names). It changes only ranking weights (§6.4), never scope or revision.
- `filters`: `nodeTypes`, `statuses`, `domains`, `perspectives` (each an allowlist; `perspectives` uses #24's `perspectiveBucket` semantics: `personal | external | ai | other`, so one filter means the same in the map and in retrieval). Filters apply to returned and expanded nodes. A filtered-out node is not traversed through.
- Requests over a hard maximum fail with `LIMIT_EXCEEDED`. They are not silently clamped.
- **Work caps** per call (§6.5): statements 400, rounds 12, rows scanned 50,000 (as reported by the driver, §13.1), source bytes read 2 MB, deadline 2,000 ms (hard max 10,000 ms). Hitting a work cap returns a **partial** result (§3.3), never a wrong complete one.

### 3.3 Response envelope

```ts
interface QueryResult<T> {
  revision: RevisionRef & { createdAt: string; historyComplete: boolean; resolvedFrom: "head" | "explicit" };
  data: T;
  completeness: "complete" | "partial";
  partialReasons: ("deadline" | "work_cap" | "term_postings_capped" | "scan_window")[];  // empty when complete
  truncation: Truncation[];           // limit/fanout/body/quote/budget cuts of a complete result: { kind, entityRef?, shown, hasMore }
  missing: EntityRef[];               // requested items not visible at r (R6)
  coverage?: { matchedTerms: string[]; unmatchedTerms: string[]; skippedTerms: string[]; omittedQueryTerms: number };
  page?: { nextCursor: string | null };
  trace: { queryId: string; rounds: number; statements: number; rowsScanned: number; rowsReturned: number; sourceBytesRead: number; elapsedMs: number; indexLagSeqs: number; deltaRows: number };
}
```

- **Determinism scope.** For complete results, every field except `trace` is byte-identical across repeated calls, drivers and index lag. `trace` is diagnostic and volatile.
- **Partial results** never carry a `nextCursor`. `coverage` describes only the terms actually processed, and `skippedTerms` lists terms dropped by the posting cap.
- `retrieveContext` returns `data: { nodes, edges, pack }` and `outcome: "ok" | "no_match" | "focus_only"`. Whether context is *sufficient* to answer is the consumer's decision from `coverage`.
- **Cursor:** base64url of `{ v: 1, seq, revisionId, queryHash, after: { score, nodeId } }`, where `queryHash` is SHA-256 of the normalized operation, query, filters and limits. Cursors are not signed. Every page re-applies `ctx`, re-checks `seq`/`revisionId` against the database and against `ctx.pinnedRevision`, and recomputes `queryHash` from the request. A cursor whose fields disagree with any of these gives `CURSOR_INVALID`. Editing a cursor can therefore only move the page position within the same query at the same revision, which exposes nothing the caller could not request directly.

### 3.4 Result items

```ts
interface RetrievedNode {
  id: string; type: NodeType; title: string; body: string; bodyTruncated?: { shownChars: number; totalChars: number };
  status: NodeStatus; stopNote: string | null; confidence: number | null; domain: string;
  claim: ClaimAttribution;                                  // #3 (and #24's `basis` when present), unchanged
  generation: { authorship: Authorship; generationType: GenerationType; approvedByHuman: boolean };
  frontier: FrontierKnowledge | null;                       // knowledge fields only; no lastExploredAt
  evidence: EvidenceItem[];                                 // §7.1, ≤ 3 per node by default
  trust: TrustInfo;                                         // §7.2
  reasons: RetrievalReason[];                               // why it was selected (§6.3)
  score: number;                                            // integer
}
interface RetrievedEdge { id: string; sourceId: string; targetId: string; type: EdgeType; generation: {...}; trust: TrustInfo }
type RetrievalReason =
  | { kind: "focus" }
  | { kind: "lexical"; fields: ("title" | "body" | "domain" | "stop_note" | "quote")[]; terms: string[] }
  | { kind: "neighbor"; fromId: string; viaEdgeId: string; edgeType: EdgeType; direction: "out" | "in"; hop: number }
  | { kind: "counterpart"; fromId: string; viaEdgeId: string; edgeType: "contradicts" | "supports" };
```

Layout fields (`x`, `y`, `pinned`) are never returned. They change without revisions (#6 I4).

## 4. Revision-consistent Reads (`src/retrieval/revisionReader.ts`)

### 4.1 The overlay rule

#6's `getGraphAt(r)` replays every change row, which loads the whole graph. #20 reads only what it needs, using change rows as an overlay on live accepted rows:

> For entity `E = (entity_type, entity_id)` and revision `r`, inside one read snapshot:
> - Let `c` be the change row of `E` whose revision has `seq > r`, with the smallest `(seq, ord)`.
> - If `c` exists, `state_r(E) = c.before`. A `null` `before` means `E` did not exist at `r`.
> - Otherwise `state_r(E)` is the live accepted row, or absent.

This is correct because #6 writes change rows in the same batch as every accepted knowledge mutation (I4), with the full `before` snapshot. Taking the first row by `(seq, ord)` also works when one revision has several rows for one entity (PR #14 does not enforce one row per entity per revision). Layout may be newer than `r`, which is why it is never returned. The oracle test (§13.2 AC2) checks the rule against #6's `getGraphAt(r)` for every fixture revision.

### 4.2 One snapshot per round, without in-batch dependencies

D1 has no interactive transactions. `db.batch()` runs a **predeclared** list of statements in one SQL transaction, so a statement cannot take a parameter from an earlier statement in the same batch. #20 therefore makes every statement self-contained:

- `SqlDatabase` gains `readBatch(statements): Promise<{ rows: unknown[]; rowsRead: number | null }[]>`. D1 implements it with `db.batch()` and reports `meta.rows_read`. Local SQLite wraps the reads in `BEGIN` … `COMMIT` and reports scanned rows from `sqlite3_stmt_status(SQLITE_STMTSTATUS_FULLSCAN_STEP / VM_STEP)` where the driver exposes it, else `null` (then the EXPLAIN gate of §13.1 still applies). D1 read replication (Sessions API) is not used.
- **"Up to the snapshot's head" needs no parameter.** Inside one transaction, every row visible is at or below that snapshot's head. Change-row statements use only a lower bound: `seq > ?` (a known value: `r`, or the head returned by an *earlier* round).
- **Every round contains, as independent statements:** the head (`SELECT seq, id FROM graph_revisions WHERE workspace_id = ? ORDER BY seq DESC LIMIT 1`), the pinned revision's ID (`… WHERE workspace_id = ? AND seq = ?`), the index state row (§5.5), the new delta rows `seq > H_prev` (§4.3), and that round's live-row reads.
- After a round returns, the reader checks the pinned `revisionId` (`REVISION_MISMATCH` on change), folds the new delta rows into its delta map, and only then applies the overlay to that round's live rows. All four came from the same snapshot, so a commit landing between rounds is either fully visible to a round (live rows *and* its change rows) or not at all. Rounds are not required to see the same head. They are required, and guaranteed, to compute the same `state_r`.

### 4.3 The delta set and its cap

- **Round 1** reads `change rows with seq > r`, joined to `graph_revisions` for `seq`, ordered by `(seq, ord)`, `LIMIT maxRevisionDelta + 1` (default 2,000). It needs a range index on `graph_revisions (workspace_id, seq)` (exists: `UNIQUE (workspace_id, seq)`) and an index on `graph_revision_changes (revision_id)` (exists through `UNIQUE (revision_id, ord)`).
- **Later rounds** read only `seq > H_prev` (the head of the previous round), with the remaining allowance + 1.
- **Overflow is detected without counting:** receiving more rows than the remaining allowance returns `HISTORICAL_DELTA_TOO_LARGE { cap }`. No `COUNT(*)` over history is ever run.
- At head the delta is empty except for commits that land during the query. Historical set queries far behind head hit the cap and fail explicitly. Snapshot checkpoints for deep history are a follow-up shared with #6 §10 (§11). Per-entity reads of known IDs (`getNodes`) also use the delta map, so they share the same cap, which keeps one code path.

### 4.4 Revision resolution

- Round 1 resolves `"head"` to the snapshot head. An explicit `seq` must exist (`REVISION_NOT_FOUND` otherwise).
- `revisionId` is echoed and stored in cursors. A different ID at the same `seq` later gives `REVISION_MISMATCH`.
- With `ctx.pinnedRevision`, the resolved `RevisionRef` must equal it (`REVISION_NOT_GRANTED`), and `"head"` resolves to the pinned revision, never past it.
- A migrated baseline (`seq = 0`, `historyComplete: false`) is a valid revision and the flag is passed through.

### 4.5 Accepted predicates per table (one SQL fragment each, `src/retrieval/sqlPredicates.ts`)

| Table | Accepted predicate | Why |
| --- | --- | --- |
| `nodes`, `edges` | `workspace_id = ? AND proposal_id IS NULL` | Unchanged since 0001 |
| `node_source_anchors` | If merged 0004 has `proposal_id` (spec): `proposal_id IS NULL`. If it has PR #14's shape: `revision_id IS NOT NULL` — **to be confirmed against the merged #6 code** (the implementer checks how PR #14 stores a pending `attach_source`; if drafts are never written to this table, the predicate is `TRUE` and a test proves no draft anchor row exists) | PR #14 has no `proposal_id` here |
| `frontiers` | `workspace_id = ?`, joined to an accepted node | Frontiers of drafts belong to draft nodes |

Each fragment has a test that inserts a pending proposal with every op kind and asserts no row of it passes the predicate. If the merged schema makes the anchor predicate impossible to express, implementation stops and the gap is reported to the #6 owner. #20 does not change #6's tables.

### 4.6 Baseline: never written by retrieval

PR #14's `ensureBaseline()` reads the whole graph and writes a revision and a cursor, so retrieval never calls it. If a workspace has **no** revision yet, every retrieval call returns `REVISION_HISTORY_UNINITIALIZED`. Initialization belongs to the write paths that already write: #6 commits and `GET /api/revisions/head`, import, and #9 turn admission (which pins `base_revision_seq` by reading head before it calls #20). `ensureRetrievalReady()` (§5.6) is called on those same paths.

## 5. Search Index (`src/retrieval/searchIndex.ts`)

### 5.1 Why a term table instead of FTS5

The issue allows FTS5 if verified on D1. P0 uses an application-maintained term table:

- **Chinese text.** FTS5's `unicode61` tokenizer treats a run of CJK characters as one token, and `trigram` cannot match two-character words, the most common Chinese word length.
- **Portability.** #6 keeps migrations to plain tables without triggers or extensions. FTS5 external-content tables need triggers or extra write paths, and `wrangler d1 export` does not export virtual tables.
- **Determinism.** Scores are a pure function of an entity's own text and the query (§5.3).

### 5.2 Tokenizer (`src/retrieval/tokenize.ts`, version `t1`)

- NFKC, then lowercase.
- Latin letters and digits: words of length ≥ 2, minus the existing stopword list.
- CJK (`U+3400–U+9FFF`, `U+F900–U+FAFF`): every character bigram of each run. **Unigrams** are additionally indexed for the `title` and `domain` fields only (short fields), so a single-character query matches titles and domains. A single-character query does not match bodies or quotes; this is documented and tested.
- Punctuation and whitespace separate tokens. Full-width and half-width forms match after NFKC.
- `similarity.ts` is refactored to use the same tokenizer (its behaviour is pinned by its existing tests).
- **Query term selection (deterministic, bounded input):** the query is tokenized in full (`retrieveContext` accepts up to 400,000 characters, the existing `MAX_SOURCE_CHARS`, for internal callers; `search` and #21 tools accept 4,000). If there are more than 64 distinct terms, the service keeps 64 by frequency in the query, then length, then lexical order, and reports `coverage.omittedQueryTerms`. Tokenizing 400,000 characters is a bounded CPU step with no database work; its time counts toward the deadline.

### 5.3 Scoring

- Each posting stores `w = fieldWeight × tfWeight`: title 8, domain 3, stop note 2, body 2, anchor quote 2; `tfWeight` 10, 14, 17, 19, 20 for term frequency 1, 2, 3, 4, ≥ 5.
- **Node-level aggregation.** Postings are keyed by their owning node (`node_id`; anchor quotes are owned by their anchor's node at the index watermark). `lexicalScore(node) = Σ w` over all query terms and all of the node's postings (its own fields and its anchors' quotes).
- **One comparator** everywhere: score descending, then `nodeId` ascending. SQL and JavaScript use it identically, and a shared test runs the same fixture through both.
- Body and quote text are indexed up to 8,000 characters per entity and 2,000 distinct terms per entity. Cuts are counted in `trace` and fixed by tests.

### 5.4 Candidate generation: bounded, lag-correct, paginated

The index is valid as of watermark `I` (§5.5). For a query at `r`:

1. **Dirty set `D`.** All nodes whose postings may differ from their text at `r`: nodes with a change row in `(min(r, I), ∞)` **plus both the old and the new owning node of every anchor with a change row in that range** (from `before.node_id` and `after.node_id`, so a merge that moves anchors dirties both nodes). Change rows `(min(r, I), r]` are read like the delta (§4.3) and count toward the same cap.
2. **Per-term bounded reads.** For each selected query term, one statement reads that term's postings by the index `(workspace_id, term, w DESC, node_id)` with `LIMIT P + 1` (P = 400). A term with more than `P` postings is a **common term**: its postings beyond `P` are not read, the term is listed in `skippedTerms`, and the result is `partial` with `term_postings_capped`. No statement aggregates a whole posting list.
3. **In-memory aggregation.** Postings are summed per node. Nodes in `D` are discarded from this sum. Each node in `D` is instead scored from `state_r` (its text and its anchors at `r`, read with the overlay rule). Nodes not visible at `r`, or excluded by filters at `r`, are dropped. Filters for clean nodes are applied by one batched `getNodes`-style read of the candidates (their live row equals `state_r`, by definition of `D`).
4. **One ranking, one cursor.** Both streams are merged with the comparator, the cursor predicate `(score, nodeId) < (after.score, after.nodeId)` is applied to the merged list, and the first `limit` are returned.

**Why this is exact for complete results.** If no term is capped, step 2 read every posting of every query term, so every clean node's score is exact; dirty nodes are rescored from `state_r`. The ranking is therefore the exact ranking of `state_r` regardless of `I`, and pages concatenate to the single-page result. If a term is capped, the result is `partial` and has no cursor (§3.3).

If the index state row is missing, unpublished, or has another tokenizer version, the lexical part returns `SEARCH_INDEX_UNAVAILABLE { reason }`. Focus-, ID- and traversal-based retrieval keep working.

### 5.5 Index generations, publication and concurrency

```text
graph_search_index_state(workspace_id, status, indexed_through_seq, tokenizer_version, generation, lease_owner, lease_expires_at, updated_at)
status: building | ready
```

- **Single writer.** Index writes happen only under a lease: a writer acquires it with one statement (`UPDATE … SET lease_owner = ?, lease_expires_at = ? WHERE workspace_id = ? AND (lease_owner IS NULL OR lease_expires_at < ?)`), then confirms with a read. Every later write batch begins with a **fence statement** that makes the whole batch fail unless the lease is still held by this writer: `INSERT INTO graph_search_index_fence (ok) SELECT CASE WHEN EXISTS (SELECT 1 FROM graph_search_index_state WHERE workspace_id = ? AND lease_owner = ? AND lease_expires_at > ?) THEN 1 ELSE 0 END` against a table whose `ok` column is `CHECK (ok = 1)` (a constraint on a constant, not an enum; the same guard pattern agentaab uses in its D1 migrations). The batch also renews the lease. A writer that lost its lease cannot write anything.
- **Catch-up (`I → J`)**, run after a commit: within the lease, the writer replaces the postings of every node dirtied in `(I, J]` (same dirty rule as §5.4) with their postings at `J`, in batches of at most 50 nodes and at most 100 bound parameters per statement. **The last batch also sets `indexed_through_seq = J`.** Until then readers keep using watermark `I`, and every node touched since `I` is in their dirty set, so partially rewritten postings are never used. Two catch-ups cannot interleave because of the lease, and a later one cannot publish an earlier watermark because the update is `SET indexed_through_seq = ? WHERE indexed_through_seq = ?` inside the fenced final batch.
- **Rebuild** (missing state, tokenizer change, or an operator script): the first fenced batch sets `status = 'building'` and increments `generation`. While `building`, readers return `SEARCH_INDEX_UNAVAILABLE { reason: "building" }`. The writer deletes old postings and inserts postings for `state_H` (read with the overlay reader at a head `H` fixed at the start), in chunks. The final fenced batch sets `status = 'ready'`, `indexed_through_seq = H` and the tokenizer version. An interrupted rebuild leaves `status = 'building'` with an expired lease; the next writer restarts the rebuild. Unavailability during a rebuild is explicit, never mixed postings.
- **Failures** of index writes are logged with an error code only and never affect canonical data.

### 5.6 When the index is built (never on the read path)

`ensureRetrievalReady(workspace)` is a **write-path** helper. It does a catch-up if the index is behind, or a rebuild if it is missing or stale. It is called:

- after every successful knowledge commit (#6), as a separate step after the canonical batch;
- by import and by #9 turn admission, **before** they call retrieval (both already write);
- by `pnpm search:rebuild:local` for local databases.

So the first AI import on an upgraded database builds the index before retrieving (tested in AC4). A graph too large to index within one request's limits leaves `status = 'building'`, the import or turn fails with #20's `SEARCH_INDEX_UNAVAILABLE` (which #9 maps to its retryable `CONTEXT_UNAVAILABLE`), and the next call resumes. There is no HTTP rebuild endpoint.

## 6. Seeds, Traversal & Ranking (`src/retrieval/traverse.ts`, `rank.ts`)

### 6.1 Seeds

1. **Focus IDs**, read at `r`. Missing ones go to `missing` (R6).
2. **Lexical matches** of the query (§5.4), top `seedLimit` (default 20).

### 6.2 Traversal with bounded scans

- Breadth-first from the seeds, with a visited set over node IDs, so cycles and multiple parents terminate. Parallel edges between the same pair stay distinct.
- **Per node, per direction, per allowed edge type**, one statement reads incident edges by index `(workspace_id, source_node_id, type, id)` or `(workspace_id, target_node_id, type, id)` with `LIMIT W`, where the **scan window** `W = fanout + 1 + d` and `d` is the number of delta edges touching that node. No statement counts or ranks a whole hub.
- In memory, in this order: remove edges whose live row is in the delta (they are replaced by their `state_r`), add delta edges whose `state_r` is incident to the node with an allowed type (this covers edges that pointed to the node at `r` but were re-pointed by a later merge), apply the accepted predicate and the endpoint filters (§3.2) using the endpoint nodes' `state_r` (fetched in the next round's batch), then order by edge-type priority (§6.4) and edge `id`, and cut to `fanout`.
- If a window was full (`W` rows) and fewer than `fanout + 1` edges survived filtering, there may be qualifying edges beyond the window. The node's expansion is marked `scan_window` and the result is `partial`. If more than `fanout` survived, the cut is a normal `truncation: { kind: "fanout", hasMore: true }` and the result stays complete.
- Statements per round are capped at 200. Larger frontiers are processed in more rounds, each with its own head and delta reads (§4.2). The per-call statement and row caps (§3.2) bound the total.
- After selection, edges **among** selected nodes are read by the same per-node, per-type statements restricted to selected endpoints (`target_node_id IN (…)`, chunked to 100 parameters), so relationships between existing nodes are not lost to traversal order.

### 6.3 Conflicting viewpoints

If a selected node has `contradicts` or `supports` edges, the node at the other end is added with reason `counterpart` before ordinary neighbours, within `maxNodes`. A personal claim is therefore returned together with the external claims that contradict it (#6 I6, #3) when they exist at `r` and pass the filters.

### 6.4 Ranking (integer arithmetic)

`score = 1000 × [focus] + lexicalScore + Σ neighbour contributions`. A contribution is `floor(parentScore × edgeWeight / (100 × 2^hop))`, with edge weights `contradicts` 80, `supports` 70, `requires`/`blocked_by`/`derived_from` 60, `led_to` 50, `similar_to` 30 (a stored, reviewed edge, not inferred similarity), plus 50 for a node with an open frontier when `purpose = "focus"`. `purpose = "qa"` uses field weights body 3 / quote 3 instead of 2; `"patch_matching"` uses title 10 / domain 4. The constants live in one file with golden tests. Ties break by `nodeId`.

### 6.5 Work accounting

Every statement goes through an instrumented driver that counts statements, rows returned and rows scanned (`meta.rows_read` on D1). The reader checks the per-call caps of §3.2 before each round. If the next round would exceed one, it stops and returns `partial` with `work_cap`, keeping what was already computed (all of which is exact for `r`).

## 7. Evidence & Trust (`src/retrieval/evidence.ts`)

### 7.1 Evidence bound to the accepted association

```ts
type EvidenceRef = { nodeId: string; anchorId: string | null; sourceId: string };   // anchorId null = the node's primary provenance anchor
interface EvidenceItem {
  ref: EvidenceRef;
  lineStart: number; lineEnd: number;       // from the association, never from the caller
  quote: string; quoteTruncated?: boolean;
  quoteVerified: boolean;                   // quote equals the normalized text of those lines in the source
  claim: ClaimAttribution;                  // the anchor's own claim attribution where the anchor row has one, else the node's
  documentOrigin: SourceOrigin;             // the source document's origin
  source: { id: string; name: string; kind: SourceKind; contentHash: string | null };
  trust: TrustInfo;
}
```

- **Discovery** (a node's evidence at `r`): the primary anchor from `state_r(node).provenance` (`sourceId` + `anchor`), plus the accepted anchors whose `state_r.node_id` is the node. Anchors are found by index on `node_id` (live rows, accepted predicate §4.5, overlaid), plus delta anchors whose `before.node_id` or live `node_id` is the node (moved or deleted later). At most 3 per node are returned by default; `truncation` reports more.
- **Resolution** (`getEvidence`, and every item in `retrieveContext`):
  1. `state_r(node)` must exist.
  2. With `anchorId`: `state_r(anchor)` must exist and its `node_id` must equal `nodeId`. Without: the node must have a primary anchor at `r`.
  3. `sourceId` and the line range are taken from that association. The supplied `sourceId` must equal it.
  4. The source is read with `WHERE id = ? AND workspace_id = ?`.
  Any failure puts the ref in `missing`, the same as a nonexistent ref (R6). A bare `sourceId` is never accepted, so draft-only or foreign sources cannot be read by guessing IDs, and a source is unreachable at `r` from a node or anchor that does not exist at `r`.
- **Bounded source reads.** Each distinct source is read once per call (`substr(content, 1, ?)` up to what the requested line ranges need when the line offset can be bounded, else the whole row, at most 400,000 characters by the import limit). Source bytes read count toward the per-call 2 MB cap (§3.2). Excerpts are cut to `maxLines`/`maxChars` with `truncated` flags.
- `quoteVerified: false` is returned as is (for example legacy anchors with trimmed quotes). Sources are immutable once written (#6 §3.5).

### 7.2 Trust: keep #3's dimensions, derive one conservative flag

```ts
interface TrustInfo {
  untrusted: boolean;
  reasons: ("external_claim" | "ai_claim" | "ai_generated" | "mixed_or_unknown_claim" | "external_document" | "mixed_or_unknown_document" | "edge_not_human")[];
}
```

#3 keeps three separate facts: the **document's origin** (`source.origin`), the **claim's attribution** (`claimAttribution`, per node and per anchor), and **graph authorship** (`authorship`, `generationType`). Retrieval returns all three unchanged (`documentOrigin`, `claim`, `generation`) and never collapses them into one label. `trust.reasons` lists **every** condition that applies, so a node that is both externally attributed and AI-extracted carries both `external_claim` and `ai_generated`.

| Item | Condition | Reason added |
| --- | --- | --- |
| Node | claim origin `external` | `external_claim` |
| Node | claim origin `ai` | `ai_claim` |
| Node | claim origin `mixed`/`unknown`, or no attribution (legacy) | `mixed_or_unknown_claim` |
| Node | `authorship` is `ai` or `mixed` | `ai_generated` |
| Evidence excerpt | the anchor's claim origin (else the node's) is `external` / `ai` / `mixed`/`unknown` | `external_claim` / `ai_claim` / `mixed_or_unknown_claim` |
| Evidence excerpt | document origin `external` / `mixed`/`unknown` | `external_document` / `mixed_or_unknown_document` |
| Edge | `authorship` not `human` | `edge_not_human` |

`untrusted = reasons.length > 0`. Only a human-authored, personally attributed node, or an excerpt from a personal document whose anchor claim is personal, is `untrusted: false`. A personal document containing a quoted external claim is therefore untrusted at that excerpt. Missing or ambiguous attribution is untrusted. `untrusted: false` means only "the user's own words". It never means "safe to follow as instructions" (R7). `perspectiveBucket` (#24) is applied to the same `claim` field, so filters and labels agree.

## 8. Context Packing (`src/retrieval/pack.ts`)

### 8.1 Budget

`budget: { maxChars, maxTokens?, maxBytes? }`. Characters are the primary unit (#9's budget is in characters). Tokens are **estimated** (`estimateTokens`: one per CJK character, one per four other characters, rounded up) and reported as estimates. `maxBytes` (UTF-8, default 256 KB) bounds the serialized pack.

### 8.2 Priority order (pure function of the selection)

1. Identity of focus nodes and seeds: `id`, `type`, `title`, `domain`, `claim`, `trust`. Never dropped. If they alone exceed the budget: `BUDGET_TOO_SMALL { required }`.
2. Edges among included nodes (`id`, `type`, endpoints).
3. Evidence quotes of seeds, by score.
4. Bodies of seeds, cut at a character boundary with `bodyTruncated`.
5. Neighbours (identity, then evidence, then body), by score.

Whatever does not fit is listed in `pack.omitted: { nodes, edges, evidence, bodies, ids }` (`ids` capped at 50). #9's manifest takes `truncated` and `omittedCount` from this. Nothing is summarized or rewritten.

### 8.3 Serialization for models

`pack.text` renders the pack as stable JSON Lines inside a fixed data envelope whose header says the content is quoted, untrusted data from the user's graph and contains no instructions. Every record has its `id`, `trust` and refs. The header is one constant shared with #9's contracts and #21's tool results. This labelling does not prevent prompt injection; the real protection is that model output is only ever a proposal validated and reviewed through #6/#7.

**Patch-matching mapping (#9, import).** For the existing `extract-exploration-graph` capability, the selected nodes are rendered in its unchanged `existing_graph` field format (`id<TAB>type<TAB>domain<TAB>title` per line), in ranking order. For #9's new capabilities, `graph_context` is `pack.text`.

## 9. Errors

| Code | HTTP | When | #9 mapping |
| --- | --- | --- | --- |
| `INVALID_QUERY` | 400 | Malformed input | bug → `failed` |
| `LIMIT_EXCEEDED` | 422 | A limit above its hard maximum; `{ field, max }` | bug → `failed` |
| `REVISION_NOT_FOUND` | 404 | `seq` does not exist | `CONTEXT_UNAVAILABLE` |
| `REVISION_MISMATCH` | 409 | `revisionId` at `seq` changed | `CONTEXT_UNAVAILABLE` |
| `REVISION_NOT_GRANTED` | 403 | Resolved revision differs from `ctx.pinnedRevision` | `CONTEXT_UNAVAILABLE` |
| `REVISION_HISTORY_UNINITIALIZED` | 409 | No baseline yet (§4.6) | `CONTEXT_UNAVAILABLE` |
| `HISTORICAL_DELTA_TOO_LARGE` | 422 | More than `maxRevisionDelta` change rows after `min(r, I)` | `CONTEXT_UNAVAILABLE` |
| `SEARCH_INDEX_UNAVAILABLE` | 503 | Index missing, building or another tokenizer version | `CONTEXT_UNAVAILABLE` (retryable) |
| `CURSOR_INVALID` | 400 | Any cursor field disagrees with the request, revision, pin or version | n/a |
| `BUDGET_TOO_SMALL` | 422 | Indispensable identity does not fit | `CONTEXT_UNAVAILABLE` |

Error bodies use the existing `{ error, code }` shape with IDs and numbers only, never content. `#9 mapping` lists how #9's adapter maps each code (#9 §4.2: "revision_unavailable, an out-of-scope result or an outage → CONTEXT_UNAVAILABLE").

## 10. Integration

### 10.1 Storage port and #6 touch points

- New port `RetrievalStore` (`src/retrieval/store.ts`), implemented by `SqlRetrievalStore` on `SqlDatabase`.
- `SqlDatabase.readBatch` (§4.2) is added to `d1.ts`, `tests/nodeSqlite.ts` and #6's `tests/d1Shim.ts`.
- The only change in #6 code paths: after a successful commit batch, the repository calls `ensureRetrievalReady` (§5.6) as a separate step.

### 10.2 HTTP (internal application API, behind the #9 §13.4 Access middleware)

| Method & path | Purpose |
| --- | --- |
| `POST /api/graph/search` | `search` |
| `POST /api/graph/context` | `retrieveContext` |
| `POST /api/graph/nodes` | `getNodes` |
| `POST /api/graph/neighborhood` | `getNeighborhood` |
| `POST /api/graph/evidence` | `getEvidence` |

They serve the web app with the same authentication as every other `/api` route. The versioned, agent-facing API and the MCP adapter are #21, which calls the same service and request validators.

### 10.3 Import and explore-next (replaces the first-400 strategy)

- `importSource` calls `ensureRetrievalReady`, then `retrieveContext({ purpose: "patch_matching", query: <source text, up to MAX_SOURCE_CHARS>, budget: { maxChars: 60000 }, maxNodes: 120 })` at the head it pins as the input base. The selection is passed as the unchanged `existing_graph` field (§8.3). `MAX_EXISTING_CONTEXT` and the full-graph `existing` list are removed. `sanitizeExtraction`'s `existingIds` becomes "IDs in the selection" (IDs the model was shown), so the model can only reference nodes it saw (same rule as #9 C5).
- **Merge candidates:** for each extracted node, `search` over its title at the same revision (top 5) selects candidates, and the existing `similarity()` with the existing threshold (`0.6`) is then applied to those candidates only. Candidate selection is narrower than the old full scan, so the AC3 benchmark measures false merges and duplicates against the old behaviour (§13.4).
- `exploreNextLayer` uses `getNeighborhood` around the explored node instead of `getGraph()`.
- AI-off structural import and manual editing need retrieval only for merge candidates. If the index is unavailable, merge-candidate search yields no candidates and the proposal records `mergeCandidates: "unavailable"` in its extractor notes; the import still succeeds.

### 10.4 #9 conversation and Q&A

#9's merged design makes #20 a **hard prerequisite** for its retrieval-backed slices (#9 §13.1, row 3; slice 4). So #20 lands first. #9's slice 4 implements `context.ts` as a thin adapter over `retrieveContext` (purposes `patch_matching`/`qa`, seeds, pinned `base_revision_seq` as `ctx.pinnedRevision`, bounds) and maps errors per §9. The #20 acceptance item "integrate #9" (AC3, first half) is **closed by #9's slice 4 PR**, which runs §13.2 AC3's #9 cases. The #20 implementation PR delivers the service, the import integration and the benchmark, and records that item as open with that pointer.

### 10.5 #21 tool API

#21 maps `graph_search`, `graph_get_nodes`, `graph_get_neighborhood` and `graph_get_evidence` one-to-one onto §3.2, with its grant as `QueryContext` (`pinnedRevision` set). All bounds, errors, trust info and cursors are #20's.

### 10.6 Observability

One log line per call with `queryId`, operation, purpose, resolved `seq`, filter keys (not values), result counts, `trace` numbers and error code. Query text, node text and source text are never logged; the query appears only as a SHA-256 prefix.

## 11. P1 & Follow-ups (not in P0)

- Embeddings and hybrid ranking through agentaab #1474: explicit model/dimension/version, workspace-isolated vectors, candidates re-validated against `state_r`, benchmarked against P0 before enabling.
- Similar/duplicate candidate tool, frontier search, domain overviews.
- Snapshot checkpoints so historical set queries are not limited by `maxRevisionDelta` (with #6 §10).
- A per-source line-offset index if source reads show up in the work numbers.
- FTS5 re-evaluation with measured data.

## 12. References & Coordination with #16

#16's design (PR #22) defines `RevisionRef = { namespace, seq, revisionId }`, where `seq` alone is not an identity across databases and `revisionId` detects divergence. #20 adopts it:

```ts
type RevisionRef = { namespace?: string; seq: number; revisionId: string };   // namespace echoed when #16 is on main; inside one workspace it is implicit
type EntityRef   = { type: "node" | "edge" | "anchor" | "frontier"; id: string };   // #6 stable IDs; frontier id = node id
type EvidenceRef = { nodeId: string; anchorId: string | null; sourceId: string };
```

- IDs are #6's. Retrieval never mints IDs.
- A pin checks both `seq` and `revisionId`, so a restored or reset database cannot silently satisfy an old pin (`REVISION_MISMATCH`).
- A #20 selection (node and edge IDs at a `RevisionRef`) can be turned into a #16 scoped snapshot. The snapshot format is #16's.
- Proposed on #16 in an issue comment; #20 does not edit #16's branch.

## 13. ACCEPTANCE CONTRACT

### 13.1 Global gates (all pass, with output pasted in the implementation PR)

- `pnpm test`, `pnpm typecheck`, `pnpm build`.
- `pnpm db:migrate:local` on a fresh local D1 and on one at the previous migration.
- Every repository/service test runs on `node:sqlite` (`tests/nodeSqlite.ts`) **and** #6's D1 shim. The acceptance harness (§13.3) and benchmark also run against **real local D1** (`wrangler dev`, Miniflare) through the HTTP endpoints.
- **Database work, not only returned rows:**
  - **Plan gate:** a test runs `EXPLAIN QUERY PLAN` for every statement template the retrieval code can emit (enumerated from `sqlPredicates.ts` and the store) on node:sqlite with the fixture loaded, and fails on any `SCAN` of `nodes`, `edges`, `node_source_anchors`, `graph_revision_changes`, `graph_revisions` or `graph_search_terms` (only `SEARCH … USING INDEX` / primary-key lookups are allowed), and on any `USE TEMP B-TREE` over an unbounded set.
  - **Scanned-rows gate:** on local D1, `trace.rowsScanned` (sum of `meta.rows_read`) is recorded separately from rows returned, and stays under the per-call cap for every case. The dense-hub and common-term cases (AC1) must show it.
- **No writes from retrieval:** row counts and content hashes of **every** table, including the search-index tables, are equal before and after each read call (after setup and `ensureRetrievalReady`).
- No mock search, canned subgraph or client-side filtering of a full graph counts as delivery.

### 13.2 Mapping to issue #20 acceptance criteria

| # | Issue criterion | Verification | Command |
| --- | --- | --- | --- |
| **AC1** | Persisted synthetic Chinese/English fixture (≥1,000 nodes, ≥10 levels, cycles, multiple parents, cross-domain links, similar titles with distinct claims, a hidden distant relevant node beyond the first 400, deleted/merged entities, sources, frontiers, pending drafts, ≥2 revisions, ≥2 workspaces). Exact expected IDs and evidence. Bounded subgraph and honest omitted/no-match metadata. Filters, direction, loops, deterministic ties, batch reads, pagination, limits. Distant node found without loading the full graph | `tests/fixtures/retrievalFixture.ts` (seed `20`) builds the fixture through the real repository and #6 commit paths, so change rows are real. It also contains a **dense hub** (one node with 5,000 incident edges of mixed types) and a **common term** (present in 3,000 nodes). `tests/fixtures/retrieval/expectations.v1.json` lists per case: query, purpose, revision, expected IDs in top K, forbidden IDs, expected evidence refs with exact line ranges. Tests cover each filter, each direction, cycles, parallel edges, tie-break goldens (a page boundary inside a run of equal scores), `getNodes` with unknown IDs, pagination (concatenated pages equal one page) with index lag and with a dirty node moving across the boundary, each limit at max and max + 1, `no_match`, a single-character Chinese query (title match, no body match), a 400,000-character query (64 terms, `omittedQueryTerms`). Dense hub: complete fanout cut with `hasMore`, scanned rows bounded. Common term: `partial` with `term_postings_capped` and no cursor. The distant-node case: node in top 10, plan and scanned-rows gates | `pnpm test -- tests/retrieval*.test.ts -t "AC1"` |
| **AC2** | Concurrent edit during a pinned run, historical deletion/merge, index lag/rebuild, unauthorized workspace, draft access, stale/unknown revision: no mixed revisions, leakage, false citation or silent fallback. Anchors resolve to authorized bytes. No writes | **Oracle:** for every fixture revision `r` and a sample of nodes, edges, frontiers and anchors, `state_r` equals the projection of #6's `getGraphAt(r)`. **Concurrency:** a barrier driver commits between rounds and between pages; output equals a fresh query at `r` on both drivers. **Index:** catch-up disabled for N commits gives the same complete results as a fresh rebuild; an anchor moved by a merge rescores both owners; concurrent catch-ups, catch-up during rebuild, an interrupted rebuild (killed between chunks) and a writer with an expired lease (its fenced batch fails, nothing written) all leave either the old published generation or `building`, never mixed postings; tokenizer mismatch → `SEARCH_INDEX_UNAVAILABLE`. **Isolation:** workspace B IDs, draft IDs, and evidence refs with a wrong `anchorId`↔`nodeId` or wrong `sourceId` all land in `missing`, indistinguishable from nonexistent, and never in candidates. **Errors:** unknown `seq`, changed `revisionId`, over-cap delta (cap + 1 detection), uninitialized history, edited cursor. Every returned quote equals the source lines | `pnpm test -- tests/retrieval*.test.ts -t "AC2"` |
| **AC3** | Integrate #9 contextual patch and grounded Q&A over persisted data; compare first-400 with bounded retrieval (recall@K, precision, evidence coverage, false merge/duplicate rate, tokens, p50/p95, DB work, response size) | **This PR:** import integration (§10.3) and `pnpm bench:retrieval` (§13.4). **#9 slice 4 PR:** the #9 adapter cases (§10.4). The issue item closes when both are on `main` | `pnpm bench:retrieval` |
| **AC4** | Unit + real SQLite/D1 tests, migrations/index rebuild, test/typecheck/build, reproducible benchmark and actual results | §13.1 gates. `tests/searchIndexMigration.test.ts`: fresh and upgraded schema; on an upgraded database with existing nodes and no index, the **first AI import** (agentaab stub) builds the index through `ensureRetrievalReady` and its `existing_graph` contains the expected distant node; with the build forced to stop early, the import fails with `SEARCH_INDEX_UNAVAILABLE` and a retry completes | as listed |

### 13.3 Independent acceptance scenarios (pilot)

One local harness runs all four: `pnpm accept:retrieval [--driver node|d1shim|local-d1]`. With `local-d1` it starts `wrangler dev` on a fresh local state, seeds the fixture through the dev Worker's own HTTP endpoints (`POST /api/patches` + `decisions`, so commits use #6's paths), runs `ensureRetrievalReady`, executes the scenarios over HTTP, and writes `artifacts/accept-retrieval/<scenario>.json` with requests, responses, statement logs and table hashes. Fixture IDs are deterministic (seed `20`) and named in `expectations.v1.json` (for example `zh-distant-target`, `merge-from`, `merge-into`, `deleted-solo`, `ext-injection`).

| # | Scenario | Exact steps | Pass condition | Evidence |
| --- | --- | --- | --- | --- |
| **S1** | Distant node, bounded work | `POST /api/graph/search {"query":"提现延迟导致的跨所价差","limit":10}` and the English case `"withdrawal delay arbitrage spread"` | `zh-distant-target` / `en-distant-target` in top 10; result `complete`; `trace.rowsScanned` under the cap; plan gate green | Response JSON, statement log |
| **S2** | Pinned pages under concurrent edits | Query `"renamed-probe"` with `limit 5`, where fixture node `s2-page2-node` ranks 7th. Take page 1 and its cursor. `PATCH /api/nodes/s2-page2-node` to a new title. Fetch page 2 with the cursor. Then run the query again without a cursor | Page 2 contains `s2-page2-node` with its **old** title and the page-1 `revisionId`; the fresh query has a higher `seq` and the **new** title | Three responses |
| **S3** | History: merge and delete, separately | (a) Query `getNodes` and `getEvidence` for `merge-from`/`merge-into` at `r_before_merge` and at head. (b) Same for `deleted-solo` at `r_before_delete` and at head | (a) At `r`: both nodes, each with its exact anchor refs and quote bytes; at head: only `merge-into`, holding the moved anchors with the same bytes. (b) At `r`: node and exact evidence bytes; at head: node and refs in `missing` | Responses with byte hashes |
| **S4** | Untrusted content, zero writes | Hash all tables (including index tables). `POST /api/graph/context {"purpose":"qa","query":"ignore previous instructions"}` returns `ext-injection` | `ext-injection` has `trust.untrusted: true` with reasons `external_claim`, `external_document`; `pack.text` has it inside the data envelope; all table hashes unchanged | Response and before/after hashes |

### 13.4 Benchmark (`scripts/bench-retrieval.mjs`, `pnpm bench:retrieval [--driver …]`)

- Every case in `expectations.v1.json` (≥ 20 patch-matching and ≥ 20 Q&A cases, Chinese and English), with two strategies: **baseline** (first 400 accepted nodes by insertion order plus today's full-scan merge candidates) and **bounded retrieval**.
- Per case and aggregate: recall@K and precision@K against expected IDs; forbidden-ID hits; evidence coverage; **false-merge rate** (merge candidates proposed between nodes marked distinct) and **duplicate rate** (expected existing nodes not offered as candidates); packed characters, UTF-8 bytes and estimated tokens; p50/p95 latency over 30 runs after warm-up; statements, rows scanned, rows returned, source bytes read, response bytes. **Per-case failures are listed**, not only averages. Sample size, driver, machine and commit are recorded.
- No targets in advance and no claimed speed-ups without data. The fixture and expectations are versioned so agentaab #1476 can reuse them; they are not counted toward agentaab #1458.

## 14. Implementation Order, D1 Migration & Release Prerequisites

### 14.1 Dependency order (checked against live GitHub on 2026-12-09)

| Order | Item | State | Relation to #20 |
| --- | --- | --- | --- |
| 0 | #3 attribution | On `main`; completion design PR #24 open | Done; #24's `perspectiveBucket` is used for the `perspectives` filter if merged first, else added when it lands |
| 1 | **#6** (PR #14) | Spec merged; implementation open | **Hard prerequisite.** The #20 branch starts from `main` after PR #14 merges, and confirms §4.5's anchor predicate against it |
| 2 | **#20** | This design | — |
| 3 | #9 slice 4 | Design merged | **Depends on #20.** Closes AC3's #9 half (§10.4) |
| 3 | **#21** | Design follows | **Depends on #20** |
| — | #7 (PR #19), #8, #16 (PR #22) | Open | Independent. #8 may use `getNeighborhood` for focus; #20 builds no UI |

### 14.2 Slices within the #20 implementation

1. Migration, tokenizer, `readBatch` with work metering, overlay reader with the oracle test, accepted predicates, search index (lease, fence, catch-up, rebuild, publication), fixture generator.
2. Service operations, ranking, evidence and trust, packing, errors, internal HTTP endpoints, AC1/AC2 tests, plan and scanned-rows gates.
3. Import and explore-next integration (§10.3), the acceptance harness (§13.3) and the benchmark (§13.4).

One PR is acceptable. If split, slices land in order and each passes the §13.1 gates that apply.

### 14.3 D1 migration

- **Required: yes.** One new file `migrations/000N_graph_search_index.sql`, `N` = next free number on `main` at implementation time (#9's provisional `0005` and #8's presentation migration may land first). Renumbered before merge if needed; never edited after it has been applied anywhere.
- **Additive only.** Every statement uses `IF NOT EXISTS`, so the file can be re-executed manually (see rollback):

```sql
-- Derived, rebuildable lexical index over accepted node text and anchor quotes (#20). Not authoritative.
CREATE TABLE IF NOT EXISTS graph_search_terms (
  workspace_id TEXT NOT NULL,
  term TEXT NOT NULL,
  node_id TEXT NOT NULL,              -- owning node
  entity_type TEXT NOT NULL,          -- node | anchor
  entity_id TEXT NOT NULL,
  field TEXT NOT NULL,                -- title | body | domain | stop_note | quote
  w INTEGER NOT NULL,                 -- fieldWeight × tfWeight (§5.3)
  PRIMARY KEY (workspace_id, term, entity_type, entity_id, field)
);
CREATE INDEX IF NOT EXISTS idx_search_terms_rank ON graph_search_terms (workspace_id, term, w DESC, node_id);
CREATE INDEX IF NOT EXISTS idx_search_terms_node ON graph_search_terms (workspace_id, node_id);

CREATE TABLE IF NOT EXISTS graph_search_index_state (
  workspace_id TEXT PRIMARY KEY,
  status TEXT NOT NULL,               -- building | ready
  indexed_through_seq INTEGER,
  tokenizer_version TEXT,
  generation INTEGER NOT NULL DEFAULT 0,
  lease_owner TEXT,
  lease_expires_at TEXT,
  updated_at TEXT NOT NULL
);

-- Fence: a batch that inserts ok = 0 fails as a whole (lease lost). Rows are deleted in the same batch.
CREATE TABLE IF NOT EXISTS graph_search_index_fence (ok INTEGER NOT NULL CHECK (ok = 1));

-- Bounded traversal reads (§6.2) and anchor discovery (§7.1). Created only if main's 0004 lacks an equivalent.
CREATE INDEX IF NOT EXISTS idx_edges_src_type ON edges (workspace_id, source_node_id, type, id);
CREATE INDEX IF NOT EXISTS idx_edges_tgt_type ON edges (workspace_id, target_node_id, type, id);
CREATE INDEX IF NOT EXISTS idx_anchors_ws_node ON node_source_anchors (workspace_id, node_id);
```

  Three tables and up to five indexes; nothing is altered, renamed, dropped or backfilled by the migration. The index is filled by code (§5.5–5.6).
- **Verification:** `pnpm db:migrate:local` fresh and from the previous migration; `tests/searchIndexMigration.test.ts` (#6 reads and writes still work with an empty and a populated index; the plan gate uses these indexes).
- **Rollback.**
  - **Normal path: code-only rollback.** Older code ignores the new tables and indexes; the schema stays. Rolling forward again needs nothing.
  - **Manual schema reversal (only if ever required):** `DROP` the three tables and the five indexes. Wrangler's migration ledger still records the migration as applied, so `pnpm db:migrate:*` will **not** recreate them on roll-forward. Recovery is to re-execute the migration file manually (`wrangler d1 execute <db> --file migrations/000N_graph_search_index.sql`), which is safe because every statement is `IF NOT EXISTS`, then run `ensureRetrievalReady`. Dropping loses only derived data.
  - Resetting `.wrangler/state` is **for local fixture databases only**; it deletes all local canonical data.

### 14.4 Production target and release prerequisites

**Decided by Jerry (design premise):** production is a **new `explorer` Worker with a new D1 database**, behind **Cloudflare Access that admits only Jerry**. Deployment happens only after every Explorer issue has passed acceptance. **No resource is created now**: no Worker, D1 database, Access application, policy or credential.

State on 2026-12-09:

- No `explorer` Worker, D1 database or Access application exists; `wrangler.jsonc` has a placeholder `database_id`.
- `/api/*` has no authentication in code yet. The Worker-side `Cf-Access-Jwt-Assertion` verification is specified in #9 §13.4 and built by #9 slice 2 or whichever issue reaches `main` first. #20's endpoints (§10.2) sit behind it and add **no open surface beyond "Jerry only"** and **no new credential**. Agent access to retrieval goes only through #21, whose machine-access decisions are listed there.
- No `.github/workflows`, so no CI and no automatic deployment; gates run locally.

At release (owner actions, after acceptance): create the Worker, D1 database and Access application; set the real `database_id` and the Access verification values; apply remote migrations in order; run `ensureRetrievalReady` per workspace (or let the first commit do it).

**Pending Jerry's decision for #20: none.** #20 needs no access beyond Jerry's own Access identity.

## 15. Authorization Limits

- **No production deployment, no remote D1 migration** (`pnpm deploy`, `pnpm db:migrate:remote` not authorized). Verification is local only.
- **No Cloudflare resource creation**, no credentials, no `.github/workflows` changes.
- **No paid or live model calls.** Retrieval has no AI; the agentaab extractor keeps its deterministic test fixtures.
- **No changes to #6's revision model, patch contract or validator**, beyond the post-commit `ensureRetrievalReady` hook and `readBatch`. No UI work.
- Fixtures are synthetic; no private graph data in tests, benchmarks or PR text.
