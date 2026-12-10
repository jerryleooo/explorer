# #29 activation acceptance A0–A7 — local run on synthetic data

**Date:** 2026-12-10 · **Code:** `main` @ `73bb999` + this branch (test, trail and evidence only; no product code changed)
**Design:** `docs/spec-living-map-product-validation.md` §3 and §10.3 (PR #41)
**Scope:** isolated local instance only — `vite dev` + its own fresh local D1 (`playwright.activation.config.ts`, separate database, Worker and port from the default app suite), the dev entry
(fixed local identity, always-failing stand-in AI). Structural mode only: no AI, no provider, no network, no paid call,
no hosted or production resource, no real or private data.

## How to run

```sh
pnpm e2e:activation                                  # own D1 (node_modules/.tmp/e2e-activation-d1), port 5196
E2E_ACTIVATION_PORT=5296 pnpm e2e:activation         # if another checkout already uses 5196
ARTIFACTS_DIR=<dir> pnpm e2e:activation              # keep evidence elsewhere (default test-results/activation)
```

The default app suite (`pnpm e2e:app`, `playwright.app.config.ts`) excludes this spec, so neither suite sees the
other's workspace. Inputs: `evals/product-demo/agent-harness-trail/` (synthetic, CC0). Evidence from the recorded
run: `docs/acceptance/29-activation/evidence.json` and the screenshots next to it.

## Result

| Step | Status | What was checked | Evidence |
| --- | --- | --- | --- |
| A0 clean workspace | **pass** | 0 nodes, head = baseline, empty conversation thread, structural mode selected | `A0-clean-workspace.png` |
| A1 first map | **pass** | input-1 through `POST /conversation/turns` (structural) → draft only, map and head unchanged; explicit accept → one `proposal` revision with 5 nodes incl. one frontier | `A1-first-map.png`, evidence A1 |
| A2-structural (V2a) | **pass** | input-2 (real text) → pending `attach_source` on the **existing** input-1 hypothesis and 2 pending edges to it; per-input diff lists `anchor:added` + 2 × `edge:added` on that ID; head **and the whole accepted graph** unchanged before accept; after accept the committed diff has both an anchor and edge entries on that ID, the node's sources include input-2's source, and each linked edge is in the accepted graph with that node as an endpoint | evidence A2-structural |
| A2-semantic (V2b) | **pass — contract fixture only** | `contract/input-2-update-node.json` (*contract fixture — not a model run*) via `POST /patches` → pending `update_node` on the same ID; `status`/`confidence` and head unchanged before accept; after accept `status = validated`, `confidence = 0.75` | evidence A2-semantic |
| A2-semantic via #9 AI | **pending** | #9 producer output has no semantic update operation on `main`; provider smoke also needs gate P-1 | [#9](https://github.com/jerryleooo/explorer/issues/9) |
| A3 selective review | **pass** | input-3 → one operation edited (finding title) and one rejected (`attach_source`), the rest accepted; statuses `rejected/accepted…`; the edited title is what was committed | `A3-review.png` (Diff Workspace showing the edited draft), evidence A3 |
| A4 manual editing | **pass** | manual node + manual `supports` edge → 2 `manual` revisions by a human actor | evidence A4 |
| A5 frontier | **pass** | next action set on the `Next:` frontier → new revision; shown in the sidebar Frontier list | `A6-return.png` (sidebar), evidence A5 |
| A6 return | **pass** | cursor acked at A5; later change; `diff?from=last_seen` returns only that change; opening the app shows "Since last seen · rev 7 → 8 · 1 node changed" and does **not** move the cursor; explicit ack moves it | `A6-return.png`, evidence A6 |
| A7 export | **pass** | `GET /interchange/archive?deterministic=1` → ZIP validates (`level: structural`, 9 nodes, 8 edges, 9 revisions, 4 proposals, 4 sources); a second export is byte-identical | evidence A7-export |
| A7 restore | **pending** | restore/import into a clean instance is #16 Phase B, not on `main` | [#16](https://github.com/jerryleooo/explorer/issues/16) |

On 2026-12-10: 9/9 on each run. Then `pnpm e2e:app` (default suite, its own database) passed 21/21 straight after an activation run, the same order that had failed before the two suites were separated.

## What this does not show

- **Browser clicks for review.** Decisions, edits, frontier and ack go through the same HTTP API the UI calls; the
  browser is used for the screenshots (A0, A1, A3, A6). In-place review on the canvas is #9 slice 3b, owned by its
  original assignee and not duplicated here.
- **Any AI or model quality.** Structural mode only. The A2-semantic pass is a hand-written contract fixture through the
  #6 typed-patch path.
- **#29 items not built yet:** `pnpm demo` with the demo banner and separate DB, A0 empty-state copy and the sample
  button, `docs/getting-started.md`, a screen recording, `docs/self-host.md`, the competitor matrix and pilot
  measurement (§9.2 migration). These are #29 implementation slices 1–3, after PR #41 is merged.

## Observations from the run (re-checked 2026-12-10 on `main` @ `8732165`)

1. **"Map split by heading" — not a product bug (corrected).** The first version of this report read the sidebar in
   `A6-return.png` (1 node under "Agent harness reliability", 8 under "General") as a split of input-1. The 1 node is
   the **manual** node created in A4 with `domain: "Agent harness reliability"` by this spec. Every structural-turn node
   lands in the same map (domain `""`, shown as General); the conversation path does not derive a domain from a
   Markdown heading. Minimal check: one structural turn with `# Agent harness` + `Question: …`, accepted → the node's
   domain is `""`. **Blocking for AC1: no.** Owner if a heading-derived map name is wanted later: #29 slice 1 copy /
   demo seed, not a global change.
2. **Repeated line with different attribution → new node, flagged.** Minimal repro: accept `Question: Why do long runs
   fail?` from a `personal` source, then send the same line from a `mixed` source with no speaker. Result: one
   `add_node` (attribution `unknown`) with `possibleDuplicateOf` → the accepted node, and a merge candidate (likelihood
   1, "Similar title") that the Diff Workspace review offers. This is #9's rule (spec-conversation-map-ingestion §4.5:
   equivalence needs the same type, title, body, origin and speaker; a title match only *suggests* a duplicate for
   human review), so it is designed behaviour, not silent duplication. **Blocking for AC1: no** — the trail marks
   the user's lines with `Me:`, and the browser AC1 may additionally exercise the merge suggestion. Owner: #9; no
   change to global de-duplication.
3. **Fixed e2e port.** App specs default to port 5198; a second checkout running app specs at the same time made one
   run read another server's database (a stray revision before accept). `E2E_APP_PORT` now moves the default suite's
   port (default unchanged); activation has its own port and `E2E_ACTIVATION_PORT`.

## Verdict

**Not yet deliverable as #29.** What passed is the **local API main path plus the screenshots listed above**: on a
clean local instance with synthetic input and no AI, A0–A6 and the A7 export behave as designed through the same HTTP
API the UI uses, with explicit review and a cursor that moves only on acknowledgement. The **full browser AC1 is not
accepted**: review, edits, frontier and Mark as seen were not clicked in the browser, the since-last-visit summary was
not asserted on the page (only captured in a screenshot), and the three-week revisit was not a clock injection. Still
pending, each on its own:

- A2-semantic from a real producer: #9 field-update support on existing nodes, then gate P-1 and the configured
  capability (provider semantic acceptance, design §3.5);
- A7 restore into a clean instance: #16 Phase B;
- the #29 demo, onboarding, recording and self-host deliverables.

## Gates

`pnpm typecheck` and `pnpm build` pass; `pnpm e2e:activation` 9/9; `pnpm e2e:app` 21/21. `pnpm test`: 773/774; the one failure is the timing test `layoutEngine.test.ts › AC4 heavily
piled targets` (6.0 s against a 5 s limit while the machine's load average was 17–22). It passes when run alone, and
this branch changes no product code.
