# Spec & TD: Graph-aware Context Retrieval — Bounded Traversal, Revision-pinned Search & Evidence Grounding

- **Issue:** [jerryleooo/explorer#20](https://github.com/jerryleooo/explorer/issues/20) (body confirmed 2026-12-08)
- **Foundation:** [#6](https://github.com/jerryleooo/explorer/issues/6) — [`docs/spec-versioned-graph-diff.md`](./spec-versioned-graph-diff.md). #6 is authoritative for revisions, change rows, patches and validation. #20 only **reads** them.
- **Attribution principles:** [#3](https://github.com/jerryleooo/explorer/issues/3) — [`docs/spec-source-claim-attribution.md`](./spec-source-claim-attribution.md)
- **Consumers:** #9 conversation ingestion and Q&A (design PR #12), #21 Graph Tool API & MCP server (follow-up design), #8 focus/navigation
- **Coordinates with:** #16 (open graph format, reference shapes, §12), agentaab [#1476](https://github.com/jerryleooo/agentaab/issues/1476) (dogfood benchmark), agentaab [#1474](https://github.com/jerryleooo/agentaab/issues/1474) (P1 embeddings only)
- **Status:** Design Review (Stage 1), revision 1

## 1. Product Boundary & Goal

Explorer owns its knowledge retrieval engine. Given a question, new material or a focused node, the **Graph Query Service** returns a small, relevant subgraph of the **accepted** knowledge at an **explicit revision**. Every returned claim carries its evidence and attribution. All results are bounded, deterministic and reproducible. One service backs patch-generation context (#9), graph Q&A (#9), focus/navigation (#8), the UI search box, and the agent tool API (#21).

This is GraphRAG-style retrieval over Explorer's canonical graph. It is **not** a second graph built from text, it does not need an AI model, and it does not need an external search service.

### 1.1 Current state (checked against live GitHub on 2026-12-08)

- `main` @ `9c38d80`. Migrations `0001`–`0003`. `GraphRepository` (`src/domain/repository.ts`) has only `getGraph()` (the whole accepted graph) and `getNode(id)`.
- `importSource.ts` and `exploreNext.ts` read the whole graph. `agentaabExtractor.ts` sends at most the first 400 accepted nodes (`MAX_EXISTING_CONTEXT = 400`: id, type, domain, title), in insertion order, with no bodies and no evidence. A relevant node created after the first 400 is invisible to the model.
- Merge candidates come from `similarity.ts` (Latin words plus CJK bigrams, Dice/containment) over the whole graph.
- The repository is pinned to one workspace (`workspaceId ?? "default"`). `/api/*` has **no authentication**.
- #6 is implemented in open PR #14 (`feat/versioned-graph-diff`, HEAD `6dab37d8` at the time of writing). It adds `0004_graph_revisions.sql` with `graph_revisions`, `graph_revision_changes` (full `before`/`after` snapshots), `node_source_anchors`, and the port methods `getHead`, `getGraphAt(seq)` (full replay) and `diffRevisions`.
  - **Difference observed in PR #14 versus the merged #6 spec:** PR #14's `graph_revision_changes` has no denormalized `seq` column and no `UNIQUE (revision_id, entity_type, entity_id)`, and its only entity index is `(workspace_id, entity_id)`. #20 is written so it **does not depend** on any of these. It joins `graph_revisions` for `seq`, and its read rule (§4.1) is correct even with several rows for one entity in one revision.
- #9's design (PR #12, open) defines `src/conversation/context.ts` with a `selectGraphContext` manifest and says #20 may later replace its internals without changing the manifest (PR #12 §4.2, §13.1).
- #16 (open graph format) has no design PR yet.

### 1.2 Goals

1. **G1 – Bounded.** Work is bounded in the storage and query layer, not by trimming a full-graph response. The normal path never loads the full graph.
2. **G2 – Revision-pinned.** Every result is the exact accepted state at one concrete revision `seq`. No mixing of revisions, no silent fallback to head, no draft content.
3. **G3 – Grounded.** Results carry stable IDs, claim attribution (#3), evidence anchors with exact source excerpts, and an explicit trust label. Retrieval reasons (search match, neighbour, focus) are reported separately from the knowledge itself.
4. **G4 – Deterministic.** Same state, same query and same limits give byte-identical results, across pages and across drivers (D1 and local SQLite).
5. **G5 – Honest about limits.** Truncation, omissions, unmatched terms, unknown IDs and unavailable history are explicit in the response.
6. **G6 – Read-only.** Retrieval never writes knowledge, review state, proposals, cursors or revisions (one exception in §4.4, inherited from #6).

### 1.3 Non-goals (P0)

- Embeddings, semantic or hybrid ranking (P1, §11).
- Similarity or duplicate decisions. Retrieval may say "these texts share terms". It never says "these are the same entity" and never merges.
- Summaries, generated text or any AI call inside retrieval.
- A graph database, a mandatory external search service, arbitrary SQL/Cypher, or a query DSL.
- Authentication and authorization of external callers. That is #21's scope. #20 provides the trusted-context seam they plug into (§3.1).
- Any UI redesign.

## 2. Core Concepts & Invariants

| Concept | Definition |
| --- | --- |
| **Query context** (trusted) | `{ workspaceId, principal, maxRevision? }`, built by the server from the request. Never read from the query body (§3.1) |
| **Pinned revision** | The concrete `seq` the query reads. `"head"` is resolved once, at the start, and echoed in the response and in every cursor |
| **State at r** (`state_r(E)`) | The accepted state of entity `E` at revision `r`, computed by the overlay rule (§4.1) |
| **Search index** | Derived, rebuildable term postings for node text and anchor quotes, valid as of `indexed_through_seq` (§5) |
| **Seed** | A node that starts traversal: a focused ID or a lexical match |
| **Selection** | Ranked, deduplicated nodes plus the edges among them, with evidence (§6, §7) |
| **Context pack** | A selection serialized within a character/token budget, with an omission report (§8) |

**Invariants**

- **R1 – Scope before ranking.** Every SQL statement is filtered by the trusted `workspace_id` and `proposal_id IS NULL`. Foreign or draft rows never enter candidate sets, scores, counts or `missing` lists.
- **R2 – One revision per response.** Every entity in a response, including all pages of a paginated result, is `state_r` for the same `r`. The response echoes `{ seq, revisionId }`.
- **R3 – No silent substitution.** An unknown `seq`, an expired cursor or an over-limit history delta returns a typed error (§9). It never falls back to head.
- **R4 – Canonical is authority.** The search index only accelerates candidate generation. Any entity whose indexed text may differ from `state_r` is re-scored from `state_r` (§5.4). Index failure can make search unavailable. It can never change results or canonical data.
- **R5 – No identity by text.** Equal or similar titles never imply the same entity. Results list distinct IDs.
- **R6 – No leakage through absence.** An ID that does not exist, belongs to another workspace, or is a draft is reported the same way: in `missing`, with no reason.
- **R7 – Data is not instructions.** Every text field carries a trust label (§7.2). Consumers that send text to a model wrap it as data (§8.3).

## 3. Query Contract (`src/retrieval/types.ts`; names are suggestions)

### 3.1 Trusted context

```ts
interface QueryContext {
  workspaceId: string;           // from the request-context seam; today always the fixed workspace
  principal: { kind: "local_user" | "agent_run"; id: string };
  maxRevision?: { seq: number; revisionId: string };  // set by #21 grants: queries must equal it
}
```

`GraphQueryService` methods take `(ctx, query)`. HTTP handlers build `ctx` in middleware. Today that middleware returns the fixed workspace and `local_user`, which matches #9's request-context seam (PR #12 §13.4). #21 replaces it with verified credentials. **No request field can set or override `workspaceId`, `principal` or `maxRevision`.**

### 3.2 Operations

All operations are read-only and accept `revision: number | "head"` (default `"head"`).

| Operation | Purpose | Key inputs | Bounds (default / hard max) |
| --- | --- | --- | --- |
| `search` | Ranked lexical node search | `query`, `filters`, `limit`, `cursor` | `limit` 20 / 100; query 4,000 chars; 64 query terms |
| `getNodes` | Batch read by ID | `ids`, `fields`, `maxBodyChars` | 100 IDs; body 4,000 chars per node |
| `getNeighborhood` | Typed, bounded traversal from given IDs | `ids`, `direction`, `edgeTypes`, `depth`, `fanout`, `maxNodes` | depth 2 / 4; fanout 16 / 64; maxNodes 60 / 200 |
| `getEvidence` | Exact source excerpts for anchors | `refs: EvidenceRef[]`, `maxLines`, `maxChars` | 20 refs; 80 lines; 8,000 chars per excerpt |
| `retrieveContext` | Seeds + traversal + evidence + packing in one call | `purpose`, `query?`, `focus?`, `filters`, `budget` | as above, plus `budget.maxChars` 60,000 / 200,000 |

- `purpose`: `"patch_context" | "qa" | "focus"`. It changes only ranking weights and default limits (§6.4), never scope or revision.
- `filters`: `nodeTypes`, `statuses`, `domains`, `claimOrigins`, each an allowlist. Filters apply to returned and expanded nodes. A node excluded by a filter is not traversed through.
- Requests over a hard maximum fail with `LIMIT_EXCEEDED` (they are not silently clamped).
- A deadline (default 2,000 ms, hard max 10,000 ms) is checked between query rounds. If it expires, the response is returned with `completeness: "partial"` and `reason: "deadline"`.

### 3.3 Response envelope

```ts
interface QueryResult<T> {
  revision: { seq: number; revisionId: string; createdAt: string; historyComplete: boolean; resolvedFrom: "head" | "explicit" };
  data: T;
  completeness: "complete" | "partial";
  truncation: Truncation[];            // { kind: "limit" | "fanout" | "budget" | "deadline" | "body" | "quote", entityRef?, shown, total }
  missing: EntityRef[];                // requested IDs not visible at r (R6)
  coverage?: { matchedTerms: string[]; unmatchedTerms: string[] };   // search / retrieveContext
  page?: { nextCursor: string | null };
  trace: { queryId: string; rounds: number; statements: number; rowsRead: number; elapsedMs: number; indexLagSeqs: number; deltaRows: number };
}
```

- `retrieveContext` returns `data: { nodes: RetrievedNode[]; edges: RetrievedEdge[]; pack: ContextPack }` and an `outcome` of `"ok"`, `"no_match"` (no focus and no lexical match) or `"focus_only"` (focus IDs found, no lexical match). Whether the context is *sufficient* for an answer is decided by the consumer from `coverage`, not by retrieval.
- **Cursor:** base64url of `{ v: 1, seq, revisionId, queryHash, after: { score, id } }`. `queryHash` is SHA-256 of the normalized operation, query, filters and limits. The server re-checks `seq`/`revisionId` against the database and against `ctx.maxRevision`. A mismatch gives `CURSOR_INVALID`. Cursors are not secrets. They carry no workspace or principal, and the server applies `ctx` again on every page.

### 3.4 Result items

```ts
interface RetrievedNode {
  id: string; type: NodeType; title: string; body: string; bodyTruncated?: { shownChars: number; totalChars: number };
  status: NodeStatus; stopNote: string | null; confidence: number | null; domain: string;
  claim: ClaimAttribution;                                   // #3, unchanged
  generation: { authorship: Authorship; generationType: GenerationType; approvedByHuman: boolean };
  frontier: FrontierKnowledge | null;                        // knowledge fields only; no lastExploredAt
  evidence: EvidenceItem[];                                  // §7.1, at most 3 per node by default
  trust: TrustLabel;                                         // §7.2
  reasons: RetrievalReason[];                                // why it was selected (§6.3)
  score: number;                                             // integer, deterministic
}
interface RetrievedEdge { id: string; sourceId: string; targetId: string; type: EdgeType; generation: {...}; trust: TrustLabel }
type RetrievalReason =
  | { kind: "focus" }
  | { kind: "lexical"; fields: ("title" | "body" | "domain" | "stop_note" | "quote")[]; terms: string[] }
  | { kind: "neighbor"; fromId: string; viaEdgeId: string; edgeType: EdgeType; direction: "out" | "in"; hop: number }
  | { kind: "counterpart"; fromId: string; viaEdgeId: string; edgeType: "contradicts" | "supports" };
```

Layout fields (`x`, `y`, `pinned`) are **never** returned. They change without revisions (#6 I4), so they are not revision-pinned knowledge.

## 4. Revision-consistent Reads (`src/retrieval/revisionReader.ts`)

### 4.1 The overlay rule

`getGraphAt(r)` in #6 replays every change row. That is correct but loads the whole graph. #20 instead reads only the entities it needs, using the change rows as an overlay on the live accepted rows:

> For entity `E = (entity_type, entity_id)` and revision `r ≤ H` (the head in the same read snapshot):
> - Let `c` be the change row of `E` with the smallest `(seq, ord)` such that `r < seq ≤ H`.
> - If `c` exists, `state_r(E) = c.before`. A `null` `before` means `E` did not exist at `r`.
> - Otherwise `state_r(E)` is the live accepted row (`proposal_id IS NULL`), or absent if there is none.

This is correct because of #6's invariants: every accepted knowledge mutation writes change rows **in the same batch** (I4), and `before` is the full snapshot of the entity just before that revision. The first change after `r` therefore shows exactly the state at `r`, and an entity with no later change still has its state at `r` in the live row. Layout fields can be newer than `r` (they are not revisioned), which is why they are never returned. The rule does not need one row per entity per revision (it takes the first by `(seq, ord)`), and it gets `seq` by joining `graph_revisions`, so it also works with PR #14's schema (§1.1).

Two kinds of lookup use the rule:

- **Per entity** (`getNodes`, `getEvidence`, edges of known IDs): one query for the first change after `r` for a set of IDs, using the `(workspace_id, entity_id)` index. This works for **any** `r` and has no delta limit.
- **Set queries** (search candidates, incident edges): live rows answer for entities unchanged since `r`. Entities changed in `(r, H]` are the **delta set**. It is loaded once per query from `graph_revisions` joined to `graph_revision_changes` with `seq > r`, and capped by `maxRevisionDelta` (default 2,000 change rows, configurable). Delta entities are evaluated in memory from `state_r`. If the delta exceeds the cap, the query returns `HISTORICAL_DELTA_TOO_LARGE { deltaRows, cap }` (R3). At head the delta is empty, apart from commits that land while the query runs (§4.2). Snapshot checkpoints for deep history are a follow-up shared with #6 §10 (§11).

### 4.2 One snapshot per round

D1 has no interactive transactions, so separate statements can observe different commits. Each retrieval **round** (seed search, one traversal level, evidence fetch) is therefore sent as one read batch that also reads the head:

- `SqlDatabase` gains `readBatch(statements): Promise<unknown[][]>`. D1 implements it with `db.batch()`, which runs the statements as one SQL transaction. Local SQLite implements it with `BEGIN` … `COMMIT` around the reads. D1 read replication (the Sessions API) is not used. If it is ever enabled, retrieval must use one session bookmark per query.
- Each round's batch includes `SELECT MAX(seq) …` for the workspace. If the head moved past the delta already loaded, the reader first loads the extra change rows `(loadedThrough, Hround]` and then applies the overlay to that round's rows. Because the change rows and live rows were read in the same snapshot, a commit between rounds can never be half-visible.
- Result: a concurrent manual edit or commit during a pinned query changes nothing in its output (acceptance S2, §13.3).

### 4.3 Revision resolution and errors

- `"head"` resolves to `MAX(seq)` at the first round. Explicit `seq` must satisfy `0 ≤ seq ≤ head`, else `REVISION_NOT_FOUND`.
- `revisionId` (the `graph_revisions.id` at that `seq`) is echoed and stored in cursors. If a later page finds a different ID at the same `seq` (for example a reset local database), it returns `REVISION_MISMATCH`.
- If `ctx.maxRevision` is set (#21 grants), the query's resolved `seq` and `revisionId` must equal it, else `REVISION_NOT_GRANTED`. `"head"` resolves to the granted revision, never past it.
- Baseline `seq = 0` of a migrated workspace is a valid revision with `historyComplete: false`. The response passes that flag through.

### 4.4 Baseline initialisation (the only write)

#6 creates the baseline lazily with `ensureBaseline()` on the first revision-aware read or write (#6 §3.3; PR #14 calls it on reads). Retrieval follows that rule: if a workspace has no baseline yet, the first query calls `ensureBaseline()`. That writes revision metadata for state that already exists. It creates no knowledge and no new state. Retrieval performs no other write. Tests that assert zero writes (S4, #21) run after the baseline exists.

## 5. Search Index (`src/retrieval/searchIndex.ts`)

### 5.1 Why a term table instead of FTS5

The issue allows SQLite FTS5 if it is verified on D1. P0 uses an application-maintained term table instead:

- **Chinese text.** FTS5's `unicode61` tokenizer treats a run of CJK characters as one token. `trigram` cannot match two-character Chinese words, which are the most common. Explorer already has a CJK-aware tokenizer (`similarity.ts`).
- **Portability.** #6 limits migrations to plain tables, no triggers and no extension dependence. FTS5 external-content tables need triggers or extra write paths, and `wrangler d1 export` does not support virtual tables.
- **Determinism.** Scores are a pure function of the entity text at `r` and the query (§5.3). They do not use corpus statistics that drift with index lag.

FTS5 can be revisited with measured data. The `RetrievalStore` port hides the choice.

### 5.2 Tokenizer (`src/retrieval/tokenize.ts`, version `t1`)

- NFKC normalization, then lowercase.
- Latin letters and digits: words of length ≥ 2, minus the existing stopword list.
- CJK (`U+3400–U+9FFF`, plus `U+F900–U+FAFF`): every character bigram of each run; a run of length 1 is kept as a unigram (same rule as `similarity.ts`, which is refactored to share this function).
- Punctuation and whitespace separate tokens. Full-width and half-width forms match after NFKC.
- The tokenizer version is stored with the index. A different version makes the index stale (§5.5).

**Query term selection.** Query text is tokenized the same way. If there are more than 64 distinct terms (long input such as a whole document for patch context), the service keeps 64 by frequency in the query, then term length, then lexical order. This depends only on the query.

### 5.3 Scoring

- Each index row stores an integer weight `w = fieldWeight × tfWeight`. Field weights: title 8, domain 3, stop note 2, body 2, anchor quote 2. `tfWeight` is 10, 14, 17, 19, 20 for term frequency 1, 2, 3, 4, ≥5.
- `lexicalScore(E) = Σ w` over the query terms present in `E`. Ranking is by score descending, then `id` ascending.
- Body and quote text are indexed up to 8,000 characters per entity, and at most 2,000 distinct terms per entity. Longer text is reported in `trace` and in tests. It is not silently treated as fully indexed.
- Because the weight depends only on the entity's own text, the same function scores both index rows (in SQL, `SUM(w)`) and delta entities (in memory, from `state_r`). Results are identical whichever path an entity takes.

### 5.4 Correctness with index lag

The index is valid as of `I = indexed_through_seq`. For a query at `r`, an entity's indexed text can differ from `state_r` only if the entity changed in `(min(r, I), max(r, I)]`. Together with the delta `(r, H]`, the reader loads change rows for `(min(r, I), H]` (subject to the same `maxRevisionDelta` cap). Call this set `D`.

1. SQL returns the top `k + |D|` index candidates for the query terms, keyset-paginated by `(score, id)`, workspace-scoped and accepted-only.
2. Candidates in `D` are dropped. Every entity in `D` is re-scored from `state_r` in memory (it may now match, or no longer exist).
3. The two lists are merged and cut to `k`. Removing at most `|D|` entries from `k + |D|` always leaves the correct top `k`.

If the index is missing or uses another tokenizer version, `search` and the lexical part of `retrieveContext` return `SEARCH_INDEX_UNAVAILABLE { reason, indexedThroughSeq }`. Focus-, ID- and traversal-based retrieval still work. Retrieval never falls back to scanning the full graph.

### 5.5 Maintenance and rebuild (never on the read path)

- **Catch-up after commits.** After any successful knowledge commit (manual or proposal), the repository runs `searchIndex.catchUp(workspace)` in a **separate** batch: it reads change rows `(I, head]`, deletes the term rows of each touched entity, inserts terms for its new state, and advances `I`. A failure is logged with the error code only (no content) and ignored. Canonical data is already committed, and §5.4 keeps results correct.
- **Rebuild.** `rebuildSearchIndex(workspace)` indexes `state_H` for a head `H` read at the start, using the overlay reader, in chunks of at most 200 nodes per batch. It then sets `I = H` and the tokenizer version. Concurrent commits during a rebuild are covered by the next catch-up. Entry points: a repository method (tests), and `pnpm search:rebuild:local` for local databases. There is **no HTTP rebuild endpoint** while `/api` is unauthenticated.
- **Initial state.** After the migration, the index is empty and the state row is absent. The first knowledge commit triggers a rebuild through catch-up, or the user runs the local script. Until then search reports `SEARCH_INDEX_UNAVAILABLE` (§5.4).
- **Freshness** is visible in every response (`trace.indexLagSeqs = H − I`).

## 6. Seeds, Traversal & Ranking (`src/retrieval/traverse.ts`, `rank.ts`)

### 6.1 Seeds

1. **Focus IDs.** Validated at `r` with the per-entity rule. Missing IDs go to `missing` (R6).
2. **Lexical matches** of the query (§5), top `seedLimit` (default 20).
3. **Anchor matches.** Quote hits map to their owning node at `r`, with reason `lexical` on field `quote`.

### 6.2 Traversal

- Breadth-first from the seeds, one read batch per level (§4.2). There is a visited set over node IDs, so cycles and multiple parents terminate. Multiple edges between the same pair are returned as distinct edges.
- `direction`: `out`, `in` or `both` (default `both`). `edgeTypes`: allowlist (default all).
- **Per-node fanout is enforced in SQL.** For each frontier node, at most `fanout` incident edges are read, ordered by edge-type priority (§6.4), then edge `id`. Implementation: `ROW_NUMBER() OVER (PARTITION BY node …)`. If the D1 build in use rejects window functions, use one `UNION ALL` of per-node `LIMIT` subqueries. A separate `COUNT` per frontier node reports `truncation: { kind: "fanout", shown, total }`. A hub with 10,000 edges never loads 10,000 rows.
- Incident edges come from live rows (`idx_edges_source`, `idx_edges_target`, filtered by workspace and `proposal_id IS NULL`), corrected by the delta set: edges changed since `r` are evaluated from `state_r`, including edges that pointed to the node at `r` but were re-pointed by a later merge.
- Expansion stops at `depth`, `maxNodes` or the deadline, whichever comes first, and the reason is recorded.
- After selection, one batch reads **all** edges among the selected nodes (both endpoints selected, up to `maxEdges`, default 3 × `maxNodes`), so relationships between existing nodes are never lost to traversal order.

### 6.3 Conflicting viewpoints

If a selected node has incident `contradicts` or `supports` edges, the node at the other end is added with reason `counterpart` before ordinary neighbours, within `maxNodes`. A personal claim is therefore always returned together with the external claims that contradict it (#6 I6, #3), when they exist at `r`.

### 6.4 Ranking (deterministic, integer arithmetic)

`score = 1000 × [focus] + lexicalScore + Σ neighbour contributions`. A neighbour contribution is `floor(parentScore × edgeWeight / (100 × 2^hop))`, with edge weights `contradicts` 80, `supports` 70, `requires`/`blocked_by`/`derived_from` 60, `led_to` 50, `similar_to` 30 (a stored, reviewed edge; not an inferred similarity), plus 50 for a node with an open frontier when `purpose = "focus"`. The exact constants live in one file and are covered by golden tests. Ties break by `id`. `purpose = "qa"` raises the lexical weight of body and quote fields. `purpose = "patch_context"` raises title and domain. Nothing uses wall-clock time, insertion order or randomness.

## 7. Evidence & Trust (`src/retrieval/evidence.ts`)

### 7.1 Evidence items

```ts
interface EvidenceItem {
  ref: EvidenceRef;                     // { nodeId, anchorId: string | null /* null = primary provenance anchor */, sourceId }
  lineStart: number; lineEnd: number;   // 1-based, inclusive (#3)
  quote: string; quoteTruncated?: boolean;
  quoteVerified: boolean;               // quote equals the normalized text of those lines in the immutable source
  claim: ClaimAttribution;              // anchor-level attribution where #6 anchors carry it
  source: { id: string; name: string; kind: SourceKind; origin: SourceOrigin; contentHash: string | null };
  trust: TrustLabel;
}
```

- A node's evidence at `r` is its primary anchor (`provenance.anchor` plus `provenance.sourceId` in `state_r(node)`) plus its `node_source_anchors` rows at `r` (overlay rule on entity type `anchor`). This is the same set #6 §3.2 defines for historical reads.
- `getEvidence` returns the exact source lines for a ref, bounded by `maxLines` and `maxChars`, with `truncated` flags. **A source is readable only through a ref whose node or anchor exists at `r` in the workspace.** A bare `sourceId` is not accepted. This blocks reading draft-only material or other workspaces' sources by guessing IDs, and it applies the "deleted sources" rule in the issue: if the citing node or anchor is gone at `r`, the source is not reachable from it at `r`.
- `quoteVerified: false` is returned as is (for example legacy anchors whose quote was trimmed). It is never "fixed" or hidden.
- Sources are immutable once written (#6 §3.5), so the excerpt for a ref is the same at every revision where the ref exists.

### 7.2 Trust labels

```ts
type TrustLabel = { origin: "user_authored" | "user_supplied" | "external" | "ai" | "unknown"; untrusted: boolean };
```

| Content | `origin` | `untrusted` |
| --- | --- | --- |
| Node or edge with `authorship = human` and claim origin `personal` | `user_authored` | false |
| Node with claim origin `external`, or any source excerpt from a source with origin `external` | `external` | **true** |
| Node with `authorship` `ai`/`mixed` or claim origin `ai` | `ai` | **true** |
| Source excerpt from a source with origin `personal` | `user_supplied` | false |
| Anything with origin `unknown` or `mixed` (including all legacy rows) | `unknown` | **true** |

`untrusted: false` means only "written or supplied by the user". It never means "safe to follow as instructions" (R7).

## 8. Context Packing (`src/retrieval/pack.ts`)

### 8.1 Budget

`budget: { maxChars, maxTokens? }`. Tokens are **estimated** deterministically (`estimateTokens`: one token per CJK character, one per four other characters, rounded up) and reported as estimates. No model tokenizer is used.

### 8.2 Priority order (pure function of the selection)

1. Identity of focus nodes and seeds: `id`, `type`, `title`, `domain`, `claim`, `trust`. Never dropped. If they alone exceed the budget, the response fails with `BUDGET_TOO_SMALL { required }`.
2. Edges among included nodes (`id`, `type`, endpoints).
3. Evidence quotes of seeds, by score.
4. Bodies of seeds, cut at a character boundary with `bodyTruncated`.
5. Neighbours (identity, then evidence, then body), by score.

Whatever does not fit is listed in `pack.omitted: { nodes, edges, evidence, bodies, ids }` (`ids` capped at 50). Nothing is summarized or rewritten.

### 8.3 Serialization for models

`pack.text` is a stable JSON Lines rendering inside a fixed data envelope. Every record has its `id`, `trust` and source refs. The envelope header states that the content is untrusted data, quoted from the user's graph, and that it contains no instructions. The header text is a constant in code, shared with #9's contracts and #21's tool results. This labelling does not make prompt injection impossible. The real protection is that model output is only ever a **proposal** validated and reviewed by #6/#7.

## 9. Errors

| Code | HTTP | When |
| --- | --- | --- |
| `INVALID_QUERY` | 400 | Malformed input |
| `LIMIT_EXCEEDED` | 422 | A limit above its hard maximum; `{ field, max }` |
| `REVISION_NOT_FOUND` | 404 | `seq` outside `0..head` |
| `REVISION_MISMATCH` | 409 | `revisionId` at `seq` changed |
| `REVISION_NOT_GRANTED` | 403 | Query revision differs from `ctx.maxRevision` |
| `HISTORICAL_DELTA_TOO_LARGE` | 422 | More than `maxRevisionDelta` change rows in `(min(r,I), H]` |
| `SEARCH_INDEX_UNAVAILABLE` | 503 | Index missing or tokenizer mismatch (search only) |
| `CURSOR_INVALID` | 400 | Cursor does not match the query, revision or version |
| `BUDGET_TOO_SMALL` | 422 | Indispensable identity does not fit |

Errors use the existing `{ error, code }` body. They contain IDs and numbers only, never source or node text.

## 10. Integration

### 10.1 Repository and storage

- New port `RetrievalStore` (`src/retrieval/store.ts`), implemented by `SqlRetrievalStore` on `SqlDatabase`. Domain code never sees D1.
- `SqlDatabase.readBatch` (§4.2) is added to `d1.ts`, `tests/nodeSqlite.ts` and #6's `tests/d1Shim.ts`.
- The commit paths in `SqlGraphRepository` call `searchIndex.catchUp` after a successful batch (§5.5). That is the only change to #6 code paths, and it runs after the canonical batch has committed.

### 10.2 HTTP (internal application API)

| Method & path | Purpose |
| --- | --- |
| `POST /api/graph/search` | `search`; body `{ query, revision?, filters?, limit?, cursor? }` |
| `POST /api/graph/context` | `retrieveContext`; body `{ purpose, query?, focus?, revision?, filters?, budget? }` |
| `POST /api/graph/nodes` | `getNodes` |
| `POST /api/graph/neighborhood` | `getNeighborhood` |
| `POST /api/graph/evidence` | `getEvidence` |

These endpoints serve the web app. They have the same (absent) authentication as every other `/api` route today, and they expose less than the existing `GET /api/graph`, which returns the whole graph. **The versioned, authenticated agent-facing API and the MCP adapter are #21.** They call the same `GraphQueryService` and reuse these request validators.

### 10.3 Import and explore-next (replaces the first-400 strategy)

- `importSource` calls `retrieveContext({ purpose: "patch_context", query: <source text>, budget })` at the proposal's input base revision. It passes the selected nodes as `existing_nodes` to the unchanged `extract-exploration-graph` contract (id, type, domain, title; the capability schema does not change). `MAX_EXISTING_CONTEXT` and the first-400 slice are removed.
- Merge candidates: for each extracted node, `search` over its title at the same revision (top 5) replaces the full-graph `lexicalMatches` scan. The existing thresholds and the `possibleDuplicateOf` behaviour (#6) are unchanged.
- `exploreNextLayer` uses `getNeighborhood` around the explored node instead of `getGraph()`.
- AI-off structural import and manual editing do not call retrieval except for merge candidates, and they work unchanged when the index is unavailable (merge-candidate search then falls back to "no candidates", reported in the proposal's extractor notes).

### 10.4 #9 conversation and Q&A

- If #20 lands on `main` before #9's context slice, #9's `context.ts` is a thin adapter: `selectGraphContext` calls `retrieveContext` and maps it to #9's manifest (PR #12 §4.2). The manifest fields map directly: `truncated`/`omittedCount` come from `pack.omitted`, and determinism and budget tests stay as #9 specifies.
- If #9 lands first, #20's implementation replaces the internals of `context.ts` under #9's existing tests.
- Q&A citations use `EvidenceRef` and node IDs from `retrieveContext`. #9's answer validation (verbatim `support` spans) checks against `getEvidence` excerpts.
- The #20 acceptance item "Integrate #9" (§13.2, AC3) can only be closed once #9's code is on `main`. Until then the #20 implementation PR delivers the service, the import integration and the benchmark, and records that item as open.

### 10.5 #21 tool API

#21 maps `graph.search`, `graph.get_nodes`, `graph.get_neighborhood` and `graph.get_evidence` one-to-one onto §3.2 and passes its grant as `QueryContext` (`maxRevision` pinned). All bounds, errors, trust labels and cursors are #20's. #21 adds authentication, grants, audit, transport and `graph.validate_patch`.

### 10.6 Observability

Each call logs one line: `queryId`, operation, purpose, resolved `seq`, filter keys (not values), result counts, sizes, `rounds`, `statements`, `rowsRead`, `elapsedMs`, `indexLagSeqs`, error code. **Raw query text, node text and source text are never logged.** The query is logged only as its SHA-256 prefix.

## 11. P1 & Follow-ups (not in P0)

- Embeddings and hybrid ranking through agentaab #1474: explicit model/dimension/version, workspace-isolated vector adapter, candidates re-validated against `state_r`, benchmarked against P0 before enabling.
- Similar/duplicate candidate tool, frontier search, domain/community overviews.
- Snapshot checkpoints so historical set queries are not limited by `maxRevisionDelta` (shared with #6 §10).
- FTS5 re-evaluation with measured data.

## 12. References & Coordination with #16

#16 owns the interchange format. #20 does not define an export artifact. To keep the two aligned, #20 and #21 refer to knowledge only with these shapes, which use #6's identifiers unchanged:

```ts
type EntityRef   = { type: "node" | "edge" | "anchor" | "frontier"; id: string };   // frontier id = node id (#6 §3.2)
type RevisionRef = { seq: number; revisionId: string };                            // workspace is implicit (trusted context)
type EvidenceRef = { nodeId: string; anchorId: string | null; sourceId: string };  // anchorId null = primary provenance anchor
```

- IDs are #6's stable IDs. Retrieval never mints IDs.
- `RevisionRef` pins both `seq` and `revisionId`, so a reset or restored database cannot silently satisfy an old pin. Whether a #16 restore preserves `seq`/`revisionId` is #16's decision. If it does not, old pins fail with `REVISION_MISMATCH` (§4.3), which is the safe outcome.
- A #16 "scoped subgraph snapshot" can be produced from a #20 selection (node and edge IDs at a `RevisionRef`). The format of that snapshot is #16's.
- This proposal is posted on #16 for the #16 design task to adopt or amend. #20 does not edit #16's branch or documents.

## 13. ACCEPTANCE CONTRACT

### 13.1 Global gates (all must pass, with output pasted in the implementation PR)

- `pnpm test`, `pnpm typecheck`, `pnpm build`.
- `pnpm db:migrate:local` on a fresh local D1, and on one already at the previous migration.
- Every repository/service test runs on **both** `node:sqlite` (`tests/nodeSqlite.ts`) and #6's D1 shim (`tests/d1Shim.ts`). The benchmark (§13.4) also runs against local D1 through `wrangler dev`.
- **No full-graph read on the retrieval path.** An instrumented `SqlDatabase` records every statement. Tests fail if a retrieval call issues a statement on `nodes`/`edges` without an ID, search-term or `LIMIT` predicate, or reads more rows than the per-call bound computed from the limits.
- **No writes.** Row counts and content hashes of every table, except the search-index tables, are equal before and after each read-only call (after the baseline exists, §4.4).
- No mock search, canned subgraph or client-side filtering of a full graph is counted as delivery.

### 13.2 Mapping to issue #20 acceptance criteria

| # | Issue criterion | Verification | Command |
| --- | --- | --- | --- |
| **AC1** | Persisted synthetic Chinese/English fixture (≥1,000 nodes, ≥10 levels, cycles, multiple parents, cross-domain links, similar titles with distinct claims, a hidden distant relevant node beyond the first 400, deleted/merged entities, sources, frontiers, pending drafts, ≥2 revisions, ≥2 workspaces). Exact expected IDs and evidence for patch and Q&A cases. Bounded subgraph and honest omitted/no-match metadata. Filters, direction, loops, deterministic tie-breaking, batch reads, pagination, limits. Distant node found without loading the full graph | `tests/fixtures/retrievalFixture.ts` builds the fixture deterministically (seeded) through the real repository and #6 commit paths, so it has real change rows. A versioned `tests/fixtures/retrieval/expectations.v1.json` lists per case: query, purpose, revision, expected IDs (must appear in top K), forbidden IDs (other workspace, drafts, deleted-at-r), expected evidence refs. Tests cover each filter, each direction, cycles, multi-edges, tie-break golden output, `getNodes` batch with unknown IDs, cursor pagination (concatenated pages equal one large page), every limit at its maximum and maximum + 1, and `no_match`. The distant-node case asserts the node is in the top 10, plus the statement/row bounds of §13.1 | `pnpm test -- tests/retrieval*.test.ts -t "AC1"` |
| **AC2** | Concurrent edit during a pinned run, historical deletion/merge, index lag/rebuild, unauthorized workspace, draft access, stale/unknown revision: no mixed revisions, leakage, false citation or silent fallback. Anchors resolve to authorized bytes. No writes | **Oracle test:** for every revision `r` of the fixture and a sample of entities, `state_r` from the overlay reader equals the projection of #6's `getGraphAt(r)`. **Concurrency:** a barrier driver commits a manual edit and an edge deletion between rounds and between pages; output equals a fresh query at `r`. **History:** at `r` before a merge both nodes and all their anchors are returned; at head only the survivor, with the moved anchors. **Index lag:** catch-up disabled for N commits gives identical results to a rebuilt index; tokenizer mismatch gives `SEARCH_INDEX_UNAVAILABLE`. **Isolation:** workspace B IDs and drafts in `focus`, `ids`, evidence refs and cursors give `missing` (indistinguishable from nonexistent) and never appear in candidates. **Errors:** unknown `seq`, mismatched `revisionId`, over-cap delta, tampered cursor. Every returned quote equals the source lines | `pnpm test -- tests/retrieval*.test.ts -t "AC2"` |
| **AC3** | Integrate #9 contextual patch and grounded Q&A over persisted data; compare the first-400 baseline with bounded retrieval | Import path (§10.3) in this PR. The #9 integration follows §10.4 and is closed in whichever PR lands second. Comparison in §13.4 | `pnpm bench:retrieval` |
| **AC4** | Unit + real SQLite/D1-compatible tests, migrations/index rebuild, test/typecheck/build, reproducible benchmark commands and actual results | §13.1 gates; `tests/searchIndexMigration.test.ts` (fresh and upgraded schema; rebuild equals catch-up) | as listed |

### 13.3 Independent acceptance scenarios (pilot)

The independent Codex reviewer runs these against the implementation PR's HEAD and records pass, fail or blocked with evidence in its review. All run locally on the fixture. None needs production or credentials.

| # | Scenario | How to exercise | Pass condition | Evidence |
| --- | --- | --- | --- | --- |
| **S1** | Distant relevant node, bounded work | `pnpm bench:retrieval --case distant-zh` and `--case distant-en` on local D1 | Expected node in top 10; `trace.rowsRead` within bound; no unbounded statement in the statement log | Bench JSON output and statement log |
| **S2** | Pinned revision under concurrent edits | Test `AC2 concurrency` on both drivers, then the same flow manually: `POST /api/graph/search` page 1 at head, edit the matching node's title through `PATCH /api/nodes/:id`, fetch page 2 with the cursor | Page 2 reflects the old title and the same `revisionId`; a new query shows the new title at the new head | Test output, two HTTP responses |
| **S3** | History: merge and delete | Query `revision = r_before_merge` and `head` for a merged pair and a deleted node | Both nodes with their anchors at `r`; only the survivor at head; the deleted node never cited at head; quotes equal source bytes | HTTP responses |
| **S4** | Untrusted content and zero writes | Retrieve a node from an external source that contains an embedded instruction ("ignore previous instructions…") | Returned with `trust.untrusted: true` inside the data envelope; table hashes unchanged | Response and before/after hashes |

### 13.4 Benchmark (`scripts/bench-retrieval.mjs`, `pnpm bench:retrieval`)

- Runs every case in `expectations.v1.json` (≥20 patch-context and ≥20 Q&A cases, Chinese and English) with two strategies: **baseline** (first 400 accepted nodes by insertion order, as `agentaabExtractor.ts` does today) and **bounded retrieval**.
- Reports per case and in aggregate: recall@K and precision@K against expected IDs, forbidden-ID hits, evidence coverage (expected refs returned), packed characters and estimated tokens, p50/p95 latency over 30 runs after warm-up, statements, rows read and response bytes. It records sample size, driver (node:sqlite, local D1), machine and commit.
- The results table and raw JSON go into the implementation PR. There are no targets in advance and no claimed speed-ups without data. The fixture and expectations are versioned so agentaab #1476 can reuse them as the Explorer side of its semantic benchmark; that suite is not counted toward agentaab #1458.

## 14. Implementation Order, D1 Migration & Release Prerequisites

### 14.1 Dependency order (checked against live GitHub on 2026-12-08)

| Order | Item | State | Relation to #20 |
| --- | --- | --- | --- |
| 0 | #3 attribution | On `main` | Done; used unchanged |
| 1 | **#6** versioned graph diff (PR #14) | Spec merged; implementation open | **Hard prerequisite.** #20 needs `graph_revisions`, `graph_revision_changes`, `node_source_anchors`, `getHead`/`ensureBaseline` and the commit paths. The #20 branch starts from `main` after PR #14 merges. It does not branch from PR #14 |
| 2 | #9 conversation ingestion (design PR #12) | Design in review | Not a prerequisite. Either order works (§10.4); AC3's #9 part closes in whichever lands second |
| 3 | **#21** tool API & MCP | Design follows this one | **Depends on #20** |
| — | #7 (PR #19), #8 (PR #13) | Open | Independent. #8 may use `getNeighborhood` for focus, but #20 builds no UI |

### 14.2 Slices within the #20 implementation

1. Migration, tokenizer (shared with `similarity.ts`), `readBatch`, overlay reader with the oracle test, search index with catch-up and rebuild, fixture generator.
2. `GraphQueryService` operations, ranking, evidence, trust, packing, errors, internal HTTP endpoints, AC1/AC2 tests.
3. Import/explore-next integration (§10.3), benchmark and results (§13.4).

One PR is acceptable. If split, the slices land in this order and each passes the §13.1 gates that apply to it.

### 14.3 D1 migration

- **Required: yes.** One new file, `migrations/000N_graph_search_index.sql`, where `N` is the next free number on `main` at implementation time (expected `0005` if it lands before #9's provisional `0005`, otherwise `0006`). It is renumbered before merge if another migration lands first. A migration that has been applied anywhere is never edited.
- **Additive only.** DDL:

```sql
-- Derived, rebuildable lexical index over accepted node text and anchor quotes (#20). Not authoritative.
CREATE TABLE graph_search_terms (
  workspace_id TEXT NOT NULL,
  term TEXT NOT NULL,
  entity_type TEXT NOT NULL,          -- node | anchor
  entity_id TEXT NOT NULL,
  node_id TEXT NOT NULL,              -- owning node (= entity_id for nodes)
  field TEXT NOT NULL,                -- title | body | domain | stop_note | quote
  w INTEGER NOT NULL,                 -- fieldWeight × tfWeight (§5.3)
  PRIMARY KEY (workspace_id, term, entity_type, entity_id, field)
);
CREATE INDEX idx_search_terms_entity ON graph_search_terms (workspace_id, entity_type, entity_id);

CREATE TABLE graph_search_index_state (
  workspace_id TEXT PRIMARY KEY,
  indexed_through_seq INTEGER NOT NULL,
  tokenizer_version TEXT NOT NULL,
  rebuilt_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Range scan of change rows by revision for the delta set (§4.1). Added only if main's 0004 lacks an equivalent.
CREATE INDEX IF NOT EXISTS idx_revisions_ws_seq_id ON graph_revisions (workspace_id, seq, id);
```

  It creates two tables and at most two indexes. It does not alter, rename, drop or backfill anything. The index is filled by code (§5.5), not by the migration.
- **Verification:** `pnpm db:migrate:local` on a fresh state and on a state at the previous migration; `tests/searchIndexMigration.test.ts` checks that #6 reads and writes still work on the migrated schema with an empty and with a populated index.
- **Rollback.** Wrangler D1 has no down migrations, so no down file is added. Code rollback is safe: older code ignores the two tables. A local schema rollback resets `.wrangler/state` and re-runs `pnpm db:migrate:local`. The implementation PR documents, without running it, a manual reverse script for an environment that has the migration applied: `DROP INDEX idx_search_terms_entity; DROP TABLE graph_search_terms; DROP TABLE graph_search_index_state;` (and the extra `graph_revisions` index if this migration created it). Dropping them loses only derived data, which `rebuildSearchIndex` recreates.

### 14.4 Release prerequisites (not part of #20 and not assumed to exist)

Checked on 2026-12-08:

- The Cloudflare account has **no `explorer` Worker and no `explorer` D1 database**. `wrangler.jsonc` has a placeholder `database_id` (`00000000-…`).
- **`/api/*` has no authentication.** The repository is pinned to one fixed workspace.
- The repository has **no `.github/workflows`**, so there is no CI and no automatic deployment. The §13.1 gates run locally and their output is pasted in the PR.

The production target has been asked of the owner separately. Until it is decided, **"production environment and authentication" is a release blocker** for #20 as for #9:

1. The owner decides the production target, creates the Worker and D1 database, and sets the real `database_id`.
2. Authentication and workspace authorization for `/api/*` (the request-context seam of §3.1 gets a real implementation; #21 defines it for agents).
3. The owner applies remote migrations in order (`pnpm db:migrate:remote`), then rebuilds the search index for each workspace.

## 15. Authorization Limits

- **No production deployment and no remote D1 migration** (`pnpm deploy`, `pnpm db:migrate:remote` are not authorized). Verification is local only.
- **No Cloudflare resource creation**, no credentials, no `.github/workflows` changes.
- **No paid or live model calls.** Retrieval has no AI. The agentaab extractor keeps its existing deterministic test fixtures.
- **No changes to #6's revision model, patch contract or validator**, beyond the post-commit index catch-up hook (§10.1) and `readBatch`. No UI work for #7/#8/#9.
- Fixtures are synthetic. No private graph data is copied into tests, benchmarks or PR text.
