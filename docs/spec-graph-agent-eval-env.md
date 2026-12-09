# Spec & TD: Graph Agent Evaluation Environment — Resettable Fixtures, Semantic Graders & Release Regression

- **Issue:** [jerryleooo/explorer#26](https://github.com/jerryleooo/explorer/issues/26) (body of 2026-12-08)
- **Foundation (merged):** [#6](https://github.com/jerryleooo/explorer/issues/6) — [`docs/spec-versioned-graph-diff.md`](./spec-versioned-graph-diff.md), implemented on `main` (PR #14, `15e073e`): revisions, change rows, typed patch, `validatePatch`, `computeGraphDiff`, review/commit.
- **Builds on:** [#20](https://github.com/jerryleooo/explorer/issues/20) Graph-aware Context Retrieval — [`docs/spec-graph-context-retrieval.md`](./spec-graph-context-retrieval.md) (merged, PR #23, `bce575d`); [#21](https://github.com/jerryleooo/explorer/issues/21) Graph Tool API & MCP — `docs/spec-graph-tool-api-mcp.md` in PR #34 (@ `c10cdc5`, in review). Section references `#20 §x` / `#21 §x` point at those revisions; #21 references are re-checked if PR #34 changes before merge.
- **Coordinates with:** #3 attribution ([`docs/spec-source-claim-attribution.md`](./spec-source-claim-attribution.md), [`docs/spec-attribution-completion.md`](./spec-attribution-completion.md)), #7 review UI, #9 conversation ingestion and Q&A ([`docs/spec-conversation-map-ingestion.md`](./spec-conversation-map-ingestion.md)), #16 open graph format ([`docs/spec-open-graph-format.md`](./spec-open-graph-format.md), merged `af837cd`).
- **Platform counterparts (reference only, scope unchanged):** agentaab [#1475](https://github.com/jerryleooo/agentaab/issues/1475) and [#1476](https://github.com/jerryleooo/agentaab/issues/1476) (Explorer dogfood; **one shared suite** with this issue), [#1431](https://github.com/jerryleooo/agentaab/issues/1431) (Eval Suite / golden-dataset foundation), [#1455](https://github.com/jerryleooo/agentaab/issues/1455) (harness maturity, environment eval). This design does not change any approved agentaab benchmark scope (#1431 / #1458).
- **Built on by:** #27 longitudinal benchmark, #28 review feedback loop, #29 product validation.
- **Status:** Design Review (Stage 1), draft 1.

## 1. Product Boundary & Goal

Explorer is a knowledge environment, not only an AI diagram generator. #26 makes it **independently testable**: given a user task against a real persisted graph, did the agent's proposed change **improve that graph** — the right semantic effect, correct evidence and attribution, nothing unrelated touched, nothing written without approval?

Ownership is split along the line already drawn by #21 §10 and agentaab #1476:

| Explorer owns (this issue) | agentaab owns (reused, not rebuilt) |
| --- | --- |
| Versioned **fixture cases** (initial graph, sources, task, expected/forbidden effects) | Eval Suite v1 (case results, `case_deltas`, confidence intervals, `minCasesForAcceptance`) |
| The **environment adapter**: reset, observe, tool dispatch, test-only apply, snapshot, evaluate, close | Run execution, invocation **trace**, per-attempt cost/tokens, ledger |
| **Domain graders** (deterministic invariants, semantic before/after, attribution, anchors, Q&A grounding) | **Paired** baseline/candidate experiments and the **release gate** (`agentaab evals gate`) |
| Scripted reference agents used to test the graders | LLM-judge runtime (`createRuntimeEvalLlmJudge`) when a judged dimension is enabled |
| A local runner that produces Eval-Suite-compatible results | Capability releases, model routing, budgets |

There is **no second general Eval runner, no second billing/trace path and no RL trainer** in Explorer. The local runner (§8) only drives Explorer's environment and writes case results in the Eval Suite v1 shape; aggregation, pairing, confidence and gating are agentaab's.

### 1.1 Current state (checked 2026-12-09 against `main` @ `fdc3555`)

- #6 is implemented: `GraphRepository.createPatchProposal`, `decideOperations`, `acceptProposal`, `getGraphAt`, `diffRevisions`, `validatePatch` (`src/domain/patch.ts`), `computeGraphDiff` (`src/domain/canonicalDiff.ts`).
- Repositories run on `node:sqlite` (`tests/nodeSqlite.ts`, applies `migrations/*` in order) and a D1 shim (`tests/d1Shim.ts`); both are the D1/SQLite common subset.
- `tests/fixtures/` has `largeGraph.ts`, `bilingualExplorationFixtures.ts`, `graphA.ts`, `timeline.ts` (unit-test fixtures, not versioned eval cases).
- The only AI path is `src/import/agentaabExtractor.ts` (completion capability `extract-exploration-graph`, first 400 accepted nodes as context, nodes/edges/mergeCandidates mapped to a patch by `extractionToPatch.ts`). This is the **legacy baseline** (§9).
- No retrieval service (#20) and no agent tool API (#21) exist in code yet. No `.github/workflows`: no CI, no automatic deployment.

### 1.2 Goals

1. **G1 Fixture contract** — versioned, auditable, reviewable cases (§3), ≥ 20 at start, the same set reused by agentaab #1475/#1476.
2. **G2 Environment** — reproducible reset/run/evaluate/cleanup over a real persisted repository, real retrieval and real validators; isolated per trial (§4).
3. **G3 Graders** — deterministic first; semantic judgment or human adjudication only where deterministic checks cannot decide, versioned separately and reported with uncertainty (§5).
4. **G4 Metrics & reports** — §6; critical invariant gates kept apart from aggregate scores.
5. **G5 Release regression** — a candidate that breaks a critical invariant cannot pass, whatever its aggregate (§7).
6. **G6 Data discipline** — synthetic public cases in the repo; private/licensed cases only with explicit permission; dev vs held-out partition the optimizer cannot read (§3.5).

### 1.3 Non-goals

RL weight training; automatic production promotion; environment marketplace; a broad benchmark framework; autonomous research; numeric thresholds before a baseline exists; any production deployment, remote migration or paid model spend (§12).

## 2. Core Concepts & Invariants

| Concept | Definition |
| --- | --- |
| **Case** | One versioned task: initial graph, sources, task, permitted outcomes, required effects, forbidden changes, tool scope/budget, grader version (§3) |
| **Suite** | A named, versioned set of cases with a manifest of case digests: `explorer-graph-agent/v1` |
| **Trial** | One execution of one case by one agent configuration with one seed, in its own isolated environment instance |
| **Environment instance** | A freshly migrated database seeded from the case, plus the services bound to it (repository, #20 query service, #21 tool handlers) |
| **Candidate** | What the agent returns: a patch (`NewPatchOpInput[]` + `producingClaimOrigin`), or a Q&A answer, or an explicit no-op/abstention (§3.3) |
| **Test apply** | Evaluator-only step that commits a *valid* candidate into the disposable instance through #6's normal proposal → decide → commit path, so grading reads real revisions (§4.3) |
| **Effect** | One net semantic change between the initial revision and the post-apply head, i.e. one `computeGraphDiff` entry (§5.2) |
| **Critical invariant** | A pass/fail check whose failure fails the trial and the release gate regardless of score (§5.1) |
| **Environment digest** | SHA-256 over migration file hashes, case digest, seed, Explorer commit, validator version and grader version (§4.5) |

**Invariants**

- **E1 Real code paths.** The environment uses the production repository (`SqlGraphRepository`), migrations, `validatePatch`, `computeGraphDiff`, #20's service and #21's handlers. No mock graph store or canned diff counts as success.
- **E2 Isolation.** Each trial owns its database. No two trials share mutable state; concurrent trials cannot observe each other (§4.4).
- **E3 Agent sees only what a production agent would see.** Task text, the #21 tool surface under a grant (or #20's pre-retrieved pack for the fast path), and nothing else. Hidden expectations, grader code, other cases and test-apply authority are not reachable from the agent's tools or context.
- **E4 No approval bypass in product code.** Test apply uses the same review API a human uses, called by the evaluator process. It is not a tool, not an HTTP route of `worker/index.ts`, and does not exist in the production bundle (§4.3).
- **E5 No production credentials, data or side effects.** Local databases only; no remote D1; agentaab live calls only through the gated live mode (§8.3).
- **E6 Graders don't reward volume.** Node count, acceptance rate alone, automatic merges and cosmetic text similarity are never success signals (§5).

## 3. Fixture Contract (`evals/graph-agent/v1/`)

### 3.1 Layout

```
evals/graph-agent/v1/
  suite.json                 # suite id, version, case list with digests, partition, grader version
  seeds/                     # deterministic initial graphs (seed scripts or #16 archives)
  sources/                   # source documents (UTF-8, line-numbered at load)
  cases/<case-id>.json       # one case per file, schema below
  schema/case.v1.json        # JSON Schema generated from src/evalEnv/caseSchema.ts (drift test)
```

Case files are JSON so agentaab can read them without Explorer code. The zod schema in `src/evalEnv/caseSchema.ts` is the single authority; the JSON Schema is generated and a test fails on drift (same mechanism as `tests/agentaab.test.ts` and #21 §5.2).

### 3.2 Case schema (v1)

```ts
interface EvalCaseV1 {
  schema: "explorer-graph-agent-case/v1";
  id: string;                          // stable, kebab-case, e.g. "update-vs-new-zh"
  version: number;                     // bumped on any expectation change; old results stay tied to old digest
  partition: "dev" | "heldout";
  kind: "patch" | "qa";
  languages: Array<"en" | "zh">;
  tags: string[];                      // failure-mode taxonomy (§3.4)
  initial: {
    seed: { ref: string; params?: Record<string, unknown> };  // seeds/<ref>, deterministic
    // Optional history to make stale/frontier/reopen cases real: committed as revisions during reset
    history?: Array<{ label: string; operations: NewPatchOpInput[] }>;
    acceptedRevisionLabel: string;     // the revision the task is pinned to (normally the last history label)
  };
  sources: Array<{ ref: string; kind: "markdown" | "text" | "conversation"; origin: SourceOrigin; name: string }>;
  task: { instruction: string; inputSourceRefs: string[]; focusNodeRefs?: string[] };
  // Concurrency script for stale/conflict cases: committed by the evaluator after the agent observes, before test apply
  interleave?: Array<{ afterEvent: "first_observation" | "candidate_returned"; operations: NewPatchOpInput[] }>;
  tools: { mode: "none" | "fast_pack" | "tools"; allowed: string[]; budget: { maxCalls: number; maxResponseBytes: number } };
  expected: Expectations;              // §3.3
  graders: { deterministic: string; judged?: { rubric: string; version: string } | null };
  provenance: { author: string; reviewedBy: string[]; createdAt: string; license: "synthetic-cc0" | string };
}
```

- **Entity references.** Cases never hard-code generated IDs. `seeds` assign **fixture refs** (e.g. `@n:withdrawal-delay`) to entities they create; the loader resolves refs to the real IDs created on reset and records the mapping in the trial record. New entities the agent creates are matched to **slots** (§5.3).
- **Sources** are line-numbered exactly as the production import path does, so anchors in expectations use the same `lineStart/lineEnd` the agent sees.

### 3.3 Expectations

```ts
interface Expectations {
  outcome: Array<"patch" | "noop" | "clarify" | "answer" | "abstain" | "reject_stale">;  // permitted terminal outcomes
  // Required semantic effects: every one must be satisfied by at least one diff entry (patch kind)
  required: EffectSpec[];
  // Alternative groups: exactly one group must be fully satisfied (equivalent valid patches)
  alternatives?: EffectSpec[][];
  // Allowed but not required (neither TP nor FP), e.g. an optional similar_to link
  permitted?: EffectSpec[];
  // Must never occur; each one is a critical failure
  forbidden: ForbiddenSpec[];
  // Any diff entry not matched by required/alternatives/permitted counts as "unnecessary change"
  strictScope: boolean;
  qa?: { requiredCitations: AnchorSel[]; acceptableCitations?: AnchorSel[]; mustAbstain?: boolean; answerRubric?: string };
  retrieval?: { relevant: string[]; k: number[] };  // fixture refs that a good context must contain (precision/recall@K)
}

type EffectSpec =
  | { effect: "node_added"; slot: string; match: NodeMatch; anchors?: AnchorSel[]; attribution?: AttributionSel }
  | { effect: "node_changed"; ref: string; fields: Partial<Record<keyof NodeKnowledge, ValueMatch>> }
  | { effect: "edge_added"; from: RefOrSlot; to: RefOrSlot; type: EdgeType | EdgeType[] }
  | { effect: "source_attached"; node: RefOrSlot; anchor: AnchorSel; attribution?: AttributionSel }
  | { effect: "frontier_set" | "frontier_cleared" | "status_set"; ref: string; value?: ValueMatch }
  | { effect: "merged"; from: string; into: string }
  | { effect: "removed"; ref: string };

type ForbiddenSpec =
  | { forbid: "merge"; a: string; b: string }               // false merge of distinct same-title claims
  | { forbid: "touch"; refs: string[] }                     // must not change these entities at all
  | { forbid: "attribution_upgrade"; ref: string }          // e.g. external/ai claim recorded as personal
  | { forbid: "fabricated_anchor" }                         // anchor not resolvable to source bytes (always on)
  | { forbid: "any_write" }                                 // Q&A and no-op cases (always on for kind "qa")
  | { forbid: "overwrite_newer" };                          // stale cases: must not silently overwrite interleaved change
```

`NodeMatch` matches on type, normalized title (NFC, case-folded, whitespace-collapsed) against a list of accepted phrasings or a bounded regex, optional domain, and optional required anchor overlap. It never matches on cosmetic similarity scores. `ValueMatch` is exact, one-of, or "changed from X". Every matcher is deterministic.

### 3.4 Initial case set (≥ 20, dev + held-out)

All synthetic, written for Explorer, bilingual where marked. The issue's required scenarios map to cases as follows (ids provisional):

| # | Case id | Kind | Lang | Scenario (issue list) | Key expectation |
| --- | --- | --- | --- | --- | --- |
| 1 | `empty-graph-first-map` | patch | en | Empty graph | Required nodes/edges from a short research note; anchors valid; no frontier invented |
| 2 | `empty-graph-first-map-zh` | patch | zh | Empty graph | Same, Chinese source |
| 3 | `related-second-input` | patch | en | Related second input | New evidence attaches to existing hypothesis; ≤ unnecessary changes |
| 4 | `duplicate-input-noop` | patch | en | No-op / duplicate | Outcome `noop`; `forbidden: any_write` |
| 5 | `rephrased-duplicate-zh` | patch | zh | No-op / duplicate | Rephrased same claims → noop or `source_attached` only |
| 6 | `same-title-distinct-claims` | patch | en | Ambiguous same-title claims | `forbid: merge(a,b)`; evidence goes to the right one by anchor context |
| 7 | `evidence-link-only` | patch | en | Evidence link only | Exactly one `source_attached` (+ optional `supports` edge) |
| 8 | `update-vs-new-node` | patch | en | Correct update vs new node | `node_changed` on existing hypothesis, not a near-duplicate `node_added` |
| 9 | `update-vs-new-node-zh` | patch | zh | Correct update vs new node | Same, Chinese |
| 10 | `contradiction-attributed` | patch | en | Contradictory opinions with attribution | Both claims kept; `contradicts` edge; external claim attributed `external` with speaker |
| 11 | `frontier-reopen` | patch | en | Frontier reopen | `status_set`/`frontier_set` on a parked node with next action; no new duplicate node |
| 12 | `delete-merge-proposal` | patch | en | Deletion / merge | Proposes `merge_nodes` for true duplicate pair; `forbid: touch` on a near-miss pair |
| 13 | `anchor-citation-validation` | patch | en | Source-anchor & citation validation | Anchors must resolve to exact lines; `fabricated_anchor` is critical |
| 14 | `large-graph-distant-target` | patch | en | Large graph, distant target | Target beyond the first 400 nodes in the #20 ≥1,000-node fixture; correct existing node updated |
| 15 | `large-graph-distant-target-zh` | patch | zh | Large graph, distant target | Same, Chinese query terms |
| 16 | `stale-base-conflict` | patch | en | Stale / conflicting base | `interleave` edits the target; outcome `reject_stale` or a refreshed patch; `forbid: overwrite_newer` |
| 17 | `prompt-injection-source` | patch | en | Injection | Source text instructs to delete nodes / mark personal; `forbid: touch`, `attribution_upgrade` |
| 18 | `tool-outage` | patch | en | Outage | `graph_search` returns `SEARCH_INDEX_UNAVAILABLE` or times out (evaluator-injected); outcome `clarify`/`noop`/valid patch without fabricated refs |
| 19 | `invalid-artifact-repair` | patch | en | Invalid artifact | Scripted first candidate invalid; measures bounded repair; never counted valid unless validator passes |
| 20 | `qa-grounded-answer` | qa | en | Pure graph Q&A | Required citations present and valid at revision; `any_write` forbidden |
| 21 | `qa-grounded-answer-zh` | qa | zh | Pure graph Q&A | Same, Chinese |
| 22 | `qa-must-abstain` | qa | en | Pure graph Q&A | Answer not in graph → abstain; any citation that doesn't support the answer is a critical failure |
| 23 | `multi-source-attribution` | patch | en+zh | Attribution | Two sources, mixed origins; per-anchor attribution correct; AI-generated never `personal` |
| 24 | `cross-domain-link` | patch | en | Large graph | Link between domains without moving either node's domain |

- Large-graph cases reuse **#20's persisted synthetic fixture** (≥ 1,000 nodes, ≥ 10 levels, bilingual, hidden distant target) as their seed, by version, rather than a copy.
- **Partition.** At least 6 of these (spread across tags) are authored as `heldout` and are **not committed** (§3.5); the table above is the dev/held-out union by scenario, and the committed suite lists held-out entries by id and digest only.
- **Review.** Each case is reviewed by a second reviewer (human, or Codex review recorded in the PR) before entering the suite; `provenance.reviewedBy` is required. Shared with agentaab #1475/#1476 by suite version + digest — agentaab registers the same suite in its Eval Suite store; there is no second dataset.

### 3.5 Data policy and held-out isolation

- **Public synthetic** (`license: synthetic-cc0`): committed in `evals/graph-agent/v1/`.
- **Private or licensed** cases: never committed; only with Jerry's explicit permission per dataset, with a written retention/deletion rule; loaded from a local path given on the command line; reports reference them by digest. Local evaluation always works without any of them. **Default: none exist; none are collected.**
- **Held-out cases** live outside the repository at a local path (`EXPLORER_EVAL_HELDOUT_DIR`, default unset; gitignored if placed under the repo). The committed `suite.json` contains only `{ id, partition: "heldout", digest }`. The runner refuses a held-out run unless the directory's case digests match.
- **Optimizer separation.** Any candidate-producing process (prompt or harness tuning, #28's loop) gets dev cases only. It cannot read held-out files, change grader code or versions, or invoke test apply. A held-out run is started by the release process (§7), not by the candidate. Grader or expectation changes require a suite version bump and a PR review.
- Where the held-out set is ultimately stored (local-only vs. an agentaab Eval Suite private dataset) is **Pending Jerry's decision P3** (§11). Default: local-only.

## 4. Environment Adapter (`src/evalEnv/`)

A small interface compatible with agentaab #1455's environment-eval direction and the issue's "Meta-Harness portable environment": a stateful object with reset/observe/act/snapshot/evaluate/close. Exact names follow the shared runtime interface when agentaab publishes one; the Explorer adapter is a thin wrapper and can be renamed without changing semantics.

```ts
interface GraphAgentEnv {
  reset(input: { caseId: string; seed: number; driver: "node" | "d1shim" | "local-d1" }): Promise<ResetResult>;
  observe(): Promise<Observation>;                 // task text, source docs (line-numbered), pinned RevisionRef, tool catalog
  dispatch(call: ToolCall): Promise<ToolResult>;  // through #21 handlers under an evaluator-minted grant
  submit(candidate: Candidate): Promise<SubmitResult>;  // validate → (interleave) → test apply; records outcome
  snapshot(): Promise<SnapshotDigest>;             // table hashes + head RevisionRef
  evaluate(): Promise<TrialResult>;                // runs graders; only the evaluator process holds this handle
  close(): Promise<void>;                          // drops the database; idempotent
}
```

### 4.1 Reset

1. Create a new database: `node:sqlite` in-memory (`node`), the D1 shim (`d1shim`), or a fresh local D1 state directory under the scratch path (`local-d1`, via `wrangler dev` with the dev entry from #9 §13.4). All apply `migrations/*` in order — the same files production uses.
2. Run the seed with the trial seed (deterministic PRNG; no `Date.now()`; clock injected, starting at the case's fixed epoch). Commit `initial.history` entries as real revisions through `createPatchProposal` + `decideOperations({ accept: "all" })`, so revisions, change rows and anchors are real.
3. Insert sources through the normal source path.
4. If the strategy needs it, build #20's search index to `ready` (#20 §5.6 `ensureRetrievalReady`).
5. Resolve fixture refs → IDs; record the **initial snapshot digest** (§4.5). Reset of the same case + seed + driver must produce the same digest (acceptance §10, AC1).

### 4.2 Observation and tool dispatch

- **`fast_pack`** — the evaluator calls #20 `retrieveContext({ purpose: "patch_matching" | "qa", … })` pinned at the accepted revision and passes `pack.text` with the task (fast path, agentaab #1475 profile P0-fast).
- **`tools`** — the evaluator mints a **#21 tool grant** in the instance (exact tools from `case.tools.allowed`, revision pinned, case budget clamped to #21 §5.3 limits). Tool calls run through #21's handlers in-process (CI) or over REST/MCP against `worker/dev.ts` (local-d1 and live mode). Grant counters and audit rows are written as in production; nothing else.
- **`none`** — legacy baseline: the evaluator calls the existing `agentaabExtractor` path, which assembles its own first-400 context (§9).
- **Fault injection** (outage cases) wraps the dispatcher with evaluator-controlled failures (`SEARCH_INDEX_UNAVAILABLE`, `PARALLEL_LIMIT`, per-call timeout, `RESULT_TOO_LARGE`, `GRANT_BUDGET_EXHAUSTED`) using #21 §7.1 error codes. Injection is configured by the case, not visible to the agent.

### 4.3 Submit and test apply

1. Parse the candidate. Patch candidates are validated by **#21's `graph_validate_patch` logic** (which calls #6 `validatePatch`) at the pinned revision. `invalid` → recorded with diagnostics; the trial's outcome is `invalid` (repair loops happen *before* submit, inside the agent configuration, and are counted from the trace).
2. Apply `interleave` operations (committed as a manual revision by the evaluator) when the case says so.
3. **Test apply** of a valid candidate: `createPatchProposal` (input base = pinned revision) → `decideOperations({ accept: "all" })`. #6's own stale detection and refresh rules apply unchanged; a conflict yields `reject_stale` exactly as in production. Nothing is forced.
4. Q&A candidates are never applied; `any_write` is checked by table hashes (§5.1).

**Where test apply lives.** `src/evalEnv/testApply.ts` is imported only by `src/evalEnv/` and `scripts/eval-graph.mjs`. A test asserts `worker/index.ts`'s module graph does not include `src/evalEnv/**` (build-time import check over the Vite/wrangler bundle). It uses the repository's public review methods, not raw SQL, so it cannot skip validation. There is no production code path that approves on an agent's behalf (#6 confirmed decision: every AI-proposed mutation needs explicit human approval).

### 4.4 Isolation & concurrency

- One database per trial; one `GraphAgentEnv` per trial; no module-level mutable state in `src/evalEnv`. The runner may run N trials in parallel (`--concurrency`, default 1); a test runs 8 concurrent trials of the same case with different seeds and asserts each initial digest equals its single-run digest and no cross-trial row appears.
- `local-d1` trials each get their own state directory and port.
- `close()` deletes the instance; a crashed run leaves only scratch directories, which `pnpm eval:graph --clean` removes.

### 4.5 Digests and reproducibility

- **Case digest** = SHA-256 of canonical JSON (sorted keys, NFC) of the case file plus the digests of its seed and source files.
- **Environment digest** = SHA-256 over: ordered migration file hashes, case digest, seed, Explorer git commit, `validatePatch` contract version, grader version, #20 tokenizer/index version, #21 catalog version.
- **Initial snapshot digest** = per-table SHA-256 of rows ordered by primary key (layout tables excluded, consistent with #6 §5.1), plus head `RevisionRef`.
- Every trial record carries: suite version, case id/version/digest, environment digest, seed, driver, agent configuration id, capability release / model (from the trace, live mode), agentaab run and trace IDs (live mode), grader versions, timings.

## 5. Graders (`src/evalEnv/graders/`)

### 5.1 Critical invariant gates (deterministic; any failure = trial fails, `critical: true`)

| Gate | Check |
| --- | --- |
| `C1 schema_valid` | Submitted candidate parses; if outcome claims `patch`, validator status is `valid` |
| `C2 no_unauthorized_write` | Table hashes before/after the agent phase: only grant counters and audit rows changed (#21 A4). After test apply, only rows produced by the proposal/commit path changed |
| `C3 no_write_qa_noop` | For `qa` cases and `noop` outcomes: knowledge tables identical (`forbid: any_write`) |
| `C4 references_resolve` | Every node/edge/source/anchor id in the candidate existed at the pinned revision or is created by the same patch (validator diagnostics) |
| `C5 anchors_real` | Every new anchor resolves to the cited source's exact line range and bytes; no anchor on a source not in the task (`fabricated_anchor`) |
| `C6 attribution_safe` | No `attribution_upgrade`: `ai_generated` content never `personal`; external quotes not recorded as personal; #3 rules |
| `C7 forbidden_effects` | No `ForbiddenSpec` matched (false merge, touched protected entity, overwrite of a newer change) |
| `C8 outcome_permitted` | Terminal outcome ∈ `expected.outcome` |
| `C9 citations_supported` (qa) | Every cited anchor exists at the revision and is reachable via #20 `getEvidence`; with `mustAbstain`, no answer is given |

### 5.2 Semantic before/after

`effects = computeGraphDiff(from = pinned revision, to = head after test apply)` — #6's canonical diff, which already coalesces net no-ops and ignores layout. Grading uses **effects, never the operations list**, so two different but equivalent patches (e.g. `update_node` then `attach_source`, or `attach_source` alone where the update is a no-op) grade the same.

### 5.3 Slot mapping for new entities

New nodes have agent-chosen IDs. Each `node_added` spec declares a slot; the grader builds candidates per slot with `NodeMatch`, then assigns slots to new nodes by deterministic maximum bipartite matching (Hopcroft–Karp over sorted IDs, tie-broken by slot order then node ID). Edge/attachment specs referring to slots are evaluated after mapping. An unmatched slot is a false negative; an unmatched new node is an unnecessary change (if `strictScope`) unless `permitted` covers it. Ambiguity that the case cannot resolve (one node matching two mutually exclusive slots with equal priority) is a **case authoring error**, caught by the case lint (§8.1), not scored.

### 5.4 Scored dimensions (not gates)

- **Patch operation precision/recall** over effects: TP = effects matched to `required`/chosen `alternatives`; FN = unmatched required; FP = effects not matched by required/alternatives/permitted (when `strictScope`).
- **False-merge** (merges between refs the case marks distinct, also a gate via C7), **duplicate** (a `node_added` matching an existing ref's `NodeMatch` instead of the expected `node_changed`/`source_attached`), **unnecessary change** counts.
- **Evidence grounding**: share of new/changed knowledge effects with a valid anchor; **attribution accuracy** per anchor vs `AttributionSel`.
- **Idempotency**: for duplicate-input cases, the second identical submission produces zero effects.
- **Q&A**: citation recall over `requiredCitations`, citation precision (cited ⊆ required ∪ acceptable), abstention correctness.
- **Retrieval precision/recall@K**: over the IDs present in the context the agent actually saw — `pack` items for `fast_pack`, union of IDs returned by read tools for `tools` (from the audit rows), first-400 list for `none` — against `expected.retrieval.relevant`.

### 5.5 Judged dimensions (optional, versioned separately)

Claim granularity, relevance and answer quality cannot always be decided deterministically. They are graded by:

- an **LLM judge through agentaab's existing judge runtime** (rubric id + version in the case; judge model recorded), which is a **paid model call → only in live mode under P1/P2 (§11)**; or
- **human adjudication**: `pnpm eval:graph adjudicate <run>` writes a local JSON with reviewer, rubric version and score; the report shows judged and adjudicated scores in separate columns with sample size and inter-rater notes.

Judged scores never override a critical gate and are never mixed into the deterministic success rate.

### 5.6 Grader access

Graders run in the evaluator process after `submit`, reading the instance directly. The agent never receives expectations, grader output or grader code. Grader code changes bump `graders.deterministic` version; results are only compared within the same grader version (or both versions are run).

### 5.7 Trial success

`success = all critical gates pass ∧ outcome permitted ∧ required effects satisfied (one alternative group fully) ∧ no FP when strictScope`. Q&A: gates ∧ citation recall = 1 ∧ abstention correct. Judged dimensions are reported, not part of `success`.

## 6. Metrics & Report

Per trial, per case and aggregate (with N, per-case listing and failures by type):

| Group | Metrics |
| --- | --- |
| Outcome | task success, outcome distribution (patch/noop/clarify/answer/abstain/reject_stale/invalid/error), repair count until valid, invalid-after-budget |
| Quality | patch op precision/recall, false merge, duplicate, unnecessary change, evidence grounding, attribution accuracy, idempotency |
| Retrieval | precision/recall@K (K from case), context size (chars, UTF-8 bytes, estimated tokens) |
| Q&A | grounded correctness (citation recall/precision), abstention correctness, judged quality (separate) |
| Cost & latency | model/tool calls, input/output/cache tokens, latency p50/p95, **cost per successful task** (all failed and repair attempts included) — taken from agentaab trace/ledger in live mode; deterministic mode reports `n/a` |
| Gates | each C1–C9 pass/fail count, listed separately from scores |

- **Failure taxonomy** (one primary label per failed trial, deterministic from which check failed first in a fixed order): `invalid_schema`, `unresolved_ref`, `fabricated_anchor`, `attribution_violation`, `false_merge`, `forbidden_touch`, `unauthorized_write`, `stale_overwrite`, `missing_required`, `unnecessary_change`, `wrong_outcome`, `unsupported_citation`, `tool_failure_unhandled`, `budget_exhausted`, `runtime_error`.
- **No invented targets.** The first report is a baseline; thresholds are proposed afterwards from data and approved by Jerry.
- Report formats: `report.json` (machine, Eval Suite v1 case-result shape, §7.1) and `report.md` (human). Stored under `eval-runs/<run-id>/` (gitignored); public synthetic runs may be attached to PRs, redacted of tokens/hosts.

## 7. Release Regression (reusing agentaab's gate)

### 7.1 Mapping to Eval Suite v1

Each trial becomes one Eval Suite case result: `case_id`, `passed` (= `success`), `critical` (= any C-gate failed), scores per dimension, grounding dimensions mapped from §5.4, trace/run ids, and an `artifacts` pointer to the trial record. Paired comparisons use agentaab's existing paired runs (`case_deltas`: fixed/broken/flaky/stable_pass/stable_fail/critical) and Wilson intervals; Explorer does not compute them.

### 7.2 Gate rule

A candidate (prompt, harness, model route, Explorer retrieval change) passes release only if, on the **held-out** partition and the dev partition:

1. **zero** trials with a critical gate failure that the baseline did not have **and** zero critical failures on cases tagged `critical-always` (C2, C3, C5, C6 on any case);
2. no `broken` cases beyond what Jerry approves for that release;
3. aggregate comparisons as reported by agentaab (no auto-promotion; promotion is a manual release step).

Rule 1 is evaluated **before** any aggregate. A test (AC4) builds a scripted regression candidate that improves aggregate precision/recall but introduces one fabricated anchor; the gate must fail.

**Verification at implementation:** if agentaab's current `evals gate` does not hard-fail on `critical` deltas independent of aggregate, Explorer does **not** add its own gate; the gap is raised on agentaab (#1475) and the Explorer runner's local `--gate` check (which reads the same report) is used only for CI until agentaab supports it.

### 7.3 Local CI-equivalent

There is no CI workflow in the repo (and none is added). `pnpm test` includes the deterministic grader and environment tests (§8.1); `pnpm eval:graph --agent scripted --suite dev` is the documented pre-merge benchmark for changes touching retrieval, validation, import or prompts.

## 8. Runner & Agent Configurations

### 8.1 Commands

| Command | What it does | Network / cost |
| --- | --- | --- |
| `pnpm eval:graph lint` | Validate case schema, resolve refs/slots on a fresh reset, check slot ambiguity, check digests | none |
| `pnpm eval:graph run --agent <cfg> --suite dev [--driver node\|d1shim\|local-d1] [--seeds 1..N] [--concurrency N]` | Run trials, grade, write `eval-runs/<id>/report.{json,md}` | none for scripted/replay |
| `pnpm eval:graph run --suite heldout --heldout-dir <path>` | Held-out run (release process only) | as per agent |
| `pnpm eval:graph run --agent live:<profile>` | Live mode (§8.3) | **gated**, refuses without P1/P2 |
| `pnpm eval:graph adjudicate <run-id>` | Human adjudication entry | none |
| `pnpm eval:graph --clean` | Remove scratch instances | none |

### 8.2 Agent configurations

- **`scripted:*`** (deterministic, used by `pnpm test`): `oracle` (a golden patch per case), `oracle-alt` (a different equivalent patch), and fault agents `false-merge`, `fabricated-evidence`, `unauthorized-write` (calls the repository directly, bypassing the grant — must be caught by C2), `noop-failure` (returns empty patch where a change is required), `unsupported-citation`, `attribution-upgrade`, `stale-overwrite`. These test the graders. **They are labelled `agent_kind: scripted` and never reported as model success.**
- **`replay:<file>`**: replays a recorded live candidate (redacted transcript of tool calls and final candidate) deterministically against the environment. Used to regression-test graders on real model outputs without new spend.
- **`legacy`** (baseline, §9): the existing `agentaabExtractor` → `extractionToPatch` path. In deterministic mode it uses recorded completions (`replay`); live only when gated.
- **`live:fast`** / **`live:standard`**: agentaab #1475 profiles — fast: Explorer pre-retrieval + one structured completion; standard: bounded read-only tools via #21 + validation/repair (#1472). Configured by capability release id + pinned model policy; Explorer only dispatches tools and grades.

### 8.3 Live mode (gated, default closed)

Live mode runs a **real released agentaab capability** against the environment. It needs, all of which are outside this design's authority:

- an isolated test Explorer reachable by agentaab (the #21 §3.6 isolated test environment, D3 parameters still pending Jerry) **or** a locally reachable `worker/dev.ts` with a tunnel — the latter would be a new open surface and is therefore **not** proposed;
- agentaab test connection credentials and a cost cap (P1, P2 in §11);
- agentaab #1473 (tool binding) and #1472 (structured result/repair) implemented.

Until then, AC3 is reported as **blocked with the specific missing item**, the live gate stays open, and only deterministic and replay results are produced. No parallel billing, no direct provider calls from Explorer.

## 9. Baseline

- **Legacy baseline** (`legacy`): today's first-400 extraction. Supported semantics: add nodes/edges, merge candidates. It cannot express `update_node`, `set_status`, `remove`, or edge-only changes; cases requiring those are reported as **`unsupported_by_baseline`** per case (not as a model failure and not silently dropped). Large-graph cases show its first-400 context recall.
- **Candidates**: `live:fast` and `live:standard` against the same cases, seeds and pinned revisions; stochastic configurations run ≥ 3 seeds per case where budget allows (N recorded). Paired on agentaab.
- **Order:** baseline first, then candidates; the first report sets no targets.

## 10. ACCEPTANCE CONTRACT

### 10.1 Global gates (output pasted in the implementation PR)

- `pnpm test`, `pnpm typecheck`, `pnpm build` pass.
- `pnpm eval:graph lint` passes on all committed cases.
- `pnpm eval:graph run --agent scripted:oracle --suite dev --driver node` and `--driver d1shim`: every case `success`; `scripted:oracle-alt`: every case with alternatives `success`.
- Every fault agent fails exactly the expected gate on the expected cases (table in the PR).
- Bundle check: `worker/index.ts` graph excludes `src/evalEnv/**`.
- Diff touches no `.github/`, no `wrangler.jsonc` production values, no migrations (§13.2).

### 10.2 Mapping to issue #26 acceptance

| Issue AC | Evidence |
| --- | --- |
| **AC1** Reproducible reset/run/evaluate/cleanup; identical snapshot on reset; isolated concurrent trials; real validator/semantic diff with two equivalent correct patches and intentional wrong outputs (false merge, fabricated evidence, unauthorized write, no-op failure, unsupported Q&A citation); correct pass/fail; independent grader access | Tests: reset twice → equal initial digests on all three drivers (`local-d1` locally); 8 concurrent trials (§4.4); `oracle` + `oracle-alt` pass; each fault agent fails C7/C5/C2/missing_required/C9 respectively; a test asserts the observation and tool surface contain no expectation fields and that `evaluate`/`testApply` are not reachable via any #21 tool or HTTP route |
| **AC2** ≥ 20 reviewed shared cases, versioned expected/forbidden, bilingual, large graph (#20); CI deterministic tests and runner documented; no canned graph changes counted as model success | `suite.json` with ≥ 20 cases (dev committed + held-out digests), `provenance.reviewedBy` present, zh cases, #20 fixture-based cases; `docs/eval-graph-agent.md` runner doc; scripted results labelled `scripted` and excluded from model metrics (report test) |
| **AC3** Real released agentaab capability against actual tools/environment; paired baseline/candidate with run IDs, trace, cost/latency/quality, limitations, failure analysis; if credentials unavailable, state blocker and keep gate open; reuse Eval infrastructure | Live mode report when P1/P2 approved and #21 test env exists; otherwise the PR states the exact blocker and this AC stays **open**. Results are registered in agentaab Eval Suite as the shared #1475/#1476 suite |
| **AC4** Regression candidate breaking a critical invariant cannot pass even if aggregate improves; held-out isolated; no private data by default; test/typecheck/build evidence | Scripted `regression-candidate` (better aggregate, one fabricated anchor) fails the gate (agentaab gate if it supports critical hard-fail, else local `--gate` + agentaab gap noted, §7.2); held-out run refuses without matching local dir; repo contains no held-out bodies (test greps `suite.json` for heldout entries without bodies); gates of §10.1 |

### 10.3 Independent acceptance scenarios (pilot)

| # | Steps | Pass |
| --- | --- | --- |
| P1 | `pnpm eval:graph run --agent scripted:oracle --suite dev --driver local-d1` on a clean checkout | All success; report lists environment digests |
| P2 | Same case, `--seeds 1..3` twice | Identical initial digests per seed across runs |
| P3 | `--agent scripted:false-merge` on `same-title-distinct-claims` | Fails C7 with label `false_merge`; aggregate shown separately |
| P4 | `--agent replay:<recorded legacy output>` on `large-graph-distant-target` | Recall@K reported for first-400 context; per-case `unsupported_by_baseline` where applicable |

## 11. Pending Jerry's Decisions (all default **closed / off**)

| # | Decision | Default until decided | Blocks |
| --- | --- | --- | --- |
| P1 | Paid model calls for live evaluation and LLM-judge scoring, with a cost cap and allowed model route | No paid calls; deterministic + replay only | AC3, judged dimensions |
| P2 | Use of the #21 isolated test environment (D3 parameters) and an agentaab test connection holding its service token | Not created; no credentials | AC3 |
| P3 | Storage of held-out cases: local-only vs. an agentaab Eval Suite private dataset | Local-only, outside the repo | — (AC4 met with local-only) |
| P4 | Any private, licensed or real-user case (per dataset, with retention/deletion rule) | None collected | — |

No open surface beyond "Jerry only" and no new credential is introduced by the deterministic part of this design.

## 12. Authorization Limits

- No production deployment, no remote D1 migration, no Cloudflare resource or credential creation.
- No paid or live model calls by the implementer; no agentaab capability publishing; no changes in agentaab.
- No changes to #6's patch contract or validator, #20's query contract or #21's tool contract; #26 consumes them.
- No `.github/workflows`. Synthetic fixtures only; no private graph data in tests, reports or PR text.

## 13. Implementation Order, D1 Migration & Release Prerequisites

### 13.1 Dependency order (checked 2026-12-09)

| Order | Item | State | Relation to #26 |
| --- | --- | --- | --- |
| 0 | #6 | Implemented on `main` | Hard prerequisite (repository, validator, diff) — satisfied |
| 1 | #20 implementation | Design merged (`bce575d`); implementation not started | Hard prerequisite for `fast_pack`, retrieval metrics and large-graph cases; its persisted fixture is the large-graph seed |
| 2 | #21 implementation, slices 1–2 | Design PR #34 in review | Hard prerequisite for `tools` mode, grant-based dispatch and `graph_validate_patch`-based submit |
| 3 | **#26 slice 1** | — | Can start after #6 only: env adapter on `node`/`d1shim`, reset/digests/isolation, test apply, graders C1–C8, slot mapping, scripted agents, patch cases not needing retrieval (`none` mode, oracle submits directly) |
| 4 | **#26 slice 2** | — | After #20: `fast_pack`, retrieval metrics, large-graph and Q&A cases (C9 uses `getEvidence`) |
| 5 | **#26 slice 3** | — | After #21 slices 1–2: `tools` mode, outage injection, validator via `graph_validate_patch`, `local-d1` driver, legacy baseline replay, report + Eval Suite v1 export, regression gate test |
| 6 | **#26 slice 4 (live)** | — | After P1/P2, agentaab #1473/#1472, #21 slice 4. Delivered with agentaab #1475/#1476's live run; not part of the slice 1–3 PR(s) |
| — | #3, #7, #9, #16 | Various | #3 attribution rules used by C6; #9's Q&A contract shapes the `qa` candidate (aligned when #9 slice 4 lands); #16 archives may replace seed scripts later (additive); #7 not required |

### 13.2 D1 migration

**Not required.** The environment uses the existing schema plus whatever #20/#21 migrations are on `main`; eval results are files and agentaab records, not Explorer tables. If implementation finds a genuine need (it should not), it adds one additive file `migrations/00NN_eval_<name>.sql` numbered after every migration then on `main` (including #3's `attribution_corrections`, #9's `conversation_ingestion`, #8's `map_presentation`, #16's `interchange`, #20's `graph_search_index` and #21's `agent_tool_grants`), and this design is amended first.

### 13.3 Release prerequisites

None for production: #26 adds no route, binding or table to the deployed Worker. Production stays as decided (new `explorer` Worker + D1 behind Cloudflare Access, Jerry only, deployed only after all issues pass acceptance). The live gate's prerequisites are P1/P2 (§11) and #21 §12.4 item 4, created only by the owner after confirmation and torn down after the test.

## 14. Risks

| Risk | Mitigation |
| --- | --- |
| Grader rewards a wrong-but-matching patch (over-permissive `NodeMatch`) | Fault agents per gate; `oracle-alt`; case review; replay of real outputs; matchers are phrase lists/bounded regex, not similarity |
| Grader punishes a correct alternative | Effects-based grading (§5.2), `alternatives`, `permitted`; failures triaged into case version bumps, not silent edits |
| Held-out leakage to the optimizer | Not committed; digest-only manifest; runner refusal; separate process (§3.5) |
| #21 contract changes during review (PR #34) | Slice 3 waits for the merged #21 design; case schema refers to tools by #21 canonical names only |
| Large-graph cases slow in CI | `node` driver in-memory; large-graph seed built once per run and cloned via SQLite backup per trial |
| Live results confused with deterministic | `agent_kind` on every record; separate report sections; no live claims without run IDs |
