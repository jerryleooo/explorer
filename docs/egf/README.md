# Explorer Graph Format (EGF) 1.0 — Snapshot & Patch

Design: [`docs/spec-open-graph-format.md`](../spec-open-graph-format.md) (#16). This document describes what is
**implemented**; the JSON Schemas under [`schemas/egf/1.0/`](../../schemas/egf/1.0) are the machine contract and are
generated from `src/interchange/schema.ts` (`pnpm schemas:generate`; a test fails if they drift). Names and file
extensions are provisional.

Implemented in this slice (Phase A1): the envelope, the **Snapshot** and **Patch** kinds, canonical serialization and
digests, validation, the legacy `GraphExport v1` reader, snapshot export (API + CLI) and the lineage namespace.
Not yet implemented (later slices): the Workspace Archive (`archive-manifest`), restore, reviewed import, UI.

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
`cutoff` per source. Passing `revision=r` together with `sourceMetadataCutoff={…}` replays a live export byte for byte;
a cutoff that does not exist or postdates `r` is a `400`. A snapshot carries no correction history, and `history: "from-baseline"` says
so explicitly: a source's details before its first recorded correction are its baseline values, not a recorded history.
**Replay boundary:** `replayable` is `false` when the export carries `layout:live`, because placements are mutable view
state that is not versioned; replaying such an export with its `cutoff` reproduces the knowledge and source details,
and `layout=1` on the replay yields the recorded hints (`layout:historical-hint`) instead of the live positions. An
export without live layout replays byte for byte.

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

## Legacy `GraphExport v1`

Detected by `version: 1` without `format`. Accepted rows become a revision-less snapshot view (`namespace: null`);
the loss report lists `legacy_v1_no_revision_history`, ignored additive #6 keys and audit data. Rows of open
proposals are dropped. `GET /api/export` is unchanged.

## Examples

[`examples/`](./examples) are generated (`pnpm examples:generate`) and validated by the test suite: a bilingual
snapshot with a cycle, parallel edges, conflicting claims, two sources and anchors; a scoped snapshot with boundary
stubs; and a patch.

## Known limitations of this slice

- The historical-layout fallback for nodes without a recorded hint (#8 §4.3 ghost cascade) is not on `main`; such
  nodes simply carry no `layout`.
- `FrontierRecord` has no `createdAt`: the domain model does not carry it, so it cannot be exported faithfully. The
  Workspace Archive will carry the raw row.
- A Patch can only declare `origin`/`speaker`/`evidence`; `basis` is writer-assigned and rejected as an unknown field.
- The #6 request parser is hand-written (not zod); `PATCH_OP_KINDS` and a parity test keep both in step.
