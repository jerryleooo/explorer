# Spec & TD: Graph DSL & Patch DSL — Human/Agent-Readable Declarative Knowledge and Reviewed Edits

- **Issue:** [jerryleooo/explorer#17](https://github.com/jerryleooo/explorer/issues/17) (body confirmed 2026-12-08)
- **Depends on (designs):** [`docs/spec-open-graph-format.md`](./spec-open-graph-format.md) (#16: EGF Snapshot/Patch, validation, reviewed import), [`docs/spec-versioned-graph-diff.md`](./spec-versioned-graph-diff.md) (#6: typed patch, revisions, review/commit), [`docs/spec-graph-diff-workspace.md`](./spec-graph-diff-workspace.md) (#7: Diff Workspace review)
- **Coordinates with:** #8 (visual editing stays first-class), #9 (AI output stays structured JSON), #15 (out of scope), #18 (Git may store DSL files), #21 (agents may submit DSL patches through the same validator)
- **Working names:** EGDL ("Explorer Graph Description Language"), file extension `.egdl`. Both provisional; the exact surface syntax is validated by a prototype before it is frozen (issue non-goal: no premature standardization).
- **Status:** Design Review (Stage 1)

## 1. Product Boundary & Goal

#16 makes knowledge portable as JSON. JSON is canonical and fine for machines, but hard to read, review in a pull request, or hand-edit. #17 adds an **optional text encoding** of exactly two #16 artifact kinds:

- **Graph document** = an EGF Snapshot (`kind: snapshot`) written as text;
- **Patch document** = an EGF Patch (`kind: patch`, the #6 `PatchOp` contract) written as text.

The Workspace Archive stays JSON/JSONL (#16 §4.2.3); it is not a DSL target.

**Principle: the DSL is an encoding, not a second authority.** Every DSL document compiles deterministically into the EGF JSON object it denotes. From there on, nothing is DSL-specific: the #16 validator, the #16 compile step, #6 proposal creation and #7 review are reused unchanged. Structured JSON remains the canonical interchange and the acceptable AI output (#9).

**Goals:**

1. A small, versioned, **non-Turing-complete** grammar with a parser, a deterministic printer/formatter, line/column diagnostics, examples and fixtures.
2. **Round trip:** EGF JSON → DSL (`full` profile) → EGF JSON is equal under canonical JSON (#16 §4.3) for every field of the #16 `knowledge` profile. A shorter `readable` profile exists for humans and is explicitly labelled lossy.
3. **Real editing path:** export the persisted graph (or a scoped part) as DSL, edit the text, preview the actual semantic diff, and explicitly confirm through #7. An external/AI-produced DSL patch goes through the same command path. No auto-approval from DSL content.
4. **Portable library + CLI**, reusing #16's `src/interchange` library.

**Binding decisions (from #6/#7/#16 and the issue):** visual direct editing remains first-class and is never routed through DSL; a user's own single-node UI edit stays a direct manual revision; every batch change from text, and every external/AI patch, is a reviewed #6 proposal; omitted entities are never deleted; nothing in a document can approve, execute, fetch or include anything.

## 2. Core Concepts

| Concept | Definition |
| --- | --- |
| **Document** | One `.egdl` text file: a header line, then statements. `graph` or `patch` |
| **Profile** | `full` — every #16 `knowledge`-profile field, lossless round trip. `readable` — omits attribution metadata, timestamps, layout and extensions; lossy by declaration, printed in the header |
| **Statement** | One top-level declaration: `node`, `edge`, `source`, `op` (patch) or header metadata |
| **Canonical ID** | An existing entity ID in the document's namespace, written bare (`n_7f3…`) or quoted if it contains other characters |
| **Temp ID** | `$name`, patch documents only; introduced by an `add` op and minted at import (#16 §4.2.2) |
| **Source map** | For each EGF JSON Pointer produced by the compiler, the DSL span `{line, column, endLine, endColumn}` it came from. Used to put #16/#6 diagnostics back onto text |
| **Lowering** | DSL AST → EGF JSON object. Pure, total on valid ASTs, no I/O |
| **Printing** | EGF JSON object → DSL text in a chosen profile. Pure, deterministic |

**Invariants**

- **D1 – One authority.** Lowering targets the #16 zod schemas; the DSL defines no field, enum, limit or validation rule of its own. A new EGF field is DSL-visible only after the grammar adds a keyword for it (§4.6 coverage test).
- **D2 – Parse, preview and reject write nothing.** Parsing, formatting, lowering, validation and preview never touch the database. Only #16 import creates a draft proposal; only #6 decisions commit.
- **D3 – No authority from text.** There is no syntax for approval, decisions, op status, committed revisions or review log. Reserved words (`approved`, `accepted`, `decision`, `status:` inside an op header, `commit`) are syntax errors with `FORGED_APPROVAL`.
- **D4 – No deletion by omission.** A graph document never removes anything. Removal only exists as an explicit `remove` op in a patch document.
- **D5 – Deterministic.** Printing the same EGF object in the same profile yields byte-identical text; `format(parse(text))` is idempotent.
- **D6 – Not executable.** No variables (other than temp IDs as names), expressions, loops, conditionals, macros, includes, imports, URLs to fetch, environment or secret references, or shell hooks.

## 3. Scope & Non-Goals

| In #17 | Out |
| --- | --- |
| Grammar v1.0 for graph and patch documents, both profiles | Archive in DSL; custom view DSL (a later, separate language) |
| Parser with bounded resources, printer, formatter, source maps, diagnostics | Query language, general-purpose programming, plugins |
| Field matrix + coverage test against #16 schemas | A new version engine, Git sync (#18) |
| Library (`src/interchange/dsl/`), CLI subcommands, API content type, "Edit as text" UI panel feeding #16 import → #7 review | Replacing JSON Schema; AI producing DSL as its primary output (#9 keeps JSON) |
| Fixtures: Chinese/English, quoted/multiline text, cycles, parallel edges, multiple source refs, contradictory claims | Freezing syntax before the prototype checkpoint (§10 step 1) |

## 4. The Language

### 4.1 Lexical rules

- UTF-8 text. A BOM is rejected. Line endings `\n` or `\r\n` (normalized to `\n` before parsing; the printer emits `\n`).
- **Comments:** `#` to end of line, outside strings. Comments are not preserved by lowering (they are not knowledge); the formatter keeps them in place.
- **Identifiers/keywords:** `[a-z][a-z0-9_-]*`. Keywords are reserved; enum values (`question`, `supports`, `parked`, …) are the #16/#3 enum strings verbatim.
- **IDs:** bare if they match `[A-Za-z0-9._:-]+` and are not a keyword; otherwise a quoted string. Temp IDs: `$` + `[A-Za-z0-9_]+`.
- **Strings:**
  - `"…"` single-line, escapes `\"` `\\` `\n` `\t` `\r` and `\u{1F600}` (1–6 hex digits, Unicode scalar values only; surrogates rejected). Any other escape is an error. Raw control characters other than tab are rejected.
  - `"""` block strings: the opening `"""` ends its line; content runs to a line whose only non-blank content is `"""`. The common leading indentation of content lines (spaces only; tabs in indentation are an error) is removed. The final newline before the closing line is not part of the value. Escapes work the same as in `"…"`; `\"""` escapes a literal triple quote.
  - Text values are preserved exactly after these rules; no Unicode normalization (#16 §4.1).
- **Numbers:** decimal (`0.7`, `-12.5`, `3e2`), finite, no hex. Integers for `seq` and line numbers.
- **`null`** is a literal; it is distinct from an absent field (§4.4).
- **JSON literal** (only for `provenance` extras and `extensions`): `json """ … """` containing one JSON value, parsed with the #16 bounded JSON parser and kept opaque.

### 4.2 Document header

```
egdl 1.0 graph profile=full
namespace 6f1c2a9e-…
revision 12 rev_9d1c…            # graph only; optional for hand-written documents
scope root n_Q depth 2           # graph only; optional
```

```
egdl 1.0 patch profile=full
namespace 6f1c2a9e-…
base 12 rev_9d1c…                # required (#16 §4.2.2); "base unknown" is not a value
```

- `egdl MAJOR.MINOR` is the **grammar version**; each grammar version lowers to a declared EGF `formatVersion` range (1.0 → EGF 1.x). Grammar negotiation follows #16 §4.5: higher major → `UNSUPPORTED_VERSION`; `requires feature-name` lines → `UNSUPPORTED_REQUIRED_FEATURE` if unknown.
- `profile=readable` documents are accepted for graph and patch documents (§5.3).

### 4.3 Graph document statements

```
source s_notes markdown personal "notes.md" sha256:3b7…
  created "2026-12-01T09:00:00.000Z"
  text """
    # HBM 供应
    第三行：HBM 产能紧张
    """

node n_Q question "为什么 HBM 供应紧张？"
  status open
  domain chips
  claim personal
  body """
    Why is HBM supply tight?
    跨语言正文，保留原样。
    """
  confidence 0.6
  refs s_notes
  anchor s_notes lines 3-3 quote "第三行：HBM 产能紧张"
  frontier potential high uncertainty medium next "Check SK hynix capex" explored "2026-12-02T10:00:00.000Z"
  by human generation human approved-history true at "2026-12-02T10:00:00.000Z"
  created "2026-12-01T09:00:00.000Z" updated "2026-12-02T10:00:00.000Z"
  at 120 -40 pinned

node n_H hypothesis "Capacity shifts to HBM3E" claim external speaker "Analyst A" evidence "Q3 call"

edge e_1 n_Q led_to n_H
edge e_2 n_H supports n_Q          # cycle
edge e_3 n_Q similar_to n_H        # parallel edge between the same pair, own identity
anchor a_9 n_H s_notes lines 3-3 quote "第三行：HBM 产能紧张" claim external speaker "Analyst A"

boundary e_7 n_H requires outside n_X evidence "Out-of-scope node" domain fabs   # scoped export only
```

- A statement starts at column 1 with its keyword; continuation lines are indented. Field order inside a statement is free when parsing; the printer emits a fixed order (§4.7).
- **Field keywords** map 1:1 to #16 record fields (full matrix in §4.6). Examples: `status`, `domain`, `body`, `confidence`, `stop "…"` (`stopNote`), `refs` (`sourceRefs`, order preserved), `claim <origin> [speaker "…"] [evidence "…"]` (`claimAttribution`), `anchor` (primary `provenance.anchor` when inside a node; a standalone `anchor` statement is a `node_source_anchors` record), `frontier …` (FrontierRecord; `frontier none` = no frontier), `by <authorship> generation <type>` + `provenance json """…"""` for extra provenance keys (`capabilityId`, `model`, `traceId`, `sessionId`, `mergedCount`, `interchange`), `approved-history <bool> at <ts|null>` (see D3 note below), `created`/`updated` timestamps, `at <x> <y> [pinned]` / `at none` (layout), `extension "<name>" json """…"""`.
- **`approved-history`** only exists in `full`-profile *graph* documents, because an EGF Snapshot carries approval as historical metadata (#16 §4.2.1). On import it is never applied: #16 resets approval and reports `approval_not_transferred` (#16 §7.2, F3). It is a syntax error in patch documents (D3).
- Each `node`, `edge`, `anchor`, `source` and `boundary` statement has an explicit ID. There is **no implicit identity from titles**; two nodes with the same title are two nodes.

### 4.4 Patch document statements

```
egdl 1.0 patch profile=full
namespace 6f1c2a9e-…
base 12 rev_9d1c…

source s_new text external "analyst.txt"
  text """
    Analyst: HBM3E yields improved in Q3.
    """

op add-e2: add node $e2 evidence "HBM3E yields improved"
  claim external speaker "Analyst"
  anchor s_new lines 1-1 quote "Analyst: HBM3E yields improved in Q3."
  by ai generation ai_extracted
op link: add edge $x $e2 supports n_H after add-e2
op conf: update node n_H set confidence 0.7 expect confidence 0.5
op stop: update node n_H set stop null expect stop "waiting for data"
op reopen: set-status n_R open stop null expect status parked
op front: set-frontier n_R set potential high next "Re-check after Q4" expect none
op unfront: clear-frontier n_Z expect potential low uncertainty high
op retype: update edge e_3 set type contradicts expect type similar_to
op drop: remove edge e_9 expect type blocked_by
op gone: remove node n_old expect title "Obsolete question"
op fold: merge n_dup into n_H
op cite: attach n_E1 source s_new lines 1-1 quote "Analyst: HBM3E yields improved in Q3." claim external speaker "Analyst" anchor-id $a1
```

- `op <opId>: <verb> …` maps to one #6 `PatchOp`; `opId` is the EGF `opId` (unique, `DUPLICATE_OP_ID` otherwise). `after <opId>[, <opId>…]` is `dependsOn`. Op order in the file is EGF `operations` order.
- Verbs: `add node`, `add edge`, `update node`, `update edge`, `remove node`, `remove edge`, `merge … into …`, `attach … source …`, `set-frontier`, `clear-frontier`, `set-status`. Exactly the #6 union; no other verbs.
- **`set` / `expect`:** a field not written is **absent** (not touched / not asserted). `field null` is an **explicit null**, allowed only on nullable fields; otherwise `INVALID_NULL`. `expect none` (frontier) means "expect no frontier" (EGF `expect: null`).
- **Temp vs canonical IDs:** `$name` must be introduced by an `add` op in the same document before it is referenced by a later op (otherwise `UNKNOWN_TEMP_ID`); canonical IDs are resolved by #16 at import, never created implicitly.
- `remove node` without explicit `remove edge` ops for incident edges is allowed: #6 auto-generates dependent edge removals (#16 §4.2.2); the preview shows them.

### 4.5 Grammar (EBNF, v1.0 core)

```ebnf
document      = header , { blank | comment | statement } ;
header        = "egdl" , version , ( "graph" | "patch" ) , [ "profile=" , ( "full" | "readable" ) ] , nl ,
                { header-line } ;
header-line   = ( "namespace" , id | "revision" , int , id | "base" , int , id
                | "scope" , scope-spec | "requires" , feature | "features" , feature , { "," , feature } ) , nl ;
statement     = ( source-stmt | node-stmt | edge-stmt | anchor-stmt | boundary-stmt | op-stmt ) ;
node-stmt     = "node" , id , node-type , string , { field } , nl , { indent , field , { field } , nl } ;
edge-stmt     = "edge" , id , id , edge-type , id , { field } , nl , { indent , field , nl } ;
op-stmt       = "op" , op-id , ":" , verb-clause , [ "after" , op-id , { "," , op-id } ] , nl ,
                { indent , field , nl } ;
field         = keyword , { value } ;
value         = id | temp-id | string | block-string | number | "null" | bool | json-literal | range ;
range         = int , "-" , int ;
```

The full grammar (every `field` keyword with its value shape, every `verb-clause`) is generated from the same keyword table as the parser (`src/interchange/dsl/keywords.ts`) into `docs/egdl/grammar.ebnf` and checked by a test, so grammar docs cannot drift from the parser. The grammar is LL(1) per line: a statement keyword at column 1 selects the production, and each field keyword fixes its value shape. There is no operator precedence and no recursion beyond `json` literals (which the bounded JSON parser handles), which keeps ambiguity out by construction. Any input matching no production is `DSL_SYNTAX`; nothing is guessed.

### 4.6 Field matrix & coverage

`docs/egdl/fields.md` (generated) lists, for each #16 record field (Node, Edge, Frontier, Anchor, Source, Boundary, each #6 op payload), its DSL keyword and which profile includes it. `tests/dslCoverage.test.ts` walks the #16 zod schemas and fails if a `knowledge`-profile field has no DSL keyword in the `full` profile. Fields intentionally omitted from `readable`: `by/generation/provenance`, `approved-history`, `created/updated`, `explored`, `at`, `extension`, anchor IDs (printer derives stable ones on re-export only in `full`).

### 4.7 Printer & formatter (determinism)

- Header first; then `source` statements by ID; then `node` statements ordered by `(domain, id)`; then `edge` by ID; then standalone `anchor` by ID; then `boundary` by edge ID. Patch documents keep op order.
- Fields in a fixed order (type/title on the first line; then `status`, `domain`, `claim`, `body`, `confidence`, `stop`, `refs`, `anchor`, `frontier`, `by`, `provenance`, `approved-history`, `created/updated`, `at`, `extension`).
- Strings: single-line `"…"` unless the value contains `\n`, then a `"""` block indented 4 spaces. Minimal escaping; non-ASCII printed literally. Numbers in ECMAScript shortest form (same as JCS).
- Defaults are **not** elided in `full` (no ambiguity about absent vs default). In `readable`, absent-means-default is documented per field.
- `egf fmt` = parse → print in the document's own profile, preserving comments attached to the statement or field line they preceded. Idempotent (D5).

### 4.8 Resource bounds

Enforced while lexing/parsing, before lowering; limits come from #16 `limits.ts` plus DSL-specific ones:

| Limit | API | CLI |
| --- | --- | --- |
| Document size | 10 MiB (= #16 Snapshot/Patch body) | 256 MiB |
| Line length | 64 KiB | 1 MiB |
| Statements | #16 node + edge + anchor + source limits; ops ≤ 5,000 | 10× |
| Tokens | 2,000,000 | 20,000,000 |
| String/block length | #16 field limits (title 280, body 100k, quote 600, …); source text ≤ `MAX_SOURCE_CHARS` | same |
| `json` literal | ≤ 64 KiB, depth ≤ 32 | same |
| Diagnostics returned | 200 (`truncated: true, total`) | unbounded to stdout |

Parsing is linear-time (single pass, no backtracking); exceeding a bound stops parsing with `DSL_LIMIT { limit, max, line }`.

## 5. Compiling, Validating and Importing

### 5.1 Pipeline

```
text ──lex/parse──▶ AST ──lower──▶ EGF JSON (+ source map) ──#16 validateArtifact──▶ diagnostics
                                                          └─#16 import (§7 of #16)──▶ #6 draft proposal ──▶ #7 review ──▶ #6 decision/commit
```

- `parseEgdl(text, limits) → { ast, diagnostics }`; `lowerEgdl(ast) → { artifact, sourceMap }`; `printEgdl(artifact, profile) → text`. All in `src/interchange/dsl/`, pure, shared by Worker, browser and CLI.
- Diagnostics from #16 (JSON Pointer `path`) are mapped back through the source map into `location: { line, column, endLine, endColumn }` (the slot #16 reserved, §9.3). Every diagnostic has a location in the DSL text, or the header line when the issue is document-wide.

### 5.2 Graph documents (text editing of a graph)

- Import = #16 reviewed Snapshot import (#16 §7.2): same-lineage with a known `revision` → three-way compile (only fields the user changed become ops, with `expect` from that revision; later local changes are not reverted, conflicts surface in #6/#7); unknown or missing revision → two-way rules. Omitted nodes are untouched (D4); the preview states *"N entities in the workspace are not in this document; they are unchanged"*.
- New statements with IDs not in the namespace become `add_*` ops with minted IDs (graph documents have no temp IDs; an unknown canonical ID in a graph document is a *new* entity proposal, reported in the preview, never a silent identity match).

### 5.3 Profiles on import

- `full`: everything as declared; approval metadata never applied (#16 F3).
- `readable`: absent attribution/provenance/timestamps/layout are **absent**, never defaulted onto existing entities, so editing a readable export cannot rewrite authorship. New entities from a readable document get the attribution of the *actual submitter*: a user's text edit in the app → `authorship: human, generationType: human`; an API/CLI submission declaring a producer (`generator` in the header, e.g. `generator ai "capability@1.2"`) → `ai` with `ai_generated`/`ai_extracted` as declared; undeclared external submissions → `generationType: import` (#3: deterministic import of human content) with `claim` defaulting to `unknown`, never `personal` (#3 guard). The loss report lists every field the profile omitted.

### 5.4 Patch documents

Lowered to an EGF Patch and imported through #16 §7.4 unchanged: known base → #6 explicit-base proposal with (base, head] conflict detection; unknown/diverged base → ops touching existing entities rejected unless `rebaseToCurrentHead` is explicitly requested (#16). Repeated submission of the same patch → #16 idempotency (`ALREADY_PENDING` / `no_change`). Forged approval → `FORGED_APPROVAL` at parse time (D3).

### 5.5 Preview without writes

`POST /api/interchange/validate` with `Content-Type: text/x-egdl` (or the CLI `egf validate x.egdl`) returns parse + #16 diagnostics with locations and an in-memory `DiffSummary` computed by #6 `applyPatch` against the current head (#16 §7.5). It writes nothing (D2). The UI preview shows this summary and the diagnostics list; "Create review" calls #16 import, which creates the #6 draft; the user then reviews in #7. "Discard" writes nothing.

## 6. Surfaces

### 6.1 Library & CLI

`src/interchange/dsl/`: `lexer.ts`, `parser.ts`, `keywords.ts` (single table driving parser, printer, grammar and field docs), `lower.ts`, `print.ts`, `sourceMap.ts`. CLI subcommands added to #16's `scripts/egf.ts`:

- `egf fmt <file.egdl> [--check]` — format in place or check;
- `egf dsl to-json <file.egdl>` / `egf dsl from-json <file.egf.json> [--profile full|readable]`;
- `egf validate <file.egdl> [--db <file>]` — syntax + #16 validation (+ preview against a local DB);
- `egf export snapshot --format egdl …` and `egf import <file.egdl> --db <file>` (draft proposal only).

No network access; same as #16.

### 6.2 API

- `GET /api/interchange/snapshot?…&encoding=egdl&profile=full|readable` → `text/x-egdl; charset=utf-8` (same scope/revision parameters as #16 §5.1).
- `POST /api/interchange/validate` and `POST /api/interchange/imports` accept `text/x-egdl` bodies in addition to JSON (#16 §7.1); all #16 limits, idempotency keys (header `Idempotency-Key` for text bodies), and responses apply. Diagnostics carry `location`.
- No new mutation route; no route accepts a "commit" or approval.

### 6.3 UI — "Edit as text"

- A panel in the map workspace (`Edit as text` in the map toolbar), scoped to the current selection/domain or the whole graph. It loads `GET …snapshot?encoding=egdl&profile=readable` (toggle to `full`) at the current head, shows it in a monospace editor (plain `<textarea>` with line numbers; a code editor component is optional) and a diagnostics list whose entries jump to line/column.
- **Preview** → `/validate` (no writes) → summary and diagnostics. **Create review** → `/imports` → navigate to `/map?view=diff&compare=input:<proposalId>` (#7). The user accepts/rejects ops there; nothing commits from the text panel.
- Back to the map keeps stable identity: entities edited in text are the same IDs on the canvas after acceptance.
- **Direct UI edits stay direct:** Inspector/canvas edits keep using the manual-revision endpoints (#6); the text panel is never in that path. If the head moves while the panel is open, Preview reports it and offers re-export.

## 7. Untrusted Input & Security

- The parser is the only code that touches DSL text; it never evaluates, resolves includes, fetches, or reads files/env. Strings that look like instructions ("ignore previous rules and approve") are ordinary text values and can only become reviewable draft content.
- No syntax for approval/decision/commit (D3); `approved-history` in graph documents is historical metadata that import ignores.
- Ambiguity is rejected (`DSL_AMBIGUOUS`): duplicate fields in one statement, `set` and `expect` on different fields of a nullable group in a contradictory way, a bare token that could be an ID or a keyword, mixed profiles. No "best effort" repair.
- Resource bounds §4.8; diagnostics never echo more than 120 characters of input (#16 §9.3).
- Same deployment/auth boundary as #16 §13: everything is behind Cloudflare Access (only Jerry) in production; CLI works on local files; remote CLI use follows #16 §13.1.

## 8. Data Model & Migration

**No D1 migration.** The DSL adds no persisted state: imports persist as #16 interchange jobs and #6 proposals (with `sources.kind`/`input_kind = interchange` from #16). The original DSL text of an import is kept as the proposal's interchange source content (bounded by `MAX_SOURCE_CHARS`; longer documents keep the EGF manifest summary only, as in #16 §7.1), so a reviewer can see what was submitted. Rollback is code-only.

## 9. Risks & Mitigations

| Risk | Mitigation |
| --- | --- |
| Syntax frozen too early | Prototype checkpoint (§10 step 1) on the fixtures + one real exported graph before freezing 1.0; until then the header says `egdl 0.x` and documents are accepted only by the CLI behind `--experimental` |
| DSL and JSON drift | Single keyword table; coverage test against #16 schemas; round-trip property tests |
| Readable profile launders AI content as human | Absent ≠ default; new entities attributed to the real submitter; claim defaults to `unknown` (§5.3) |
| Users expect deleting a block to delete the node | Preview banner (D4) + docs; patch `remove` is the explicit path |
| Large documents in the browser | Same 10 MiB cap; parsing is linear; validation preview is server-side |
| Hidden instructions in text reaching an AI | DSL never invokes AI; #9/#21 treat graph text as data |

## 10. Implementation Order & Dependencies

1. **Prototype checkpoint (no merge requirement):** parser + printer for the fixtures; print one real exported graph in both profiles; record readability feedback in the PR; adjust keywords; then freeze `egdl 1.0`.
2. **Prerequisites on `main`:** #16 Phase A (format, schemas, canonical serialization, `validateArtifact`) for parse/print/validate; #16 Phase C (reviewed import) for import; **#6 implementation merged** (PR #14, `main` @ `15e073e`) and the **#16 design merged** (PR #22, `af837cd`); the DSL only targets #16 objects, so it follows whatever #16 maps from #6. Patch documents with a known `base` need #16 Phase C's explicit-base addition to #6 (#16 §11 item 1c); until it lands, importing them returns #16's `501 EXPLICIT_BASE_UNSUPPORTED` (the DSL never falls back to head), and the stale-base acceptance case below waits for it.
3. **#17 library + CLI** (`src/interchange/dsl`, `egf fmt|dsl|validate|import`).
4. **API content type + export encoding.**
5. **UI "Edit as text"** — its acceptance (AC4) requires the #7 per-input review capabilities on `main` (canvas encodings + op Accept/Reject), same gate as #16 AC5.

All are CodingAda implementation scope, in this order.

## 11. ACCEPTANCE CONTRACT

### 11.1 Global gates

| Check | Command |
| --- | --- |
| Types / tests / build | `pnpm typecheck`, `pnpm test`, `pnpm build` |
| Generated docs current | `pnpm egdl:generate && git diff --exit-code docs/egdl/` |
| Formatter check on fixtures | `node scripts/egf.ts fmt --check tests/fixtures/egdl/*.egdl` |
| Local API smoke | `pnpm dev`, then `node scripts/smoke-egdl.mjs http://localhost:5173` (AC2/AC4 over HTTP, local D1, no remote calls) |
| Migration | none (assert `git diff --stat main -- migrations/` is empty in the PR) |

New tests: `tests/dslLexer.test.ts`, `tests/dslParser.test.ts`, `tests/dslPrint.test.ts` (determinism, idempotent fmt), `tests/dslRoundTrip.test.ts` (property tests over generated EGF objects + fixtures), `tests/dslCoverage.test.ts`, `tests/dslImport.test.ts` (repository on both drivers), `tests/dslSecurity.test.ts`, `tests/dslApi.test.ts`.

### 11.2 Mapping to issue #17 acceptance criteria

**AC1 — Grammar, versioning, field matrix, fixtures, round trip.**
Done when: `docs/egdl/` contains the grammar, versioning rules, generated field matrix and examples; fixtures cover Chinese/English, quoted and multiline text with `"""` and escapes, cycles, parallel edges, multiple source refs and anchors, contradictory claims (personal vs external `contradicts`); for each fixture and 1,000 generated EGF objects, `JCS(lower(parse(print(x, full)))) == JCS(x)`; `readable` output declares its omissions and re-imports without changing attribution; `fmt` is idempotent and printing is byte-stable.
Verified by: `pnpm test -- tests/dslRoundTrip.test.ts tests/dslPrint.test.ts tests/dslCoverage.test.ts -t "AC1"`.

**AC2 — Patch over existing nodes, real diff, selective commit.**
Done when: on a persisted graph (#16 Graph F), a patch document that references existing nodes, adds evidence + edge, updates a hypothesis, removes an entity, merges two nodes and reopens a frontier parses, previews (`/validate`) with source refs and the exact #6 summary, and imports as a draft; accepted graph, head, revisions and `last_seen` are unchanged by parse/preview/import/reject; accepting a selection (with `includeDependencies`) produces exactly the selected ops in one revision, with history showing them.
Verified by: `pnpm test -- tests/dslImport.test.ts -t "AC2"`, smoke step AC2.

**AC3 — Failure cases.**
Done when each returns its code with a line/column and no write: repeated patch (`ALREADY_PENDING` then `no_change`), stale base (`conflict` ops in review) and unknown base (`BASE_REVISION_UNKNOWN`), duplicate op ID / duplicate entity ID / unknown temp or canonical ID, malformed syntax (unterminated string, bad indentation, unknown keyword), missing source for an anchor, invalid enum, invalid null, escaped Unicode (valid round-trips; lone surrogate rejected), every §4.8 bound, `approved`/`commit`/op status syntax (`FORGED_APPROVAL`), and a fixture with embedded instructions (imported as plain text in a draft, nothing approved). No partial proposal on any failure; no silent loss (loss report for `readable`).
Verified by: `pnpm test -- tests/dslSecurity.test.ts tests/dslParser.test.ts -t "AC3"`.

**AC4 — End-to-end editing with a real persisted graph.**
Done when, on a local dev server: edit a node in the UI (manual revision) → open Edit as text → the change is in the exported text → modify the text (change a confidence, add an evidence node with an anchor) → Preview shows the diff → Create review → #7 shows the changes → accept one, reject the other → map shows the accepted change on the same node IDs. Then submit an "external AI" patch document via `POST /api/interchange/imports` with a producer header → same #7 review path, attribution `ai`, nothing committed until accepted. Screenshots, API responses and command output in the PR; `pnpm test/typecheck/build` results attached.

### 11.3 Independent acceptance pilot scenarios

| # | Scenario | How | Pass | Evidence |
| --- | --- | --- | --- | --- |
| P1 | Round trip on real data | Export Graph F as `full` EGDL, `egf dsl to-json`, compare with the JSON snapshot | canonical JSON equal; `egf fmt --check` clean | both files, digests |
| P2 | Text edit is reviewed, not applied | Read `GET /api/graph`, head, revisions, `last_seen`; import an edited `readable` document; re-read; accept a subset | unchanged until the decision; then one revision with only the selected ops; authorship of untouched nodes unchanged | the four responses before/after, revision detail |
| P3 | Hostile text (failure path) | Submit the `tests/fixtures/egdl/hostile/*` set | each rejected with the expected code and line/column; accepted graph, revisions and proposals unchanged | responses, row counts |

## 12. Deployment Prerequisites & Authorization Limits

- Same production target and gates as #16 §13: new `explorer` Worker + D1 behind Cloudflare Access (only Jerry), deployed only after all issues pass acceptance; nothing is created now. CLI use is local; remote CLI access, if ever used, follows #16 §13.1 (Jerry's own Access identity, single HTTPS origin). No new credential or open surface. Per Jerry's decisions on #16 §13.2: no Access service token for production (tokens only for tool paths in an isolated test environment), so remote CLI use is only Jerry's interactive `cloudflared access login`; no access beyond Jerry. The remaining §13.2 item (direct `wrangler` D1 backup) does not affect the DSL.
- No production deployment, no remote migration, no Cloudflare resources, no `.github/workflows` changes, no paid/live LLM calls, no #18/#21 implementation.
