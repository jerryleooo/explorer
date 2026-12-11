# Agent capture (#42) — implementation status

Design: [spec-agent-capture.md](./spec-agent-capture.md). Slices follow §13.1; each is its own PR.

| Slice | Scope | Status |
| --- | --- | --- |
| **S1** Core + manual fallback | Envelope schema, validator, secret screening, renderer, `CaptureStructuralPatcher`, `CaptureService.admit/process/discard/purgeExpired`, migration `0011`, capture thread per capture, `POST /api/capture/manual`, recent-captures read model, Upload panel in the import area | this PR |
| **S2** Guide and agent documents | `docs/agent-capture-guide.md` → `public/agents.md`, JSON Schema, OpenAPI, example (`pnpm agent-docs:generate`, drift + no-secret tests), `src/capture/prompt.ts` instruction generator | merged (#82). Still to do after S3 lands (needs its panel): the *Copy instruction* buttons in Connect an agent, and the Changes badge |
| **S3** Authorization + capture API | `capture_upload` tool (`run_issuer = capture`), human-approved device flow, `/capture-api/v1` route class, `CAPTURE_API_ENABLED`, "Connect an agent" panel, [edge change and rollback](./agent-capture-edge.md) | this PR (D1 decided by Jerry: path-level Bypass, switch default off; applying it needs his separate go-ahead) |
| S4 Live client acceptance (AC1) | Real Codex / Claude Code against the local dev entry | not started |

## Decisions taken in S1 (not stated in the design)

- **Archive coverage is deferred (Jerry accepted; tracked in [#79](https://github.com/jerryleooo/explorer/issues/79)). The archive does not include capture tables.** `captures`, `capture_receipts` and `capture_device_requests` are listed in `EXCLUDED_TABLES` (with the reason) and `conversation_turns.capture_id` is an implicit column. Design §8.3/D3 intends the lossless archive to carry captures; that needs its own record types and a format decision, so it is a follow-up. A restored capture turn is a plain turn in its own `thread:capture:*` thread.
- **Discard keeps the stored source.** The raw envelope is deleted and the dedupe key cleared, but the rendered source row stays while the discarded turn and proposal reference it (foreign keys). It is purged with the rest by a #16 retention action, not by discard.
- **An equivalent claim with new evidence is an `attach_source` op,** not a `no_change`: #9 §4.5 compares evidence by source content, and a typed capture's rendered source always carries its own title. `no_change` is reached by a Markdown capture whose text is already an accepted source.
- **Processing does not block the upload response** where the runtime has `executionCtx` (Workers, `vite dev`); tests and runtimes without it process inline. The panel follows a capture until it settles.
- **Migration number** is the next free one at the time of writing (`0011`); renumber at merge if another PR claims it first.

## Decisions taken in S3

- **#21 amendment, kept additive.** `capture_upload` is not in `TOOL_NAMES`, so no read route, catalog document or MCP listing offers it; a grant holds either read tools or this tool, never both. `run_issuer = 'capture'` with audience `explorer-capture/v1`; `checkMatrix` refuses it on every non-capture route. No schema change (`run_issuer`/`audience` are `TEXT`).
- **Mint at exchange, atomically.** `GrantStore.mintIf` runs the `approved → consumed` UPDATE and the grant INSERT in one batch, the INSERT guarded on the UPDATE having won. Two concurrent exchanges yield one token; the loser gets `already_issued` (or `slow_down` when it polled in the same instant).
- **Replay and rejection are free.** `CaptureService.admit` takes a `beforeWrite` hook that debits the grant (#21 admission) only after validation and the replay check, so a replay or a rejected upload costs nothing; a duplicate receipt on existing content does cost a slot. Rejections are audited by code, capped at 20/min per grant; status reads at 30/min (counted from audit rows).
- **Human approval is not a link.** `approve`/`deny`/`revoke` require the app `Origin`, `Sec-Fetch-Site: same-origin` when present, JSON, `X-Explorer-Intent: capture-device` and, for approve, the typed user code.
- **Not done here:** `/agents.md` and the schemas (S2), live client acceptance (S4), `.well-known` or any Cloudflare change.
