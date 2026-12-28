# Spec & TD: Living Mind Map Product Validation — Activation Flow, Competitive Task Benchmark, Consented Pilot & OSS Readiness

- **Issue:** [jerryleooo/explorer#29](https://github.com/jerryleooo/explorer/issues/29) (body of 2026-12-08)
- **Product PRD:** [jerryleooo/business#97](https://github.com/jerryleooo/business/issues/97) ("Graph First, Chat as Input, Diff as Feedback")
- **Depends on (designs):** #6 [`spec-versioned-graph-diff.md`](./spec-versioned-graph-diff.md) (implemented, `15e073e`), #7 [`spec-graph-diff-workspace.md`](./spec-graph-diff-workspace.md), #8 [`spec-natural-exploration-map.md`](./spec-natural-exploration-map.md), #9 [`spec-conversation-map-ingestion.md`](./spec-conversation-map-ingestion.md), #3 [`spec-source-claim-attribution.md`](./spec-source-claim-attribution.md) / [`spec-attribution-completion.md`](./spec-attribution-completion.md), #16 [`spec-open-graph-format.md`](./spec-open-graph-format.md) (merged `af837cd`), #20 [`spec-graph-context-retrieval.md`](./spec-graph-context-retrieval.md) (merged `bce575d`), #21 [`spec-graph-tool-api-mcp.md`](./spec-graph-tool-api-mcp.md) (merged `9597023`), #26 [`spec-graph-agent-eval-env.md`](./spec-graph-agent-eval-env.md) (merged `7c21dc8`).
- **Not blocking P0 (per issue):** #15, #17, #18, P1 embeddings.
- **Status:** Design Review (Stage 1), draft 3 (addresses Codex reviews 6258404237 and 6271652710 on PR #41).

## 1. Product Boundary & Goal

Explorer's proposition is a **living, user-owned knowledge map**: it keeps how reasoning evolved and where exploration can resume. "AI mind-map generation" alone is not the proposition, and several products already overlap with parts of it (§4.1). #29 validates the proposition with evidence instead of claims:

1. **Activation (P0, product work):** a new user gets real value from a clean workspace through a second related input, not only a first diagram (§3).
2. **Competitive task benchmark:** the same permitted materials and tasks run against representative alternatives and Explorer, with observed vs. claimed vs. untested cells, dated (§4).
3. **Consented pilot:** a small dogfood cohort with predeclared hypotheses and consent-aware metrics (§5). **Gated — no real user is contacted or recorded without Jerry's approval.**
4. **Public readiness:** an OSS-core self-host checklist with clean setup and export/restore evidence; hosted pilot and billing separately gated (§6). **No publication is authorized.**

Whether any of this blocks first launch is **not decided here** (being asked of Jerry separately).

### 1.1 Current state (checked 2026-12-10 against `main` @ `73bb999`)

- Import of pasted/dropped notes and AI conversations into a draft proposal, review, accept, frontier home, focused graph, perspective filter, export JSON (`README.md`).
- In code on `main`: #6 revisions/diffs/last-seen cursor; #7 Graph Diff workspace on the map (PR #19); #8 layout engine 8A (PR #30) and presentation store 8B (PR #38); #3 S1–S3 (PRs #31, #39); #9 conversation turns staging map proposals (PR #40; later #9 slices, incl. 3b, are with their owner); #16 Phase A1/A2 snapshot and archive export with validation (PRs #43, #45; restore = Phase B, not yet on `main`); #20 retrieval (PR #46). Migrations `0001`–`0009`.
- Merged designs not yet implemented: #21 tool API, #26 evaluation environment.
- Single workspace per database; no authentication in code yet (Access middleware specified in #9 §13.4).
- No empty-state onboarding, no demo dataset, no product usage measurement, no license file, no self-host doc.

### 1.2 Goals

| # | Goal | Delivered by |
| --- | --- | --- |
| G1 | Clean-workspace activation path with two related inputs, real diff, explicit review, evidence, manual edit, frontier resume, since-last-visit | Product slice (§3), on top of #6–#9/#20 |
| G2 | Reproducible public research trail used by the demo, the benchmark, #26 and #27 | `evals/product-demo/agent-harness-trail/` (§3.2) |
| G3 | Dated competitor task matrix (observed / claimed / untested) and UX changes derived from it | `docs/research/competitive-task-matrix.md` (§4) |
| G4 | Pilot protocol, consent, metric definitions, local-first measurement | §5; runs only after gate P-2 |
| G5 | Self-host readiness checklist and evidence | §6; publication gated |

### 1.3 Non-goals

Separate graph implementation; fake AI demo; automatic review/acceptance; "unique" or "only" claims; invented competitor gaps; payment rollout; publication or repo visibility change; marketplace; P1 capture/share features (§7) in P0.

## 2. Principles

- **Value before architecture.** First-run copy shows outcomes ("see how your understanding changes"), not revisions/patches/graphs. Jargon appears only in advanced views.
- **One canonical graph.** The demo, onboarding and pilot use the same #6 revision model and #7/#9 review surfaces. Nothing is pre-accepted on the user's behalf; every AI-proposed change stays explicitly approved (#6 confirmed decision).
- **Honest evidence.** Every claim in docs or UI copy is backed by an observed run, labelled as a public claim with a dated link, or labelled untested.
- **Minimum data.** Measurement is local to the user's own instance by default; nothing leaves it without an explicit per-report consent (§5.3).

## 3. P0 Activation Flow

### 3.1 Journey and acceptance hooks

| Step | User sees / does | Built on | New in #29 |
| --- | --- | --- | --- |
| A0 | Opens a **clean workspace**: friendly empty state with one-sentence value, "Paste a note or AI conversation", and an optional "Try the sample research trail" | — | Empty state, copy |
| A1 | Pastes a note or AI transcript → first proposed map → reviews → accepts | #9 conversation input (or current import), #6 proposal/commit, #3 attribution | First-run hints only |
| A2 | Imports a **related second source** → sees contextual additions, evidence attached to existing claims and links to existing nodes (A2-structural), and **field updates of existing nodes** (A2-semantic, AI path only) — §3.5 | #20 retrieval for context, #9 patch production, #6 typed ops | Hint pointing at "changed" vs "new" |
| A3 | Reviews **selected** changes with evidence and attribution; rejects one; edits one | #7 Diff Workspace (per-input view), #3 | — |
| A4 | Manually edits a node and adds a link (AI off works too) | existing manual editing, #6 manual revisions | — |
| A5 | Finds an **unresolved frontier** and its next action | frontier home, #8 map | — |
| A6 | Leaves; returns (simulated revisit: clock advance in demo/test) → "What changed since your last visit" → Review → Mark as seen | #6 last-seen cursor, #7 return experience | — |
| A7 | Exports the workspace; restores into a clean instance | #16 archive | Link from settings |

- **Undo/cancel:** every step keeps the existing discard/reject paths; manual edits are revisions and therefore visible in history.
- **Provenance visible** at every accept: source, anchor lines, claim origin, AI/human authorship (#3 rules unchanged).

### 3.2 Public research trail (`evals/product-demo/agent-harness-trail/`)

A reproducible, synthetic-plus-public-links research trail on **"Agent Harness design"** (no private project or customer data):

- `input-1-notes.md` (week 0): personal notes with questions and hypotheses; links to public documentation only as URLs, no copied copyrighted text beyond short quotes.
- `input-2-ai-conversation.md` (week 0, +1 day): an AI-assistant transcript (written for this fixture) that adds evidence, contradicts one hypothesis with an attributed external claim, and raises a new question.
- `input-3-followup.md` (week 3): follow-up that resolves one frontier, reopens another, repeats some content (no-op test).
- `expected.md`: what a careful human reviewer would accept at each step (used for the demo script and as a #26/#27 seed; machine-readable expectations live in #26's case format, not duplicated here).
- License: CC0 for the synthetic text; external links are references only.

### 3.3 Demo workspace (visibly distinct)

- `pnpm demo` starts the app against a **separate local database** (its own `.wrangler` state directory under the scratch path, or `node:sqlite` file), seeded with a **hand-authored** starting map for input-1, written as fixture data and committed as ordinary manual revisions labelled `demo-seed` (no AI proposal is accepted on anyone's behalf), with inputs 2–3 left for the user to import and review.
- The UI shows a persistent **"Sample workspace — not your data"** banner, driven by a `DEMO_MODE` env flag of the dev/demo entry only. The demo database is never the user's database; there is no "merge demo into real graph" action.
- No AI is required for the demo: inputs can be imported with the `structural-import` extractor; with agentaab configured, the same inputs go through the real capability (provider-backed smoke, §3.5).

### 3.4 UI changes (small, on existing pages)

- `HomePage`: empty state (A0), first-run checklist that disappears after A2 (stored locally in the browser, no server data).
- Copy test hooks: the tagline component reads one of two message variants (§5.4) from a build-time setting for interviews; no runtime A/B, no tracking of which variant a visitor saw beyond the local pilot record.
- `ImportPanel` / #9 panel: hint after the first accepted map: "Add a related source to see what changes".
- No new graph features; anything else found missing is filed as a gap against the owning issue (#7/#8/#9) with evidence.

### 3.5 Recording and smoke

A2 has two different levels of evidence, verified separately:

- **A2-structural (deterministic, no AI).** `structural-import` (or #9 `mode = structural`) produces additions, `attach_source` on an existing node with the same type and normalized title, and edges re-pointed to existing nodes (`src/import/extractionToPatch.ts`; #9 §4.1 step 3 states it never produces semantic updates). The trail's input-2 is written so that this path yields, from the real input text: ≥ 1 `attach_source` on a node created by input-1, and ≥ 1 new edge whose endpoint is a node created by input-1. The deterministic test asserts these ops are **pending** in the per-input diff, that nothing is committed before an explicit accept, and that after accept the change rows touch those pre-existing node IDs. This is what R2 ("runs without AI") requires; it does **not** claim field updates.
- **A2-semantic (field update of the same node ID).** Only an AI producer can propose `update_node` / `set_status` on an existing node. On `main` @ `73bb999` the #9 producer output (`src/conversation/patchFromOutput.ts`) carries additions, `attach_source` and links only, so the #9 AI path cannot yet emit a semantic update; A2-semantic through #9 stays **pending (#9)** until #9 ships it. It is verified in one of two clearly labelled ways:
  - **Contract fixture (local, no provider):** a hand-written typed patch for input-2 (an `update_node` on the input-1 hypothesis, primary source = the input-2 source), committed under `evals/product-demo/agent-harness-trail/contract/` and labelled *contract fixture — not a model run*, is submitted through the #6 typed-patch path (`POST /patches` → `validatePatch` → proposal → explicit review). It proves the canonical review path handles a semantic update on a pre-existing ID; it proves nothing about #9 production or model quality. When #9 can emit semantic updates, the same fixture is re-pointed at #9's output validation.
  - **Provider-backed smoke (gate P-1):** the same flow with the real agentaab capability. It runs only after P-1 **and** after #9's `propose-graph-patch` capability is released and configured; until both hold, it is reported as **blocked** with the missing item. It records capability release, model, trace IDs and cost. A smoke run on its own proves only that the provider path runs; it does **not** close A2-semantic.
  - **Provider semantic acceptance (stays open until all three hold):** (1) #9 is implemented and merged so that its producer output and normalization carry a field update (`update_node` / `set_status`) on an existing node — today it cannot, whatever capability is released; (2) P-1 is approved; (3) the capability is released and configured. Pass = an actual run on input-2 produces a pending field update **on the same pre-existing node ID** from the input-1 run, the update is reviewed, and after explicit accept the committed change row updates that ID's field. Evidence links or extra runs that do not show this are recorded as provider smoke only; the semantic acceptance stays open.
- **Deterministic demo test** (Playwright, `tests/e2e/activation.spec.ts`): A0–A7 on a clean local instance with A2-structural plus the A2-semantic contract fixture (each step labelled), simulated revisit by clock injection; asserts real revisions, per-input diff entries, last-seen cursor movement only on explicit ack, and export/restore digest equality (#16). A step whose dependency is not on `main` is reported as **pending (issue/PR)**, never simulated.
- **First-run instructions** in `docs/getting-started.md`; a screen **recording** of the deterministic run (local file, attached to the PR as an artifact only if it shows no private data; publication beyond the PR needs **P-5**).

### 3.6 Activation measures (definitions shared with §5)

All measures are computed inside the tester's **observation window** (§5.3) only.

| Measure | Success event (de-duplication) | Source |
| --- | --- | --- |
| Time to first value (TTFV) | First visit after consent (the window's first counted visit, stored once as `pilot_windows.first_visit_at`) → first `proposal` revision committed with ≥ 1 accepted node; once per tester. Time between consent and that first visit is not counted | Duration computed locally at the event (§5.3) and stored only as a bucket |
| Second meaningful import | First later input whose committed result includes ≥ 1 effect on an entity that existed before that input (`attach_source`, edge to an existing node, `update_node`, frontier/status change); once per tester | #6 change rows within the window |
| Review engagement | Per input: operations accepted / rejected / edited (counts only) | #6 review log within the window |
| Correction burden | Edited + rejected operations per committed operation; manual edits within 24 h touching AI-created entities | #6 review log and revisions within the window |
| Resume time | Per **visit** (a request after ≥ 30 min without activity starts a visit): visit start → first frontier action or first opening of the since-last-visit comparison (Review) in that visit; at most one value per visit; visits without such an action are counted as "no resume action". **Mark as seen alone is not a resume action**: it is counted separately (`last_seen_ack`), so opening Review without acknowledging still counts as a resume, and acknowledging without opening Review does not. **Known undercount:** the since-last-visit comparison rendered inline on `/list` (the List's own Comparison select) is not a resume action; only the map Diff Workspace opening is (design §4) | Visit start held in a single-row local state; duration computed at the event and stored only as a bucket |

**Duration buckets** (the only persisted form): `<1m`, `1–5m`, `5–15m`, `15–60m`, `1–8h`, `>8h`. Timestamps of individual actions are never stored by the measurement code.

## 4. Competitive Task Benchmark

### 4.1 Products and public claims (fetched 2026-12-09; claims only, not verified)

Only what each vendor's own page states. "Not stated" means the page did not say it — it is **not** evidence the product lacks it.

| Product | Page | Relevant public statements | Not stated on that page |
| --- | --- | --- | --- |
| Xmind (MCP) | [xmind.com/user-guide/xmind-mcp](https://xmind.com/user-guide/xmind-mcp) | MCP server lets assistants create/read/edit maps; MCP changes "saved to the same map" and "included in the file's version history"; per-tool permissions (allow / needs approval / blocked); sources kept in topic notes; assistant can "identify gaps" and "suggest next steps"; history availability depends on plan | Diff view, claim/evidence typing, self-host, prices |
| kgdiff | [kgdiff.com](https://kgdiff.com/) | "git diff for knowledge graphs"; semantic visual diff incl. merge/split/rename/move; step through, replay, mark reviewed; export an invertible delta; RDF/OBO/JSON inputs; "Open source · MIT" | Map editing, provenance, claim typing, MCP, pricing |
| InfraNodus | [infranodus.com](https://infranodus.com/) | Text → knowledge graph of topics; "content gaps"; passages behind a topic; live updates/scheduled imports (Advanced); MCP and API; plans Free / Basic / Advanced / Premium with listed prices | Version history/diff, claim typing, export formats |
| MindGraph | [mindgraph.cloud/research](https://mindgraph.cloud/research) | "Governed company memory for people and agents"; answers link to source passages; extracted claims with statuses incl. "superseded"; time-based views ("known_on", compare waves); MCP server and SDKs | Editing personal maps, diff UI, gap analysis, export, prices on that page |
| Arguma | [arguma.io](https://arguma.io/) (incl. `#features` and FAQ) | Reasoning maps with typed thoughts (question, hypothesis, fact, conclusion) and links (supports, contradicts, leads to, answered by); "Nothing in Arguma is written by AI". **Every account (free):** filters incl. untested hypotheses; export JSON / Markdown / PNG; Obsidian import/export. **Belief history:** "Every account records it; Plus shows the timeline." **Fragility report:** "Part of Plus, and open to try in the sandbox." Free: 5 maps (up to 1,000 thoughts); Plus: $6/month or $48/year | Citations, diff view, MCP/API, self-host |
| Heptabase | [heptabase.com](https://www.heptabase.com/) | Visual knowledge base (whiteboards, cards); break sources into cards "by hand or with AI"; citations into PDFs/web/YouTube/Readwise/Zotero; MCP (`api.heptabase.com/mcp`) | Version history/diff, claim typing, gap analysis, export formats, prices on that page |
| Recall | getrecall.ai (redirects to recall.it) | **Not fetched yet** — re-check at benchmark time | — |
| MindTrellis | academic | Related academic work to read before the benchmark; **not cited until read** | — |

Prices and plans are recorded with their date in the matrix; they change and are re-checked on each revisit. **Plan tiers are kept as the vendor states them**: a Plus-only capability (e.g. Arguma's belief-history timeline or fragility report) is not scored in a free-tier task cell; it is either tested in the vendor's public sandbox (labelled as such) or marked *untested — paid tier (P-3)*.

### 4.2 Tasks (same materials for every product)

Materials: the §3.2 trail only (public/synthetic). Each task has a fixed script, a stopwatch time, and a pass rubric.

| Task | What is done | Observed measures |
| --- | --- | --- |
| T1 Setup | Account/install to first empty map | Minutes, steps, required account/plan |
| T2 First map | Import input-1 | Minutes, manual fixes needed |
| T3 Incremental second input | Import input-2 into the **existing** map | Existing nodes preserved (count unchanged/edited), duplicates created, existing claims updated or linked |
| T4 Contradiction & provenance | Find the contradicted hypothesis; see who said what and the source line | Shown? attributed? one click / several / not possible |
| T5 Change review | Review what input-2 changed before it lands | Can select/reject individual changes? before/after visible? |
| T6 Manual correction | Fix two wrong items | Minutes, actions |
| T7 Resume after gap | Simulated 3-week return (input-3): find what changed and where to continue | Minutes, success, mechanism used |
| T8 Portability | Export everything and re-import elsewhere | Formats, loss (provenance/history kept?) |
| T9 Cost | Plan needed for T1–T8 | Listed price on the day; AI usage limits observed |

### 4.3 Matrix format (`docs/research/competitive-task-matrix.md`)

One row per (product, task). Columns: `date`, `product version/plan`, `status` ∈ {**observed**, **claimed** (link), **untested** (reason: no access / paid plan not approved / not applicable)}, `result`, `time`, `evidence` (screenshot path in a private location or short description; no third-party content republished), `notes`. Explorer is a row like any other, run on its current `main` commit.

- No cell is upgraded from *claimed* to *observed* without an actual run.
- "Where competitor wins" is a required section; e.g. if a product has a better diff review or smoother setup, it is written down with evidence.
- **Derived UX changes:** each proposed Explorer change cites the matrix cells that motivate it; no feature-checklist conclusions.
- Revisit cadence: on each Explorer milestone or at most every 3 months; each revisit is a dated new section, earlier results are kept.

### 4.4 Access & conduct (gated)

- Free tiers and public demos only by default. **Paid plans → P-3.** **Creating accounts on third-party services** (Jerry's identity, credentials) is done by Jerry or only after **P-3**; the designer/implementer creates none.
- Only the public/synthetic trail is uploaded to third parties. Each vendor's terms are checked for benchmarking/publication restrictions; the matrix is internal unless Jerry approves publication (**P-5**).

## 5. Consented Pilot (design only; gate **P-2**)

### 5.1 Cohort & hypotheses (proposed, not forecasts)

- Audience hypothesis: engineers, researchers and independent AI power users with **recurring** research. Proposed cohort ~20 testers, recruited only after P-2, with qualitative interviews at start, week 1 and week 4.
- **Predeclared hypotheses** (written before the first session; results reported whether confirmed or not):
  - H1: a majority of testers who complete A1 also complete a second meaningful import within 7 days.
  - H2: testers prefer "see how your understanding changes" / "Living Mind Map" framing over "AI mind map" / "knowledge graph" in a forced-choice interview question.
  - H3: correction burden falls between the first and fourth input for testers who continue.
  - H4: testers who return after ≥ 7 days use since-last-visit or frontier to resume rather than search.
  These are hypotheses to test, not targets; no threshold is claimed achieved without data.
- Drop-outs and failures are included in every denominator; the pilot never pushes testers to accept changes.

### 5.2 Metrics, observation windows and denominators

- **Enrolment and day windows.** Day 0 = the UTC day of the tester's local consent (§5.3); day *n* is the UTC day `day0 + n`. Every metric window is **half-open on UTC day boundaries**: D7 = `[day 7, day 14)`, D30 = `[day 30, day 37)`, recurring research = `[day 0, day 28)`. A window is **complete** only from 00:00 UTC of its end day (D30: day 37), because a tester can still act late on day 36.
- **Reports.** Each `pilot:report` output carries `consent_day` and `covered_through` = the last *complete* UTC day before it was generated (a report generated during day 36 covers through day 35). The pilot asks for reports on day 7, 14, 28 and **37** (the final one, on or after day 37). Interviews stay at start, week 1 and week 4.
- **Metrics:** first successful map; second meaningful import (§3.6); resume time (buckets, §3.6); weekly recurring research (≥ 1 input in ≥ 2 distinct ISO weeks of `[day 0, day 28)`); D7 retention (any active day in D7); D30 retention (any active day in D30); correction burden; cost per valid committed operation; stated willingness to pay (interview, never a payment flow).
- **Cohort cutoff.** A cohort analysis is run at a stated cutoff `C` (a UTC day). Only reports received by `C` count; for each tester the **latest valid report** is the last one received by `C` from their current observation window.
- **Per metric, every tester is in exactly one bucket**, taken in this order (the first rule that holds wins):

  | Order | Bucket | Rule |
  | --- | --- | --- |
  | 1 | `achieved` | A valid report received by `C`, generated before any withdrawal, shows the success event inside the window |
  | 2 | `withdrawn` | Consent withdrawn before the window was complete |
  | 3 | `not_achieved` | The latest valid report has `covered_through` ≥ the window's last day (D30: day 36) and shows no event |
  | 4 | `immature` | The window is not complete at `C` (`C` < window end day; e.g. a tester on day 20 for D30) |
  | 5 | `no_report` | The window is complete at `C` but no valid report covers its last day — including a tester whose last report is the day-28 one |

  Rates are shown as `achieved / (achieved + not_achieved)` **and** with the full enrolled count, so immature, withdrawn and missing testers are never hidden. A later report can only move a tester from `immature` or `no_report` to `achieved` or `not_achieved`; `achieved` never reverts.
- **Cost.** Pilot cost comes only from the tester's own permitted usage record: the per-run cost their agentaab configuration reports for their AI inputs in the window, paired with the operations of those inputs that were committed. It is reported as total cost / committed operations, with runs that produced nothing committed included in the cost. #26 benchmark costs are a separate, labelled column and never mixed in.

### 5.3 Local-first measurement & consent

- Each tester runs **their own instance** (self-host, §6) — no shared hosted service in P0 (a hosted pilot is **P-4**).
- **Off by default, explicit local opt-in.** Measurement code writes **nothing** unless both hold: the instance was started with `PILOT_MEASUREMENT=on` (never set in production or in Jerry's own instance), **and** an open observation window exists, created only by the tester running `pnpm pilot:consent` (shows the consent text, records `started_at`). Without both, every measurement hook is a no-op; a test proves zero writes.
- **One open window.** At most one window has `ended_at IS NULL` (unique partial index, §9.2); `pilot:consent` while one is open is a no-op that reports the open window. The **current window** is that open one, or, after withdrawal, the most recently ended one until `pilot:reset`.
- **Gated writes, not gated handlers.** A hook reads the open window ID once, but the write itself is a single statement that carries that ID and re-checks it in the same statement: `INSERT … SELECT … WHERE EXISTS (SELECT 1 FROM pilot_windows WHERE id = ? AND ended_at IS NULL)` (upsert for counters; the same guard on visit-state updates). A hook that read the window before a withdraw, reset or re-consent and writes afterwards therefore writes nothing: the old window is closed or gone, and a new window has a different ID, so it never receives events queued for the previous one.
- **Withdraw / reset.** `pnpm pilot:withdraw` closes the window (`ended_at`) and deletes the visit state in one batch; from its commit on, every guarded write is a no-op. `pnpm pilot:reset` deletes all measurement rows and windows in one batch. Neither touches knowledge tables.
- **Never archived, never inherited.** The pilot tables are excluded from the #16 workspace archive (§9.2): an export carries no consent state, window, counts or durations, and a restored instance starts with measurement off and no window, whatever the source instance had.
- **What is stored** (§9.2): the window, content-free day counts (`activity_days`), coarse duration buckets (`pilot_durations`) and a single-row visit state (last activity time and current visit start, overwritten, used only to compute buckets). No titles, bodies, sources, prompts, IDs or graph structure.
- **Report.** `pnpm pilot:report` reads **only the current window**: measurement rows written in it, and canonical records (revisions, review log, cursors) whose timestamps fall in `[started_at, ended_at or now]`. Activity before consent is never included. After `pilot:withdraw`, the report still covers the closed window's activity up to `ended_at` (what was consented to), and nothing after it; after `pilot:reset` there is no window and the report is empty. It is read-only on every table. Output is an aggregate JSON (§5.2 buckets, counts, day-rounded dates) that the tester **reviews and sends manually**. Nothing is transmitted automatically; there is no analytics SDK and no cross-product sharing.
- Consent form (plain language): what is measured, what is not, how to view/withdraw/delete (`pilot:report`, `pilot:withdraw`, `pilot:reset`), that interviews are notes not recordings unless separately agreed, retention of received reports (proposed: deleted 90 days after pilot end), contact for deletion. Wording and retention → **P-2**.
- Feedback and interview notes are stored in a private location chosen by Jerry; nothing about testers in this repo, PRs or issues.

### 5.4 Positioning test

Two message variants shown in interviews (A: "Living Mind Map — see how your understanding changes"; B: "AI mind map / knowledge graph from your notes"). Forced-choice and "explain back" questions; results reported with N. No public A/B and no ads.

## 6. Public Product Readiness (checklist; publication gated)

Target: complete OSS core + optional managed cloud/AI from **one codebase**; core manual editing, review, retrieval (#20, no AI) and export/restore (#16) work with no hosted account; AI only through a configured agentaab (or none).

| Item | Evidence required |
| --- | --- |
| R1 Clean self-host setup | Fresh clone → `pnpm install` → local migrations → `pnpm dev` on macOS and Linux, timed, from `docs/self-host.md` only |
| R2 Runs without AI | Full A0–A7 with `structural-import` |
| R3 Export / restore | #16 archive export → restore into a fresh instance → canonical digest equal; with pilot data collected, the archive contains no pilot table, path or row and the restored instance has measurement off and no window |
| R4 Data ownership doc | Where data lives, how to back up/delete, what (nothing) leaves the instance |
| R5 License & dependencies | Proposed license options with trade-offs for Jerry (**P-5**); `pnpm licenses list` audit; no incompatible dependency |
| R6 Security | Secrets scan of history, no default credentials, Access middleware documented for any non-local deployment, dependency audit |
| R7 Honest capabilities | README "what works today / what doesn't" table, generated from the acceptance status of each issue |
| R8 Example demo | §3.3 `pnpm demo` |
| R9 No crippling | Cloud-only features limited to hosting/ops (auth, backup, quota), not knowledge features |

**Managed pilot (separate gate P-4)** only after: real auth and tenant isolation, export/deletion, quota, backup/restore, verified ledger/entitlement via the shared commercial platform, operational support. Paid willingness and unit economics validated before expanding free usage; pricing and margins stay in private business planning, not in this repo.

## 7. P1 Follow-ups (only if pilot shows retention)

Lower-friction capture (URL/PDF, ChatGPT/Claude export import, browser extension); share an explicitly selected, reviewed and redacted snapshot with scope, preview and revoke; referral and repeat-use tests. Not designed here; no forced publication of private research; no marketplace.

## 8. Pending Jerry's Decisions (default **closed / off**)

| # | Decision | Default | Blocks |
| --- | --- | --- | --- |
| P-1 | Provider spend for the provider-backed activation smoke and semantic acceptance (cost cap, model route) | Not run | AC1 second half (semantic acceptance additionally needs #9's field-update support) |
| P-2 | Recruit real testers: cohort, consent text, retention, where notes/reports are stored | No contact, no data | AC3 |
| P-3 | Competitor paid plans and who creates third-party accounts | Free/public only; no accounts created by Claude | Untested cells in AC2 |
| P-4 | Any hosted pilot or any open surface beyond "Jerry only" | None | Hosted pilot |
| P-5 | OSS license, repo visibility, publishing the recording/matrix | Private, unpublished | OSS launch |

Production remains as decided: new `explorer` Worker + D1 behind Cloudflare Access, Jerry only, deployed after all issues pass acceptance. #29 adds **no new credential and no new open surface**; anything beyond that is P-4.

## 9. Implementation Order, D1 Migration & Release Prerequisites

### 9.1 Dependency order (checked 2026-12-09)

| Order | Item | Relation to #29 |
| --- | --- | --- |
| 0 | #6 (merged), #3 (merged slices) | Foundation |
| 1 | #7 Diff Workspace (on `main`), #8 map (8A/8B on `main`, later slices pending), #9 conversation input/Q&A (design only) | Required for A1–A6 as designed; A1/A2 can use today's import path until #9 lands |
| 2 | #20 retrieval | Required for contextual A2 (no first-400 limit) and for R2 search without AI |
| 3 | #16 export/restore | Required for A7, R3 |
| 4 | #21 tools | Only for the agent "standard" profile in the provider smoke; not needed for the deterministic flow |
| 5 | #26 | Supplies benchmark cost/quality numbers for the matrix's Explorer row, reported as a separate labelled column (§5.2); never the pilot cost metric, which comes only from testers' own usage. Trail reused as #26 seed |
| — | **#29 slice 1** | Trail fixture, empty state, demo mode, `docs/getting-started.md`, deterministic activation e2e (with what is on `main`; steps whose dependency is missing are marked pending, not faked) |
| — | **#29 slice 2** | Competitive matrix: claims table + Explorer row + free-tier observed runs (by Jerry or after P-3) |
| — | **#29 slice 3** | `pilot_measurement` migration (§9.2) with the four tables added to the #16 archive exclusion list, opt-in hooks with guarded writes, `pilot:consent`/`pilot:withdraw`/`pilot:report`/`pilot:reset`, consent doc draft, self-host checklist R1–R9 evidence |
| — | **#29 slice 4 (gated)** | Provider smoke (P-1), pilot run (P-2), publication (P-5), hosted pilot (P-4) |

### 9.2 D1 migration

**Required: yes (slice 3).** One additive file `migrations/00NN_pilot_measurement.sql`, `NN` = next free number on `main` at implementation time (currently after `0009_graph_search_index.sql`, and after any migration #21 or others add first). Renumbered before merge if needed; never edited after it has been applied.

```sql
CREATE TABLE IF NOT EXISTS pilot_windows (
  id TEXT PRIMARY KEY,
  started_at TEXT NOT NULL,          -- consent time (UTC)
  first_visit_at TEXT,               -- set once, by the window's first counted visit (TTFV start, §3.6)
  ended_at TEXT                      -- withdrawal time; NULL = open
);
-- At most one open window (§5.3). Indexes the expression, so all open rows collide.
CREATE UNIQUE INDEX IF NOT EXISTS pilot_windows_one_open ON pilot_windows ((ended_at IS NULL)) WHERE ended_at IS NULL;
CREATE TABLE IF NOT EXISTS activity_days (
  window_id TEXT NOT NULL REFERENCES pilot_windows (id) ON DELETE CASCADE,
  day TEXT NOT NULL,                 -- UTC date YYYY-MM-DD
  kind TEXT NOT NULL CHECK (kind IN ('visit','input','review','manual_edit','frontier_action','last_seen_ack','export')),
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (window_id, day, kind)
);
CREATE TABLE IF NOT EXISTS pilot_durations (
  window_id TEXT NOT NULL REFERENCES pilot_windows (id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('ttfv','resume')),
  bucket TEXT NOT NULL CHECK (bucket IN ('<1m','1-5m','5-15m','15-60m','1-8h','>8h')),
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (window_id, day, kind, bucket)
);
CREATE TABLE IF NOT EXISTS pilot_visit_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  window_id TEXT NOT NULL REFERENCES pilot_windows (id) ON DELETE CASCADE,
  last_activity_at TEXT,             -- NULL until the first counted request after consent
  visit_started_at TEXT,             -- NULL until the first visit starts
  resume_at TEXT,                    -- earliest resume action of the current visit (MIN); its bucket is written when the visit closes
  claim_token TEXT                   -- per-request token of the last state transition; makes visit/resume counting atomic (§5.3)
);
```

Content-free by construction (only enums, counts, day strings and the window/visit timestamps). Atomic once-only counting (§5.3, V5 (f)): every counted request first resolves its own visit (≥ 30 min since the last activity starts one; activity time only moves forward), then, in the **same D1 batch** (one transaction), claims the new-visit transition with one conditional `UPDATE pilot_visit_state … SET claim_token = ?`, and increments the counter only `WHERE EXISTS (SELECT 1 FROM pilot_visit_state WHERE claim_token = ?)`; a request that lost the claim matches nothing and writes nothing. A resume action only lowers `resume_at` to the earliest action time of its own visit (`visit_started_at` set and not after the request); the `resume` bucket is written once, from that row, by the batch that closes the visit (the next visit's claim, or `pilot:withdraw`). All time comparisons use integer milliseconds of ISO 8601 UTC values, never string comparison. `first_visit_at` is set by `UPDATE pilot_windows SET first_visit_at = ? WHERE id = ? AND first_visit_at IS NULL AND ended_at IS NULL` in the winning visit's batch, and the `ttfv` bucket by a single `INSERT … SELECT … WHERE NOT EXISTS (… kind = 'ttfv' …)` whose value is computed from the window's earliest qualifying `proposal` revision (not from the hook that runs first), so at most one exists per window and it always reflects the first commit. The same slice adds `pilot_windows`, `activity_days`, `pilot_durations` and `pilot_visit_state` to `EXCLUDED_TABLES` in `src/interchange/archive/codec.ts` with the reason *local pilot measurement and consent state of this instance; never archived, so a restore never inherits opt-in*. The archive coverage test (every migrated table mapped or excluded) then passes, and the archive manifest's exclusion rationale lists them. The unique index is tested on both test drivers (node:sqlite and the D1 shim). Writes happen only under the §5.3 opt-in; with `PILOT_MEASUREMENT` unset (production, Jerry's instance, CI) the tables stay empty. Deleting the rows (`pnpm pilot:reset`) has no effect on knowledge. No production data migration; rollback = stop writing (tables are ignorable).

### 9.3 Release prerequisites

None beyond the existing plan. Production leaves `PILOT_MEASUREMENT` unset, so the tables exist but are never written there; nothing reads them remotely.

## 10. ACCEPTANCE CONTRACT

### 10.1 Global gates

`pnpm test`, `pnpm typecheck`, `pnpm build`, the activation e2e on a clean instance, migration applies cleanly on a fresh and on a current-`main` local database; diff touches no `.github/`, no production `wrangler.jsonc` values.

### 10.2 Mapping to issue #29 acceptance

| Issue AC | Evidence | Gate |
| --- | --- | --- |
| **AC1** Real browser demo from clean workspace, two related inputs, real diff/explicit review, evidence and manual edit, frontier resume after simulated revisit; first-run instructions and recording; provider-backed smoke separate; limitations disclosed | Activation e2e (§3.5) with V2a (structural, real input) and V2b (labelled contract fixture) + recording + `docs/getting-started.md`; limitations section. Provider smoke attached when P-1 is approved **and** #9's `propose-graph-patch` capability is released and configured. The provider half closes only with the §3.5 provider semantic acceptance (same-ID field update produced by an actual run, reviewed, committed), which also needs #9 to ship field updates on existing nodes. Otherwise it is stated as blocked with the missing items, and the AC stays open for that half | P-1 + #9 field-update support + capability for the provider half |
| **AC2** Dated competitor matrix with observed / claimed / untested, completion/time, examples; UX changes derived from evidence | `docs/research/competitive-task-matrix.md` with §4.3 format; at minimum the claims table and the Explorer row observed; other products observed where free access allows; untested cells with reasons | P-3 for paid/account cells |
| **AC3** Real pilot feedback, consent-aware metric definitions, observed denominators, retention/second-import, cost/quality; no invented users; if blocked, record status and keep gate open; positioning compared with users | Metric definitions (§3.6, §5.2) and consent draft in repo; `pilot:report` tested on synthetic data. **Real results only after P-2**; until then the PR records "pilot not started — awaiting P-2" and the AC stays open | P-2 |
| **AC4** Self-host checklist with clean setup and export/restore evidence before OSS launch; hosted pilot and billing gated; no unapproved publication or paid infra; tests/build; prioritized next decisions | R1–R9 evidence (R3 needs #16 restore; its export half and the pilot-table exclusion are checked now by V5 (d)), `docs/self-host.md`, decision list (§8) | P-4/P-5 for launch |

### 10.3 Independent acceptance scenarios (pilot reviewer)

| # | Steps | Pass |
| --- | --- | --- |
| V1 | Fresh clone, follow `docs/self-host.md` only, run `pnpm demo` | Banner visible; sample workspace separate from default DB |
| V2a | Clean workspace (structural, no AI): import input-1, accept; import input-2. Input-2 repeats one input-1 hypothesis with the **same type, normalized title, body and claim attribution** (the match rule of `patchFromOutput` for conversation turns and `extractionToPatch`/`sameClaim` for batch import), and adds new evidence under it, giving a new acceptable edge to that node | Per-input diff shows pending `attach_source` on the input-1 node and a pending new edge to it, generated from the real input; nothing committed before explicit accept; after accept, change rows touch those pre-existing IDs |
| V2b | Submit the labelled A2 contract fixture through the #6 typed-patch path and review | Pending `update_node` on the input-1 hypothesis, applied only after explicit accept; report labels it *contract fixture — not a model run*. Proves the local review path only. Provider semantic acceptance (§3.5) listed as open until #9 ships field updates on existing nodes, P-1 is approved and the capability is configured; a provider smoke alone does not close it |
| V3 | Advance clock 3 weeks, import input-3, reopen | Since-last-visit shows only accepted changes after the cursor; cursor moves only on Mark as seen |
| V4 | Export, restore into fresh instance | Digest equal; provenance and history present |
| V5 | Synthetic pilot instance with injected clock | (a) `PILOT_MEASUREMENT` unset, or set but no consent: after a full V2–V3 run all pilot tables are empty. (b) After `pilot:consent`: visit 1 resumes 10 s after its start → `<1m`; visit 2 the same UTC day has non-resume activity every 20 min for 8 h and then a resume action → one visit, bucket `1-8h`; activity before consent is absent from the report; a second `pilot:consent` leaves exactly one open window. (c) Barrier: a hook reads the open window, then `pilot:withdraw` (and separately `pilot:reset`, and withdraw → re-consent) commits, then the hook writes → zero new rows in the old window and none in the new one; after reset the tables and the report are empty; knowledge-table hashes are unchanged by every pilot command. (d) With pilot rows present, a #16 archive export contains no pilot table, path or row; grep finds no node title or source text in any report. (e) Denominators on a synthetic cohort with cutoff `C`: tester A sends a report during day 36 (covers through day 35, no D30 activity) → D30 `immature` at `C` = day 36; A is active late on day 36 and sends the day-37 report → `achieved`; tester B's last report is day 28 and `C` = day 40 → `no_report`, not `immature`; tester C on day 20 → `immature`; tester D withdraws on day 32 → `withdrawn`; (f) **atomic once-only counting**: two concurrent first requests of a new visit → exactly one `visit` count and one visit start; a second request 1 s after the first → the same visit (timestamps compared as integer milliseconds, never as strings); two resume actions of one visit processed in reverse order across buckets (+10 min first, +30 s second) → one `resume` bucket `<1m`, from the earliest action; two first accepts whose hooks run in reverse order → one `ttfv` bucket computed from the **first** qualifying commit (e.g. commits at 4 and 6 min after the first visit → `1-5m`); a resume action arriving before the first page request, an action after exactly 30 min idle (a new visit), and an old action processed after a newer visit started (no resume, `last_activity_at` not moved back); in each case the losing request adds nothing; (g) **Review vs ack**: opening the since-last-visit Review without Mark as seen → one `resume` bucket and no `last_seen_ack`; Mark as seen without opening Review → one `last_seen_ack` and no `resume` bucket; choosing *Since last visit* in the `/list` Comparison select (inline, no navigation) → no `resume` bucket and no `POST /api/pilot/review-opened`, while clicking a List row in that mode (navigates to the map Diff Workspace) → one `resume` bucket; (h) **TTFV start**: consent at day 0 09:00, first visit day 1 10:00, first accept day 1 10:10 → `ttfv` bucket `5-15m` (from first visit), not `>8h` |

## 11. Authorization Limits

No production deployment or remote migration; no cloud resources or credentials; no paid model calls or paid competitor plans; no contact with real users and no collection of real-user or private data; no publication, license choice or repo visibility change; no `.github/workflows`. Competitor statements come only from public pages, dated, without invented gaps or "unique" claims.
