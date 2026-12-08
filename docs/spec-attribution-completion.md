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
| **S3** Auditable correction + source details | G1 | **#6 merged (PR #14, migration `0004`)** | **Yes**, the next free number after `0004` (expected `0005_attribution_corrections.sql`) | after PR #14 merges |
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

### 5.1 Migration (`migrations/0005_attribution_corrections.sql`, after `0004`)

```sql
ALTER TABLE sources ADD COLUMN author TEXT;
ALTER TABLE sources ADD COLUMN publisher TEXT;
ALTER TABLE sources ADD COLUMN original_url TEXT;
ALTER TABLE sources ADD COLUMN published_at TEXT;
-- How a node's claim attribution was determined; decides what a source reclassification may re-derive.
ALTER TABLE nodes ADD COLUMN claim_basis TEXT NOT NULL DEFAULT 'legacy';
UPDATE nodes SET claim_basis = 'source'
  WHERE claim_evidence IN ('Inherited from personal source', 'Inherited from external source',
                           'Quoted line in external source', 'Unattributed blockquote')
     OR (claim_origin = 'unknown' AND claim_evidence IS NULL);
UPDATE nodes SET claim_basis = 'merge' WHERE json_extract(provenance, '$.mergedCount') > 0;
```

- SQLite and D1 common subset only: additive, nullable or defaulted columns.
- The literal evidence strings are exactly the ones the Slice 1 `HeuristicExtractor` produces when no speaker cue exists (`src/import/heuristicExtractor.ts:191-205`). The implementation must add a test that fails if those strings drift without this backfill being updated.
- Pre-`0003` rows (all `unknown` with null evidence) become `source`. They can therefore follow an explicit user reclassification of their source, but never on their own.
- Every other existing row stays `legacy` and is never re-derived.

**`ClaimBasis`** = `"source" | "content" | "model" | "generated" | "human" | "merge" | "legacy"`. It is added to `ClaimAttribution` as `basis` (API, export, #6 node snapshots). It is assigned at write time:

| Writer | basis |
| --- | --- |
| Heuristic line with no speaker cue: inherited, quoted-in-external, unattributed blockquote, or unknown fallback | `source` |
| Heuristic line with a speaker cue, including the conflicting `> Me:` case | `content` |
| Agentaab node with a recognized `claimOrigin` | `model` |
| Agentaab node without `claimOrigin` (legacy output fallback) | `source` |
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

**Reapply set** (only when `reapplyToNodes: true` and `origin` changes): accepted nodes whose `provenance.sourceId` is this source, with `claim_basis = 'source'` and `generationType != 'ai_generated'`. Each node gets:

```
deriveFromSourceOrigin(newOrigin, quoted = anchor.quote?.trimStart().startsWith(">") ?? false)
```

This function is extracted from `resolveLineAttribution`'s no-speaker branch so both use one implementation. `speaker` is kept, `basis` stays `source`, and the evidence is the derived string plus `"; source reclassified by you"`. Nodes with any other basis are **never** changed. They are counted in the response under `skipped`.

**Open proposals:** draft nodes from this source are not rewritten. Their proposal shows "Source reclassified after extraction", and the user can discard and re-import. This keeps #6 I10 (an immutable input patch).

**Write (one atomic batch):**
- update the `sources` row;
- a `session_events` `updated` event with `entityType: "source"` (`EntityType` gains `"source"`) and before/after metadata plus `reason`;
- when the reapply set is non-empty: **one #6 `manual` revision** whose node change rows carry before/after `claimAttribution`, plus one `updated` node event per node.

Authorship, generation type, approval and anchors never change.

**Response:** `{ source, updatedNodeIds: string[], skipped: { content, model, generated, human, merge, legacy } }`. With `dryRun: true` the same shape comes back and nothing is written. The UI uses it to show "Also update N nodes whose perspective came only from this source's classification (M others keep their own attribution)".

### 5.3 Node correction: `PATCH /api/nodes/:id`

- `parseNodePatch` accepts `claimAttribution: { origin, speaker?, evidence? }` and `attributionReason?: string` (at most 280 characters). An unknown origin returns `400`.
- **Guard (`422 ATTRIBUTION_NOT_ALLOWED`):** `origin: "personal"` on a node with `generationType: "ai_generated"`. AI-invented ideas cannot become the user's existing knowledge (#3). The error tells the client to use "Make my own version" (§6.2). Correcting an `ai_extracted` node to any origin is allowed, because that fixes an extraction error about text that exists in the source.
- **Effect:** `claim_basis = 'human'`. Evidence becomes `"Corrected by you"` plus `": <reason>"` when given, unless the request supplies its own evidence. Speaker and evidence are bounded by the existing sanitize limits.
  - `authorship`, `generationType`, `approvedByHuman`, `provenance` and anchors are unchanged. Correcting attribution is not editing content, so `ai` does not become `mixed`.
- **Audit:**
  - the existing `updated` event (before/after);
  - a #6 `manual` revision with `claimAttribution` change rows;
  - `contentOf` (`src/storage/sqlGraphRepository.ts`) additively includes `claimAttribution`, so `GET /api/nodes/:id/revisions` shows attribution history too.
- **#6 anchor rows** (`node_source_anchors.claim_*`) are the as-extracted record and are never rewritten by a correction.
- A no-op correction (same values) writes nothing.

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

- **Server:**
  - `POST /api/nodes/:id/merge` and a `merge` decision on a merge candidate (today `resolveMergeCandidate`; under #6 the accept of a `merge_nodes` op) return `409 ATTRIBUTION_CONFLICT` with both attributions when the two nodes conflict.
  - They succeed only when the request carries `confirmAttributionConflict: true`. The result follows Slice 1's `mergeClaimAttribution` with `basis: "merge"`.
  - Merges without a conflict are unchanged, so existing tests stay green.
- **Proposal merge candidates (`web/pages/ProposalPage.tsx`):** a conflicting candidate shows "Different perspectives: External · Analyst (SemiAnalysis) vs My thinking". Its primary action is **Keep separate**. A secondary **Link as…** adds a `contradicts` / `supports` / `similar_to` edge between the two (an ordinary edge creation, or a #6 op on drafts). **Merge anyway** asks for confirmation, stating that the result will be labelled Mixed and that both originals remain in history.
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
  - S4's guard applies at #6 op accept for `merge_nodes`.
- **#9 conversation ingestion:**
  - Conversation-produced nodes **must** set `basis` per §5.1 (speaker-turn cue → `content`, per-occurrence source origin only → `source`, model claim → `model`, `ai_generated` → `generated`).
  - #9 producers never emit attribution corrections or `merge_nodes`, which #9 already forbids. Reclassification stays human-only through §5.2/§5.3.
  - A reapply on a conversation source touches only `source`-basis nodes.
  - #9's composer keeps its own per-attachment origin. S1 covers only the standalone `ImportPanel`, using the same labels and the same `unknown` default.
- **#16 open format / import-export:**
  - Archives and snapshots **must** round-trip the source detail fields, `claimAttribution.basis`, and correction history (events + revisions) losslessly.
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
| **C3** | S3 | Migrate a DB seeded at `0003` with heuristic, agentaab, legacy, manual and merged nodes to `0005` | `claim_basis` follows the §5.1 table for each seeded row. The evidence-string drift test exists and passes | Migration test output |
| **C4** | S3 | `PATCH /api/sources/:id` on the mixed sample source: origin → `personal`, `dryRun` then real with `reapplyToNodes: true`. Also set author, URL and date. Invalid inputs: bad origin, `javascript:` URL, `2026-13-01`, other-workspace ID | The reapply set is L6 and L7, the only `source`-basis nodes. L2–L5 are reported under `skipped.content`. L7 becomes `personal`. L6 (`> Evidence:`) re-derives to `unknown` (quoted in a non-external source), so it is not written or listed in `updatedNodeIds`. The dry run and the real run report the same IDs. Source content is byte-identical. One `source` event and one #6 manual revision exist, and the revision diff shows only the `claimAttribution` changes. The details persist across reload and in export. Invalid inputs return `400`, and the cross-workspace ID returns `404` | Repository + HTTP test output, revision diff JSON |
| **C5** | S3 | Correct L3 (`external`) to `personal` with a reason. Try `personal` on an `ai_generated` node | L3 becomes `personal`, basis `human`, with evidence including the reason. Authorship, generation, approval and anchors are unchanged. `GET /api/nodes/:id/revisions` and #6 history show before/after attribution, and the #6 anchor row still says `external · Analyst (SemiAnalysis)`. The Inspector shows "Originally extracted as". The `ai_generated` case returns `422 ATTRIBUTION_NOT_ALLOWED` and nothing changes | Test output + Inspector screenshot |
| **C6** | S4 | Analyst report "HBM supply will be constrained" (external) and personal note "HBM demand may be overestimated" (personal). Manual-merge external into personal without the flag, then with it. Exercise a conflicting merge candidate in ProposalPage | Without the flag: `409 ATTRIBUTION_CONFLICT` and the graph is unchanged. With the flag: `mixed`, basis `merge`, and both originals recoverable (events + #6 anchors). The candidate UI defaults to Keep separate, and Link as `contradicts` creates the edge with both nodes intact. A same-perspective merge behaves exactly as before | Test + local HTTP/UI output |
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

**Waiting on the production environment** (to be verified after deployment, behind Access):
- (a) The hosted AI extraction path for #3 criteria 2–3 is so far verified only against local contract fixtures. It needs the updated capability published to agentaab.
- (b) Remote D1 migrations `0003` → `0005` applied, with C3–C5 re-checked against the production D1.
- (c) C2, C5 and C7 UI checks behind Access.
- No change to canvas layout, sidebar architecture or visual theme beyond the controls listed above.
