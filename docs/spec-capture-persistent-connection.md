# Spec/TD: persistent capture connection over MCP (#110 slice C)

**Status:** design for issue [#110](https://github.com/jerryleooo/explorer/issues/110) slice C, referenced from [`spec-agent-capture.md` §17.3](./spec-agent-capture.md#173-slice-c-persistent-mcp-connection). Owner decisions **#110 J1–J6** are taken as given. The decisions this document opened, **CJ1–CJ5**, were **decided by Jerry on 2026-12-26: option (a) of each** (§14). Checked against `main` @ `f4d2650a` (2026-12-24). The C0 probe ran against Claude Code 2.1.330 on 2026-12-24 (§3.1) and its results are built in; **Codex is still unprobed**. **Implementation (2026-12-26): slices C1–C4 are implemented locally. Nothing is deployed, no remote database is migrated, and the edge is unchanged. C5 ran for Claude Code only, on localhost with a stand-in model (§11). The feature is off by default (`CAPTURE_CONNECT_ENABLED`).** Text below that was refined during implementation says what the code does.

**One sentence.** The person adds one MCP server to Claude Code or Codex and approves it once in their signed-in Explorer. From then on the tool has a single MCP tool, `capture_upload`, that puts a memory into the review queue. The connection lasts 30 days from its last use, can only upload, is rate limited, and can be revoked in Explorer at any time.

**Reused:** the #42 envelope, validator, secret screening, admission, processing and review (§4, §6, §7 there), #21 grants, admission and audit, and the `/capture-api/v1` route class. **Added:** a small OAuth authorization server whose only scope is `capture:upload`, one MCP endpoint, three tables and one nullable column, an approval page, and a "Connected tools" list.

## 1. Boundaries

- **Review queue only.** An upload ends as a pending proposal. The connection cannot read, decide, commit or mint (#42 K1, K4).
- **Rule 2 is unchanged (#110 J3).** Connecting is not consent to send. Every upload still needs the person's yes to the exact payload.
- **No scanning (#110 J1).** The connection adds a way to send, not a way to look. The agent still uses only the current conversation or a project the person names.
- **Upload-only, per tool and device, 30-day rolling, rate limited, revocable (#110 J2).**
- **Existing routes stay as they are.** The one-shot device flow (#42 §5.3), the backfill CLI (slice B) and manual upload keep their behaviour, limits and tests.
- **Out of scope:** hooks (slice D), read or recall tools, hosted connectors that need an `https` redirect (for example claude.ai), a relay domain (#110 J5), npm publish (#110 J4), deploys, remote migrations, Cloudflare changes and paid calls.

## 2. Why OAuth, not a stored token (CJ1)

The hard question is where a 30-day credential lives and who sees it on the way there.

| Option | The secret's path | Server work | Verdict |
| --- | --- | --- | --- |
| **A. MCP OAuth** (authorization code + PKCE). The client talks straight to Explorer over HTTP | Browser redirect → client process → the client's own credential store. The model never sees it, and no command line carries it | OAuth endpoints and metadata; two more public paths | **Chosen (CJ1)** |
| **B. Local stdio MCP server** in `packages/capture-cli`; its `connect` command runs the device flow and stores the token in the OS keychain | Device flow → local process → keychain | Small: a longer-lived grant class | Not chosen; the fallback if A fails. Can screen secrets locally, but needs an Explorer checkout and Node ≥ 22.18 on every device, plus one keychain integration per OS |
| **C. Device flow run by the agent**, then `claude mcp add --header "Authorization: Bearer …"` | Through the model's context, a shell command, the transcript and the client's configuration | Smallest | **Rejected.** Breaks "never in URLs, files or logs" (#110 §3) and guide rule 4 |

**What A changes against the issue text.** #110 §2 says "complete the device-code approval once". With A the person approves on an Explorer page opened by their tool, not by typing a code. It is still one approval, inside their Access session, by the human only. Jerry accepted this change for this route on 2026-12-26 (CJ1); the one-shot device flow keeps its typed code. The typed code protected against approving someone else's request; §4.3 replaces that protection.

**What A gives up.** There is no local process, so Explorer cannot screen for secrets before the payload leaves the machine. That matches today's #42 agent route: the agent redacts, the person previews, and the server's `POSSIBLE_SECRET` check rejects. The CLI remains the route with local screening.

**Relation to #21.** #21 §6.4 deferred MCP OAuth "until Explorer has its own user authentication". This design does not add user authentication: the human side is still the Access session. #21 D4 holds, because the human mints and the agent never does. #21's read tools do **not** get OAuth here; `/mcp` is untouched.

## 3. Research (2026-12-24)

### 3.1 Observed: the C0 probe

Claude Code 2.1.330 on macOS, with an isolated `CLAUDE_CONFIG_DIR`, against a throwaway OAuth + MCP server on localhost that used the paths of §5.1. The model API was also a local fake, so there was no model or paid call. The probe's keychain entry and configuration were removed afterwards. Nothing from it is in the repo.

| Question | Observed | Effect here |
| --- | --- | --- |
| Discovery with a path-suffixed issuer | Works. The two §5.1 metadata paths are enough for connect and refresh | §10 needs only two extra public paths |
| Registration | DCR, public client, `application_type: "native"`, name `Claude Code (explorer-capture)`, one redirect `http://localhost:<port>/callback` | §5.2 |
| Registration reuse | The `client_id` **and its port** are cached and reused, even after an **abandoned** login or a server-side revoke. Only `mcp logout` leads to a new registration | Purging unused clients would strand people. §5.2 stores none |
| Authorize and token requests | S256 PKCE, `state`, `scope`, and `resource` on both. `--no-browser` with a pasted redirect URL works | As designed |
| Refresh timing | Refreshes on a `401`, or when under about 5 minutes remain (yes at 240 s, no at 330 s). A token that lives less than that is refreshed before **every request** | Access token life must stay well above 5 minutes; 1 h is fine |
| Three processes refreshing at once | One refresh; the others waited and reused the result | Parallel refresh is not a problem for this client |
| **Lost refresh answer** | The client shows "needs authentication", keeps the **old** refresh token and sends it again at its next start (seen moments later; that it would do so days later is inferred, not tested) | The 60 s rule alone would revoke an honest client. §5.4 changed |
| Revoke, then use mid-session | `401`, one refresh, `invalid_grant`, and the agent is told to sign in again. No retry loop | AC-C5 is achievable |
| Access token expires mid-session | Refresh and retry are automatic; the tool call succeeds | — |
| `mcp logout` | Calls the revocation endpoint with the refresh token, then the access token, even when other `/.well-known` paths redirect to a login page as Access would | §9 |
| `mcp remove` | Never contacts the server | §9 |
| **Token storage** | macOS Keychain; no token in the configuration directory. When the Keychain refused the write (simulated), plaintext in `.credentials.json`, mode `0600` | §12, last note |
| `requiresUserInteraction` | The prompt appears even when the tool is allow-listed, shows the full arguments, and offers only Yes or No. In `-p` runs the call is **refused**, even with `bypassPermissions`. Without the flag, allow-listing or bypass uploads with no prompt | The flag is required, not optional. Unattended uploads are impossible, which fits #110 J3 |
| Server added while a session is open | Not visible in that session; the client says to restart | §4.1 order changed |
| Protocol | Probes `server/discover` with version `2026-07-28` first, then falls back to `initialize`. Fallback works for both `-32601` and `-32602` | `worker/mcp.ts`'s current refusal is fine |

**Not covered:** Codex (not installed), Linux and Windows, a real Access edge, and a real model deciding when to call the tool.

### 3.2 Documented only

Rows marked *summary* came from an extracted summary of the page, not its verbatim text.

| Fact | Source | Confidence |
| --- | --- | --- |
| Claude Code also supports CIMD | [Claude Code MCP docs](https://code.claude.com/docs/en/mcp) | Documented (*summary*) |
| Codex: `mcp add <name> --url …`, `mcp login [--no-browser]`; prefers CIMD, else DCR; credentials store `auto`, `file` or `keyring` | [Codex MCP docs](https://learn.chatgpt.com/docs/extend/mcp?surface=cli), [config reference](https://learn.chatgpt.com/docs/config-file/config-reference) | Documented (*summary*); default store, refresh and logout **not found** |
| Codex `tool_input_schema_max_bytes` defaults to 5,000. Explorer's `memory.schema.json` is **6,933 bytes** | config reference (*summary*); file size measured | Drives §6.2 |
| MCP authorization: S256 PKCE, `resource` audience, exact redirect match and refresh rotation for public clients are required. The 2026-07-28 revision **deprecates DCR** (kept at least 12 months) in favour of CIMD and adds the `iss` response parameter | [2025-11-25](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization), [2026-07-28](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization) | Documented |

## 4. The flow

### 4.1 Connect once

1. The person copies "Keep this tool connected" in Capture → *From an agent* (§8.3). The instruction asks the agent to show the exact command, get a yes, and run it. The person can also run it themselves:

   ```
   claude mcp add --transport http --scope user explorer-capture <ORIGIN>/capture-api/v1/mcp
   codex mcp add explorer-capture --url <ORIGIN>/capture-api/v1/mcp
   ```

   The command contains no secret. `--scope user` makes the upload tool available in every project on that device; it grants no reading of those projects.
2. The person signs in from a terminal with `claude mcp login explorer-capture` or `codex mcp login explorer-capture`. In Claude Code the open session does **not** see a newly added server, so `/mcp` works only after a restart. The client discovers the metadata (§5.1), registers itself (§5.2) and opens Explorer's approval page.
3. Access authenticates the person as usual. The page shows the tool's self-reported name (**unverified**), the loopback address the answer goes to, the workspace, and exactly what the connection may do: "Upload memories for your review. It cannot read your map or accept anything. It ends after 30 days without use." The person may edit the label (default: the tool's name), then chooses **Connect** or **Cancel**.
4. Explorer redirects to the client's loopback address with a single-use code. The client exchanges it for tokens, and the tool is there in the **next** session; the instruction says so. To hand over the current conversation, the agent uses today's one-shot flow. **The connection is created here and nowhere earlier**, so an abandoned approval leaves nothing behind.

### 4.2 Every upload after that

The agent prepares a memory by the guide's rules, shows the exact payload and gets a yes. It then calls `capture_upload` and reports that the memory was *received*, with the review link. There is no code and no approval page. The client refreshes tokens by itself.

### 4.3 What replaces the typed code

| Attack | Defence |
| --- | --- |
| A link that makes the person approve an attacker's request | Only loopback redirects can be registered (§5.2), so the code goes to the person's own machine, never to a remote host. PKCE binds the code to the client that started |
| Auto-approval by a link or another site | The page only displays. **Connect** is a POST with every #42 §5.3 check: same `Origin`, `Sec-Fetch-Site: same-origin`, JSON, and `X-Explorer-Intent: capture-connect` |
| Clickjacking | `frame-ancestors 'none'` and `X-Frame-Options: DENY` on the document. `public/` has no `_headers` file today, so C3 adds one. The page also refuses to render inside a frame |
| `--no-browser`: the person is talked into sending the final redirect URL to an attacker, who started the flow and holds the PKCE verifier | Not fully preventable. The page says "Only continue if you just started this from your own tool". The code lives 5 minutes, and the worst case is bounded, revocable spam in the review queue |
| Malware on the same machine posing as Claude Code | Not defended: it could read the client's own tokens anyway. The name is shown as unverified |

## 5. Authorization server

Everything below lives in `src/capture/connect/` (logic) and `worker/captureConnect.ts` (routes). Issuer: `<ORIGIN>/capture-api/v1/oauth`. Resource: `<ORIGIN>/capture-api/v1/mcp`. Only scope: `capture:upload`.

### 5.1 Routes

| Route | Caller | Purpose |
| --- | --- | --- |
| `GET /.well-known/oauth-protected-resource/capture-api/v1/mcp` | public | RFC 9728: the resource, its one authorization server, `scopes_supported`, `bearer_methods_supported: ["header"]` |
| `GET /.well-known/oauth-authorization-server/capture-api/v1/oauth` | public | RFC 8414: endpoints, `code_challenge_methods_supported: ["S256"]`, `response_types_supported: ["code"]`, `grant_types_supported: ["authorization_code","refresh_token"]`, `token_endpoint_auth_methods_supported: ["none"]`, `authorization_response_iss_parameter_supported: true` |
| `POST /capture-api/v1/oauth/register` | public | DCR for loopback public clients; stores nothing (§5.2) |
| `POST /capture-api/v1/oauth/token` | public client + PKCE, or a refresh token | Code exchange and refresh (§5.3, §5.4). Form-encoded, OAuth error bodies, `Cache-Control: no-store` |
| `POST /capture-api/v1/oauth/revoke` | holder of a token | RFC 7009. Either token ends the **whole connection**. An unknown token also answers `200` |
| `POST /capture-api/v1/mcp` | connection bearer | §6. Other methods → `405` |
| `/connect/authorize` (SPA) | human, Access | The `authorization_endpoint`. Displays only |
| `POST /api/capture/connect/preview`, `…/approve`, `…/cancel` | human, Access | Validate the request; mint the code; return an `access_denied` redirect |
| `GET /api/capture/connections`, `POST /api/capture/connections/:id/revoke` | human, Access | List and revoke. **Available even when the switches are off**, like today's grant routes |

- **Switches.** The public routes need `CAPTURE_API_ENABLED` **and** a new `CAPTURE_CONNECT_ENABLED` (default off). When off, metadata answers `404`; `register`, `token` and `revoke` answer `503` `{ error: "temporarily_unavailable", code: "CAPTURE_DISABLED" }` (plus `error_description`); the MCP route and the approval routes answer `503` with code `CAPTURE_DISABLED`. `scripts/check-bundle.mjs` gains the same check it has for the first switch.
- **HTTPS only**, except on `localhost`, `127.0.0.1` and `[::1]`, as today (`secureTransport`).
- **Validation order at the approval page.** `client_id` and `redirect_uri` are checked first; if either is wrong the page shows an error and **never redirects**. Later errors (missing PKCE, a method other than `S256`, wrong `resource`) redirect with the OAuth error, `state` and `iss`.
- **`resource` is required** and must equal the resource above on authorize and token requests, else `invalid_target`. The issued scope is always exactly `capture:upload`, whatever was asked, and the token response says so.

### 5.2 Client registration (CJ2)

- DCR accepts `client_name` (1–60 printable characters, the device flow's rule: no direction overrides, invisible characters or line separators, which could hide or reorder the text beside the name on the approval page) and 1–5 `redirect_uris`, each `http` on `localhost`, `127.0.0.1` or `[::1]`, with no user info or fragment. Anything else is `invalid_redirect_uri`. No client secret is issued.
- **Registration stores nothing.** The `client_id` is `ecl_` + base64url of `{ name, redirectUris }`, at most 1 KB, and every use decodes it and applies the rules above again. It needs no signature: anyone may register, so a hand-made id gains nothing that calling the endpoint would not give. This removes a public write endpoint, its cap and its purge. It also removes the failure seen in C0, where Claude Code keeps using a cached `client_id` long after an abandoned login. The probe accepted ids of this form.
- **Redirect match.** Scheme, host, path and query must equal a registered value. Only the **port** may differ, as RFC 8252 §7.3 requires for loopback addresses, extended to `localhost`. Claude Code reuses its registered port, so this is for other clients.
- **No CIMD in C.** It needs Explorer to fetch a URL chosen by an unauthenticated caller, and #42 §12.4 promises no server-side fetch anywhere. DCR is deprecated but still specified, and Claude Code uses it today. CIMD is a follow-up before DCR's removal, and needs its own SSRF design.

### 5.3 Code exchange

The code is `ecd_` + 256 random bits, stored as SHA-256, single use, valid 5 minutes (long enough for the `--no-browser` paste). It carries the client, redirect URI, PKCE challenge, workspace, principal and label. Workspace and principal come only from the Access context at approval (#42 K3).

One D1 batch, using the `GrantStore.mintIf` pattern: a guarded `UPDATE` claims the code; the connection, first refresh token and first access grant are inserted only if that claim won. The claim also re-checks the limit of live connections (§6.4). Two concurrent exchanges yield one connection; the one that loses the claim gets `invalid_grant` and revokes nothing. **A later reuse of the spent code revokes the connection it created.**

### 5.4 Tokens and rolling expiry

| Token | Form | Life | Storage |
| --- | --- | --- | --- |
| Access | `egt_…`, an `agent_tool_grants` row with `connection_id` set | 1 h (today's hard maximum) | SHA-256 only |
| Refresh | `ecr_…`, a `capture_connection_tokens` row | until the connection expires | SHA-256 only |

- **Rolling.** Each successful refresh sets `expires_at = now + 30 days`. The client refreshes only when its hourly token has run out, so "30 days without use" means 30 days since the client last refreshed. A client that refreshes when a session starts keeps the connection alive **without uploading** (C0 saw this even for `mcp list`). That is J2 as decided; the list shows last connected and last upload separately so an idle connection is visible.
- **Rotation.** Every refresh issues a new refresh token and marks the old one used.
- **When a used refresh token is accepted again.** A used token normally signals theft, but C0 showed an honest client doing it: if the answer to a refresh is lost, Claude Code retries the old token at its next start, which could be days later. A used token is therefore accepted if **either** holds:
  1. it was first used less than 60 s ago (parallel clients that do not coordinate as Claude Code does), or
  2. **none of its successors was ever presented**, neither the new refresh token nor its access token. The unseen successors **older than 60 s** are then revoked and a fresh pair is issued. Younger ones stay, so concurrent late retries do not kill each other's pair.

  Otherwise the connection is revoked as a suspected theft (`token_reuse`), and the client gets `invalid_grant`, which it shows as "sign in again". Once anyone has presented a successor, the next use of the old token after the 60 s ends the connection.
- **A replaced refresh token also ends the connection.** Presenting a successor that rule 2 revoked is `token_reuse`: nobody honest holds a token whose answer was lost, so there are two holders. This closes the case where a thief replays the old token first and the honest client still holds the replaced one. The cost: a client that received a successor, left it unused for more than 60 s while another process retried the parent, and then presents it, must sign in again.
- **Refresh re-checks access.** The principal must still pass `WorkspaceAuthorizer.canRead`; otherwise the connection is revoked. Uploads through a connection make the same check. Today's capture routes do **not** (`authenticate` in `worker/captureApi.ts` never calls the authorizer), which is tolerable for a one-hour grant but not for this one.
- **Revocation is immediate.** One batch sets `revoked_at` on the connection and on every live grant of it. An upload already past admission may finish; its result is still only a draft.

### 5.5 Keeping the two capture credentials apart

A connection grant keeps `run_issuer = 'capture'`, so every existing refusal still applies: `/mcp`, `/api/*` and `/api/v1/tools` answer `403 GRANT_PRINCIPAL_MISMATCH` (`checkMatrix`). It is distinguished by `connection_id` and its own audience, `explorer-capture-mcp/v1`.

- The REST capture routes accept only grants **without** a `connection_id`; the MCP route accepts only grants **with** one. The wrong kind is `401 TOKEN_INVALID`. This is also the audience check MCP requires.
- `assertUsable` picks the expected audience from `connection_id`.
- `DeviceFlowService.listGrants` and `revokeGrant` ignore connection grants. Otherwise the hourly tokens would flood today's "active connections" list and break the first-memory card, which revokes every active grant it finds (`web/onboarding/FirstMemoryCard.tsx`).

## 6. The MCP endpoint

### 6.1 Transport

Stateless Streamable HTTP with JSON answers, the same methods, protocol versions and error placement as #21 §6.2. The JSON-RPC envelope handling moves from `worker/mcp.ts` into a shared `worker/mcpProtocol.ts`, with #21's tests unchanged. Differences:

- No caller class and no run binding. The bearer is the only credential, and an Access assertion is ignored (#42 §5.1).
- Any request with an `Origin` header is refused with `403 ORIGIN_NOT_ALLOWED`: these clients are not browsers.
- A missing or dead token is HTTP `401` with `WWW-Authenticate: Bearer resource_metadata="…", scope="capture:upload"`, plus `error="invalid_token"` when a token was sent. The bearer is checked before the body is read.
- The body is capped at `CAPTURE_LIMITS.bodyBytes` + 4 KiB for the JSON-RPC wrapper. The memory itself is held to the normal limit by the validator.

### 6.2 The tool

`tools/list` returns exactly one tool:

- **Name:** `capture_upload`. **Arguments:** `{ "memory": <explorer-capture 1.0 envelope> }`. There is no Markdown variant and no field for a workspace, label or connection.
- **Input schema stays under 5,000 bytes**, because Codex's default limit is 5,000 and the full schema is 6,933. The published schema describes top-level fields, item required fields and enums, and refers to `/agents/capture/v1/memory.schema.json` for the rest. It is generated from the Zod schema, and a test asserts both the size and that every valid fixture passes it. The server always validates with the full `validateCapture`.
- **Description** carries the rules that matter if the guide was never read: get a yes to the exact payload first; no secrets; one memory per call; say "received", never "saved".
- **Annotations:** `readOnlyHint: false`, `destructiveHint: false`, `idempotentHint: true`, `openWorldHint: false`, and `_meta["anthropic/requiresUserInteraction"]: true`, so Claude Code asks before **every** call. C0 confirmed that it overrides allow-lists, shows the whole memory, and refuses in non-interactive runs, while without it an allow-listed tool uploads silently. This backs rule 2 with the client's own prompt. It is not a guarantee for other clients.
- **Findable by name.** Claude Code loaded the tool on demand through its tool search, so the name and the first words of the description must say "Explorer", "memory" and "review".

### 6.3 Upload

The REST handler's body moves into one function used by both transports, so validation, secret screening, replay, debit, processing and audit cannot drift. Connection specifics:

- **Idempotency is scoped to the connection.** `capture_receipts.grant_key` holds the connection id, not the hourly grant id. A retry after a token refresh is then still a replay.
- **Success** is today's receipt with an absolute `reviewUrl`: `{ receiptId, captureId, status: "received", inMap: false, duplicate, replayed?, reviewUrl }`.
- **Failures** found after the tool is identified are `isError: true` results in #21's `{ code, error, retryAfterSeconds? }` shape, plus `details` (paths and reason codes, never content).
- **There is no status tool.** The issue limits the connection to `capture_upload`. The person sees processing state in Explorer.

### 6.4 Limits (CJ3)

| Limit | Value | Counted from |
| --- | --- | --- |
| New receipts per connection | 10 per rolling hour, 40 per rolling 24 h | `capture_receipts` by `grant_key`; the existing unique index covers the prefix |
| Rejected uploads | 20 per minute per connection | audit rows, as today |
| Parallel uploads | 1 per connection, across its access grants | #21 admission |
| Live connections | 10 per workspace | checked at approval and again at exchange |

Over the limit is `RATE_LIMITED` with `retryAfterSeconds`. Replays are free, and a duplicate counts, as today. The rate check runs while the request holds the connection's one upload slot, which is claimed atomically and kept until the receipt is stored, so two tokens used at the same moment cannot both pass it: the second gets `PARALLEL_LIMIT` and retries. The slot is a lease, so a stalled request does not block the connection for good. The statement that inserts a receipt therefore re-checks, in the same transaction, that the request still holds the slot and that both windows have room; otherwise the whole write rolls back and the call answers `RATE_LIMITED` or `CALL_TIMEOUT`. That statement takes the time from the database as it runs, not from the request: the lease check, both windows and the receipt's `received_at` share it, so a write that reaches the database after its lease expired stores nothing. A write that commits inside the lease but settles after it is stored and counted while the call answers `CALL_TIMEOUT`; the retry is a free replay. The check that names the reason uses the same clock, and a write refused for a window that has moved on by then is still `RATE_LIMITED`. A refused call is not debited. `max_calls` on each hourly grant stays at the existing hard 20 as a backstop.

## 7. Data and migration

One additive migration, `NN_capture_connections.sql` (`NN` is the next free number at implementation time; `0012` today).

```sql
CREATE TABLE capture_oauth_codes (
  code_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL, redirect_uri TEXT NOT NULL, code_challenge TEXT NOT NULL,
  workspace_id TEXT NOT NULL, principal_id TEXT NOT NULL, label TEXT NOT NULL,
  connection_id TEXT,                       -- set by the winning exchange; reuse revokes it
  created_at TEXT NOT NULL, expires_at TEXT NOT NULL
);
CREATE TABLE capture_connections (
  id TEXT PRIMARY KEY,                      -- con_…
  workspace_id TEXT NOT NULL, principal_id TEXT NOT NULL,
  client_id TEXT NOT NULL, client_name TEXT NOT NULL, label TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_refreshed_at TEXT NOT NULL, last_upload_at TEXT,
  expires_at TEXT NOT NULL,
  revoked_at TEXT, revoke_reason TEXT       -- owner | client | token_reuse | code_reuse | access_lost
);
CREATE INDEX idx_connections_workspace ON capture_connections (workspace_id, created_at);
CREATE TABLE capture_connection_tokens (
  token_hash TEXT PRIMARY KEY,
  connection_id TEXT NOT NULL REFERENCES capture_connections (id),
  parent_hash TEXT,                         -- the refresh token this one replaced; NULL for the first
  grant_id TEXT NOT NULL,                   -- the access grant issued with it
  created_at TEXT NOT NULL,
  used_at TEXT,                             -- first exchanged
  seen_at TEXT,                             -- first time it or its access grant was presented (§5.4 rule 2)
  revoked_at TEXT                           -- an unseen successor that was replaced
);
CREATE INDEX idx_connection_tokens ON capture_connection_tokens (connection_id);
CREATE INDEX idx_connection_tokens_parent ON capture_connection_tokens (parent_hash);
CREATE INDEX idx_connection_tokens_grant ON capture_connection_tokens (grant_id);
ALTER TABLE agent_tool_grants ADD COLUMN connection_id TEXT;   -- NULL for every other grant
CREATE INDEX idx_grants_connection ON agent_tool_grants (connection_id) WHERE connection_id IS NOT NULL;
```

- **Purge** joins the existing lazy purge: codes after 24 h, connection grants 24 h after expiry, and tokens of ended connections after 30 days. A **live** connection keeps its used token hashes, or late reuse could not be detected. That is about one small row per hour of use.
- **Reverse** (documented, never run by tooling): drop the three tables, delete grants with a `connection_id`, then drop the index and column. This ends every connection, which is the safe direction.
- **Archive.** All three tables go into `EXCLUDED_TABLES` with the `agent_tool_grants` reason: token hashes and operational state, never exported. A restored workspace has no connections.
- **#79 (CJ4).** The archive still omits captures and receipts. A continuous connection makes un-reviewed memories accumulate, so that gap starts to matter more. Decided: C may be built locally before #79, but #79 must close before the switch goes on anywhere remote.

## 8. Human surfaces

### 8.1 Approval page

`/connect/authorize`, inside the app but without the map shell. It has the content of §4.1 step 3 in English and Chinese and is usable at 390 px. Its states are: ready, invalid request (no redirect), too many connections, switched off, and connected ("You can close this tab").

### 8.2 Connected tools

A list in Capture → *From an agent*, below today's one-shot connections. #110 says "Settings page", but Explorer has none and #42 §8 commits to no new page. Each row shows the label, the self-reported tool name, connected date, last connected, last upload, uploads in the last 24 h, the expiry date, and **Revoke**.

- Revoke asks once and says what it does: "This tool can no longer upload. Memories already received stay in your review list."
- The list is capped at 100 rows, live connections first, so one that can still upload is always there to revoke.
- Ended connections stay visible for 30 days with the reason. "Ended: an old credential was reused" is something the person should see.
- Recent captures show the connection's label as their source.

### 8.3 Instruction

`captureInstruction` gains the variant `connect`. It is available only for `claude-code`; Codex is added after its probe passes (CJ5). It says: show the command, wait for a yes, run it, tell the person how to sign in and that the tool appears in a new session, and never ask for or handle a token. If the host is unreachable it uses the existing #110 J5 text. The existing variants, including the byte-identical output with `harness` omitted, do not change.

## 9. Disconnecting

| Action | Effect |
| --- | --- |
| **Revoke** in Explorer | Authoritative and immediate. Works even if the device is lost |
| `claude mcp logout explorer-capture`, then `claude mcp remove explorer-capture` | Logout calls `/oauth/revoke` and ends the connection. `remove` alone never contacts Explorer, so the connection lives until it expires or is revoked (both observed). The guide says so |
| Codex | No logout command was found in the documentation, so the guide says to revoke in Explorer |
| 30 days without a refresh | Expires |
| `CAPTURE_CONNECT_ENABLED` off | The public routes and the approval stop at once. Connections survive, and the owner can still list and revoke them. `mcp logout` cannot end one while off |

## 10. Edge change (owner action, not authorized here)

The MCP and OAuth endpoints sit under `/capture-api/v1/*`, which the proposed Bypass already covers ([edge doc](./agent-capture-edge.md) §1). C adds **exactly two paths**:

- `/.well-known/oauth-protected-resource/capture-api/v1/mcp`
- `/.well-known/oauth-authorization-server/capture-api/v1/oauth`

They return static public metadata. `/connect/authorize` and `/api/capture/*` must **stay behind Access**: a Bypass there would remove the human from the approval. `wrangler.jsonc` `run_worker_first` includes the two paths. The rollout order in the edge doc gains: migrate, deploy with the switch off, extend the Bypass, switch on, live check. **#79 must be closed before the switch goes on anywhere remote (CJ4).** Each step needs the owner's separate go-ahead; none is done.

## 11. Slices

| Slice | Scope | Depends on | Exit gate |
| --- | --- | --- | --- |
| **C0 Probe** | Real clients against a throwaway local server, isolated configuration | — | **Claude Code: done, no blocker (§3.1). Codex: open**; run it where Codex is installed, before C4 publishes Codex instructions (CJ5). It does not block C1–C3 |
| **C1 Authorization core** | Migration, `src/capture/connect/`, public OAuth routes, human API, switch, archive exclusion, purge | — (CJ1 decided) | AC-C1–C5, C11 |
| **C2 MCP upload** | `worker/mcpProtocol.ts` extraction, the MCP route, the shared upload function, rate limits, compact schema | C1 | AC-C6–C9 |
| **C3 Web** | Approval page, `_headers`, Connected tools, capture source label | C1 | AC-C10 |
| **C4 Docs and instruction** | `connect` variant (Claude Code; Codex only once its probe passes), guide section and version bump, regenerated `public/agents.md`, OpenAPI, edge doc, status row, getting-started | C2, C3 | drift and no-secret tests |
| **C5 Live check** | Real Claude Code and Codex against the local dev entry with synthetic content | C4 | AC-C12, owner-run |

C2 and C3 touch different files and can run in parallel. **Status (2026-12-26):** C1–C4 implemented locally, not deployed. C4 has Claude Code instructions only. Codex, Linux, Windows and a real Access edge are unverified.

**C5, Claude Code part (2026-12-26).** Real Claude Code 2.1.330 on macOS against the local dev entry, a fresh local D1 and synthetic memories. The model API was a local stand-in, so this does not show that a real model follows the instruction or picks the tool by itself. Observed: sign-in through the approval page; one upload in each of two sessions with a single approval, each asking first; a call in `-p` with `bypassPermissions` refused by the client; an expired access token renewed without the person; **Revoke** ending access; signing in again; `mcp logout` ending the connection on the server. All uploads stayed open proposals, the map stayed empty, and the database held no plaintext token. **AC-C12 is not passed: its Codex half has not been run.**

No slice changes `.github/`, #21's read tools or the capture CLI.

## 12. Acceptance

All runs are local: the dev entry, a fresh local D1, synthetic content, no model or paid call. Time is injected; no test sleeps for days.

| AC | Scenario | Pass |
| --- | --- | --- |
| **AC-C1** | Connect with a scripted public client: discovery from the `401`, DCR, approve, exchange | One connection and one working token. Metadata, issuer and `iss` agree. Nothing exists before the exchange |
| **AC-C2** | Bad requests, table-driven: malformed, oversized or hand-made non-loopback `client_id`; non-loopback, `https` or altered-path redirect; different port; no PKCE; `plain`; wrong verifier; wrong or missing `resource`; expired code; approve without each same-origin check | Only the different port succeeds. Client and redirect errors never redirect. No rows are created |
| **AC-C3** | Code used twice, concurrently and later | One connection. Later reuse revokes it |
| **AC-C4** | Refresh at day 29; no refresh for 30 days; two refreshes within 60 s; **a lost answer, with the old token retried days later**; reuse after a successor was used; principal loses access | Extended; expired; both work; **works, and the unseen pair (older than 60 s) is dead**; connection revoked with reason; connection revoked |
| **AC-C5** | **Revoke**, from Explorer and through `/oauth/revoke`; from Explorer also with the switch off (the public `/oauth/revoke` answers `503` then) | The next MCP call **and** the next refresh fail. Other connections are unaffected |
| **AC-C6** | Upload through the real MCP SDK client | Receipt; one pending proposal; accepted graph and head unchanged until an explicit accept (#42 §11.3 oracle) |
| **AC-C7** | Route matrix: connection token on REST capture, `/mcp`, `/api/*` and grant routes; device grant and read grant on the capture MCP route; any `Origin` header | All refused, nothing written. `tools/list` shows exactly one tool |
| **AC-C8** | Retry of the same memory after a token refresh; same id with a different body; planted secret; oversize; the 11th upload in an hour and 41st in a day | Replay with no debit; `IDEMPOTENCY_KEY_REUSED`; `POSSIBLE_SECRET` with paths only; `INPUT_TOO_LARGE`; `RATE_LIMITED` with a correct wait |
| **AC-C9** | Compact input schema | Under 5,000 bytes; accepts every valid fixture; no drift from Zod. #21's MCP tests pass unchanged |
| **AC-C10** | Browser, 1440 and 390 px, English and Chinese: approve, cancel, invalid request, framed page, list, revoke | As §8. The one-shot device flow and first-memory card e2e still pass, and hourly grants never appear in their lists |
| **AC-C11** | Token hygiene: grep all D1 text columns, server logs, audit rows, URLs, archive export and docs for `egt_`, `ecr_`, `ecd_` | No plaintext token at rest or in logs. The code appears only in the one loopback redirect. The migration applies fresh and on an upgraded database |
| **AC-C12** | Live Claude Code and Codex: connect, upload twice in different sessions, revoke, try again | Second session needs no approval; after revoke the upload fails. Versions are recorded. **Not counted as passed until run** |

Gates per PR: `pnpm typecheck && pnpm test && pnpm build && pnpm check:bundle`, `pnpm test:mcp`, `pnpm e2e:app`, `pnpm e2e:onboarding`.

**On "token never appears in files" (#110 §5).** Explorer can guarantee this for what it writes. Where the *client* keeps its tokens is the client's decision. On macOS, Claude Code used the Keychain, but fell back to a plaintext file readable only by the user when the Keychain refused. So #110's sentence cannot hold on every machine; the guide states this, and the connection's narrow scope and Revoke bound the exposure.

## 13. Risks

- **Codex is documented, not observed**, and Claude Code was observed at one version on one OS. C5 repeats the check with the real server.
- **A stolen refresh token** can upload until it is noticed. Rotation reveals it when both parties use it; the rate limit, the review queue and Revoke bound the damage. It can never read.
- **Easier sending means more to review.** The 40-per-day limit caps it, but a noisy queue is a product problem. Watch the accept and discard ratio under #29 before slice D adds hooks.
- **A public authorization server is new attack surface.** It has one scope, loopback clients only, no secrets, no outbound fetch, and its own switch.
- **DCR is deprecated.** Clients could drop it before Explorer supports CIMD. The follow-up in §5.2 has a real deadline: the specification allows removal from mid-2027.
- **`requiresUserInteraction` is Claude-specific.** Elsewhere rule 2 rests on the tool description, the guide and the client's own approval settings.

**For slice D.** Hooks keep writing local drafts (#110 J3). A confirmed batch can go through the CLI as designed in slice B, or through `capture_upload` one memory at a time. D needs no new credential, but a 20-memory batch would exceed the hourly limit here and should use the CLI's device flow. Slice D's design ([`spec-capture-hooks.md`](./spec-capture-hooks.md) §8) takes the CLI route and does not use this connection.

## 14. Decisions (Jerry, 2026-12-26: all as recommended)

| # | Question | Options considered | Decided |
| --- | --- | --- | --- |
| **CJ1** | How does the tool get its long-lived credential? | (a) MCP OAuth: approve on an Explorer page, no typed code. (b) Local stdio server, device code and OS keychain; needs a checkout on every device. | **(a)**: the token never passes through the model, and the person needs only the URL. C0 found no blocker in Claude Code. It replaces the issue's "device-code approval" for this route |
| **CJ2** | Client registration | (a) DCR now, CIMD as a follow-up. (b) CIMD now, with an SSRF-safe fetch. (c) Both now | **(a)**: keeps "no server-side fetch" true for this slice, and Claude Code uses DCR today |
| **CJ3** | Upload rate limit (J2 asks for one, gives no number) | (a) 10 per hour, 40 per day. (b) 20 per hour, 100 per day. (c) Other | **(a)**: generous for reviewed captures. They are constants and easy to raise |
| **CJ4** | #79 (archive coverage for captures) | (a) Build C now; #79 must close before the switch is turned on anywhere remote. (b) #79 first. (c) Unrelated | **(a)**: no data is at risk while C is local only |
| **CJ5** | Codex, which C0 could not test | (a) Build C1–C3 now; publish Codex instructions only after its probe passes. (b) Wait for the Codex probe first. (c) Ship Claude Code only | **(a)**: the server is standard OAuth either way, so little would change |

## 15. Authorization limits

These decisions settle the design. The local implementation had its own go-ahead. Neither this document nor merging the code authorizes a deploy, remote migration, Cloudflare change, npm publish, paid call, or use of real memories. Tests and probes use synthetic content and isolated configuration directories.
