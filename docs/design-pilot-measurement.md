# Design: pilot measurement and self-host checklist (#29 slice 3) — design and migration plan only

- **Issue / spec:** [#29](https://github.com/jerryleooo/explorer/issues/29); `docs/spec-living-map-product-validation.md` §3.6, §5.2–§5.3, §6, §9.2, §10.3 V5.
- **Status:** design for review, 2026-12-10. **Nothing is implemented, no migration file is added by this PR, no measurement code exists, and nothing is collected.** Everything below is default **off**; real testers need **P-2** (closed).
- **Scope of this document:** how slice 3 will be built so that the spec's guarantees (§5.3) hold, which migration number it takes, and what stays out. The spec stays the source of truth for table shapes (§9.2), metrics (§5.2) and consent semantics (§5.3); this document does not change them. Where it adds a decision, it says so and flags it for Jerry or the reviewer.

## 1. What slice 3 delivers (when implemented)

1. `migrations/00NN_pilot_measurement.sql` — the four tables of spec §9.2, additive, content-free.
2. The four table names added to `EXCLUDED_TABLES` in `src/interchange/archive/codec.ts` with the spec's reason string.
3. A `PilotRecorder` with opt-in hooks at a small, fixed set of call sites; a no-op unless both gates of §5.3 hold.
4. CLI: `pnpm pilot:consent`, `pilot:withdraw`, `pilot:report`, `pilot:reset`.
5. Consent text draft (`docs/pilot-consent.md`) and `docs/self-host.md` with the R1–R9 evidence table (R3 restore half and R5/R6 audits as far as they can be done without P-5).
6. Tests for V5 (a)–(e) on synthetic data with an injected clock. No real tester data, ever, in the repo.

## 2. Migration number plan

| Item | Plan |
| --- | --- |
| Current head of `main` | `0009_graph_search_index.sql` (checked 2026-12-10 against `origin/main` @ `9468315`) |
| In flight | Only [#56](https://github.com/jerryleooo/explorer/pull/56) (#21) adds one: `0010_agent_tool_grants.sql`, and it also edits `EXCLUDED_TABLES` in the same file this slice edits. All other open branches carry no migration (checked by diffing every remote branch's `migrations/` against `main`) |
| This slice's number | **The next free number on `main` at the moment this slice is rebased for merge**: `0010_pilot_measurement.sql` if #56 has not merged, `0011_pilot_measurement.sql` if it has. It is chosen at merge, not now; the file is renumbered in the PR before merge and never edited after it has been applied anywhere |
| Collision rule | If another migration lands first, rename, re-run `pnpm db:migrate:local` from an empty and from a current-`main` database, and resolve the `EXCLUDED_TABLES` conflict by keeping both sets of entries |
| Where it runs | Local D1 only (`pnpm db:migrate:local`). No `--remote`, no production, no Cloudflare resource creation, nothing in `explorer-preview` |
| Rollback | Stop writing; the tables are ignorable. `pnpm pilot:reset` empties them. They are never read remotely |

**Decision flagged (D-1): instance-wide tables.** Every other table carries `workspace_id`. The spec's four tables do not: consent and measurement belong to the instance, and the archive excludes them whatever the workspace. The design keeps the spec's shape (one instance, one tester, one open window). If the instance ever hosts several workspaces, one consent would cover all of them; that is acceptable for self-hosted P0 and is the reason a hosted pilot stays behind P-4.

## 3. Gates: off unless two independent things are true

1. **Instance flag.** `PILOT_MEASUREMENT=on` in the *local* environment that starts the app. It is never set in production, in Jerry's own instance, in CI or in the demo.
2. **Consent window.** An open `pilot_windows` row, created only by `pnpm pilot:consent` after the tester sees the consent text.

**Decision flagged (D-2): where the recorder can exist.** The recorder is constructed only in the local entries (`worker/dev.ts`, and a `pnpm pilot`-style local entry if one is needed), never in `worker/index.ts`. A test in the style of `tests/access.test.ts` asserts the deployed entry's import graph contains no recorder, so "production leaves it unset" is enforced by construction and not by configuration alone. Consequence: a tester must run the local entry (self-host as in `docs/getting-started.md`), which is what §5.3 already assumes ("their own instance"). If a tester should instead run the Access-protected deployed entry, that reopens D-2 and needs Jerry.

`createApp(authenticate, { ai, demo, pilot })` takes the recorder as an option with a no-op default, the same seam `demo` uses, so the app code never branches on environment variables itself.

## 4. Hooks: a fixed list, content-free by signature

The recorder interface accepts **only enums and counts**; there is no parameter that can carry text, an ID or a timestamp from the caller.

| Hook | Called from | Writes (when open window) |
| --- | --- | --- |
| `visit()` | request middleware on `GET /api/graph` and `GET /api/cursors/last_seen` (the first thing the app loads), **only for requests from the web app**: `web/api.ts` adds a fixed `X-Explorer-Client: web` header to every call, and the middleware ignores requests without it (D-5) | visit-state update; `activity_days(kind=visit)` on a new visit |
| `input()` | after a conversation turn or import creates a proposal | `activity_days(kind=input)` |
| `review()` | after accept/reject/edit decisions are committed | `activity_days(kind=review)` (count of operations decided); and, the first time in the window that a commit yields a `proposal` revision with ≥ 1 accepted node, the one `ttfv` bucket (D-4) |
| `manualEdit()` | after a manual node/edge/layout-free edit revision | `activity_days(kind=manual_edit)` |
| `frontierAction()` | after a frontier set/clear/touch | `activity_days(kind=frontier_action)`; resume bucket (below) |
| `reviewOpened()` | `POST /api/pilot/review-opened` (empty body), sent by the web app when the Diff Workspace opens the since-last-visit comparison (`/map?view=diff&compare=last_seen`) — **not** when the Home *What's changed* card fetches its summary. The route exists only when the recorder is constructed (local entries, D-2) and is otherwise 404 | resume bucket (below); no `activity_days` kind |
| `lastSeenAck()` | after `POST /cursors/last_seen/ack` | `activity_days(kind=last_seen_ack)` only — **never** a resume bucket |
| `export()` | after an archive/snapshot export succeeds | `activity_days(kind=export)` |

Hooks run **after** the knowledge write has committed and swallow their own errors: a failing or slow recorder can never fail, delay or roll back a user action, and a missing table (migration not applied) logs nothing and writes nothing.

**Visits and durations** follow §3.6: a request after ≥ 30 min without activity starts a visit; the first frontier action or opening of the since-last-visit Review in a visit stores one `resume` bucket for that visit (visit start → event); `ttfv` is stored once, by `review()` after the accept that commits the window's first `proposal` revision with ≥ 1 accepted node, measured from the window's `first_visit_at` (D-4). Only buckets are persisted; the visit start and last activity live in the single-row `pilot_visit_state` (created by `pilot:consent` with no activity yet, so the first counted request starts a visit), overwritten, deleted by `withdraw`.

**Atomic once-only counting (spec §9.2, V5 (f)).** The window guard alone would let two near-simultaneous requests both read "no visit yet" and both count, and an unbound resume claim could land on the wrong visit. So each counted request runs **one D1 batch** (one transaction; D1 serializes writes), with `:now` = the server's receipt time of that request and `:token` = a random per-request value (not content):

1. **Resolve the request's own visit first — every counted request, including `reviewOpened()` and `frontierAction()`.** A Review POST or a frontier action can arrive before the first `GET`, or on a page left idle for an hour; it must belong to the visit its own receipt time falls in, not to whatever state the row happens to hold.
   - *Start a visit* if none is running at `:now`: `UPDATE pilot_visit_state SET visit_started_at = :now, resume_recorded = 0, claim_token = :token WHERE id = 1 AND window_id = :w AND (last_activity_at IS NULL OR :now >= datetime(last_activity_at, '+30 minutes')) AND EXISTS (open window :w)` — the boundary is **≥ 30 min** as in §3.6;
   - *count it* only for the winner: `INSERT INTO activity_days … SELECT … WHERE EXISTS (SELECT 1 FROM pilot_visit_state WHERE claim_token = :token) ON CONFLICT … count + 1`, and `UPDATE pilot_windows SET first_visit_at = :now WHERE id = :w AND first_visit_at IS NULL AND ended_at IS NULL AND EXISTS (… claim_token = :token)`;
   - *touch monotonically*: `UPDATE pilot_visit_state SET last_activity_at = MAX(COALESCE(last_activity_at, :now), :now) WHERE id = 1 AND window_id = :w AND EXISTS (open window :w)`, so a late-processed request never moves activity back in time.
2. **Resume, bound to that visit.** For `reviewOpened()` / `frontierAction()`, in the same batch: `UPDATE pilot_visit_state SET resume_recorded = 1, claim_token = :token WHERE id = 1 AND window_id = :w AND resume_recorded = 0 AND visit_started_at IS NOT NULL AND visit_started_at <= :now AND EXISTS (open window :w)`; then the `resume` bucket is inserted **from that same row**, `SELECT … CASE … (julianday(:now) - julianday(visit_started_at)) … FROM pilot_visit_state WHERE claim_token = :token`, so the duration is computed in the transaction from the visit that was claimed. Consequences:
   - an action that arrives before the first `GET` starts the visit itself (step 1) and its resume is ~0 s (`<1m`), not a claim on an unset row;
   - an action on a page idle ≥ 30 min starts a new visit (step 1) and is that visit's resume;
   - a request received *before* a newer visit started but processed *after* it (`:now < visit_started_at`) matches nothing: it can neither claim the new visit's resume nor revive the old one, so it is dropped — an undercount of at most one late action, never a misattribution.
3. **TTFV from the first qualifying commit, not the first hook.** Hooks run after their own commit, so two accepts' hooks can finish out of order. The `ttfv` statement therefore ignores which hook it is in and computes the bucket from authoritative data: the **earliest** `proposal` revision of the window (`created_at >= started_at`, lowest `seq`) that added ≥ 1 accepted node, minus `first_visit_at` — `INSERT INTO pilot_durations … SELECT <bucket of (that revision's created_at − first_visit_at)> … WHERE NOT EXISTS (… kind = 'ttfv') AND first_visit_at IS NOT NULL AND EXISTS (open window :w)`. Whichever hook writes first writes the same bucket; later ones match `NOT EXISTS` and write nothing. Revision `seq` is assigned at commit, so a hook running after commit *n* always sees every commit before *n*.

Tests (V5 (f)), each asserting **the bucket value**, not only the count: two concurrent first requests → one visit, one count; two concurrent resume actions → one `resume` bucket with the value from the claimed visit's start; two accepts whose hooks run in **reverse order**, the first commit at 4 min after first visit and the second at 6 min → one `ttfv` bucket `1-5m` (from the first commit), not `5-15m`; a Review POST before the first `GET` → visit counted once, resume `<1m`; an action after exactly 30 min idle on the same page → a new visit; an old action processed after a newer visit started → no resume, no change to `last_activity_at`.

**TTFV start (D-4, decided).** Spec §3.6 measures TTFV from the first visit after consent, and that definition is kept: consent and first use can be a day apart, and counting that gap would distort the metric. Because `pilot_visit_state` is overwritten per visit, the first visit is kept in a write-once column, `pilot_windows.first_visit_at`, added to the §9.2 DDL together with this design (set in the winning new-visit batch above). V5 (h) checks consent, first visit and first accept at three different times.

**Which requests count as a visit (clarification D-5).** Only the web app's own calls count: `visit()` fires only for requests carrying `X-Explorer-Client: web`, which `web/api.ts` sets. Scripts, `curl`, #21 agent tools and Playwright `request` contexts do not send it and are not visits; a browser e2e that drives the web app does count, which is intended. The header is a measurement filter, not a security control: anyone with local access can send it, and the only effect is on their own local counts.

**Resume trigger rule (D-3).** §3.6 says "first frontier action or since-last-visit review". The implementation maps that to exactly two recording points: `frontierAction()` and `reviewOpened()` (opening the since-last-visit comparison). **Mark as seen is not a resume action**: activation A6b shows that opening Review does not acknowledge the cursor, so treating `lastSeenAck()` as the trigger would miss testers who look and leave, and credit testers who dismiss without looking. `lastSeenAck()` keeps its own `last_seen_ack` count. V5 (g) covers both paths.

**Every write is one guarded statement** carrying the window id and re-checking it (`INSERT … SELECT … WHERE EXISTS (SELECT 1 FROM pilot_windows WHERE id = ? AND ended_at IS NULL)`, counters as upserts), per §5.3, so a hook that read the window before a withdraw/reset/re-consent writes nothing. This is tested with the barrier in V5 (c).

## 5. CLI and report

- `pilot:consent` prints the consent text, requires typing an explicit confirmation, then inserts the window; a second call with a window open is a no-op that prints the open window.
- `pilot:withdraw` closes the window and deletes the visit state in one batch. `pilot:reset` deletes all measurement rows and windows in one batch. Neither touches a knowledge table (V5 (c): knowledge-table hashes unchanged).
- `pilot:report` is read-only. It reads the current window's measurement rows plus canonical records (revisions, review log, cursors) with timestamps in `[started_at, ended_at or now]`, and prints aggregate JSON with `consent_day`, `covered_through`, §5.2 buckets, counts, day-rounded dates. It prints to stdout for the tester to review and send by hand. **No network call, no analytics SDK, no automatic transmission.** A test greps the diff and the report for node titles and source text.
- The cohort analysis (§5.2 buckets `achieved / withdrawn / not_achieved / immature / no_report`) is a pure function over received reports and a cutoff day; it is tested on a synthetic cohort (V5 (e)) and runs only on files Jerry chooses to feed it. It reads nothing from any instance.

## 6. Archive exclusion

The four names go into `EXCLUDED_TABLES` with the spec's reason: *local pilot measurement and consent state of this instance; never archived, so a restore never inherits opt-in*. The existing coverage test (every migrated table is mapped or excluded) must pass; V5 (d) adds: with pilot rows present, an archive export contains no pilot table, path or row, and a restored instance starts with measurement off and no window.

## 7. Self-host checklist (R1–R9)

`docs/self-host.md` is written from a fresh clone and timed on macOS and Linux (R1), reuses `docs/getting-started.md`, and records the evidence column of spec §6 per item. Status today, from `main` @ `9468315`:

| Item | Status now | Needs |
| --- | --- | --- |
| R1 Clean self-host setup | partly: `docs/getting-started.md` exists; not timed on Linux | a Linux run |
| R2 Runs without AI | done: activation e2e is structural-only (29 tests) | — |
| R3 Export / restore | export validated (A7); restore engine on `main` (#59) but activation A7-restore not re-run | one restore acceptance run |
| R4 Data ownership doc | not written | text only |
| R5 License & dependencies | not started | **P-5** for the license choice; the `pnpm licenses list` audit can be done now |
| R6 Security | not started | secrets scan of history, dependency audit; Access middleware doc exists in specs |
| R7 Honest capabilities | not written | README table from acceptance status |
| R8 Example demo | done: `pnpm demo` (PR #55) | — |
| R9 No crippling | by design; needs a line in `self-host.md` | — |

## 8. Out of scope and stays closed

No recruiting or contact with any tester, no real measurement, no hosted pilot (P-4), no publication (P-5), no provider smoke (P-1), no third-party accounts (P-3), no deployment, no remote migration, no change to `.github/` or production `wrangler.jsonc`.

## 9. Open points for review

1. **D-1** instance-wide tables, **D-2** recorder only in local entries, **D-3** the two resume triggers, **D-4** TTFV measured from the first visit (`first_visit_at`), **D-5** only web-app requests are visits — accept or amend.
2. Visit threshold: §3.6 fixes 30 min; V5 (b) needs a gap larger than the 20-min activity cadence, which 30 min satisfies.
3. Visits are detected on the web app's API calls (D-5), not on route loads, so a stale tab that polls nothing does not count as a visit and non-browser API clients never do.
4. Retention of received reports (proposed 90 days after pilot end) is a P-2 text decision and is not encoded anywhere.
