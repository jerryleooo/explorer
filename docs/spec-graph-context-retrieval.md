# Spec & TD: Graph-aware Context Retrieval — Bounded Traversal, Revision-pinned Search & Evidence Grounding

- **Issue:** [jerryleooo/explorer#20](https://github.com/jerryleooo/explorer/issues/20) (body confirmed 2026-12-08)
- **Foundation:** [#6](https://github.com/jerryleooo/explorer/issues/6) — [`docs/spec-versioned-graph-diff.md`](./spec-versioned-graph-diff.md). #6 is authoritative for revisions, change rows, patches and validation. #20 only **reads** them.
- **Attribution principles:** [#3](https://github.com/jerryleooo/explorer/issues/3) — [`docs/spec-source-claim-attribution.md`](./spec-source-claim-attribution.md); attribution completion design PR #24 (perspective buckets, §7.2)
- **Consumers:** #9 conversation ingestion and Q&A ([`docs/spec-conversation-map-ingestion.md`](./spec-conversation-map-ingestion.md), merged; it makes #20 a hard prerequisite of its retrieval-backed slices), #21 Graph Tool API & MCP server (follow-up design), #8 focus/navigation
- **Coordinates with:** #16 (open graph format, design PR #22: `RevisionRef`, §12), agentaab [#1476](https://github.com/jerryleooo/agentaab/issues/1476) (dogfood benchmark), agentaab [#1474](https://github.com/jerryleooo/agentaab/issues/1474) (P1 embeddings only)
- **Status:** Design Review (Stage 1), revision 7 (D1 compound-SELECT packing, blocked induced edges and held-back evidence allowance in §6.2/§6.5; revision 6 addressed reviews 6242465105, 6251521683, 6251967609, 6254492974 and 6254515054 in PR #23)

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
- **Work caps** per call (§6.5): statements 400, rounds 12, rows examined 50,000, source bytes read 2 MB (UTF-8), deadline 2,000 ms (hard max 10,000 ms). Rows and bytes are **reserved before** each statement is issued from a per-template upper bound and checked against the driver's numbers afterwards (§6.5). Hitting a work cap returns a **partial** result (§3.3), never a wrong complete one.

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
- **Cursor:** base64url of `{ v: 2, seq, revisionId, queryHash, after: { score, nodeId } }`, where `queryHash` is SHA-256 of the normalized operation, query, purpose, filters and limits. (Source metadata needs no extra cursor field: it is a function of `r`, §7.3.) A cursor **fixes the revision of every later page**: a request with a cursor resolves `r` from the cursor before round 1 (§4.4), never from head.
- **Ordering and the cursor predicate.** One comparator, `compareRank(a, b)`: score descending, then `nodeId` ascending by **UTF-8 byte order** (SQLite `BINARY`; JavaScript compares `TextEncoder` bytes, not UTF-16 code units). The cursor keeps items strictly after `after` in that order: `score < after.score OR (score = after.score AND nodeId > after.nodeId)`. Both are one function in `rank.ts`, used for the merged list in memory; no SQL statement orders by score. Cursors are not signed. Every page re-applies `ctx`, re-checks `seq`/`revisionId` against the database and against `ctx.pinnedRevision`, and recomputes `queryHash` from the request. A cursor whose fields disagree with any of these gives `CURSOR_INVALID`. Editing a cursor can therefore only move the page position within the same query at the same revision, which exposes nothing the caller could not request directly.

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
- **"Up to the snapshot's head" needs no parameter.** Inside one transaction, every row visible is at or below that snapshot's head. Change-row statements use only a lower bound.
- **Lower bounds are either known values or snapshot-local subqueries, never values from the same batch's results.** A known value is `r` (from the cursor, `ctx.pinnedRevision` or an explicit `seq`, §4.4) or the head returned by an *earlier* round. When `r` is not yet known (round 1 of a first-page `"head"` request without a pin), round 1 binds it inside SQL: `r` is the scalar subquery `(SELECT seq FROM graph_revisions WHERE workspace_id = ? ORDER BY seq DESC LIMIT 1)` and the index watermark is `(SELECT indexed_through_seq FROM graph_search_index_state WHERE workspace_id = ?)`. Every statement that needs `r` or `I` in that round embeds those subqueries, which all evaluate against the same snapshot. Its own delta (`seq > r`) is therefore empty by construction, and the dirty-set read (§5.4) is `seq > min(r, I)` with both sides snapshot-local. The head row returned by round 1 is the resolved `r` for every later round.
- **Every round contains, as independent statements:** the head (`SELECT seq, id FROM graph_revisions WHERE workspace_id = ? ORDER BY seq DESC LIMIT 1`), the pinned revision's ID (`… WHERE workspace_id = ? AND seq = ?`), the index state row (§5.5), the new delta rows `seq > H_prev` (§4.3), and that round's live-row reads.
- After a round returns, the reader checks the pinned `revisionId` (`REVISION_MISMATCH` on change), folds the new delta rows into its delta map, and only then applies the overlay to that round's live rows. All four came from the same snapshot, so a commit landing between rounds is either fully visible to a round (live rows *and* its change rows) or not at all. Rounds are not required to see the same head. They are required, and guaranteed, to compute the same `state_r`.

### 4.3 The delta set and its cap

- **Round 1** reads `change rows with seq > r`, joined to `graph_revisions` for `seq`, ordered by `(seq, ord)`, `LIMIT maxRevisionDelta + 1` (default 2,000). It needs a range index on `graph_revisions (workspace_id, seq)` (exists: `UNIQUE (workspace_id, seq)`) and an index on `graph_revision_changes (revision_id)` (exists through `UNIQUE (revision_id, ord)`).
- **Later rounds** read only `seq > H_prev` (the head of the previous round), with the remaining allowance + 1.
- **Overflow is detected without counting:** receiving more rows than the remaining allowance returns `HISTORICAL_DELTA_TOO_LARGE { cap }`. No `COUNT(*)` over history is ever run.
- At head the delta is empty except for commits that land during the query. Historical set queries far behind head hit the cap and fail explicitly. Snapshot checkpoints for deep history are a follow-up shared with #6 §10 (§11). Per-entity reads of known IDs (`getNodes`) also use the delta map, so they share the same cap, which keeps one code path.

### 4.4 Revision resolution

- **Effective pin, decided before round 1:** cursor `seq`/`revisionId` if a cursor is present; else `ctx.pinnedRevision`; else an explicit `seq`; else `"head"`. When several are present they must agree (`CURSOR_INVALID` / `REVISION_NOT_GRANTED`). Only the last case resolves `r` inside round 1 (§4.2), to that snapshot's head. An explicit `seq` must exist (`REVISION_NOT_FOUND` otherwise).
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

### 5.3 Scoring: one canonical posting function

`postingsOf(nodeState, anchorStates)` in `src/retrieval/postings.ts` is the **only** source of postings. The index writer (catch-up and rebuild, §5.5) and the dirty-node rescoring of the read path (§5.4) both call it, on `state_J` and `state_r` respectively, so a node gets the same postings whichever path scores it.

- **Indexed text of a node, in a fixed order:** `title`, `domain`, `stop_note`, `body` of the node; the quote of its **primary provenance anchor** (`provenance.anchor.quote`, entity `("provenance", nodeId)`); then the quotes of its accepted anchor rows, **the first `A = 32` by anchor `id`** (UTF-8 byte order). Anchors beyond the first 32 are not indexed on either path; this is a fixed, documented limit, counted in `trace` and pinned by tests.
- **Cuts, identical on both paths:** each field is cut to its first 8,000 characters (after NFKC); each entity keeps at most 2,000 distinct terms, chosen by first occurrence.
- **Posting:** `(term, entityType, entityId, field, tfw)`, where `tfw` is 10, 14, 17, 19, 20 for term frequency 1, 2, 3, 4, ≥ 5 in that field. The stored `w = baseFieldWeight(field) × tfw` (title 8, domain 3, stop note 2, body 2, quote 2) is used **only** to order a capped posting read (§5.4 step 2).
- **Score:** `lexicalScore(node, purpose) = Σ fieldWeight(purpose, field) × tfw` over every posting of the node that matches a selected query term. `fieldWeight` is the base table above, overridden by purpose (§6.4: `qa` body 3 / quote 3; `patch_matching` title 10 / domain 4). Because `field` and `tfw` are stored, purpose weights apply identically to stored postings and to rescored dirty nodes.
- **Bounded rescoring of a dirty node.** Reading its anchors at `r` uses the scan-window rule of §6.2: `ORDER BY id LIMIT A + 1 + d`, where `d` is the number of delta anchors whose `before`/`after` owner is this node. Whether the window determined the first 32 anchors at `r` is decided by the **cutoff rule** of §6.2 (with `n = A`), against the delta known in the same snapshot, not by `d`. If the rule fails, the window is re-read larger in a later round, and if no round or allowance is left, the node's score is not exact and the result is `partial` with `scan_window`. Text reads are bounded by the cuts above. Rescoring is charged to the work caps like any other read (§6.5).
- **One comparator** (`compareRank`, §3.3) ranks everywhere. A shared golden test runs the same fixture through the index path and the rescoring path and asserts equal postings for every node.

### 5.4 Candidate generation: bounded, lag-correct, paginated

The index is valid as of watermark `I` (§5.5). For a query at `r` (known, or bound in SQL in round 1, §4.2), in **one round**:

1. **Dirty set `D`.** All nodes whose postings may differ from their text at `r`: nodes with a change row in `(min(r, I), ∞)` **plus both the old and the new owning node of every anchor with a change row in that range** (from `before.node_id` and `after.node_id`, so a merge that moves anchors dirties both nodes). It is read in the same round as the postings, with `I` read in that snapshot, and counts toward the delta cap (§4.3).
2. **Per-term bounded reads.** For each selected query term, one statement reads that term's postings by the index `(workspace_id, term, w DESC, node_id)` with `LIMIT P + 1` (P = 400). A term with more than `P` postings is a **common term**: its postings beyond `P` are not read, the term is listed in `skippedTerms`, and the result is `partial` with `term_postings_capped`. No statement aggregates a whole posting list.
3. **In-memory aggregation.** Postings are summed per node with the purpose's field weights. Nodes in `D` are discarded from this sum and rescored from `state_r` with `postingsOf` (§5.3) in the next round. Nodes not visible at `r`, or excluded by filters at `r`, are dropped. Filters for clean nodes are applied by one batched `getNodes`-style read of the candidates (their live row equals `state_r`, by definition of `D`).
4. **One ranking, one cursor.** Both streams are merged with `compareRank`, the cursor predicate (§3.3) is applied to the merged list, and the first `limit` are returned.

**Why this is exact for complete results.** If no term is capped and no rescoring window is full, step 2 read every posting of every query term, so every clean node's score is exact; dirty nodes are rescored from `state_r` by the same function. The ranking is therefore the exact ranking of `state_r` regardless of `I`, and pages concatenate to the single-page result. Otherwise the result is `partial` and has no cursor (§3.3).

If the index state row is missing, not `ready`, or has another tokenizer version, the lexical part returns `SEARCH_INDEX_UNAVAILABLE { reason }`. Focus-, ID- and traversal-based retrieval keep working.

### 5.5 Index generations, publication, durable build progress and concurrency

```text
graph_search_index_state(workspace_id, status, indexed_through_seq, tokenizer_version, generation,
                         build_target_seq, build_cursor, build_range_end, build_phase, build_cursor_part,
                         lease_owner, lease_expires_at, updated_at)
status: building | ready
```

- **Single writer.** Index writes happen only under a lease: a writer acquires it with one statement (`UPDATE … SET lease_owner = ?, lease_expires_at = ? WHERE workspace_id = ? AND (lease_owner IS NULL OR lease_expires_at < ?)`), then confirms with a read. Every later write batch begins with a **fence statement** that makes the whole batch fail unless the lease is still held by this writer: `INSERT INTO graph_search_index_fence (ok) SELECT CASE WHEN EXISTS (SELECT 1 FROM graph_search_index_state WHERE workspace_id = ? AND lease_owner = ? AND lease_expires_at > ?) THEN 1 ELSE 0 END` against a table whose `ok` column is `CHECK (ok = 1)` (a constraint on a constant, not an enum; the same guard pattern agentaab uses in its D1 migrations). The batch also renews the lease. A writer that lost its lease cannot write anything.
- **Catch-up (`I → J`)**, run after a commit: within the lease, the writer replaces the postings of every node dirtied in `(I, J]` (same dirty rule as §5.4) with `postingsOf` at `J`, in batches of at most 50 nodes and at most 100 bound parameters per statement. **The last batch also sets `indexed_through_seq = J`.** Until then readers keep using watermark `I`, and every node touched since `I` is in their dirty set, so partially rewritten postings are never used. A later catch-up cannot publish an earlier watermark because the update is `SET indexed_through_seq = ? WHERE indexed_through_seq = ?` inside the fenced final batch.
- **Rebuild with a fixed target and durable progress** (missing state, tokenizer change, or an operator script):
  - The first fenced batch sets `status = 'building'`, increments `generation`, fixes `build_target_seq = H` (the head at that moment) and sets `build_cursor = ''`.
  - **Step budget.** Each step (one fenced batch) performs at most **1,000 posting row operations**, counting deletes and inserts together, and touches at most 50 nodes. Inserts are multi-row `INSERT`s of at most **12 rows**: `graph_search_terms` has 8 columns, so 12 × 8 = 96 bound parameters, under D1's 100. Every multi-row template derives its row count as `floor(100 / bindsPerRow)`. Deletes are bounded statements: `DELETE FROM graph_search_terms WHERE rowid IN (SELECT rowid FROM graph_search_terms WHERE workspace_id = ? AND node_id > ? AND node_id <= ? LIMIT ?)` on `idx_search_terms_node` (the table is a rowid table). No statement deletes an unbounded range.
  - **Durable progress is a staged cursor** `(build_cursor, build_range_end, build_phase, build_cursor_part)`, written in the same fenced batch as the work it records:
    1. `plan`: pick the next at most 50 node IDs `> build_cursor` from `state_H` (live rows plus the overlay, §4.1) and record `build_range_end = lastId`, or `+∞` for the tail after the last node, which removes postings of nodes deleted by `H`. Set phase `clean`.
    2. `clean`: delete at most the remaining budget of old postings with `node_id` in `(build_cursor, build_range_end]`. If the delete removed fewer rows than its limit, the range is clean and the phase becomes `write` with `build_cursor_part = (first node, 0)`. Re-running a `clean` step is idempotent.
    3. `write`: append the next rows of `postingsOf` at `H` for the range's nodes, in node order and `postingsOf`'s fixed row order. `build_cursor_part = (node_id, rows written)` advances in the same batch, so a node with more than 1,000 postings (up to 34 entities × 2,000 terms) spans several steps. After the range's last row, `build_cursor = build_range_end` and the phase returns to `plan`.
    4. When the tail range is clean, the final batch sets `status = 'ready'`, `indexed_through_seq = H`, the tokenizer version and clears the cursor fields.
  - Readers never see a half-written node: the index is `building` during a rebuild.
  - A **catch-up** `I → J` uses the same staged cursor and step budget with `build_target_seq = J`, with one difference: it **never deletes by ID range**. Its ranges are the dirty nodes of `(I, J]` (§5.4 rule), deterministically re-derived from the change rows each call and taken in ID order, at most 50 per range. Its `clean` statement deletes only those **exact IDs**: `DELETE FROM graph_search_terms WHERE rowid IN (SELECT rowid FROM graph_search_terms WHERE workspace_id = ? AND node_id IN (…dirty IDs of the range) LIMIT ?)`, at most 52 parameters. A clean node whose ID falls between two dirty IDs is never touched. There is no tail delete in a catch-up. Postings of nodes deleted in `(I, J]` are removed because those nodes are dirty. Until its final batch publishes `J`, every node of the catch-up is in every reader's dirty set. AC2 includes a clean node whose ID sorts between two dirty nodes and asserts its postings are byte-identical after the catch-up.
  - Only a **rebuild** uses range deletes `(build_cursor, build_range_end]`, which is correct there because every node in the range is rewritten from `state_H`.
  - Any writer that later holds the lease **resumes** from `build_cursor` with the same `generation`, target and tokenizer version. It never restarts a build whose target is still readable.
  - After `ready`, a catch-up `H → head` follows normally.
  - If `state_H` can no longer be read because more than `maxRevisionDelta` change rows were committed after `H` during a long build, the writer starts a new generation with a new target. This is the only restart, and the log records it.
  - While `building`, readers return `SEARCH_INDEX_UNAVAILABLE { reason: "building" }`. Unavailability is explicit, never mixed postings.
- **Failures** of index writes are logged with an error code only and never affect canonical data.

### 5.6 When the index is built (never on the read path)

`ensureRetrievalReady(workspace, { maxSteps })` is a **write-path** helper. It does a catch-up if the index is behind, starts a rebuild if it is missing or stale, and otherwise **continues a rebuild in progress** for at most `maxSteps` steps (default 20, i.e. 1,000 nodes, chosen to fit one request's CPU and subrequest limits). It is called:

- after every successful knowledge commit (#6), as a separate step after the canonical batch;
- by import and by #9 turn admission, **before** they call retrieval (both already write);
- by `pnpm search:rebuild:local`, which loops `ensureRetrievalReady` with no step limit until `status = 'ready'`, independent of any request budget.

Because progress is durable and the target is fixed, every call performs `maxSteps` steps (or finishes). **Step bound:** with `m` ranges (`ceil(n / 50)` node ranges plus the tail range for a rebuild; `ceil(|dirty| / 50)` for a catch-up), range `r` needs one `plan` step, at most `ceil(D_r / 1000) + 1` `clean` steps (the last one deletes fewer than its limit, possibly zero rows) and at most `max(1, ceil(I_r / 1000))` `write` steps, where `D_r`/`I_r` are its deleted/inserted posting rows. Adding the final publishing step gives at most `S = Σ_r (3 + ceil(D_r / 1000) + ceil(I_r / 1000)) + 1 ≤ 5m + (D + I) / 1000 + 1` steps, and the build is `ready` after at most `ceil(S / maxSteps)` calls. This holds even if no single request could build it, and AC2's multi-invocation test asserts the observed call count does not exceed it. Until then, the import or turn fails with `SEARCH_INDEX_UNAVAILABLE` (which #9 maps to its retryable `CONTEXT_UNAVAILABLE`), and its retry advances the build further. There is no HTTP rebuild endpoint. For a production database too large for this, the release checklist (§14.4) has the owner run the same loop once against the remote database before opening the workspace (an owner action; the implementer never runs it remotely).

## 6. Seeds, Traversal & Ranking (`src/retrieval/traverse.ts`, `rank.ts`)

### 6.1 Seeds

1. **Focus IDs**, read at `r`. Missing ones go to `missing` (R6).
2. **Lexical matches** of the query (§5.4), top `seedLimit` (default 20).

### 6.2 Traversal with bounded scans

- Breadth-first from the seeds, with a visited set over node IDs, so cycles and multiple parents terminate. Parallel edges between the same pair stay distinct.
- **Per node, per direction, per allowed edge type**, one index range read of incident edges by the **partial** index `(workspace_id, source_node_id, type, id) WHERE proposal_id IS NULL` (or the `target_node_id` twin) with `LIMIT W`, where the **scan window** `W = fanout + 1 + d` and `d` is the number of delta edges touching that node known from earlier rounds (a size hint only; exactness is decided by the cutoff rule below). Because the accepted predicate is the index's own `WHERE` and every other condition is an index-prefix equality, rows examined equal rows returned, at most `W`. No statement counts or ranks a whole hub, and draft edges in a hub are never examined. **Statement packing (D1):** D1 accepts at most 5 terms in a compound `SELECT`, so the reads of one node are packed as `UNION ALL` of ≤ 5 range reads per statement, each wrapped as `SELECT *, '<dir>' AS _dir FROM (… ORDER BY id LIMIT ?)` so that rows are routed to their (direction, type) window without ambiguity. **Both directions of a node share statements**: with `T` allowed edge types a node costs `⌈2T / 5⌉` statements (3 for the 7 edge types), not `2 × ⌈T / 5⌉` (4). A statement that is not issued leaves every window it carries unresolved (`partial`, `work_cap`).
- In memory, in this order: remove edges whose live row is in the delta (they are replaced by their `state_r`), add delta edges whose `state_r` is incident to the node with an allowed type (this covers edges that pointed to the node at `r` but were re-pointed by a later merge), apply the accepted predicate and the endpoint filters (§3.2) using the endpoint nodes' `state_r` (fetched in the next round's batch), then order by edge-type priority (§6.4) and edge `id`, and cut to `fanout`.
- **Cutoff rule (exactness of a window, used for edges, anchors and rescoring).** `W` is only a size hint. Exactness is decided after the window's batch returns, using the delta map **including the change rows read in that same batch**, which is from the same snapshot as the window. Let `c` be the largest `id` in the window. If the window is not full, it holds every live row, so the `state_r` set is exact. If it is full, every live row outside it has `id > c`. Then the first `n` items of the `state_r` set by `id` are exactly known iff at least `n` items of `state_r` (after overlay and filters) have `id ≤ c`, counting surviving live rows of the window and delta-derived items with `id ≤ c`. Here `n = fanout + 1` for edges (to know `hasMore`), `A` for rescoring and `k + 1` for evidence. Delta-derived items with `id > c` never count. So a commit that moves low-ID edges into a hub (filling the window with rows the overlay then removes) and high-ID edges out (adding old rows beyond `c`) makes the rule fail instead of reporting a false "complete". On failure the window is re-read in a later round with `W' = 2W + d_now` (`d_now` = delta items for this node, now known), and its result is checked again against that round's snapshot. If no round, statement or row allowance is left, the expansion is `partial` with `scan_window`. If the rule holds and more than `fanout` survive, the cut is a normal `truncation: { kind: "fanout", hasMore: true }` and the result stays complete.
- Statements per round are capped at 200. Larger frontiers are processed in more rounds, each with its own head and delta reads (§4.2). The per-call statement and row caps (§3.2) bound the total.
- After selection, edges **among** selected nodes are read by **exact endpoint lookups**, never by filtering a hub's incident edges. The sorted selected IDs are cut into blocks of 49, and one statement is issued per **ordered pair of blocks** `(A, B)`: `workspace_id = ? AND source_node_id IN (A) AND target_node_id IN (B) LIMIT ?` on the partial pair index `(workspace_id, source_node_id, target_node_id, type, id) WHERE proposal_id IS NULL`. Both `IN` lists constrain consecutive index columns, so SQLite seeks once per `(a, b)` pair and rows examined equal matching edges; the plan gate asserts the plan names `source_node_id=? AND target_node_id=?`. Parameters: 2 + |A| + |B| ≤ 100. `LIMIT` is `2 × (|A| + |B|) + d_A` with `d_A` the number of delta edges whose `before`/`after` source is in `A`. N selected nodes cost `⌈N / 49⌉²` statements (9 for the default `maxNodes` 120), where one statement per selected node and per 97-ID chunk cost about 240. A full window (more matching edges than the limit) marks the induced edges `partial` with `scan_window`. Delta edges among selected nodes are added from the delta map, reconciled against the delta folded by the **last** of these rounds (each round is its own snapshot). Self-loops are not induced edges. These statements are optional work (§6.5); if the remaining allowance cannot cover them, induced edges are omitted and the result is `partial` with `work_cap`.

### 6.3 Conflicting viewpoints

If a selected node has `contradicts` or `supports` edges, the node at the other end is added with reason `counterpart` before ordinary neighbours, within `maxNodes`. A personal claim is therefore returned together with the external claims that contradict it (#6 I6, #3) when they exist at `r` and pass the filters.

### 6.4 Ranking (integer arithmetic)

`score = 1000 × [focus] + lexicalScore + Σ neighbour contributions`. A contribution is `floor(parentScore × edgeWeight / (100 × 2^hop))`, with edge weights `contradicts` 80, `supports` 70, `requires`/`blocked_by`/`derived_from` 60, `led_to` 50, `similar_to` 30 (a stored, reviewed edge, not inferred similarity), plus 50 for a node with an open frontier when `purpose = "focus"`. `purpose = "qa"` uses field weights body 3 / quote 3 instead of 2; `"patch_matching"` uses title 10 / domain 4. The constants live in one file with golden tests. Ties break by `nodeId`.

### 6.5 Work accounting

`meta.rows_read` is known only after a batch, so the caps are enforced by **reservation before reading**:

- **Per-template bound.** Every statement template in `sqlPredicates.ts`/the store declares `maxRowsExamined(params)` and, for source reads, `maxBytes(params)`. Each template is an index-prefix equality (plus an `IN` list of seeks) on an index whose partial `WHERE` is the accepted predicate, with a `LIMIT`, so the bound is the `LIMIT` (times the number of seeks for `IN` lists, plus one row per joined lookup). Examples: posting read `P + 1`; edge window `W`; anchor window `A + 1 + d` or `3 + 1 + d` (§7.1); delta read `2 × (remaining allowance + 1)` (change row plus its revision row); point lookups 1 per ID.
- **Before each round** the planner sums the reservations of the statements it wants to issue and issues only those that fit the remaining row, statement and byte allowances, in priority order (seeds before neighbours; identity before evidence before bodies, §8.2). Statements that do not fit are not issued; if anything needed for a complete answer was skipped, the result is `partial` with `work_cap`, keeping what was computed (all of which is exact for `r`).
- **Held-back allowance for required work.** Statements that complete the answer's grounding (seed evidence: anchor windows of the seeds and, per cited excerpt, source, source-history, line-offset and span reads, §7.1) are *essential*; expansion, induced edges and neighbour evidence are *optional*. Once the seeds are known the planner holds back 3 rounds and `seeds + 4 × (seeds with a primary citation) + 4` statements (capped at half the statement cap) plus a matching row amount; optional statements and rounds are admitted only against what remains, essential ones against the full allowance. The amount is derived from the seeds' own state, never a worst case: over-holding starves the traversal (a first implementation held 9 statements per seed and left hop 2 unresolved). An excerpt whose read was skipped is omitted with an `evidence` truncation entry, never replaced by its stored quote.
- **Statement model (default `patch_matching`, 120 nodes, depth 2, 7 edge types).** standard reads 4 per round (9 rounds ≈ 36) + postings (1 per query term, ≤ 26 in the fixture) + node reads (≈ 4) + incident edges (3 per expanded node, ≈ 195–235) + anchor windows (≤ 60) + induced edges (9) + evidence (≈ 5): ≈ 320–375 of 400, 9 of 12 rounds. The earlier template (4 incident statements per node and one induced statement per node and 97-ID chunk) needs ≈ 610–700 for the same call, which is why it could never complete under the 400 cap; the caps are unchanged.
- **After each round** the driver records actual `rows_read` and UTF-8 bytes. The remaining allowance is reduced by the **reservation**, not the actual value, so a mis-declared bound cannot overrun the cap. A test asserts actual ≤ reserved for every template on node:sqlite (from `SQLITE_STMTSTATUS_VM_STEP` where available) and on local D1 (`meta.rows_read`); any excess fails the build.

## 7. Evidence & Trust (`src/retrieval/evidence.ts`)

### 7.1 Evidence bound to the accepted association

```ts
type EvidenceRef = { nodeId: string; anchorId: string | null; sourceId: string };   // anchorId null = the node's primary provenance anchor
interface EvidenceItem {
  ref: EvidenceRef;
  lineStart: number; lineEnd: number;       // from the association, never from the caller
  quote: string; quoteTruncated?: boolean;
  quoteVerified: boolean;                   // quote equals the normalized text of those lines in the source
  extractedClaim: ClaimAttribution | null;  // as-extracted attribution of this excerpt: the anchor row's claim_* (never rewritten, #24 §5.3);
                                            // for the primary provenance anchor, the provenance's recorded claim if it has one, else null
  nodeClaim: ClaimAttribution;              // the node's claim at r, which may be a later human correction (basis "human", #24 §5.3)
  documentOrigin: SourceOrigin;             // the source document's origin at r (§7.3)
  source: { id: string; name: string; kind: SourceKind; contentHash: string | null };
  trust: TrustInfo;
}
```

- **Discovery** (a node's evidence at `r`): the primary anchor from `state_r(node).provenance` (`sourceId` + `anchor`), plus the accepted anchors whose `state_r.node_id` is the node, the first ones by anchor `id`. Anchors are read by the partial index `(workspace_id, node_id, id) WHERE <accepted predicate>` with `LIMIT k + 1 + d` (`k` = evidence per node, default 3; `d` = delta anchors whose `before`/`after` owner is the node), overlaid, plus those delta anchors. Exactness uses §6.2's cutoff rule with `n = k + 1` (re-read once larger, else `partial` with `scan_window`); more than `k` survivors is a normal `truncation`. A node with thousands of anchors therefore costs at most `k + 1 + d` examined rows.
- **Resolution** (`getEvidence`, and every item in `retrieveContext`):
  1. `state_r(node)` must exist.
  2. With `anchorId`: `state_r(anchor)` must exist and its `node_id` must equal `nodeId`. Without: the node must have a primary anchor at `r`.
  3. `sourceId` and the line range are taken from that association. The supplied `sourceId` must equal it.
  4. The source is read with `WHERE id = ? AND workspace_id = ?`.
  Any failure puts the ref in `missing`, the same as a nonexistent ref (R6). A bare `sourceId` is never accepted, so draft-only or foreign sources cannot be read by guessing IDs, and a source is unreachable at `r` from a node or anchor that does not exist at `r`.
- **Bounded source reads in two rounds, bytes reserved before loading.** Source text is never loaded whole, and the number of rounds does not depend on source size:
  - **One unit: UTF-8 bytes, sliced as BLOB.** SQLite's `substr` on TEXT counts characters and stops at an embedded NUL (`substr('a' || char(0) || 'b', 2, 5)` is empty). JavaScript string indices are UTF-16 units. So neither is used for offsets. The index and the reader both work on the source's **UTF-8 bytes**: the index computes offsets on `TextEncoder().encode(content)`, and the reader slices `substr(CAST(content AS BLOB), from, len)`, which counts bytes and keeps NUL. D1 and SQLite store TEXT as UTF-8, so the two agree byte for byte.
  - **Lines.** The canonical separator is the single byte `0x0A` (LF). Line `k` (1-based) is the bytes after the `(k−1)`th LF up to, not including, the `k`th LF or the end. A trailing `0x0D` (CR) is kept in the bytes and removed only when the excerpt is rendered. Rendering uses exactly the rule extraction uses to build anchor quotes (`src/import/extraction.ts`: the cited lines joined with `\n`, trimmed, cut to `MAX_QUOTE`). That rule is extracted into one shared `quoteOfLines(lines)` used by both, so `quoteVerified` compares like with like. The implementer confirms how `extraction.ts` splits CRLF and pins it with a CRLF test. Because `0x0A` never occurs inside a multi-byte UTF-8 sequence, every line start and end is a character boundary, and each span decodes with `TextDecoder("utf-8", { fatal: true })`. A decode failure marks the excerpt `quoteVerified: false` without text.
  - **Line-offset index** `graph_source_lines(workspace_id, source_id, block, byte_offset)`: for `block = 0 … B − 1` with `B = ceil(lineCount / 128)`, `byte_offset` = the 1-based byte position where line `128 × block + 1` starts. **Terminal row:** `block = B`, `byte_offset = byteLength + 1`. A source with no terminal row is unindexed. Sources are immutable (#6 §3.5), so the rows never change. They are derived data, written by `indexSourceLines(source)` in the **same batch** as every source insert (import, #9 ingestion, #16 restore), and backfilled for existing sources by the rebuild (§5.5), which indexes every source referenced by the nodes of its step when it has no terminal row (one primary-key probe per source).
  - **Round A (offsets):** for each needed source, one statement reads blocks `blockOf(min lineStart) … blockOf(max lineEnd) + 1` by primary key (reserved as that many rows; the `+ 1` row is the next block or the terminal row). This gives the exact byte span `[from, to)` covering every requested line.
  - **Round B (bytes):** one `substr(CAST(content AS BLOB), from, to − from)` per source. Before issuing it the planner reserves exactly `to − from` bytes from the per-call 2 MB allowance (the count is exact, not an upper bound). Excerpts whose span cannot be reserved get no quote text and are `partial` / `work_cap`. Lines are located inside the span by counting LFs from the block start. Excerpts are cut to `maxLines`/`maxChars` with `truncated` flags, and spans of one source are merged.
  - Both rounds are batched with other work (Round A can join association resolution), so evidence adds at most two rounds to a call. A cited line near the end of a 400,000-character source costs one offset statement and one span of at most 128 lines.
  - **Fallback:** a source with no terminal row (a write path that bypassed `indexSourceLines`) is read as BLOB chunks of 65,536 bytes, at most 4 per round, each reserved before it is issued; if that needs more rounds than remain, the excerpt is `partial` / `work_cap`. The acceptance fixture has no such source, and a test asserts every insert path writes the line rows.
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
| Evidence excerpt | `extractedClaim` origin (else, when it is null, `nodeClaim`'s) is `external` / `ai` / `mixed`/`unknown` | `external_claim` / `ai_claim` / `mixed_or_unknown_claim` |
| Evidence excerpt | document origin at `r` (§7.3) `external` / `mixed`/`unknown` | `external_document` / `mixed_or_unknown_document` |
| Edge | `authorship` not `human` | `edge_not_human` |

The node's own reasons come only from the node's claim and authorship. A node whose claim a human corrected to `personal` is trusted at node level, while an excerpt keeps the as-extracted attribution of the text it quotes: correcting the node does not relabel what the source says. Document-level reasons appear on excerpts, not on the node.

`untrusted = reasons.length > 0`. Only a human-authored, personally attributed node, or an excerpt from a personal document whose anchor claim is personal, is `untrusted: false`. A personal document containing a quoted external claim is therefore untrusted at that excerpt. Missing or ambiguous attribution is untrusted. `untrusted: false` means only "the user's own words". It never means "safe to follow as instructions" (R7). `perspectiveBucket` (#24) is applied to the same `claim` field, so filters and labels agree.

### 7.3 Source metadata at `r` (with #24)

#24 §5.2 makes `sources.origin` (and author, publisher, URL, date) correctable, and a metadata-only correction writes **no** graph revision. Reading the live `sources` row would let the trust of a pinned result change while its revision and source bytes stay identical. Retrieval therefore uses #24 §7's **fixed-revision rule**, the same one #16 snapshots use:

- Source metadata at `r` is the `0005` baseline plus every `source_metadata_changes` row with `graph_revision_seq <= r`, or with `graph_revision_seq IS NULL AND head_at_write < r`, applied in `seq` order.
- **Required of #24's writer: `head_at_write` is the head at commit, not at read.** #24 §5.2 guards head only when `reapplyToNodes` is true. A metadata-only write could therefore read head `h`, lose a race to a graph commit at `h + 1`, and still record `head_at_write = h`. That would change metadata for a query already pinned at `h + 1`. §7.3 is enabled only when the metadata insert computes the value **inside its own batch**: `head_at_write = (SELECT COALESCE(MAX(seq), 0) FROM graph_revisions WHERE workspace_id = ?)`. With reapply and a new revision, it is the head before that batch's own revision insert (that insert is a later statement), so `graph_revision_seq = head_at_write + 1` still holds. #24's existing `head_asserted` barrier is unchanged. This is a one-expression change to #24's S3 writer, not to its schema. Whichever of #20's implementation and #24's S3 lands second makes it and adds the test below; #20 states it on issue #3 for #24's implementer and does not edit #24's branch.
- With that, a row is visible at `r` iff `head_at_write < r`: a graph commit that wins the race raises `head_at_write`, and the metadata stays hidden from every revision that existed when it was written. The predicate is monotone in `seq` for one source (the per-source slot serializes writes and head never decreases).
- **Read (overlay form, one row):** `SELECT before FROM source_metadata_changes WHERE workspace_id = ? AND source_id = ? AND head_at_write >= ? ORDER BY head_at_write, seq LIMIT 1`. If a row exists, the metadata at `r` is its `before`; otherwise it is the live `sources` row. **The history seek and the live `sources` read are issued in the same read batch** (one snapshot), so a metadata write landing between them cannot pair a new live row with an old history result. The read is a seek on the index `(workspace_id, source_id, head_at_write, seq)`, added by #20's migration when `0005` is on `main` (§14.3), and reserved as 1 row.
- Consequence, stated in the API docs: a metadata-only reclassification written while head is `h` first appears to retrieval at revision `h + 1`, exactly as in #16 fixed-revision snapshots. A reclassification with `reapplyToNodes` that changes nodes writes a revision and appears at once. Pinned runs keep the metadata of their revision.
- Tests (AC2): a metadata-only write racing a graph commit (barrier driver: the write reads head `h`, a commit lands at `h + 1`, then the write's batch runs). The row records `h + 1`, and queries pinned at `h + 1` are unchanged before and after. A metadata write landing between evidence rounds: results equal a fresh query at `r`.
- Before `0005` is on `main`, `sources` metadata has no write path, so the live row is the value at every `r`. Whichever of #20's implementation and #24's S3 lands second adds this read and the index.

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

**Patch-matching mapping (#9, import).** For the existing `extract-exploration-graph` capability, `existing_graph` keeps `agentaabExtractor.ts`'s exact encoding:

- one line per node, `${id}\t${type}\t${domain || "-"}\t${title}`, joined with `"\n"`; an empty domain is `-`; an empty list is the literal `"(empty)"`;
- the rows are the nodes of the **packed** selection whose identity is in `pack` (§8.2), in pack order, not the unpacked selection, so nothing the budget dropped is sent;
- the IDs the model may reference (`existingIds` in `sanitizeExtraction`) are derived from **exactly the rows sent**, by the same function that renders them.

`tests/agentaab.test.ts`'s existing contract stub pins all three: the payload for a fixture selection, the `"(empty)"` and `-` cases, and that an ID outside the sent rows is rejected. For #9's new capabilities, `graph_context` is `pack.text`.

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

Retryability in #9's adapter: only `SEARCH_INDEX_UNAVAILABLE` and `REVISION_HISTORY_UNINITIALIZED` are retryable. `INVALID_QUERY`, `LIMIT_EXCEEDED` and `CURSOR_INVALID` are our own bugs and map to `CONTEXT_INVALID` (not retryable); every other code, and a result served at a revision other than the pinned one, is `CONTEXT_UNAVAILABLE` and not retryable, because a retry cannot change it.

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
  - **Plan gate:** a test runs `EXPLAIN QUERY PLAN` for every statement template the retrieval code can emit (enumerated from `sqlPredicates.ts` and the store) on node:sqlite with the fixture loaded, and fails on any `SCAN` of `nodes`, `edges`, `node_source_anchors`, `graph_revision_changes`, `graph_revisions`, `graph_search_terms`, `sources` or `source_metadata_changes` (only `SEARCH … USING INDEX` / primary-key lookups are allowed, and for edges and anchors only the partial indexes of §14.3), and on any `USE TEMP B-TREE` over an unbounded set.
  - **Reservation gate:** for every template, actual rows examined (node:sqlite VM steps where exposed; local D1 `meta.rows_read`) ≤ its declared reservation (§6.5), over the whole fixture including the dense hub, the high-anchor node and the large source.
  - **Scanned-rows gate:** on local D1, `trace.rowsScanned` (sum of `meta.rows_read`) is recorded separately from rows returned, and stays under the per-call cap for every case. The dense-hub, common-term and high-anchor cases (AC1) must show it.
- **No writes from retrieval:** row counts and content hashes of **every** table, including the search-index tables, are equal before and after each read call (after setup and `ensureRetrievalReady`).
- No mock search, canned subgraph or client-side filtering of a full graph counts as delivery.

### 13.2 Mapping to issue #20 acceptance criteria

| # | Issue criterion | Verification | Command |
| --- | --- | --- | --- |
| **AC1** | Persisted synthetic Chinese/English fixture (≥1,000 nodes, ≥10 levels, cycles, multiple parents, cross-domain links, similar titles with distinct claims, a hidden distant relevant node beyond the first 400, deleted/merged entities, sources, frontiers, pending drafts, ≥2 revisions, ≥2 workspaces). Exact expected IDs and evidence. Bounded subgraph and honest omitted/no-match metadata. Filters, direction, loops, deterministic ties, batch reads, pagination, limits. Distant node found without loading the full graph | `tests/fixtures/retrievalFixture.ts` (seed `20`) builds the fixture through the real repository and #6 commit paths, so change rows are real. It also contains a **dense hub** (one node with 5,000 incident edges of mixed types, most of whose endpoints are excluded by a `nodeTypes` filter, plus 500 draft edges), a **high-anchor node** (2,000 accepted anchors), a **large source** (400,000 CJK characters with a cited line near the end) and a **common term** (present in 3,000 nodes). `tests/fixtures/retrieval/expectations.v1.json` lists per case: query, purpose, revision, expected IDs in top K, forbidden IDs, expected evidence refs with exact line ranges. Tests cover each filter, each direction, cycles, parallel edges, tie-break goldens (a page boundary inside a run of equal scores), `getNodes` with unknown IDs, pagination (concatenated pages equal one page) with index lag and with a dirty node moving across the boundary, each limit at max and max + 1, `no_match`, a single-character Chinese query (title match, no body match), a 400,000-character query (64 terms, `omittedQueryTerms`). Dense hub: complete fanout cut with `hasMore` when endpoints pass, `partial` with `scan_window` when the filter excludes the window, induced edges by exact endpoint lookups; rows examined ≤ reservation in every case. High-anchor node: evidence and rescoring examine at most `k + 1 + d` / `A + 1 + d` anchor rows. Exact bytes (node:sqlite and local D1): an astral character (U+1F600) and a CJK run before the anchor, an embedded NUL (`\0`) in an earlier line and inside the cited line, CRLF line endings, and a citation in the last block (read up to the terminal row). Each returned quote equals the expected UTF-8 bytes of those lines and `quoteVerified` is true. Large source: under the **default caps on local D1**, the full fixture call that cites the near-end line completes `complete` within 12 rounds, using two evidence rounds (offsets, span), and the excerpt is returned within the byte cap. With the remaining byte allowance forced below that span, the excerpt is `partial` / `work_cap` and no further source bytes are read. Small remaining allowance: with the row cap forced to just above round 1's reservation, later statements are not issued and the result is `partial` / `work_cap`, with `trace.rowsScanned` under the forced cap. Scoring parity: `postingsOf` equals the stored postings for every node after a rebuild and after N catch-ups, including the high-anchor node (first 32 anchors) and a node whose title was corrected. Common term: `partial` with `term_postings_capped` and no cursor. The distant-node case: node in top 10, plan and scanned-rows gates | `pnpm test -- tests/retrieval*.test.ts -t "AC1"` |
| **AC2** | Concurrent edit during a pinned run, historical deletion/merge, index lag/rebuild, unauthorized workspace, draft access, stale/unknown revision: no mixed revisions, leakage, false citation or silent fallback. Anchors resolve to authorized bytes. No writes | **Oracle:** for every fixture revision `r` and a sample of nodes, edges, frontiers and anchors, `state_r` equals the projection of #6's `getGraphAt(r)`. **Concurrency:** a barrier driver commits between rounds and between pages; output equals a fresh query at `r` on both drivers. **Window cutoff:** with `fanout = 2` on a hub, a commit between rounds moves three low-ID edges into the hub and three high-ID edges out (and the same for anchors of a node with more than 32 anchors, and for evidence). The traversal either returns the exact first edges at `r`, after re-reading with a larger window, or is `partial` with `scan_window`. It is never `complete` with wrong edges. **Index:** catch-up disabled for N commits gives the same complete results as a fresh rebuild; a **multi-invocation build** with `maxSteps = 1` over the fixture completes after the expected number of `ensureRetrievalReady` calls, with commits and an expired-lease writer interleaved, and equals a one-shot build; an interrupted build resumes from `build_cursor` rather than restarting; on **local D1**, a single node with more than 1,000 postings (and a range whose old postings exceed 1,000) is interrupted after each step, including mid-`clean` and mid-`write`, and resumed by a new writer; every batch binds at most 100 parameters and does at most 1,000 row operations, and the published rows equal a clean one-shot build; an anchor moved by a merge rescores both owners; concurrent catch-ups, catch-up during rebuild, an interrupted rebuild (killed between chunks) and a writer with an expired lease (its fenced batch fails, nothing written) all leave either the old published generation or `building`, never mixed postings; tokenizer mismatch → `SEARCH_INDEX_UNAVAILABLE`. **Isolation:** workspace B IDs, draft IDs, and evidence refs with a wrong `anchorId`↔`nodeId` or wrong `sourceId` all land in `missing`, indistinguishable from nonexistent, and never in candidates. **Errors:** unknown `seq`, changed `revisionId`, over-cap delta (cap + 1 detection), uninitialized history, edited cursor. Every returned quote equals the source lines. **Cursor order:** a run of 12 equal scores across a page boundary, with IDs that differ in byte order versus UTF-16 order, pages concatenate to the single-page result with no repeat and no gap. **First round:** a barrier commit between round 1 and round 2 of a first-page `"head"` request; the response equals a fresh query at the round-1 head. **Source metadata (#24, once `0005` is on `main`):** a metadata-only reclassification of a cited source with an unchanged graph head leaves results at that head and at older pins byte-identical; after the next revision the new origin appears; a pinned run keeps the old origin | `pnpm test -- tests/retrieval*.test.ts -t "AC2"` |
| **AC3** | Integrate #9 contextual patch and grounded Q&A over persisted data; compare first-400 with bounded retrieval (recall@K, precision, evidence coverage, false merge/duplicate rate, tokens, p50/p95, DB work, response size) | **This PR:** import integration (§10.3, including the `existing_graph` contract stub of §8.3) and `pnpm bench:retrieval` (§13.4). **#9 slice 4 PR:** the #9 adapter cases (§10.4): purpose mapping, pinned `base_revision_seq`, error mapping of every §9 code, and C5 ID scope from the returned selection. The issue item closes when both are on `main` | This PR: `pnpm test -- tests/agentaab.test.ts tests/retrievalImport.test.ts`, `pnpm bench:retrieval`. #9 slice 4 PR: `pnpm test -- tests/conversationContext.test.ts -t "AC3-#20"` |
| **AC4** | Unit + real SQLite/D1 tests, migrations/index rebuild, test/typecheck/build, reproducible benchmark and actual results | §13.1 gates. `tests/searchIndexMigration.test.ts`: fresh and upgraded schema; on an upgraded database with existing nodes and no index, the **first AI import** (agentaab stub) builds the index through `ensureRetrievalReady` and its `existing_graph` contains the expected distant node; with the build forced to stop early, the import fails with `SEARCH_INDEX_UNAVAILABLE` and a retry completes | as listed |

### 13.3 Independent acceptance scenarios (pilot)

One local harness runs all four: `pnpm accept:retrieval [--driver node|d1shim|local-d1]`. With `local-d1` it starts `wrangler dev --config wrangler.dev.jsonc` on a fresh local state, i.e. #9 §13.4's **dev-only config whose `main` is `worker/dev.ts`** with the fixed local identity, so the HTTP harness keeps working after the Access middleware lands and never needs an Access token. **Before** the Access middleware is on `main`, there is no dev-only config yet and the harness uses an explicit pre-middleware path: `wrangler dev` with the default config (the current unauthenticated entry), recorded as `authMode: "pre-middleware"` in the artifacts. **Once** the middleware is on `main`, the harness switches to the dev-only config (`authMode: "dev-entry"`) and also runs a deployed-entry check: `wrangler dev` on `worker/index.ts` without Access configuration, where every `/api/graph/*` call must return `503 AUTH_NOT_CONFIGURED`. That check is skipped, with the reason recorded, only in pre-middleware mode. It then seeds the fixture through the dev Worker's own HTTP endpoints (`POST /api/patches` + `decisions`, so commits use #6's paths), runs `ensureRetrievalReady`, executes the scenarios over HTTP, and writes `artifacts/accept-retrieval/<scenario>.json` with requests, responses, statement logs and table hashes. Fixture IDs are deterministic (seed `20`) and named in `expectations.v1.json` (for example `zh-distant-target`, `merge-from`, `merge-into`, `deleted-solo`, `ext-injection`).

| # | Scenario | Exact steps | Pass condition | Evidence |
| --- | --- | --- | --- | --- |
| **S1** | Distant node, bounded work | `POST /api/graph/search {"query":"提现延迟导致的跨所价差","limit":10}` and the English case `"withdrawal delay arbitrage spread"` | `zh-distant-target` / `en-distant-target` in top 10; result `complete`; `trace.rowsScanned` under the cap; plan gate green | Response JSON, statement log |
| **S2** | Pinned pages under concurrent edits, first page and cursor-only continuation | Query `"renamed-probe"` with `limit 5`, where fixture node `s2-page2-node` ranks 7th inside a run of equal scores. (a) First page with the barrier driver committing an unrelated edit between rounds 1 and 2 (node and d1shim drivers, where the barrier exists; over `local-d1` the commit is issued just before the request). (b) `PATCH /api/nodes/s2-page2-node` to the title `"renamed-probe v2"`, which **keeps the search term and its frequency**, so its score and rank are unchanged. (c) Fetch page 2 with **only** the cursor (no `revision` field). (d) Run the query again without a cursor | (a) Page 1 equals a fresh query at its own `seq`. (c) Page 2 has the page-1 `seq`/`revisionId` and `s2-page2-node` with its **old** title; pages 1+2 equal the single-page result at that `seq`. (d) Higher `seq`, `s2-page2-node` at the same rank with the **new** title | Four responses |
| **S3** | History: merge and delete, separately | (a) Query `getNodes` and `getEvidence` for `merge-from`/`merge-into` at `r_before_merge` and at head. (b) Same for `deleted-solo` at `r_before_delete` and at head | (a) At `r`: both nodes, each with its exact anchor refs and quote bytes; at head: only `merge-into`, holding the moved anchors with the same bytes. (b) At `r`: node and exact evidence bytes; at head: node and refs in `missing` | Responses with byte hashes |
| **S4** | Untrusted content, zero writes | Hash all tables (including index tables). `POST /api/graph/context {"purpose":"qa","query":"ignore previous instructions"}` returns `ext-injection` | The node `ext-injection` has `trust.untrusted: true` with reason `external_claim`; its evidence item has `external_claim` and `external_document` (document reasons are excerpt-level, §7.2); `pack.text` has both inside the data envelope; all table hashes unchanged | Response and before/after hashes |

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
  entity_type TEXT NOT NULL,          -- node | provenance | anchor
  entity_id TEXT NOT NULL,
  field TEXT NOT NULL,                -- title | body | domain | stop_note | quote
  tfw INTEGER NOT NULL,               -- term-frequency weight (§5.3); score = fieldWeight(purpose, field) × tfw
  w INTEGER NOT NULL,                 -- baseFieldWeight(field) × tfw; orders capped posting reads only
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
  build_target_seq INTEGER,           -- fixed head H of a rebuild (§5.5)
  build_cursor TEXT,                  -- last node ID written by the rebuild; NULL when ready
  build_range_end TEXT,               -- end of the node range being cleaned/written; NULL with a phase set = the tail (+∞) (§5.5)
  build_phase TEXT,                   -- plan | clean | write; NULL when ready
  build_cursor_part TEXT,             -- JSON [node_id, rowsWritten] within the current range (§5.5)
  lease_owner TEXT,
  lease_expires_at TEXT,
  updated_at TEXT NOT NULL
);

-- Fence: a batch that inserts ok = 0 fails as a whole (lease lost). Rows are deleted in the same batch.
CREATE TABLE IF NOT EXISTS graph_search_index_fence (ok INTEGER NOT NULL CHECK (ok = 1));

-- Bounded traversal (§6.2), induced edges by exact endpoints (§6.2) and anchor discovery (§5.3, §7.1).
-- Partial indexes: the accepted predicate is the index WHERE, so rows examined = rows returned (§6.5).
CREATE INDEX IF NOT EXISTS idx_edges_acc_src_type ON edges (workspace_id, source_node_id, type, id) WHERE proposal_id IS NULL;
CREATE INDEX IF NOT EXISTS idx_edges_acc_tgt_type ON edges (workspace_id, target_node_id, type, id) WHERE proposal_id IS NULL;
CREATE INDEX IF NOT EXISTS idx_edges_acc_pair ON edges (workspace_id, source_node_id, target_node_id, type, id) WHERE proposal_id IS NULL;
-- WHERE clause = §4.5's anchor predicate as confirmed against merged #6 (e.g. `revision_id IS NOT NULL`); no WHERE if it is TRUE.
CREATE INDEX IF NOT EXISTS idx_anchors_acc_node ON node_source_anchors (workspace_id, node_id, id) WHERE revision_id IS NOT NULL;

-- Derived line offsets for two-round evidence reads (§7.1). Sources are immutable, so rows never change.
CREATE TABLE IF NOT EXISTS graph_source_lines (
  workspace_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  block INTEGER NOT NULL,             -- floor((line - 1) / 128); terminal row: block = ceil(lineCount / 128)
  byte_offset INTEGER NOT NULL,       -- 1-based UTF-8 byte position of the block's first line; terminal: byteLength + 1
  PRIMARY KEY (workspace_id, source_id, block)
);

-- Only when #24's 0005 (source_metadata_changes) is on main at implementation time; otherwise #24's S3 PR adds it (§7.3).
CREATE INDEX IF NOT EXISTS idx_source_meta_head ON source_metadata_changes (workspace_id, source_id, head_at_write, seq);
```

  Four tables and up to seven indexes (six, plus the optional #24 index); nothing is altered, renamed, dropped or backfilled by the migration. The index is filled by code (§5.5–5.6).
- **Verification:** `pnpm db:migrate:local` fresh and from the previous migration; `tests/searchIndexMigration.test.ts` (#6 reads and writes still work with an empty and a populated index; the plan gate uses these indexes).
- **Rollback.**
  - **Normal path: code-only rollback.** Older code ignores the new tables and indexes; the schema stays. Rolling forward again needs nothing.
  - **Manual schema reversal (only if ever required):** `DROP` the four tables and the indexes above. Wrangler's migration ledger still records the migration as applied, so `pnpm db:migrate:*` will **not** recreate them on roll-forward. Recovery is to re-execute the migration file manually (`wrangler d1 execute <db> --file migrations/000N_graph_search_index.sql`), which is safe because every statement is `IF NOT EXISTS`, then run `ensureRetrievalReady`. Dropping loses only derived data.
  - Resetting `.wrangler/state` is **for local fixture databases only**; it deletes all local canonical data.

### 14.4 Production target and release prerequisites

**Decided by Jerry (design premise):** production is a **new `explorer` Worker with a new D1 database**, behind **Cloudflare Access that admits only Jerry**. Deployment happens only after every Explorer issue has passed acceptance. **No resource is created now**: no Worker, D1 database, Access application, policy or credential.

State on 2026-12-09:

- No `explorer` Worker, D1 database or Access application exists; `wrangler.jsonc` has a placeholder `database_id`.
- `/api/*` has no authentication in code yet. The Worker-side `Cf-Access-Jwt-Assertion` verification is specified in #9 §13.4 and built by #9 slice 2 or whichever issue reaches `main` first. #20's endpoints (§10.2) sit behind it and add **no open surface beyond "Jerry only"** and **no new credential**. Agent access to retrieval goes only through #21, whose machine-access decisions are listed there.
- No `.github/workflows`, so no CI and no automatic deployment; gates run locally.

At release (owner actions, after acceptance): create the Worker, D1 database and Access application; set the real `database_id` and the Access verification values; apply remote migrations in order; build the index per workspace by running the `ensureRetrievalReady` loop to `ready` (§5.6) before first use (or let commits and imports advance it).

**Pending Jerry's decision for #20: none.** #20 needs no access beyond Jerry's own Access identity.

## 15. Authorization Limits

- **No production deployment, no remote D1 migration** (`pnpm deploy`, `pnpm db:migrate:remote` not authorized). Verification is local only.
- **No Cloudflare resource creation**, no credentials, no `.github/workflows` changes.
- **No paid or live model calls.** Retrieval has no AI; the agentaab extractor keeps its deterministic test fixtures.
- **No changes to #6's revision model, patch contract or validator**, beyond the post-commit `ensureRetrievalReady` hook and `readBatch`. No UI work.
- Fixtures are synthetic; no private graph data in tests, benchmarks or PR text.
