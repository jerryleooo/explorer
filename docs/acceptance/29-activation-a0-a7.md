# #29 activation acceptance A0–A7 — local runs on synthetic data

**Date:** 2026-12-10 · **Code:** `main` @ `8732165` + #29 slice 1 (empty state, sample workspace, getting-started, browser-level run)
**Design:** `docs/spec-living-map-product-validation.md` §3 and §10.3 (PR #41)
**Scope:** isolated local instance only — `vite dev` + its own fresh local D1 per project (`playwright.activation.config.ts`: projects `api`, `browser`, `demo`, each with its own database, Worker and port, separate from the default app suite), the dev entry
(fixed local identity, always-failing stand-in AI). Structural mode only: no AI, no provider, no network, no paid call,
no hosted or production resource, no real or private data.

## How to run

```sh
pnpm e2e:activation                                  # all projects (ports 5196/5197/5198/5206, own D1 each)
pnpm e2e:activation --project browser                # or api / demo / restore (restore runs api first)
E2E_ACTIVATION_PORT=5296 pnpm e2e:activation         # if another checkout already uses 5196 (the others follow: +1, +2)
ARTIFACTS_DIR=<dir> pnpm e2e:activation              # keep evidence elsewhere (default test-results/activation)
RECORD=1 pnpm e2e:activation --project browser       # also keep a video of each test (local file)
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
| A7 restore | **pass** (2026-12-11) | project `restore` (`tests/e2e/activation.restore.spec.ts`): the archive exported from this journey is restored through `POST /api/interchange/restores` into a clean instance of its own (own D1, Worker, port). Same accepted graph (ids, text, attribution, frontier), same revision history (seq/kind/actor) with every revision labelled *restored*, lineage `origin: restored` with the content digest, a second export of the restored instance validates; the same request replayed returns `replayed: true`; a different key into the now non-empty workspace is refused and the head is unchanged. Found by this run: the publication guard failed on local D1 (miniflare/workerd) (`Expression tree is too large (maximum depth 100)`) because it chained ~100 `AND` terms; node:sqlite allows 1000 so unit tests missed it. Fixed with `balancedAnd` in `src/interchange/archive/restore.ts` (+ `tests/restoreGuardDepth.test.ts`) | `evidence-restore.json` |

On 2026-12-10: 9/9 on each run. Then `pnpm e2e:app` (default suite, its own database) passed 21/21 straight after an activation run, the same order that had failed before the two suites were separated.

## Browser-level run (project `browser`, `tests/e2e/activation.browser.spec.ts`)

Same journey, but every step is clicked in the browser; the API is only used to assert what the clicks did.

| Step | Status | What was done in the browser and checked | Evidence |
| --- | --- | --- | --- |
| A0 clean workspace | **pass** | Home shows the empty-state card (value sentence, one primary action, `pnpm demo` hint), no demo banner, no first-run checklist; the action leads to the map, which shows the empty-map hint and the empty thread | `B-A0-home-empty.png`, `B-A0-map-empty.png` |
| A1 first map | **pass** | input-1 attached in the composer (origin *My thinking*, structural) → draft card, tray 1, map and head unchanged → **Review** → **Accept all** → one `proposal` revision, 5 nodes; Home then shows the first-run steps and *Add a related source to see what changes*, the panel shows the same hint | `B-A1-review.png`, `B-A1-home.png` |
| A2-structural | **pass** | input-2 → Review lists change rows on the **existing** hypothesis, asserted to include both a `source-added` (evidence anchor) and an `edge-added` (link) row; accepted map unchanged while reviewing; **Accept all** → the same node ID now cites input-2 and has more links; the first-run steps disappear | `B-A2-review.png` |
| A3 selective review (input-3, after the cursor) | **pass** | Runs in the order of V3, after A6a below: browser clock +21 days, then input-3 is imported and reviewed. **Edit** the finding's title in its change card, **Reject** one other change in its card, **Accept all** for the rest; every operation decided; the edited title is what landed | `B-A3-review.png` |
| A4 manual editing | **pass** | *Add branch* (experiment, *supports*), wait for the form and canvas to refresh, then *Save* a notes change on the new branch (adding a branch selects it) → ≥ 2 `manual` revisions by a human, no AI; asserted: the `supports` edge runs from the hypothesis to the new node, and the note is persisted on it | evidence-browser.json |
| A5 frontier | **pass** | Next action typed and *Save frontier* in the inspector → Home *Continue exploring* shows it as *Next step* | `B-A5-frontier.png` |
| A6a leave | **pass** | Home shows **What's changed**; opening and reloading leave the cursor behind the head; **Mark as seen** (button) → card gone, cursor = head | evidence-browser.json |
| A6b return (V3) | **pass** | After A3's input-3 (browser clock +21 days): Home shows **What's changed · rev N → M** where N is the cursor at leave and M the head, with nothing from before the cursor in it, and the frontier's last-explored time as *21 days ago*; reload leaves the cursor unchanged; **Review** lists input-3's changes (the edited finding among them) and does not move the cursor; **Mark as seen** moves it to head | `B-A6-return.png` |
| A7 export (API download only) | **pass** | the archive is fetched with an `APIRequestContext`, not through a browser download; it validates (structural) and is byte-stable | evidence-browser.json |
| A7 restore | **pass** | see the api table: checked in project `restore` on the api project's archive | `evidence-restore.json` |

The A2-semantic rows of the `api` table above are unchanged: still the labelled contract fixture, and **pending** through the #9 producer.

## Sample workspace run (project `demo`, `tests/e2e/activation.demo.spec.ts`; §10.3 V1)

`node scripts/demo.mjs --reset` (what `pnpm demo` runs) on a port and database of its own; the test then checks: the entry reports `demo: true` and the plain dev entry `demo: false`; the seed is only manual, human, proposal-free revisions inside one `demo-seed` session and no proposal exists; the cursor starts at the head; the banner **Sample workspace — not your data** is on Home and on the map; there is no empty state; importing input-2 into the sample proposes `attach_source` on the **seeded** hypothesis, pending, with the head unchanged. The seeding script refuses to write unless the server reports `demo: true`. Isolation of the sample's database (review of #55): `wrangler.demo.jsonc` has its own `database_id`, so the plain dev config opening the demo's persist directory reads a different, empty database (checked with `wrangler d1 execute` against that directory: the demo config sees the nodes, the plain config sees none or no table); the seeder is run against the plain dev server and rejects with no new revision or node; and every start (not only `--reset`) validates the state directory: it must resolve, symlinks included, inside `node_modules/.tmp`; be empty or carry the `.explorer-demo-state` marker; and hold no D1 database other than the one the script recorded in that marker, and contain nothing but Miniflare's own layout. Refused with exit code 2 and left untouched: an unmarked non-empty directory, a path outside `node_modules/.tmp`, `node_modules/.tmp` itself, `.` and `..` traversal, a path through a symlink (nothing is created outside), a marked directory that also holds a plain dev database, and a plain dev workspace nested inside the marked directory (the guard is an allowlist walk — only the marker and Miniflare's `v3/<kind>/miniflare-*/<database files>` layout is accepted, so reset never deletes content it did not verify; both databases survive, checked by reading their rows back). The trusted root is anchored to the real repository: if `node_modules/.tmp` itself is a symlink that leaves it, start and reset are refused and nothing is created outside.

## What this does not show

- **Whether a first-time user understands it.** These are scripted runs on synthetic data, not user research.
- **Any AI or model quality.** Structural mode only. A2-semantic is a hand-written contract fixture through the #6 typed-patch path.
- **A real three-week gap.** The browser clock is advanced 21 days (so relative times read "21 days ago"); server timestamps are real. The since-last-visit view is cursor-based, so the assertions do not depend on elapsed time.
- **Review on the canvas** (#9 slice 3b) and **export from a settings page** (none exists; the archive is an API endpoint).
- **The screen recording as a committed file.** `RECORD=1 pnpm e2e:activation --project browser` produces one locally under `test-results/`; it is not committed (binary, no publication decision; spec §3.5 gates publication on P-5).
- **#29 items still to come:** slice 2 (competitor matrix), slice 3 (pilot measurement, self-host checklist). Gated: P-1…P-5.

## Observations from the runs (product, not test, findings; 1–2 as corrected in #52)

1. **No map split.** An earlier reading of `A6-return.png` (1 node under "Agent harness reliability", 8 under "General") was a misreading: the 1 node was the manual node A4 created with that domain. Structural-turn nodes all land in one map (domain `""`, shown as General); the conversation path derives no domain from a Markdown heading. The sample workspace therefore seeds its nodes with no domain, so everything stays in one map. Not blocking AC1.
2. **Repeated line with different attribution → new node, flagged.** A repeated line from a source with a different attribution becomes a new `add_node` with `possibleDuplicateOf` and a merge candidate that the Diff Workspace offers. That is #9's designed rule (§4.5), not silent duplication. The browser run does not exercise the merge suggestion (optional per #52); the trail marks the user's lines with `Me:` so input-2 takes the `attach_source` path.
3. **Shared ports and caches.** Dev servers running side by side must not share a Vite cache or a port (an observed race served the wrong entry); the activation projects now use their own cache directories (`EXPLORER_VITE_CACHE`) and ports (`E2E_ACTIVATION_PORT`, +1, +2).

## Verdict

**Slice 1 is deliverable; #29 AC1 is not closed.** On a clean local instance with synthetic input and no AI, a person can do A0–A6 and the A7 export in the browser, with explicit review, a visible per-input diff of what the second source changes on an existing node, and a cursor that only moves when asked; a separate banner-marked sample workspace exists for looking around. Still open, each on its own:

- A2-semantic from a real producer: #9 field-update support on existing nodes, then gate P-1 and the configured capability (provider semantic acceptance, design §3.5). **Blocker: #9 + P-1.**
- The recording as a published artifact: gate P-5.

## Gates

See the PR description for the exact commands and output of `pnpm typecheck`, `pnpm test`, `pnpm build`, `pnpm db:migrate:local`, `pnpm e2e:app` and `pnpm e2e:activation`.
