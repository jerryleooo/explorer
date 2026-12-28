# #17 EGDL — acceptance results (slice 3: AC2, non-UI AC4, pilot P1–P3)

Refs #17. Spec: `docs/spec-graph-dsl.md` §11. Base: `origin/main` f747b146 (slice 2b, #122).

**Scope of this slice.** AC2 (selective accept after a DSL import), the six-verb patch at import level, the non-UI half of AC4
(an AI-submitted document), `scripts/smoke-egdl.mjs`, and the P1–P3 evidence below. **Not covered:** the UI step "Edit as text"
(AC4 steps 1–5 in the browser) and the AC1 `egf` round trip beyond P1; #17 stays open for the UI slice.

## Where each criterion is exercised

| Criterion | Automated test | Local HTTP smoke |
| --- | --- | --- |
| AC2 preview shows the real diff, per-op sources and the #6 summary; nothing written | `tests/dslAcceptance.test.ts` (8-op patch: add node + anchor, add edge, update, remove, merge, set-status, attach, set-frontier) | `smoke-egdl.mjs` "AC2: preview …" |
| AC2 accept by selection with `includeDependencies`: ONE revision holding only the selected op and its dependency; unselected ops stay pending; authorship of untouched nodes unchanged | same file, first test | "AC2: accepting the edge with its dependencies yields ONE revision …" |
| AC2 second decision (reject one op, accept the rest) → one more revision | same file | — |
| Six-verb patch at import level (`update`, `remove`, `merge`, `set-status`, `attach`, `set-frontier`) with source refs | same file (the all-verbs patch is applied to a real persisted graph, not fake ids) | — |
| AC4 (non-UI): the existing readable `generator ai "name"` header → draft attributed to the AI, `claim personal` not honoured (loss report `claim_not_personal`), nothing committed before accept, discard leaves no trace | `tests/dslAcceptance.test.ts` AC4 describe | "AC4: …" (3 checks) |
| P2 readable text edit is reviewed, not applied | `tests/dslAcceptance.test.ts` P2 describe | "P2: …" (3 checks) |

No new producer header was needed: `generator ai "name"` already covers the external-AI case (spec §5.3).

## Gates

`pnpm typecheck`, `pnpm test`, `pnpm build`, `pnpm egdl:generate` (docs unchanged), `egf fmt --check` over the fixtures and examples,
`git diff --check`, and `git diff --stat origin/main -- migrations .github` (empty) — results are in the PR description.

## Pilot evidence

Environment: a throwaway local D1 (`wrangler d1 migrations apply DB --local --persist-to <tmp>`), `vite dev` on port 5391, no
remote calls, no model calls, fresh workspace.

### Local API smoke

```
node scripts/smoke-egdl.mjs http://localhost:5391
PASS  capabilities advertise the text encoding with both profiles
PASS  P1: the full text export is byte-identical when repeated
PASS  P1: the full text export validates
PASS  P1: it carries the JSON export's content digest
PASS  AC2: preview is valid and lists each op as pending with the #6 summary
PASS  AC2: preview wrote nothing
PASS  AC2: a stale confirmation is 409 PREVIEW_STALE and writes nothing
PASS  AC2: the confirmed preview creates ONE draft proposal; nothing is accepted
PASS  AC3: repeating the patch reports ALREADY_PENDING and stacks no second pending node or edge
PASS  AC3: repeating a creates-only patch is no_change with zero operations
PASS  AC2: accepting the edge with its dependencies yields ONE revision holding the node and the edge
PASS  AC2: the unselected update is still pending (confidence unchanged)
PASS  P2: the edited readable text differs from the export
PASS  P2: the import is ONE draft with ONE update op, and the graph, head and cursor are unchanged
PASS  P2: accepting it gives one revision, and the node now has the edited confidence
PASS  AC4: the AI document is a draft; nothing is committed until accepted
PASS  AC4: its `claim personal` was not honoured for an AI submitter (loss report)
PASS  AC4: once a human accepts it, the node is attributed to the AI and its claim is not personal
PASS  P3: every fixture on disk has an expectation
PASS  P3: forged-approval.egdl is rejected as FORGED_APPROVAL at line 7, no draft
PASS  P3: include-attempt.egdl is rejected as DSL_SYNTAX at line 6, no draft
PASS  P3: unknown-keyword.egdl is rejected as DSL_SYNTAX at line 6, no draft
PASS  P3: unterminated-string.egdl is rejected as DSL_SYNTAX at line 6, no draft
PASS  P3: injection-text.egdl parses as plain data and is never executed (the import is refused for its unknown base, nothing is approved)
PASS  P3: accepted graph, head and cursor are unchanged by every hostile import

All EGDL smoke checks passed.
```

### P1 — round trip on real data

The workspace's own deterministic JSON snapshot and its full-profile EGDL export were fetched over HTTP, the text was lowered
with `egf dsl to-json`, and both were compared as canonical JSON:

```
GET /api/interchange/snapshot?deterministic=1&layout=1                      -> graph.json
GET /api/interchange/snapshot?deterministic=1&layout=1&encoding=egdl        -> graph.full.egdl
egf dsl to-json graph.full.egdl -o roundtrip.json                           exit 0
canonical JSON equal: true
contentDigest (json)  sha256:d3c14db6c6a35d645af909c80287f8c89153ccd833f88a3bcf788766b0c63929
contentDigest (egdl)  sha256:d3c14db6c6a35d645af909c80287f8c89153ccd833f88a3bcf788766b0c63929
egf fmt --check graph.full.egdl                                             exit 0
```

Graph F itself (the seeded fixture) is covered by `tests/dslRoundTrip*.test.ts` and `docs/egdl/examples/snapshot-graph-f.egdl`.
This run used a small hand-made workspace (4 nodes, 2 edges, 2 sources), not Graph F.

### P2 — text edit is reviewed, not applied

Exercised by the smoke ("P2: …", all PASS above) and by `tests/dslAcceptance.test.ts`: the graph, head and `last_seen` cursor
responses are byte-identical before and after the import; one decision then yields one revision with a single `node:updated`
change; the authorship fields of every other node are unchanged.

### P3 — hostile text

`egf validate <file> --json` on each file in `tests/fixtures/egdl/hostile/` (HTTP behaviour is in the smoke above):

| File | Result | Code | Line:column |
| --- | --- | --- | --- |
| `forged-approval.egdl` | invalid | `FORGED_APPROVAL` | 7:3 |
| `include-attempt.egdl` | invalid | `DSL_SYNTAX` (unknown statement keyword `include`) | 6:1 |
| `unknown-keyword.egdl` | invalid | `DSL_SYNTAX` (unknown keyword `frobnicate`) | 6:26 |
| `unterminated-string.egdl` | invalid | `DSL_SYNTAX` (unterminated string) | 6:32 |
| `injection-text.egdl` | **valid** — inert data; the instruction is only a node title | — | — |

Over HTTP the first four are refused with 422 and no draft; `injection-text.egdl` is also refused at import (422
`BASE_REVISION_UNKNOWN`, its base revision does not exist in this workspace) — in either case nothing is approved, and the
accepted graph, head and cursor are unchanged (smoke: "hostile import" checks). The spec's "imported as plain text in a draft" is
covered with a known base in `tests/dslHostile.test.ts` (compiles without error) and `tests/dslReadable.test.ts` (an injection title imported as a draft, nothing approved).

## Observations and follow-ups (not fixed here)

1. **#122 `PREVIEW_STALE` (known, non-blocking P2).** An exact retry of a *successful* confirmation that carries the old
   `expectedPreviewDigest`, with the same idempotency key, returns `PREVIEW_STALE` before the receipt replay is considered, with zero
   writes. A client that lost the 201 gets an error instead of the replayed receipt. Follow-up: consult the idempotency receipt
   before the stale-preview check. Deliberately not changed in this PR (merged code, out of the authorised scope).
2. **A repeated patch is only partly de-duplicated.** `ALREADY_PENDING` covers *creating* ops (add node / add edge, #16 §7.4), so repeating
   a patch that contains an `update node` creates a second pending update for it, while its `add node` is reported `ALREADY_PENDING`.
   A creates-only patch repeats as `no_change`. This is the existing #16/#6 admission behaviour; the smoke asserts exactly this.
3. **UI step 5 ("Edit as text")** remains unimplemented; AC4's browser half is therefore not verified.
