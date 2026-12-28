# Conversation → map ingestion (#9): implementation status

Source of truth: `docs/spec-conversation-map-ingestion.md`. This file records what the branch implements, what is
blocked, and how to verify it. It is not a design document.

## Slices

| Slice | State | Notes |
| --- | --- | --- |
| 1 — migration `0008_conversation_ingestion.sql`, repository, `completeTurnWithProposal` | done | follows main’s 0007 interchange migration |
| 2 — turn service, `/api/conversation/*`, structural producer, fail-closed Access entry | done | AI producers are only a port (`AiProducer`); tests use fakes |
| 3a — composer, thread, draft tray | done | structural import; Ask is disabled |
| 3b — proposal→Diff, review bar beside the panel, refresh after decisions | done | #7 is on `main`; the Diff workspace now mounts the conversation panel (`DiffWorkspace` `conversation` prop). Browser spec `tests/e2e/conversation.review.app.spec.ts`. No new backend or migration |
| 4a — AI organize: `propose-graph-patch`, context adapter, existing-node ops | done (#58) | single-completion path against the agentaab runtime, tested with a fake runtime; never exercised against the hosted capability (not published from here) |
| 4b — answer contract / Q&A (`answer-from-graph`), validation, no-AI answer, Ask UI | this PR | single-completion path only; AC7 interleaving covered at the service level; the tool path (AC5) needs #21 and agentaab #1472/#1473 |
| 5 — capability sync, AI producer through agentaab | **blocked** | needs #21 and agentaab #1472/#1473 |

## Slice 4a guarantees (review round 1)

- **Release binding.** `AGENTAAB_PATCH_RELEASE` is required (no release, no AI organize). Discovery and the completion must both
  report exactly that release and discovery must publish an input schema covering every input; an absent release is a failure,
  and a completion from another release fails with `CAPABILITY_RELEASE_MISMATCH` (`chargedPossibly: true`) before anything is
  persisted. The POST itself cannot request a release (the runtime has no such parameter), so the check is on the response.
- **Strict final artifact.** Every operation is parsed against the published schema; an out-of-contract field fails the turn as a
  retryable `report_contract_mismatch` and nothing is repaired. Only an operation outside the whitelist is dropped with a note.
- **Voice is verified, not claimed.** An operation on an existing claim must cite a document of the turn; a "personal" voice is
  accepted only when that document is the user's own, and generated text is never an in-place edit. `set_status`/`set_frontier`
  need the same origin/speaker as the claim. Cited line ranges must exist (never clamped); a same-voice revision also attaches
  its own verified evidence.
- **Retries keep their base.** An AI retry reads the accepted state at the revision the first attempt pinned and fails with
  `CONTEXT_UNAVAILABLE` when it can no longer be served.
- **Manifest = what was sent.** Edge, anchor and source ids come from the serialized pack; focus ids not in the pack are not sent.
- **Passage-level voice (round 2).** The voice of an existing-node operation is derived from the cited lines (`src/conversation/voice.ts`):
  user / assistant / named-speaker labels, quoted lines, and the source's declared origin; the model's label is ignored. Every
  existing-node operation must cite lines (missing fields are a contract mismatch, not a partial success), and a revision cannot be
  accepted without the evidence attachment it depends on.
- **Identified voices only (round 3).** Markdown emphasis/bullets, Chinese labels and nested quotes are read like plain ones, a structural
  heading keeps the speaker of its turn, and an explicit user turn is the user in a mixed or unknown transcript (not in one declared
  someone else's). An in-place edit or transition needs a positively identified voice equal to the claim's; an unresolved one keeps the revision separate.
- **Release identity on retry.** The intended capability and release are written on the turn before the first invocation; a retry
  runs on exactly that release and schema version (the runtime-reported ones are checked on discovery and completion) or fails uncharged with `CAPABILITY_RELEASE_MISMATCH`.
- Not verified: the hosted capability itself (not published from this repository).

## Reverse script (documentation only — there is no down migration)

The migration is additive. To undo it on a database that has not been given conversation data worth keeping, run the
statements below in order (`DROP COLUMN` needs SQLite ≥ 3.35, which D1 provides). Do not run this against production
without an explicit decision; `proposals` rows created by conversation turns would lose their link to the turn.

```sql
ALTER TABLE proposals DROP COLUMN supersedes_proposal_id;
ALTER TABLE proposals DROP COLUMN turn_id;
DROP TABLE proposal_sources;
DROP INDEX idx_messages_thread;
DROP TABLE conversation_messages;
DROP TABLE conversation_turn_outcomes;
DROP TABLE conversation_thread_locks;
DROP TABLE conversation_turn_attempts;
DROP INDEX idx_turns_thread;
DROP TABLE conversation_turns;
DROP TABLE conversation_threads;
DELETE FROM d1_migrations WHERE name = '0008_conversation_ingestion.sql';
```

## How to verify locally

```bash
pnpm typecheck
pnpm test                          # includes conversationMigration, conversationRepository, conversationTurns, conversationApi, access
pnpm build                         # dist/explorer/index.js has AUTH_NOT_CONFIGURED and no local identity
pnpm db:migrate:local              # on a fresh database and on one that already has data
node scripts/smoke-conversation.mjs http://localhost:5173   # against `pnpm dev`
pnpm e2e:app              # browser E2E on a throw-away local D1; ARTIFACTS_DIR=<dir> saves screenshots
```

Screenshots from the E2E run are in `docs/screenshots/conversation/` (S1, S5, S11, S12, S13 from 3a; S2, S3, S4, S6, S7, S8 from 3b,
with S2/S4 also in dark and S2/S4/S8 also in Chinese). The 3b spec runs against the shared app-spec database after
`conversation.app.spec.ts`, so every count is relative to a baseline.

### What the 3b browser spec shows

1. A is sent, **Review** opens it in Diff with the conversation panel beside the canvas; viewing writes nothing (S2).
2. **Accept all** in the review bar commits A; the thread shows the commit marker without a reload (S3).
3. B repeats A's hypothesis, adds evidence and one unrelated claim. In Diff the evidence is linked to the *existing*
   hypothesis (a "source attached" change on it, not a copy). The unrelated claim is rejected in the review bar and
   the rest accepted (S4). Afterwards the evidence is linked to the old hypothesis, the rejected claim is not on the
   map, the hypothesis exists once, and the Frontier on A's question is still open.
4. Refine from Diff: v1 becomes "Superseded", v2 is the reviewed draft, and v1 can no longer be accepted (S6).
5. A draft whose target was deleted is "Stale"; **Accept all** applies only what still holds, the dependent
   operations are listed as blocked with the reason, and **Refresh & re-review** works (S7).
6. After reload the thread card text is identical (S8) and the input's Diff (same change list and review bar) reopens.
7. Review links in the card and tray switch the Diff's own input, so inside a focus-route Diff (`/graph/:id?view=diff`) the
   route and Back to Context are kept; Cmd/Ctrl-click keeps the link's own behaviour (new tab). Tray links (the 3a
   transcript/attachment drafts included) are clicked in the e2e, each reopens after a reload.
8. An older thread read arriving after a review-bar decision cannot revert the displayed state (delayed-response test;
   fails without the sequence guard in `useConversation`).
9. Layout: the Diff canvas keeps ≥ 400 px with the full panel from 1240 px; below that the panel is a 44 px rail
   (1100/900/800 px checked, canvas ≥ 280 px; S2-narrow-900). The rail opens the conversation as a drawer over the
   inspector column (S2-narrow-900-drawer), so thread, tray and composer stay reachable.
10. Polling for a processing turn schedules each read after the previous one finishes; a 2.3 s response no longer
    starves (e2e fails with the old fixed interval).

## Slice 4b hardening carried over from the 4a review

The answerer gets the same guarantees as the patch producer: a required pinned release (`AGENTAAB_ANSWER_RELEASE`) and schema
version recorded on the turn before the first call and checked on discovery, completion and retry; discovery failures are never
charged while post-POST 5xx/unreadable responses may have been; AI ask retries answer from the revision the first attempt pinned
(`CONTEXT_UNAVAILABLE` if it can no longer be served; transient storage errors stay retryable); `/capabilities` reports `aiAnswer`
only for settings that can work.

## Slice 4b: how asking works

- `POST /api/conversation/turns` with `intent: "ask"` takes one question (text only, ≤ 4,000 characters). It stores the
  question as a user message with no source row, pins the accepted head, reads #20 context (`purpose: qa`) and answers.
  No source, proposal or revision is written. `includeDrafts` is accepted for ask turns only.
- **Evidence set.** A citation can resolve only against what the answerer was shown: the packed lines of the #20 context
  (node titles, bodies, verified evidence quotes with their line ranges). A field #20 retrieved but its pack left out cannot be
  cited; a truncated body's cut-off tail is not a passage.
- **Verbatim.** A "from your map" segment keeps its text only when the segment text and its support are the same complete stored
  passage (a whole title, a whole sentence of a body, a whole evidence quote; whitespace-normalized). Otherwise the stored passage is shown as
  related context and the model's wording is dropped. Inference text is labelled and never placed inside a quotation.
- **Relevance and coverage.** `isRelevant` reuses the #20 tokenizer: a passage needs at least two shared terms with the question
  (or one when it has one), and an explicitly requested year must not contradict it. The question is split into parts
  (`?`, `;`, new line); a part with no relevant kept accepted quote becomes an Unknown. The model's own `coverage` is only recorded.
- **Conflicts.** Only `contradicts` edges between two served accepted claims create a conflicting-evidence entry.
- **Drafts.** With `includeDrafts` the turn takes one snapshot of pending add-claim operations of open conversation drafts (matching
  the question lexically, or touching a served accepted claim; at most 20 items and 8,000 characters), records
  `draftEvidence` (proposal, review sequence, op, draft id, digest) in the manifest and validates against the snapshot
  only. Draft quotes render in their own "Draft — not accepted" scope with "draft as of review #N" and never count toward
  accepted coverage. Without `includeDrafts` a draft citation is rejected.
- **No AI.** A structural ask returns the ranked context nodes as validated citations, labelled
  "AI answer unavailable — matching items from your map", with an explicit Unknown for what the map does not say.
- **Empty context.** When nothing on the map could be cited and no draft is in scope, the model is not called.

Browser spec: `tests/e2e/conversation.ask.app.spec.ts` (S9, S9b, S10, Chinese). Screenshots in `docs/screenshots/conversation/`:
S9 (without AI, en/zh), S9b (with drafts), S10 (AI answer layout, light/dark). **S10 is rendered from a stored answer payload**:
the `answer-from-graph` capability is not published, so no real AI answer was produced; the service-level tests drive the
validator with a fake answerer and a fake agentaab runtime.

## Not verified here (blocked or out of scope)

- Any real agentaab call: both capabilities are exercised against fakes only; neither is published from here. The real-runtime
  smoke (`--ai`) prints SKIP.
- The tool-using path (§6.1, AC5) and capability sync against #21; they need #21 and agentaab #1472/#1473.
- Drafts that did not come from a conversation turn (`/api/imports`, explore-next) are not part of the `includeDrafts` snapshot.
- Draft evidence uses claim titles and bodies; draft anchor quotes are not in the snapshot yet.
- S4's "H before/after in the inspector" is now possible with an AI `update_node`, but it was only exercised through the
  fake-runtime service tests, not in the browser (the dev entry has no AI).
- #7's compare modes are input / since-last-visit / revisions / history; there is no v1↔v2 compare mode, so the
  refinement is shown through the superseded card, the "Updated draft" summary and v2's own Diff (S6).
- Pre-existing on `main` (6ccdfbe, not touched here): `tests/e2e/merge.app.spec.ts` C7 fails in a full app-e2e run after the
  conversation specs (it passes alone) and `e2e/diff-review-isolation.spec.ts` AC7.


### Agentaab v2 contract (Track B1)

The three capability files declare their v2 context and structured-result policies. Map those policy fields to the
Release's `runtime_execution` configuration. For the proposal capability, also map `run_tool_bindings` there, replacing
`https://explorer.example` with the issuer's HTTPS origin and resolving any edge credential on the Agentaab side.
Pick a structured-output-capable model when publishing the Release.

For a compatible v2 proposal Release, set `AGENTAAB_PATCH_TOOL_ORIGIN` to that same HTTPS origin and use a server
`sk_app_` credential in `AGENTAAB_PATCH_RUNTIME_TOKEN`. Explorer derives the delegated End User from the signed-in
principal, pins `graph_validate_patch` to the turn's revision and source IDs, and revokes the grant when the turn attempt
returns, times out, or is cancelled. The validator receives `/patch` unchanged, with the revision injected by the Agentaab
dispatcher. Explorer still checks citation text and applies its normal proposal checks before saving the reviewable draft.

For an answer or extraction Release using structured-result validation, set `AGENTAAB_ANSWER_STRUCTURED_RESULT=1` or
`AGENTAAB_EXTRACTION_STRUCTURED_RESULT=1` respectively. Legacy completion settings continue to use the existing result
handling. Tool-bound proposals require the Agentaab result stage and domain validator (#1472 S2/S3) and a working #1473
binding transport. The local tests exercise the Explorer integration without a published Release or model.
