# EGDL — Explorer Graph DSL (grammar 1.0)

EGDL is a text **encoding** of EGF JSON (#16 Snapshot and Patch). It is not a second authority: every document
lowers to canonical EGF JSON and goes through the same `validateArtifact`, importer and review path as JSON.

Spec: `docs/spec-graph-dsl.md`. Generated reference (do not edit by hand; run `pnpm egdl:generate`):

- `grammar.ebnf` — the grammar derived from the field matrix
- `fields.md` — every EGF field and the DSL keyword that covers it (a test fails if a schema field is uncovered)
- `examples/` — printed samples; `tests/fixtures/egdl/` — fixtures checked by `egf fmt --check`

## Guarantees

- Parsing writes nothing. `egf validate`, `POST /interchange/validate` and `egf fmt` never touch storage.
- No syntax for approval: `approved`, `accepted`, `status accepted` and similar are `FORGED_APPROVAL`.
- Nothing is deleted by omission; removals are explicit `remove` ops.
- Printing is deterministic and `fmt` is idempotent.
- The grammar is not Turing-complete: no include, import, variables or expressions. Instruction-like text is data.
- Diagnostics carry `location {line, column, endLine?, endColumn?}`, including #16 diagnostics located via a source map.

## Surfaces

| Surface | Usage |
| --- | --- |
| CLI | `egf fmt [--check] <files>`, `egf dsl to-json\|from-json`, `egf validate x.egdl`, `egf import x.egdl`, `egf export snapshot --format egdl` |
| API | `Content-Type: text/x-egdl` on `POST /interchange/validate` and `/interchange/imports`; `GET /interchange/snapshot?encoding=egdl` |
| Capabilities | `GET /interchange/capabilities` → `dsl {name, grammarVersions, contentType, fileExtension, profiles, limits}` |

Limits: API 12 MiB document / 64 KiB line / 2M tokens; CLI 256 MiB / 1 MiB / 20M. Record counts follow #16.

## Versioning

The first line is `egdl <major>.<minor> <snapshot|patch> [profile=<full|readable>]`. A new minor may add optional
keywords; a parser rejects an unknown major and any unknown keyword in a known version. The grammar version is
independent of the EGF format version.

## Profiles

- `full` — every #16 `knowledge` field, lossless; imports exactly as declared (approval metadata is never applied).
- `readable` — what a person edits: no attribution, provenance, timestamps, layout, anchor IDs, extensions or `boundary`. A readable **graph** document is not an EGF record set: it is compiled as an *edit* against a fixed baseline (`revision <seq> <id>`) into a sparse #16 Patch (`compileReadable`), which then goes through the same compile and review path as any patch.
  - Edit detection first: a statement with no edited field emits nothing, whatever happened at head since. A field that is not written is never compared (absent ≠ default, D4).
  - Edited entity gone at head → `TARGET_REMOVED_SINCE_BASE`; ID created after the export → `ID_CREATED_SINCE_BASE`; unknown `revision` → `BASE_REVISION_UNKNOWN`; `rebaseToCurrentHead` → `OPTION_NOT_APPLICABLE`.
  - No `revision` line: a pure-add document, compiled against the head at compile time; anything that refers to an existing ID → `READABLE_BASE_REQUIRED`.
  - New entities get temp IDs (`$n.<id>` / `$e.<id>`, or `$h.`/`$g.` + SHA-256 when the ID does not fit) and the attribution of the submitter named in `generator app|human|ai "name"` (default: `import`, claim `unknown`, never `personal`).
  - A creating op whose canonical reference was removed or merged away since the base is `REFERENCE_REMOVED_SINCE_BASE` (located, zero writes) for readable *and* full patch documents.
  - Without a workspace (`egf validate` without `--db`) a readable graph document is only syntax-checked (`READABLE_NEEDS_WORKSPACE`, info).

## Status and deviations from the spec

Delivered: the `full` profile (slice 1, #120), the `readable` profile (slice 2a) and the preview and create-review contract of §5.5 (slice 2b): per-op `OpPreview`, `artifactDigest` / `candidateDigest` / `previewDigest`, `expectedPreviewDigest` → `409 PREVIEW_STALE`, the original text kept as the proposal's source, and the creation-race mapping of §5.3.

Delivered (step 5): the "Edit as text" panel in the map toolbar (`web/interchange/EditAsText.tsx`): export as `readable`/`full` text (whole graph or the selected node and its neighbours), edit in a line-numbered editor, **Preview** (`/validate?preview=1`, writes nothing; located diagnostics jump to line/column), **Create review** (`/imports?expectedPreviewDigest=…`, enabled only for the text that was previewed; a `PREVIEW_STALE` answer shows the new preview) and navigation to the Diff Workspace review. Nothing commits from the panel. Covered by `tests/e2e/editAsText.app.spec.ts` (AC4).

## Preview and create review (§5.5)

- `POST /interchange/validate?preview=1` (`text/x-egdl`) returns the #16 response plus `status`, `ops: OpPreview[]` (`pending | conflict | blocked | invalid`, with #6's `conflict` entity/`changedInSeq` and `BlockedOp` incl. `code` and `dependencyOpIds`), `diff` (the #6 summary of what the proposal would change), `compiledAgainst`, `head`, `artifactDigest`, `candidateDigest` and `previewDigest`. The per-op state is what #6 assigns the would-be proposal (`previewPatchProposal` runs the creation path up to, not including, the write), so a patch #6 would refuse is `invalid` here with the same diagnostics.
- `POST /interchange/imports?expectedPreviewDigest=<d>` recompiles with the request's options and compares first: any difference (head moved, other text or source content, other options) is `409 PREVIEW_STALE { preview }` and nothing is written. Without a digest, a creating op whose reference was removed since the base is `409 REFERENCE_REMOVED_SINCE_BASE { diagnostics, preview }`. The CLI mirrors this: `egf import <file.egdl> --db … --dry-run` prints the same `detail`, and `--expected-preview-digest <d>` refuses a changed preview.
- The creation race maps to `409 REFERENCE_REMOVED_SINCE_BASE` (a reference is gone), `409 PREVIEW_STALE` (every reference is present and the head moved) or `500 STORAGE_INTEGRITY_ERROR` (every reference is present and the head did not move; logged with the op IDs, never reported as stale) for every base, not only an explicit base below the head.
- Zero writes: a rejected or failed request (invalid document, #6 refusal, stale digest, unknown base, tampered archive, a storage failure) creates no namespace, baseline, job or proposal in any workspace state (no history; history but no namespace; initialized). A first import plans its namespace and baseline without writing (`planInitialization`) and writes them in the same batch as its proposal, so they exist if and only if the proposal does; losing the race to another initializer is a retryable `409`. `tests/dslZeroWrite.test.ts` covers the matrix.
- A first import is previewed against the stand-in the check phase uses (live graph, placeholder namespace), so the preview is stable and confirmable; the job records the digest of that reviewed artifact. `previewDigest` also binds the submitted text (a comment-only change is `PREVIEW_STALE`) because the proposal stores that text for review.
- A reviewed text import stores the submitted text as the proposal's `interchange` source (up to 400 000 characters; longer documents keep the manifest summary).

Deviations:

- Parsing and lowering share a statement-level AST that keeps JSON fragments and spans, rather than a separate AST pass.
- Scoped boundary entries use an explicit `outside <id> <type> <title> domain <d> side <s>` field.
- Frontier inside a node is positional with marker words.
- Elided on print and defaulted on parse in `full`: null claim `speaker`/`evidence`, empty node `sourceRefs`, edge `metadata {}`.
- Readable `anchor` statements have no ID: `anchor <node> <source> lines a-b quote "…" [claim …]`.
- Temp IDs of new edges use the `$e.`/`$g.` prefixes (nodes `$n.`/`$h.`), so a node and an edge written with the same ID cannot collide.
- A readable document's new sources and every readable patch source take `createdAt` from the head revision (deterministic, so repeating a text is `no_change`), not from the wall clock.
- `preview` keeps its #16 meaning (compile-level counts) on the text path; the #6 `DiffSummary` is `diff`, beside it.
- `candidateDigest` is `sha256(JCS({ base, normalizedOps }))` over the compiled ops: IDs minted by the compile are renamed `$1…$n` by first appearance and op IDs by position, so equal documents have equal digests whatever IDs one attempt minted.
- A workspace that has no namespace yet is previewed against a fixed placeholder namespace (a preview mints nothing and its digest must not change between two previews); the created import uses the real one. A preview taken before the first namespace exists is therefore `PREVIEW_STALE` once, at the next create review.
