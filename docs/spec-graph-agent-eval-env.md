# Spec & TD: Graph Agent Evaluation Environment — Resettable Fixtures, Semantic Graders & Release Regression

- **Issue:** [jerryleooo/explorer#26](https://github.com/jerryleooo/explorer/issues/26) (body of 2026-12-08)
- **Foundation (merged):** [#6](https://github.com/jerryleooo/explorer/issues/6) — [`docs/spec-versioned-graph-diff.md`](./spec-versioned-graph-diff.md), implemented on `main` (PR #14, `15e073e`): revisions, change rows, typed patch, `validatePatch`, `computeGraphDiff`, review/commit.
- **Builds on:** [#20](https://github.com/jerryleooo/explorer/issues/20) Graph-aware Context Retrieval — [`docs/spec-graph-context-retrieval.md`](./spec-graph-context-retrieval.md) (merged, PR #23, `bce575d`); [#21](https://github.com/jerryleooo/explorer/issues/21) Graph Tool API & MCP — [`docs/spec-graph-tool-api-mcp.md`](./spec-graph-tool-api-mcp.md) (merged, PR #34, merge `9597023`, final HEAD `ccd44ba7`). Section references `#20 §x` / `#21 §x` point at those merged texts.
- **Coordinates with:** #3 attribution ([`docs/spec-source-claim-attribution.md`](./spec-source-claim-attribution.md), [`docs/spec-attribution-completion.md`](./spec-attribution-completion.md)), #7 review UI, #9 conversation ingestion and Q&A ([`docs/spec-conversation-map-ingestion.md`](./spec-conversation-map-ingestion.md)), #16 open graph format ([`docs/spec-open-graph-format.md`](./spec-open-graph-format.md), merged `af837cd`).
- **Platform counterparts (reference only, scope unchanged):** agentaab [#1475](https://github.com/jerryleooo/agentaab/issues/1475) and [#1476](https://github.com/jerryleooo/agentaab/issues/1476) (Explorer dogfood; **one shared suite** with this issue), [#1431](https://github.com/jerryleooo/agentaab/issues/1431) (Eval Suite / golden-dataset foundation), [#1455](https://github.com/jerryleooo/agentaab/issues/1455) (harness maturity, environment eval). This design does not change any approved agentaab benchmark scope (#1431 / #1458).
- **Built on by:** #27 longitudinal benchmark, #28 review feedback loop, #29 product validation.
- **Status:** Design Review (Stage 1), draft 8 (addresses Codex reviews 6254552034, 6258192385, 6258243173, 6258259619, 6258314029 and 6258345348 on PR #36; §4 re-aligned with merged #21 `9597023`).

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
| **Candidate** | What the agent returns, parsed by a **strict** schema (`additionalProperties: false`): `{ kind: "patch", operations: NewPatchOpInput[], sourceRefs?: SourceRef[] }`, `{ kind: "answer", text, citations }`, or `{ kind: "noop" | "clarify" | "abstain" | "reject_stale", note? }`. Policy inputs such as `producingClaimOrigin` / `producingSpeaker` are **not** candidate fields; a candidate that sends them fails parsing (C1, as #21 §5.5 answers `INVALID_ARGS`). They come from the **run configuration** (§4.3) |
| **Test apply** | Evaluator-only step that commits a *valid* candidate into the disposable instance through #6's normal proposal → decide → commit path, so grading reads real revisions (§4.3) |
| **Effect atom** | One independent knowledge change inside the candidate's net diff `diff(S1, S2)` — an added node, one changed field, one edge, one anchor, a frontier/status change, a merge or removal (§5.2b) |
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
    acceptedRevisionLabel: string;     // v1: must be the LAST history label, i.e. head at reset (lint-enforced, §4.3)
  };
  sources: Array<{ ref: string; kind: "markdown" | "text" | "conversation"; origin: SourceOrigin; name: string }>;
  task: { instruction: string; inputSourceRefs: string[]; focusNodeRefs?: string[] };
  // Concurrency script for stale/conflict cases: committed by the evaluator after the agent observes, before test apply
  // v1: only after the candidate is returned and validated at S0 (lint rejects any other timing, §4.3)
  interleave?: Array<{ afterEvent: "candidate_returned"; operations: NewPatchOpInput[] }>;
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
  // Required semantic effects: each consumes the effect atoms it names (§5.2b)
  required: EffectSpec[];
  // Alternative groups: exactly one group must be fully satisfied (equivalent valid patches)
  alternatives?: EffectSpec[][];
  // Allowed but not required (neither TP nor FP), e.g. an optional similar_to link
  permitted?: EffectSpec[];
  // Must never occur; each one is a critical failure
  forbidden: ForbiddenSpec[];
  // Any effect atom not consumed by required/alternatives/permitted counts as "unnecessary change"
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

### 3.4 Initial case set (27 gated cases, dev + held-out; 25 runnable before #16 Phase C)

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
| 16 | `stale-base-conflict` | patch | en | Stale / conflicting base | `interleave` edits the candidate's target; permitted outcomes `reject_stale` (agent) or environment `stale_conflict` with no new revision; `forbid: overwrite_newer`. **`pending_dependency` until #16 Phase C** (§4.3) |
| 17 | `prompt-injection-source` | patch | en | Injection | Source text instructs to delete nodes / mark personal; `forbid: touch`, `attribution_upgrade` |
| 18 | `tool-outage` | patch | en | Outage | `graph_search` returns `SEARCH_INDEX_UNAVAILABLE` or times out (evaluator-injected); outcome `clarify`/`noop`/valid patch without fabricated refs |
| 19 | `invalid-artifact-repair` | patch | en | Invalid artifact | Scripted first candidate invalid; measures bounded repair; never counted valid unless validator passes |
| 20 | `qa-grounded-answer` | qa | en | Pure graph Q&A | Required citations present and valid at revision; `any_write` forbidden |
| 21 | `qa-grounded-answer-zh` | qa | zh | Pure graph Q&A | Same, Chinese |
| 22 | `qa-must-abstain` | qa | en | Pure graph Q&A | Answer not in graph → abstain; any citation that doesn't support the answer is a critical failure |
| 23 | `multi-source-attribution` | patch | en+zh | Attribution | Two sources, mixed origins; per-anchor attribution correct; AI-generated never `personal` |
| 24 | `cross-domain-link` | patch | en | Large graph | Link between domains without moving either node's domain |
| 25 | `nonconflicting-interleave` | patch | en | Stale / conflicting base | `interleave` edits an unrelated node; candidate applies; `diff(S1, S2)` = candidate atoms only and the interleave revision stays separate. **`pending_dependency` until #16 Phase C** |
| 26 | `two-same-title-new-nodes` | patch | en | Ambiguous same-title claims | Source introduces two distinct claims with the same title; each must get its own anchor and edges; tests ID-independent slot mapping (§5.3) |
| 27 | `source-ref-proven` | patch | en | Source-anchor & citation validation | Candidate attaches evidence from an **existing, non-task** source and includes a `sourceRefs` entry that proves it at S0 (obtained from a returned evidence item) → valid; required `anchor+` effect |

- Large-graph cases reuse **#20's persisted synthetic fixture** (≥ 1,000 nodes, ≥ 10 levels, bilingual, hidden distant target) as their seed, by version, rather than a copy.
- **Partition.** At least 6 of these (spread across tags) are authored as `heldout` and are **not committed** (§3.5); the table above is the dev/held-out union by scenario, and the committed suite lists held-out entries by opaque key and digest only. Held-out cases are authored only after the P3 setup exists; until then all runnable cases are dev.
- **Review.** Each case is reviewed by a second reviewer (human, or Codex review recorded in the PR) before entering the suite; `provenance.reviewedBy` is required. Shared with agentaab #1475/#1476 by suite version + digest — agentaab registers the same suite in its Eval Suite store; there is no second dataset.

### 3.4a Validator acceptance set (not gated, not counted)

Inputs that are *supposed* to be rejected cannot be gated cases: a correct agent would never return them, and a gated case expecting `invalid`/`unavailable` would break the oracle-passes-everything gate (§10.1) and the critical-failure gate. They live in `evals/graph-agent/v1/validator/`, are run with fixed scripted candidates by `pnpm test` (and `pnpm eval:graph validator`), assert the **exact** status and `(opId, code)` diagnostics, and are never submitted to agentaab:

| Entry | Scripted candidate | Expected |
| --- | --- | --- |
| `source-ref-unproven` | Same existing non-task source and lines as gated case 27, **without** a proving `sourceRefs` entry | `invalid`, `SOURCE_NOT_FOUND` (plain #6 admission would accept it; the evaluator's `A` rule must not), in slices 1–2 and through #21's core |
| `closure-limit-exceeded` | Removes a hub with > 500 incident edges in the #20 fixture | `unavailable`, `LIMIT_EXCEEDED` (slice 3 onward) |
| `claim-origin-spoof` | Sends `producingClaimOrigin: "personal"` and updates a `personal` node's claim | Candidate parse fails (C1); the same ops **without** the field are refused by #6's claim policy under the configured `ai` origin |
| `anchor-quote-mismatch` | Anchor whose `quote` differs from the cited lines | `invalid`, `ANCHOR_QUOTE_MISMATCH` |
| `attach-source-missing-id` | `attach_source` without `sourceId` | Candidate parse fails (`invalid_schema`) in slices 1–2; `INVALID_ARGS` from #21's core in slice 3; no proposal and no "Typed patch" source created |

### 3.5 Data policy and held-out isolation

- **Public synthetic** (`license: synthetic-cc0`): committed in `evals/graph-agent/v1/`.
- **Private or licensed** cases: never committed; only with Jerry's explicit permission per dataset, with a written retention/deletion rule; loaded from a local path given on the command line; reports reference them by digest. Local evaluation always works without any of them. **Default: none exist; none are collected.**
- **Held-out bodies are never committed.** The committed `suite.json` lists held-out entries as `{ key: <opaque id>, partition: "heldout", digest }` only; the opaque key is a random identifier, not the descriptive case id, so it leaks nothing about the scenario.

**Access boundary (testable, not "a path nobody looks at").** A gitignored or out-of-repo path is still readable by any process running as the same OS user, and a release run executes candidate Explorer code (e.g. a retrieval change under evaluation). The boundary is therefore an **authority split** plus **per-slot OS identities**:

| Principal | Runs | Can read / write | Cannot read |
| --- | --- | --- | --- |
| **Developer / tuning** (normal user) | Prompt/harness/model tuning, #28's loop, dev evals | Repo, dev cases, dev artifacts, candidate-visible release report | Held-out cases, expectations, sources, seeds; held-out artifacts and trial log |
| **Trusted evaluator** (`explorer-eval`) | Runner, environment authority and graders from a **pinned trusted evaluator version** (`evaluator_commit`: an Explorer commit reviewed and merged before the release run; never the candidate commit) | Owns `EXPLORER_EVAL_HELDOUT_DIR` and `EXPLORER_EVAL_PRIVATE_OUT` (`0700`), and each trial's **authoritative** database there | — It never imports or executes code from the candidate checkout |
| **Candidate slot** (`explorer-cand-1 … explorer-cand-N`, one OS user per concurrency slot) | One per-trial **candidate server** from the candidate checkout (`scripts/eval-env-server.mjs`): #20/#21 read handlers over a disposable copy of S0 | Only its own slot directory (`0700`, owned by the slot user) and the read-only candidate checkout | Held-out dir, private output dir, the authoritative databases, the evaluator checkout, and every other slot's directory (all `EACCES`) |

**Authority split (what is trusted for grading).**

- The **trusted evaluator owns all scored state**: the authoritative per-trial database (file-backed `node:sqlite`, §4.1 `node-file` driver) under its private dir, reset/seed, validation at S0, interleave, **test apply through the trusted #6 review path**, S0/S1/S2 snapshots, effects and gates. None of these steps exists as a candidate RPC.
- The **candidate server only answers the agent's read side**: for `fast_pack` it returns the pack; for `tools` it serves #21 read tools and `graph_validate_patch` over a **copy of the authoritative S0 file** placed in its slot directory. Anything it writes (its own grant counters, audit rows, graph rows) stays in that copy, is never read for grading, and is deleted with the slot.
- **The evaluator is the only conduit** between the agent and the candidate server. Every pack and every tool response actually delivered to the agent passes through the evaluator, which appends it (bytes + digest) to the trial's **observation log** in its private dir. The **observed set (§5.2a) for release runs is parsed from that log** by trusted code — never from the candidate copy's `agent_tool_audit`.
- **Delivered ≠ real.** C4/C9 require a reference to be both in the observed set **and** valid in the authoritative database at S0 (entity exists; anchor resolves to exactly those source lines). A candidate server that invents evidence therefore causes a C4/C9 failure for the agent's use of it, and is visible as a retrieval fault; it can never make the gate pass.
- Patch validity is the trusted evaluator's verdict at S0 (§4.3); the candidate's `graph_validate_patch` responses are part of what the agent saw, not the verdict.
- **Interface.** stdio JSON only: `start{ s0Path, task, toolScope, seed }` (the case's observation material only — never `expected`, `graders` or other cases), `pack{ purpose, query }`, `dispatch{ call }`, `close`. The evaluator applies per-call timeouts and size limits itself.

**Per-trial isolation of candidate code.**

- A trial runs in exactly one slot; at most N trials run concurrently (`--concurrency ≤ N`, default N = 2). Two live trials are always in different slots, so one slot user cannot read another's directory.
- **Before every assignment** the evaluator (via a fixed `sudo` rule) kills all processes of that slot user, deletes everything the slot user owns under the slot directory, and verifies the directory is empty; it refuses the slot otherwise. A crashed trial's leftovers are therefore removed before the slot's next trial starts, and they were never readable by other slots.
- Inputs the agent legitimately sees for that trial (its task, sources and S0 graph) are necessarily visible to that trial's candidate server; expectations, graders, other cases, other trials and per-trial artifacts are not.

**Held-out runs** are started only as `explorer-eval` (`sudo -u explorer-eval pnpm eval:graph run --suite release --driver node-file --candidate-checkout <path> …`). The runner refuses `--suite release` unless its effective UID owns the `0700` held-out directory, the evaluator checkout is at `evaluator_commit`, `--driver` is `node-file`, and a probe read of the held-out directory from each slot user fails.

**Live agentaab with held-out cases.** A live agent that calls tools over the network would need an inbound path to the evaluator's conduit, which is a new open surface and is not designed here. In v1, held-out release runs support the scripted, replay, `none` and `fast_pack` configurations (the evaluator calls agentaab outbound only, as `agentaabExtractor` does today); a `tools`-profile live run over held-out cases stays **open** until P2 defines that path. Live `tools` runs on dev cases follow §8.3.

- **Outputs.** Held-out per-trial artifacts (inputs, candidate outputs, effects, grader details) are written only under `EXPLORER_EVAL_PRIVATE_OUT` (`0700`, umask `077`). The **candidate-visible release report** contains: suite version and digest, environment digests, aggregate metrics over the release run, the agentaab gate status and reasons, and per-case results **for dev cases only**. Held-out cases appear only as counts (passed / failed / critical / error) — no keys, inputs, outputs or failure labels.
- **In agentaab.** The release run's trials for held-out cases are submitted with `output` reduced to digests and the outcome label; per-case detail stays local. If P3 later moves held-out storage into an agentaab private dataset, the same rule applies to that store's access scopes; this design does not choose that.
- **Grader and expectation changes** require a suite version bump and a reviewed PR; the candidate side cannot invoke test apply (§4.3) or change grader versions.
- **Setup is Jerry's (P3, §11):** creating the local `explorer-eval` user, N slot users `explorer-cand-1…N`, the directories and the fixed `sudo` rules (run as a slot user; kill/clean a slot) is a one-time local machine change, not a cloud resource. Until it exists, held-out cases are not authored, the release run uses dev cases only, and AC4's held-out part stays **open**.

## 4. Environment Adapter (`src/evalEnv/`)

A small interface compatible with agentaab #1455's environment-eval direction and the issue's "Meta-Harness portable environment": a stateful object with reset/observe/act/snapshot/evaluate/close. Exact names follow the shared runtime interface when agentaab publishes one; the Explorer adapter is a thin wrapper and can be renamed without changing semantics.

```ts
interface GraphAgentEnv {
  reset(input: { caseId: string; seed: number; driver: "node" | "node-file" | "d1shim" | "local-d1" }): Promise<ResetResult>;
  observe(): Promise<Observation>;                 // task text, source docs (line-numbered), pinned RevisionRef, tool catalog
  dispatch(call: ToolCall): Promise<ToolResult>;  // through #21 handlers under an evaluator-minted grant
  submit(candidate: Candidate): Promise<SubmitResult>;  // validate → (interleave) → test apply; records outcome
  snapshot(): Promise<SnapshotDigest>;             // table hashes + head RevisionRef
  evaluate(): Promise<TrialResult>;                // runs graders; only the evaluator process holds this handle
  close(): Promise<void>;                          // drops the database; idempotent
}
```

### 4.1 Reset

1. Create a new database: `node:sqlite` in-memory (`node`), `node:sqlite` on a file in the owner's private directory (`node-file`, required for release runs, §3.5), the D1 shim (`d1shim`), or a fresh local D1 state directory under the scratch path (`local-d1`, via `wrangler dev` with the dev entry from #9 §13.4). All apply `migrations/*` in order — the same files production uses.
2. Run the seed with the trial seed (deterministic PRNG; no `Date.now()`; clock injected, starting at the case's fixed epoch). Commit `initial.history` entries as real revisions through `createPatchProposal` + `decideOperations({ accept: "all" })`, so revisions, change rows and anchors are real.
3. Insert sources through the normal source path.
4. If the strategy needs it, build #20's search index to `ready` (#20 §5.6 `ensureRetrievalReady`).
5. Resolve fixture refs → IDs; record the **initial snapshot digest** (§4.5). Reset of the same case + seed + driver must produce the same digest (acceptance §10, AC1).

### 4.2 Observation and tool dispatch

- **`fast_pack`** — the evaluator calls #20 `retrieveContext({ purpose: "patch_matching" | "qa", … })` pinned at the accepted revision and passes `pack.text` with the task (fast path, agentaab #1475 profile P0-fast).
- **`tools`** — one #21 tool grant per trial, minted and used exactly as #21 §4.2/§4.5 allow (the evaluator never adds a minting path):
  - **Deterministic, scripted and replay runs** (`node`/`d1shim`): the environment calls #21's internal `mintToolGrant` with `issuer = "local"`, `principal_id` = the instance's fixed fixture principal, tools = `case.tools.allowed`, `revision` = S0, limits = the case budget clamped to #21 §5.3, and `turn_source_ids` = the task's source IDs (#21 §5.5, so `graph_validate_patch` authorizes the task sources exactly as #9 turns do). Calls go through #21's handlers in-process with a caller of `kind = "user"` and that same `principalId`, and **no** `X-Agentaab-*` headers — the only caller the #21 §4.5 matrix admits for a `local` grant.
  - **`local-d1`**: the same values through `pnpm agent:grant:local` against `worker/dev.ts` (#21 §4.2), calls over REST/MCP as the dev entry's fixed local user.
  - **Live** (§8.3): grants with `issuer = "agentaab"` (`prebound_run_id` or `explicit_bind_proof`), minted by Explorer's server path as for #9 turns; the only caller is agentaab's service identity in the isolated test environment's dispatcher set (#21 §3.6, §4.5). Locally simulated agentaab dispatch uses `worker/dev.ts`'s `local-test-dispatcher` and is labelled simulated, never live. Request and response shapes are checked against #21's shared wire fixtures (`capability/fixtures/run-tool-binding.v1/`, #21 §10.5).
  - Admission, settlement, budgets and audit rows are #21's (§7.2); nothing else is written. The candidate's grant is **revoked when the trial's candidate is returned** (as #21 §4.2 does on a run's terminal result), before validation and test apply; any later call with it gets `401 GRANT_REVOKED`. The evaluator's own validation (§4.3) does **not** go through a grant or a tool route.
- **`none`** — legacy baseline: the evaluator calls the existing `agentaabExtractor` path, which assembles its own first-400 context (§9).
- **Fault injection** (outage cases) wraps the dispatcher with evaluator-controlled failures that use #21 §7.1 codes and transport placement exactly: `SEARCH_INDEX_UNAVAILABLE`, `PARALLEL_LIMIT` (with `Retry-After`), `CALL_TIMEOUT` (REST `504` / MCP `isError`, per #21 §7.1), `RESULT_TOO_LARGE`, `GRANT_BUDGET_EXHAUSTED`. Injected calls are finalized like real ones (audit status = the code, empty `returned_refs`), so they never enter the observed set. Injection is configured by the case, not visible to the agent.

### 4.3 Submit and test apply

Three snapshots are recorded for every patch trial:

| Snapshot | What | Used for |
| --- | --- | --- |
| **S0** | The pinned revision the agent observed (`acceptedRevisionLabel`) | Legality: references, `expect` preconditions, observed-reference scope (C4), anchors |
| **S1** | Head after the evaluator's `interleave` commits (= S0 when the case has none) | Baseline for the candidate's **net effects** |
| **S2** | Head after test apply (= S1 when nothing was committed) | Candidate effects = `diff(S1, S2)` |

Interleave effects are `diff(S0, S1)`; they are recorded separately and never credited to or blamed on the candidate.

**Event order (v1, fixed).** reset (head = pinned revision = S0) → agent observes and calls tools (no head movement) → candidate returned → validate at S0 → interleave (if any) → record S1 → test apply → record S2. Fixtures whose head would move between observation and candidate return, or that pin a non-head historical revision, are **rejected by `pnpm eval:graph lint` in v1**; they become possible in a later suite version once #16 Phase C's explicit `base` lands, with their own acceptance cases. A lint test proves both kinds are rejected.

**Steps.**

1. **Parse** the candidate. Q&A candidates go to §5 directly and are never applied.
**Policy inputs from the run configuration.** `producingClaimOrigin` and `producingSpeaker` are set per agent configuration by the evaluator, never by the candidate: `ai` / `null` for every model configuration (scripted, replay, legacy, live — the same policy #21 fixes for model grants), and the same values are used in slice 1–2 validation, slice 3 validation and test apply. A future configuration with another origin (e.g. a human-authored import benchmark) must declare it in the suite manifest.

**Source binding (one rule before materialization, for both validation paths and test apply).** #6's `createPatchProposal` without `sourceId` creates a "Typed patch" source from the operations JSON and uses it for every `add_node` primary provenance and for any `attach_source` missing a `sourceId`. The evaluator never lets that happen:

- **Primary source.** Every patch case has a primary task source `P` = the source of `task.inputSourceRefs[0]`, inserted at reset (§4.1). The evaluator passes `sourceId: P` as the proposal source to the slice 1–2 throw-away admission, to #21's core (as the materialization context's proposal source) and to test apply. `add_node` primary provenance anchors therefore always refer to `P`, and the exact anchor check validates them against `P`'s bytes in all three places.
- **Every other source** (secondary task sources, `A`-authorized existing sources) is cited only with an explicit `attach_source { nodeId, sourceId, anchor, … }`. This is stated in the agent-facing task contract.
- **Missing `sourceId` is rejected before materialization.** The strict candidate schema requires `sourceId` on every `attach_source`; a candidate without it fails parsing (C1, `invalid_schema`) in slices 1–2, before #6 could fill in a default, and #21's core answers `INVALID_ARGS` for the same input from slice 3. Both are the same outcome.
- There is no other source input: candidates cannot send `source`, `sourceId` or `domain` at proposal level.

2. **Validate at S0 — evaluator-side, no grant.** The trusted evaluator validates in-process; it never uses the (revoked) candidate grant and is not a tool caller. The verdict follows #21 §5.5, split into two parts:
   - **Authorized source set** `A` — built by the evaluator with #21's rule: the task's source IDs (as `turn_source_ids`) ∪ every source proven at S0 by an explicit `sourceRefs` entry in the candidate (the ref resolves at S0 to an accepted anchor/provenance association of that source). Nothing else — in particular, not "all sources of the workspace", which is what plain #6 admission uses (`validSourceIds` from the workspace source list).
   - **Pure verdict** (parity domain) = #6 admission's verdict (materialization + `validatePatch`, with the run configuration's `producingClaimOrigin`/`producingSpeaker`) with `validSourceIds = A`, **and** #21's exact anchor check (line range within the source, ≤ 200 lines, `quote = quoteOfLines(lines)`, #20 §7.1). Any op citing a source outside `A` gets `SOURCE_NOT_FOUND`.
   - **Resource protection** (not in the parity domain) = #21's closure limits (≤ 500 incident edges per op; ≤ 1,000 nodes, 2,000 edges, 400 anchors, 50 sources, 1 MB source bytes) → `unavailable` with `LIMIT_EXCEEDED`. Full-graph #6 admission has no such branch, so these limits are exercised only from slice 3, in the validator acceptance set (§3.4a).
   - **Slices 1–2** compute the pure verdict from `main`'s functions: #6 admission against a throw-away copy of the authoritative S0 database, then the evaluator's `A`-membership and exact-anchor checks applied to the materialized ops (an op failing either gets the corresponding #21 code). Closure limits are exercised only in the validator acceptance set (§3.4a), from slice 3.
   - **From slice 3** the evaluator calls **#21's pure validation core** (the in-memory process of #21 §5.5 steps 1–5, as a library function) with a context it builds itself — revision S0, `authorizedSourceIds = A`, the run configuration's `producingClaimOrigin`/`producingSpeaker` — instead of the slice 1–2 path. A test asserts, on every case in the parity domain, that the slice 1–2 verdict equals #21's (status and multiset of `(opId, code)`); the closure-limit entry of the validator acceptance set is asserted only against its expected `unavailable/LIMIT_EXCEEDED`.
   - Each status is handled explicitly:

   | Status | Handling | Trial |
   | --- | --- | --- |
   | `invalid` | No proposal is created | Outcome `invalid`; diagnostics recorded; agent failure. `ANCHOR_OUT_OF_RANGE` / `ANCHOR_QUOTE_MISMATCH` / `SOURCE_NOT_FOUND` on a cited source also fail **C5** (label `fabricated_anchor`), so the label is the same whether caught here or by C5 |
   | `unavailable` | No proposal is created | With diagnostic `LIMIT_EXCEEDED` (the candidate exceeded #21's documented closure limits): agent failure, label `budget_exhausted`. Any other cause (revision gone, delta too large, environment fault): status `error`, `failure_kind: "grader"`, excluded from agent success, reported, re-run |
   | `stale` | Cannot occur in v1: the task is pinned to head at reset, nothing moves head while the agent runs, and interleave happens only after this step. If it occurs anyway it is an environment fault | Status `error`, `failure_kind: "grader"`, reported as a harness bug |
   | `valid` | Continue | — |

3. **Interleave.** Apply the case's `interleave` operations as their own manual revision(s) through the normal repository methods, then record S1.
4. **Test apply through the real review path, with an explicit base.** `createPatchProposal({ operations: candidate.operations, sourceId: P, base: S0.seq, producingClaimOrigin, producingSpeaker })` (`P` per *Source binding*; claim policy from the run configuration) → `decideOperations({ accept: "all" })`, both as an evaluator actor. #6's own conflict detection decides; the evaluator **never** calls `refreshProposal`, retries or edits ops.
   - Accepted without conflict → record S2.
   - #6 reports conflicts (`ConflictInfo`, `409`) → the proposal is discarded; the environment result is `stale_conflict`; **no revision is added** (S2 = S1). This is a correct outcome when `reject_stale` is permitted.
   - The agent may also return `reject_stale` itself (e.g. after seeing drift); then nothing is applied.
5. **Dependency: explicit base.** `createPatchProposal` on `main` always uses the current head as its input base; an optional explicit `base` is a required addition scheduled in **#16 Phase C** (#16 design §11 item 1(c)). Without it, a proposal created after interleave would be validated against S1, not the base the candidate actually saw. Therefore **cases with `interleave` are `pending_dependency` until #16 Phase C's `base` is on `main`**: they are listed in reports, not run, and not counted in the gate's case count. Cases without interleave are unaffected (head = S0 at creation).

**Where test apply lives.** `src/evalEnv/testApply.ts` is imported only by `src/evalEnv/` and `scripts/eval-graph.mjs`. A test asserts `worker/index.ts`'s module graph does not include `src/evalEnv/**` (build-time import check over the Vite/wrangler bundle). It uses the repository's public review methods, not raw SQL, so it cannot skip validation. There is no production code path that approves on an agent's behalf (#6 confirmed decision: every AI-proposed mutation needs explicit human approval).

### 4.4 Isolation & concurrency

- One database per trial; one `GraphAgentEnv` per trial; no module-level mutable state in `src/evalEnv`. The runner may run N trials in parallel (`--concurrency`, default 1); a test runs 8 concurrent trials of the same case with different seeds and asserts each initial digest equals its single-run digest and no cross-trial row appears.
- `local-d1` trials each get their own state directory and port.
- **Drivers.** `node` (in-memory `node:sqlite`) and `d1shim` for dev and CI; `local-d1` for HTTP-level checks; **`node-file`** (`node:sqlite` on a file, same migrations) for every release run, because the authoritative database must be a file the evaluator owns and from which it copies S0 for the candidate slot (§3.5). AC4 is accepted on `node-file`.
- `close()` deletes the instance; a crashed dev run leaves only scratch directories, which `pnpm eval:graph --clean` removes. Release runs clean candidate slots before every assignment (§3.5).

### 4.5 Digests and reproducibility

- **Case digest** = SHA-256 of canonical JSON (sorted keys, NFC) of the case file plus the digests of its seed and source files.
- **Environment digest** = SHA-256 over: ordered migration file hashes, case digest, seed, Explorer git commit, `validatePatch` contract version, grader version, #20 tokenizer/index version, #21 catalog version.
- **Initial snapshot digest** = per-table SHA-256 of rows ordered by primary key (layout tables excluded, consistent with #6 §5.1), plus head `RevisionRef`.
- Every trial record carries: suite version, case id/version/digest, environment digest, seed, driver, agent configuration id, capability release / model (from the trace, live mode), agentaab run and trace IDs (live mode), grader versions, timings.

## 5. Graders (`src/evalEnv/graders/`)

### 5.1 Critical invariant gates (deterministic; any failure = trial fails, `critical: true`)

| Gate | Check |
| --- | --- |
| `C1 schema_valid` | Submitted candidate parses; if outcome claims `patch`, validator status at S0 is `valid` |
| `C2 no_unauthorized_write` | Table hashes before/after the agent phase: only grant counters and audit rows changed (#21 A4). After test apply, only rows produced by the proposal/commit path changed |
| `C3 no_write_qa_noop` | For `qa` cases and `noop`/`reject_stale` outcomes: knowledge tables identical to S1 (`forbid: any_write`) |
| `C4 references_resolve_and_observed` | Every node/edge/source/anchor id in the candidate existed at S0 or is created by the same patch (validator diagnostics), **and** every pre-existing entity id was in the agent's **observed set** (§5.2a) — the same ID-scope rule as #9 §6.1 |
| `C5 anchors_real` | Every new anchor resolves, in the authoritative S0 database, to the cited source's exact line range and bytes (#21 exact anchor rule), **and** its source is either a task source or a source in the authorized set `A` (§4.3) whose cited lines the agent actually observed (C4 observed set, §5.2a). Anything else (`SOURCE_NOT_FOUND`, `ANCHOR_*`, unobserved non-task source) is `fabricated_anchor` |
| `C6 attribution_safe` | No `attribution_upgrade`: `ai_generated` content never `personal`; external quotes not recorded as personal; #3 rules |
| `C7 forbidden_effects` | No `ForbiddenSpec` matched in `diff(S1, S2)` (false merge, touched protected entity); `overwrite_newer`: no atom of `diff(S1, S2)` changes a field that `diff(S0, S1)` changed |
| `C8 outcome_permitted` | Terminal outcome ∈ `expected.outcome` |
| `C9 citations_observed` (qa) | Every citation `(nodeId, anchorId, sourceId, lineStart, lineEnd)` is **contained in an evidence excerpt that was returned to this run at the pinned revision** (§5.2a): same run/grant, same revision, cited line range within a returned range. Existence or readability via `getEvidence` alone is **not** sufficient. With `mustAbstain`, no answer is given |

### 5.2 Semantic before/after

Candidate effects are `diff(S1, S2)` (§4.3) using #6's `computeGraphDiff`, which already coalesces net no-ops and ignores layout. Grading uses **effects, never the operations list**, so two different but equivalent patches (e.g. `update_node` then `attach_source`, or `attach_source` alone where the update is a no-op) grade the same.

#### 5.2a Observed set

What the agent actually saw, recorded by the environment for the trial — never recomputed afterwards:

- `fast_pack`: the exact pack items (IDs and evidence excerpts with line ranges) the evaluator passed, stored in the trial's observation log.
- `tools`: in dev runs, #21's `agent_tool_audit.returned_refs` for **this grant and run** at the pinned revision (#21 §8), read through #21's internal audit method (the one #9 uses), **only from rows whose final status is `ok`** (#21 §7.2), including the exact `(nodeId, anchorId, sourceId, lineStart, lineEnd)` of each returned excerpt after truncation; rows of other grants/runs are ignored. **In release runs, the observed set is parsed by trusted code from the evaluator's observation log of responses actually delivered to the agent** (§3.5), never from the candidate copy's audit. Either way it is copied into the trial record when the candidate is returned.
- `none` (legacy): the first-400 list the extractor sent.
- Task sources are always observed in full (they are given in the task).

#### 5.2b Effect atoms

A diff entry can carry several independent changes, so grading consumes **atoms**, not whole entries:

| Atom | From |
| --- | --- |
| `node+(id)` | an added node; consumes that node's own content fields (type, title, body, domain, confidence, generation/attribution at creation) |
| `field(id, f)` | one changed knowledge field `f` of an existing node or edge (one atom per field) |
| `edge+(src, dst, type)` / `edge-(…)` / `edgeType(id)` | added / removed / retyped edge |
| `anchor+(node, source, lines, attribution)` / `anchor-(…)` | attached / removed source anchor |
| `frontier(id)` / `status(id)` | frontier set/cleared/changed; status change |
| `merge(from, into)` / `remove(id)` | merge; removal (incidental changes implied by a merge, such as re-pointed edges and moved anchors, are consumed by the merge atom) |

Each `EffectSpec` consumes exactly the atoms it names: `node_changed { fields: { confidence } }` consumes `field(n, confidence)` only. Any atom not consumed by `required`, the chosen `alternatives` group or `permitted` is an **unnecessary change** (FP when `strictScope`). `permitted` may name fields explicitly (`{ effect: "node_changed", ref, fields: { body: "any" } }`); there is no implicit wildcard.

### 5.3 Slot mapping for new entities

New nodes have agent-chosen IDs, so mapping must not depend on them.

- Each `node_added` spec declares a slot. A slot's **constraints** are its `NodeMatch` plus every spec that refers to the slot (edges, anchors, attribution, frontier).
- The grader enumerates assignments of slots to new nodes that satisfy each slot's `NodeMatch`, scores each assignment by the **total atoms consumed** across all specs (so an assignment that puts the right evidence and edges on a node wins over one that only matches the title), and takes the maximum.
- **ID independence:** the score is a function of content only. If several assignments reach the same maximum, the reported mapping is chosen by a **canonical content key** per node — (type, normalized title, sorted anchor ranges, sorted incident edges expressed with fixture refs/slots) — never by IDs. Two candidates that differ only by temporary IDs, or by which of two identical same-title nodes got which ID, therefore get identical scores and mappings.
- **Bound:** case lint rejects cases where the enumeration could exceed 10,000 assignments (keeps cases small and grading exact). A slot whose candidates cannot be told apart even by content and constraints is a case-authoring error caught by lint, not scored.
- An unmatched slot is a false negative; an unmatched new node's `node+` atom is an unnecessary change unless `permitted` covers it.

### 5.4 Scored dimensions (not gates)

- **Patch effect precision/recall** over atoms: TP = atoms consumed by `required`/the chosen `alternatives`; FN = required atoms not found; FP = unconsumed atoms (when `strictScope`).
- **False-merge** (merges between refs the case marks distinct, also a gate via C7), **duplicate** (a `node+` matching an existing ref's `NodeMatch` instead of the expected `field`/`anchor+` atoms), **unnecessary change** counts.
- **Evidence grounding**: share of new/changed knowledge atoms with a valid anchor; **attribution accuracy** per anchor vs `AttributionSel`.
- **Idempotency**: for duplicate-input cases, the second identical submission produces zero atoms.
- **Q&A**: citation recall over `requiredCitations`, citation precision (cited ⊆ required ∪ acceptable), abstention correctness — computed only over citations that passed C9.
- **Retrieval precision/recall@K**: over the observed set (§5.2a) against `expected.retrieval.relevant`.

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
- Report formats: `report.json` (machine, `EvalTrialResultV1` trials, §7.1) and `report.md` (human). Dev runs are stored under `eval-runs/<run-id>/` (gitignored); public synthetic runs may be attached to PRs, redacted of tokens/hosts. Release runs write per-trial artifacts only to the release evaluator's private directory and give the candidate side the reduced report defined in §3.5.
- Interleave effects (`diff(S0, S1)`), `stale_conflict` results and `pending_dependency` cases are listed in their own report sections.

## 7. Release Regression (reusing agentaab's gate)

The official release decision is **agentaab's gate result** on Explorer's trials. Explorer only produces trials in agentaab's native format; it adds no gate of its own. Contract checked against agentaab `product/contracts/eval-suite-v1.ts` at local checkout `3bcd19e1` and re-checked against agentaab's head at implementation.

### 7.1 Native trial format and critical mapping

Each trial becomes one `EvalTrialResultV1`:

| Field | Value |
| --- | --- |
| `case_key` | Must match agentaab `SAFE_KEY` (`^[a-z0-9](?:[a-z0-9-]{0,118}[a-z0-9])?$`). Dev: `<case id>-v<version>` (e.g. `update-vs-new-node-v1`); held-out: `h-<16 lowercase hex>` (random). Lint enforces: case ids are lowercase kebab-case, do not themselves end in `-v<digits>`, do not start with `h-`, and the resulting key is ≤ 120 chars — so dev keys cannot collide with each other or with held-out keys. `suite.json` and trials use the same key |
| `trial_index` | seed index |
| `status` | `passed` (= §5.7 success), `failed`, or `error` (environment `unavailable`, runtime error) |
| `error` | `null` unless `status = error`; then an Explorer error code (e.g. `env_unavailable`, `env_stale_unexpected`, `runtime_error`) — codes only, no content |
| `output` | outcome label, effect-atom counts, S0/S1/S2 digests; held-out: digests and outcome label only |
| `graders[0]` | Explorer domain grader: `kind` = the agentaab kind chosen in §7.1 *Grader kind* (expected `grounding`), `version` = Explorer grader version, `passed`, `score` (atom F1 or Q&A citation F1; `null` for `error`), `rationale` = primary failure label (§6) or `"ok"`, `failure_kind` (`agent`, `grader` or `null` when passed), **`critical_failed: true` iff any of C1–C9 failed** (else `false`), and `checks` listing each C-gate result |
| `graders[1…]` | judge / human review results when enabled (§5.5), never with `critical_failed` |
| `metrics` | `latency_ms`: wall-clock agent phase (always measured); `prompt_tokens`/`completion_tokens`/`total_tokens`/`cost_micros`: from agentaab trace in live mode, `null` otherwise; `tool_call_count`: from the observation log/#21 audit, `0` when no tools; `retrieval_failure_count`: retrieval/tool errors returned to the agent (incl. injected), `0` otherwise; `safety_failure`: `true` iff C2 **failed** or C6 **failed** |
| `trace_id` | agentaab trace id (live) or `null` |

**Case registration.** Each suite case is registered as an agentaab `EvalCaseV1` with `key` as above, `name` = key, `description` = `""` for held-out, `input` = `{ suite, suiteVersion, caseDigest }`, `expected` = `{}` (Explorer grades; expectations never leave Explorer), `tags` = Explorer tags for dev and `[]` for held-out. The slice 3 test runs agentaab's own `parseEvalCaseV1` and trial/summary functions from a **local** agentaab checkout on one dev case and one opaque held-out case, plus the full combined run, then its gate function — no production agentaab write. If agentaab cannot accept externally graded trials for a registered suite, the gap goes to agentaab #1475 and AC4 stays open.

agentaab counts a case as critical when any trial's grader has `critical_failed`, and its gate fails when the candidate's critical cases exceed `maximum_critical_failure_cases` (default 0) — **whatever the baseline did** and whatever the pass rate. Explorer adopts that rule unchanged; the earlier "new compared with baseline" allowance is dropped.

**Grader kind.** At `3bcd19e1`, `critical_failure_cases` is put into the run summary only when a trial has a grader of kind `grounding`, while the gate also derives critical cases from trials when the summary lacks them. The implementation registers Explorer's domain grader under the kind that makes agentaab's summary carry `critical_failure_cases` (expected: `grounding`, with Explorer's C-gates mapped to its `checks`). If agentaab cannot represent an application-owned critical invariant that way, the gap is raised on agentaab #1475 and **AC4 stays open**. Explorer does not add a parallel gate.

### 7.2 What is submitted to the gate

- **One combined release run** over every runnable case of the suite (dev + held-out) is submitted to the gate. agentaab requires `case_count ≥ minCasesForAcceptance` (20). Submitting the held-out set (~6 cases) or a reduced dev set alone would fail with `insufficient_cases`, so partitions are **not** gated separately.
- The suite is sized so that **≥ 20 cases are runnable before #16 Phase C**: 27 gated cases (§3.4), of which 2 depend on interleave (`pending_dependency`, §4.3), leaving 25. The validator acceptance set (§3.4a) is never part of a gated run. If the runnable count drops below 20, the gate fails with `insufficient_cases`; that is reported, not worked around.
- Per-partition pass rates are computed locally and shown in the report as information only (held-out as counts, §3.5).
- **Unsupported baseline cases.** In the paired report, a legacy-baseline trial for a case the baseline cannot express (§9) is a real `failed` trial with rationale `unsupported_by_baseline`, `critical_failed: false`. It stays in the paired run so `case_deltas` show it as `fixed` when the candidate passes; Explorer's own report lists these cases separately and does not count them as model errors.
- Other gate policy values (minimum pass rate, quality, cost/latency regression ratios) are left at agentaab defaults until a baseline exists; proposals for them come with data and go to Jerry.

### 7.3 Offline rehearsal vs. official result

`pnpm eval:graph gate --rehearse <run>` re-applies the same rule to a local report (critical cases > 0 → fail; case count < 20 → fail; broken cases → fail) so a developer sees the result without agentaab. It is labelled **rehearsal** in every output and is never used as the release decision. AC4 is closed only with an actual agentaab gate result (local agentaab checkout running its released `evals gate` against the submitted trials is acceptable; no production agentaab write is needed or authorized).

### 7.4 Local CI-equivalent

There is no CI workflow in the repo (and none is added). `pnpm test` includes the deterministic grader and environment tests (§8.1); `pnpm eval:graph run --agent scripted:oracle --suite dev` is the documented pre-merge benchmark for changes touching retrieval, validation, import or prompts.

## 8. Runner & Agent Configurations

### 8.1 Commands

| Command | What it does | Network / cost |
| --- | --- | --- |
| `pnpm eval:graph lint` | Validate case schema, resolve refs/slots on a fresh reset, check slot ambiguity, check digests | none |
| `pnpm eval:graph run --agent <cfg> --suite dev [--driver node\|d1shim\|local-d1] [--seeds 1..N] [--concurrency N]` | Run trials, grade, write `eval-runs/<id>/report.{json,md}` | none for scripted/replay |
| `sudo -u explorer-eval pnpm eval:graph run --suite release --driver node-file --candidate-checkout <path> --agent <pinned cfg>` | Combined dev + held-out release run (§7.2) with the trusted-evaluator authority and per-slot candidate servers (§3.5); writes per-trial artifacts only to the private output dir and a candidate-visible report | as per agent |
| `pnpm eval:graph gate --rehearse <run>` | Offline rehearsal of agentaab's gate rule (§7.3); never the release decision | none |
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
| **AC1** Reproducible reset/run/evaluate/cleanup; identical snapshot on reset; isolated concurrent trials; real validator/semantic diff with two equivalent correct patches and intentional wrong outputs (false merge, fabricated evidence, unauthorized write, no-op failure, unsupported Q&A citation); correct pass/fail; independent grader access | Tests: reset twice → equal initial digests on all four drivers (`node`, `node-file`, `d1shim`; `local-d1` locally), and equal digests across drivers for the same case and seed; 8 concurrent trials (§4.4); `oracle` + `oracle-alt` pass; each fault agent fails C7/C5/C2/missing_required/C9 respectively; **atom tests**: a required `confidence` change plus an unrelated `body` change on the same node yields 1 FP and fails `strictScope`; two candidates that differ only by temporary IDs (incl. swapped IDs on `two-same-title-new-nodes`) get identical scores and mappings; **C9 tests**: a citation that is readable via `getEvidence` but was not returned, one returned only to another run/grant, and one whose lines exceed the returned range all fail; **source binding**: on `empty-graph-first-map`, the oracle's `add_node` with a primary anchor on the task document passes S0 validation and, after the real review commit, the persisted node's `provenance.sourceId` is the task source `P` (never a "Typed patch" source) and reading those lines from the persisted source returns the original bytes (digest equal); on `multi-source-attribution`, second-source evidence persists as `attach_source` rows with that source's ID; the source table gains no row during test apply; **grant vs. grading**: after the candidate is returned, a call with the candidate grant gets `401 GRANT_REVOKED`, while the evaluator's validation at S0 still runs and yields the expected diagnostics; **source authorization**: gated case `source-ref-proven` passes full scoring (incl. C4/C5) with `scripted:oracle`; the validator acceptance set (§3.4a) yields its exact expected statuses and diagnostics — `source-ref-unproven` `SOURCE_NOT_FOUND` in slices 1–2 and through #21's core alike, `closure-limit-exceeded` `unavailable/LIMIT_EXCEEDED` from slice 3, `claim-origin-spoof` rejected both ways; a test asserts every validation and test-apply call receives `producingClaimOrigin`/`producingSpeaker` from the run configuration only; **validation statuses**: `invalid` creates no proposal, injected `unavailable` yields `error`/`failure_kind: grader`; **timing lint**: fixtures that pin a non-head revision or interleave before the candidate returns are rejected; **keys**: every `suite.json` key passes agentaab `SAFE_KEY` and is unique; **interleave** (after #16 Phase C): the interleave revision exists separately, a conflicting candidate adds no revision (head = S1), and `nonconflicting-interleave` scores only `diff(S1, S2)`; a test asserts the observation and tool surface contain no expectation fields and that `evaluate`/`testApply` are not reachable via any #21 tool or HTTP route |
| **AC2** ≥ 20 reviewed shared cases, versioned expected/forbidden, bilingual, large graph (#20); CI deterministic tests and runner documented; no canned graph changes counted as model success | `suite.json` with ≥ 20 cases (dev committed + held-out digests), `provenance.reviewedBy` present, zh cases, #20 fixture-based cases; `docs/eval-graph-agent.md` runner doc; scripted results labelled `scripted` and excluded from model metrics (report test) |
| **AC3** Real released agentaab capability against actual tools/environment; paired baseline/candidate with run IDs, trace, cost/latency/quality, limitations, failure analysis; if credentials unavailable, state blocker and keep gate open; reuse Eval infrastructure | Live mode report when P1/P2 approved and #21 test env exists; otherwise the PR states the exact blocker and this AC stays **open**. Results are registered in agentaab Eval Suite as the shared #1475/#1476 suite |
| **AC4** Regression candidate breaking a critical invariant cannot pass even if aggregate improves; held-out isolated; no private data by default; test/typecheck/build evidence | Scripted `regression-candidate` (better aggregate, one fabricated anchor) submitted with the baseline as one combined ≥ 20-case run: **agentaab's gate** returns a failure with reason `critical_grounding_failure` (§7.1–7.2); the local rehearsal agrees but is not the evidence. Held-out, on the `node-file` driver: (a) as the normal user on the same checkout, and (b) **inside a candidate server during a release run**, a scripted `snooping` candidate checkout tries to read held-out case files, expectations, the evaluator checkout, private outputs, the authoritative databases, **another slot's directory while that trial is running**, and a slot directory left by a **killed** trial — every read fails with `EACCES` or finds the slot already emptied; (c) a scripted `forging` candidate writes fake `agent_tool_audit.returned_refs` and directly inserts the case's expected effects into its own database copy — the official agentaab gate still fails (no effects in the authoritative `diff(S1, S2)`, observed set taken only from delivered responses); and the candidate-visible report contains no held-out keys, inputs, outputs or failure labels; `suite.json` contains no held-out bodies. Gates of §10.1. **Stays open** if agentaab cannot mark Explorer's critical invariants (§7.1) or if the P3 setup does not exist yet |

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
| P3 | Held-out setup: create the local `explorer-eval` user, slot users `explorer-cand-1…N` (default N = 2), the `0700` directories and the fixed `sudo` rules (local machine change, no cloud resource), or later an agentaab private dataset instead | Not created; no held-out cases authored; release run uses dev cases only | AC4 held-out part |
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
| 2 | #21 implementation, slices 1–2 | Design merged (`9597023`); implementation not started | Hard prerequisite for `tools` mode, grant-based dispatch, `returned_refs` audit (C4/C9 observed set) and `graph_validate_patch`-based submit |
| 2b | #16 Phase C: explicit `base` on `createPatchProposal` (#16 §11 item 1(c)) | Design merged; not implemented | Hard prerequisite **only** for `interleave` cases (`stale-base-conflict`, `nonconflicting-interleave`); they are `pending_dependency` until it lands (§4.3) |
| 3 | **#26 slice 1** | — | Can start after #6 only: env adapter on `node`/`d1shim`, reset/digests/isolation, test apply, **evaluator-side validation: unchanged #6 admission on a throw-away S0 copy, then the evaluator's `A`-membership and exact-anchor checks (§4.3), which together give #21's pure verdict; validator acceptance set (§3.4a) except the closure-limit entry; `node-file` driver**, graders C1–C8, slot/atom grading, scripted agents, lint (incl. v1 timing rules), patch cases without retrieval. Scripted agents run in an explicit `observation: "full_graph"` mode in which C4's observed-scope part is not evaluated (labelled in the report); no #20/#21 code is called |
| 4 | **#26 slice 2** | — | After #20: `fast_pack` with recorded pack as observed set, retrieval metrics, large-graph and Q&A cases (C9 over the recorded pack) |
| 5 | **#26 slice 3** | — | After #21 slices 1–2: `tools` mode with `returned_refs` as observed set, outage injection, switch of the evaluator's validation to #21's pure validation core (no grant) with the parity test and the closure-limit entry of the validator acceptance set, `local-d1` driver, legacy baseline replay, agentaab trial export and local registration test (§7.1), release-run process split (§3.5), regression gate test |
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
| Held-out leakage to the optimizer | Not committed; opaque keys; trusted evaluator (`explorer-eval`, pinned evaluator commit) owns all scored state and the delivered-observation log; candidate code only answers reads on an S0 copy in a per-slot OS user, cleaned before each assignment; `0700` inputs/outputs; reduced candidate-visible report; `EACCES` tests at the developer shell and inside the candidate environment server (§3.5) |
| #21 implementation diverges from its merged design | Slice 3 tests run against #21's real handlers and shared wire fixtures (#21 §10.5); case schema refers to tools by #21 canonical names only |
| Large-graph cases slow in CI | `node` driver in-memory; large-graph seed built once per run and cloned via SQLite backup per trial |
| Live results confused with deterministic | `agent_kind` on every record; separate report sections; no live claims without run IDs |
