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

Delivered: the `full` profile (slice 1, #120) and the `readable` profile (parse, print, `fmt`, `compileReadable`, CLI and API, the `generator app|human|ai` header, `REFERENCE_REMOVED_SINCE_BASE` diagnostics).

Not yet delivered (follow-up): §5.5 preview digests (`previewDigest` / `expectedPreviewDigest` / `PREVIEW_STALE`), per-op `OpPreview`, the original DSL text as the proposal's source content, and UI step 5 ("Edit as text").

Deviations:

- Parsing and lowering share a statement-level AST that keeps JSON fragments and spans, rather than a separate AST pass.
- Scoped boundary entries use an explicit `outside <id> <type> <title> domain <d> side <s>` field.
- Frontier inside a node is positional with marker words.
- Elided on print and defaulted on parse in `full`: null claim `speaker`/`evidence`, empty node `sourceRefs`, edge `metadata {}`.
- Readable `anchor` statements have no ID: `anchor <node> <source> lines a-b quote "…" [claim …]`.
- Temp IDs of new edges use the `$e.`/`$g.` prefixes (nodes `$n.`/`$h.`), so a node and an edge written with the same ID cannot collide.
- A readable document's new sources and every readable patch source take `createdAt` from the head revision (deterministic, so repeating a text is `no_change`), not from the wall clock.
