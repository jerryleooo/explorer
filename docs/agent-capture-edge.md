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

**Added for persistent connections (#110 slice C, [spec](./spec-capture-persistent-connection.md) §10).** The routes below also need `CAPTURE_CONNECT_ENABLED` (default off).

| Path | What serves it | Credential at the edge | Credential in the Worker |
| --- | --- | --- | --- |
| `GET /.well-known/oauth-protected-resource/capture-api/v1/mcp` (**new Bypass path**) | static OAuth metadata | none | none |
| `GET /.well-known/oauth-authorization-server/capture-api/v1/oauth` (**new Bypass path**) | static OAuth metadata | none | none |
| `POST /capture-api/v1/oauth/register` | client registration | none | none; loopback redirects only, stores nothing |
| `POST /capture-api/v1/oauth/token` | code exchange, refresh | none | single-use code with its PKCE verifier, or a rotating refresh token |
| `POST /capture-api/v1/oauth/revoke` | end a connection | none | either token of the connection |
| `POST /capture-api/v1/mcp` | upload | none | connection access token (1 h, upload only) |

**Must stay behind Access:** `/connect/authorize` (the approval page) and `/api/capture/*` (approval, the connection list, Revoke). A Bypass there would remove the human from the approval.

Simplest Access expression: one Bypass policy whose path rules are `/agents.md`, `/agents/capture/v1/*`, `/capture-api/v1/*`, plus, only for persistent connections, the two exact `/.well-known/…` paths above (not `/.well-known/*`). Everything else — the SPA, `/api/*`, `/mcp` — keeps the existing "Jerry only" policy unchanged. In particular the human side of the flow (`/api/capture/device/*`, `/api/capture/grants*`, manual upload, review) is **not** bypassed: approval requires Jerry's Access session, the same-origin `Origin`, `Sec-Fetch-Site: same-origin`, JSON, the `X-Explorer-Intent` header and the typed code.

## 2. What the Bypass exposes, and the worst case

- Without the Worker switch (`CAPTURE_API_ENABLED`, **default off**) every `/capture-api/v1/*` route answers `503 CAPTURE_DISABLED`; the static files hold only public text.
- With it on, an unauthenticated caller can only start device requests (rate-limited, nothing granted) and read static limits. Reading, deciding, committing or minting is impossible: the capture grant holds exactly `capture_upload`, every `/api/*`, `/api/v1/tools` and `/mcp` route refuses it (`GRANT_PRINCIPAL_MISMATCH`), and the Access middleware never sees a capture request.
- With `CAPTURE_CONNECT_ENABLED` also on, an unauthenticated caller can also read the two metadata documents and call `register` (nothing is stored), `token` and `revoke` (useless without a code or token). A connection exists only after the person approves it behind Access. It can only upload, at most 10 new memories per hour and 40 per 24 hours, and ends after 30 days without a refresh. A stolen refresh token can keep uploading until reuse is detected or the owner revokes it.
- The Worker accepts a connection only for the one address in `ACCESS_ALLOWED_EMAIL`; if it is unset, approval and use are refused.
- A leaked token uploads at most the approved number of memories into one workspace's pending-review area until it expires or is revoked. Uploads become draft proposals; nothing enters the map without a #6 decision.
- Not covered by this change: abuse that Cloudflare itself should absorb (volumetric). A WAF/rate rule on `/capture-api/*` is advisable and is Jerry's call.

## 3. Rollout order (each step is Jerry's, none is done)

1. Review and merge the implementation PRs (S1, S2, S3).
2. Apply migration `0011_agent_capture` to the preview D1 (`pnpm db:migrate:remote`, preview database only).
3. Deploy the Worker to `explorer-preview` with `CAPTURE_API_ENABLED` **unset** (routes answer 503; the Access policy is unchanged).
4. Create the path-scoped Bypass policy above on the preview Access application.
5. Set `CAPTURE_API_ENABLED=true` on the preview Worker and run the live-client check (S4).
6. Production: repeat only after a separate decision.

**Persistent connections, after the above.** None of these steps is authorized or done; each needs the owner's separate go-ahead. **[#79](https://github.com/jerryleooo/explorer/issues/79) (archive coverage for captures) must be closed before `CAPTURE_CONNECT_ENABLED` is switched on anywhere remote (CJ4).**

1. Apply migration `0012_capture_connections` to the target D1.
2. Deploy with `CAPTURE_CONNECT_ENABLED` **unset** (metadata answers 404, the other new public routes 503).
3. Add the two `/.well-known/…` paths to the Bypass policy.
4. Set `CAPTURE_CONNECT_ENABLED=true` (`CAPTURE_API_ENABLED` must be on too).
5. Live check with synthetic content, including that `/connect/authorize` still asks for Access login.

## 4. Rollback (any step, no data loss)

1. **Instant:** change a switch on the Worker. The owner's lists and revoke (behind Access) keep working whichever switch is off.

   | Unset (or `false`) | Stops | Still works |
   | --- | --- | --- |
   | `CAPTURE_CONNECT_ENABLED` | Persistent connections only. Both `/.well-known/…` documents answer 404; `/capture-api/v1/oauth/*`, `/capture-api/v1/mcp` and `/api/capture/connect/*` answer 503 | One-shot uploads and their approval; **Connected tools** list and revoke (`/api/capture/connections*`); grant list and revoke (`/api/capture/grants*`) |
   | `CAPTURE_API_ENABLED` | Everything above **and** one-shot capture: every `/capture-api/v1/*` route and the device approval routes answer 503. Outstanding tokens are useless while it is off | Both lists and both revokes, as above |

   Connections survive either switch and work again when it is switched back on, so revoke under Connected tools any that should not.
2. **Edge:** delete the Bypass policy. Its paths return to "Jerry only".
3. **Credentials:** every capture grant can be revoked from the Capture intent (owner), or in bulk with `UPDATE agent_tool_grants SET revoked_at = <now> WHERE run_issuer = 'capture' AND revoked_at IS NULL`. That SQL does not end a persistent connection, which can refresh into a new grant: revoke those under Connected tools, or first run `UPDATE capture_connections SET revoked_at = <now>, revoke_reason = 'owner' WHERE revoked_at IS NULL`.
4. **Data:** pending proposals created by captures are ordinary drafts; discard them from Changes. Migration `0011` is additive; leaving it in place is harmless. Documentation-only revert: `DROP TABLE capture_receipts; DROP TABLE captures; DROP TABLE capture_device_requests; ALTER TABLE conversation_turns DROP COLUMN capture_id;` (this also drops capture history; run only if abandoning the feature).

## 5. Worker-side requirements already met by this PR

- Capture routes are mounted only under `/capture-api/v1` on the root app, outside the `/api` Access middleware; `wrangler.jsonc` `assets.run_worker_first` includes `"/capture-api/*"` so the Worker (not the SPA fallback) answers them.
- `run_worker_first` in `wrangler.jsonc` also includes the two `/.well-known/…` paths.
- HTTPS only, except `localhost`, `127.0.0.1` and `[::1]` in local runs.
- Route-table tests: a capture grant opens no `/api/*`, `/api/v1/tools` or `/mcp` route; a read grant opens no capture route; an Access header alone opens nothing in the capture class; in the deployed arrangement (`accessAuth`) `/api/capture/*` is closed to a bearer.
