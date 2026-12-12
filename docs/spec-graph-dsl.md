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
| **Temp ID** | `$name`, patch documents only; declared at a *created-ID* position (§4.4) and minted at import (#16 §4.2.2) |
| **Source map** | For each EGF JSON Pointer produced by the compiler, the DSL span `{line, column, endLine, endColumn}` it came from. Used to put #16/#6 diagnostics back onto text |
| **Lowering** | DSL AST → EGF JSON object. Pure, total on valid ASTs, no I/O |
| **Printing** | EGF JSON object → DSL text in a chosen profile. Pure, deterministic |

**Invariants**

- **D1 – One authority.** Lowering targets the #16 zod schemas; the DSL defines no field, enum, limit or validation rule of its own. A new EGF field is DSL-visible only after the grammar adds a keyword for it (§4.6 coverage test).
- **D2 – Text handling writes nothing.** Parsing, formatting, lowering, validation, preview and closing/discarding the text panel never touch the database. Only #16 import creates a draft proposal; only #6 decisions commit. (Rejecting an *already created* op in #7 is a #6 decision: it writes the #6 review log but changes no accepted row, revision or cursor.)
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
- **IDs:** bare if they match `[A-Za-z0-9._:-]+` and are not a keyword; otherwise a quoted string. Temp IDs: `$` + `[A-Za-z0-9._:-]{1,127}` — exactly #16 `TEMP_ID_PATTERN` (`src/interchange/schema.ts`), always bare (the `$` makes them unambiguous), so every temp ID a valid #16 Patch can carry (e.g. `$node-1`, `$a.b:c`, 127 characters) prints and parses unchanged.
- **Strings:**
  - `"…"` single-line, escapes `\"` `\\` `\n` `\t` `\r` and `\u{1F600}` (1–6 hex digits, Unicode scalar values only; surrogates rejected). Any other escape is an error. Raw control characters other than tab are rejected.
  - `"""` block strings (line continuation with a trailing `\`, §4.7): the opening `"""` ends its line; content runs to a line whose only non-blank content is `"""`. The common leading indentation of content lines (spaces only; tabs in indentation are an error) is removed. The final newline before the closing line is not part of the value. Escapes work the same as in `"…"`; `\"""` escapes a literal triple quote.
  - Text values are preserved exactly after these rules; no Unicode normalization (#16 §4.1).
- **Numbers:** decimal (`0.7`, `-12.5`, `3e2`), finite, no hex. Integers for `seq` and line numbers.
- **`null`** is a literal; it is distinct from an absent field (§4.4).
- **JSON literal** (only for `provenance` extras, `extensions`, `scope`, `source-metadata`, edge `metadata` and `generator-json`): `json """…"""` containing one JSON value — either on one line (opening and closing `"""` on the same line) or as a block — taken raw (no DSL escapes; JSON's own escapes apply), parsed with the #16 bounded JSON parser and kept opaque. Its capacity is **inherited from #16** (the #16 limit of the field it encodes and #16's JSON depth limit), not a DSL-specific size; long values are folded (§4.7).

### 4.2 Document header

```
egdl 1.0 graph profile=full
format-version 1.0                                   # EGF formatVersion
namespace 6f1c2a9e-…
generator explorer "0.1.0" schema-level "0007"       # EGF generator {name, version, schemaLevel}
generated-at "2026-12-08T10:00:00.000Z"              # optional (absent in deterministic exports)
revision 12 rev_9d1c… history-complete true          # graph only
scope json """{"rootNodeIds":["n_Q"],"depth":2,"domains":["chips"],"edgeTypes":null}"""   # graph only; `scope none` = null
source-metadata json """{"mode":"fixed","cutoff":{},"history":"from-baseline","replayable":true}"""  # graph only (#16 snapshotSchema)
features layout:live
requires
extensions json """{}"""
digest sha256:9b1…                                   # EGF contentDigest at print time
```

```
egdl 1.0 patch profile=full
format-version 1.0
namespace 6f1c2a9e-…
generator explorer "0.1.0" schema-level "0007"
base 12 rev_9d1c…                # required (#16 §4.2.2); "base unknown" is not a value
features
requires
digest sha256:4c7…
```

- `egdl MAJOR.MINOR` is the **grammar version**; each grammar version lowers to a declared EGF `formatVersion` range (1.0 → EGF 1.x). Grammar negotiation follows #16 §4.5: higher major → `UNSUPPORTED_VERSION`; `requires feature-name` lines → `UNSUPPORTED_REQUIRED_FEATURE` if unknown.
- **Envelope mapping (full profile, lossless).** Every #16 envelope field has exactly one header line: `format-version` ↔ `formatVersion`, `namespace`, `generator` ↔ `generator` (strict `{name, version, schemaLevel}` in EGF 1.0 `envelopeShape`; `generator-json json """…"""` is reserved for future minor-version optional features that extend `generator`), `generated-at` ↔ `generatedAt` (absent line = absent field), `revision <seq> <id> history-complete <bool>` ↔ `revision` incl. `historyComplete`, `scope` ↔ `scope` (the #16 object verbatim as a bounded JSON literal, or `none` for `null`, so new scope keys need no grammar change), `source-metadata` ↔ `sourceMetadata` (required on `snapshotSchema` in `src/interchange/schema.ts`: `{mode, cutoff, history, replayable}` as a bounded JSON literal), `features`/`requires` ↔ required arrays in `envelopeShape` (empty or omitted line lowers to `[]`; the `full` printer emits both lines), `extensions` ↔ `extensions`, `digest` ↔ `contentDigest`. `format`, `kind` and `profile` (`knowledge`) are implied by `egdl … graph|patch`. The coverage test (§4.6) includes the envelope, `RevisionRef`, `scope` and `sourceMetadata` schemas.
- **Digest rule.** `contentDigest` is derived data. Lowering always **recomputes** it from the lowered artifact with #16 §4.3 (JCS without `generatedAt`/`contentDigest`); the lowered artifact carries the recomputed value, so an edited document never fails #16 `DIGEST_MISMATCH`. If the document has a `digest` line, lowering compares: equal → the document is an unedited export (`unedited: true` in the result); different → info `DOCUMENT_EDITED` (not an error — text has no tamper protection; integrity of the import is the #6/#7 review, not the digest). `egf fmt` leaves the `digest` line as written; `egf dsl from-json` and exports write the current one.
- **Array order.** Lowering emits set-semantic arrays (`nodes`, `edges`, `boundary`, `frontiers`, `anchors`, `sources`, `features`, `requires`) sorted by the #16 record sort key (§4.3 of #16), whatever the statement order in the text; order-semantic arrays (`operations`, `dependsOn`, `sourceRefs`) keep their written order. The printer emits statements in the same #16 record order, so text order and JSON order agree and `JCS(lower(parse(print(x))))` equals `JCS(x)` for every #16-canonical `x`.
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
- **Field keywords** map 1:1 to #16 record fields (full matrix in §4.6). Examples: `status`, `domain`, `body`, `confidence`, `stop "…"` (`stopNote`), `refs` (`sourceRefs`, order preserved), `claim <origin> [speaker "…"] [evidence "…"] [basis <basis>]` (`claimAttribution`; `basis` on persisted Snapshot records only, never in Patch ops), `anchor` (primary `provenance.anchor` when inside a node; a standalone `anchor` statement is a `node_source_anchors` record), `frontier …` (`FrontierRecord`, including its own `by`/`generation`/`approved-history` in `full`; `frontier none` = no frontier), `by <authorship> generation <type>` + `provenance json """…"""` for extra provenance keys (`capabilityId`, `capabilityVersion`, `model`, `traceId`, `sessionId`, `mergedCount`, `interchange`), `approved-history <bool> at <ts|null>` (see D3 note below), `created`/`updated` timestamps, `at <x> <y> [pinned]` / `at none` (layout), `metadata json """…"""` (on `edge` / `boundary`, matching `edgeRecordSchema.metadata`), `source` optional citation fields (`author`, `publisher`, `original-url`, `published-at` from `sourceRecordSchema`, nullable), `boundary` carrying the full `EdgeRecord` fields plus the `outside` stub (`boundaryRefSchema`), `extension "<name>" json """…"""`.
- **`approved-history`** only exists in `full`-profile *graph* documents, because an EGF Snapshot carries approval as historical metadata (#16 §4.2.1). On import it is never applied: #16 resets approval and reports `approval_not_transferred` (#16 §7.2, F3). It is a syntax error in patch documents (D3).
- Each `node`, `edge`, `anchor`, `source` and `boundary` statement has an explicit ID. There is **no implicit identity from titles**; two nodes with the same title are two nodes.

### 4.4 Patch document statements

```
egdl 1.0 patch profile=full
format-version 1.0
namespace 6f1c2a9e-…
generator explorer "0.1.0" schema-level "0007"
base 12 rev_9d1c…
features
requires

source s_new text external "analyst.txt" sha256:…
  created "2026-12-08T10:00:00.000Z"
  text """
    Analyst: HBM3E yields improved in Q3.
    """

op add-e2: add node $e2 evidence "HBM3E yields improved"
  claim external speaker "Analyst"
  anchor lines 1-1 quote "Analyst: HBM3E yields improved in Q3."
  generation ai_extracted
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
op cite: attach n_E1 source s_new lines 1-1 quote "Analyst: HBM3E yields improved in Q3." claim external speaker "Analyst"
op front2: set-frontier n_Q set potential medium expect none     # expect no frontier
op unfront2: clear-frontier n_Y                                  # expect omitted
```

- `op <opId>: <verb> …` maps to one #6 `PatchOp`; `opId` is the EGF `opId` (unique, `DUPLICATE_OP_ID` otherwise). `after <opId>[, <opId>…]` is `dependsOn`. Op order in the file is EGF `operations` order. On `source` statements, `contentHash` (`sha256:…`) is derived from `text` on lowering when omitted in hand-written input (the `full` printer always emits `contentHash` and `created`; `readable` fills `createdAt` at compile time).
- Verbs: `add node`, `add edge`, `update node`, `update edge`, `remove node`, `remove edge`, `merge … into …`, `attach … source …`, `set-frontier`, `clear-frontier`, `set-status`. Exactly the #6 union; no other verbs.
- **`set` / `expect`:** a field not written is **absent** (not touched / not asserted). `field null` is an **explicit null**, allowed only on nullable fields; otherwise `INVALID_NULL`. The DSL lowers to the **EGF wire op** (#16 `patchOpSchema` in `src/interchange/schema.ts`), whose `expect` shapes match #6's `POST /api/patches` parser (`parsePatchOpInput` in `worker/validation.ts` L415–555): `set-frontier … expect none` = `expect: null` ("expect no frontier"), `expect <fields>` = object, no `expect` = absent; `clear-frontier` accepts only `expect <fields>` or no `expect` — `clear-frontier … expect none` is `INVALID_NULL` (#6 rejects `null` there). Because `frontierKnowledge` in `src/interchange/schema.ts` has five required nullable keys (`potential`, `uncertainty`, `nextAction`, `blockedBy`, `reopenCondition`), any key omitted in hand-written `set-frontier` / `clear-frontier` lowers to `null` (matching `parseFrontierKnowledge`), while the `full` printer emits all five explicitly. On `add node`, the optional `anchor` is `sourceAnchorSchema` (`lines … quote "…"`, without a `sourceId`), and authorship is derived by #6 from `generation` (`generationType`, matching `draftNodeSchema`). The same per-verb table (`keywords.ts`) drives parser, printer and the coverage test.
- **ID positions.** Each verb's keyword table entry marks every ID slot as **created** or **referenced**, matching #16's `patchOpSchema` (`src/interchange/schema.ts`) and `checkPatch` (`src/interchange/validate.ts`):
  | Verb | Created ID (temp only) | Referenced IDs (canonical or declared temp) |
  | --- | --- | --- |
  | `add node $x` | node ID | optional `possibleDuplicateOf` canonical node ID |
  | `add edge $x A type B` | edge ID | endpoints `A`, `B` |
  | `attach N source S …` | — | node `N`, source `S` (declared in document `sources`) |
  | `update`/`remove`/`set-status`/`set-frontier`/`clear-frontier` | — | target ID (`update node` `set`/`expect` may also list `sourceRefs` source IDs) |
  | `merge A into B` | — | `A`, `B` |
- A created-ID slot accepts **only a temp ID** (a canonical value → `INVALID_CREATED_ID`: a patch cannot choose real IDs; they are minted at import, #6 I5). A temp ID must be declared exactly once anywhere in the document (`DUPLICATE_TEMP_ID`). References are checked **after a full declaration scan**, with #16 `checkPatch`'s rule rather than text order: a reference is valid iff the declaring op is in the referencing op's transitive `dependsOn` closure (undeclared → `UNKNOWN_TEMP_ID`; declared but not depended on → #16 `DEPENDENCY_REQUIRED`). Statement order is preserved as written (§4.2), so an `add_edge` printed before the `add_node` it explicitly depends on parses, lowers JCS-equal and is accepted by #16 `validateArtifact` (`checkPatch`) exactly as #16 accepts it. `attach_source` has no `anchorId` field in #16 `patchOpSchema` (`src/interchange/schema.ts`) or #6 `parsePatchOpInput` (`worker/validation.ts`); anchor IDs are minted by #6 when the proposal is created, so only `add node` and `add edge` declare temp IDs.
- Canonical IDs are resolved by #16 at import, never created implicitly.
- `remove node` without explicit `remove edge` ops for incident edges is allowed: #6 auto-generates dependent edge removals (#16 §4.2.2); the preview shows them.

### 4.5 Grammar (EBNF, v1.0 core)

```ebnf
document      = header , { blank | comment | statement } ;
header        = "egdl" , version , ( "graph" | "patch" ) , [ "profile=" , ( "full" | "readable" ) ] , nl ,
                { header-line } ;
header-line   = ( "format-version" , version | "namespace" , id
                | "generator" , id , string , [ "schema-level" , string ] | "generator-json" , json-literal
                | "generated-at" , string | "revision" , int , id , "history-complete" , bool
                | "base" , int , id | "scope" , ( json-literal | "none" )
                | "source-metadata" , json-literal
                | "requires" , [ feature , { "," , feature } ] | "features" , [ feature , { "," , feature } ]
                | "extensions" , json-literal | "digest" , digest
                | "generator" , ( "app" | "human" | "ai" ) , string ) , nl ;   (* last form: readable submitter, §5.3 *)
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

`docs/egdl/fields.md` (generated) lists, for each #16 record field (Node, Edge, Frontier, Anchor, Source, Boundary, each #6 op payload), its DSL keyword and which profile includes it. `tests/dslCoverage.test.ts` walks the #16 zod schemas (`src/interchange/schema.ts`) and fails if a `knowledge`-profile field has no DSL keyword in the `full` profile. Fields intentionally omitted from `readable`: `sourceMetadata`, `claimAttribution.basis`, `by/generation/provenance`, `approved-history`, `created/updated`, `explored`, `at`, `edge.metadata`, `extension`, anchor IDs (printer derives stable ones on re-export only in `full`); `source` citation fields (`author`, `publisher`, `original-url`, `published-at`) are kept when present.

### 4.7 Printer & formatter (determinism)

- Header first; then `source` statements by ID; then `node` statements ordered by `(domain, id)`; then `edge` by ID; then standalone `anchor` by ID; then `boundary` by edge ID. Patch documents keep op order.
- Fields in a fixed order (type/title on the first line; then `status`, `domain`, `claim`, `body`, `confidence`, `stop`, `refs`, `anchor`, `frontier`, `by`, `provenance`, `approved-history`, `created/updated`, `at`, `extension`).
- Strings: single-line `"…"` unless the value contains `\n` or is longer than 4,096 characters, then a `"""` block indented 4 spaces. Minimal escaping; non-ASCII printed literally. Numbers in ECMAScript shortest form (same as JCS).
- **Line folding.** Inside `"""` blocks a backslash immediately before the line end is a *line continuation*: the line break and the next line's block indentation are not part of the value. The printer folds every block line longer than 4,096 characters at a code-point boundary (never inside an escape), so a legal 100,000-character single-line body (#16 limit) prints as ≤ 4,096-character lines and stays under the §4.8 line limit; parsing restores the exact value. `json` literals are printed compactly on one line when ≤ 4,096 bytes, otherwise as a block of compact JSON folded the same way: in a `json` block a final `\` on a line is a continuation and is removed together with the line break and the next line's indentation. This is unambiguous because valid JSON can never contain `\` followed by a raw line break (raw line breaks are invalid inside JSON strings and `\` is invalid outside them), and the printer never emits a natural line ending in `\`. So a JSON value of any #16-legal size (e.g. a 70 KiB string in a namespaced extension) prints as ≤ 4,096-byte lines.
- **Capacity guarantee.** Every #16-valid Snapshot/Patch whose printed text fits the EGDL document limit (§4.8) round-trips in `full`. Folding adds 2 bytes per 4,096 and the DSL omits JSON keys, so a #16 body at its 10 MiB limit prints well under 12 MiB; if a printed document would still exceed the limit, export fails with `DSL_EXPORT_TOO_LARGE` (use JSON) instead of producing a truncated or lossy text.
- Defaults are **not** elided in `full` (no ambiguity about absent vs default). In `readable`, absent-means-default is documented per field.
- `egf fmt` = parse → print in the document's own profile, preserving comments attached to the statement or field line they preceded. Idempotent (D5).

### 4.8 Resource bounds

Enforced while lexing/parsing, before lowering; limits come from #16 `limits.ts` plus DSL-specific ones:

| Limit | API | CLI |
| --- | --- | --- |
| Document size | 12 MiB text; the lowered EGF must also satisfy #16's 10 MiB body limit | 256 MiB |
| Line length | 64 KiB (printer folds at 4,096) | 1 MiB |
| Statements | #16 node + edge + anchor + source limits; ops ≤ 5,000 | 10× |
| Tokens | 2,000,000 | 20,000,000 |
| String/block length | #16 field limits (title 280, body 100k, quote 600, …); source text ≤ `MAX_SOURCE_CHARS` | same |
| `json` literal | #16 limit of the encoded field; #16 JSON depth limit | same |
| Diagnostics returned | 200 (`truncated: true, total`) | unbounded to stdout |

Parsing is linear-time (single pass, no backtracking); exceeding a bound stops parsing with `DSL_LIMIT { limit, max, line }`.

## 5. Compiling, Validating and Importing

### 5.1 Pipeline

```
text ──lex/parse──▶ AST ──lower──▶ EGF JSON (+ source map) ──#16 validateArtifact──▶ diagnostics
                                                          └─#16 import (§7 of #16)──▶ #6 draft proposal ──▶ #7 review ──▶ #6 decision/commit
```

- `parseEgdl(text, limits) → { ast, diagnostics }`; `lowerEgdl(ast) → { artifact, sourceMap }`; `printEgdl(artifact, profile) → text`. All in `src/interchange/dsl/`, pure, shared by Worker, browser and CLI.
- Diagnostics from #16 (JSON Pointer `path`) are mapped back through the source map into `location: { line, column, endLine, endColumn }` (extending the optional `location?: { line, column }` slot #16 reserved in `src/interchange/diagnostics.ts` with optional `endLine`/`endColumn`). Every diagnostic has a location in the DSL text, or the header line when the issue is document-wide.

### 5.2 Graph documents (text editing of a graph)

- Import = #16 reviewed Snapshot import (#16 §7.2): same-lineage with a known `revision` → three-way compile (only fields the user changed become ops, with `expect` from that revision; later local changes are not reverted, conflicts surface in #6/#7); unknown or missing revision → two-way rules. Omitted nodes are untouched (D4); the preview states *"N entities in the workspace are not in this document; they are unchanged"*.
- New statements with IDs not in the namespace become `add_*` ops with minted IDs (graph documents have no temp IDs; an unknown canonical ID in a graph document is a *new* entity proposal, reported in the preview, never a silent identity match).

### 5.3 Profiles on import

- `full`: everything as declared; approval metadata never applied (#16 F3).
- `readable`: a readable document is **not** lowered to a full EGF record set by guessing defaults (#16 has no partial-record contract). It is compiled as an edit against a **fixed baseline**:
  - **Baseline: present, absent, or unresolvable — three distinct cases.** The emitted artifact is always a #16 Patch with a **complete** `base { namespace, seq, revisionId }` (#16 §4.2.2 is not relaxed), and it always passes full #16 validation:
    - **`revision <seq> <id>` present and resolvable** (same namespace, revision exists with that id, ≥ baseline, exactly #16 §7.4's known-base test) → `base` = that revision; the rest of this section applies.
    - **`revision` omitted (hand-written, pure-add document).** Allowed only if **every** statement's ID is absent from the workspace at head and every reference (edge endpoints, `refs`, anchor sources) points to a statement or `source` of the same document. Then `base` = the **current head**, read once at compile time and reported as `compiledAgainst` (loss report: `base: head-at-compile`). All ops are `add_*`/`attach_source` among temp IDs and new sources, so their meaning does not depend on the base; `previewDigest` includes `compiledAgainst`, so if head moves between Preview and Create review the confirm gets the normal drift rejection (§5.5) and the user re-previews. Any statement whose ID exists at head, or any reference to an existing ID → `READABLE_BASE_REQUIRED` at that statement (no fallback to editing at head).
    - **`revision` present but not resolvable** (unknown seq, different `revisionId`, pre-baseline, other namespace) → the whole document is rejected with #16's `BASE_REVISION_UNKNOWN` (zero writes, preview and import alike). Edit detection needs `graphAt(revision)`, so there is no partial compile; `rebaseToCurrentHead` does not apply to readable graph documents (it is a Patch-document option, §5.4) and is rejected for them with `OPTION_NOT_APPLICABLE`. The diagnostic tells the user to re-export, or to delete the `revision` line if the document only adds new entities.
  - **Edit detection first.** For each statement whose ID exists in `graphAt(revision)`, the **edited fields** are the written fields whose value differs from that baseline record (anchors: written anchors not matching a baseline anchor, see below). A statement with **no edited field is dropped** before anything else — it produces no op whatever happened at head since (e.g. the entity was removed or merged after the export), so re-submitting unchanged text is always a no-op for that entity.
  - **Edited entity gone at head.** If a statement has edited fields but its entity no longer exists at head (removed or merged in `(revision, head]`), it is rejected with `TARGET_REMOVED_SINCE_BASE { id, changedInSeq }` at the statement's location; it is never turned into an `add_*` (to propose it again the user writes it under a new ID, which is an explicit creation). An ID absent from `graphAt(revision)` but present at head (created after the export) → `ID_CREATED_SINCE_BASE`, also an error.
  - **Compiled to a sparse Patch, not a Snapshot.** A readable graph document with a resolved revision lowers to a #16 **Patch** with `base = revision` (so it never needs a self-contained record set and the #16 Snapshot closure rule does not apply). `compileReadable(ast, graphAt(revision), head)` (pure; graphs are passed in) emits:
    - for each edited existing entity, the ops of **#16's own per-entity three-way field diff** (the function #16 §7.2 uses for the three-way row), applied to *baseline record overlaid with the written fields*: only edited fields become `update_node`/`update_edge`/`set_status`/`set_frontier` ops, each with `expect` = the baseline value. Fields the profile omits (attribution, provenance, timestamps, layout, anchor IDs) and profile fields the statement does not write are never compared, so they produce no op;
    - for a statement with a new ID: `add_node`/`add_edge` with a temp ID derived by a **bounded, injective map** `tempFor(id)` = `$n.` + id when the written ID matches `/^[A-Za-z0-9._:-]{1,124}$/`, else `$h.` + the 64-hex SHA-256 of the ID (both ≤ 128 characters and guaranteed within `TEMP_ID_PATTERN`; the two prefixes keep the forms disjoint). The same map rewrites the definition and **every** reference to that node/edge ID in the document (edge endpoints and the `nodeId` of `attach_source`), and the loss report lists `written ID → temp ID`. Only node and edge IDs are temp-mapped: #16 has no source-creating op, and `SourceRecord.id`, `sourceRefs` and `attach_source.sourceId` take plain IDs. Because #16 `draftNodeSchema` (`src/interchange/schema.ts`) carries no `sourceRefs` or `sourceId` and #6 `validatePatch` (`src/domain/patch.ts`) restricts `update_node` to accepted nodes while permitting `attach_source` on a draft `add_node` (and `applyPatch` appends `attach_source.sourceId` into `node.sourceRefs`), a new node's anchors lower to dependent `attach_source` ops (`dependsOn: [addNodeOpId]`, `nodeId: tempId`, `sourceId`, `anchor`, `claimAttribution`) and any `refs` source ID not already covered by an anchor lowers to an `attach_source` op with `anchor: null` (`dependsOn: [addNodeOpId]`), with `add_node` ops emitted before ops that depend on them so #16 `compilePatch` resolves temp IDs in order; Submitter attribution as below;
    - for a written anchor not matching a baseline anchor of that node by `(resolved source, lines, quote, claimAttribution)`: `attach_source`; baseline anchors not written are untouched (D4). Because #16 `compilePatch` (`src/interchange/compile.ts`) requires every `attach_source.sourceId` to have a record in `Patch.sources`, when an anchor cites an existing workspace source not declared as a `source` statement in the text, `compileReadable` copies that baseline source's `SourceRecord` into `Patch.sources` (reused by #16 `mapSource` on same-lineage ID match) while still classifying it as kind (iii) below;
    - new `source` statements become the Patch's `sources` **under their written plain ID** (with `contentHash = sha256(content)` and `createdAt` filled at compile time if omitted), and every reference to them keeps that plain ID (identity and dedup per #16 §7.1).
    The compiler therefore classifies every ID in emitted ops into three kinds: **(i) in-document new sources** (declared as `source` statements in the readable document and placed in `Patch.sources`), **(ii) in-document new nodes/edges** (temp IDs), **(iii) existing IDs** resolved from the workspace (nodes, edges, and workspace sources not newly declared in the document). Only kind (iii) is subject to the head-existence check below.
    Unedited statements are only **context**: they emit nothing and are not put into the artifact. References from emitted ops to existing entities and sources (edge endpoints, `refs`, anchor sources) are **canonical IDs** resolved by #16 against `graphAt(base)` like any Patch reference (#16 §4.2.2), so an edge added between two unedited nodes A and B is `add_edge $e A supports B` and validates without A or B in the artifact; an unchanged node's `sourceRefs` need no source record because nothing about it is emitted. A canonical reference to an entity removed or merged away in `(revision, head]` is handled by the reference-at-head rule below, never by an `add` of the removed entity.
  - **References must still exist at head (zero-write rejection).** #6 materializes every `add_edge` as a draft row in `edges`, whose `source_node_id`/`target_node_id` have real FKs to `nodes` (`migrations/0001_init.sql`), and `attach_source` writes a draft row in `node_source_anchors` (`source_id` has a real FK to `sources` in `migrations/0004_graph_revisions.sql`, and #6 `findRemovedReferences` in `src/domain/removedReferences.ts` likewise rejects `attach_source` on a removed `nodeId`). A pending op that points at a removed node therefore cannot be stored as a `conflict` draft with the merged #6 schema. So the shared pipeline (§5.5) checks, after #16 validation and **before** any #6 call, that every **existing** ID (kind (iii) above — not a temp ID and not a new source declared in the same document's `sources`) referenced by an **emitted creating op** (`add_edge` endpoints, `attach_source` node and source, `add_node.possibleDuplicateOf.nodeId`) exists at head; otherwise the op's statement gets `REFERENCE_REMOVED_SINCE_BASE { id, changedInSeq, mergedInto? }` and the **whole request is rejected with zero writes**, in Preview (`status: "invalid"`) and in Create review alike (no proposal, no draft rows, no job). The diagnostic offers re-exporting, or for a merge, writing the reference to `mergedInto`. Ops that only **modify** existing entities keep #6's normal `conflict` behaviour (they create no FK-bound draft rows). The same check applies to DSL Patch documents (§5.4). **This narrows #16 §7.4 on the DSL path:** #16 §7.4 describes ops on entities changed in `(base, head]` as #6 `conflict`; for **creating** ops whose canonical reference no longer exists at head, the DSL path rejects the request up front instead, because such a conflict draft cannot be stored. #16 implementers must not build a conflict-draft path for this case on the DSL's behalf. **Race with the #6 creation batch:** the existence check reads head before #6 runs; if the referenced entity is removed in between, the #6 creation batch (one atomic D1 batch) fails on the FK and rolls back entirely. #6 `SqlGraphRepository.explainForeignKeyRace` (`src/storage/sqlGraphRepository.ts`) already handles explicit-base (`input.base < head.seq`) races; the DSL handler hardens this mapping across all bases (including `base == head` races) so nothing is written in any branch: it re-runs the existence check at the current head; a missing reference → `409 REFERENCE_REMOVED_SINCE_BASE { diagnostics, preview }` (`preview` recompiled at the new head); every reference present **and** head moved since the check → `409 PREVIEW_STALE { preview }`; every reference present and head **unchanged** → the FK failure is not explained by drift, so it is a storage/integrity fault: `500 STORAGE_INTEGRITY_ERROR` (logged with the op IDs, never reported as stale, since re-previewing would not fix it). Storing non-materialized conflict drafts is explicitly **out of scope** for #17; if wanted later it is a #6/#16 change, not a DSL one.
  - The Patch then follows §5.4 (known base → #6 explicit-base proposal); preview and import share it (§5.5). Without a `revision` line the pure-add rule above applies (base = head at compile); an unresolvable `revision` is `BASE_REVISION_UNKNOWN`.
  - Readable patch documents are already sparse (`set`/`expect`); the profile only drops `by/generation/provenance` on `add` ops, filled by the submitter rule below. New entities from a readable document get the attribution of the *actual submitter*: a user's text edit in the app → `authorship: human, generationType: human`; an API/CLI submission declaring a producer (`generator` in the header, e.g. `generator ai "capability@1.2"`) → `ai` with `ai_generated`/`ai_extracted` as declared; undeclared external submissions → `generationType: import` (#3: deterministic import of human content) with `claim` defaulting to `unknown`, never `personal` (#3 guard). The loss report lists every field the profile omitted and states that it was taken from the baseline (existing entities) or the submitter rule (new entities).

### 5.4 Patch documents

Lowered to an EGF Patch and imported through #16 §7.4 unchanged (options below, §5.5): known base → #6 explicit-base proposal with (base, head] conflict detection; unknown/diverged base → ops touching existing entities rejected unless `rebaseToCurrentHead` is explicitly requested (#16). Repeated submission of the same patch → #16 idempotency (`ALREADY_PENDING` / `no_change`). Forged approval → `FORGED_APPROVAL` at parse time (D3). A creating op whose canonical reference was removed at head → `REFERENCE_REMOVED_SINCE_BASE`, zero writes (§5.3).

### 5.5 Preview without writes

**One compile path for preview and import.** `/validate` (dry run; `?preview=1` extends #16 Phase C3's compile-level `previewImport` on `text/x-egdl` bodies with the #6 pending-diff preview and digests below) and `/imports` (create review) for a DSL body both run the same pure pipeline `parse → lower (readable graph documents: compileReadable → Patch) → #16 compileSnapshot/compilePatch (src/interchange/compile.ts)` with the **same options** and the **same base resolution**; they differ only in whether #6 creation runs afterwards.

- **Options** for text bodies are query parameters accepted identically by both endpoints and mapped to #16 `options`: `layout=keep|ignore`, `rebaseToCurrentHead=1` (#16 §7.4; never implied). The CLI passes the same flags (`--rebase-to-current-head`, `--layout`). The `Idempotency-Key` header is the #16 `idempotencyKey`.
- **Baseline.** Known base (patch `base` / graph `revision`) → compiled against `graphAt(base)`, and the preview is the **#6 pending preview the proposal would get with `input_base = base`** (each op `pending`/`conflict` from the change rows in `(base, head]`, #6 §4.4–4.5) — not `applyPatch` at head. Unknown or diverged base (#16 §7.4) splits into three cases, identical in Preview and Create review: **(a) pure-add Patch** — every op only adds new entities and references nothing outside the patch (temp IDs and new sources) → compiled against head (`compiledAgainst` = head at compile, proposal `input_base` = that head), accepted without any flag; `rebaseToCurrentHead=1` is ignored for it (nothing to rebase); **(b) Patch with ops that read or write existing entities** → those ops get `BASE_REVISION_UNKNOWN` and the request is rejected with zero writes unless `rebaseToCurrentHead=1`, in which case the whole patch is compiled at head with the same `EXPECT_MISMATCH` errors and the `rebasedFromUnknownBase` banner; **(c) readable graph document whose `revision` line does not resolve** → whole document `BASE_REVISION_UNKNOWN`, and the flag gives `OPTION_NOT_APPLICABLE` (§5.3). A readable document **without** `revision` is not an unknown base; it follows the pure-add rule of §5.3. Example: a patch at r12 with `expect confidence 0.5`, head r14 where n_H became 0.6: preview and the created proposal both show that op as `conflict`; neither silently re-expects 0.6.
- **Response** (#16 §7.5 shape, plus DSL fields): `{ status: "valid"|"invalid"|"stale"|"unsupported" (the #16 status, kept as is), valid, diagnostics (with locations), lossReport, preview: DiffSummary, ops: OpPreview[], compiledAgainst: RevisionRef, head: RevisionRef, candidateDigest, artifactDigest, previewDigest }`, where
  - `OpPreview = { opId, kind, state: "pending" | "conflict" | "blocked" | "invalid", conflict?: { entityType, entityId, changedInSeq }, blocked?: BlockedOp, diagnostics: Diagnostic[] }` — exactly the per-op state the #6 pending preview of the would-be proposal assigns (`conflict` from `(base, head]`, `blocked` with the #6 `BlockedOp` incl. `code` and `dependencyOpIds`), plus `invalid` for ops with error diagnostics; so a caller can assert that a specific op is in conflict;
  - `artifactDigest` = the lowered EGF artifact's `contentDigest` (for readable graph documents, the compiled Patch), which covers **all source records including their full content**, not just the ops;
  - `previewDigest = sha256(JCS({ artifactDigest, options, compiledAgainst, head, candidateDigest }))` — the identity of what the user saw, including effective options.
- **Drift between Preview and Create review.** Create review sends `expectedPreviewDigest` (query parameter on the DSL path). The handler recompiles with the request's options and recomputes `previewDigest`; any difference — head moved, different text or source content (e.g. a source's text changed outside the quoted lines, which leaves ops and `candidateDigest` unchanged but changes `artifactDigest`), different options — returns `409 PREVIEW_STALE { preview }` without writing; the UI shows the new preview and asks again. **Precedence:** the digest comparison runs first. If a referenced endpoint was removed between a successful Preview and Create review, head moved, so the result is `409 PREVIEW_STALE` whose `preview` has `status: "invalid"` and carries `REFERENCE_REMOVED_SINCE_BASE` on the affected statements (the code always lives in `preview.diagnostics`, with location). In the **pre-creation recompile** stage, only a Create review **without** `expectedPreviewDigest` (API/CLI callers that skip Preview) returns `409 REFERENCE_REMOVED_SINCE_BASE { diagnostics, preview }` at top level; independently of the digest, the later FK-rollback branch (§5.3, after the check passed) also returns that top-level code. This check runs **before** #16 import and is not a lock: a head move **after** the check but before the #6 creation batch is not rejected; the proposal is created and #6's own pending preview marks the affected ops `conflict` against `(base, head]`, so nothing is applied unreviewed. The one exception is a creating op whose reference was removed in that window: the creation batch fails atomically and is mapped to `409 REFERENCE_REMOVED_SINCE_BASE` (§5.3). The acceptance asserts both windows separately. **Readable documents without `revision`** are compiled against the head at compile time (§5.3), so *any* head advance between Preview and Create review, even an unrelated one, changes `compiledAgainst` and returns `PREVIEW_STALE`; the user simply previews again. This is intentional: the digest identifies exactly what was shown.
- Writes: `/validate` writes nothing (D2); "Discard" writes nothing; "Create review" calls #16 import, which creates the #6 draft; the user then reviews in #7.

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
- `POST /api/interchange/validate` (including `?preview=1` for full DSL preview, §5.5) and `POST /api/interchange/imports` accept `text/x-egdl` bodies in addition to JSON (#16 §7.1); all #16 limits, idempotency keys (header `Idempotency-Key` for text bodies), and responses apply. Diagnostics carry `location`.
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
2. **Prerequisites on `main` (all landed on `main`):** #6 (PR #14), #7 Diff Workspace, and #16 Phases A–C (`src/interchange/**`, `scripts/egf.ts`, `compileSnapshot`/`compilePatch`, `previewImport`/`importArtifact`, #6 explicit-base support + `findRemovedReferences` in `src/domain/removedReferences.ts` and `src/storage/sqlGraphRepository.ts`, `explicitBase: true` on `/api/interchange/capabilities`). The DSL targets #16 objects directly; during #17 implementation only two small hardenings touch shared modules: adding optional `endLine`/`endColumn` to `Diagnostic.location` (`src/interchange/diagnostics.ts`) and tightening the FK-race fallback (`explainForeignKeyRace` / DSL import handler) for `base == head` races and `500 STORAGE_INTEGRITY_ERROR` when head did not move.
3. **#17 library + CLI** (`src/interchange/dsl`, `egf fmt|dsl|validate|import`).
4. **API content type + export encoding.**
5. **UI "Edit as text"** — builds on the #7 Diff Workspace already on `main` (`/map?view=diff&compare=input:<proposalId>`).

All are CodingAda implementation scope, in this order.

## 11. ACCEPTANCE CONTRACT

### 11.1 Global gates

| Check | Command |
| --- | --- |
| Types / tests / build | `pnpm typecheck`, `pnpm test`, `pnpm build` |
| Generated docs current | `pnpm egdl:generate && git diff --exit-code docs/egdl/` |
| Formatter check on fixtures | `pnpm egf fmt --check tests/fixtures/egdl/*.egdl` |
| Local API smoke | `pnpm dev`, then `node scripts/smoke-egdl.mjs http://localhost:5173` (AC2/AC4 over HTTP, local D1, no remote calls) |
| Migration | none (assert `git diff --stat main -- migrations/` is empty in the PR) |

New tests: `tests/dslLexer.test.ts`, `tests/dslParser.test.ts`, `tests/dslPrint.test.ts` (determinism, idempotent fmt), `tests/dslRoundTrip.test.ts` (property tests over generated EGF objects + fixtures), `tests/dslCoverage.test.ts`, `tests/dslImport.test.ts` (repository on both drivers), `tests/dslSecurity.test.ts`, `tests/dslApi.test.ts`.

### 11.2 Mapping to issue #17 acceptance criteria

**AC1 — Grammar, versioning, field matrix, fixtures, round trip.**
Done when: `docs/egdl/` contains the grammar, versioning rules, generated field matrix and examples; fixtures cover Chinese/English, quoted and multiline text with `"""` and escapes, cycles, parallel edges, multiple source refs and anchors, contradictory claims (personal vs external `contradicts`); for each fixture and 1,000 generated EGF objects (including a namespaced `extensions` value with a 70 KiB string and a Graph F variant at the #16 10 MiB body limit, `sourceMetadata` in both `fixed` and `live` modes with non-empty `cutoff`, `SourceRecord` optional citation fields `author`/`publisher`/`originalUrl`/`publishedAt`, `claimAttribution.basis`, non-empty `EdgeRecord.metadata`, `generatedAt` present and absent, `historyComplete: false`, a full `scope` object and `scope: null`, `extensions`, and a 100,000-character single-line ASCII body plus a 100,000-character CJK body), `JCS(lower(parse(print(x, full)))) == JCS(x)` and every printed line is within §4.8; an edited `full` document lowers with a recomputed `contentDigest` that #16 `validateArtifact` accepts (and `DOCUMENT_EDITED` info), an unedited one reports `unedited: true`; statements written in a shuffled order lower to the same canonical JSON; `readable`: on a Graph F node with existing attribution, provenance, a standalone anchor and layout, export readable, change only its confidence, import → exactly one `update_node { set: { confidence } }` op and no other field, anchor or layout op; export readable at r12 containing node A, remove A at head, then submit the text **unchanged** → no op for A (`no_change` overall) and **with A's title edited** → `TARGET_REMOVED_SINCE_BASE` for A's statement, never an `add_node`; the same document without `revision` → `READABLE_BASE_REQUIRED` for that statement; **a document without `revision` containing only two new nodes and one edge between them** → a Patch with `base` = head at compile, two `add_node` + one `add_edge` (temp IDs), passing full #16 validation (complete `base`) and creating a #6 draft; head moved between Preview and Create review → drift rejection, no proposal; **`revision` with a wrong `revisionId`** → `BASE_REVISION_UNKNOWN` for the document with zero writes, and with `rebaseToCurrentHead=1` → `OPTION_NOT_APPLICABLE`; a readable statement with a new ID becomes an `add_node` with the submitter attribution; **two existing nodes A and B left unedited, only an edge `A→B` added** → a Patch with exactly one `add_edge` (canonical endpoints) that passes full #16 validation and creates a #6 draft; **only the confidence of a node with `sourceRefs` and anchors changed** → exactly one `update_node` op, full #16 validation passes without the node's sources in the artifact, and a draft is created; the same edge added after B was removed at head → `REFERENCE_REMOVED_SINCE_BASE` on the edge statement in Preview, and Create review run through the **real** #6 creation batch returns the same rejection with zero writes (proposals, operations, draft `edges`/`nodes` row counts and head unchanged), no `add_node` for B; the same with B merged into C → the diagnostic carries `mergedInto: C`; B removed **after** the existence check but before the #6 creation batch (injected in an integration test) → `409 REFERENCE_REMOVED_SINCE_BASE` with `preview`, batch rolled back, zero writes, never `500`; an unrelated commit injected in the same window plus an injected FK failure, all references present → `409 PREVIEW_STALE`; an injected FK failure with **no** head move and all references present → `500 STORAGE_INTEGRITY_ERROR`, never `409`; for every one of these branches, zero writes is asserted against a snapshot taken **after** the injected concurrent commit, covering proposals, operations, draft `nodes`/`edges`/anchor rows, `sources`, anchors, `interchange_jobs`, `proposal_creation_requests` (receipts), revisions and `last_seen`; Preview succeeds with the edge to B, B is then removed, then Create review with the original `expectedPreviewDigest` → `409 PREVIEW_STALE` whose `preview.status` is `invalid` with `REFERENCE_REMOVED_SINCE_BASE` on the edge statement (location included), zero writes; the same Create review without `expectedPreviewDigest` → top-level `409 REFERENCE_REMOVED_SINCE_BASE`; a document without `revision` previewed, then an **unrelated** commit advances head, then Create review → `409 PREVIEW_STALE`, no proposal, and a fresh Preview + Create review succeeds; an edited title on an existing node still present at head while B is removed → rejected as a whole (no partial proposal); the full patch example of §4.4 runs parse → #16 validate → #6 draft (positive: `attach` with `source`, lines/quote and `claim`; `set-frontier … expect none`; `clear-frontier` without `expect`; temp IDs: an EGF Patch using `$node-1`, `$a.b:c` and a 127-character temp ID prints in `full` and lowers back JCS-equal; an EGF Patch whose `add_edge` precedes the `add_node` it references and lists in `dependsOn` round-trips JCS-equal and passes #16 `validateArtifact`, while the same without that `dependsOn` → `DEPENDENCY_REQUIRED`; a readable document **without `revision`** adding a new `source`, a new node citing it in `refs`, and an anchor on that node from that source → lowers to `add_node` + dependent `attach_source` (whose commit appends the source to `node.sourceRefs` per #6 `applyPatch`), the source stays under its plain ID in `Patch.sources`, the head check does not reject it, and Preview and Create review both succeed with one draft; and `$` followed by a character outside `[A-Za-z0-9._:-]` or by 128 characters is a lex error; a readable document adding a node with a 128-character new ID (and a quoted new ID with spaces/non-ASCII) plus an edge and an anchor referencing it compiles to `$h.<sha256>` consistently in definition and references and passes full #16 validation, while a short `[A-Za-z0-9._:-]` new ID maps to `$n.<id>`; negative: `add node n_9` (canonical) → `INVALID_CREATED_ID`, `$e2` declared twice → `DUPLICATE_TEMP_ID`, `clear-frontier … expect none` → `INVALID_NULL`); `fmt` is idempotent and printing is byte-stable.
Verified by: `pnpm test -- tests/dslRoundTrip.test.ts tests/dslPrint.test.ts tests/dslCoverage.test.ts -t "AC1"`.

**AC2 — Patch over existing nodes, real diff, selective commit.**
Done when: on a persisted graph (#16 Graph F), a patch document that references existing nodes, adds evidence + edge, updates a hypothesis, removes an entity, merges two nodes and reopens a frontier parses, previews (`/validate`) with source refs and the exact #6 summary, and imports as a draft; **preview = created proposal:** for a known stale base (r12 `expect confidence 0.5`, head changed to 0.6) both show the op as `conflict` against `(base, head]`, and for an unknown base with `rebaseToCurrentHead=1` both report the same `EXPECT_MISMATCH`/banner (without the flag both report `BASE_REVISION_UNKNOWN`), with equal `candidateDigest`; **a pure-add Patch with an unknown base** (two new nodes and an edge between temp IDs, one new source) → Preview `valid` with `compiledAgainst` = head, and Create review with that `expectedPreviewDigest` creates a draft with `input_base` = head, with and without `rebaseToCurrentHead=1`; the same patch plus one `update_node` on an existing node → both report `BASE_REVISION_UNKNOWN` on that op and no proposal; the preview's `ops[]` names that op with `state: "conflict"` and `changedInSeq`, equal to the created proposal's #6 per-op state, and `status` is #16 `stale`; a write between Preview and Create review **before the check** yields `409 PREVIEW_STALE` and no proposal, the same for an edited source text outside the quoted lines (same `candidateDigest`, different `artifactDigest`) and for changed options; a write injected **after the check** (test hook between check and #6 creation) creates the proposal with that op shown as `conflict` and nothing accepted; accepted graph, head, revisions and `last_seen` are unchanged by parse/preview/import/reject; accepting a selection (with `includeDependencies`) produces exactly the selected ops in one revision, with history showing them.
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
