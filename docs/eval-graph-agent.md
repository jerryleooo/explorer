# Graph agent evaluation environment (#26)

See the [design and acceptance contract](./spec-graph-agent-eval-env.md). The runner uses the shared Explorer suite for agentaab #1475/#1476. Explorer owns the fixtures, environment adapter and domain grading. All checked-in input is synthetic.

## Run a local trial

```sh
pnpm eval:graph lint
pnpm eval:graph validator --driver node
pnpm eval:graph run --agent scripted:oracle --suite dev --driver node
pnpm eval:graph run --agent scripted:oracle --suite dev --driver d1shim
pnpm eval:graph run --agent scripted:oracle --suite dev --driver local-d1
pnpm eval:graph run --agent scripted:oracle-alt --suite dev --driver node
```

The dev suite contains 27 runnable cases, including bilingual updates against #20's 1,300-node base fixture, Q&A, abstention, tool outage and two interleave cases. Each trial gets a fresh database using the production migrations. `node`, `node-file`, `d1shim` and `local-d1` run the production repository. Local D1 uses Wrangler's bundled Miniflare and opens a loopback-only runtime. The runner disposes each scratch instance after the trial. Add `--case <id>`, `--seeds 1..3` or `--concurrency N` to select trials.

Existing `full_graph` cases report C4 observed scope as unevaluated. The `fast_pack` cases use #20 retrieval at S0 and take refs from the serialized pack. The `tools` cases mint a pinned local #21 grant and use only successful audit responses from that grant and revision. The evaluator revokes the grant before grading and calls the pure #21 validator with its own pinned context. Patch cases use the ordinary proposal and review path on the disposable database. Interleave cases validate at S0, apply the scripted update as a separate revision S1 and grade only the candidate's S1 → S2 change.

The validator command runs acceptance probes separately from the suite, including an over-limit closure. Reports in `eval-runs/<id>/report.{json,md}` contain trial status, environment digest, observed scope, applicable retrieval/citation metrics and gate failures. Scripted runs exercise the graders. They carry no provider trace, token or cost data.

## Replay and platform comparison

```sh
pnpm eval:graph run --suite dev --agent replay:evals/graph-agent/v1/replays/qa-grounded-answer.json
pnpm eval:graph run --suite dev --agent legacy:evals/graph-agent/v1/replays/legacy-distant-target.json
pnpm eval:graph export <report.json>
pnpm eval:graph run --suite dev --agent scripted:regression-baseline
pnpm eval:graph run --suite dev --agent scripted:regression-candidate
pnpm eval:graph platform-check --agentaab <local-checkout> <baseline.json> <candidate.json>
```

The legacy probe measures the historical first-400 context and reports `unsupported_by_baseline` for the required update of the distant finding. Replays read local artifacts. The two regression runs intentionally fail trials and therefore exit nonzero. The candidate improves the aggregate while fabricating an anchor in one case. The local platform check reads agentaab's own Eval Suite v1 contract, parses registration metadata, imports the native trial rows and calls agentaab's gate function. The expected reason is `critical_grounding_failure`. `gate --rehearse <report.json>` is a separate diagnostic for local reports.

AC3 stays open until a released capability is run in the authorized isolated environment with P1/P2. AC4 stays open until P3 isolation, a combined dev/held-out run and formal gate evidence exist. The CLI accepts only the local dev suite. It makes no platform registration writes.

## Author a case

Add `cases/<id>.json` (schema in `schema/case.v1.json`), a seed under `seeds/`, synthetic inputs under `sources/` and a reference candidate in `golden/<id>.json`. Run `pnpm eval:graph manifest --write` and `pnpm eval:graph lint`. C4 and C5 distinguish a real source from one that actually reached the agent. Grading uses effect atoms so equivalent patches can pass. An update to an existing claim must respect the claim origin policy, and a new anchor must resolve to the exact source bytes.
