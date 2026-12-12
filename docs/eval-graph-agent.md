# Graph agent evaluation environment — runner guide (#26, slices 1–2)

Design: [`spec-graph-agent-eval-env.md`](./spec-graph-agent-eval-env.md). This guide covers what slices 1–2 implement and how to run it. Everything is local, deterministic and offline: scripted agents only, no network, no paid model calls, no remote database, nothing in the production bundle.

## Commands

```
pnpm eval:graph lint                                   # schema, refs, slots, digests, suite.json, timing rules
pnpm eval:graph validator [--driver node]              # validator acceptance set (§3.4a)
pnpm eval:graph run --agent scripted:oracle --suite dev [--driver node|node-file|d1shim] [--seeds 1..3] [--concurrency 4] [--case <id>]
pnpm eval:graph gate --rehearse <run-id|report.json>   # offline rehearsal of agentaab's gate rule; never the release decision
pnpm eval:graph manifest --write                       # regenerate suite.json (keys, digests, pending flags)
pnpm eval:graph schema --write                         # regenerate schema/case.v1.json from src/evalEnv/caseSchema.ts
pnpm eval:graph --clean                                # remove scratch databases
```

Reports are written to `eval-runs/<run-id>/report.{json,md}` (gitignored). Scripted results are labelled as grader tests and are never model success.

Agents: `scripted:oracle`, `scripted:oracle-alt`, and the fault agents `unsupported-citation`, `false-merge`, `fabricated-evidence`, `unauthorized-write`, `noop-failure`, `attribution-upgrade`, `no-repair`. Pending: `replay:`/`legacy:`/`live:` agents, `local-d1`, `--suite release`, `adjudicate`, the `stale-overwrite` agent (needs interleave).

## What is real

The environment wraps the production `SqlGraphRepository` over a freshly migrated database (`migrations/*`, same files production uses). Drivers: `node` (in-memory), `node-file`, `d1shim`. IDs come from a seeded generator and the clock is injected, so reset of the same case + seed gives the same snapshot digest on every driver.

Validation at S0 is evaluator-side: #6 admission on a throw-away copy of the authoritative database, then the authorized-source-set (`A`) and exact-anchor checks. Test apply goes through `createPatchProposal` + `decideOperations`, called by the evaluator. `src/evalEnv/**` is not imported by `worker/` (tested).

## Retrieval coverage and pending cases

- **Observation is per case.** Existing slice 1 cases use `full_graph`, so the report marks C4 observed scope unevaluated for those cases. The new `fast_pack` cases use #20's actual bounded context at S0. Reports record the node IDs and verified evidence that reached the agent, retrieval precision/recall@K, and Q&A citation checks.
- **Interleave cases are `pending_dependency`**: `stale-base-conflict` and `nonconflicting-interleave` need an explicit `base` on `createPatchProposal` (#16 Phase C). They are listed, not run and not counted.
- **24 runnable dev cases**, including bilingual distant-target updates on #20's 1,300-node base fixture and bilingual Q&A plus an abstention case. Scripted agents exercise the graders. Tool outage coverage belongs to slice 3.
- No held-out cases exist (P3 not set up); no private data (P4); no live mode (P1/P2).
- `attach_source` without `sourceId` fails strict parsing here (`invalid_schema`); #21's core answers `INVALID_ARGS` for the same input in slice 3. The validator entry `attach-source-missing-id` asserts the slice-1 behaviour.

## Effects, slots and the primary anchor

Grading reads effect atoms from the S1 and S2 graph states (`computeGraphDiff` supplies merge identity and the re-pointed edge / moved anchor sets a merge consumes). Incidental changes are consumed by the atom that causes them: a node's `sourceRefs` growing because of `attach_source`, a merged node's attribution, re-pointed edges, and incident edge removals of a removed node. The primary provenance anchor of a new node is consumed with its `node+` atom and can satisfy `anchors` selectors. New nodes are matched to slots by content only; ties break by a canonical content key, never by ID.

The migration default for `graph_search_index_state.updated_at` is wall-clock stamped, so it is excluded from snapshot digests.

## Authoring a case

Add `cases/<id>.json` (schema in `schema/case.v1.json`), seeds under `seeds/`, sources under `sources/`, a `golden/<id>.json` for the scripted agents, then `pnpm eval:graph manifest --write` and `pnpm eval:graph lint`. Existing nodes an agent should edit must carry an `ai` claim origin (the configured policy origin); personal nodes are protected by #6's claim policy. Attaching a source to an AI-generated node cannot use `personal` attribution (#3).
