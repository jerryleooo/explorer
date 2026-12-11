# Agent capture (#42) — implementation status

Design: [spec-agent-capture.md](./spec-agent-capture.md). Slices follow §13.1; each is its own PR.

| Slice | Scope | Status |
| --- | --- | --- |
| **S1** Core + manual fallback | Envelope schema, validator, secret screening, renderer, `CaptureStructuralPatcher`, `CaptureService.admit/process/discard/purgeExpired`, migration `0011`, capture thread per capture, `POST /api/capture/manual`, recent-captures read model, Upload panel in the import area | this PR |
| **S2** Guide and agent documents | `docs/agent-capture-guide.md` → `public/agents.md`, JSON Schema, OpenAPI, example (`pnpm agent-docs:generate`, drift + no-secret tests), `src/capture/prompt.ts` instruction generator | this PR. Still to do after S3 lands (needs its panel): the *Copy instruction* buttons in Connect an agent, and the Changes badge |
| S3 Authorization + capture API | `capture_upload` tool, device flow, route-class middleware, `CAPTURE_API_ENABLED`, AC3 suite | not started (needs Jerry's D1 decision before it can run against the preview; local dev entry only until then) |
| S4 Live client acceptance (AC1) | Real Codex / Claude Code against the local dev entry | not started |

## Decisions taken in S1 (not stated in the design)

- **Archive coverage is deferred (Jerry accepted; tracked in [#79](https://github.com/jerryleooo/explorer/issues/79)). The archive does not include capture tables.** `captures`, `capture_receipts` and `capture_device_requests` are listed in `EXCLUDED_TABLES` (with the reason) and `conversation_turns.capture_id` is an implicit column. Design §8.3/D3 intends the lossless archive to carry captures; that needs its own record types and a format decision, so it is a follow-up. A restored capture turn is a plain turn in its own `thread:capture:*` thread.
- **Discard keeps the stored source.** The raw envelope is deleted and the dedupe key cleared, but the rendered source row stays while the discarded turn and proposal reference it (foreign keys). It is purged with the rest by a #16 retention action, not by discard.
- **An equivalent claim with new evidence is an `attach_source` op,** not a `no_change`: #9 §4.5 compares evidence by source content, and a typed capture's rendered source always carries its own title. `no_change` is reached by a Markdown capture whose text is already an accepted source.
- **Processing does not block the upload response** where the runtime has `executionCtx` (Workers, `vite dev`); tests and runtimes without it process inline. The panel follows a capture until it settles.
- **Migration number** is the next free one at the time of writing (`0011`); renumber at merge if another PR claims it first.
