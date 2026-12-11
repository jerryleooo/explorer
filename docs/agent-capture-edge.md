# Agent capture (#42) — edge change for Jerry's approval

Status: **proposed, nothing applied.** Jerry decided D1 (path-level Access Bypass, device authorization, switch default off; D2–D5 as recommended). Changing the Cloudflare Access policy and deploying to `explorer-preview` still need Jerry's separate go-ahead after the implementation review. Nothing in this repo creates or edits Cloudflare resources, and nothing depends on the Bypass to pass its local gates.

## 1. Paths to let through (and nothing else)

| Path (exact prefix) | What serves it | Credential at the edge | Credential in the Worker |
| --- | --- | --- | --- |
| `/agents.md` | static guide (S2) | none (public text, no secret, no workspace data) | none |
| `/agents/capture/v1/*` | static JSON Schema, OpenAPI, examples (S2) | none | none |
| `POST /capture-api/v1/device` | device request start | none | none; ≤ 20 live requests, ≤ 10 starts/min, bounded client text |
| `POST /capture-api/v1/token` | exchange an approved request, once | none | the one-time `deviceCode` (256-bit, hash only stored) |
| `GET /capture-api/v1/limits` | static limits | none | none |
| `POST /capture-api/v1/captures`, `GET /capture-api/v1/captures/:id`, `DELETE /capture-api/v1/grant` | upload, own receipt status, end own grant | none | `Authorization: Bearer egt_…` capture grant (upload-only, workspace-pinned, ≤ 20 uploads, ≤ 60 min) |

Simplest Access expression: one Bypass policy whose path rules are `/agents.md`, `/agents/capture/v1/*`, `/capture-api/v1/*`. Everything else — the SPA, `/api/*`, `/mcp` — keeps the existing "Jerry only" policy unchanged. In particular the human side of the flow (`/api/capture/device/*`, `/api/capture/grants*`, manual upload, review) is **not** bypassed: approval requires Jerry's Access session, the same-origin `Origin`, `Sec-Fetch-Site: same-origin`, JSON, the `X-Explorer-Intent` header and the typed code.

## 2. What the Bypass exposes, and the worst case

- Without the Worker switch (`CAPTURE_API_ENABLED`, **default off**) every `/capture-api/v1/*` route answers `503 CAPTURE_DISABLED`; the static files hold only public text.
- With it on, an unauthenticated caller can only start device requests (rate-limited, nothing granted) and read static limits. Reading, deciding, committing or minting is impossible: the capture grant holds exactly `capture_upload`, every `/api/*`, `/api/v1/tools` and `/mcp` route refuses it (`GRANT_PRINCIPAL_MISMATCH`), and the Access middleware never sees a capture request.
- A leaked token uploads at most the approved number of memories into one workspace's pending-review area until it expires or is revoked. Uploads become draft proposals; nothing enters the map without a #6 decision.
- Not covered by this change: abuse that Cloudflare itself should absorb (volumetric). A WAF/rate rule on `/capture-api/*` is advisable and is Jerry's call.

## 3. Rollout order (each step is Jerry's, none is done)

1. Review and merge the implementation PRs (S1, S2, S3).
2. Apply migration `0011_agent_capture` to the preview D1 (`pnpm db:migrate:remote`, preview database only).
3. Deploy the Worker to `explorer-preview` with `CAPTURE_API_ENABLED` **unset** (routes answer 503; the Access policy is unchanged).
4. Create the path-scoped Bypass policy above on the preview Access application.
5. Set `CAPTURE_API_ENABLED=true` on the preview Worker and run the live-client check (S4).
6. Production: repeat only after a separate decision.

## 4. Rollback (any step, no data loss)

1. **Instant:** unset `CAPTURE_API_ENABLED` (or set `false`) on the Worker. Every `/capture-api/v1/*` route and the approval routes answer 503 immediately; outstanding tokens become useless. The owner's grant list and revoke (`/api/capture/grants*`, behind Access) keep working with the switch off.
2. **Edge:** delete the Bypass policy. The three path groups return to "Jerry only".
3. **Credentials:** every capture grant can be revoked from the Capture intent (owner), or in bulk with `UPDATE agent_tool_grants SET revoked_at = <now> WHERE run_issuer = 'capture' AND revoked_at IS NULL`.
4. **Data:** pending proposals created by captures are ordinary drafts; discard them from Changes. Migration `0011` is additive; leaving it in place is harmless. Documentation-only revert: `DROP TABLE capture_receipts; DROP TABLE captures; DROP TABLE capture_device_requests; ALTER TABLE conversation_turns DROP COLUMN capture_id;` (this also drops capture history; run only if abandoning the feature).

## 5. Worker-side requirements already met by this PR

- Capture routes are mounted only under `/capture-api/v1` on the root app, outside the `/api` Access middleware; `wrangler.jsonc` `assets.run_worker_first` includes `"/capture-api/*"` so the Worker (not the SPA fallback) answers them.
- HTTPS only, except `localhost`/`127.0.0.1` in local runs.
- Route-table tests: a capture grant opens no `/api/*`, `/api/v1/tools` or `/mcp` route; a read grant opens no capture route; an Access header alone opens nothing in the capture class; in the deployed arrangement (`accessAuth`) `/api/capture/*` is closed to a bearer.
