# Spec & TD: Open Graph Format & Import/Export — Versioned Interchange, Lossless Workspace Archive, Reviewed Imports

- **Issue:** [jerryleooo/explorer#16](https://github.com/jerryleooo/explorer/issues/16) (body confirmed 2026-12-08)
- **Product PRD:** [jerryleooo/business#97](https://github.com/jerryleooo/business/issues/97) (portable SQLite/D1, recoverable knowledge)
- **Builds on (merged designs):** [`docs/spec-versioned-graph-diff.md`](./spec-versioned-graph-diff.md) (#6: revisions, change rows, typed patch, review/commit), [`docs/spec-graph-diff-workspace.md`](./spec-graph-diff-workspace.md) (#7: Diff Workspace review), [`docs/spec-source-claim-attribution.md`](./spec-source-claim-attribution.md) (#3: source origin, claim attribution, anchors), [`docs/spec-natural-exploration-map.md`](./spec-natural-exploration-map.md) (#8: `map_placements` layout store), [`docs/spec-conversation-map-ingestion.md`](./spec-conversation-map-ingestion.md) (#9: conversation threads/turns/messages, `proposal_sources`; it names #16 as the owner of archiving them)
- **Implementation it depends on:** #6 implementation **merged** (PR #14, `main` @ `15e073e`; §11 records what was verified there and the one gap); #7 implementation PR #19 (draft) for the review UI.
- **Built on by (extension points only, not designed here):** #17 Graph DSL & Patch DSL, #18 Git interoperability, #21 Graph Tool API (read-only `validate_patch`, pinned revisions)
- **Working name:** Explorer Graph Format (**EGF**). Names and file extensions are provisional (issue non-goal).
- **Status:** Design Review (Stage 1)

## 1. Product Boundary & Goal

Explorer knowledge must be **portable and independently recoverable**: a user can take their graph out, keep it, inspect it with ordinary tools, and bring it back without Explorer's database, UI, renderer or any AI service.

Today (`main` @ `9c38d80`):

- `GraphExport` (`version: 1`) in `src/domain/types.ts`, `exportAll()` in `SqlGraphRepository`, `GET /api/export` and the header link **Export JSON** (`web/App.tsx`) dump the accepted graph, sources, node revisions, sessions and events. There is **no schema, no import, no checksum, no draft/proposal data**, and once #6 lands it gains revision tables additively (#6 §3.4) but stays `version: 1`.
- Text/Markdown import (`POST /api/imports`) is extraction, not lossless structured import.
- IDs are `crypto.randomUUID()` and every table has a **global** `id` primary key plus an application-level `workspace_id` (always `"default"`; there is no workspace selection and **no API authentication**).

**Goal of #16:**

1. **An open, versioned interchange contract** — JSON Schemas, a written specification, examples, a validator and deterministic serialization — independent of UI, DB and hosted AI. It defines three artifact kinds:
   - **Graph Snapshot** — the accepted graph at a revision, whole or a scoped subgraph with explicit boundary references;
   - **Graph Patch** — typed operations against a base revision, using the #6 patch contract; **never self-authorizing**;
   - **Workspace Archive** — the complete supported current and historical state of a workspace, lossless for every persisted field that the current schema level supports.
2. **Restore** an archive into an explicitly authorized **empty** workspace, preserving IDs, revisions, change history, proposals and review decisions as historical records.
3. **Reviewed import** of a Snapshot, Patch or Archive into a **non-empty** workspace: always compiled to a #6 draft proposal, previewed as an actual semantic diff in the #7 Diff Workspace, and applied only by explicit #6 decisions. No silent overwrite, no duplicate-by-title, no fabricated history, no deletion by omission.
4. **Treat every artifact as untrusted input**: bounded size and expansion, strict schema validation, version negotiation, referential and history integrity checks, path-safe archive handling, no code execution and no network fetches.
5. **Real import/export UI, API and a portable library/CLI** with dry-run validation, error details and atomic publication. Structured import needs no AI and no credentials.

**Binding product decisions** (from #6/#7 and the issue):

- Every non-manual mutation (AI, import, external patch) is a reviewed draft; only explicit human decisions commit it. Imported authorship, approval flags or declarations never authorize anything.
- Manual graphical editing remains first-class and direct; nobody needs AI, DSL or import to edit.
- One canonical graph/revision history. Interchange is a **view and a transport**, never a second source of truth or a new database.

## 2. Core Concepts

| Concept | Definition |
| --- | --- |
| **Artifact** | One EGF document: a Snapshot or Patch (single JSON document) or an Archive (manifest + record files, ZIP or directory form) |
| **Envelope** | The common header of every artifact: `format`, `formatVersion`, `kind`, `namespace`, `features`, `requires`, `generator`, `extensions` (§4.1) |
| **Namespace** | A stable UUID identifying one workspace lineage. Entity IDs are unique within a namespace. Minted lazily per workspace, stored in `workspaces` (§8) |
| **RevisionRef** | `{ namespace, seq, revisionId }` — a pinned accepted revision. `seq` alone is not an identity across databases; `revisionId` detects divergence |
| **Lineage** | An artifact is **same-lineage** when its `namespace` equals the target's namespace, else **foreign** |
| **Profile** | What an artifact claims to contain: `lossless` (Archive; every supported field) or `knowledge` (Snapshot/Patch; knowledge + attribution + optional layout) |
| **Loss report** | Machine-readable list of everything an operation could not carry: unknown optional fields dropped, unavailable features, approvals not transferred, history not merged, unresolved boundary refs |
| **Interchange job** | Durable record of one restore or import attempt: digest, status, report, staging id, resulting proposal (§8) |
| **External reference** | `provenance.interchange = { namespace, externalId, artifactDigest, jobId }` on entities created by a foreign import; makes re-import idempotent (§7.3) |
| **Content digest** | `sha256:` of the canonical (JCS) serialization of an artifact's content, excluding volatile envelope fields (§4.3) |

**Invariants (in addition to #6 I1–I11 and #7 W1–W7):**

- **F1 – Import never commits.** Validation, dry-run, job creation and proposal creation write zero accepted rows, zero revisions and never move `last_seen`. Only #6 decisions commit (#6 I2).
- **F2 – Restore is all-or-nothing.** A restore either publishes the complete validated archive into the target in one atomic batch or leaves the target byte-for-byte unchanged (§6.3–§6.5).
- **F3 – No authority from content.** `approvedByHuman`, `approvedAt`, op `status`/`decision`, review-log rows, `actorType` and authorship in an artifact are **historical metadata** at best. On reviewed import they are never applied; on restore they are restored as history and labelled unverified (§6.6).
- **F4 – No deletion by omission.** An entity absent from a Snapshot is never removed. Only an explicit `remove_*` op in a Patch, reviewed and accepted, removes anything.
- **F5 – Distinct claims stay distinct.** Import uses #6's strict proposition-equivalence rule (#6 §4.1) and conflicting-claim rule (#6 §4.3). Same title is never "same node".
- **F6 – Lossless or labelled.** Every persisted column is either carried by the Archive codec or listed in the exclusion table (§5.4); a test enforces this against the live schema (§12).
- **F7 – Deterministic output.** Exporting the same revision/scope with the same options yields byte-identical content files; only the envelope `generatedAt` may differ, and it can be omitted (§4.3).
- **F8 – Bounded, non-executing input.** No artifact field is ever evaluated, fetched, followed or executed (§9).

## 3. Scope & Non-Goals

| Area | In #16 (P0) | Deferred / elsewhere |
| --- | --- | --- |
| Format | Envelope, 3 kinds, JSON Schemas generated from one zod source, spec doc, examples, conformance fixtures, version policy, legacy v1 reader | Textual DSL encoding (**#17**); Git repository layout and sync (**#18**); JSON Canvas/GraphML/Markdown/Mermaid adapters with loss reports (later) |
| Export | Snapshot at any accepted revision (whole or scoped), Archive of the workspace, legacy `GET /api/export` unchanged | Scheduled/automatic backups (#18) |
| Restore | Archive → empty workspace, staged + atomically published, verified by re-export digest | Restore into a workspace in the **same database as the source** while IDs collide (needs composite keys; §10) |
| Reviewed import | Snapshot / Patch / Archive-head into non-empty workspace → #6 proposal → #7 review | Merging another lineage's **history** (only its head knowledge is proposed) |
| Validation | Dry-run endpoint + library function; typed diagnostics with JSON Pointer paths | Line/column diagnostics for DSL (#17 extends the diagnostic shape) |
| Agents | Pure, side-effect-free `validatePatchArtifact` usable by #21 | The #21 REST/MCP tool surface and auth |
| UI | Export menu (Snapshot / Archive / legacy JSON) with sensitive-data warning; Import dialog with validation preview → #7 Diff Workspace; Restore only on an empty workspace | Visual redesign |

**Non-goals (issue):** textual DSL, Git synchronization, plugin marketplace, mandatory graph DB, full version branching, a new storage engine, AI in the import path.

## 4. The Format

### 4.1 Envelope (all kinds)

```jsonc
{
  "format": "explorer-graph",            // constant; identifies EGF
  "formatVersion": "1.0",                // MAJOR.MINOR (§4.5)
  "kind": "snapshot" | "patch" | "archive-manifest",
  "profile": "knowledge" | "lossless",
  "namespace": "6f1c…-uuid",             // lineage of every ID inside (§2)
  "features": ["layout", "frontier", "anchors"],   // optional features this artifact uses
  "requires": [],                        // features a reader MUST understand or reject (§4.5)
  "generator": { "name": "explorer", "version": "<git sha or semver>", "schemaLevel": "0005" },
  "generatedAt": "2026-12-08T10:00:00.000Z",       // optional, volatile, excluded from contentDigest
  "contentDigest": "sha256:…",            // over canonical content (§4.3)
  "extensions": { }                      // reserved: keys are reverse-DNS or issue-scoped ("dev.explorer.dsl"), §4.6
}
```

- All text is UTF-8 JSON. Strings are preserved **exactly** (no Unicode normalization on write or read); lone surrogates and invalid UTF-8 are rejected.
- Timestamps are RFC 3339 UTC with milliseconds, as persisted today.
- IDs are opaque strings, 1–128 chars, `[A-Za-z0-9._:-]`. Existing UUIDs qualify. Temp IDs (Patch only) start with `$` (§4.2.2).
- Numbers: `confidence` in `[0,1]` or `null`; `x`/`y` finite or `null`; `seq` non-negative safe integers.

### 4.2 Artifact kinds

#### 4.2.1 Graph Snapshot (`kind: "snapshot"`, `profile: "knowledge"`)

```jsonc
{
  …envelope,
  "revision": { "namespace": "…", "seq": 12, "revisionId": "…", "historyComplete": true },
  "scope": null | { "rootNodeIds": ["…"], "depth": 2, "domains": ["chips"], "edgeTypes": null },
  "nodes":     [ NodeRecord ],      // knowledge projection + attribution + optional layout
  "edges":     [ EdgeRecord ],      // only edges whose both endpoints are in `nodes` …
  "boundary":  [ BoundaryRef ],     // … plus edges crossing the scope, with a stub of the outside endpoint
  "frontiers": [ FrontierRecord ],
  "anchors":   [ AnchorRecord ],    // node_source_anchors at that revision (incl. primary anchors as stated on nodes)
  "sources":   [ SourceRecord ]     // every source referenced by nodes/anchors, with full content + sha256
}
```

- **NodeRecord** = `{ id, type, title, body, status, stopNote, confidence, domain, sourceRefs, claimAttribution, attribution: { authorship, generationType, provenance, approvedByHuman, approvedAt }, createdAt, updatedAt, layout?: { x, y, pinned } }`. `provenance.anchor` (primary anchor) and `mergedCount` stay inside `provenance` exactly as persisted (#3).
- **EdgeRecord** = `{ id, sourceId, targetId, type, metadata, attribution, createdAt }`. Parallel edges are distinct records by `id`.
- **FrontierRecord** = `{ nodeId, potential, uncertainty, nextAction, blockedBy, reopenCondition, lastExploredAt, authorship, generationType, approvedByHuman, createdAt }`.
- **AnchorRecord** = `{ id, nodeId, sourceId, lineStart, lineEnd, quote, claimAttribution, createdAt }`.
- **SourceRecord** = `{ id, kind, origin, name, content, contentHash, createdAt }`. `contentHash` = `sha256:` of the UTF-8 bytes of `content`; the validator recomputes it.
- **BoundaryRef** = `{ edge: EdgeRecord, outside: { nodeId, type, title, domain, side: "source"|"target" } }`. Stubs are context, never imported as nodes.
- Historical snapshots come from #6 `graphAt(seq)`; anchors from #6 replay (#6 §3.2). **Layout is resolved for the snapshot's own point in time, never from a later state:**
  - `revision` resolved from `head` (the live head at export): `layout` comes from the current Hybrid Map placement (#8 `map_placements`, `view_id = 'hybrid-map'`) when #8 is on `main`, else the node `x/y/pinned` columns; the snapshot declares `features: ["layout:live"]`.
  - an explicit historical `revision = r` (even if `r` equals the current head seq at a later export): `layout` is the #6 change-row snapshot hint at or before `r` (`capturedAtSeq` semantics, #6 §5.4), and for nodes without a hint the #8 §4.3 deterministic fallback, computed only from `graphAt(r)`; declared as `features: ["layout:historical-hint"]`. Current placements are never read for it.
  - Consequently exporting revision `r`, dragging nodes, and exporting `r` again yields byte-identical output (deterministic mode); AC2 tests exactly this. Archives carry the current placements as view state (§5.4), never as historical layout.
- Only the **accepted** graph is exported in a Snapshot; drafts appear only in Archives.

#### 4.2.2 Graph Patch (`kind: "patch"`, `profile: "knowledge"`)

```jsonc
{
  …envelope,
  "base": { "namespace": "…", "seq": 12, "revisionId": "…" },   // REQUIRED; the revision the author saw
  "sources": [ SourceRecord ],                                    // sources referenced by new nodes/anchors
  "operations": [
    { "opId": "op1", "dependsOn": [], "op": { "kind": "add_node", "nodeId": "$e2", "node": DraftNodeRecord } },
    { "opId": "op2", "dependsOn": ["op1"], "op": { "kind": "add_edge", "edgeId": "$x", "sourceId": "$e2", "targetId": "n_H", "type": "supports" } },
    { "opId": "op3", "dependsOn": [], "op": { "kind": "update_node", "nodeId": "n_H", "set": { "confidence": 0.7 }, "expect": { "confidence": 0.5 } } }
  ]
}
```

- `op` is exactly the **#6 `PatchOp` union** (#6 §3.5): `add_node`, `add_edge`, `update_node`, `remove_node`, `update_edge`, `remove_edge`, `merge_nodes`, `attach_source`, `set_frontier`, `clear_frontier`, `set_status`. Payloads are **self-contained** like #6 `original_payload`. The schema is generated from the same zod definitions #6 uses for `POST /api/patches` validation, so there is one authority (§4.4).
- **Canonical vs temp IDs.** A reference is either canonical (an ID in `base.namespace`) or a temp ID (`$name`, unique within the patch) introduced by an `add_*` op of the same patch. Temp IDs are minted into real IDs at import (#6 I5). A canonical ID that does not resolve is a diagnostic, never a silent creation.
- **Absent vs null.** In `set`/`expect`, an absent key means "not touched / not asserted"; an explicit `null` means "set to null" / "expect null" and is allowed only on nullable fields (`stopNote`, `confidence`, frontier fields, `claimAttribution.speaker/evidence`).
- **Forbidden in a Patch** (schema-rejected, diagnostic `FORGED_APPROVAL`): `status`, `decision`, `committedRevisionId`, `approvedByHuman`, `approvedAt`, any review-log content. Attribution on `add_*` payloads may declare `authorship`/`generationType`, but `approvedByHuman` is always forced to `false` by the importer (#6 I1, F3).
- No implicit deletion (F4); `remove_node` must be accompanied by explicit `remove_edge` ops for incident edges or they are auto-generated as dependent ops exactly as #6 §4.2 specifies.

#### 4.2.3 Workspace Archive (`kind: "archive-manifest"`, `profile: "lossless"`)

An Archive is a **set of files**: one `manifest.json` (the envelope) plus JSONL record files (source text included). It has two equivalent encodings: a ZIP file (`.egf.zip`) and a plain directory (the same relative paths; this is the form #18 will commit to Git).

```
manifest.json
graph/nodes.jsonl            graph/edges.jsonl          graph/frontiers.jsonl     graph/anchors.jsonl
history/revisions.jsonl      history/revision-changes.jsonl
proposals/proposals.jsonl    proposals/operations.jsonl proposals/review-log.jsonl
sources/sources.jsonl        sources/contents.jsonl     sources/metadata-changes.jsonl   (#3 S3 `source_metadata_changes`)
audit/node-revisions.jsonl   audit/events.jsonl         audit/sessions.jsonl
state/cursors.jsonl
conversations/threads.jsonl  conversations/turns.jsonl  conversations/attempts.jsonl  conversations/outcomes.jsonl  conversations/messages.jsonl  proposals/proposal-sources.jsonl   (when #9 is on main)
view/placements.jsonl        view/layout-versions.jsonl                                                                           (when #8 8B is on main)
```

- `graph/*` hold **every** row of the workspace, accepted *and* draft (`proposalId` is a field), so open proposals restore exactly.
- `history/*` hold all #6 `graph_revisions` and `graph_revision_changes` (full `before`/`after` JSON, `cause`, `opId`).
- `proposals/*` hold proposals (incl. `inputBaseRevisionSeq`, `inputBaseKind`, `reviewBaseRevisionSeq`, `inputPatchHash`, `inputKind`, `extractor`, `mergeCandidates`), operations (current **and** `original*` payloads, `expect`, `dependsOn`, `status`, `conflict`, `decision`, `committedRevisionId`) and the review log (incl. `requestHash`, `result`).
- `sources/sources.jsonl` holds one record **per source row** with its full metadata (`id`, `kind`, `origin`, `name`, `contentHash`, `createdAt`). Two sources with identical text but different `origin`/`name`/`kind` stay two records. `sources/contents.jsonl` holds the text once per distinct exact text (`{ contentDigest, content }`, sorted by digest, where `contentDigest` is `sha256:` of the UTF-8 bytes; each source record carries it, and also its stored `contentHash`, which is the importer's normalized-text hash and may be NULL on legacy rows, unchanged): byte-level deduplication only, never a merge of source identity. The number of entries never depends on how many sources there are. "Original source bytes" today means the UTF-8 text Explorer stored; binary attachments are not implemented and are listed under `unavailable` (§5.4).
- `audit/*` carry legacy `node_revisions`, `session_events` (with `revisionId`) and `exploration_sessions` unchanged.
- `state/cursors.jsonl` carries `graph_cursors` (`last_seen`).
- **Exact allowed path set.** The allowed entries are the union of fixed per-feature sets, and the manifest's `features` must list exactly the optional sets present:
  | Set | Paths | Count |
  | --- | --- | --- |
  | core (always) | `manifest.json`; `graph/{nodes,edges,frontiers,anchors}.jsonl`; `history/{revisions,revision-changes}.jsonl`; `proposals/{proposals,operations,review-log}.jsonl`; `sources/{sources,contents,metadata-changes}.jsonl`; `audit/{node-revisions,events,sessions}.jsonl`; `state/cursors.jsonl` | 17 |
  | `conversations` | `conversations/{threads,turns,attempts,outcomes,messages}.jsonl`; `proposals/proposal-sources.jsonl` | 6 |
  | `map-placements` | `view/{placements,layout-versions}.jsonl` | 2 |
  Every path of each declared set must be present (empty files allowed), no other path may appear (`UNEXPECTED_ENTRY`), and a set's paths without its feature declared are rejected. With both optional features the archive has 25 entries; the entry-count limit is the size of the allowed set for the declared features (max 25 in format 1.0), and any future feature adds its own fixed set in a MINOR version. AC1 round-trips an archive with **both** features.
- **Feature-gated entries.** `conversations/*` and `proposals/proposal-sources.jsonl` carry the #9 tables (and `proposals.turn_id` / `supersedes_proposal_id` as proposal fields); `view/*` carries the #8 `map_placements` (per `view_id`, including rows for removed/draft nodes, which have no FK by #8 design) and `map_layout_versions`. Each set is written, and listed in `features` (`conversations`, `map-placements`), exactly when the owning migration is on the exporting database; an archive from a database without them lists the feature under `unavailable`. A reader that does not know a feature an archive *uses* refuses restore (§4.5 rule 5).
- **No in-flight work is archived.** If the read snapshot contains a #9 `conversation_thread_locks` row (a turn still `processing`), archive export returns `409 TURN_IN_PROGRESS` instead of exporting a turn that could never complete after restore. Transient guard/lock tables are excluded (§5.4).

`manifest.json` adds to the envelope:

```jsonc
{
  "head": { "namespace": "…", "seq": 42, "revisionId": "…" },
  "baseline": { "seq": 0, "historyComplete": false, "createdAt": "…" },
  "entries": [ { "path": "graph/nodes.jsonl", "record": "node", "count": 1234, "bytes": 456789, "sha256": "…" } ],
  "counts": { "nodes": 1234, "draftNodes": 12, "edges": 3456, "revisions": 43, "proposals": 7, "sources": 20 },
  "exclusions": [ { "data": "proposal_creation_requests", "reason": "idempotency cache; derived" } ],
  "unavailable": [ { "feature": "binary-attachments", "reason": "not implemented" } ],   // plus conversations / map-placements when their migrations are absent
  "contentDigest": "sha256:…",          // record files only
  "manifestDigest": "sha256:…"          // whole manifest incl. namespace/head/features (§4.3 rules)
}
```

- Each JSONL line is one record in canonical JSON (§4.3); lines end with `\n`; files are sorted by the record's sort key (nodes/edges/anchors/sources by `id`; revisions by `seq`; changes by `(seq, ord)`; proposals by `(createdAt, id)`; operations by `(proposalId, ord)`; review log by `(proposalId, seq)`; events by `(timestamp, id)`).
- `contentDigest` = `sha256` of the canonical JSON array `[[path, sha256], …]` sorted by path: it identifies the **record content** only.
- `manifestDigest` = `sha256(JCS(manifest without generatedAt and manifestDigest))`: it covers `namespace`, `head`, `baseline`, `features`, `requires`, `entries`, `counts`, `exclusions`, `unavailable`, `extensions` and `contentDigest`, i.e. everything that can change what a restore or import does. It is the archive's identity for idempotency and for `interchange_jobs.artifact_digest`; readers recompute and verify it (`DIGEST_MISMATCH`).
- A restored workspace re-exported must reproduce the same `contentDigest` and the same `namespace`/`head` (§6.5 verifies this on the staged copy before publication).

### 4.3 Canonical serialization & digests

- **Canonical JSON** = RFC 8785 (JCS): lexicographically sorted object keys, ECMAScript number formatting, minimal escaping, no insignificant whitespace. Used for every digest and every JSONL line.
- **Pretty form** (Snapshot/Patch files meant for humans) = the same key order with 2-space indentation and a trailing newline. Parsing the pretty form and re-canonicalizing yields the canonical form.
- Arrays with set semantics are sorted by the record sort key on write; readers accept any order and the validator reports nothing for order. Arrays with order semantics (`operations`, `dependsOn` as written, `sourceRefs`) are preserved.
- `contentDigest` for Snapshot/Patch = `sha256(JCS(artifact without generatedAt and contentDigest))`. Readers recompute it; a mismatch is `DIGEST_MISMATCH` (hard error).
- `generatedAt` is optional; `export --deterministic` (CLI) and `?deterministic=1` (API) omit it so repeat exports are byte-identical (F7; needed by #18).

### 4.4 Schemas: one authority

- `src/interchange/schema.ts` defines the format with **zod** (already a dependency). The #6 `PatchOp` zod definitions are imported, not copied.
- `pnpm schemas:generate` writes JSON Schema (draft 2020-12) via `z.toJSONSchema` to `schemas/egf/1.0/{envelope,snapshot,patch,archive-manifest,records}.schema.json`. These files are the published contract.
- A test regenerates them and fails if the checked-in files differ, so docs, runtime and schema cannot drift. Runtime validation uses zod directly (no `ajv`/`new Function`, which Workers forbid).
- `docs/egf/README.md` (written in the implementation PR) is the human spec: field tables, version policy, examples under `docs/egf/examples/` (bilingual Chinese/English, cycles, parallel edges, conflicting claims, multiple anchors), legacy mapping and limitations.

### 4.5 Versioning & negotiation

- `formatVersion = MAJOR.MINOR`. This design defines **1.0**.
- **MINOR** may only add optional fields, optional features, new `kind`s or new optional op kinds behind a feature name. **MAJOR** changes anything else (renames, semantics, removing fields, making optional required).
- Reader rules:
  1. `format` must be `explorer-graph`, else `UNSUPPORTED_FORMAT` (or legacy v1 detection, §4.7).
  2. Higher MAJOR than supported → `UNSUPPORTED_VERSION` (reject).
  3. Any entry in `requires` the reader does not implement → `UNSUPPORTED_REQUIRED_FEATURE` (reject). Writers put a feature in `requires` whenever dropping it would change meaning (e.g. a new op kind).
  4. Higher MINOR with only optional unknowns: fields belonging to features listed in `features` but unknown to the reader are dropped **with a loss report entry**. Unknown fields not covered by a declared feature → `UNKNOWN_FIELD` (reject). Schemas are otherwise strict (`additionalProperties: false`).
  5. **Restore requires zero loss**: any loss-report entry other than `unavailable` features the archive itself declares aborts restore (`LOSSY_RESTORE_REFUSED`). Reviewed import may proceed with the loss report shown in the preview.
- `GET /api/interchange/capabilities` returns `{ formats: [{ format, versions: ["1.0"], kinds, features }], legacy: [{ version: 1 }], limits }` so clients (#17 CLI, #18 adapter, #21 agents) can negotiate before upload.
- Writers always emit the highest version they support unless asked for a lower compatible one (`?formatVersion=1.0`).

### 4.6 Extension points (reserved, not designed here)

| Consumer | Reserved now | Contract they can rely on |
| --- | --- | --- |
| **#17 DSL** | `extensions["dev.explorer.dsl"]`; artifacts may carry `encoding: "json"` (default) — a DSL is another encoding of the *same* Snapshot/Patch objects; diagnostic `location` may carry `{ line, column }` in addition to `path` | DSL text compiles to an EGF Snapshot/Patch object, then goes through the same `validateArtifact`/`compilePatch` and the same import path. No second authority. Field matrix = the `knowledge` profile here |
| **#18 Git** | Directory form of the Archive (§4.2.3); deterministic mode (§4.3); `manifest.exportBase: RevisionRef` for "exported at" checkpoints; `extensions["dev.explorer.git"]` | Byte-stable files per revision, stable sort keys, RevisionRef for three-way import (§7.2), restore and reviewed import as the only ways back in |
| **#21 Tool API** | `RevisionRef`; `validatePatchArtifact()` (§7.5) as a pure function; diagnostic code registry (§9.3); `candidateDigest` | Read-only validation against a pinned revision, typed bounded diagnostics, no writes; Explorer revalidates at commit (#6) |

Extension values are opaque to the core reader: preserved verbatim in Snapshot/Patch round trips when the reader does not understand them, never interpreted, never executed, size-bounded like everything else.

### 4.7 Legacy `GraphExport v1`

- Detected by top-level `version: 1` and no `format`.
- **Mapping:** `nodes/edges` → Snapshot records (accepted rows only; draft rows in v1 do not exist because `getGraph()` excludes them); `sources` → SourceRecords (hash computed on read); `revisions`/`sessions`/`events` → legacy audit.
- **Reviewed import:** treated as a foreign or same-lineage Snapshot without a revision (`revision: null`) → two-way compile (§7.2). Loss report: `legacy_v1_no_revision_history`.
- **Restore into empty workspace:** allowed as a **legacy restore**: accepted rows, sources, sessions, node revisions and events are restored with their IDs; #6 then creates a `baseline` with `historyComplete = false` (the same label as a migrated workspace, #6 §3.3). No graph revisions are fabricated.
- After #6 lands, `GET /api/export` keeps emitting v1 with the additive #6 keys (#6 §3.4); the v1 reader ignores those keys and the loss report says so (users wanting history use the Archive).

## 5. Export

### 5.1 Snapshot export

`GET /api/interchange/snapshot?revision=<seq|head>&root=<nodeId>&depth=<0..5>&domain=<d>&layout=0|1&deterministic=0|1`

1. Resolve `revision` through #6 (`head` → concrete seq; unknown → `422`; pre-baseline in a migrated workspace → #6 `pre_migration_history`).
2. Load `graphAt(seq)` and anchors at `seq` (#6 replay). Never read draft rows.
3. Apply scope: nodes reachable from `root` within `depth` hops (either direction, all or listed edge types), intersected with `domain` if given. Edges with both endpoints in scope → `edges`; with exactly one → `boundary` with an outside stub at that revision.
4. Collect referenced sources (`sourceRefs`, `provenance.sourceId`, anchors). Sources are immutable rows, so content at any revision is the stored content.
5. Serialize canonically, compute `contentDigest`, respond with `Content-Disposition: attachment; filename="explorer-snapshot-r<seq>.egf.json"`.

Reads only. The only write it can cause is #6's existing lazy `ensureBaseline()` on first revision-aware access.

### 5.2 Archive export

`GET /api/interchange/archive?layout=1&deterministic=0|1` → `application/zip`.

- **One read snapshot for all tables.** `head` alone cannot prove consistency: #6 reject-only decisions, op edits, refresh, cursor acks and layout writes change archive tables without moving `head`. The export therefore reads **every** table in §5.4 inside a single read transaction:
  - D1: one `db.batch()` containing only the `SELECT`s (D1 executes a batch as one transaction, so all statements see the same state);
  - local SQLite: `BEGIN` … all `SELECT`s … `COMMIT` on one connection.
  The `SqlDatabase` port gains `readSnapshot(statements): Promise<rows[][]>` implemented both ways (and in `tests/d1Shim.ts`). Rows are not paginated across separate calls. If the snapshot cannot be read in one transaction (D1 result-size or time limit), export fails with `413 ARCHIVE_TOO_LARGE_FOR_API` and directs the user to the CLI; it never stitches several reads into one archive.
- AC1 includes an interleaving test: a barrier driver runs a reject-only decision, an op edit, a cursor ack and a layout drag between the export's statements; the archive must reflect either all-before or all-after for each, and its validation (§6.2) must pass.
- Streams JSONL entries into a ZIP (store or deflate). Hashes are computed while writing; the manifest is written last but placed in the central directory so readers find it first.
- API size cap (§9.1). Larger workspaces use the CLI against a local database.

### 5.3 Sensitive-data warning

Export UI shows, before download: *"This file contains the full text of every imported source, all drafts and review history. Anyone with the file can read it. It contains no passwords or API keys."* Archive export requires ticking this acknowledgement; the API requires `?acknowledgeSensitive=1` for archives (a deliberate-intent guard, not authentication).

### 5.4 Coverage & exclusions (F6)

| Persisted data | Archive | Snapshot | Notes |
| --- | --- | --- | --- |
| `nodes` (all columns incl. `x/y/pinned`, claim columns) | yes | accepted, knowledge + attribution (+ layout if `layout=1`) | |
| `edges` (incl. `metadata`) | yes | accepted | |
| `frontiers` | yes | accepted | |
| `node_source_anchors` (#6) | yes | at revision | |
| `sources` (incl. `origin`, `content_hash`) | yes (metadata per row + text in `contents.jsonl`) | referenced only | `content_hash` NULL on legacy rows is computed on export; restore writes the stored value back (NULL stays NULL) and the record carries both |
| `graph_revisions`, `graph_revision_changes` (#6) | yes | — | `summary` is exported but treated as a cache: restore recomputes and verifies it |
| `proposals`, `proposal_operations`, `proposal_review_log` (#6) | yes | — | |
| `graph_cursors` (#6) | yes | — | |
| `node_revisions`, `session_events`, `exploration_sessions` | yes | — | |
| `workspaces.namespace` (§8) | yes (envelope `namespace`) | yes | |
| `proposal_creation_requests` (#6) | **excluded** | — | idempotency cache holding serialized responses; not knowledge. Restored workspaces start with empty receipts; replays of pre-restore keys become fresh requests |
| `interchange_jobs`, `interchange_publications`, `interchange_job_steps` (§8) | **excluded** | — | operational log of this database |
| Secrets, env bindings, agentaab tokens | never stored in DB; never exported | — | |
| #9 `conversation_threads`, `conversation_turns`, `conversation_turn_attempts`, `conversation_turn_outcomes`, `conversation_messages`, `proposal_sources`, `proposals.turn_id/supersedes_proposal_id` | yes, feature `conversations` | — | trace IDs in `producer` are kept as diagnostic metadata (#9 keeps secrets out of `producer`/`error`) |
| #9 `conversation_thread_locks` | **excluded**; export refuses while one exists | — | transient lock |
| #8 `map_placements`, `map_layout_versions` | yes, feature `map-placements` (current placements) | `layout:live` snapshots only (resolved from `head`); historical snapshots use the #6 hint + #8 fallback (§4.2.1) | view state, never knowledge |
| #8 `map_layout_guards` | **excluded** | — | transient CAS rows, empty outside a batch |
| Browser-only view state (#7 URL/`sessionStorage`, #8 camera), binary attachments | `unavailable` | — | extend the format (MINOR + feature) when stored server-side |

The conformance test (§12, `interchangeCoverage.test.ts`) reads `PRAGMA table_info` for every table after all migrations and fails if a column is neither mapped by the archive codec nor listed in this table's exclusions. A future migration therefore cannot silently make archives lossy.

## 6. Restore (Archive → empty workspace)

### 6.1 Target & authorization

- **API:** `POST /api/interchange/restores` restores into the request's workspace (today always `"default"`). It requires the workspace to be **empty**: no rows in any workspace-scoped table except an untouched fresh #6 baseline (`seq 0`, `kind = baseline`, `history_complete = 1`, zero change rows) and its `last_seen` cursor. Otherwise `409 WORKSPACE_NOT_EMPTY` (reviewed import is the path for non-empty workspaces).
- The body must include `confirm: "restore-into-empty-workspace"` and an `idempotencyKey`.
- **CLI:** `egf restore <archive> --db <sqlite file> --workspace <id>` for local databases (§7.6).
- **Authorization:** in production every `/api/*` route, including restore/import/export, sits behind Cloudflare Access limited to Jerry's identity (§13.1); the Worker additionally verifies the Access JWT. There is no separate app-level user model in #16. Locally (dev server, CLI on a local file) there is no auth, as today.
- **ID collision limit (P0):** table primary keys are global, so an archive cannot be restored into a database that already contains rows with the same IDs **in any workspace** (e.g. the same database it was exported from). This returns `409 ID_COLLISION` with a count only (no IDs, no workspace names leaked). Restore into a separate database (another local SQLite file, another D1) is the supported path; §10 records the composite-key follow-up.

### 6.2 Validation (before any write)

Streaming, bounded parse (§9.1), then:

1. Manifest: envelope rules (§4.5), entry list, no duplicate/unsafe paths, every listed entry present and no unlisted entries (`UNEXPECTED_ENTRY`), per-entry `sha256`, byte and record counts, `contentDigest`.
2. Records: schema per record type; enum values; ID syntax; duplicate IDs per type (`DUPLICATE_ID`).
3. **Closure: every reference resolves inside the archive, driven by declarations, not by this list.** The archive codec registry declares every reference of every record type: each real FK column (read from `PRAGMA foreign_key_list`) and each logical reference without an FK (`sourceRefs`, `provenance.sourceId`, op payload IDs, `supersedesProposalId`, `turnId`, placement `nodeId`, …). `interchangeCoverage.test.ts` fails if any FK column of the migrated schema has no declaration, so a future FK cannot be skipped. The validator checks every declared reference; the list below is the current content of that registry. **Each declaration also states the target's scope and time**, because a legitimate archive references entities that no longer exist at head:
   - **Real FK columns**: the referenced row must be present in the archive's records for that table (accepted or draft rows alike), exactly what SQLite will enforce after staging — never satisfied by a row of the target database.
   - **Current** (`sourceRefs`, `provenance.sourceId`, edge endpoints, frontier/anchor `nodeId` of current rows): the target exists in the archive's current records (`graph/*`, `sources/*`) — draft rows only for draft referrers of the same proposal.
   - **Historical** (IDs inside `graph_revision_changes.before/after/cause`, `proposal_operations.payload/original_payload/expect`, `conflict`, review-log results): the registry declares for each ID field inside these payloads one of three **kinds**, and the check depends on the kind:
     - **source references** (`sourceId` of `attach_source`, `add_node` provenance/anchors, `sourceRefs`): resolve to a record in this archive's `sources/sources.jsonl` (sources are stored independently, immutable and never in `graphAt`; a proposal may cite a source created in its own creation batch, #6 `sqlGraphRepository.ts` L1597–1599), never to the target database;
     - **created IDs** (`anchorId` of `attach_source`, `nodeId`/`edgeId` of `add_*`): IDs an op introduces (#6 `patch.ts` L1036–1049 writes the anchor with the op's `anchorId`). They are not required to exist before the op. They must be syntactically valid and unique across the archive for their entity type. Only the IDs created by the op's **current committed `payload`** (with `kind`) must match an entity created in that op's revision; IDs in `original_payload` are a historical declaration (checked for syntax and uniqueness only), because review may rewrite an op — #6's merge-candidate decision keeps the `opId` and the original `add_node` payload but turns the current op into `attach_source`/`merge_nodes` and deletes the draft node (`sqlGraphRepository.ts` L3042–3077), so the original `nodeId` never enters the accepted graph;
     - **`opId`**: an operation identity assigned at proposal creation, not a graph entity. It must match its `proposal_operations` row (unique within the archive) and the review linkage in step 6; it is never matched against revision-created entities;
     - **graph-entity references** (targets/endpoints of `update_*`, `remove_*`, `merge_nodes`, `set_status`, frontier ops, `attach_source.nodeId`, edge endpoints referring to existing nodes): checked historically as below.
   For graph-entity references the target must be provable *from the archive*, choosing the evidence by field and op state (never the proposal's mutable `review_base`, which #6 refresh advances for the whole proposal while skipping already-decided ops):
     - `original_payload` / `original_kind`: present in `replay(archive history up to input_base)` (input base is immutable, #6 I8) or introduced by an `add_*` op of the same proposal;
     - an **accepted op with a committed revision R**: present in the state at R's `parent_seq`, or introduced by an `add_*` op of the same proposal that is accepted in R or earlier (same-batch dependencies);
     - an **accepted op without a revision** (no-effect), and **pending, conflict or rejected ops** (current `payload`, `expect`, `conflict`): present at *some* revision between the baseline and head in the archive's replayed history, or introduced by an `add_*` op / draft row of the same proposal. A pending or `conflict` op may therefore legitimately reference an entity that was removed after the op was created — that is exactly what its conflict records — and stays restorable with its conflict;
     - change rows: present in the state at `seq − 1` or created in that revision.
     An entity accepted-then-removed or merged later is therefore valid; an ID that appears nowhere in the archive's current records, drafts or history is `UNKNOWN_REFERENCE`.
   - **Opaque audit IDs** (`session_events.entity_id`, `node_revisions.node_id`, #8 placement `nodeId`): syntax-checked only. They are never dereferenced as links (legacy audit can mention entities deleted before the #6 baseline, and placements outlive nodes by #8 design), and every read of them stays workspace-scoped, so they cannot reach another workspace's data.
   None of these checks consult the target database. A reference is valid only if its target record is in this archive (never "exists somewhere in the database": real FKs only prove an ID exists in *some* workspace). A reference to an ID absent from the archive is `UNKNOWN_REFERENCE`, even if a row with that ID exists in another workspace of the target database (that would otherwise make a restored row point into another tenant). Checked references: edges → nodes; anchors → nodes & sources; frontiers → nodes; nodes `proposalId` → proposals; operations → proposals; `committedRevisionId` → revisions; change rows → revisions; every `contentHash` has exactly one `contents.jsonl` record whose text hashes to it, and no unreferenced content records; `sourceRefs` → sources; events/revisions `sessionId` → sessions (or null); and for `conversations`: turn → thread, turn `refinesProposalId` → proposal, turn `copiedFromTurnId` → turn, attempt/outcome → turn, message → thread and turn **with `message.threadId` = the turn's `threadId`**, message `sourceId` → source, message `proposalId` → proposal, message `revisionId` → revision, `proposal_sources` → proposal and source, proposal `turnId` → turn, proposal `supersedesProposalId` → proposal; for `map-placements`: placement `nodeId` is syntactically valid only (#8 placements intentionally outlive node removal and have no FK), `viewId` from the known set.
4. **Revision chain:** `seq` dense from 0; exactly one baseline at `seq 0`; `parentSeq = seq − 1` for non-baseline; `createdAt` non-decreasing; one net change row per `(revision, entityType, entityId)`; `(revision, ord)` unique.
5. **History replay check:** `replay(baseline, changes up to head)` equals the accepted rows in `graph/*` under the #6 knowledge projection plus attribution — i.e. the history really produces the current graph (`HISTORY_MISMATCH` otherwise). Layout (`x/y/pinned`) is excluded from this comparison because layout writes create no revisions (#6 I4).
6. **Proposal consistency:** recompute each `inputPatchHash` from the `original*` payloads of non-`hand` ops (#6 I10, as `patchHash()` does); for an op with status `accepted`, the check uses only evidence the #6 write path actually stores (no fields added for archiving): its `decision.reviewLogId` must name a review-log row of **this proposal** with `action = decide`; then either (a) `committedRevisionId` is set, that revision has `kind = proposal`, `proposal_id` = this proposal and `review_log_id` = `decision.reviewLogId`, and the review-log row's `revision_id` is that revision — **own change rows are not required**, because #6 writes one revision ID to every op selected in a batch while `applyPatch` stores only the net effective changes (an op with no effect in a mixed batch has none); or (b) `committedRevisionId` is null and the review-log row's `revision_id` is NULL (a batch whose selected ops had no effect at all, #6's no-change branch). Conversely every change row with an `opId` or `cause.opIds` must belong to the revision committed for each of those ops (node rows' `cause.statusOpIds`, #6 §3.2, must be a subset of the row's contributing ops `cause.opIds`, present only when `cause.opIds` lists more than one op; the codec stores `cause` verbatim, so `statusOpIds` round-trips and #7 status attribution is identical after restore), and every `kind = proposal` revision must be named by exactly one decide row of its proposal. Knowledge state cannot be forged through these records because the history replay (step 5) independently checks every state an archive claims. Anything else (unknown or foreign review-log row, revision of another proposal or review-log row, change row of an op not accepted in that revision) is `PROPOSAL_INCONSISTENT`; a revision of `kind = proposal` must reference a proposal; draft rows exist exactly for the materialized `add_*` ops of open proposals; review-log `seq` dense per proposal.
7. Summaries: recompute each revision `summary` from its change rows; mismatch → `SUMMARY_MISMATCH` (cache must be faithful).

Any error → `422 { code, errors: Diagnostic[] }`. Validation runs before the job row exists, so nothing is written.

### 6.3 Job state machine & ownership

Every restore job moves through `validating → staging → verified → published`, or to `abandoned`/`failed`. Ownership is a **lease**: `interchange_jobs.lease_token` (random per owner) and `lease_until`.

Every write batch of a job (each staging chunk, the verify transition, the publish batch, each cleanup chunk) starts with a **guard row**:

```sql
INSERT INTO interchange_job_steps (job_id, step, guard, at)
VALUES (:job, :step, (SELECT 1 FROM interchange_jobs
                      WHERE id = :job AND status = :expectedStatus AND lease_token = :token AND lease_until > :now), :now);
```

`guard` is `NOT NULL` and `(job_id, step)` is the primary key with `step` = last step + 1. If the job changed state, lost its lease, or another writer took the same step, the insert fails and **the whole batch rolls back** (the same unique-slot pattern as #6 §4.4). Each staging batch also extends `lease_until` (e.g. +10 min).

- **Cleanup takes ownership first.** A cleaner may claim a job whose `status ∈ {validating, staging, verified, abandoned}` and `lease_until < now` — `abandoned` is included so a **crashed cleaner can be taken over**. Its claim batch inserts a guard row on those conditions (with the stale token it read), then sets `status = 'abandoned'`, a new `lease_token` and `lease_until = now + lease`. Only then does it delete staged rows, in guarded chunks expecting `status = 'abandoned'` and its own token; every chunk also renews `lease_until`. Deletes are idempotent (`DELETE … WHERE workspace_id = :staging`), so a successor simply continues where the crashed cleaner stopped.
- **Finishing cleanup.** The last guarded batch verifies that no staged rows remain (guard subquery: every staged table count = 0), sets `status = 'failed'` (with the diagnostics) and `idempotency_key = NULL`. Until that batch commits, the key stays reserved and returns `409 JOB_IN_PROGRESS`; staged rows still occupy their global IDs, so a concurrent restore of the same archive gets `ID_COLLISION` and can retry after cleanup.
- **Who runs cleanup.** Any restore request in the same database first claims and cleans every expired job (bounded per request), and the CLI has `egf cleanup --db <file>`. Tests crash a cleaner right after its claim and in the middle of its chunks, then show a second cleaner taking over and finishing, the key being released, and a fresh restore succeeding.
- **Mutual exclusion.** Once `abandoned`, every later staging, verify or publish batch of the old owner fails its guard. Once `published` or `failed`, a claim fails its guard. So either publication or cleanup commits first, never both; tests force each order.

### 6.4 Staging (FK topological order)

After §6.2 succeeds, the job row is created (`status = staging`, `staging_workspace_id = "__egf_staging__:" + jobId`). Records are inserted under the staging workspace id in guarded, **chunked batches** (≤ 100 bound parameters per statement, as #6 §4.4). No app query selects a staging workspace, so staged rows are invisible.

- **Ownership of tables without `workspace_id`.** Some tables are owned through a parent instead of a `workspace_id` column (with #9: `proposal_sources` via `proposal_id`, `conversation_turn_attempts` and `conversation_turn_outcomes` via `turn_id`; any future one likewise). The archive codec registry declares, for every table, either `workspace_id` or exactly one **owner path** (FK chain to a workspace-scoped table); `interchangeCoverage.test.ts` fails if a table has neither. Every operation uses that ownership, never a bare table scan:
  - **export** selects child rows by join to the owner (`… JOIN proposals p ON p.id = ps.proposal_id WHERE p.workspace_id = ?`);
  - **validation** requires each child's owner to be in the archive (closure above);
  - **staging/cleanup/counts** insert child rows only after their owners and delete/count them via the owner (`DELETE FROM proposal_sources WHERE proposal_id IN (SELECT id FROM proposals WHERE workspace_id = :staging)`), children before owners;
  - **publication** moves only workspace-scoped tables; owned rows follow their owners because their owner keys do not change. The publication guard's staged counts (§6.5) include owned tables counted through their owners.
- **Self-references are ordered per row.** A table with an FK to itself (with #9: `conversation_turns.copied_from_turn_id`) cannot be ordered at table level. The registry marks such columns (detected from `PRAGMA foreign_key_list` where the referenced table is the same table); rows of that table are inserted in **row-level topological order** (referenced row strictly before the referencing row, ties by ID), chunks follow that order so a referenced row is always in an earlier batch or earlier in the same batch, and cleanup deletes in the reverse order (children first). A self-reference cycle in an archive is rejected in validation (`REFERENCE_CYCLE`). AC1 and AC3 force a chunk size of 1 so an original turn and its converted turn land in different batches, for both restore and failure cleanup.
- **Insert order is the topological order of the real foreign keys**, computed from `PRAGMA foreign_key_list` over the migrated schema (not hand-written) and asserted by `interchangeCoverage.test.ts`. With 0001–0003 plus the #6 tables of `migrations/0004_graph_revisions.sql` (including `node_source_anchors.revision_id`, L75) it is: `exploration_sessions`, `sources` → `proposals` → `graph_revisions` (→ proposals) → `nodes` (→ proposals) → `edges`, `frontiers`, `graph_revision_changes` (→ revisions), `node_source_anchors` (→ sources, **revisions** via `revision_id`) → `proposal_operations` (→ proposals, revisions) → `proposal_review_log` (→ proposals, revisions) → `node_revisions`, `session_events` (→ sessions), `graph_cursors`. Cleanup deletes in reverse order.
- A primary-key collision is the `ID_COLLISION` signal (§6.1): the job fails and is cleaned by its owner.

### 6.5 Verify the staged copy, then publish it atomically

1. **Verify before anything is visible.** Export the **staging** workspace with the deterministic exporter (same read-snapshot rule as §5.2) and compare its `contentDigest` with the archive's (excluding §5.4 exclusions). Also check per-table row counts. Mismatch → job `failed`, staged rows cleaned, target untouched, error returned. Match → one guarded batch sets `status = 'verified'` and stores `verified_digest` and per-table counts on the job.
2. **Publish batch** (one `db.batch()`, atomic on D1 and local SQLite):
   1. job guard row expecting `status = 'verified'` and the owner's token;
   2. **integrity + emptiness guard:** `INSERT INTO interchange_publications (job_id, target_workspace_id, guard, published_at) VALUES (?, ?, (SELECT 1 WHERE <target still empty> AND <every staged table count = verified count>), ?)`. `guard` is `NOT NULL`, so if the target gained any row or the staged copy changed since verification, the insert fails and the whole batch rolls back. `target_workspace_id` is `UNIQUE`, so two concurrent restores cannot both publish;
   3. delete the target's fresh empty baseline revision and its `last_seen` cursor (only the shape allowed in §6.1);
   4. `UPDATE <table> SET workspace_id = :target WHERE workspace_id = :staging` for every workspace-scoped table (moving rows does not change their content, so the verified digest still holds);
   5. upsert `workspaces (workspace_id = target, namespace = archive namespace, origin = 'restored', restored_from = {jobId, contentDigest, generator, archiveHead})`;
   6. job `status = 'published'`.

The target therefore only ever becomes visible as the already-verified copy (F2). Any failure before or in publication leaves the target unchanged; the owner (or a cleaner after lease expiry, §6.3) removes staged rows. A post-publication re-export is still run by tests as a regression check, but correctness does not depend on it, and concurrent legitimate edits after publication are allowed.

### 6.6 Restored approvals & actors

- Restored `approvedByHuman`, `decision`, review log and `actorType` are **historical records** of the source workspace. They grant nothing: restored **open** proposals remain `pending`/`conflict` and need new decisions; restored accepted state is simply the restored head.
- The workspace carries `origin = 'restored'`; the revision list/API shows *"History restored from archive <digest> on <date>; not independently verified"* on revisions `≤ archiveHead.seq` (#7 history panel shows this label).
- **Actors:** today actors are typed only (`human`/`ai`), with no user IDs, so the mapping is identity. When #21 introduces principals, the archive gains an `actors` feature and restore maps external principals to local ones explicitly (unknown → `external:<id>` label, never a local user).

### 6.7 Idempotency

`POST /api/interchange/restores` with the same `idempotencyKey` and the same **request hash** replays the job result; a different hash → `422 IDEMPOTENCY_KEY_REUSED`. The request hash is `sha256(JCS({ endpoint, targetWorkspace, artifactKind, artifactIdentity, options }))`, where `artifactIdentity` is the archive's `manifestDigest` (§4.2.3), never `contentDigest` alone, so two archives with identical record files but a different `namespace`, `head`, `baseline`, `features`/`requires` or `extensions` are different requests. The key is reserved when the job row is created: a retry while that job is `staging`/`verified` gets `409 JOB_IN_PROGRESS`; when a job's cleanup finishes (§6.3), the final batch sets `idempotency_key = NULL`, so a retry after a failure is a fresh attempt (only successes keep keys, as in #6 §4.1.1). Restoring the same archive again into the now non-empty workspace → `409 WORKSPACE_NOT_EMPTY` (use reviewed import, which yields `no_change`).

## 7. Reviewed Import (into a non-empty workspace)

### 7.1 Flow

`POST /api/interchange/imports` with `{ artifact | upload, idempotencyKey, options: { layout: "keep"|"ignore" } }`:

1. Envelope negotiation, bounded parse, schema and integrity validation (the same validators as §6.2 steps 1–3 for archives; Snapshot/Patch schema + digest + references within the artifact).
2. **Compile** the artifact into #6 typed ops against the current accepted head (§7.2/§7.3) — a pure function `compileImport(artifact, acceptedHead, ctx)` returning `{ ops, diagnostics, lossReport, sources }`.
3. If any diagnostic is an error → `422` with all diagnostics; no writes.
4. Create the proposal through #6 `createPatchProposal` (`input_kind = 'interchange'`, a new string value of the existing TEXT column), in #6's single creation batch, plus the `interchange_jobs` row. The proposal's source is a synthetic `sources` row of kind `interchange` whose content is the canonical manifest/envelope summary (bounded, not the whole artifact); the artifact's own `sources` become `sources` rows referenced by ops. **Interchange never reuses a source by content hash alone** (unlike #6's extraction dedupe): a source record keeps its own `origin`, `kind`, `name` and `createdAt`. An existing local source is reused only if it is the *same source*: same lineage and same `id`, or (foreign) an existing source with identical `origin`, `kind`, `name` and `contentHash`; in both cases all four must be equal. Otherwise a new source row is created, even when the text is identical. Mapping is reported per source in the preview.
5. Zero effective ops → `status = no_change` (#6 §4.1 step 5); the job records `no_change` and the UI says *"Nothing new in this file."*
6. Response: `201 { job, proposal, preview: pending diff, lossReport }`. The UI navigates to `/map?view=diff&compare=input:<proposalId>` (#7). Review, partial accept, conflicts, refresh and discard are entirely #6/#7.

No accepted row, revision or cursor is written by any step (F1).

**Landed with Phase C2 (Snapshot and Patch only).** `POST /api/interchange/imports` takes the artifact as the body (or `{ artifact, idempotencyKey, options }`), with `Idempotency-Key`, `?layout=keep|ignore` and `?rebaseToCurrentHead=1` beside a bare artifact; `GET /api/interchange/imports/:id` reads the job. The creation path is #6's `createPatchProposal` core, run inside the importer's own idempotency scope: the request hash is the artifact's `contentDigest`, its kind and the options, never the IDs this attempt minted. The proposal, the synthetic `interchange` source, the artifact's new sources and the `interchange_jobs` row commit in one batch. The `REFERENCE_REMOVED_SINCE_BASE` zero-write rejection of §7.4 applies to this path (`422`; a creation-batch race is `409`). Rejected artifacts return `422 { code, errors: Diagnostic[] }` (`413` for limits). `pnpm egf import <file> --db <sqlite> [--ignore-layout] [--rebase-to-current-head] [--idempotency-key k]` is the CLI form. **Not yet available:** Archive-head and legacy v1 import (C3), and the dry-run `preview` of `/validate`.

**Landed with Phase C3 (archive head, legacy v1, dry-run preview).** The same endpoint also takes an `.egf.zip` (`Content-Type: application/zip`) and a legacy `GraphExport v1` body. An archive is validated in full (§6.2), then only its accepted head is compiled as a Snapshot of its own lineage (`history_not_merged`, `drafts_not_merged`); the request hash uses its `manifestDigest`, and the job records `artifact_kind = archive`. A legacy v1 export is compiled as a Snapshot without a revision in the importing workspace's own ID space (two-way, §7.2; `artifact_kind = legacy_v1`, `format_version = legacy-1`, request hash = digest of its canonical JSON). `POST /api/interchange/validate?preview=1` is the dry run of §7.5 for all four kinds: it returns the compile's diagnostics and loss report plus `preview { level: "compiled", operations by kind, newSources, rebasedFromUnknownBase, base }`, and writes nothing (not even a baseline or namespace; an un-baselined workspace gets `previewNote`). The preview is the compiled operation summary, not the #6 `applyPatch` diff: the exact per-entity diff is the created proposal's. `pnpm egf import` accepts the same files and `--dry-run`.

### 7.2 Compiling a Snapshot

For each record, resolve the **local identity** (§7.3), then:

| Situation | Ops |
| --- | --- |
| Entity has no local identity | `add_node` / `add_edge` / `set_frontier` / `attach_source` with a freshly minted ID (foreign) or the artifact ID (same lineage, if globally unused; else minted and mapped). Edges depend on their endpoint `add_node`s |
| Local entity exists, knowledge projection equal | nothing (idempotent) |
| Local entity exists, differs, **three-way** possible (same lineage, `revision.revisionId` exists locally) | Diff artifact vs `graphAt(artifact.revision)` per field. Only fields the artifact changed become `update_node`/`update_edge`/`set_status`/`set_frontier` ops, with `expect` = value at the artifact's revision. #6 then marks them `conflict` if head changed that field since (#6 §4.2/§4.5). Local changes made since the export are never reverted |
| Local entity exists, differs, **two-way** (foreign, unknown/diverged revision, or legacy v1) | Never an overwrite of a claim: apply #6 §4.3 — a different `title`/`body`/`claimAttribution` becomes a separate `add_node` (the imported claim, with attribution and anchors) + `add_edge contradicts`-or-`similar_to` (choose `similar_to` unless the artifact itself asserts `contradicts`), carrying `possibleDuplicateOf`. Non-claim fields (`status`, `confidence`, frontier, `domain`) become `update_*`/`set_status`/`set_frontier` ops with `expect` = current head value, shown for review — unless #6 §4.3 rejects them (different claim origin/speaker), in which case the value is carried only on the separate imported claim node |
| Entity in the local graph but absent from the Snapshot | nothing (F4) |
| Boundary ref | if the outside node resolves locally, the edge is compiled like any edge; otherwise skipped and listed in the loss report (`unresolved_boundary`) |
| Same title, different claim | separate `add_node` with advisory `possibleDuplicateOf` (#6 strict equivalence, F5) |
| Anchors | `attach_source` unless an anchor already exists with the same node, the same **resolved source row** (not just the same text), the same lines and quote **and** the same `claimAttribution` (`origin`, `speaker`, `evidence`). Evidence with a different attribution is always kept as a separate anchor |

Attribution: declared `authorship`, `generationType`, `claimAttribution` and `provenance` are preserved as content metadata (subject to #3 `sanitizeClaimAttribution`, so AI content can never be labelled personal); `approvedByHuman`/`approvedAt` are **reset** to `false`/`null` and the loss report lists `approval_not_transferred` (F3). Layout is applied as the draft node's initial `x/y` only if `layout = keep`; it never creates or blocks knowledge ops.

### 7.3 Identity resolution & idempotent re-import

- **Same lineage:** artifact IDs are local IDs. A canonical ID that exists locally with a different entity type → `ID_TYPE_CONFLICT` (error). A canonical ID used as a *reference* (endpoint, merge target) that does not exist locally → `UNKNOWN_REFERENCE`.
- **Foreign lineage:** artifact IDs are never used as local IDs. Each created entity gets a minted ID and `provenance.interchange = { namespace, externalId, artifactDigest, jobId }` (nodes and edges; anchors are deduplicated by content as in §7.2). On re-import, an accepted entity whose `provenance.interchange.{namespace, externalId}` matches resolves to that local ID, so the second import of the same file compiles to zero ops → `no_change`.
- **Pending duplicates:** if an open proposal already has a draft with the same `(namespace, externalId)` (or, same lineage, the same ID), the entity is skipped with info `ALREADY_PENDING { proposalId }`. Re-importing while the first import is still under review therefore creates no duplicates. A rejected draft no longer matches, so the entity can be proposed again with a new minted ID.
- **Job idempotency:** same `idempotencyKey` + same request hash → replay the stored `201`. The request hash is the one defined in §6.7 with `artifactIdentity` = `manifestDigest` for archives and `contentDigest` for Snapshot/Patch (which already covers the whole envelope including `namespace`, `base`/`revision`, `features`, `requires` and `extensions`; only `generatedAt` and the digest itself are excluded, §4.3); different → `422 IDEMPOTENCY_KEY_REUSED`. Imports reuse #6's keyed creation protocol (§4.1.1, `proposal_creation_requests`) unchanged; the `interchange_jobs` row is inserted in the same #6 creation batch with the same key, so both commit or neither does.
- Lookup cost: P0 scans the accepted graph's provenance JSON once per import (O(n), fine at the ≥1,000-node fixture). An index table is a measured follow-up (§10).

### 7.4 Compiling a Patch and an Archive

- **Patch, same lineage, known base** (`base.namespace` = target namespace, a local revision with `base.seq` exists **and** its id equals `base.revisionId`, and `base.seq` ≥ the local baseline): the patch is compiled and validated against `graphAt(base.seq)` and created through #6's **explicit-base** creation (#6 §4.1.1 hashes "the explicit base, if supplied"), so `input_base_revision_seq = review_base_revision_seq = base.seq`. #6's normal machinery then applies: if `head > base`, the pending preview is `rebasable` or `conflicted` from the change rows in `(base, head]`, and an op conflicts when **any entity it reads or writes** (targets, endpoints, merge pair, attach target, anchors) changed there — even if its `expect` still matches (#6 §4.4 step 4, §4.5). Nothing is silently rebased; the reviewer refreshes explicitly.
- **References removed since the base (zero-write rejection; applies to every Patch path, JSON and DSL alike, and is aligned with #17 §5.3).** #6 stores each `add_edge` as a draft row in `edges` and each `attach_source` as a draft anchor row, with real foreign keys to `nodes` (`migrations/0001_init.sql`). A *creating* op whose canonical node reference existed at `base` but no longer exists at the head (removed, or merged away) therefore cannot be kept as a `conflict` draft. Before any #6 call, the compile step checks the references of every creating op (`add_edge` endpoints, `attach_source` node) that are not created by the same patch and answers `REFERENCE_REMOVED_SINCE_BASE { opId, role, id, changedInSeq, mergedInto? }` for each; `mergedInto` is the end of the merge chain that is still present. **The whole request is rejected** (`422`, or `status: "invalid"` in the dry run): no proposal, no draft rows, no source, no job, no idempotency receipt. The message offers re-exporting, or, for a merge, writing the reference to `mergedInto`. Ops that only modify, remove or merge existing entities create no FK-bound draft rows and keep #6's normal `conflict` behaviour. Sources are never removed, so they need no such check. Implemented once, in the repository's creation path (`findRemovedReferences`, `src/domain/removedReferences.ts`), so `POST /api/patches`, the reviewed import and the DSL all get it. **Race:** if a referenced node is removed between this check and the creation batch, the batch (one atomic D1 batch) rolls back on the foreign key. The handler then re-runs the check at the new head and returns `409 REFERENCE_REMOVED_SINCE_BASE` (same details), or `409 PREVIEW_STALE` if every reference is still present; never a `500`, never a partial write. The FK mapping applies only when an explicit `base` older than the head was supplied; without one the original error propagates unchanged. A `base` newer than any revision the workspace has (including any base on a never-used workspace) is refused with `422 BASE_REVISION_UNKNOWN` before the lazy baseline revision and `last_seen` cursor are written, so a rejected request leaves zero rows. `base` equal to the head behaves like no `base` but is a different request: it hashes differently for idempotency, so the same key cannot be reused between the two forms.
- **Patch with unknown or diverged base** (different `revisionId` at that seq, seq beyond head, pre-baseline, or foreign lineage): replay against the author's view cannot be proven. Ops that only add new entities and reference nothing outside the patch (`add_node`, `add_edge`/`attach_source` between temp IDs and new sources) are compiled. Every op that reads or writes an existing entity is **rejected** with `BASE_REVISION_UNKNOWN` unless the request explicitly sets `rebaseToCurrentHead: true`. With that flag the whole patch is recompiled against the current head (its `expect`s are checked there, mismatches → `EXPECT_MISMATCH` errors), the proposal is created with `input_base = head`, and the job, proposal and preview carry `rebasedFromUnknownBase: true`, which #7 shows as a banner (*"This patch was written against a revision this workspace does not have; review every change"*). There is no implicit fallback.
- **Patch, foreign lineage:** always the unknown-base path above; references must additionally resolve through §7.3 external references (unresolved → `UNKNOWN_REFERENCE`). `add_*` ops get `provenance.interchange`.
- **Archive into a non-empty workspace:** only its accepted head is compiled, as a Snapshot (§7.2). History, drafts and review log are **not** merged (no fabricated history); loss report `history_not_merged`, `drafts_not_merged`.
- All compiled ops go through #6 `validatePatch` at creation (dependency closure, no orphans, domain rules). A dependency on an op that #6 rejects is reported per op.

### 7.5 `validatePatchArtifact` (for #21 and the dry-run endpoint)

`validatePatchArtifact(artifact, { acceptedGraphAt(revision), head, namespace, limits })` → `{ status: "valid" | "invalid" | "stale" | "unsupported", diagnostics: Diagnostic[], candidateDigest, compiledAgainst: RevisionRef }`:

- Pure: reads an accepted graph at a pinned revision, **writes nothing** (no job, no proposal, no source, no cursor, no baseline creation — callers must pass an already-resolved revision).
- `candidateDigest = sha256(JCS({ base, normalizedOps }))` after temp-ID normalization (temp IDs renamed `$1…$n` in op order) so equal patches have equal digests.
- `stale` = the base is known and `head > base` and at least one op reads or writes an entity changed in `(base, head]` (the #6 conflict rule), whether or not its `expect` still matches. An unknown base returns `invalid` with `BASE_REVISION_UNKNOWN` for the affected ops.
- It never claims approval or truth. Commit-time revalidation remains #6's job.

`POST /api/interchange/validate` exposes the same function for any artifact kind (plus archive integrity checks) as a dry run: `200 { valid, kind, formatVersion, counts, diagnostics, lossReport, preview?: DiffSummary }`. The `preview` summary is computed in memory with #6 `applyPatch` (no proposal is created).

### 7.6 Portable library & CLI

- `src/interchange/` is a **pure library** (no Workers, no D1, no fetch): `schema.ts`, `canonical.ts` (JCS + sha256 via WebCrypto), `snapshot.ts`, `archive.ts` (ZIP read/write with the §9.2 safety rules; `fflate` is the suggested dependency), `validate.ts`, `compile.ts`, `legacyV1.ts`, `diagnostics.ts`. It depends on `src/domain` types and #6 pure functions only.
- `scripts/egf.ts` (run with `node scripts/egf.ts …`; Node ≥ 22.6 strips types) wraps the library with `NodeSqliteDatabase` and `SqlGraphRepository`:
  - `egf validate <file>` — dry run, prints diagnostics, exit 1 on error;
  - `egf export snapshot|archive --db <file> [--workspace default] [--revision n] [--root id --depth d] [--deterministic] -o <path>`;
  - `egf restore <archive> --db <file> --workspace <id>`;
  - `egf import <artifact> --db <file>` — creates the draft proposal and prints its ID; never decides;
  - `egf schemas` — prints the JSON Schema paths and version.
- The CLI never talks to a remote database or the network.

## 8. Data Model & Migration

**Migration `migrations/00NN_interchange.sql`** (`0005_interchange.sql` is a placeholder; #9's `0005_conversation_ingestion.sql` and #8's map-presentation migration may land first, so it takes the next free number on `main` at implementation time and is renumbered before merge if another migration merges first; an applied migration is never edited). Additive only; portable SQLite/D1 subset (no triggers, no enum `CHECK`s, no JSON1).

```sql
-- Stable lineage namespace per workspace (minted lazily as a UUID on first export/import/restore).
CREATE TABLE IF NOT EXISTS workspaces (
  workspace_id TEXT PRIMARY KEY,
  namespace TEXT NOT NULL UNIQUE,
  origin TEXT NOT NULL DEFAULT 'native',   -- native | restored
  restored_from TEXT,                      -- JSON { jobId, contentDigest, generator, archiveHead } when origin = restored
  created_at TEXT NOT NULL
);

-- One row per restore or reviewed-import attempt (validation-only dry runs write nothing).
CREATE TABLE interchange_jobs (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  kind TEXT NOT NULL,                      -- restore | import
  status TEXT NOT NULL,                    -- validating | staging | verified | published | abandoned | failed (restore); proposal_created | no_change | failed (import)
  lease_token TEXT,                        -- current owner (restore, §6.3)
  lease_until TEXT,
  verified_digest TEXT,                    -- contentDigest of the verified staged copy
  verified_counts TEXT,                    -- JSON per-table row counts of the verified staged copy
  artifact_kind TEXT NOT NULL,             -- snapshot | patch | archive | legacy_v1
  format_version TEXT NOT NULL,
  artifact_digest TEXT NOT NULL,           -- manifestDigest (archive) or contentDigest (snapshot/patch)
  artifact_namespace TEXT,
  declared_base TEXT,                      -- JSON RevisionRef (patch/snapshot)
  idempotency_key TEXT,
  request_hash TEXT NOT NULL,
  staging_workspace_id TEXT,
  proposal_id TEXT REFERENCES proposals (id),
  report TEXT NOT NULL DEFAULT '{}',       -- JSON { counts, diagnostics (bounded), lossReport }
  created_at TEXT NOT NULL,
  finished_at TEXT,
  UNIQUE (workspace_id, idempotency_key)
);
CREATE INDEX idx_interchange_jobs_status ON interchange_jobs (status, created_at);

-- Restore publication guard: guard NOT NULL makes the publish batch fail atomically if the target is no longer empty.
CREATE TABLE interchange_publications (
  job_id TEXT PRIMARY KEY REFERENCES interchange_jobs (id),
  target_workspace_id TEXT NOT NULL UNIQUE,
  guard INTEGER NOT NULL,
  published_at TEXT NOT NULL
);

-- Ownership guard for every job write batch (§6.3); (job_id, step) is the CAS slot.
CREATE TABLE interchange_job_steps (
  job_id TEXT NOT NULL REFERENCES interchange_jobs (id),
  step INTEGER NOT NULL,
  guard INTEGER NOT NULL,
  at TEXT NOT NULL,
  PRIMARY KEY (job_id, step)
);
```

- `proposals.input_kind` gains the value `interchange`; `sources.kind` gains `interchange` (both TEXT; code-level enums `SOURCE_KINDS` and the #6 input kind are extended).
- `Provenance` gains optional `interchange?: { namespace; externalId; artifactDigest; jobId }` (JSON in the existing `provenance` columns; no DDL).
- **Rollback:** code rollback is safe — older code never reads these tables or values. A `interchange`-kind source/proposal is displayed by older UI as an unknown kind (string) and is still reviewable through #6. Schema rollback (only if required): `DROP TABLE interchange_job_steps; DROP TABLE interchange_publications; DROP TABLE interchange_jobs;` — **`workspaces` is kept**, so namespaces survive and earlier exports stay same-lineage after a re-roll-forward (the forward migration uses `CREATE TABLE IF NOT EXISTS workspaces` for that reason). Staged rows of unfinished jobs must be cleaned (§6.3) before dropping the job tables; the rehearsal in §12.1 covers this. D1 has no down migrations; rollback DDL is applied manually with `wrangler d1 execute` and is not authorized by this design.

## 9. Untrusted Input

### 9.1 Limits (defaults; one `limits.ts`, reported by `/capabilities`)

| Limit | API (Worker) | CLI (local) |
| --- | --- | --- |
| Snapshot/Patch request body | 10 MiB | 256 MiB |
| Archive compressed upload | 25 MiB | 1 GiB |
| Archive total uncompressed | 100 MiB | 4 GiB |
| Single archive entry uncompressed | 25 MiB | 1 GiB |
| Entries in archive | exactly the allowed path set for the declared features (§4.2.3; 17 core + 6 `conversations` + 2 `map-placements` = max 25 in 1.0); anything else → `UNEXPECTED_ENTRY` | same |
| Compression ratio per entry / total | ≤ 50:1 | ≤ 200:1 |
| Nodes / edges / anchors / revisions / change rows | 50k / 200k / 200k / 100k / 1M | 10× |
| Operations per Patch | 5,000 | 50,000 |
| Sources / single source content | 2,000 / 400,000 chars (`MAX_SOURCE_CHARS`) | same / same |
| JSON nesting depth | 32 | 32 |
| String fields | existing domain limits (title 280, quote 600, speaker 120, evidence 240); body 100k | same |
| JSONL line length | 2 MiB | 64 MiB |

Limits are enforced **while streaming** (counting bytes, records and inflated bytes), so a bomb fails before it is materialized. Exceeding any limit → `413 LIMIT_EXCEEDED { limit, max }`. The Worker reads uploads with a hard byte cap before parsing.

### 9.2 Archive safety

- Reject: absolute paths, `..` segments, backslashes, drive letters, NUL, paths not in the fixed layout, duplicate names (incl. case-folded), directories with content outside the layout, symlink/hardlink/device entries (Unix mode bits in external attributes), encrypted entries, multi-disk archives, ZIP64 sizes beyond limits, local/central header mismatches, data-descriptor size mismatches, trailing data before/after the central directory.
- Never extract to disk in the Worker. The CLI's directory form reads only the fixed relative paths under the given root, resolves real paths and refuses anything that escapes the root or is a symlink.
- No field is a URL to fetch, a path to read, a template, or code. Strings that look like instructions are data. `extensions` are opaque and bounded.

### 9.3 Diagnostics

```ts
interface Diagnostic {
  code: string;                 // registry below; stable across versions
  severity: "error" | "warning" | "info";
  path: string;                 // JSON Pointer into the artifact, or "<entry path>#<line>/<pointer>" for archives
  opId?: string;
  entity?: { type: "node" | "edge" | "frontier" | "anchor" | "source" | "revision" | "proposal" | "operation"; id: string };
  message: string;              // human text; never echoes more than 120 chars of artifact content
  location?: { line: number; column: number };   // reserved for #17
}
```

Codes (initial registry): `UNSUPPORTED_FORMAT`, `UNSUPPORTED_VERSION`, `UNSUPPORTED_REQUIRED_FEATURE`, `UNKNOWN_FIELD`, `SCHEMA_INVALID`, `INVALID_ENUM`, `INVALID_ID`, `DUPLICATE_ID`, `DUPLICATE_OP_ID`, `UNKNOWN_REFERENCE`, `ID_TYPE_CONFLICT`, `ID_COLLISION`, `DEPENDENCY_REQUIRED`, `DEPENDENCY_CYCLE`, `EXPECT_MISMATCH`, `BASE_REVISION_UNKNOWN`, `REFERENCE_REMOVED_SINCE_BASE`, `ATTRIBUTION_NOT_ALLOWED`, `CONFLICTING_CLAIM_ORIGIN`, `INVALID_PATCH`, `FORGED_APPROVAL`, `DIGEST_MISMATCH`, `HASH_MISMATCH`, `HISTORY_MISMATCH`, `SUMMARY_MISMATCH`, `REVISION_CHAIN_BROKEN`, `PROPOSAL_INCONSISTENT`, `REFERENCE_CYCLE`, `UNSAFE_PATH`, `UNEXPECTED_ENTRY`, `LIMIT_EXCEEDED`, `INVALID_UTF8`, `LOSSY_RESTORE_REFUSED`, `WORKSPACE_NOT_EMPTY`, `ALREADY_PENDING` (info), `APPROVAL_NOT_TRANSFERRED` (info), `UNRESOLVED_BOUNDARY` (warning).

Error responses never reveal whether an ID exists in another workspace (`UNKNOWN_REFERENCE` for both), never include more than 200 diagnostics (with `truncated: true, total`), and never echo source content.

## 10. Risks & Mitigations

| Risk | Mitigation |
| --- | --- |
| Global primary keys block same-database restore | P0 restores into a separate database (`ID_COLLISION`, §6.1); documented. Follow-up: composite `(workspace_id, id)` keys or per-workspace databases, decided with #21 multi-tenancy |
| Archive becomes lossy when a later migration adds a column | Coverage test against `PRAGMA table_info` (F6) |
| Large restore exceeds D1 batch/time limits | Staging in chunked batches; publication is a handful of `UPDATE … WHERE workspace_id` statements; API size caps; scale test at the #6 ≥1,000-node fixture plus a 20k-entity archive on local SQLite |
| Forged history in an archive | Internal consistency checks (§6.2) + "restored, unverified" labelling (§6.6); restore is an explicit owner action into an empty workspace; signatures are a future `requires` feature |
| Import silently overwrites a personal claim | Two-way compile never updates claim fields across lineages; #6 §4.3 rule; everything is reviewed in #7 |
| Duplicate nodes on re-import | External references + `ALREADY_PENDING` (§7.3); acceptance test re-imports twice |
| Provenance scan cost on large graphs | O(n) per import; add an index table after measuring |
| #14 contract drifts from the merged #6 design | §11 gate: #16 implementation starts from merged #6 code and adapts names; format names are EGF's own, mapped in `src/interchange/` |
| Workers ZIP handling / memory | Streaming inflate with counters; API caps; CLI for big archives |
| Sensitive content leaves via export | Explicit acknowledgement; no secrets stored; exclusions listed in the manifest |

## 11. Implementation Order & Dependencies

1. **#6 implementation — merged (PR #14, `15e073e`).** Verified on `main`:
   - (a) **Self-contained original payloads — landed.** `originalOpPayload()` (`src/storage/sqlGraphRepository.ts` ~L4035) stores `{ ...op, dependsOn, ...draftContent(op) }`, i.e. the full draft node/edge, in `proposal_operations.original_payload` (`migrations/0004_graph_revisions.sql` L51) at creation (L1848, L1903) and legacy backfill (L2103, L2113); `patchHash()` hashes them. **Note for the codec:** ops a reviewer adds *by hand* to a proposal are stored with `original_kind = 'hand'` and `original_payload = '{}'` (L387) and are excluded from the proposed part and hash (L2008). §6.2 step 6 recomputes `inputPatchHash` over non-`hand` ops only, and historical-reference checks treat `hand` ops by their current `payload` and state.
   - (b) Naming: `proposals` has both `base_revision_seq` (alias) and `input_/review_base_revision_seq` (L1873); the archive carries all columns (coverage test), the format uses the #6 design names.
   - (c) **Explicit base in `createPatchProposal` — landed with Phase C (C1).** `NewPatchProposal.base` / `POST /api/patches { base }` (an optional integer seq ≤ head; anything else is `400`, an unknown or future seq is `422 BASE_REVISION_UNKNOWN`) is hashed in the creation request (§4.1.1), the ops are validated against `graphAt(base)` (so default `expect`s are the values the author saw), and it is recorded as input **and** review base, so #6's `(base, head]` staleness and conflict rules apply to the pending preview at once. `base` equal to the head is the same as no base. Nothing is rebased silently; the reviewer refreshes.
   - (d) **Anchor revision FK — landed.** `node_source_anchors.revision_id TEXT REFERENCES graph_revisions (id)` (`migrations/0004_graph_revisions.sql` L75); §6.4 order (revisions before anchors) holds.
   - Also aligned with #14 additions: change-row `cause.opIds` (a net change row can be caused by several ops; `src/domain/diff.ts` L178) — §6.2 step 6 treats every op in `opId` **and** `cause.opIds` as having to be accepted in that row's revision, and historical-reference closure checks those IDs as ops of the archive; `expectedReviewSeq` / `409 REVIEW_CHANGED` (`sqlGraphRepository.ts` L2245) — the import response returns the proposal's current review seq so the #7 review sends `expectedReviewSeq`, and restore preserves review-log `seq` so the guard keeps working after restore; `BlockedOp.code` (`rejected_dependency` | `blocked_dependency`, `src/domain/types.ts` L598) — the dry-run/import preview passes #6 `BlockedOp`s through unchanged, including `code` and `dependencyOpIds`.
2. **#16 Phase A — format & export (no UI dependency):** `src/interchange` library, schemas + generation test, canonical serialization, Snapshot/Archive export endpoints, `/capabilities`, `/validate`, legacy v1 reader, CLI `validate/export`, migration 0005 + `workspaces` namespace.
3. **#16 Phase B — restore:** staging, publication guard, verification, CLI/API restore.
4. **#16 Phase C — reviewed import:** compile (Snapshot/Patch/Archive-head), external refs, `interchange` proposals via #6. API usable without #7. The UI review path and AC5 are gated on the **#7 capabilities being on `main`**, not on any single PR: the Diff Workspace showing a per-input comparison with its canvas encodings **and** op-level Accept/Reject/Refresh actions (#7 §4.3). PR #19 alone (comparison read, list and entry points) does not unlock AC5. Until then the import dialog links to the existing `/proposals/:id` page, which can only review additions (documented limitation).
5. **UI:** Export menu (replaces the single header link; legacy JSON stays), Import dialog (file → `/validate` preview with counts, diagnostics, loss report → Create review → #7), Restore entry on an empty workspace.

Each phase may be its own PR in the order above; all of them are CodingAda's implementation scope.

## 12. ACCEPTANCE CONTRACT

### 12.1 Global gates (all must pass; outputs pasted in the implementation PR)

| Check | Command |
| --- | --- |
| Types | `pnpm typecheck` |
| Tests | `pnpm test` (all files, no `.skip`/`.only`) |
| Build | `pnpm build` |
| Schemas up to date | `pnpm schemas:generate && git diff --exit-code schemas/` |
| Migration | `pnpm db:migrate:local` applies the #16 migration (`0005_interchange.sql`, or the number it finally gets) on a fresh local state **and** on a state migrated through the previous migration with data |
| Rollback rehearsal | On a local DB with the #16 migration and an `interchange` proposal: build and run the last pre-#16 `main` commit (`git worktree`), open `/proposals/:id` and accept/discard it via the legacy endpoints; record the result. Then apply the rollback DDL (§8) and confirm `workspaces.namespace` is still present |
| Local API smoke | `pnpm dev`, then `node scripts/smoke-interchange.mjs http://localhost:5173` (AC1–AC5 over HTTP against local D1; exits non-zero on failure; no remote calls) |
| Browser E2E | `pnpm test:e2e -- interchange` (if #7's E2E harness has landed; otherwise a recorded manual run with screenshots, see AC5) |

**New test files** (repository suites parameterized over `NodeSqliteDatabase` and `D1SqlDatabase(d1Shim)` as in #6):

| File | Covers |
| --- | --- |
| `tests/interchangeSchema.test.ts` | schema generation parity, strictness, version/feature negotiation, legacy v1 detection |
| `tests/interchangeCanonical.test.ts` | JCS, digests, deterministic export, Unicode exactness |
| `tests/interchangeCoverage.test.ts` | every column mapped or excluded (F6) |
| `tests/interchangeExport.test.ts` | snapshot at revisions, scope/boundary, archive layout |
| `tests/interchangeRestore.test.ts` | AC1, staging/publication/failure injection |
| `tests/interchangeImport.test.ts` | AC2 |
| `tests/interchangeSecurity.test.ts` | AC3 |
| `tests/interchangeApi.test.ts` | Hono routes via `app.request` |

**Fixture Graph F** (`tests/fixtures/graphF.ts`, built through real repository calls, no direct SQL; it also includes a #9 conversation thread with a completed, a `no_change` and a superseded turn, and #8 Hybrid Map placements, **for each of those features that is on `main` when #16 is implemented**): Chinese and English titles/bodies with quotes, newlines and emoji; ≥2 domains with cross-domain edges; a cycle (A→B→C→A) and a node with two parents; parallel edges of different types between the same pair; conflicting claims (personal vs external `contradicts`); evidence anchors from two sources; frontier states open/parked/reopened; a merge and a deletion in history; manual edits across ≥6 revisions; one proposal partially accepted and one still open with a conflict op; layout on some nodes; an ended session.

### 12.2 Mapping to issue #16 acceptance criteria

**AC1 — Lossless export → restore into a separate empty workspace.**
Done when: archive of Graph F restored into a **separate database** (fresh local SQLite / second d1Shim) yields: deterministic re-export `contentDigest` equal to the source's; deep-equal rows for every table in §5.4 (except exclusions); identical IDs; source records (per-row `origin`/`name`/`kind`) and content hashes; `GET /api/diff` for three revision pairs (adjacent, non-adjacent, baseline→head) equal between source and target; per-input `proposed`/`pending`/`committed` diffs equal; the open proposal still `pending` with its conflict op and needs a fresh decision; `origin = restored` label present; proposals produced by the **real #6 write path** (no fixture-only fields) round-trip unchanged for: a pure no-effect acceptance (null revision), an import whose `add_node` is rewritten by a merge-candidate decision into `attach_source` and then accepted (restored with both the original `add_node.nodeId` in `original_payload` and the actually created anchor ID preserved); a new source attached to an existing node via `attach_source` (source created in the same proposal batch, anchor ID created by the op) then accepted; a mixed batch where one accepted op had no effect and another did (same revision, only the effective op has change rows), an accepted `update_node` whose target is later removed and another whose target is later merged; and **partial acceptance → manual removal of the accepted op's target → refresh of the still-open proposal** (review base advanced past the removal, the remaining op in `conflict` referencing the removed entity) — all via the real #6 write path; an original #9 turn and its converted (`copiedFromTurnId`) turn restored with chunk size 1; source database byte-identical before/after export (dump compare after the lazy baseline exists). A manually created and edited graph with **no AI credentials configured** is included. Exclusions/unavailable features listed in the manifest match §5.4.
Verified by: `pnpm test -- tests/interchangeRestore.test.ts -t "AC1"`, smoke step AC1.

**AC2 — Revisions, scopes, idempotent and conflicting reviewed import.**
Done when: snapshots at two revisions contain exactly `graphAt(seq)` entities and anchors; a scoped subgraph has correct `edges` and `boundary` stubs; exporting revision `r`, dragging nodes (layout-only, no revision), then exporting `r` again in deterministic mode is byte-identical, while a `head` export reflects the drag (`layout:live`); re-importing the same archive/snapshot/patch twice yields `no_change` (or `ALREADY_PENDING` while the first is open) with zero duplicate nodes; a foreign snapshot with conflicting IDs, same titles with distinct claims, and a stale-base patch into the non-empty Graph F produces a proposal whose #7/#6 pending preview shows the exact semantic changes (separate claim nodes with `possibleDuplicateOf`, `conflict` ops for stale `expect`); **no accepted row, revision or cursor changes until a decision**; partial selection commits only the chosen ops plus dependencies; a failure injected in the creation batch leaves zero rows; a same-lineage patch whose `expect` still matches but whose edge endpoint changed in `(base, head]` is shown as `conflict`; an unknown-base patch touching existing entities is rejected without `rebaseToCurrentHead` and bannered with it; the same text imported once as `personal` and once as `external` yields two sources and two anchors whose origins and claim attributions survive reload and re-export.
Verified by: `pnpm test -- tests/interchangeImport.test.ts tests/interchangeExport.test.ts -t "AC2"`, smoke step AC2.

**AC3 — Untrusted input is rejected without leaks or partial writes.**
Done when each of these returns its diagnostic code and the database dump is unchanged: malformed JSON, unsupported major version, unknown required feature, unknown field, broken references, revision-chain break, history replay mismatch, forged approval in a Patch, an Archive with one deliberately broken accepted-op link (each its own fixture, expecting `PROPOSAL_INCONSISTENT`): an op whose `decision.reviewLogId` names another proposal's decide row; an op whose `committedRevisionId` names a revision with a different `review_log_id`; a change row whose `opId` belongs to an op committed in a different revision; a node row whose `cause.statusOpIds` names an op not in its `cause.opIds`; an op with a null revision whose decide row has a non-null `revision_id`, cross-workspace reference (indistinguishable from unknown), path traversal / absolute path / symlink entry / duplicate entry, zip bomb (ratio and total), oversized body, hash and digest mismatch, invalid UTF-8; no export contains a field outside the schema; no import requires a derived index; restore with a concurrent write to the target loses the guard and leaves the target unchanged; **each reference class is tested independently** (including a historical reference whose ID is absent from both the archive's current records and its history, and an `attach_source` whose `sourceId` has no record in `sources/sources.jsonl`, each → `UNKNOWN_REFERENCE`; and an `attach_source` whose created `anchorId` collides with another anchor → `DUPLICATE_ID`) (one fixture per declared reference — including `refinesProposalId`, message `proposalId` and the message/turn thread consistency — each containing exactly one bad reference, asserting that specific diagnostic code and path); a **two-workspace malicious fixture** (target database already holds workspace W1; the archive references W1's source, turn and proposal IDs from its `proposal_sources`, messages and attempts) is rejected with `UNKNOWN_REFERENCE` before staging, and after a forced staging failure and after a successful restore of a clean archive, a row-by-row comparison shows W1's rows (including owned `proposal_sources`/attempts/outcomes) unchanged and no staged owned rows left; a staged copy whose verification fails is never published; cleanup-first and publish-first races each leave exactly one outcome; a cleaner crashing after its claim or mid-cleanup is taken over and the key released; reusing an idempotency key with an archive whose record files are identical but whose `namespace` (or `head`/`features`) differs gets `422 IDEMPOTENCY_KEY_REUSED` on both restore and import, never a replay; a tampered `manifestDigest` → `DIGEST_MISMATCH`.
Verified by: `pnpm test -- tests/interchangeSecurity.test.ts tests/interchangeRestore.test.ts tests/interchangeArchive.test.ts tests/interchangeHostileFixtures.test.ts -t "AC3"`. The hostile archives of P3 are the files in `tests/fixtures/hostile/*.egf.zip` (regenerate with `HOSTILE_UPDATE=1`).

**AC4 — Format contract.**
Done when: published schemas validate every file in `docs/egf/examples/`; snapshot → parse → serialize round-trips byte-identically; legacy v1 export from current `main` imports (reviewed) and legacy-restores with `historyComplete: false`; `/capabilities` reports versions and limits; `validatePatchArtifact` returns identical `candidateDigest` for equivalent patches and writes nothing (dump compare).
Verified by: `pnpm test -- tests/interchangeSchema.test.ts tests/interchangeCanonical.test.ts -t "AC4"`.

**AC5 — Real browser/API workflow.**
Done when, on a local dev server with local D1: create and edit a graph by hand → Export Archive (acknowledge warning) → restore into a fresh local database via CLI and open it → map identical; Export Snapshot of a subgraph → edit it externally (add a node, change a confidence) → Import → validation preview → #7 Diff Workspace shows the changes → accept one op, reject the other → map shows exactly the accepted change. Commands, screenshots and outputs attached to the PR.

### 12.3 Independent acceptance pilot scenarios

The independent Codex reviewer runs these against the implementation PR HEAD in an isolated local environment (local D1 via `pnpm dev`, temporary SQLite files; no remote resources):

| # | Scenario | How | Pass condition | Evidence |
| --- | --- | --- | --- | --- |
| P1 | Lossless round trip | Seed Graph F via `scripts/smoke-interchange.mjs --seed`; `egf export archive --deterministic`; `egf restore` into a new file; re-export; call `GET /api/diff` for three revision pairs and `GET /api/proposals/:id/diff` for the open and partially accepted proposals on both | equal `contentDigest`; `egf validate` clean; diff responses equal; the open proposal's ops still `pending`/`conflict` | command output, both digests, diff JSON pairs |
| P2 | Reviewed import, no writes before decision | Snapshot `GET /api/graph`, `GET /api/revisions/head`, `GET /api/revisions` and `GET /api/cursors/last_seen`; import a modified snapshot over HTTP (this legitimately writes a draft proposal, its sources and a job row); re-read the four; accept a subset via #6 decisions | accepted graph, revision list/head and cursor unchanged until the decision; afterwards exactly one new revision containing only the selected ops; cursor still unchanged | the four responses before/after import and after decision, revision detail JSON |
| P3 | Hostile archive (failure path) | Upload the provided `tests/fixtures/hostile/*.egf.zip` set | parse/validation failures (§6.2): expected code and **zero writes** (dump hash unchanged); failures after staging starts (ID collision, verification mismatch fixture): target workspace tables unchanged, no staged rows left, only the job row/steps with diagnostics remain | response bodies, dump hashes, job row |
| P4 | Re-import idempotency | Import the same file twice (before and after acceptance) | `ALREADY_PENDING` then `no_change`; node count unchanged | API responses, counts |

## 13. Deployment Prerequisites & Authorization Limits

### 13.1 Production target (decided by Jerry, 2026-12-08)

- **Target:** a new `explorer` Cloudflare Worker + D1 database, protected by **Cloudflare Access with a policy that admits only Jerry**. Deployment happens only **after all Explorer issues pass acceptance**; until then nothing is created. Today the Cloudflare account has **no Explorer Worker and no D1**, and `wrangler.jsonc` `database_id` is a placeholder. This design creates no resources and no credentials.
- **Browser (UI export/import/restore):** Jerry signs in through Access; requests carry the `CF_Authorization` cookie and Access injects `Cf-Access-Jwt-Assertion`. The Worker middleware (shared by all routes, implemented with the deployment work, not by #16) verifies that JWT with fixed configuration: signature against the team's JWKS (`https://<team>.cloudflareaccess.com/cdn-cgi/access/certs`, cached, key rotation honoured), `iss` = the team domain, `aud` contains the application AUD tag, `exp`/`nbf` valid (small clock skew), and the identity (`email`) equals Jerry's. Anything else — header missing, bad signature, wrong issuer or AUD, expired, another identity — fails closed with `401` before any route runs, so a request that bypasses Access gets nothing. Team domain, AUD and allowed email are non-secret configuration (`vars`), not credentials.
- **Non-browser clients within "only Jerry":**
  - **CLI on local files (`egf validate|export|import|restore --db <file>`):** no network, no auth needed. This is the primary path for large archives and for #18 Git workflows.
  - **CLI/scripts against the production API:** use Jerry's **own Access identity** via `cloudflared access login https://<explorer host>` (interactive browser login as Jerry) and then `cloudflared access curl …` or the obtained user token in the `cf-access-token` header. Same identity, same policy, short-lived token; no new credential type. An optional `egf --remote <url>` mode (P1, after deployment) sends that user token only when passed explicitly via `--access-token-file`; it never stores, logs or embeds tokens in artifacts, and it never launches a browser or `cloudflared` itself.
- **Release acceptance for auth (deployment work, before go-live):** the `workers.dev` hostname **and Workers preview URLs** are disabled (or themselves behind the same Access app), and every route bound to the Worker is covered by the Access application. Verified on each hostname/route against a read (`GET /api/graph`, `GET /api/interchange/archive`) and a write (`POST /api/interchange/imports`), with the common assertion that **no data is returned and nothing is written** (D1 row counts/head unchanged): (a) no Access session at the edge → Access redirect to login or `403` from Access, the Worker is not reached; (b) a non-Jerry identity → denied by the Access policy at the edge; (c) disabled alternate entry points (`workers.dev`, preview URLs) → not served (DNS/404 from Cloudflare), never Worker data; (d) only requests that actually reach the Worker with an invalid assertion — missing header, wrong AUD, expired, bad signature, or a valid token for another identity (simulated by calling the Worker with a crafted header in a local/integration test of the middleware) — must get the Worker's `401`. Jerry's session succeeds. Evidence attached to the deployment PR.
- **Credential boundary for the future `egf --remote`:** the token and any upload are sent only to the single configured Explorer **HTTPS** origin; redirects to another origin (scheme, host or port) are refused, never followed with the `cf-access-token` header or body; a same-origin redirect re-applies the same checks. No proxy or URL from artifact content is ever used.
- **Import/restore against production is still reviewed/guarded exactly as locally:** remote import creates a draft proposal only; remote restore only into an empty workspace. There is no remote "commit" verb.

### 13.2 Access decisions beyond "only Jerry"

These would open surface beyond "only Jerry, through Access" or need new credentials; #16 implements none of them.

1. **Access service token — decided: no (Jerry).** Production gets no unattended machine access (no scheduled backups, CI or agents calling production export/import). Service tokens are used only for tool paths in an isolated test environment, never for production. CLI/scripts against production use only Jerry's interactive `cloudflared access login` (§13.1).
2. **Direct D1 access for backup** (`wrangler d1 export` / restoring with `wrangler d1 execute`) — **pending Jerry's decision.** It needs a Cloudflare API token with D1 rights and bypasses the app's validation; the supported recovery path is the EGF archive.
3. **Public or shared export links, or access for identities other than Jerry — decided: no (Jerry).**

### 13.3 Authorization limits for this work

- **No production deployment, no remote D1 migration** (`pnpm deploy`, `pnpm db:migrate:remote` not authorized), no Cloudflare resource creation, no production writes.
- **No changes to `.github/workflows`** (the repository currently has none; adding CI needs separate authorization).
- **No paid/live LLM calls and no agentaab publishing**; the import path uses no AI.
- **No DSL (#17), Git (#18) or Tool API/MCP (#21) implementation** here; only the extension points in §4.6.
