# #20 S3 — Q&A path measured against the first-400 baseline

Spec §13.4 / AC3 (#20). Local only, synthetic fixture (`tests/fixtures/retrievalFixture.ts`, seed 20), no model call, no deploy.
Reproduce: `pnpm bench:retrieval` (node:sqlite, 30 runs + warm-up) and `pnpm bench:retrieval --driver local-d1 --runs 5`.
Output goes to `artifacts/bench-retrieval/<driver>.json` (git-ignored). Measured on commit `6c0ff26e` (= `main` at `dc7656e6` plus the #104 P3-1 fix; the benchmark records this SHA in its meta). The later commits on this PR only change the SQL form of that fix and this document.
Latencies come from a **single run** per driver and move by several tens of percent between runs on the same machine; read them as an order of magnitude. Counts (recall, coverage, statements, rounds, tokens) are deterministic.

Sample: 48 cases from `expectations.v1.json` (24 Q&A + 24 patch matching; 24 en + 24 zh), graph of 4,613 nodes / 6,735 edges, head seq 55.
Machine: Apple M6, 12 cores, 32 GB, Node 26.11.1. One machine, one fixture: these are measurements, not targets.

## Q&A (24 cases)

| | baseline (first 400 nodes) | bounded retrieval |
| --- | --- | --- |
| recall@10 of expected nodes | 0 / 24 | 24 / 24 (1.0) |
| precision@10 | 0 | 0.157 |
| evidence coverage | 0 | 1.0 (0 unverified, 0 omitted) |
| completeness | n/a | 24 complete, 0 partial |
| forbidden IDs returned by lexical match | 0 | 0 |
| forbidden IDs returned only as graph neighbours | n/a | 4 (across 24 cases) |
| pack size (mean) | ~6,107 tokens (fixed 400 titles) | ~758 tokens |
| statements / rounds (mean, max) | whole-graph load: 4,613 nodes + 6,735 edges | 69 / 9 |
| latency p50 / p95, node driver | n/a | 2.3 ms / 4.6 ms |
| latency p50 / p95, local D1 (5 runs) | n/a | 6.7 ms / 12.0 ms |

## Patch matching (24 cases), for context

recall@10 1.0, precision@10 0.10, evidence coverage 1.0, mean pack ~13,000 tokens, 344 statements (mean), 9 rounds,
p50 / p95 34.7 / 45.6 ms (node), 34.4 / 47.1 ms (local D1). 12 of 24 are `partial` with `term_postings_capped`
(a common-term query reaches the posting cap, the documented honest outcome); 24 evidence items were omitted by caps,
none returned unverified. Merge discrimination: duplicate rate 0 and false-merge rate 0 for both strategies on the two
distinct-claim probes.

## How to read this

- The baseline's recall of 0 is by construction: the fixture plants every expected node beyond the first 400, which is exactly the case the spec
  replaces. It shows the failure mode, not a general speed or quality ratio.
- Q&A packs are smaller because they carry only the selected neighbourhood; precision@10 is low because the pack
  includes neighbours on purpose.
- The 4 forbidden-as-neighbour hits are graph neighbours of expected nodes, not lexical matches. They are counted, not hidden.
- Not covered: real model answers (no paid or real model calls here), semantic/hybrid retrieval (S4, blocked on agentaab #1474/#1476),
  deployed D1 latency (a deployed Worker is out of scope), and a customer-sized graph.
