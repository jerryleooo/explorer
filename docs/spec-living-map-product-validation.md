# Spec & TD: Living Mind Map Product Validation — Activation Flow, Competitive Task Benchmark, Consented Pilot & OSS Readiness

- **Issue:** [jerryleooo/explorer#29](https://github.com/jerryleooo/explorer/issues/29) (body of 2026-12-08)
- **Product PRD:** [jerryleooo/business#97](https://github.com/jerryleooo/business/issues/97) ("Graph First, Chat as Input, Diff as Feedback")
- **Depends on (designs):** #6 [`spec-versioned-graph-diff.md`](./spec-versioned-graph-diff.md) (implemented, `15e073e`), #7 [`spec-graph-diff-workspace.md`](./spec-graph-diff-workspace.md), #8 [`spec-natural-exploration-map.md`](./spec-natural-exploration-map.md), #9 [`spec-conversation-map-ingestion.md`](./spec-conversation-map-ingestion.md), #3 [`spec-source-claim-attribution.md`](./spec-source-claim-attribution.md) / [`spec-attribution-completion.md`](./spec-attribution-completion.md), #16 [`spec-open-graph-format.md`](./spec-open-graph-format.md) (merged `af837cd`), #20 [`spec-graph-context-retrieval.md`](./spec-graph-context-retrieval.md) (merged `bce575d`), #21 [`spec-graph-tool-api-mcp.md`](./spec-graph-tool-api-mcp.md) (merged `9597023`), #26 [`spec-graph-agent-eval-env.md`](./spec-graph-agent-eval-env.md) (merged `7c21dc8`).
- **Not blocking P0 (per issue):** #15, #17, #18, P1 embeddings.
- **Status:** Design Review (Stage 1), draft 1.

## 1. Product Boundary & Goal

Explorer's proposition is a **living, user-owned knowledge map**: it keeps how reasoning evolved and where exploration can resume. "AI mind-map generation" alone is not the proposition, and several products already overlap with parts of it (§4.1). #29 validates the proposition with evidence instead of claims:

1. **Activation (P0, product work):** a new user gets real value from a clean workspace through a second related input, not only a first diagram (§3).
2. **Competitive task benchmark:** the same permitted materials and tasks run against representative alternatives and Explorer, with observed vs. claimed vs. untested cells, dated (§4).
3. **Consented pilot:** a small dogfood cohort with predeclared hypotheses and consent-aware metrics (§5). **Gated — no real user is contacted or recorded without Jerry's approval.**
4. **Public readiness:** an OSS-core self-host checklist with clean setup and export/restore evidence; hosted pilot and billing separately gated (§6). **No publication is authorized.**

Whether any of this blocks first launch is **not decided here** (being asked of Jerry separately).

### 1.1 Current state (checked 2026-12-09 against `main` @ `7c21dc8`)

- Import of pasted/dropped notes and AI conversations into a draft proposal, review, accept, frontier home, focused graph, perspective filter, export JSON (`README.md`).
- In code on `main`: #6 revisions/diffs/last-seen cursor; #7 Graph Diff workspace on the map (PR #19, `1cba103`); #8 layout engine 8A (PR #30) and map presentation store 8B (PR #38, migration `0005_map_presentation.sql`); #3 S1+S2 (PR #31).
- Merged designs without implementation: #9, #16, #20, #21, #26.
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
| A2 | Imports a **related second source** → sees contextual additions, **updates to existing nodes**, links, and evidence attached to existing claims | #20 retrieval for context, #9 patch production, #6 typed ops | Hint pointing at "changed" vs "new" |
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

- **Deterministic demo test** (Playwright, `tests/e2e/activation.spec.ts`): A0–A7 on a clean local instance with `structural-import`, simulated revisit by clock injection; asserts real revisions, per-input diff entries, last-seen cursor movement only on explicit ack, and export/restore digest equality (#16).
- **Provider-backed smoke** (separately, gated by **P-1** in §8): the same flow with the real agentaab capability; records capability release, model, trace IDs, cost; reports limitations. Not run without approval.
- **First-run instructions** in `docs/getting-started.md`; a screen **recording** of the deterministic run (local file, attached to the PR as an artifact only if it shows no private data; publication beyond the PR needs **P-5**).

### 3.6 Activation measures (definitions shared with §5)

| Measure | Definition (from canonical data, no content) |
| --- | --- |
| Time to first value (TTFV) | Workspace created → first `proposal` revision committed with ≥ 1 accepted node |
| Second meaningful import | A later input whose committed result includes ≥ 1 effect on an entity that existed before that input (update, link, attach_source, frontier/status change) — computed from #6 change rows, not node count |
| Review engagement | Per input: operations accepted / rejected / edited (counts only) |
| Correction burden | Edited + rejected operations per committed operation; manual edits within 24 h touching AI-created entities |
| Resume time | Return visit → first action on a frontier or since-last-visit review |

## 4. Competitive Task Benchmark

### 4.1 Products and public claims (fetched 2026-12-09; claims only, not verified)

Only what each vendor's own page states. "Not stated" means the page did not say it — it is **not** evidence the product lacks it.

| Product | Page | Relevant public statements | Not stated on that page |
| --- | --- | --- | --- |
| Xmind (MCP) | [xmind.com/user-guide/xmind-mcp](https://xmind.com/user-guide/xmind-mcp) | MCP server lets assistants create/read/edit maps; MCP changes "saved to the same map" and "included in the file's version history"; per-tool permissions (allow / needs approval / blocked); sources kept in topic notes; assistant can "identify gaps" and "suggest next steps"; history availability depends on plan | Diff view, claim/evidence typing, self-host, prices |
| kgdiff | [kgdiff.com](https://kgdiff.com/) | "git diff for knowledge graphs"; semantic visual diff incl. merge/split/rename/move; step through, replay, mark reviewed; export an invertible delta; RDF/OBO/JSON inputs; "Open source · MIT" | Map editing, provenance, claim typing, MCP, pricing |
| InfraNodus | [infranodus.com](https://infranodus.com/) | Text → knowledge graph of topics; "content gaps"; passages behind a topic; live updates/scheduled imports (Advanced); MCP and API; plans Free / Basic / Advanced / Premium with listed prices | Version history/diff, claim typing, export formats |
| MindGraph | [mindgraph.cloud/research](https://mindgraph.cloud/research) | "Governed company memory for people and agents"; answers link to source passages; extracted claims with statuses incl. "superseded"; time-based views ("known_on", compare waves); MCP server and SDKs | Editing personal maps, diff UI, gap analysis, export, prices on that page |
| Arguma | [arguma.io](https://arguma.io/) | Reasoning maps with typed thoughts (question, hypothesis, fact, conclusion) and links (supports, contradicts, leads to, answered by); "Belief history"; fragility report / untested filter; export JSON / Markdown / PNG, Obsidian import/export; "Nothing in Arguma is written by AI"; Free and Plus plans with prices | Citations, diff view, MCP/API, self-host |
| Heptabase | [heptabase.com](https://www.heptabase.com/) | Visual knowledge base (whiteboards, cards); break sources into cards "by hand or with AI"; citations into PDFs/web/YouTube/Readwise/Zotero; MCP (`api.heptabase.com/mcp`) | Version history/diff, claim typing, gap analysis, export formats, prices on that page |
| Recall | getrecall.ai (redirects to recall.it) | **Not fetched yet** — re-check at benchmark time | — |
| MindTrellis | academic | Related academic work to read before the benchmark; **not cited until read** | — |

Prices and plans are recorded with their date in the matrix; they change and are re-checked on each revisit.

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

### 5.2 Metrics (cohort denominators always shown)

First successful map; second meaningful import (§3.6); time to resume topic; weekly recurring research (≥ 1 input in ≥ 2 distinct ISO weeks of the first 4); D7/D30 retention (any active day in day 7–13 / 30–36 after first activity, over all enrolled testers); correction burden; cost per valid committed operation (from agentaab trace when AI is used); stated willingness to pay (interview, never a payment flow).

### 5.3 Local-first measurement & consent

- Each tester runs **their own instance** (self-host, §6) — no shared hosted service in P0 (a hosted pilot is **P-4**).
- Measurement uses canonical tables (revisions, proposals, operations decisions, cursors) plus one new **content-free** table `activity_days` (§9.2): day, coarse activity kinds, counts. No titles, bodies, sources, prompts or graph structure.
- `pnpm pilot:report` produces an aggregate JSON (the metrics above, counts and timestamps rounded to day) that the tester **reviews and sends manually**. Nothing is transmitted automatically; there is no analytics SDK, no cross-product sharing.
- Consent form (plain language): what is measured, what is not, how to view/delete the local record (`pnpm pilot:reset`), that interviews are notes not recordings unless separately agreed, retention of received reports (proposed: deleted 90 days after pilot end), contact for deletion. Wording and retention → **P-2**.
- Feedback and interview notes are stored in a private location chosen by Jerry; nothing about testers in this repo, PRs or issues.

### 5.4 Positioning test

Two message variants shown in interviews (A: "Living Mind Map — see how your understanding changes"; B: "AI mind map / knowledge graph from your notes"). Forced-choice and "explain back" questions; results reported with N. No public A/B and no ads.

## 6. Public Product Readiness (checklist; publication gated)

Target: complete OSS core + optional managed cloud/AI from **one codebase**; core manual editing, review, retrieval (#20, no AI) and export/restore (#16) work with no hosted account; AI only through a configured agentaab (or none).

| Item | Evidence required |
| --- | --- |
| R1 Clean self-host setup | Fresh clone → `pnpm install` → local migrations → `pnpm dev` on macOS and Linux, timed, from `docs/self-host.md` only |
| R2 Runs without AI | Full A0–A7 with `structural-import` |
| R3 Export / restore | #16 archive export → restore into a fresh instance → canonical digest equal |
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
| P-1 | Provider spend for the provider-backed activation smoke (cost cap, model route) | Not run | AC1 second half |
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
| 5 | #26 | Supplies cost/quality numbers for the matrix's Explorer row and the pilot cost metric; trail reused as #26 seed |
| — | **#29 slice 1** | Trail fixture, empty state, demo mode, `docs/getting-started.md`, deterministic activation e2e (with what is on `main`; steps whose dependency is missing are marked pending, not faked) |
| — | **#29 slice 2** | Competitive matrix: claims table + Explorer row + free-tier observed runs (by Jerry or after P-3) |
| — | **#29 slice 3** | `activity_days` migration, `pilot:report`/`pilot:reset`, consent doc draft, self-host checklist R1–R9 evidence |
| — | **#29 slice 4 (gated)** | Provider smoke (P-1), pilot run (P-2), publication (P-5), hosted pilot (P-4) |

### 9.2 D1 migration

**Required: yes (slice 3).** One additive file `migrations/00NN_activity_days.sql`, `NN` = next free number on `main` at implementation time, after every migration then present (including #3, #8, #9, #16, #20, #21 migrations). Renumbered before merge if needed; never edited after it has been applied.

```sql
CREATE TABLE IF NOT EXISTS activity_days (
  day TEXT NOT NULL,                 -- UTC date YYYY-MM-DD
  kind TEXT NOT NULL CHECK (kind IN ('visit','input','review','manual_edit','frontier_action','last_seen_ack','export')),
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, kind)
);
```

Content-free by construction (no text columns besides the enum). Written by an upsert in the existing handlers; deleting the table's rows (`pnpm pilot:reset`) has no effect on knowledge. No production data migration; rollback = stop writing (table is ignorable).

### 9.3 Release prerequisites

None beyond the existing plan. The activity table is local to each instance; production (Jerry only) may write it but nothing reads it remotely.

## 10. ACCEPTANCE CONTRACT

### 10.1 Global gates

`pnpm test`, `pnpm typecheck`, `pnpm build`, the activation e2e on a clean instance, migration applies cleanly on a fresh and on a current-`main` local database; diff touches no `.github/`, no production `wrangler.jsonc` values.

### 10.2 Mapping to issue #29 acceptance

| Issue AC | Evidence | Gate |
| --- | --- | --- |
| **AC1** Real browser demo from clean workspace, two related inputs, real diff/explicit review, evidence and manual edit, frontier resume after simulated revisit; first-run instructions and recording; provider-backed smoke separate; limitations disclosed | Activation e2e (§3.5) output + recording + `docs/getting-started.md`; limitations section. Provider smoke attached when P-1 approved; otherwise stated as blocked and the AC stays open for that half | P-1 for the provider half |
| **AC2** Dated competitor matrix with observed / claimed / untested, completion/time, examples; UX changes derived from evidence | `docs/research/competitive-task-matrix.md` with §4.3 format; at minimum the claims table and the Explorer row observed; other products observed where free access allows; untested cells with reasons | P-3 for paid/account cells |
| **AC3** Real pilot feedback, consent-aware metric definitions, observed denominators, retention/second-import, cost/quality; no invented users; if blocked, record status and keep gate open; positioning compared with users | Metric definitions (§3.6, §5.2) and consent draft in repo; `pilot:report` tested on synthetic data. **Real results only after P-2**; until then the PR records "pilot not started — awaiting P-2" and the AC stays open | P-2 |
| **AC4** Self-host checklist with clean setup and export/restore evidence before OSS launch; hosted pilot and billing gated; no unapproved publication or paid infra; tests/build; prioritized next decisions | R1–R9 evidence (R3 needs #16 merged), `docs/self-host.md`, decision list (§8) | P-4/P-5 for launch |

### 10.3 Independent acceptance scenarios (pilot reviewer)

| # | Steps | Pass |
| --- | --- | --- |
| V1 | Fresh clone, follow `docs/self-host.md` only, run `pnpm demo` | Banner visible; sample workspace separate from default DB |
| V2 | Clean workspace: import input-1, accept; import input-2 | Per-input diff shows ≥ 1 update/link on a pre-existing entity; nothing committed before explicit accept |
| V3 | Advance clock 3 weeks, import input-3, reopen | Since-last-visit shows only accepted changes after the cursor; cursor moves only on Mark as seen |
| V4 | Export, restore into fresh instance | Digest equal; provenance and history present |
| V5 | `pnpm pilot:report` on the V2–V3 instance | Aggregate only; grep finds no node title or source text |

## 11. Authorization Limits

No production deployment or remote migration; no cloud resources or credentials; no paid model calls or paid competitor plans; no contact with real users and no collection of real-user or private data; no publication, license choice or repo visibility change; no `.github/workflows`. Competitor statements come only from public pages, dated, without invented gaps or "unique" claims.
