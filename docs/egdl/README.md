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

## Status and deviations from the spec

Delivered (#17 steps 1–4): the `full` profile, library (`src/interchange/dsl`), CLI and API content type.

Not yet delivered (follow-up slice): the `readable` profile, `compileReadable`, `REFERENCE_REMOVED_SINCE_BASE`,
§5.5 preview digests (`previewDigest` / `PREVIEW_STALE`) and storing the original DSL text as proposal source.
`profile=readable` is rejected with a diagnostic; the `generator ai|human|app` header form is not implemented.
Step 5 (UI "Edit as text") is out of scope.

Deviations:

- Parsing and lowering share a statement-level AST that keeps JSON fragments and spans, rather than a separate AST pass.
- Scoped boundary entries use an explicit `outside <id> <type> <title> domain <d> side <s>` field.
- Frontier inside a node is positional with marker words.
- Elided on print and defaulted on parse: null claim `speaker`/`evidence`, empty node `sourceRefs`, edge `metadata {}`.
