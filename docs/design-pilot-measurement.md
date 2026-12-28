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
| Current head of `main` | `0012_capture_connections.sql` (re-checked 2026-12-28 against `origin/main` @ `8601d06`; #21 `0010_agent_tool_grants.sql`, #42 `0011_agent_capture.sql` and #110 `0012_capture_connections.sql` have landed since the 2026-12-10 check) |
| In flight | Any open branch that adds a migration or edits `EXCLUDED_TABLES` (`src/interchange/archive/codec.ts`) is re-checked when this slice is rebased for merge |
| This slice's number | **The next free number on `main` at the moment this slice is rebased for merge**: `0013_pilot_measurement.sql` as of `8601d06`. It is chosen at merge, not now; the file is renumbered if another migration lands first |
| Collision rule | If another migration lands first, rename, re-run `pnpm db:migrate:local` from an empty and from a current-`main` database, and resolve the `EXCLUDED_TABLES` conflict by keeping both sets of entries |
| Where it runs | Local D1 only (`pnpm db:migrate:local`). No `--remote`, no production, no Cloudflare resource creation, nothing in `explorer-preview` |
| Rollback | Stop writing; the tables are ignorable. `pnpm pilot:reset` empties them. They are never read remotely |

**Decision flagged (D-1): instance-wide tables.** Every other table carries `workspace_id`. The spec's four tables do not: consent and measurement belong to the instance, and the archive excludes them whatever the workspace. The design keeps the spec's shape (one instance, one tester, one open window). If the instance ever hosts several workspaces, one consent would cover all of them; that is acceptable for self-hosted P0 and is the reason a hosted pilot stays behind P-4.

## 3. Gates: off unless two independent things are true

1. **Instance flag.** `PILOT_MEASUREMENT=on` in the *local* environment that starts the app. It is never set in production, in Jerry's own instance, in CI or in the demo.
2. **Consent window.** An open `pilot_windows` row, created only by `pnpm pilot:consent` after the tester sees the consent text.

**Decision flagged (D-2): where the recorder can exist.** The recorder is constructed only in the local entries (`worker/dev.ts`, and a `pnpm pilot`-style local entry if one is needed), never in `worker/index.ts`. A test in the style of `tests/access.test.ts` asserts the deployed entry's import graph contains no recorder, so "production leaves it unset" is enforced by construction and not by configuration alone. Consequence: a tester must run the local entry (self-host as in `docs/getting-started.md`), which is what §5.3 already assumes ("their own instance"). If a tester should instead run the Access-protected deployed entry, that reopens D-2 and needs Jerry.

`createApp(authenticate, { ai, answerer, demo, tools, capture, pilot })` (the option set on `main` @ `8601d06` plus `pilot`) takes the recorder as an option with a no-op default, the same seam `tools` and `capture` use (`DISABLED_TOOLS`, `DISABLED_CAPTURE`); `worker/index.ts` and `worker/demo.ts` never pass it, so the app code never branches on environment variables itself.

## 4. Hooks: a fixed list, content-free by signature

The recorder interface accepts **only enums and counts**; there is no parameter that can carry text, an ID or a timestamp from the caller.

| Hook | Called from | Writes (when open window) |
| --- | --- | --- |
| `visit()` | request middleware on `GET /api/graph`, which `web/store.tsx` loads at app start for every shell page (the web app no longer calls `GET /api/cursors/last_seen` on `main`, so that route is not a visit trigger), **only for requests from the web app**: `web/api.ts` adds a fixed `X-Explorer-Client: web` header to every call, and the middleware ignores requests without it (D-5) | visit-state update; `activity_days(kind=visit)` on a new visit |
| `input()` | after a proposal is created by a conversation turn, an import, or an agent capture (#42 capture upload, #110 MCP capture connection; both compile through the #9 turn in `src/capture/captureService.ts`); the hook sits at that shared proposal-creation point, so a capture counts as `input` but, carrying no `X-Explorer-Client: web` header, never as a visit (D-5) | `activity_days(kind=input)` |
| `review()` | after accept/reject/edit decisions are committed | `activity_days(kind=review)` (count of operations decided); and, the first time in the window that a commit yields a `proposal` revision with ≥ 1 accepted node, the one `ttfv` bucket (D-4) |
| `manualEdit()` | after a manual node/edge/layout-free edit revision | `activity_days(kind=manual_edit)` |
| `frontierAction()` | after a frontier set/clear/touch | `activity_days(kind=frontier_action)`; resume bucket (below) |
| `reviewOpened()` | `POST /api/pilot/review-opened` (empty body), sent by the web app when the Diff Workspace opens the since-last-visit comparison (`/map?view=diff&compare=last_seen`). On `main` that one mount is reached from the top bar's Review menu row (`shell.openReview("last_seen")`, `web/shell/TopBar.tsx`), the map's What's changed chip (`LAST_SEEN_PATH`, `web/diff/WhatsChanged.tsx`), a List row clicked while the List compares since last visit (its `mapHref` navigates to `/map?view=diff&compare=last_seen&sel=…`, `web/list/ListPage.tsx`), or switching the Comparison Bar to *Since last visit* inside the Diff Workspace; all fire it once per opening. It is **not** sent when the Review menu or the chip only fetches its summary count (`api.comparisonView("compare=last_seen")`), nor when the Review menu merely opens (#61 §8). **Known undercount (decided here, not a hook):** choosing *Since last visit* in the List's own Comparison select renders the comparison inline on `/list` (`onCompare` → `update({ compare: "last_seen" })`, no navigation) and is **not** a `reviewOpened()` entry; adding it would mean editing #8's `web/list/*`, which needs the 8C owner's ack and is out of this slice. A visit whose only resume-like action is that inline List comparison is counted as "no resume action"; spec §3.6's resume row carries the same limit. The implementing PR adds this exact route to the `watchKnowledgeWrites` allowlist in `e2e/helpers.ts` (#61 §5). The route exists only when the recorder is constructed (local entries, D-2) and is otherwise 404 | resume bucket (below); no `activity_days` kind |
| `lastSeenAck()` | after `POST /cursors/last_seen/ack` | `activity_days(kind=last_seen_ack)` only — **never** a resume bucket |
| `export()` | after an archive/snapshot export succeeds | `activity_days(kind=export)` |

Hooks run **after** the knowledge write has committed and swallow their own errors: a failing or slow recorder can never fail, delay or roll back a user action, and a missing table (migration not applied) logs nothing and writes nothing.

**Visits and durations** follow §3.6: a request after ≥ 30 min without activity starts a visit; the first frontier action or opening of the since-last-visit Review in a visit stores one `resume` bucket for that visit (visit start → event); `ttfv` is stored once, by `review()` after the accept that commits the window's first `proposal` revision with ≥ 1 accepted node, measured from the window's `first_visit_at` (D-4). Only buckets are persisted; the visit start and last activity live in the single-row `pilot_visit_state` (created by `pilot:consent` with no activity yet, so the first counted request starts a visit), overwritten, deleted by `withdraw`.

**Atomic once-only counting (spec §9.2, V5 (f)).** The window guard alone would let two near-simultaneous requests both read "no visit yet" and both count, and an unbound or first-written resume could land on the wrong visit or the wrong action. So each counted request runs **one D1 batch** (one transaction; D1 serializes writes), with `:now` = the server's receipt time of that request and `:token` = a random per-request value (not content).

**Time handling.** All timestamps are stored as ISO 8601 UTC with milliseconds (`2026-12-02T10:00:00.000Z`) and are **never compared as strings**: every comparison and difference goes through one helper, `ms(x) = CAST(ROUND(julianday(x) * 86400000) AS INTEGER)` (integer milliseconds), so `T`/`Z` ISO values and SQLite `datetime()` output cannot be mixed and the 30-minute boundary is exact. In the statements below `ms(a) >= ms(b) + 1800000` reads "a is at least 30 min after b".

1. **Resolve the request's own visit first — every counted request, including `reviewOpened()` and `frontierAction()`.** A Review POST or a frontier action can arrive before the first `GET`, or on a page left idle for an hour; it belongs to the visit its own receipt time falls in. With `NEW := last_activity_at IS NULL OR ms(:now) >= ms(last_activity_at) + 1800000` (≥ 30 min, as §3.6):
   - *close the previous visit*: if `NEW` and the row has a `resume_at`, insert that visit's `resume` bucket, `bucket(ms(resume_at) − ms(visit_started_at))` on `date(visit_started_at)`, read from the row **before** it is overwritten (same batch, same condition);
   - *start a visit*: `UPDATE pilot_visit_state SET visit_started_at = :now, resume_at = NULL, claim_token = :token WHERE id = 1 AND window_id = :w AND NEW AND <window open>`;
   - *count it* only for the winner: `activity_days(kind = visit)` upsert and `pilot_windows.first_visit_at` (only if still `NULL`), both `WHERE EXISTS (SELECT 1 FROM pilot_visit_state WHERE claim_token = :token)`;
   - *touch monotonically*: `last_activity_at = CASE WHEN last_activity_at IS NULL OR ms(:now) > ms(last_activity_at) THEN :now ELSE last_activity_at END`, so a late-processed request never moves activity back in time.
2. **Resume = the earliest resume action of the visit, written once when the visit closes.** A resume action only records its time, keeping the **minimum**: `UPDATE pilot_visit_state SET resume_at = :now WHERE id = 1 AND window_id = :w AND visit_started_at IS NOT NULL AND ms(visit_started_at) <= ms(:now) AND (resume_at IS NULL OR ms(:now) < ms(resume_at)) AND <window open>`. No bucket is written at event time, so two resume actions of one visit processed in reverse order still yield the earlier one. The bucket is inserted exactly once, by the batch that closes the visit (step 1, the claim's winner), by `pilot:withdraw` (same batch as closing the window and deleting the state), and `pilot:report` adds the still-open visit's pending value read-only. Consequences:
   - an action that arrives before the first `GET` starts the visit itself (step 1) and its resume is ~0 s (`<1m`);
   - an action on a page idle ≥ 30 min starts a new visit and is that visit's resume;
   - a request received *before* a newer visit started but processed *after* it (`ms(:now) < ms(visit_started_at)`) matches nothing: it is dropped — an undercount of at most one late action, never a misattribution.
3. **TTFV from the first qualifying commit, not the first hook.** Hooks run after their own commit and can finish out of order. The `ttfv` statement computes the bucket from authoritative data: the **earliest** `proposal` revision of the window (lowest `seq`, created at or after `started_at`) that added ≥ 1 accepted node, minus `first_visit_at` — `INSERT INTO pilot_durations … SELECT <bucket(ms(that revision's created_at) − ms(first_visit_at))> … WHERE NOT EXISTS (… kind = 'ttfv') AND first_visit_at IS NOT NULL AND <window open>`. Whichever hook writes first writes the same bucket; later ones write nothing. Revision `seq` is assigned at commit, so a hook running after commit *n* sees every earlier commit.

Tests (V5 (f)), each asserting **bucket values**, not only counts, with ISO `:now` values: a second request 1 s after the first → same visit; two concurrent first requests → one visit, one count; two resume actions of one visit at +30 s and +10 min processed **in reverse order** → one `resume` bucket `<1m` (not `5-15m`) once the visit closes; two accepts at 4 and 6 min after the first visit whose hooks run in reverse order → one `ttfv` bucket `1-5m`; a Review POST before the first `GET` → one visit, resume `<1m`; a request exactly 30 min after the last activity → a new visit, and the previous visit's bucket is written then; an old action processed after a newer visit started → no write, `last_activity_at` not moved back; withdraw with a pending resume → its bucket is written in the withdraw batch.

**TTFV start (D-4, decided).** Spec §3.6 measures TTFV from the first visit after consent, and that definition is kept: consent and first use can be a day apart, and counting that gap would distort the metric. Because `pilot_visit_state` is overwritten per visit, the first visit is kept in a write-once column, `pilot_windows.first_visit_at`, added to the §9.2 DDL together with this design (set in the winning new-visit batch above). V5 (h) checks consent, first visit and first accept at three different times.

**Which requests count as a visit (clarification D-5).** Only the web app's own calls count: `visit()` fires only for requests carrying `X-Explorer-Client: web`, which `web/api.ts` sets. Scripts, `curl`, #21 agent tools and Playwright `request` contexts do not send it and are not visits; a browser e2e that drives the web app does count, which is intended. The header is a measurement filter, not a security control: anyone with local access can send it, and the only effect is on their own local counts.

**Resume trigger rule (D-3).** §3.6 says "first frontier action or since-last-visit review". The implementation maps that to exactly two recording points: `frontierAction()` and `reviewOpened()` (opening the since-last-visit comparison). **Mark as seen is not a resume action**: activation A6b shows that opening Review does not acknowledge the cursor, so treating `lastSeenAck()` as the trigger would miss testers who look and leave, and credit testers who dismiss without looking. `lastSeenAck()` keeps its own `last_seen_ack` count. The List's inline since-last-visit comparison is not a recording point (known undercount, see the `reviewOpened()` row). V5 (g) covers all three paths.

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
