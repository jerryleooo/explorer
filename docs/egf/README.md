# Explorer Graph Format (EGF) 1.0 — Snapshot, Patch & Workspace Archive

Design: [`docs/spec-open-graph-format.md`](../spec-open-graph-format.md) (#16). This document describes what is
**implemented**; the JSON Schemas under [`schemas/egf/1.0/`](../../schemas/egf/1.0) are the machine contract and are
generated from `src/interchange/schema.ts` (`pnpm schemas:generate`; a test fails if they drift). Names and file
extensions are provisional.

Implemented so far: the envelope, the **Snapshot** and **Patch** kinds, canonical serialization and digests,
validation, the legacy `GraphExport v1` reader, snapshot export (API + CLI) and the lineage namespace (Phase A1), and
the **Workspace Archive** export with its ZIP and directory encodings and structural validation (Phase A2) and deep validation (Phase B1).
Not yet implemented (later slices): restore, reviewed import, UI.

## Envelope

| Field | Meaning |
| --- | --- |
| `format` | always `"explorer-graph"` |
| `formatVersion` | `MAJOR.MINOR`, currently `"1.0"` |
| `kind` | `"snapshot"` or `"patch"` (`"archive-manifest"` is reserved) |
| `profile` | `"knowledge"` |
| `namespace` | stable lineage UUID of the workspace; every ID inside belongs to it |
| `features` / `requires` | optional features used / features a reader must understand (`layout:live`, `layout:historical-hint`) |
| `generator` | `{ name, version, schemaLevel }` |
| `generatedAt` | optional, volatile; omitted by `deterministic` exports and excluded from the digest |
| `contentDigest` | `sha256:` of the canonical (RFC 8785) content without `generatedAt` and itself |
| `extensions` | reserved, reverse-DNS keys, opaque and bounded |

IDs are `[A-Za-z0-9._:-]{1,128}`; temp IDs in a Patch start with `$`. Timestamps are RFC 3339 UTC with milliseconds.
Strings are preserved exactly (no Unicode normalization); lone surrogates and invalid UTF-8 are rejected.

## Snapshot

The first export of a workspace may write: it creates the #6 baseline revision if none exists and mints the lineage
namespace. Beyond that it reads only.

`GET /api/interchange/snapshot?revision=<seq|head>&sourceMetadataCutoff=<json>&root=<id>&depth=<0..5>&domain=<d>&edgeType=<t>&layout=0|1&deterministic=0|1`
or `pnpm egf export snapshot --db <sqlite file> …`. The accepted graph at one revision, whole or scoped.

| Block | Records |
| --- | --- |
| `revision` | `{ namespace, seq, revisionId, historyComplete }` |
| `scope` | `null` or `{ rootNodeIds, depth, domains, edgeTypes }` |
| `sourceMetadata` | `{ mode: "fixed"\|"live", cutoff: { [sourceId]: correctionNumber }, history: "from-baseline", replayable }` — how source details were resolved (below) |
| `nodes` | `{ id, type, title, body, status, stopNote, confidence, domain, sourceRefs, claimAttribution, attribution, createdAt, updatedAt, layout? }` |
| `edges` | `{ id, sourceId, targetId, type, metadata, attribution, createdAt }` (parallel edges are separate records) |
| `boundary` | `{ edge, outside: { nodeId, type, title, domain, side } }` — edges crossing the scope; the outside node is only a stub |
| `frontiers` | `{ nodeId, potential, uncertainty, nextAction, blockedBy, reopenCondition, lastExploredAt, authorship, generationType, approvedByHuman }` |
| `anchors` | `{ id, nodeId, sourceId, lineStart, lineEnd, quote, claimAttribution, createdAt }` (additional evidence anchors; the primary anchor stays in `attribution.provenance.anchor`) |
| `sources` | `{ id, kind, origin, name, content, contentHash, createdAt }`; `contentHash` is `sha256:` of the exact UTF-8 text and is recomputed by readers; `origin` and the optional citation details `author`, `publisher`, `originalUrl`, `publishedAt` (never fetched) are as of the revision |

Records are sorted by ID so equal content gives equal bytes. Drafts and proposals are never exported by a Snapshot.

**Source details** follow #3 §7: naming `revision=r` is **fixed** (baseline plus corrections committed with or before `r`, so it
never drifts, even when `r` is head); `revision=head` (or no `revision`) is **live** (current values) and records the
`cutoff` per source. Passing `revision=r` together with `sourceMetadataCutoff={…}` replays a live export; the replay is
byte for byte only when **all** of these hold: the original export has `sourceMetadata.replayable = true`, both exports
are `deterministic=1`, and scope, filters and layout options are the same. A live layout export (`revision=head` with
`layout=1`) has `replayable = false` (below). A cutoff that does not exist or postdates `r` is a `400`. A snapshot carries no correction history, and `history: "from-baseline"` says
so explicitly: a source's details before its first recorded correction are its baseline values, not a recorded history.
**Replay boundary:** `replayable` is `false` when the export carries `layout:live`, because placements are mutable view
state that is not versioned; replaying such an export with its `cutoff` reproduces the knowledge and source details,
and `layout=1` on the replay yields only the recorded hints (`layout:historical-hint`), never the live positions.

**Layout** (`layout=1`) is view state, never knowledge. `revision=head` carries the live Hybrid Map placement of #8
(`features: ["layout:live"]`, read under the placement snapshot token); an explicit revision carries the position hint recorded in that revision's change
rows (`"layout:historical-hint"`) and never reads later placements, so exporting revision *r*, dragging nodes and
exporting *r* again is byte-identical.

## Patch

`{ base, sources, operations: [{ opId, dependsOn, op }] }`, where `op` is the #6 operation union (`add_node`,
`add_edge`, `update_node`, `remove_node`, `update_edge`, `remove_edge`, `merge_nodes`, `attach_source`, `set_frontier`,
`clear_frontier`, `set_status`) with self-contained payloads.

- `add_node` / `add_edge` introduce **temp IDs** (`$name`); other references are canonical IDs of the base namespace
  or temp IDs the operation (transitively) depends on.
- A patch is never self-authorizing: `status`, `decision`, `committedRevisionId`, `approvedByHuman`, `approvedAt`
  and review-log content are rejected with `FORGED_APPROVAL`.
- In `set`/`expect` an absent key means "not touched"; `null` is a value and only allowed on nullable fields.

## Validation and version policy

`POST /api/interchange/validate` (or `pnpm egf validate <file>`) is a dry run: it parses within bounded size and
depth, negotiates the version, validates strictly, recomputes digests and hashes and checks every reference inside
the artifact. It writes nothing. Diagnostics carry a stable `code`, a JSON Pointer `path` and never echo more than
120 characters of artifact content. Registry: `src/interchange/diagnostics.ts`.

- MINOR changes only add optional fields/features/kinds; MAJOR changes anything else.
- Higher major → `UNSUPPORTED_VERSION`; a `requires` entry the reader lacks → `UNSUPPORTED_REQUIRED_FEATURE`.
- Unknown fields are `UNKNOWN_FIELD`, except those a newer MINOR adds for a declared optional feature unknown to this
  reader. A field belongs to a feature when its key equals the feature's base name (`annotations` for `annotations` or
  `annotations:v2`); only those are dropped and listed in the loss report, every other unknown field is still an error.
- Export is held to the same validation a reader applies: a stored graph the format cannot express (e.g. a title over
  the 280-character limit) is refused with `422 SNAPSHOT_NOT_REPRESENTABLE` and diagnostics, never exported silently
  invalid; over-size exports are `413 LIMIT_EXCEEDED` on the API (use the CLI, whose limits are higher).
- `GET /api/interchange/capabilities` lists versions, kinds, features, the legacy reader and the limits.

## Workspace Archive

A lossless, restorable copy of one workspace: **every** persisted row (accepted and draft), the #6 history, proposals
and review log, sources with their full text, the audit tables and the map presentation state. Two equivalent
encodings with the same relative paths: a ZIP (`.egf.zip`, manifest first) and a plain directory (`egf export archive -o <dir>`).

```
GET  /api/interchange/archive?acknowledgeSensitive=1[&deterministic=1]     → application/zip
POST /api/interchange/validate   (Content-Type: application/zip)           → full validation, writes nothing
pnpm egf export archive --db <sqlite file> [--workspace default] [--deterministic] -o <file.egf.zip | new dir>
pnpm egf validate <file.egf.zip | archive directory>
```

The archive contains the full text of every imported source, all drafts and the review history, and no passwords or
API keys. `acknowledgeSensitive=1` is a deliberate-intent guard, not authentication.

**Entries** (exact allowed set; `manifest.features` lists the optional sets present, and a set's files without its
feature, or any other file, are `UNEXPECTED_ENTRY`):

| Set | Paths |
| --- | --- |
| core (17 including the manifest) | `graph/{nodes,edges,frontiers,anchors}.jsonl`, `history/{revisions,revision-changes}.jsonl`, `proposals/{proposals,operations,review-log}.jsonl`, `sources/{sources,metadata-changes,contents}.jsonl`, `audit/{node-revisions,events,sessions}.jsonl`, `state/cursors.jsonl` |
| `map-placements` | `view/{placements,layout-versions}.jsonl` |
| `conversations` | `conversations/{threads,turns,attempts,outcomes,messages}.jsonl`, `proposals/proposal-sources.jsonl`, and the `turnId` / `supersedesProposalId` fields of proposals (present only with this feature). Written when the #9 tables exist; otherwise listed under `unavailable` |

- Records are canonical JSON, one per line, sorted by their key, camelCase column names; `workspace_id` is implicit.
  JSON columns are parsed; when the stored text is not exactly the canonical (JCS, sorted-key) text of that value, which is
  what the JSONL line carries, the record also carries `<field>Text` so a restore writes the identical text back. The
  parsed value and the sidecar must describe the same JSON (`SCHEMA_INVALID` otherwise), so the value checked is the
  value restored.
- `sources/sources.jsonl` has one record per source row (identity is never merged); `sources/contents.jsonl` holds each
  distinct exact text once, keyed by `contentDigest` (`sha256:` of the UTF-8 bytes). A source's stored `contentHash`
  (the normalized-text hash of the importer, possibly null on legacy rows) is carried unchanged beside it.
- `manifest.json` adds `head`, `baseline`, `entries` (path, record type, count, bytes, sha256), `counts`, `exclusions`,
  `unavailable`, `contentDigest` (the record files only) and `manifestDigest` (everything a restore depends on,
  without `generatedAt`). `deterministic=1` omits `generatedAt` and the ZIP uses fixed timestamps, so equal data gives
  equal bytes.
- **One read transaction.** All tables are read with one `SqlDatabase.readSnapshot` call (D1: a single `batch` of
  SELECTs; local SQLite: BEGIN … COMMIT), never several reads stitched together. Too large for that read →
  `413 ARCHIVE_TOO_LARGE_FOR_API` (use the CLI). While a conversation turn is processing the export is
  `409 TURN_IN_PROGRESS`. The first export of a workspace may write the #6 baseline revision and the lineage namespace;
  after that exporting changes nothing.
- **Deliverable ZIP.** The API and CLI write the ZIP with `encodeZip`: compressed, or stored where compression would exceed
  the reader's ratio limit, and always read back with the recipient's limits before it is returned; if it still cannot
  be delivered the answer is `413 ARCHIVE_TOO_LARGE_FOR_API`. Every pure limit failure (export self-validation, an
  uploaded archive) is `413 LIMIT_EXCEEDED` with the limit name and bound (`diagnostics[].limit`).
- **Held to its own validation.** The export validates the files it built; a stored value the format cannot express is
  `422 ARCHIVE_NOT_REPRESENTABLE` with diagnostics, never a file Explorer would reject.
- **Excluded**: `proposal_creation_requests` (idempotency cache), `interchange_*` (operational log),
  `map_layout_guards` (transient), the workspace registry. Browser-only view state and binary attachments are
  `unavailable`. `tests/interchangeArchive.test.ts` reads `PRAGMA table_info` after all migrations and fails if a column
  is neither mapped nor excluded, or a foreign key has no declared reference, so a new migration cannot silently make
  archives lossy.

**Validation level: `full`.** Structural checks come first: the ZIP (path safety, entry set, compression/size limits
enforced while inflating in 4 KiB input steps, so one step expands to at most a few MiB before the limit is checked,
per-entry and total ratio caps, link/encryption/ZIP64/trailing-data refusal), the manifest and both digests, per-entry
sha256/bytes/count, the record schemas, canonical form and sort order, duplicate keys, source text coverage, every
declared reference (real foreign keys, `sourceRefs`, current `provenance.sourceId`, and the other logical ones) resolving
inside the archive, and the dense revision chain with its head. Only an archive that passes them is checked in depth
(spec §6.2), by recomputing what the application itself wrote, never trusting the archive:

- **History replay** (`HISTORY_MISMATCH`). Every change is typed (entity and kind known, `baseline` only in revision 0,
  before/after present exactly as its kind requires, snapshots describe the entity they are filed under and are not
  drafts), sits at one `(seq, ord)` and is the one net change of its entity in that revision. Each `before` is the state
  the previous change of that entity left, and replaying the whole stream yields exactly the accepted nodes, edges and
  evidence rows of the head. Excluded from that comparison, because they change in place without a change row: layout
  (`x`, `y`, `pinned`), the frontier copy embedded in a node snapshot, and a frontier's `lastExploredAt`. The attribution
  `basis` that migration 0006 backfilled (`source`, `merge`) onto rows without touching any snapshot is accepted
  only where the node's own provenance and evidence support it (the migration's own predicate); any other difference in
  attribution is a mismatch. A change's `opId` and `cause.opIds` name accepted operations of the revision's proposal that
  were committed in that very revision (a manual revision names none); `cause.statusOpIds` ⊆ `cause.opIds`, and only on a
  node change several operations wrote.
- **Proposal consistency** (`PROPOSAL_INCONSISTENT`, `HASH_MISMATCH`). `inputPatchHash` is recomputed from the operations
  the proposal was created with, in order (operations added by hand later, `originalKind: "hand"`, are not part of the
  input); a missing hash is only valid when the proposal has no operations at all. An accepted operation names the `decide`
  entry that accepted it (a `legacy` decision, from an operation synthesized for a pre-#6 proposal, still does) and, when it
  wrote a revision, that revision is of kind `proposal`, names the same entry, and the entry names the revision back (an
  operation with no effect has a decide with no revision); nothing else is committed; every proposal revision is the product of exactly
  one decision; review-log slots run 1..n without gaps; a proposal that is not open waits for no operation; every draft
  node and edge is introduced by an undecided or rejected `add_*` operation of its proposal (rejected ones keep their
  drafts), and every undecided `add_node` operation has its draft (a draft edge may be missing only when an endpoint of the operation is gone. The operation's current payload keeps the
  edge content for hand-made and edited operations and is the authority on where the edge hangs now, since an edit may
  have re-pointed it; the original endpoints and the drafts it depends on are only a fallback for an operation that was
  never edited. Deleting a node removes the draft edges on it. With no current endpoint recorded for an edited operation
  the loss cannot be explained or refuted, and the result lists `draft-edge-endpoints` in `deferred` instead of claiming
  `full`).
- **Summaries** (`SUMMARY_MISMATCH`). Each revision summary is recomputed with the diff engine from the state before the
  revision (kept running, so a step costs the revision's own changes plus the size of that state) and compared field by
  field; a summary must be an object of the defined counts, a field it does not carry counts as 0. The work is counted
  before any of it is done: above `replayWork` (50 000 000 at the API, 5 000 000 000 in the CLI) the result is a
  `LIMIT_EXCEEDED` failure (HTTP 413) with `summaries` left in `deferred` (level `structural`), never a skipped check
  reported as passed.
- **Historical references** (`UNKNOWN_REFERENCE`, `REFERENCE_CYCLE`). Source references inside history snapshots and
  operation payloads resolve to a source of the archive. An accepted operation's targets (nodes, edges, merge ends)
  existed in the revision before its commit, or are introduced by its own proposal; later deletion does not matter. An
  undecided or rejected operation's targets exist in the history, as drafts, or in its own proposal. The immutable
  original payload is resolved against the proposal's input base and its own original additions (an `add_edge`'s
  endpoints included), so a later rewrite of an operation does not change what it was created with. An accepted
  `attach_source` that took effect is matched by a `created` anchor change of its revision attributed to that very
  operation (`opId` / `cause.opIds`), on the named node or the one that absorbed it, from the named source (one batched with the removal of its target has
  none); an undecided one has a draft anchor unless its target is gone. Every edge or anchor snapshot hangs on nodes that
  are part of the graph at its revision. `copiedFromTurnId` chains do not loop.

A result of `valid: true, level: "full"` is a claim about the archive, not about a target database: restore
additionally refuses ID collisions and non-empty workspaces. When structural checks fail the deep checks are not run and
the result reports `level: "structural"` with the unrun checks in `deferred`; restore only writes an archive that is
valid at level `full` with nothing deferred (`422 ARCHIVE_NOT_FULLY_VALIDATED` otherwise).

### Reviewed import (Snapshot, Patch, archive head, legacy v1)

```
POST /api/interchange/imports   (body: the artifact, or an .egf.zip with Content-Type: application/zip; Idempotency-Key; ?layout=keep|ignore; ?rebaseToCurrentHead=1)
POST /api/interchange/validate?preview=1   (same bodies; dry run, writes nothing)
GET  /api/interchange/imports/<jobId>
pnpm egf import <snapshot|patch|legacy v1 file | archive .egf.zip or directory> --db <migrated sqlite file> [--ignore-layout] [--rebase-to-current-head] [--dry-run]
```

- **Archive:** only the accepted head is compiled, as a Snapshot (the archive is fully validated first). Its history, drafts and review log are not merged (loss report `history_not_merged`, `drafts_not_merged`). A restore of an archive into an empty workspace is a different operation (see Restore).
- **Legacy `GraphExport v1`:** read as a Snapshot without a revision and compiled two-way (`legacy_v1_no_revision_history`). IDs are taken as local IDs, so re-importing an old export of the same workspace gives `no_change`. The job records `artifact_kind = legacy_v1`.
- **Preview:** `validate?preview=1` runs the same validation and compile as an import and returns `preview: { level: "compiled", operations: { <kind>: n }, newSources, rebasedFromUnknownBase, base }` plus diagnostics and the loss report. It writes nothing (no job, proposal, source, baseline or namespace); a workspace with no revision history yet gets `previewNote` instead of a preview. The exact per-entity diff is the created proposal's own diff.

Import creates exactly one draft proposal (`input_kind = interchange`) and accepts nothing; review it at `/proposals/<id>`. Importing the same file again is `ALREADY_PENDING` while the first proposal is open and `no_change` once accepted. A creating op that points at a node removed since the patch's base is refused as a whole (`422 REFERENCE_REMOVED_SINCE_BASE`). Archive-head and legacy v1 import are not available yet.

### Restore

```
POST /api/interchange/restores?confirm=restore-into-empty-workspace   (Content-Type: application/zip, Idempotency-Key: <key>)
GET  /api/interchange/restores/<jobId>
GET  /api/interchange/workspace      → { namespace, origin: native|restored, restoredFrom }
pnpm egf restore <file.egf.zip | archive directory> --db <migrated sqlite file> [--workspace default]
                 --confirm restore-into-empty-workspace [--idempotency-key <key>]
pnpm egf cleanup --db <sqlite file>
```

A restore writes a whole workspace, so the request must say so (`confirm`) and carry an idempotency key. The archive is
the request body (a binary body cannot hold JSON fields, so `confirm` and the key travel beside it: query/header, or
`--confirm`/`--idempotency-key` on the CLI). Authorization is the same Cloudflare Access gate as every other `/api/*`
route; restore adds no machine access.

**Where it can be restored.** The target workspace must be *empty*: no rows in any workspace table except an untouched
fresh baseline revision and its `last_seen` cursor (`409 WORKSPACE_NOT_EMPTY`; reviewed import is for workspaces that
have data). Table primary keys are global, so an archive cannot be restored into a database that holds any of its rows in
**any** workspace, for example the database it came from (`409 ID_COLLISION`, a count only, no IDs). Restore into a
separate database. The archive's features must have tables in the target (`422 FEATURE_UNAVAILABLE`).

**How it is written.** Nothing becomes visible until the copy is verified:

1. The archive is validated in full (nothing is written, and nothing is read from the database).
2. A job row reserves the idempotency key and a private staging workspace id (`__egf_staging__:<jobId>`). Records are
   inserted under it in guarded batches (at most 100 bound parameters per statement), in the topological order of the
   real foreign keys; rows that reference their own table (`copiedFromTurnId`) are ordered per row. Every batch starts
   with a guard row that fails the whole batch if the job lost its lease or changed state, and renews the lease.
3. The staged workspace is re-exported and its `contentDigest` and per-table row counts must equal the archive's
   (`422 RESTORE_VERIFY_FAILED` otherwise; the target was never touched).
4. One atomic batch checks that the target is still empty and the staged copy still has the verified counts, deletes the
   target's fresh baseline, moves the staged rows to the target (`UPDATE … SET workspace_id`), records the lineage
   (`workspaces.origin = 'restored'`, `restored_from`) and marks the job published. If the guard fails, nothing happens.

A restore that fails, or loses its lease, leaves the target as it was and its staged rows are removed. The derived
search index (#20) is not restored: the restored workspace starts with an uninitialized index and rebuilds it.
Restored approvals, decisions and review history are historical record; open proposals stay `pending`/`conflict` and
need new decisions.

**Across schema levels.** An archive carries the optional feature sets its source database had (`manifest.features`). Restored
into a newer schema, the workspace re-exports to the *same* digest when exported with that feature set
(`GET /api/interchange/archive?features=<list>`, `egf export archive --features <list>`; the list is recorded in
`restored_from.features`, and the verification step uses exactly this projection). The default export of the newer
database also carries the (empty) sets its tables allow, which is another archive of the same data with another digest.
Leaving a feature out is only allowed while it holds no data in the same read snapshot (its tables, and its gated columns of
core tables such as `proposals.turn_id`); otherwise the export is refused with `422 FEATURE_NOT_EMPTY`, never sealed as lossless.

**Restored history is labelled.** Once a workspace has `origin = 'restored'`, `GET /api/revisions` adds `restored: true|false`
to each revision, and `GET /api/revisions/:seq` adds `restored`, and for restored revisions only `restoredFrom { archiveDigest, restoredAt,
archiveHeadSeq, notice }` ("History restored from archive <digest> on <date>; not independently verified"). Revisions up to the
archive's head are restored; later ones were made in this workspace. Native workspaces get no extra fields. Showing the
notice in the history panel is a UI-phase item.

**Idempotency and cleanup.** The same key with the same archive replays the finished job (`200`, `replayed: true`); the
same key with a different archive (the manifest digest tells them apart, so a different namespace or head counts) is
`422 IDEMPOTENCY_KEY_REUSED`; while a job is running it is `409 JOB_IN_PROGRESS`. A job that never finishes (a crashed
process) keeps its staged rows and key until its lease (10 minutes, renewed by every batch) expires; any later restore
request and `egf cleanup` then claim it, remove its staged rows in guarded chunks, and release the key. A cleaner that
crashes is itself taken over after its lease. Publication and cleanup cannot both commit: the one that loses fails its
guard (`409 JOB_LOST` for an owner whose job was cleaned).

**Limits.** The API stages at most `restoreBatches` (400, in `GET /interchange/capabilities`) batches of up to 200 rows,
because every batch is a database round trip; larger archives answer `413 LIMIT_EXCEEDED` and are restored with the CLI.

## Legacy `GraphExport v1`

Detected by `version: 1` without `format`. Accepted rows become a revision-less snapshot view (`namespace: null`);
the loss report lists `legacy_v1_no_revision_history`, ignored additive #6 keys and audit data. Rows of open
proposals are dropped. `GET /api/export` is unchanged.

## Examples

[`examples/`](./examples) are generated (`pnpm examples:generate`) and validated by the test suite: a bilingual
snapshot with a cycle, parallel edges, conflicting claims, two sources and anchors; a scoped snapshot with boundary
stubs; and a patch.

## Known limitations of this slice

- A restored workspace lists rows in ID order, not in the order the source created them; reads without an explicit
  ordering (for example the draft nodes of a proposal) can therefore list in a different order. Diff locators sort the
  ids they carry for this reason.
- Production restore into the *same* database is not possible by design (global primary keys); see §10 of the spec.
- The historical-layout fallback for nodes without a recorded hint (#8 §4.3 ghost cascade) is not on `main`; such
  nodes simply carry no `layout`.
- `FrontierRecord` has no `createdAt`: the domain model does not carry it, so it cannot be exported faithfully. The
  Workspace Archive will carry the raw row.
- The archive is built in memory (the API limits keep it within a Worker); the manifest, not a stream, is written last.
- A Patch can only declare `origin`/`speaker`/`evidence`; `basis` is writer-assigned and rejected as an unknown field.
- The #6 request parser is hand-written (not zod); `PATCH_OP_KINDS` and a parity test keep both in step.
