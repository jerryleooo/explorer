# Conversation → map ingestion (#9): implementation status

Source of truth: `docs/spec-conversation-map-ingestion.md`. This file records what the branch implements, what is
blocked, and how to verify it. It is not a design document.

## Slices

| Slice | State | Notes |
| --- | --- | --- |
| 1 — migration `0005_conversation_ingestion.sql`, repository, `completeTurnWithProposal` | done | number is provisional; take the next free number at merge |
| 2 — turn service, `/api/conversation/*`, structural producer, fail-closed Access entry | done | AI producers are only a port (`AiProducer`); tests use fakes |
| 3a — composer, thread, draft tray | done | structural import; Ask is disabled |
| 3b — canvas encodings, in-place review bar, proposal→Diff entry | **blocked** | needs #7 canvas encodings, a review bar wired to #6 decisions, and the proposal→Diff entry on `main` (#19 alone is not enough) |
| 4 — answer contract / Q&A, context adapter | **blocked** | needs #20 |
| 5 — capability sync, AI producer through agentaab | **blocked** | needs #21 and agentaab #1472/#1473 |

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
DELETE FROM d1_migrations WHERE name = '0005_conversation_ingestion.sql';
```

## How to verify locally

```bash
pnpm typecheck
pnpm test                          # includes conversationMigration, conversationRepository, conversationTurns, conversationApi, access
pnpm build                         # dist/explorer/index.js has AUTH_NOT_CONFIGURED and no local identity
pnpm db:migrate:local              # on a fresh database and on one that already has data
node scripts/smoke-conversation.mjs http://localhost:5173   # against `pnpm dev`
pnpm e2e:conversation              # browser E2E on a throw-away local D1; ARTIFACTS_DIR=<dir> saves screenshots
```

Screenshots from the E2E run are in `docs/screenshots/conversation/` (S1, S5, S11, S12, S13, plus Chinese variants).

## Not verified here (blocked or out of scope)

- Any AI producer, the #20 context adapter, answers (`ask` turns return `422 ASK_UNAVAILABLE`), capability sync and the
  tool path, fake-agentaab over HTTP, and the real-runtime smoke (`--ai` prints SKIP).
- Canvas encodings and screenshots S2–S4, S6–S10 (slice 3b); in-place review on the canvas. Decisions are exercised
  through the #6 API only.
- The AC7 interleaving scenario's AI-answer parts (slice 4); AC5; AC6's in-place review flow.
