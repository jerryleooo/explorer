# Spec & TD: Graph Tool API & MCP Server — Scoped Agent Access, Pinned Revisions & Read-only Patch Validation

- **Issue:** [jerryleooo/explorer#21](https://github.com/jerryleooo/explorer/issues/21) (body confirmed 2026-12-08)
- **Builds on:** [#20](https://github.com/jerryleooo/explorer/issues/20) — [`docs/spec-graph-context-retrieval.md`](./spec-graph-context-retrieval.md) (Graph Query Service, bounds, trust labels, `RevisionRef`); [#6](https://github.com/jerryleooo/explorer/issues/6) — [`docs/spec-versioned-graph-diff.md`](./spec-versioned-graph-diff.md) (patch contract, validator, revisions); [#7](https://github.com/jerryleooo/explorer/issues/7) (human review)
- **Coordinates with:** agentaab [#1473](https://github.com/jerryleooo/agentaab/issues/1473) (run-scoped read-only tools and delegation; contract in agentaab PR [#1477](https://github.com/jerryleooo/agentaab/pull/1477) @ `de71944e`, `docs/plans/2026-12-08-run-scoped-app-context-tools-1473-{spec,tech-design}.md`), [#1472](https://github.com/jerryleooo/agentaab/issues/1472) (structured results and validator repair loop), [#1476](https://github.com/jerryleooo/agentaab/issues/1476) (Explorer dogfood, integration acceptance); Explorer #9 (product integration), #16/#17 (interchange)
- **Authentication baseline:** #9's merged design §13.4 — Cloudflare Access ("Jerry only") in front of the Worker, Worker-side `Cf-Access-Jwt-Assertion` verification, separate `worker/dev.ts` dev entry. Its pending decision 1 ("inbound authentication for agentaab → #21 tools behind Access … chosen in #21's design") is answered in §3.3
- **Versioned contract:** `agentaab.run-tool-binding.v1` (agentaab side) ↔ `explorer-tools/v1` (this document). §4, §5.3, §7.1 and §10 are kept 1:1 with #1477 spec §2–§4; a change to either side is a `v2` (§10.3)
- **Status:** Design Review (Stage 1), revision 3 (aligned with #1477 @ `de71944e`, incl. its reviews 6251511287 / 6251756891, and Jerry's D1–D5 rulings of 2026-12-09)

## 1. Product Boundary & Goal

Explorer becomes a knowledge environment that authorized agents can **read** and **propose changes to**, without ever writing to it directly:

- Agents retrieve bounded, revision-pinned knowledge on demand through a small set of typed tools.
- Agents can **dry-run** a proposed Graph Patch against Explorer's own validator and repair it from structured diagnostics.
- Agents never commit. A proposed patch becomes a draft only when Explorer itself stores it, and knowledge changes only when a human accepts operations through #6/#7.

The tools are exposed twice, through one implementation: a versioned REST API and an MCP adapter. #20's Graph Query Service and #6's validator are the only logic behind them.

### 1.1 Current state (checked against live GitHub and code on 2026-12-09)

**Explorer**

- `main` @ `384c280`. `/api/*` has **no authentication in code**. The repository is pinned to one workspace (`"default"`). There are no users, sessions or tokens in the schema. The decided production model (#9 §13.4) is Cloudflare Access with only Jerry's identity allowed, plus Worker-side assertion checks; no Access application exists yet.
- `GET /api/graph` returns the whole accepted graph. Existing endpoints are not suitable as agent endpoints: they are unauthenticated, unbounded and include writes.
- #6 implementation is open (PR #14). Its `validatePatch(ops, acceptedGraph, draftNodes, draftEdges, options)` (`src/domain/patch.ts`) takes a **full** accepted graph.
- #20's design (PR #23, merged as `bce575d`, `docs/spec-graph-context-retrieval.md`) defines the query service and the trusted `QueryContext` seam this design plugs into.
- #9's merged design consumes #21: Explorer mints a run-scoped grant for its own agentaab runs, passes it through agentaab's delegation mechanism (never the prompt), and builds the Q&A evidence set and the C5 ID scope from **#21's audit of what each tool call returned** (IDs and exact line ranges) (#9 §5.2, §6.1).
- #16's design (PR #22) proposes a pure `validatePatchArtifact` with a diagnostic code registry and `candidateDigest` for #21 (§5.5).
- No Cloudflare Worker or D1 database exists for Explorer, `database_id` is a placeholder, and the repository has no CI workflows.

**agentaab** (`master` @ `cbe2ec98`, read only)

| Capability | Measured state | Relevance |
| --- | --- | --- |
| Outbound MCP client | `workflowMcp.ts`: Streamable HTTP, protocol `2025-11-25` (exact match required on `initialize`), accepts JSON or SSE responses, `tools/list` + `tools/call`, egress/SSRF guard with trusted origins (`WORKFLOW_MCP_TRUSTED_ORIGINS`) | Explorer's remote MCP endpoint must speak this (§6.2) |
| Tools in single-agent runs | `single-agent-definition-v1`: tool kinds `mcp` (with `endpoint`) and `function`; limits `max_tool_calls`, `max_parallel_tool_calls` (≤ 8, #1016 closed) | Bounded tool-using runs exist |
| Tool credentials | `runtimeAgentSkillExecution.ts` → `createRuntimeWorkspaceConnectionResolvers(env, { appSlug, appType })` → **creator workspace connection** credentials (`static_secret`, `bearer`, OAuth kinds) | **One credential per creator connection.** There is no per-End-User, per-run credential, and no trusted per-run injection of workspace scope or revision |
| End-User delegated connectors | #1355 **open** | Not available |
| Run-scoped application context tools | #1473 **open**; contract PR #1477 open (docs only, HEAD `de71944e`), implementation not started | Not available; contract agreed in §10 |
| Strict structured results / validator repair | #1472 **open**, no linked PR | Not available |
| Explorer dogfood | #1476 **open**, tracking only | Integration acceptance lives there |

**Consequence.** Today agentaab could call Explorer only with a creator-wide static secret, set once in a connection, shared by every user and run, and with no per-run workspace or revision binding. That is exactly what #21 must not accept ("no shared unrestricted token"). The Explorer side of #21 can be built and fully tested locally without agentaab, but the **live agentaab integration gate is blocked on agentaab #1473** (§10).

### 1.2 Goals

1. **T1 – One service, two transports.** REST and MCP call the same tool handlers, the same validators and the same authorization middleware.
2. **T2 – Scoped by the server, never by the model.** Workspace, principal, allowed tools, pinned revision, expiry and run binding come from a server-side grant (§4). Tool arguments cannot set or widen them.
3. **T3 – Read-only.** No tool writes knowledge, proposals, review state, cursors or revisions. There is no commit tool.
4. **T4 – Pinned.** Every call in a run reads the grant's revision. No silent head substitution.
5. **T5 – Bounded and audited.** Per-call and per-grant limits are enforced by Explorer. Every call leaves a metadata-only audit record.
6. **T6 – Fail closed.** Missing, expired, revoked or mismatched authorization denies the call. Without Access configuration, every agent route returns `503 AUTH_NOT_CONFIGURED`.

### 1.3 Non-goals (P0)

- Any write tool, auto-commit, hidden approval tool, or draft creation through tools.
- Draft access for agents (needs a separate scope; later).
- Arbitrary SQL/Cypher/DSL, plugin framework, provider keys in Explorer.
- A full OAuth 2.1 authorization server for third-party MCP clients (P1, §6.4).
- Building Explorer user login or the shared Access middleware (#9 §13.4 builds it; #21 extends it, §3).
- Implementing anything inside agentaab.

## 2. Core Concepts & Invariants

| Concept | Definition |
| --- | --- |
| **Principal** | The verified Access identity of a user who authorizes a run (§3) |
| **Tool grant** | A server-side record that authorizes one agent run to call a set of tools on one workspace at one revision until an expiry. Presented as an opaque bearer token |
| **Run binding** | The grant's association with exactly one agent run (`runRef`). For agentaab grants it is fixed **before any tool call**, either at mint (`prebound_run_id`) or by a one-time bind proof (`explicit_bind_proof`); there is no first-call binding (§4.3) |
| **Tool call** | One invocation of one tool through REST or MCP, with one audit record |
| **Candidate digest** | SHA-256 of the normalized patch submitted to `graph_validate_patch` (§5.6) |

**Invariants**

- **A1 – Grant is the only source of scope.** `QueryContext` (#20 §3.1) for a tool call is built only from the verified grant. Unknown argument fields are rejected (`additionalProperties: false`), so a model cannot even send `workspaceId`.
- **A2 – Least privilege.** A grant lists exact tool names. Calls to other tools fail even if they exist.
- **A3 – One revision per grant.** `QueryContext.pinnedRevision = grant.revision`. A tool argument `revision`, if present, must equal it.
- **A4 – Zero knowledge writes.** Tool calls may write only the grant counters and audit tables (§8). Acceptance compares every other table before and after.
- **A5 – No secret in model-visible data.** Tokens never appear in tool results, errors, audit records, traces, capability inputs or logs.
- **A6 – Validator ≠ approval ≠ truth.** `graph_validate_patch` reports structural validity at a revision. Commit revalidates everything (#6 §4.2, §4.4).

## 3. Authentication: Two Layers

#21 sits behind the authentication model decided in #9 §13.4. Tool calls need **two** independent checks: an edge-level caller check (who may reach the tool routes at all) and a per-run grant (what this run may read). Neither alone is enough.

### 3.1 What #21 needs from the Access middleware (built by #9 slice 2 or whichever issue reaches `main` first)

```ts
interface VerifiedCaller {
  kind: "user" | "service";       // Access user JWT, or Access service-token JWT
  principalId: string;            // user: the verified identity; service: the service token's client ID (common_name)
}
interface WorkspaceAuthorizer {
  /** Fail closed: unknown principal → none. Today: the single allowed user → the single workspace. */
  canRead(principalId: string, workspaceId: string): Promise<boolean>;
}
```

The middleware verifies the `Cf-Access-Jwt-Assertion` exactly as #9 §13.4 specifies (team issuer, team keys only, RS256, `aud`, `exp`/`nbf`), and #21 reuses it unchanged. #21 adds only the `service` case below.

### 3.2 Production premise, Jerry's rulings and route classes

**Decided by Jerry:** a new `explorer` Worker and D1 database behind Cloudflare Access that admits **only Jerry**; deployment only after every Explorer issue passes acceptance; no resources or credentials are created now.

**Rulings on D1–D5 (2026-12-09).** These replace the earlier pending-decision list; only the D3 parameters in §13 are still open.

| # | Ruling | Effect on this design |
| --- | --- | --- |
| D1 | **Approved, test environment only.** Machine access by agentaab is allowed in the **isolated test environment** (§3.6) and **only on the tool routes**, with an Access service token **plus** a per-run grant, for the read-only tools and the side-effect-free `graph_validate_patch` | §3.3 applies to the test environment. **Production authorization is not widened this round:** the production Worker ships with the service caller disabled (§3.3, "Configuration") |
| D2 | **Rejected.** No service token for desktop MCP clients | Desktop and stdio use Jerry's interactive `cloudflared` login (§3.4) |
| D3 | **Approved in direction.** The isolated test environment for the live agentaab test | Domain, cost cap and Access creation method await Jerry's confirmation (§13). Until then: no resources, no credentials, no integration runs |
| D4 | **Rejected.** Agents never mint their own grants; no non-browser conversation push; no general unattended access | Only Explorer server code (for its own runs) and Jerry (interactively) mint grants (§4.2). The service caller can bind and self-revoke a grant it already holds, never create one |
| D5 | **Approved.** Settle the #1473 contract first, implement in parallel with #21 | §10 is the agreed contract, 1:1 with #1477 |

| Routes | Edge (Access) | Worker check (always, not only the edge) | Then |
| --- | --- | --- | --- |
| **Human routes:** every existing and new `/api/*` route except the tool routes below, incl. `POST /api/v1/grants`, `GET /api/v1/grants/:id`, `GET /api/v1/grants/:id/audit` | The main Access application, policy "Jerry only" | User assertion, `aud` = main app tag, identity = Jerry (#9 §13.4). A service assertion is always `403` | Normal handling; grants are minted only here or by Explorer server code (§4.2) |
| **Tool routes:** `GET /api/v1/tools`, `POST /api/v1/tools/:name`, `POST /mcp`, `POST /api/v1/grants/:id/bind`, `POST /api/v1/grants/:id/verify`, `POST /api/v1/grants/:id/revoke` | **Production:** the same main application ("Jerry only"); no service token. **Isolated test environment only (D1):** a second Access application scoped to exactly these paths, policy = Jerry **or** the one test service token | User assertion as above, **or** (test environment only) a service assertion per §3.3 | **Plus** a valid grant (§4.4). Neither assertion alone reads any data. `bind`/`verify`/`revoke` act only on the grant whose bearer token is presented (§4.3) |

`POST /api/v1/grants/:id/revoke` is in both classes: Jerry may revoke a grant he owns with his user assertion; a service caller may revoke only the grant it presents (§4.3). Service assertions are rejected on every route outside the tool routes, even if Access were misconfigured to forward one. Passing the route class is necessary but not sufficient: every grant use also passes the caller ↔ grant matrix (§4.5).

### 3.3 Machine access: Access service token (isolated test environment only, D1)

An Access service token limited to the tool routes, combined with #21's run-scoped grant. No Access bypass on any path (a bypass would leave the grant as the only check on an internet-facing route). This matches #1477 spec §3.1.

| Aspect | Design |
| --- | --- |
| **Configuration** | The service caller is enabled only when both `ACCESS_TOOLS_AUD` and `ACCESS_SERVICE_CLIENT_IDS` are set. The production configuration leaves them **unset**, so every service assertion there is `403`. Enabling machine access in production would be a new decision by Jerry, not a configuration change by an implementer |
| **Issuance** | After Jerry confirms the D3 parameters (§13), Jerry creates one service token ("agentaab → explorer tools, test") in Cloudflare Zero Trust with an expiry, and adds it to the test tool-path application's policy with a Service Auth rule. The implementer creates nothing |
| **Where the secret lives** | Only in Cloudflare and in **agentaab**: an encrypted workspace tool connection with provider `cloudflare_access_service_token`, bound to the Explorer test origin and the path prefixes `/mcp`, `/api/v1/tools/`, `/api/v1/grants/` (#1477 spec §3.1). agentaab's released capability holds only a reference `edge_credential_ref`. The secret never reaches Explorer, the repository, prompts, tool results, audit rows, traces or logs. Explorer stores only the **client ID** (not secret) in `ACCESS_SERVICE_CLIENT_IDS` |
| **Worker-side verification** (never trust the edge alone) | Same verifier as #9 §13.4: team issuer, team keys only, RS256, `exp`/`nbf`. Additionally, for a service assertion: `aud` must equal `ACCESS_TOOLS_AUD`, the token must carry no user `email`, its `common_name` must be in `ACCESS_SERVICE_CLIENT_IDS`, and the route must be a tool route. Request headers named `CF-Access-Client-*` are ignored by the Worker; only the signed assertion counts |
| **Mapping to scope** | The service token identifies the **caller** (agentaab), never the data scope. Scope comes only from the grant (§4): workspace, Jerry as `principalId`, tools, revision, run, expiry. A service caller with no grant gets `401 TOKEN_MISSING` |
| **Mapping to audit** | Every audit row records `caller_kind` (`user` / `service`) and `caller_id` (Jerry's identity or the service client ID) next to the grant, run and tool-call IDs (§8), so each read is attributable to both the machine caller and the run Explorer started |
| **Rotation** | Create a new token → add it to the policy → add its client ID to `ACCESS_SERVICE_CLIENT_IDS` → update the agentaab connection → verify one call → remove the old client ID and delete the old token. Both IDs are accepted only during that window. The token's expiry forces rotation |
| **Revocation** | Any one of: delete the token or remove it from the policy (edge), remove its client ID from `ACCESS_SERVICE_CLIENT_IDS` (Worker), or revoke grants (§4.2). The first two stop all agentaab calls immediately (agentaab treats the edge `401`/`403` as fatal, #1477 spec §2.5); grants stop single runs. Tearing down the test environment deletes the token |

### 3.4 Desktop MCP clients and the local stdio bridge use the same checks

- **Against production (after deployment):** the stdio bridge (§6.3) authenticates as **Jerry**, not as a machine: it obtains Jerry's Access user token through `cloudflared access login` / `cloudflared access token -app=<explorer URL>` (Jerry's interactive login, cached by `cloudflared`) and sends it with each request, so the Worker sees the same Jerry user assertion as the browser. It also sends a grant that Jerry minted (§4.2). This stays "only Jerry" and adds **no new credential**. A service token for desktop clients was rejected (D2, §3.2).
- **Locally:** the bridge talks to `pnpm dev`. Following #9 §13.4, the deployed entry `worker/index.ts` always mounts the Access middleware with no local switch; missing Access configuration gives `503 AUTH_NOT_CONFIGURED`. The dev entry `worker/dev.ts` supplies a fixed local Jerry identity and, for tests, a fixed local dispatcher service caller (`{ kind: "service", principalId: "local-test-dispatcher" }`, the only member of the dev entry's dispatcher set, §4.5) and a two-user membership fixture; it is never in the production bundle (#9's bundle check). This is the **only** place an agentaab grant can be used without a real service token, and it exists only in the dev entry. The grant checks, scope, budgets and audit run unchanged in both entries, so local tests exercise the same code path apart from JWT verification, which has its own tests (#9 §13.4 list plus the service-assertion cases in §11.3).

### 3.5 Multi-user

Today there is one user and one workspace. The grant model already carries `principalId` and `workspaceId`, and every call re-checks `WorkspaceAuthorizer.canRead`, so adding users later changes the authorizer, not #21. The two-user acceptance tests (AC2) run in `worker/dev.ts` with a fixture authorizer backed by test membership rows; they prove isolation in code, not a production multi-user setup.

### 3.6 Isolated test environment (D3, not created)

The live agentaab test (AC4, #1476) runs only here, never against production. Shape, matching #1477 spec §5.2: a separate non-production Explorer Worker and D1 database holding only the synthetic #20 fixture; the main Access application ("Jerry only") plus the test tool-path application and its one service token (§3.3); Explorer's test origin in agentaab's trusted MCP origins. Its domain, cost cap and Access creation method are the only open items (§13). Until Jerry confirms them nothing is created, no credential exists and no integration run happens. The local slices (§12.2, 1–3) need none of it.

## 4. Tool Grants (Explorer-owned delegation)

### 4.1 Grant record

```ts
interface ToolGrant {
  id: string;                         // "grt_" + random, matches ^grt_[A-Za-z0-9._-]{8,120}$ (#1477)
  workspaceId: string;
  principalId: string;                // the user who authorized the run
  tools: ToolName[];                  // exact allowlist, subset of §5.1
  revision: RevisionRef;              // { seq, revisionId } (#20 §12); the same shape as #1477 `revision`
  runRef: {
    issuer: "agentaab" | "local";
    runId: string | null;             // agentaab: never usable while null (§4.3); local: always null
    appSlug: string | null;           // agentaab: the capability Explorer starts; checked at bind/verify
    agentaabUserHash: string | null;  // agentaab: the run's End User principal as agentaab derives it (§4.2); checked on every call
  };
  binding: null | {                   // only for explicit_bind_proof (§4.3)
    clientRunId: string;              // ^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$, e.g. "crid_…"
    proofHash: string | null;         // SHA-256 of the one-time bind secret; null after use
    deadlineAt: string;               // ≤ createdAt + 60 s
    boundAt: string | null;
  };
  audience: "explorer-tools/v1";
  producingClaimOrigin: ClaimOrigin;  // §5.5: set by Explorer at mint from the run's purpose; always "ai" for local grants
  turnSourceIds: string[];            // §5.5: ≤ 20 sources attached to the current turn, checked to be in the workspace at mint
  limits: { maxCalls: number; maxResponseBytesTotal: number; maxCallMs: number; maxParallelCalls: number };  // §5.3
  createdAt: string; expiresAt: string;     // ≤ 15 minutes by default, hard max 60
  revokedAt: string | null;
  usage: { calls: number; responseBytes: number };
}
```

- **Token:** 256 random bits, base64url, prefixed `egt_` (43 characters after the prefix, inside #1477's `^egt_[A-Za-z0-9_-]{32,256}$`). Only its SHA-256 is stored. It is returned once, at mint time.
- **Opaque token instead of a JWT:** every call needs a database read anyway (revision checks, counters), and opaque tokens give immediate revocation, per-grant budgets and no signing-key management. The extra cost is one indexed D1 lookup per call, measured in §11.4.
- **Scope digest:** `resource_scope_digest = "sha256:" + hex(SHA-256(canonicalJson({ audience, workspaceId, principalId })))`, computed at mint and handed to agentaab (§10.1). It is a correlation value agentaab may put in traces and compares on rebind; it is not a secret and not an authorization input. Explorer re-derives scope from the grant row on every call.

### 4.2 Minting

| Who mints | How | When |
| --- | --- | --- |
| Explorer server, for its own agentaab invocations (#9 organize/ask turns) | Internal function `mintToolGrant({ tools, revision, runRef, binding, limits, ttlSeconds, producingClaimOrigin, turnSourceIds })` (`runRef` includes `appSlug` and `agentaabUserHash`, below), called by Explorer's server code with the turn's pinned base revision and the tool set the capability needs. Returns the token, grant ID, scope digest and, for `explicit_bind_proof`, the one-time bind secret. Explorer assembles the `tool_bindings` entry from these (§10.1) and keeps the token and bind secret only in memory for the outbound agentaab request | Per run; per rebind (§4.3) |
| Jerry, for a desktop MCP client | `POST /api/v1/grants` (Access user identity, §3.2), body `{ tools, revision?, ttlSeconds? }`; `revision` defaults to head and is resolved and returned. Always `issuer = "local"` | On demand, interactively |
| Local dev (`worker/dev.ts`) | `pnpm agent:grant:local -- --tools … --revision … [--issuer agentaab --mode prebound|bind-proof]` calls the dev Worker's grant route and prints the values a local test needs | Tests and local use |

**Principal mapping (Explorer principal → agentaab End User), fixed by the issuer.** Explorer starts every agentaab run itself, server to server, acting for the verified Explorer principal of that turn (#9 owns the call). It always names the End User as `agentaab_end_user_id = agentaabEndUserId(principalId) = "exp_" + hex(SHA-256("explorer-end-user:v1:" + principalId))[0:32]`, a stable, opaque, non-reversible ID that carries no email, sent with Explorer's server credential as `sk_app_` + `on_behalf_of`. `principalId` is the verified Access identity (§3.1), or `worker/dev.ts`'s fixed local test principal; no client-supplied ID or hash is ever used. agentaab derives `runtime_user_hash = sha256Hex("${app_slug}:${agentaab_end_user_id}")` (#1477 spec §3.2). Explorer computes the same value, `agentaab_user_hash`, at mint and stores it as `agent_tool_grants.agentaab_user_hash`. In `prebound_run_id`, agentaab's run-creation response also returns `runtime_user_hash`; Explorer mints only if it equals its own computation, otherwise it cancels the run and mints nothing. The binding between the two principals is therefore decided by Explorer, the trusted issuer, from its own verified principal; it is never taken from a request body, a model or agentaab alone.

Nobody else mints: no tool route and no service caller can create a grant (D4). `POST /api/v1/grants/:id/revoke` revokes (§4.3). Explorer also revokes a run's grant when it receives that run's terminal result (success, failure, cancel, timeout), so a finished run cannot keep reading; agentaab does the same from its side (#1477 spec §4.2).

### 4.3 Run binding, revocation and replay (no `pending_binding` window)

An earlier draft bound an agentaab grant on its first tool call. That left a window in which anyone holding a leaked token could bind it to a different run first. It is removed. **A tool route never accepts an agentaab grant whose `run_id` is null** (`403 GRANT_NOT_BOUND`), and nothing is ever bound implicitly. Every agentaab grant uses one of the two modes of #1477 spec §4.1:

| Mode (`binding_proof.mode`) | Used for | Explorer side |
| --- | --- | --- |
| **`prebound_run_id`** | Durable agentaab runs (#1477 TD §4.2) | Explorer first creates the run with `tool_binding_mode: "deferred_grant"`; agentaab returns the run ID and holds the run in a not-queued waiting state for at most 60 s. Explorer then mints the grant **with `run_id` already set** and calls agentaab's `bind-tools`. The grant is usable only with that run ID; there is no unbound moment |
| **`explicit_bind_proof`** | Synchronous runs (`chat-messages`, `completion-messages`) and single-request durable runs (#1477 TD §4.1) | Explorer mints the grant with `run_id = NULL`, a fresh `client_run_id`, a 256-bit one-time bind secret (`egb_…`, stored only as `bind_proof_hash`) and `bind_deadline_at ≤ created_at + 60 s`, and sends both in the same `tool_bindings` entry. Before the model's first turn, agentaab calls `POST /api/v1/grants/:id/bind` (below). Until that succeeds every tool route answers `403 GRANT_NOT_BOUND`, and the token alone cannot bind |

**Issuer receipt.** `bind` and `verify` both return the same authoritative receipt, taken from the grant row, never from the request:

```ts
interface GrantReceipt {
  grant_id: string; run_id: string; app_slug: string;
  runtime_user_hash: string;                     // = agent_tool_grants.agentaab_user_hash
  audience: "explorer-tools/v1";
  resource_scope_digest: string;                 // recomputed from the grant's workspace and principal (§4.1)
  revision: { seq: number; revisionId: string };
  allowed_tool_ids: ToolName[];                  // = grant.tools
  expires_at: string;
}
```

agentaab compares it with its entry principal, the binding it was given and, on rebind, the stored original (#1477 spec §3.2). A caller-supplied digest is therefore checked against the issuer's value and never trusted alone.

**`POST /api/v1/grants/:id/bind`** (tool route; caller = an allowed agentaab dispatcher per §4.5: the test service token in the isolated environment, or the dev entry's local dispatcher in local tests; a user caller is `403 GRANT_PRINCIPAL_MISMATCH` before any mutation):

- Headers: Layer 1 (test environment), `Authorization: Bearer egt_…`, `X-Agentaab-Run-Id`, `X-Agentaab-User-Hash`. Body: `{ run_id, client_run_id, bind_secret, app_slug, runtime_user_hash }`, all required (strict schema, `additionalProperties: false`, ≤ 2 KB). `X-Agentaab-Run-Id ≠ body.run_id` or `X-Agentaab-User-Hash ≠ body.runtime_user_hash` → `400 INVALID_ARGS`.
- **Before any mutation**, the same live checks as `verify` steps 1–3, 5 and 6 (below), in that order: tool routes enabled and caller verified; bearer, header/body consistency; grant lookup and caller ↔ grant matrix (§4.5); then live `WorkspaceAuthorizer.canRead(principal_id, workspace_id)` (`403 WORKSPACE_FORBIDDEN`) and the pinned revision still existing with that `revisionId` (`409 REVISION_MISMATCH` / `410 REVISION_UNAVAILABLE`). A failure here leaves the proof unconsumed and the grant unbound, and nothing about the bind secret is revealed; agentaab treats these codes as terminal before Turn 1. Access removed or the revision reset in the instant between these reads and the CAS is caught by the same checks on every later call (§4.4), and those codes are terminal too, so no data is read on a stale authorization.
- Then one atomic statement:
  `UPDATE agent_tool_grants SET run_id = ?, bound_at = ?, bind_proof_hash = NULL WHERE id = ? AND token_hash = ? AND run_issuer = 'agentaab' AND run_id IS NULL AND bind_proof_hash = ? AND client_run_id = ? AND app_slug = ? AND agentaab_user_hash = ? AND revoked_at IS NULL AND expires_at > ? AND bind_deadline_at > ? RETURNING *`.
  The proof is destroyed in the same statement, so it works at most once.
- No row → a follow-up read of the grant (already authenticated by `id` + `token_hash`) picks the first matching code, principal first: `agentaab_user_hash` differs → `GRANT_PRINCIPAL_MISMATCH` (`403`); `GRANT_REVOKED`, `GRANT_EXPIRED` (`401`); `run_issuer` not `agentaab` → `GRANT_BINDING_PROOF_INVALID` (`403`); `run_id` set → `GRANT_ALREADY_BOUND` (`409`); deadline passed → `GRANT_BINDING_EXPIRED` (`403`); otherwise `GRANT_BINDING_PROOF_INVALID` (`403`). An unknown token or a token that does not belong to `:id` is `401 TOKEN_INVALID`, the same as on tool routes. A failed bind changes nothing; the 60 s deadline bounds guessing, and the secret has 256 bits.
- Success → `200 { bound: true, ...GrantReceipt }`, so a bind receipt certifies exactly what a `verify` receipt certifies (current access and a servable revision). Audited (`tool = "grant.bind"`). agentaab drops the bind secret from memory (#1477 TD §4.1); Explorer drops its copy when the run request returns.

**`POST /api/v1/grants/:id/verify`** (tool route, read-only): used by agentaab before it stores a `prebound_run_id` binding and on every `rebind-tools` (#1477 spec §3.2).

- Headers: Layer 1 Service Token (test environment; the dev entry's local dispatcher in local tests, §4.5), `Authorization: Bearer egt_…`, `X-Agentaab-Run-Id`, `X-Agentaab-User-Hash`. Body: `{ run_id, app_slug, runtime_user_hash }`, all required (strict, `additionalProperties: false`, ≤ 2 KB).
- Checks, in this order, fail closed:
  1. Tool routes enabled (`AGENT_API_ENABLED`, else `503 AGENT_API_DISABLED`), Access configured (`503 AUTH_NOT_CONFIGURED`) and caller verified for the tool routes (§3.2).
  2. Bearer present and well-formed (`401 TOKEN_MISSING` / `TOKEN_LOCATION_INVALID` / `TOKEN_INVALID`); `X-Agentaab-Run-Id = body.run_id` and `X-Agentaab-User-Hash = body.runtime_user_hash` (`400 INVALID_ARGS`).
  3. Grant lookup by `(id, token_hash)` (`401 TOKEN_INVALID`), then the caller ↔ grant matrix (§4.5; `403 GRANT_PRINCIPAL_MISMATCH`).
  4. `revoked_at` (`401 GRANT_REVOKED`) → `expires_at` (`401 GRANT_EXPIRED`) → `run_issuer = 'agentaab'` and `run_id` not null (`403 GRANT_NOT_BOUND`) → `run_id` and `app_slug` equal (`403 GRANT_RUN_MISMATCH`) → `agentaab_user_hash` equal (`403 GRANT_PRINCIPAL_MISMATCH`).
  5. Live re-check of `WorkspaceAuthorizer.canRead(principal_id, workspace_id)` (`403 WORKSPACE_FORBIDDEN`).
  6. The pinned revision still exists with that `revisionId` (`409 REVISION_MISMATCH` / `410 REVISION_UNAVAILABLE`), so a receipt is never issued for a revision the tools could not serve.
- Strictly read-only: it does not change `run_id` or `bound_at`, does not increment `calls_used` and takes no call slot (§7.2). It writes one metadata-only audit row (`tool = "grant.verify"`) and returns `200 { verified: true, ...GrantReceipt }`.

**`POST /api/v1/grants/:id/revoke`:** a user caller may revoke a grant whose `principal_id` equals its own verified `principalId` (owner equality, §4.5); a grant it does not own is `404`, identical to a nonexistent ID. A service caller must be an allowed dispatcher (§4.5) and must present the grant itself: `Authorization: Bearer egt_…` for that `:id` **and**, for a bound agentaab grant, `X-Agentaab-Run-Id` and `X-Agentaab-User-Hash` equal to its `run_id` and `agentaab_user_hash`. Idempotent: an already revoked or expired grant returns `200 { revoked: true }`. This is how agentaab self-revokes when a run ends (#1477 spec §4.2 item 4). It is the secondary path. The **primary** path does not depend on agentaab: Explorer revokes the grant itself, by ID in its own database: for a synchronous run when its run request returns or times out, and for a durable run when Explorer observes it terminal or cancels it. If agentaab no longer holds the bearer, its self-revoke is simply skipped, and Explorer's own revoke and the short TTL still close the grant.

**Rebind for durable runs (#1477 TD §4.2):** when a durable run's grant expires or is revoked, agentaab parks the run in `tool_binding:rebind`. Explorer, if it still wants the run to continue, mints a **new** grant for the same `run_id`, `app_slug` and `agentaab_user_hash`, the same workspace, principal, audience and revision, and a subset of the original tools (prebound), and submits it with `rebind-tools`. agentaab calls `verify` and compares the receipt with the stored original. Explorer revokes the old grant if it is still active. `REVISION_MISMATCH`, `REVISION_UNAVAILABLE`, `GRANT_RUN_MISMATCH`, `GRANT_PRINCIPAL_MISMATCH` and `WORKSPACE_FORBIDDEN` are terminal for the run and are never fixed by a rebind.

**Replay.** For agentaab grants, `X-Agentaab-Run-Id`, `X-Agentaab-User-Hash` and `X-Agentaab-Tool-Call-Id` are **required** on every tool call. A missing or different run ID → `403 GRANT_RUN_MISMATCH`; a missing or different user hash → `403 GRANT_PRINCIPAL_MISMATCH`; a missing tool-call ID → `400 INVALID_ARGS`. They come from agentaab's trusted dispatcher, never from the model. agentaab's single bounded retry of a read-only call reuses the same tool-call ID (#1477 spec §2.5). Explorer counts the retry as another call against the budget and writes a second audit row with the same tool-call ID, so the tool-call ID is an audit key, not a replay lock (#1477 spec §4.1 item 3).

**Local grants** (desktop MCP via Jerry's `cloudflared` login) have `runRef.issuer = "local"` and no run binding. Every call, including discovery, must come from a **user** caller whose verified `principalId` equals the grant's `principal_id` (§4.5); the `X-Agentaab-*` headers must be absent (present → `400 INVALID_ARGS`). Their protection is therefore the owner's own user assertion on every call, a short expiry, a narrow tool list, the per-grant budget and explicit revocation.

### 4.4 Request authentication

- `Authorization: Bearer egt_…` only. Tokens in query strings, bodies or cookies are rejected (`401 TOKEN_LOCATION_INVALID`).
- Checks on every tool-route request (discovery and calls), in order, fail closed: tool routes enabled (`AGENT_API_ENABLED`; off → `503 AGENT_API_DISABLED`) → Access caller verified for the tool routes (§3.2; no Access configuration → `503 AUTH_NOT_CONFIGURED`) → token hash exists → caller ↔ grant matrix (§4.5) → not revoked → not expired → audience → for `issuer = "agentaab"`: `run_id` not null (`GRANT_NOT_BOUND`), run header equals it (`GRANT_RUN_MISMATCH`) and user-hash header equals `agentaab_user_hash` (`GRANT_PRINCIPAL_MISMATCH`) → tool in `tools` → the workspace is still readable by the grant's `principalId` (`WorkspaceAuthorizer`, so removing a user's access stops their grants) → `revision.revisionId` still exists at `revision.seq` (§7.1) → atomic admission (budget and parallel slot, §7.2) → tool → atomic settlement before the response is sent (§7.2).
- `X-Agentaab-Run-Id`, `X-Agentaab-User-Hash` and `X-Agentaab-Tool-Call-Id` are used for binding checks and audit correlation only; they never widen scope.
- Errors on this path return HTTP `401`/`403` with `WWW-Authenticate: Bearer error="invalid_token"` where applicable, and a code from §7.1. They never say whether a token, grant or workspace exists beyond what the code requires.

### 4.5 Caller ↔ grant matrix (every route that touches a grant)

A valid route-class caller (§3.2) and a valid grant are each insufficient: the **verified caller must be allowed to use that grant**. The check runs right after the grant is found by `(id or token) + token_hash` and before anything else: before revocation/expiry codes, run checks, any graph read, any slot or counter reservation (§7.2), and any `bind` mutation. `run_issuer` and `principal_id` never change after mint, so this pre-read cannot race the later atomic statements.

| Grant `run_issuer` | Allowed caller | Additional requirement | Otherwise |
| --- | --- | --- | --- |
| `local` | `kind = "user"` only | `caller.principalId = grant.principal_id` (owner equality); no `X-Agentaab-*` headers | `403 GRANT_PRINCIPAL_MISMATCH` (service caller, or another user) |
| `agentaab` | `kind = "service"` whose `principalId` is in the **dispatcher set**: `ACCESS_SERVICE_CLIENT_IDS` in the deployed entry (unset in production, so agentaab grants are unusable there this round, D1); `{ "local-test-dispatcher" }` in `worker/dev.ts` only | `X-Agentaab-Run-Id` / `X-Agentaab-User-Hash` per §4.3–§4.4 | `403 GRANT_PRINCIPAL_MISMATCH` (any user caller, incl. Jerry; any service caller outside the set) |

Grant management on human routes uses owner equality too: `POST /api/v1/grants` always sets `principal_id = caller.principalId` (never from the body); `GET /api/v1/grants/:id`, `GET /api/v1/grants/:id/audit` and a user's `revoke` act only on grants with `principal_id = caller.principalId`, and any other ID is `404`, identical to a nonexistent one.

The matrix applies identically to discovery (`GET /api/v1/tools`, and every `POST /mcp` message incl. `initialize` and `tools/list`), tool calls, `bind`, `verify` and `revoke`. `GRANT_PRINCIPAL_MISMATCH` is reused (it is in #1477's enumeration, poison and terminal), so no new code reaches agentaab. The caller kind and ID are recorded on the audit row (§8).

## 5. Tool Catalog (`src/agentTools/catalog.ts`)

### 5.1 Names

Canonical names use underscores, because many model APIs only accept `^[a-zA-Z0-9_-]{1,64}$` for function names. The issue's dotted names are documented aliases (REST paths accept both).

| Tool | Alias | #20 operation |
| --- | --- | --- |
| `graph_search` | `graph.search` | `search` |
| `graph_get_nodes` | `graph.get_nodes` | `getNodes` |
| `graph_get_neighborhood` | `graph.get_neighborhood` | `getNeighborhood` |
| `graph_get_evidence` | `graph.get_evidence` | `getEvidence` |
| `graph_validate_patch` | `graph.validate_patch` | §5.5 (validator, no #20 operation) |

P1 tools (`graph_find_similar`, `graph_get_frontiers`, `graph_get_history`, `graph_get_diff`, `graph_get_overview`) are **not listed**. Calling them returns `TOOL_NOT_AVAILABLE`. Nothing returns a fake result.

### 5.2 Schemas

- Input and output schemas are zod schemas in `src/agentTools/schemas.ts`. JSON Schema (draft 2020-12) is generated from them into `capability/explorer-graph-tools.v1.json`, and a test fails if the committed file drifts (same mechanism as `tests/agentaab.test.ts`).
- Every input schema has `additionalProperties: false`, string and array maxima, and integer ranges equal to #20's hard maxima.
- Read tools take the #20 query shape **minus** anything the grant decides: no `workspaceId`, no principal. The only revision input is the optional **request assertion** `revision?: { seq: integer ≥ 0, revisionId: string }` (strict, `additionalProperties: false`, the same object as #1477's `RunToolBindingRevisionV1`). If present it must equal the grant revision field by field, else `403 REVISION_NOT_GRANTED` (A3). agentaab's dispatcher fills it in when the model omits it (#1477 TD §3.3).
- **Transport projection of #20's `QueryResult`.** #20's internal `revision` also carries `createdAt`, `historyComplete`, `resolvedFrom` and may carry `namespace`. The tool boundary never passes that object through. Read tool outputs are:

  ```ts
  interface ToolReadResult<T> {
    revision: { seq: number; revisionId: string };   // EXACTLY these two keys; = the grant revision
    retrieval: { createdAt: string; historyComplete: boolean; resolvedFrom: "pinned" };  // #20's extra revision metadata, separated
    data: T; completeness; partialReasons; truncation; missing; coverage; page; trace;    // #20 QueryResult fields, unchanged
    toolCallId: string | null;
  }
  ```

  `graph_validate_patch`'s `baseRevision` uses the same two-key shape. **Comparison rule (both sides, §10.1):** a response matches the binding iff its `revision` (`baseRevision` for validation) is an object with exactly the keys `seq` and `revisionId`, `seq` is the same integer and `revisionId` the same string. Explorer's output schema enforces the shape; the shared fixtures (§10.5) test it.
- The catalog version is `explorer-tools/v1`. Additive changes keep `v1`. Breaking changes publish `v2` side by side.

### 5.3 Limits

| Limit | Default | Hard max |
| --- | --- | --- |
| Request body | 16 KB (read tools) / 256 KB (`graph_validate_patch`) | same |
| Patch operations per validation | 200 | 200 |
| Response size per call | 64 KB | 256 KB |
| Calls per grant | 50 | 500 |
| Response bytes per grant | 2 MB | 10 MB |
| Time per call | 2 s | 10 s |
| Concurrent calls per grant (`maxParallelCalls`) | 1 | 8 |
| Grant lifetime (`expires_at − created_at`) | 15 min | 60 min |
| Bind window (`explicit_bind_proof`) | 60 s | 60 s |

These are the same numbers as #1477 spec §2.4; agentaab clamps its own limits to them and Explorer enforces them regardless of what agentaab sends.

An oversized request gets `413 INPUT_TOO_LARGE` before parsing. Result sizes are bounded by #20's packing and limits. A final serialized-size check returns `RESULT_TOO_LARGE` (with a hint to lower `limit` or `maxChars`) instead of truncating JSON.

### 5.4 Results are data

Tool results contain graph text with #20 trust labels. MCP `content` text uses #20's data envelope (#20 §8.3). Explorer never puts instructions to the model in a result. Tools accept no URLs and never fetch anything.

### 5.5 `graph_validate_patch`

**Input:** `{ operations: NewPatchOpInput[], sourceRefs?: EvidenceRef[], revision? }` (strict). `NewPatchOpInput` is #6's typed patch input (the `POST /api/patches` operation shape, including caller-chosen `opId`s, temporary node IDs and `dependsOn`). There is **no** `producingClaimOrigin`, `sourceId` default or bare source list in the input: policy comes from the grant, and source access only from resolved evidence refs or the grant's turn sources.

**Trusted context (from the grant row, fixed at mint, §4.1):**

- **Claim-origin policy.** `producingClaimOrigin = grant.producing_claim_origin`. Explorer sets it when it mints for its own run from that run's purpose (#9: `"ai"` for organize/ask turns). For a `local` desktop grant it is always `"ai"`: a desktop MCP client is a model, and `"ai"` is the conservative value, because #6 then refuses to overwrite or change the status of any `personal`/`external`/`unknown` claim (#6 §4.3). The model can neither supply nor omit it. `producingSpeaker` is always `null`.
- **Authorized source set.** `authorizedSourceIds = proven(r) ∪ grant.turn_source_ids`. A source ID is in `proven(r)` only through an **explicit evidence ref** in the input, `sourceRefs?: EvidenceRef[]` (≤ 50, strict), where `EvidenceRef = { nodeId, anchorId: string | null, sourceId }` is #20's type (§7.1; `anchorId: null` = the node's primary provenance anchor). Each ref is resolved with #20's own resolution steps 1–3 (§7.1), without reading source bytes: `state_r(node)` exists; with `anchorId`, `state_r(anchor)` exists and its `node_id` is `nodeId`; without it, the node has a primary provenance anchor at r; and the supplied `sourceId` equals the association's. `state_r` is #20's overlay (base row, or the first change row **after** r for an entity changed since), so an association deleted after r still proves r, and one added after r does not. A bare source ID, a same-workspace `sources` row or a #24 metadata row never enters `validSourceIds`.
  - **Bounded by construction.** Resolution is point lookups by primary key and by `(entity, id)` in the change log, the same as #20's `getEvidence` round 1: at most 2 overlay lookups per ref, so ≤ 100 for 50 refs, issued inside the closure's #20 `readBatch` snapshot and counted in its statement and row budget. Rows examined do not depend on how many anchors cite a source. No new index is needed.
  - **Outcomes.** A ref that does not resolve, or whose `sourceId` differs, is treated like an unknown ID: any op citing that source gets `SOURCE_NOT_FOUND`. If the closure budget is exhausted before every ref is resolved, the result is status `unavailable` with diagnostic `LIMIT_EXCEEDED` and the unresolved refs listed by index; it is never `valid` and never `SOURCE_NOT_FOUND` for a ref that was not tried.
  - A model obtains refs from earlier `graph_get_evidence` / `graph_get_nodes` results; refs are proofs, not authority, so a forged ref simply fails to resolve.
  - **Current-turn exception.** `turn_source_ids` (≤ 20) lists the sources Explorer attached to the current turn (#9's uploaded material, possibly not yet referenced by any accepted node); Explorer checks at mint that each belongs to the grant workspace. A turn source is authorized whether or not any accepted node references it. An ID that is neither (a draft-only source, another workspace's source, a source created after r, an unknown ID) is treated **identically**: diagnostic `SOURCE_NOT_FOUND`, the same message, the same status, no existence leak. `attach_source` without `sourceId` is `INVALID_ARGS` (there is no implicit "current source" on this path).

**Process (pure, in memory):**

1. **Schema and normalization: the same code as admission.** #6 admission (`persistProposal` in `src/storage/sqlGraphRepository.ts`) materializes `NewPatchOpInput` into `PatchOperation` plus draft-node and draft-edge maps (op-ID assignment, temporary-ID map, generated `remove_edge` ops for edges incident to removed nodes, anchor rows, claim-attribution sanitizing) and then calls `validatePatch`. #21 extracts that materialization **without behaviour change** into a pure `materializePatchInputs(inputs, ctx)` in `src/domain/patchAdmission.ts`, taking the accepted closure, an `idFactory`, a timestamp and `proposalId`; `persistProposal` calls it, and the tool calls it with a deterministic `idFactory` (`tmp_1`, `tmp_2`, …; nothing is persisted). #6's existing tests must pass unchanged. Parse failures become diagnostics, not exceptions.
2. **Closure load.** The validator needs only part of the accepted graph at r, read with #20's per-entity overlay reads in bounded batches: every referenced node and edge; all incident edges of nodes in `remove_node`/`merge_nodes` (what step 1's generated `remove_edge` ops and #6's merge rules read); edges among referenced endpoints, for duplicate checks; referenced anchors; and the bytes of the cited lines of every anchored source (#20 §7.1 line index). **Hard aggregate limits, reserved before reading** (as #20 G1): ≤ 500 incident edges per op; in total ≤ 1,000 nodes, ≤ 2,000 edges, ≤ 400 anchors, ≤ 50 sources, ≤ 1 MB of source bytes and ≤ #20's statement budget per call. Over any of them → diagnostic `LIMIT_EXCEEDED`, status `unavailable` (never `valid`).
3. **Validate with #6's contract.** `validatePatch(ops, closureGraph, draftNodes, draftEdges, { validSourceIds: authorizedSourceIds, producingClaimOrigin, producingSpeaker: null })`, unchanged. If #16's pure `validatePatchArtifact` (#16 design §7.5) is on `main`, it is called with the same inputs instead and #16's code registry is used; `unsupported` maps to `invalid` with that code. Either way there is one validator.
4. **Exact anchor check (tool-side, additional).** #6's `validSourceIds` checks membership only. For each `attach_source` (and `add_node` provenance) anchor `{ lineStart, lineEnd, quote }` on an authorized source, the tool reads those lines' exact bytes (#20 §7.1, UTF-8 byte offsets) and checks `1 ≤ lineStart ≤ lineEnd ≤ lineCount`, a span of at most 200 lines, and `quote = quoteOfLines(lines)` (the shared rule extraction uses, #20 §7.1). Failures → `ANCHOR_OUT_OF_RANGE` / `ANCHOR_QUOTE_MISMATCH`, status `invalid`, `repairable: true`. A source outside the authorized set is never read; it already failed with `SOURCE_NOT_FOUND`. Because #6 admission does not check quotes, the tool is stricter here by design; #9 runs the same check when it stores a draft from a run.
5. **Head drift.** If head has moved past r, the tool reads change rows in `(r, head]` for every entity the patch reads or writes, including `expect` preconditions and the targets of `dependsOn` chains (#20 delta rule), and reports which changed.

**Parity contract (AC3).** For any input, the tool's verdict equals: #6 admission's verdict (valid/invalid and the multiset of `(opId, code)`) on the same graph at r, with the same claim origin and source set, **and** step 4. Tests (`tests/agentToolsValidateParity.test.ts`) run each case through both paths (admission against a throw-away copy of the database) and compare: temporary-ID maps (`add_node` with a temporary ID, then `add_edge`/`attach_source` using it, and a `dependsOn` chain); claim policy (an `"ai"` grant updating and re-statusing a `personal` claim → refused on both paths; a model-supplied `producingClaimOrigin` field → `INVALID_ARGS`); duplicate operation IDs; source membership via `sourceRefs` (a supplemental anchor ref; a **primary-provenance-only** node with `anchorId: null`; an association **deleted after r**, which still proves r; one added after r; a ref whose `sourceId` differs from the association; a turn source with no ref; a bare same-workspace source; a source with only a #24 metadata row; draft-only; other workspace; unknown — the failures indistinguishable `SOURCE_NOT_FOUND`); a **dense source** cited by 10,000 anchors, asserting statements **and rows examined** per ref are constant; and the closure budget exhausted mid-resolution → `unavailable`; exact anchors (valid, line out of range, quote mismatch, CRLF, multi-byte text); generated `remove_edge` for a removed node's incident edges; and drift: validate, then commit a change to an entity the patch depends on only through an `expect` precondition, then validate again → `stale` with exactly that entity.

**Output:**

```ts
interface ValidatePatchResult {
  status: "valid" | "invalid" | "stale" | "unavailable";
  candidateDigest: string;                  // §5.6
  baseRevision: RevisionRef;                // the grant revision
  head: { seq: number; drift: EntityRef[] }; // entities touched by the patch that changed after baseRevision
  diagnostics: Array<{ code: string; opId: string | null; path: string | null; message: string; repairable: boolean }>;  // ≤ 100, messages ≤ 300 chars, IDs and field names only
  counts: { operations: number; byKind: Record<string, number> };
  validator: { contract: "explorer-patch/v1"; version: string };
  notice: "Structural validation only. Not an approval, not a commit, not a statement that the content is true.";
}
```

- `invalid`: schema, reference, dependency, duplicate-op-ID, anchor or domain-rule errors (#6 §4.2, §4.3). `repairable` is true when changing the candidate can fix it.
- `stale`: valid at the base revision, but `head.drift` intersects entities the patch reads or writes, so a commit would conflict (#6 §4.5). Same name as #16's `validatePatchArtifact`.
- `unavailable`: the revision is gone, the delta is too large, or a closure limit is hit. Never reported as `valid`.
- Authorization failures are HTTP/MCP errors (§4.4), not statuses.
- **No side effects:** no proposal, draft row, operation, review-log entry, cursor move, revision or source row is written. The only writes are the grant counter and the audit row (A4).

### 5.6 Candidate digest

`candidateDigest = "sha256:" + hex(SHA-256(canonicalJson({ contract: "explorer-patch/v1", baseRevision, producingClaimOrigin, operations })))`, with `producingClaimOrigin` taken from the grant (§5.5), where `canonicalJson` sorts object keys, keeps array order, and normalizes strings to NFC. Operations are taken after schema parsing and default-filling, so equivalent inputs get the same digest. agentaab #1472 binds a validation result to this exact digest. When Explorer later stores a returned artifact as a draft (#9), it recomputes the digest, revalidates against current head, and never treats the earlier result as approval (A6).

## 6. Transports

### 6.1 Recommendation

**Primary: a remote Streamable HTTP MCP endpoint on the Explorer Worker (`POST /mcp`), with grant bearer tokens over TLS.** Secondary: a local stdio bridge for desktop clients. Reasons:

- The main caller, agentaab, runs on Cloudflare. It can reach only HTTPS endpoints through its egress guard. A hosted runtime cannot start a local stdio process.
- The endpoint lives in the same Hono app as the REST tools, so it shares the auth middleware, validators, limits and audit (T1) with no second server.
- Stateless JSON responses fit Workers: no Durable Object, no session store. agentaab's client accepts JSON responses.
- stdio alone would leave the hosted integration unsolved. A remote endpoint without per-run grants would be the shared-token design the issue rules out. The grant model is what makes the remote option acceptable.

**Not recommended for P0:** the deprecated HTTP+SSE transport, server-initiated streams, a Durable-Object session server, or exposing a self-hosted private Explorer to the internet. A hosted agentaab can reach a self-hosted Explorer only through an approved secure transport (for example a tunnel with access control), which is an owner decision and part of #1473's scope, not #21's.

### 6.2 Remote MCP endpoint (`worker/mcp.ts`)

- Methods: `initialize`, `notifications/initialized`, `ping`, `tools/list`, `tools/call`. Anything else → JSON-RPC `-32601`.
- Protocol versions: `2025-11-25` (what agentaab requires; #1477 fails closed on anything else, so for `2025-11-25` the server always answers `2025-11-25`) and `2025-06-18`/`2025-03-26` for older desktop clients. The server answers with the client's version when supported, else its latest.
- Stateless: no `Mcp-Session-Id` is issued. Each POST carries the bearer token and is fully authorized. `GET /mcp` (server-sent stream) → `405`.
- `tools/list` returns only the tools in the presenting grant. Successful `tools/call` results: `structuredContent` = the tool output, `content` = one text block with the same JSON inside #20's data envelope.
- **Error placement (locked with #1477 spec §2.5, "MCP Streamable HTTP and REST share one classifier").** Every error carries one §7.1 `code`, in exactly one of three places, decided by where it is detected:
  1. **HTTP non-2xx with a JSON body `{ error, code }`, the same body as REST:** (a) for **every method other than `tools/call`** (`initialize`, `notifications/initialized`, `ping`, `tools/list`), **every** §4.4 failure, including `WORKSPACE_FORBIDDEN`, `REVISION_MISMATCH` and `REVISION_UNAVAILABLE`, because these methods have no `tools/call` result to carry it; `GET /api/v1/tools` returns the same status and body. (b) For `tools/call`, everything decided before the JSON-RPC message is dispatched, i.e. the §4.4 checks up to and including run and principal binding (`AGENT_API_DISABLED`, `AUTH_NOT_CONFIGURED`, `TOKEN_*`, `GRANT_EXPIRED`, `GRANT_REVOKED`, `GRANT_NOT_BOUND`, `GRANT_RUN_MISMATCH`, `GRANT_PRINCIPAL_MISMATCH`), plus `413 INPUT_TOO_LARGE` for an oversized body. A `401`/`403` from the Access edge has no Explorer JSON, which is how agentaab tells the two apart.
  2. **HTTP 200 JSON-RPC `error`:** only malformed JSON-RPC, unknown methods (`-32601`), a wrong protocol version, and a `tools/call` whose `params` are not `{ name: string, arguments?: object }` (`-32602`, `error.data = { code: "INVALID_ARGS" }`). `error.message` is a fixed string; `error.data` carries only `code`.
  3. **HTTP 200 `tools/call` result with `isError: true`:** everything detected after the tool is identified, i.e. the rest of §4.4 and the tool itself: `TOOL_NOT_AVAILABLE`, `TOOL_NOT_GRANTED`, `GRANT_BUDGET_EXHAUSTED`, `PARALLEL_LIMIT` (with `retryAfterSeconds: 1`), `WORKSPACE_FORBIDDEN`, `INVALID_ARGS` (argument schema), `CURSOR_INVALID`, `LIMIT_EXCEEDED`, `RESULT_TOO_LARGE`, `REVISION_NOT_GRANTED`, `REVISION_MISMATCH`, `REVISION_UNAVAILABLE`, `SEARCH_INDEX_UNAVAILABLE`, `CALL_TIMEOUT` (including a call whose slot was reclaimed before settlement, §7.2), and settlement denials (`GRANT_REVOKED`, `GRANT_EXPIRED`, `GRANT_BUDGET_EXHAUSTED` decided at §7.2 step 3). The result is `structuredContent = { code, error, retryAfterSeconds? }` and `content = [{ type: "text", text: JSON.stringify({ code, error, ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}) }) }]`, with `code` from §7.1. The two always hold the **same** object, under 1 KB, so agentaab's structured-first, text-fallback parser and its conflict check (#1477) can never see two different codes.
- The REST twin returns the same `code` for the same condition, with the HTTP status of §7.1. A shared test drives every §7.1 code through REST and MCP and asserts the same code and the classifier input agentaab would derive.
- `Origin` header: if present and not on the configured allowlist, reject (DNS-rebinding protection from the MCP spec). Browser clients are not a P0 use case.
- **Library:** use `@modelcontextprotocol/sdk`'s web-standard Streamable HTTP server transport in stateless mode if slice 1 shows it runs on Workers within the bundle and CPU limits. Otherwise implement the five methods directly (agentaab's `agentMcp.ts` shows that this is small). Either way the handlers are the shared tool handlers.

### 6.3 Local stdio bridge (`scripts/explorer-mcp-stdio.mjs`, `pnpm mcp:stdio`)

A small process that speaks MCP over stdio to a desktop client and forwards each request to Explorer's `/mcp`: `pnpm dev` locally, or the production URL after deployment. It sends the grant from `EXPLORER_TOOL_TOKEN` and, for production, Jerry's Access user token from `cloudflared` (§3.4). It has **no database access and no tool logic**, so there is one implementation and one authorization path. Its trust boundary is the local OS user. It refuses non-HTTPS URLs except `localhost`, and never writes either token to disk or logs.

### 6.4 Later (P1)

MCP authorization-spec OAuth (protected-resource metadata, authorization server, dynamic client registration) for third-party clients, once Explorer has its own user authentication. Until then, users paste a grant token into their client.

## 7. REST API (`/api/v1`)

| Method & path | Purpose |
| --- | --- |
| `GET /api/v1/tools` | Catalog for the presenting grant (names, schemas, limits, version) |
| `POST /api/v1/tools/:name` | Call a tool; body = tool input; response = tool output or `{ error, code }` |
| `POST /api/v1/grants` | Mint a `local` grant (Jerry's user assertion only, §4.2) |
| `GET /api/v1/grants/:id` | Grant metadata and usage (Jerry only; never the token) |
| `GET /api/v1/grants/:id/audit` | Returned refs per call (Jerry only, §8) |
| `POST /api/v1/grants/:id/bind` | One-time bind for `explicit_bind_proof`, returns the issuer receipt (tool route, §4.3) |
| `POST /api/v1/grants/:id/verify` | Read-only check of a bound agentaab grant, returns the issuer receipt (tool route, §4.3) |
| `POST /api/v1/grants/:id/revoke` | Revoke (Jerry, or the holder of that grant, §4.3) |

- Other methods on these routes → `405`.
- Budgets, parallelism and response bytes: §7.2 (one atomic admission before the tool runs, one atomic settlement before the response is sent).
- Per-call time: #20 deadline plus a Worker-level timeout of `max_call_ms`; a call that hits it is finalized as `CALL_TIMEOUT` (§7.2).
- A global abuse rate limit is part of the deployment prerequisite (Cloudflare rate-limiting rules), not code.

### 7.1 Error codes (`explorer-tools/v1`, 1:1 with #1477 spec §2.5)

All errors use `{ error, code }` with IDs and numbers only. #20's internal codes are mapped at the tool boundary so agentaab sees exactly the enumerated set. Codes not in #1477's list fall into its opaque `run_tool_upstream_error` by design.

| Code | HTTP | When | agentaab handling (#1477) |
| --- | --- | --- | --- |
| `AGENT_API_DISABLED` | 503 | Tool routes switched off | stop, fail closed |
| `AUTH_NOT_CONFIGURED` | 503 | Deployed entry without Access configuration | stop, fail closed |
| `TOKEN_MISSING` / `TOKEN_INVALID` / `TOKEN_LOCATION_INVALID` | 401 | No, unknown or misplaced bearer token | poison binding |
| `GRANT_EXPIRED` / `GRANT_REVOKED` | 401 | Grant past `expires_at` / revoked | poison; durable may rebind |
| `GRANT_NOT_BOUND` | 403 | agentaab grant with `run_id` null | poison, terminal |
| `GRANT_RUN_MISMATCH` | 403 | Run header missing or ≠ `run_id` | poison, terminal |
| `GRANT_PRINCIPAL_MISMATCH` | 403 | `X-Agentaab-User-Hash` missing on an agentaab grant, or ≠ `agentaab_user_hash` (tool call, `bind`, `verify`, self-`revoke`); a header that disagrees with the `bind`/`verify` body is `400 INVALID_ARGS` first | poison, terminal; reject before turn 1 at bind/verify |
| `GRANT_BINDING_PROOF_INVALID` / `GRANT_BINDING_EXPIRED` | 403 | Bind: wrong proof, client run ID or app slug / deadline passed | fail before turn 1 |
| `GRANT_ALREADY_BOUND` | 409 | Bind on a bound grant | fail before turn 1 |
| `WORKSPACE_FORBIDDEN` | 403 | Principal lost read access | poison, terminal |
| `TOOL_NOT_GRANTED` | 403 | Tool not in the grant | poison |
| `REVISION_NOT_GRANTED` | 403 | Argument `revision` ≠ grant revision (#20) | poison |
| `REVISION_MISMATCH` | 409 | `revisionId` at `seq` changed (#20) | terminal, never head fallback |
| `REVISION_UNAVAILABLE` | 410 | #20 `REVISION_NOT_FOUND`, `REVISION_HISTORY_UNINITIALIZED` or `HISTORICAL_DELTA_TOO_LARGE`: the pinned revision can no longer be served. `error` names the #20 reason | terminal, never head fallback |
| `GRANT_BUDGET_EXHAUSTED` | 429 | `maxCalls` or `maxResponseBytesTotal` used up | poison, stop |
| `INVALID_ARGS` | 400 | Schema violation, unknown field (#20 `INVALID_QUERY`), missing tool-call ID | model may correct |
| `CURSOR_INVALID` | 400 | #20 cursor check | model may correct |
| `LIMIT_EXCEEDED` | 422 | A limit above its hard max, or #20 `BUDGET_TOO_SMALL` | model may correct |
| `INPUT_TOO_LARGE` | 413 | Body over §5.3 | model may correct |
| `RESULT_TOO_LARGE` | 422 | Serialized result or remaining byte budget exceeded | model may lower `limit` |
| `TOOL_NOT_AVAILABLE` | 404 | Unknown, P1 or write tool name | model sees typed error |
| `PARALLEL_LIMIT`, `SEARCH_INDEX_UNAVAILABLE` | 503 | Concurrency cap; #20 index building | opaque upstream error; one bounded retry |
| `CALL_TIMEOUT` | 504 | The call exceeded `max_call_ms`, or its slot lease expired before settlement (§7.2) | Not in #1477's whitelist, so the two transports classify differently at `de71944e` §2.5, and this is accepted: REST `504 { error, code: "CALL_TIMEOUT" }` is an unrecognized 5xx → `run_tool_transport_failed`, eligible for one bounded read-only retry; MCP tool-level `isError` (§6.2 place 3) with an unknown code → `run_tool_upstream_error`, no retry. Neither poisons the binding. A retry is a new call against the budget (§4.3), so the difference costs at most one call. agentaab's own `max_call_ms` abort normally fires first |

### 7.2 Admission, settlement and slot recovery

Each tool call (REST `POST /api/v1/tools/:name` or MCP `tools/call`; discovery, `bind`, `verify` and `revoke` take no slot) has three atomic steps. Each is **one D1 `batch`**, which D1 runs sequentially as a single transaction, so concurrent calls of the same grant serialize on it. A call slot is an audit row with `status = 'running'` and a lease; there is no separate counter that a killed Worker could leave raised.

**1. Admission** (after every §4.4 check up to the revision check, before the tool runs). `:lease = now + max_call_ms + 5 s`.

```sql
-- a. reclaim slots whose Worker died before settling (lease passed)
UPDATE agent_tool_audit SET status = 'CALL_TIMEOUT', response_bytes = 0, returned_refs = '{}', finished_at = :now
 WHERE grant_id = :g AND status = 'running' AND lease_until <= :now;
-- b. one conditional admission: call budget, byte budget not yet exhausted, free slot
UPDATE agent_tool_grants SET calls_used = calls_used + 1, last_admit_id = :callId
 WHERE id = :g AND revoked_at IS NULL AND expires_at > :now
   AND calls_used < max_calls AND response_bytes_used < max_response_bytes
   AND (SELECT count(*) FROM agent_tool_audit a WHERE a.grant_id = :g AND a.status = 'running') < max_parallel_calls;
-- c. the slot, only if b admitted this call
INSERT INTO agent_tool_audit (id, grant_id, workspace_id, run_id, tool_call_id, caller_kind, caller_id, transport, tool,
                              args_digest, revision_seq, status, returned_refs, response_bytes, latency_ms, lease_until, created_at)
SELECT :callId, :g, :ws, :runId, :toolCallId, :callerKind, :callerId, :transport, :tool, :argsDigest, :seq, 'running', '{}', 0, 0, :lease, :now
 WHERE EXISTS (SELECT 1 FROM agent_tool_grants WHERE id = :g AND last_admit_id = :callId)
RETURNING id;
```

No row from (c) → a follow-up read of the grant picks the code: revoked → `401 GRANT_REVOKED`; expired → `401 GRANT_EXPIRED`; `calls_used ≥ max_calls` or `response_bytes_used ≥ max_response_bytes` → `429 GRANT_BUDGET_EXHAUSTED`; otherwise `503 PARALLEL_LIMIT` with `Retry-After: 1`. A rejected admission writes a finalized audit row (no slot) with that code.

**2. Run the tool** under `max_call_ms`, serialize the complete response body (REST JSON, or the MCP `tools/call` result), and measure its byte length `s` and its `returned_refs`.

**3. Settlement** (one batch, before a single byte of the response is sent):

```sql
-- a. charge bytes only if the cumulative budget still has room, the grant is still live and this slot still holds its lease
UPDATE agent_tool_grants SET response_bytes_used = response_bytes_used + :s, last_settle_id = :callId
 WHERE id = :g AND revoked_at IS NULL AND expires_at > :now AND response_bytes_used + :s <= max_response_bytes
   AND EXISTS (SELECT 1 FROM agent_tool_audit WHERE id = :callId AND status = 'running' AND lease_until > :now);
-- b. success: finalize the audit row with refs
UPDATE agent_tool_audit SET status = 'ok', response_bytes = :s, returned_refs = :refs, result_count = :n, latency_ms = :ms, finished_at = :now
 WHERE id = :callId AND status = 'running' AND EXISTS (SELECT 1 FROM agent_tool_grants WHERE id = :g AND last_settle_id = :callId)
RETURNING status;
-- c. otherwise: finalize as denied, with the reason computed in the same transaction, and no refs
UPDATE agent_tool_audit SET response_bytes = 0, returned_refs = '{}', latency_ms = :ms, finished_at = :now,
       status = (SELECT CASE WHEN g.revoked_at IS NOT NULL THEN 'GRANT_REVOKED'
                             WHEN g.expires_at <= :now THEN 'GRANT_EXPIRED'
                             WHEN agent_tool_audit.lease_until <= :now THEN 'CALL_TIMEOUT'
                             ELSE 'GRANT_BUDGET_EXHAUSTED' END FROM agent_tool_grants g WHERE g.id = :g)
 WHERE id = :callId AND status = 'running'
RETURNING status;
```

The Worker sends the serialized body **only** if (b) returned `ok`. Otherwise it sends the error for the returned status (or `CALL_TIMEOUT` if no row came back because (1a) of another call already reclaimed the slot). So two responses that each fit alone but not together are decided by the order of their settlements: the first is delivered, the second gets `GRANT_BUDGET_EXHAUSTED` and nothing of it is disclosed.

**Per-response vs cumulative (matches #1477 §2.5).** Before settlement, `s` above the per-call response cap (§5.3) finalizes the slot as `RESULT_TOO_LARGE` (`422`, the model may lower `limit`/`maxChars`) with zero bytes charged; that is checked first, so it is never reported as budget exhaustion. Only the cumulative `max_response_bytes_total` produces `429 GRANT_BUDGET_EXHAUSTED`, which stops dispatch and poisons the binding.

**Other finalization.** A tool error, a schema error or a timeout finalizes the slot with its code in one statement (`UPDATE agent_tool_audit SET status = :code, response_bytes = 0, returned_refs = '{}', … WHERE id = :callId AND status = 'running'`). The call stays counted in `calls_used` (a retry is another call, §4.3). Error bodies are under 1 KB and are not charged.

**Interrupted Workers.** `finally` does not run if the isolate is terminated, so nothing depends on it: a slot that is never settled stays `running` until `lease_until`, then the next admission of that grant reclaims it as `CALL_TIMEOUT` (1a), and settlement (3a) refuses a slot whose lease has passed, so a late Worker can never deliver after its slot was freed. The lease exceeds the call's own timeout by 5 s, so a live call always settles first. A grant with a stuck slot is at worst limited to `max_parallel_calls − 1` for `max_call_ms + 5 s`.

**Audit outcome.** Every audit row ends with its final outcome. `returned_refs` is non-empty only on rows whose status is `ok`, i.e. responses that settlement authorized for delivery; #9 therefore never accepts a ref from a denied, oversized, timed-out or revoked response.

## 8. Audit & Privacy

- One `agent_tool_audit` row per request: caller kind and caller ID (§3.3), grant ID, run ID, tool-call ID, transport, tool, SHA-256 of the canonical arguments, resolved revision, final status/code, response bytes, latency, timestamps. For tool calls the row is the call slot and is finalized atomically with the byte charge (§7.2).
- **Returned references, not content.** For read tools a row whose final status is `ok` (§7.2) also stores `returned_refs`: the node, edge, anchor and source IDs in the result, and for evidence the exact `(nodeId, anchorId, sourceId, lineStart, lineEnd)` of each excerpt as returned (after truncation). #9 needs exactly this: its C5 ID scope and its Q&A evidence set accept only IDs and line ranges that #21's audit shows were returned **to that run** at the pinned revision (#9 §5.2, §6.1). `GET /api/v1/grants/:id/audit` (Access user only, and an internal repository method for #9) returns them. The list is bounded by the call's result limits (at most 200 nodes, 600 edges, 60 evidence ranges).
- Never stored: argument text, result text, tokens, IP addresses.
- Retention: 30 days, deleted in the mint path (at most 500 rows per mint, no cron). #9 copies what it needs into the turn manifest when the turn completes, so it does not depend on audit retention. #16 exports exclude audit rows (operational data, not knowledge).
- Logs follow #20 §10.6: IDs and numbers only.

## 9. Threat Model

| Threat | Control |
| --- | --- |
| Model forges workspace, user, revision or tool in arguments | Strict schemas without those fields; scope from grant only (A1–A3) |
| Token leaked into model context or traces | Token is only in the `Authorization` header set by Explorer or the trusted dispatcher; never in capability input, results, errors or audit (A5). agentaab must keep it out of provider messages and traces (#1473 contract) |
| Token replay in another run | Run bound before any call (prebound or one-time bind proof); required dispatcher run header (§4.3); short expiry; revoke on run end |
| Leaked token bound to an attacker's run | No implicit binding: unbound agentaab grants are unusable (`GRANT_NOT_BOUND`), binding needs the one-time 256-bit bind secret within 60 s, and the proof is destroyed on use (§4.3) |
| Service token used beyond tools | Production has no service caller (D1); in the test environment it is limited to the tool routes at the edge and in the Worker, cannot mint grants, and reads nothing without a grant (§3.2, §3.3) |
| Expired or revoked grant, user removed from workspace | Checked on every call; fail closed (§4.4) |
| Cross-tenant reads by guessing IDs | #20 R1/R6: workspace-filtered SQL, unknown and foreign IDs indistinguishable, evidence only through refs visible at `r` |
| Draft or unaccepted material | #20 reads accepted rows only; no draft scope in P0 |
| Prompt injection in stored text | Trust labels and data envelope (#20 §7.2, §8.3); no write tools; any proposal goes through #6 validation and human review |
| Write through validation | Validator is pure; zero-write acceptance test (A4) |
| Resource exhaustion | Per-call and per-grant limits, SQL-level bounds (#20 G1), deadlines |
| SSRF / unsafe URLs | Tools accept no URLs and make no outbound requests |
| DNS rebinding / browser misuse of `/mcp` | `Origin` allowlist; no cookies accepted |
| Stale validation reused as approval | Digest + base revision in result; commit revalidates (#6) (A6) |

## 10. agentaab Alignment: the Agreed #1473 Contract

### 10.1 `agentaab.run-tool-binding.v1` ↔ `explorer-tools/v1` (agreed, #1477)

D5 is approved: the contract is fixed now and both sides implement it in parallel. agentaab's side is #1477 (spec §2–§4, TD §3–§5); this section is Explorer's side. Each row is 1:1.

| #1477 | Explorer (#21) |
| --- | --- |
| `schema_version: "agentaab.run-tool-binding.v1"` | Explorer writes exactly this value into every `tool_bindings` entry it sends |
| `binding_id` matching a Release slot (`RunToolBindingReleaseSlotV1`, `^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$`) | Exactly one slot in P0: `binding_id = "explorer_graph_read"`. The capability Release that #9 publishes declares that slot with the same `tool_source`, `transport`, `expected_audience = "explorer-tools/v1"` and the five P0 tools as `read_only`; Explorer sends the same `binding_id` in every entry |
| `audience: "explorer-tools/v1"` | `ToolGrant.audience`; checked on every call; the capability's `expected_audience` |
| Tool allowlist (spec §2.2): the five P0 tools, `read_only`, `parallel_safe`; P1 and write names → `TOOL_NOT_AVAILABLE` | §5.1 (same canonical names and aliases); `ToolGrant.tools` ⊇ `allowed_tool_ids` |
| `tool_source`, `transport` (`mcp_streamable_http` / `rest_v1`), exact match with the Release slot | Exact strings, no trailing slash, query, hash or userinfo: `mcp_streamable_http` → `tool_source = "https://<explorer origin>/mcp"` (the P0 slot); `rest_v1` → `tool_source = "https://<explorer origin>/api/v1/tools"`, with discovery at `GET <tool_source>` and calls at `POST <tool_source>/<tool_id>`. The slot and the entry carry the identical string; same handlers (T1) |
| `authorization: "Bearer egt_…"`, `grant_id: "grt_…"` | §4.1 token and ID |
| `revocation_endpoint` (default derived the same way if omitted) | `https://<same origin>/api/v1/grants/<grant_id>/revoke` (§4.3); primary revocation is Explorer's own (§4.3) |
| `resource_scope_digest` | §4.1 scope digest |
| `workspace_id` (optional correlation tag) | Not sent by Explorer (scope lives only in the grant) |
| `revision: { seq, revisionId }`; response `revision` / `baseRevision` checked against it (spec §3.2 item 4, TD §3.3) | `ToolGrant.revision`. Responses use the two-key transport projection of §5.2, never #20's internal revision object; #20's extra fields are in `retrieval`. Both sides apply the §5.2 comparison rule (exact keys, same integer, same string) |
| `expires_at` (≤ now + 3,600 s) | `ToolGrant.expiresAt` (§5.3) |
| `limits` (`max_calls`, `max_response_bytes_total`, `max_call_ms`, `max_parallel_calls`) | `ToolGrant.limits` (§5.3); same defaults and hard maxima |
| `binding_proof: { mode: "prebound_run_id", verify_endpoint? }` | Grant minted with `run_id` and `agentaab_user_hash` set after checking agentaab's returned `runtime_user_hash` (§4.2, §4.3) |
| `binding_proof: { mode: "explicit_bind_proof", client_run_id, bind_secret, bind_endpoint }` | Grant minted unbound with proof hash and 60 s deadline; `bind_endpoint` = `https://<same origin>/api/v1/grants/<grant_id>/bind` (§4.3) |
| Layer 1: `CF-Access-Client-Id/Secret` from an agentaab connection, tool paths only | §3.3 (isolated test environment only) |
| Trusted headers `X-Agentaab-Run-Id`, `X-Agentaab-User-Hash`, `X-Agentaab-Tool-Call-Id` | For agentaab grants: `X-Agentaab-Run-Id` and `X-Agentaab-User-Hash` are **required** on every request (discovery, tool calls, `bind`, `verify`, self-`revoke`; §4.3, §4.4). `X-Agentaab-Tool-Call-Id` (`^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`) is **required only on tool calls** (REST `POST /api/v1/tools/:name`, MCP `tools/call`; missing → `400 INVALID_ARGS`), and **optional** on discovery, `bind`, `verify` and `revoke`, where it is recorded in audit if present and never checked. The `bind`/`verify` body schemas (§4.3) are unchanged by it |
| Entry principal `runtime_user_hash = sha256Hex("${app_slug}:${end_user_id}")` | `agent_tool_grants.agentaab_user_hash`, fixed by Explorer at mint from its verified principal via `agentaabEndUserId` (§4.2); mismatch → `GRANT_PRINCIPAL_MISMATCH` |
| Issuer receipt from `/bind` and `/verify` (`runtime_user_hash`, `resource_scope_digest`, `revision`, `audience`, `allowed_tool_ids`, `expires_at`) | `GrantReceipt` (§4.3), built from the grant row only |
| `prebound_run_id.verify_endpoint` (default `https://<origin>/api/v1/grants/<grant_id>/verify`) | `POST /api/v1/grants/:id/verify` (§4.3): read-only, no budget, checks bearer, revocation, expiry, run, principal, app and current authorization |
| MCP `tools/call` `result.isError: true` with `structuredContent = { code, error, retryAfterSeconds? }` and the same JSON in `content[0].text`; JSON-RPC `error.data.code`; HTTP non-2xx `{ error, code }` | §6.2 error placement; both MCP payloads are always identical |
| Redirects refused (`maxRedirects: 0`) | Tool routes never redirect |
| MCP Streamable HTTP `2025-11-25`, stateless JSON, no `Mcp-Session-Id`, `GET /mcp` → `405` | §6.2 |
| Error enumeration and fail-closed handling (spec §2.5) | §7.1 |
| Parallel read-only batches, one bounded retry with the same tool-call ID (spec §4.3) | Per-grant leased slots, atomic admission and settlement (§7.2); retries counted and audited (§4.3) |
| `GRANT_BUDGET_EXHAUSTED` = cumulative budget, stops dispatch; `RESULT_TOO_LARGE` = one oversized response, correctable (spec §2.5) | §7.2 "Per-response vs cumulative" |
| Results stay data (`trust.untrusted_content`), stable IDs kept when the context engine trims (spec §4.3) | #20 data envelope and trust labels (§5.4); results always carry stable IDs and `completeness`/`truncation`/`missing` |

**Every Explorer change #1477 asks for is in this revision.** From spec §4.1 (first round): bind columns (§12.3), the `bind` endpoint, `GRANT_NOT_BOUND`, self-revocation, and service assertions limited to tool routes. From the additional alignment list (reviews 6251511287 / 6251756891): `agentaab_user_hash` with `GRANT_PRINCIPAL_MISMATCH` on tool calls, `bind`, `verify` and `revoke`; the issuer receipt and the read-only `verify` endpoint (§4.3); the issuer-side principal mapping (§4.2); and the MCP error placement (§6.2). Items in those reviews that concern only agentaab (D1 batch atomicity of its credential writes, keeping a revocation-only bearer handle after local wipe, durable slot ledger, S1/S3 test design) need nothing new from Explorer. Explorer's primary revocation (§4.3) makes their failure modes converge regardless.

The validator status for a moved head is `stale` (§5.5); #1477 has adopted it.

Explorer owns resource authorization, retrieval, validation, review and commit. agentaab owns only dispatch and credential handling.

### 10.2 #1472 and #1476

- #1472's application-owned, allowlisted, read-only domain validator tool is `graph_validate_patch`. Its diagnostics (code, op ID, path, `repairable`) and `candidateDigest` are the fields #1472 asks for.
- #1476's end-to-end dogfood uses these tools, #20's fixture and #9's product flow. #21 does not duplicate #1476's benchmark or #1458's scope.

### 10.3 Versioning

Additive changes on either side (a new optional field, a new read-only tool that must also appear in the capability, the binding and the grant) keep `v1`. Any change to `revision`, required headers, binding proof, required fields or error meaning publishes `agentaab.run-tool-binding.v2` and `explorer-tools/v2` side by side (#1477 spec §2.6). Explorer rejects an unknown audience; agentaab rejects an unknown `schema_version` or protocol version.

### 10.4 Order

The Explorer slices (§12.2, 1–3) need nothing from agentaab and are tested locally with `worker/dev.ts` acting as the dispatcher (sending the run headers and calling `bind`). #1477's Stage A is likewise local. The live gate (slice 4) needs both implementations, #1472 for the repair loop, a released capability, #9, and the isolated test environment (§3.6) once Jerry confirms §13.

### 10.5 Shared wire fixtures (`capability/fixtures/run-tool-binding.v1/`)

Checked-in JSON examples are the executable form of this table. Explorer's tests generate each response with the real handlers and assert it deep-equals the fixture after replacing listed volatile fields (IDs, timestamps, digests) with placeholders; request fixtures are parsed by Explorer's strict schemas. The same files are handed to #1477's implementer to load in agentaab's parser tests (Explorer does not change the agentaab repository).

| Fixture | Content |
| --- | --- |
| `binding.prebound.json`, `binding.explicit.json` | Complete `RunToolBindingInputV1` entries Explorer sends (both modes, `binding_id`, exact `tool_source` for each transport), plus the matching Release slot |
| `bind.request.json`, `bind.receipt.json`, `verify.request.json`, `verify.receipt.json` | Headers (names only, secrets as placeholders) and bodies; receipts as `GrantReceipt` |
| `rest.read.ok.json`, `mcp.read.ok.json`, `rest.validate.ok.json`, `mcp.validate.ok.json` | Success responses with the two-key `revision` / `baseRevision` and `retrieval` |
| `rest.error.<CODE>.json`, `mcp.error.<CODE>.json` | One per §7.1 code in its §6.2 place: non-2xx `{ error, code }`, JSON-RPC `error.data.code`, or `isError` with identical `structuredContent` and `content[0].text` |
| `classifier.expected.json` | For every fixture error: the #1477 classifier result it must produce (`mapUpstreamToolErrorV1`: internal code, poison yes/no, retry yes/no), including `CALL_TIMEOUT`: REST `504` → `run_tool_transport_failed` (one bounded retry, not poisoning) and MCP `isError` → `run_tool_upstream_error` (no retry, not poisoning), recorded as two separate expectations, and discovery failures (`tools/list`, `GET /tools`) as non-2xx bodies. Explorer's tests assert the place and code; the expected classifier outcomes are the input for #1477's parser tests on the agentaab side |
| `revision.mismatch.json` | Negative cases for the comparison rule: extra key (`createdAt`), missing key, string `seq`, different `revisionId` — each must be rejected |

A test fails if a fixture and the generated output drift, in the same way as the capability JSON (§5.2).

## 11. ACCEPTANCE CONTRACT

### 11.1 Global gates (all pass, with output pasted in the implementation PR)

- `pnpm test`, `pnpm typecheck`, `pnpm build`, `pnpm db:migrate:local` (fresh and upgraded).
- All repository and tool tests run on `node:sqlite` and #6's D1 shim. MCP and REST tests also run against `wrangler dev` with local D1.
- **Real MCP clients**, not only unit calls: (a) `@modelcontextprotocol/sdk` `Client` with `StreamableHTTPClientTransport` against `wrangler dev`; (b) the MCP Inspector CLI (`npx @modelcontextprotocol/inspector --cli … --method tools/list` and `tools/call`); (c) the stdio bridge driven by the SDK `StdioClientTransport`. Each lists tools and calls every implemented tool.
- **No stub tools.** Every listed tool runs against the persisted #20 fixture.

### 11.2 Mapping to issue #21 acceptance criteria

| # | Issue criterion | Verification | Command |
| --- | --- | --- | --- |
| **AC1** | Real persisted fixture (#20's: ≥1,000 nodes, two isolated users/workspaces, revisions, distant nodes, conflicting claims, deleted/merged entities, evidence). REST and a real MCP client list/call tools with equivalent normalized results through the same service. Bounded, revision-correct, no full-graph transfer. Protocol errors, pagination, limits, citation, missing history | For each tool and fixture case, the REST and MCP (SDK client) results are deep-equal after removing transport fields. #20's statement/row bounds hold through both transports. Pagination across calls within one grant. Each limit at max and max + 1. Malformed JSON-RPC, unknown method, unknown tool, wrong protocol version. `revision` for a missing seq, mismatched `revisionId`, over-cap history delta | `pnpm test -- tests/agentTools*.test.ts -t "AC1"`, `pnpm test:mcp` |
| **AC2** | Integration security: scoped retrieval only; forged workspace/user/run/revision/tool IDs, cross-run replay, expired/revoked token, other-workspace/draft evidence, injected instructions/unsafe URLs, query-bound bypass all fail closed; two users with real persistence; no credential in model context/trace; no cross-tenant leakage; concurrent manual edit does not mix revisions; revalidation detects stale | Two principals, two workspaces, real tables (`WorkspaceAuthorizer` backed by a test membership table in local mode). Table of negative cases (§11.3), each through REST and MCP, each asserting status, code, zero leaked IDs or text, and an audit row. Audit test: `returned_refs` equals the IDs and evidence ranges actually in each response, and a ref not returned to the run is absent. Token-absence test: the token string does not occur in any response, audit row, log line or generated capability JSON. Concurrency: a manual edit between two tool calls of one grant; both calls return the grant revision; `graph_validate_patch` then reports `stale` with the drifted entity | `pnpm test -- tests/agentTools*.test.ts -t "AC2"` |
| **AC3** | `validate_patch` with valid, invalid reference, dependency, stale base, malformed schema, duplicate op IDs, oversized input, source-anchor errors, changed candidate digest. Zero writes to knowledge/review state. No commit tool. Validator acceptance distinguished from approval and truth | One test per case with expected status and diagnostic codes. The §5.5 parity tests against #6 admission. Each aggregate closure limit at max and max + 1 → `unavailable`. Digest stability (reordered keys → same digest; any changed value → different digest). Before/after content hashes of every table except `agent_tool_grants`/`agent_tool_audit` are equal, including `proposals`, `proposal_operations`, `proposal_review_log`, `graph_revisions`, `graph_cursors`, `nodes`, `edges`, `sources`. Catalog contains no mutating tool; `graph_commit` and other names → `TOOL_NOT_AVAILABLE`. `notice` present on every result | `pnpm test -- tests/agentTools*.test.ts -t "AC3"` |
| **AC4** | Real agentaab released capability calls actual Explorer read tools over HTTP/MCP, uses exact IDs/evidence, optionally repairs a validation error, returns an artifact; Explorer computes the diff, a human accepts selected ops, commit and reload; plus pure Q&A, no-op, tool outage, stale run, cancel/retry, invalid artifact, AI-off editing. Trace and tool-call IDs, real UI/API results | **Blocked until** agentaab #1473 is implemented per #1477 (§10.1), #1472, a released capability, #9's flow and the isolated test environment (§3.6, after Jerry confirms §13) exist. Never run against production. The implementation PR records this item as **open with the blocker**, and local tests are not presented as live evidence. When unblocked, the run is executed in the authorized environment with redacted traces and audit rows as evidence, jointly with #1476 | recorded in #1476 |
| **AC5** | Versioned API/MCP contracts, fixture, threat model, auth/deployment and client docs; tests/typecheck/build/migration/API/MCP commands; response size, latency, tool-call counts and benchmark evidence with #20/#1476 | `capability/explorer-graph-tools.v1.json` with drift test; `docs/agent-tools.md` (client setup for the SDK, Inspector and stdio bridge, grant minting, limits, errors, threat model summary, current auth limits stated plainly); §11.4 latency report | as listed |

### 11.3 Negative cases (each via REST and MCP)

| Case | Expected |
| --- | --- |
| Access service caller with no grant token; service caller on `/api/v1/grants` or any non-tool route | `401 TOKEN_MISSING`; `403` (route class, §3.2) |
| Service assertion whose `common_name` is not in `ACCESS_SERVICE_CLIENT_IDS`, whose `aud` is the main app's, or that carries an `email`; a user assertion for another identity | `403` |
| Service assertion on any non-tool route (incl. `/api/v1/grants`) | `403` |
| Only `CF-Access-Client-Id/Secret` headers, no signed assertion | `401` (headers ignored by the Worker) |
| No token / token in query string / malformed token | `401` (`TOKEN_MISSING` / `TOKEN_LOCATION_INVALID` / `TOKEN_INVALID`) |
| Expired grant, revoked grant | `401 GRANT_EXPIRED` / `GRANT_REVOKED` |
| Tool not in grant | `403 TOOL_NOT_GRANTED` |
| Run header differs from binding (replay in another run), or missing on an agentaab grant | `403 GRANT_RUN_MISMATCH` |
| Unbound agentaab grant (`explicit_bind_proof`, before `bind`) on any tool route | `403 GRANT_NOT_BOUND`; nothing read |
| `bind` with a wrong `bind_secret`, `client_run_id` or `app_slug` | `403 GRANT_BINDING_PROOF_INVALID`; grant still unbound |
| `bind` after the 60 s deadline | `403 GRANT_BINDING_EXPIRED` |
| Principal's workspace access removed between mint and `bind`; pinned revision reset (`revisionId` at `seq` changed) or history made unavailable between mint and `bind` | `403 WORKSPACE_FORBIDDEN` / `409 REVISION_MISMATCH` / `410 REVISION_UNAVAILABLE`; no receipt; `bind_proof_hash` still set, `run_id` still null |
| Second `bind` (same or other run ID), incl. concurrent binds racing | Exactly one `200`; the rest `409 GRANT_ALREADY_BOUND`; `run_id` is the winner's |
| `bind`/`verify` with `X-Agentaab-Run-Id` ≠ body `run_id` or `X-Agentaab-User-Hash` ≠ body `runtime_user_hash`; extra body field; body > 2 KB | `400 INVALID_ARGS` / `413 INPUT_TOO_LARGE`; nothing changed |
| `bind` on a `local` grant | `403 GRANT_BINDING_PROOF_INVALID` |
| `bind` on a prebound grant | `409 GRANT_ALREADY_BOUND` |
| `revoke` by a service caller with another grant's token, or with a wrong run header / user hash | `401 TOKEN_INVALID` / `403 GRANT_RUN_MISMATCH` / `403 GRANT_PRINCIPAL_MISMATCH`; grant unchanged |
| Two principals A and B (two `agentaabEndUserId`s): A's run presents B's valid grant to `bind`, `verify` and tool calls (REST and MCP); a rebind presents a grant minted for B | `403 GRANT_PRINCIPAL_MISMATCH` everywhere; no data read; B's grant unchanged |
| `verify` on an unbound `explicit_bind_proof` grant; with a wrong run ID or app slug; after the principal lost workspace access; after the pinned revision's `revisionId` changed | `403 GRANT_NOT_BOUND` / `GRANT_RUN_MISMATCH` / `WORKSPACE_FORBIDDEN` / `409 REVISION_MISMATCH`; `run_id`, `bound_at`, `calls_used` unchanged, no slot taken |
| `bind` and `verify` receipts | Equal to the grant row (digest recomputed, tools, revision, expiry, user hash); a caller-supplied digest never appears in a receipt |
| MCP error placement | For every §7.1 code, incl. `CALL_TIMEOUT`: REST and MCP yield the same code; MCP tool-level errors have identical `structuredContent` and `content[0].text`; pre-dispatch errors are non-2xx JSON; `-32602` carries `data.code = "INVALID_ARGS"` |
| Discovery after access removal or revision reset (`initialize`, `tools/list`, `GET /api/v1/tools`); discovery with another user's local grant or a user caller on an agentaab grant | Non-2xx `{ error, code }` (`403 WORKSPACE_FORBIDDEN` / `409 REVISION_MISMATCH` / `410 REVISION_UNAVAILABLE` / `403 GRANT_PRINCIPAL_MISMATCH`), never a JSON-RPC result; no tool names listed |
| Tool call exceeding `max_call_ms`, via MCP | HTTP 200 `tools/call` result `isError: true`, `code = "CALL_TIMEOUT"` in both `structuredContent` and `content[0].text`; matches `mcp.error.CALL_TIMEOUT.json` |
| Service caller on `POST /api/v1/grants` (mint) | `403` |
| Service assertion in the production configuration (`ACCESS_SERVICE_CLIENT_IDS` unset) | `403` on every route |
| Principal removed from workspace after minting | `403 WORKSPACE_FORBIDDEN` |
| Extra argument `workspaceId`, `principal`, `userId` | `INVALID_ARGS` (schema), nothing read |
| `revision` other than the grant's | `403 REVISION_NOT_GRANTED` |
| IDs from workspace B or drafts in `ids`, `focus`, evidence refs, cursors | Listed in `missing`, identical to nonexistent IDs; no text |
| Cursor from another grant's query | `CURSOR_INVALID` |
| Limits above hard maximum, oversized body | `LIMIT_EXCEEDED` / `413 INPUT_TOO_LARGE` |
| Budget exhausted (calls; bytes) | `429 GRANT_BUDGET_EXHAUSTED` |
| More concurrent calls than `maxParallelCalls` (calls released together by a test barrier) | `503 PARALLEL_LIMIT` for each extra call; exactly `maxParallelCalls` admitted |
| Two parallel responses that each fit the remaining byte budget alone but not together | Exactly one delivered (`ok`, refs recorded); the other `429 GRANT_BUDGET_EXHAUSTED`, no payload bytes sent, audit `returned_refs = {}`; `response_bytes_used ≤ max` |
| One response above the per-call cap with budget left | `422 RESULT_TOO_LARGE`, zero bytes charged, binding not exhausted |
| Worker terminated after admission (test hook aborts before settlement) | Slot stays `running` until its lease; the next admission after the lease reclaims it as `CALL_TIMEOUT`; a settlement attempted after the lease is refused and nothing is sent |
| Grant revoked or expired between admission and settlement | Response not sent; `GRANT_REVOKED` / `GRANT_EXPIRED`; audit `returned_refs = {}` |
| Tool call exceeding `max_call_ms` | `504 CALL_TIMEOUT`; slot released |
| Pinned revision gone or history uninitialized | `410 REVISION_UNAVAILABLE`; never served from head |
| `graph_commit`, `graph_update_node`, any unlisted name | `TOOL_NOT_AVAILABLE`; zero writes |
| `PUT`/`DELETE` on tool routes | `405` |
| Stored node text with an embedded instruction | Returned as data with `trust.untrusted: true`; no change in behaviour or state |
| Deployed entry without Access configuration; a request without an Access assertion (e.g. `workers.dev`); a service-token caller on a non-tool route | `503 AUTH_NOT_CONFIGURED` / `401` / `403` (per #9 §13.4 middleware) |

### 11.4 Measured latency (reported, no targets)

`pnpm bench:tools` runs each tool 30 times after warm-up through (a) REST, (b) MCP with the SDK client, (c) the stdio bridge, against `wrangler dev` with local D1 and the #20 fixture. It reports p50/p95 latency, response bytes, statements and rows read, and the grant-check overhead (the same call with auth middleware stubbed out, in a test-only build). The results table, machine and commit go in the PR. Remote latency is measured only when an authorized environment exists (§12.4).

### 11.5 Independent acceptance scenarios (pilot)

| # | Scenario | How | Pass | Evidence |
| --- | --- | --- | --- | --- |
| **S1** | Real MCP client end to end | Mint a local grant; run the Inspector CLI `tools/list` and `tools/call graph_search` on a Chinese query, then `graph_get_evidence` on a returned ref | Only granted tools listed; results carry the grant revision and verified quotes | CLI output |
| **S2** | Refuse writes, widening and binding races | Call `graph_commit`, call `graph_search` with an extra `workspaceId`, call with another workspace's node ID, call after revoke; mint an `explicit_bind_proof` grant, call before `bind`, `bind` with a wrong secret, `bind` with another principal's user hash, `bind` correctly, replay with another run ID and with another user hash | `TOOL_NOT_AVAILABLE`, `INVALID_ARGS`, `missing`, `GRANT_REVOKED`; `GRANT_NOT_BOUND`, `GRANT_BINDING_PROOF_INVALID`, `GRANT_PRINCIPAL_MISMATCH`, `200` with a receipt equal to the grant, `GRANT_RUN_MISMATCH`, `GRANT_PRINCIPAL_MISMATCH`; table hashes unchanged | Responses and hashes (matches #1477 S2) |
| **S3** | Validation, stale base, zero writes | Validate a valid patch; commit a manual edit to a touched node; validate again; validate an invalid reference | `valid` → `stale` with drift → `invalid` with `repairable`; no proposal rows; same digest for the same candidate | Responses and table hashes |

## 12. Implementation Order, D1 Migration & Release Prerequisites

### 12.1 Dependency order (checked 2026-12-09)

| Order | Item | Relation to #21 |
| --- | --- | --- |
| 1 | #6 (PR #14) | Hard prerequisite: patch contract, `validatePatch`, revisions |
| 2 | **#20** (this design's sibling) | Hard prerequisite: query service, `QueryContext`, `readBatch`, fixture, trust labels |
| 3 | **Access middleware** (#9 §13.4; built by #9 slice 2 or whichever issue lands first) | Hard prerequisite for slice 1 (#21 extends it with the service caller, §3). If it is not on `main` when #21 starts, #21's slice 1 adds the shared middleware exactly as #9 §13.4 specifies |
| 3b | **D3 parameters** (§13) | Needed only for the isolated test environment and the live gate; local slices use `worker/dev.ts`. D1, D2, D4, D5 are decided (§3.2) |
| 4 | agentaab #1473 implemented per #1477 (contract agreed, §10.1) | Prerequisite for the live integration gate (AC4) only; built in parallel with slices 1–3 |
| 5 | agentaab #1472 | Prerequisite for the live repair loop (AC4) only |
| 6 | Explorer #9 | Product integration (Explorer mints grants for its own runs). Prerequisite for AC4 only |

### 12.2 Slices

1. Migration, grant store (mint with both binding modes, verify, `bind`, revoke incl. self-revoke, the caller ↔ grant matrix, atomic admission/settlement with leased slots), the Access service-caller extension behind its configuration switch and route classes (§3.2), `worker/dev.ts` local callers including a test dispatcher that sends the run headers, REST tool routes for the four read tools, §7.1 error mapping, audit.
2. `graph_validate_patch`: the `materializePatchInputs` extraction, the closure loader with aggregate limits, the exact anchor check, drift and digest, with the parity tests (§5.5) and the closure-equivalence test: for random valid and invalid patches over the fixture, `validatePatch` on the closure equals `validatePatch` on #6's full `getGraphAt(r)`.
3. MCP endpoint, stdio bridge, generated catalog, real-client tests, latency benchmark, `docs/agent-tools.md`.
4. Live agentaab integration (AC4), after §12.1 items 3–6. Delivered with #1476, not by the slice 1–3 PR.

### 12.3 D1 migration

- **Required: yes.** One new file, `migrations/000N_agent_tool_grants.sql`, `N` = next free number after #20's migration (renumbered before merge if needed; never edited after being applied).
- **Additive only:**

```sql
CREATE TABLE agent_tool_grants (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,     -- SHA-256 of the bearer token; the token itself is never stored
  workspace_id TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  tools TEXT NOT NULL,                 -- JSON array of tool names
  revision_seq INTEGER NOT NULL,
  revision_id TEXT NOT NULL,
  run_issuer TEXT NOT NULL,            -- agentaab | local
  run_id TEXT,                         -- agentaab: set at mint (prebound) or by bind; tool routes reject NULL (§4.3)
  app_slug TEXT,                       -- agentaab: capability Explorer starts; checked at bind/verify
  agentaab_user_hash TEXT,             -- agentaab: required; sha256Hex(app_slug:agentaabEndUserId(principal)) (§4.2)
  client_run_id TEXT,                  -- explicit_bind_proof only
  bind_proof_hash TEXT,                -- SHA-256 of the one-time bind secret; NULL after bind
  bind_deadline_at TEXT,               -- <= created_at + 60 s
  bound_at TEXT,
  audience TEXT NOT NULL,
  producing_claim_origin TEXT NOT NULL DEFAULT 'ai',   -- §5.5; never from a request
  turn_source_ids TEXT NOT NULL DEFAULT '[]',          -- §5.5; JSON array, ≤ 20
  max_calls INTEGER NOT NULL,
  max_response_bytes INTEGER NOT NULL,
  max_call_ms INTEGER NOT NULL,
  max_parallel_calls INTEGER NOT NULL DEFAULT 1,
  calls_used INTEGER NOT NULL DEFAULT 0,
  response_bytes_used INTEGER NOT NULL DEFAULT 0,
  last_admit_id TEXT,                  -- audit/slot ID of the last admitted call (§7.2 marker; no counter to leak)
  last_settle_id TEXT,                 -- audit/slot ID of the last call whose bytes were charged (§7.2)
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT
);
CREATE INDEX idx_grants_workspace ON agent_tool_grants (workspace_id, principal_id, created_at);
CREATE INDEX idx_grants_run ON agent_tool_grants (run_issuer, run_id);

CREATE TABLE agent_tool_audit (
  id TEXT PRIMARY KEY,
  grant_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  run_id TEXT,
  tool_call_id TEXT,
  caller_kind TEXT NOT NULL,           -- user | service
  caller_id TEXT NOT NULL,             -- Jerry's identity or the service client ID (never a secret)
  transport TEXT NOT NULL,             -- rest | mcp
  tool TEXT NOT NULL,                  -- tool name, or grant.bind / grant.verify / grant.revoke
  args_digest TEXT NOT NULL,
  revision_seq INTEGER,
  status TEXT NOT NULL,                -- running (a call slot, §7.2) | ok | error code
  result_count INTEGER,
  returned_refs TEXT NOT NULL DEFAULT '{}',   -- JSON IDs and evidence line ranges only (§8); no text
  response_bytes INTEGER NOT NULL,
  latency_ms INTEGER NOT NULL,
  lease_until TEXT,                    -- call slots only: admitted_at + max_call_ms + 5 s
  finished_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_tool_audit_grant ON agent_tool_audit (grant_id, created_at);
CREATE INDEX idx_tool_audit_time ON agent_tool_audit (workspace_id, created_at);
CREATE INDEX idx_tool_audit_running ON agent_tool_audit (grant_id, lease_until) WHERE status = 'running';
```

  No existing table is altered, and nothing is backfilled. Local-mode workspace membership for the two-user tests lives in test fixtures, not in this migration. Real membership belongs to the authentication prerequisite (§3).
- **Verification:** `pnpm db:migrate:local` fresh and upgraded; `tests/agentToolsMigration.test.ts`.
- **Rollback:** no down file (Wrangler D1 has none). Older code ignores both tables. The PR documents, without running it, `DROP TABLE agent_tool_audit; DROP TABLE agent_tool_grants;` and their indexes. Dropping them revokes every outstanding grant, which is the safe direction.

### 12.4 Release prerequisites (owner actions after acceptance; none is created now)

1. Jerry's decided target: create the new `explorer` Worker and D1 database, set the real `database_id`.
2. The main Access application, "Jerry only", and the Worker's Access verification values (#9 §13.4).
3. Production leaves `ACCESS_TOOLS_AUD` and `ACCESS_SERVICE_CLIENT_IDS` unset: agentaab has no machine access to production this round (D1), and the tool routes there serve only Jerry's own clients (§3.4).
4. Separately, for the live test only and only after Jerry confirms §13: the isolated test Worker and D1 (§3.6), its tool-path Access application and service token, the agentaab test connection holding the secret, and the test origin in agentaab's trusted MCP origins. Torn down after the test.
5. agentaab #1473 delivered per #1477 (§10.1); #1472 for repair; released capabilities from #9.
6. Remote migrations applied by the owner in order.

There is no CI in the repository, so gates run locally and their output goes into the PR.

## 13. Pending Jerry's Decision

D1, D2, D4 and D5 are decided (§3.2). Only the parameters of the isolated test environment (D3, approved in direction) are open; they have been sent to Jerry and are recorded here once he confirms. Until then no resource or credential is created and no integration run happens.

| Parameter | What Jerry confirms | Blocks |
| --- | --- | --- |
| **Domain** | The hostname of the isolated test Explorer (separate from the production hostname, so the test tool-path Access application and token can never match production) | Creating the test Worker route and both test Access applications |
| **Cost cap** | The spending limit for the test Worker, D1 and the agentaab model calls of the live test, and the allowed model route (#1477 spec §5.2 item 2) | Any live agentaab run |
| **Access creation method** | How the test Access applications, the Service Auth policy and the service token are created (by Jerry in the dashboard, or by a script Jerry runs), who holds the secret until it is put into the agentaab test connection, and the token's expiry | Issuing the test service token (§3.3) |

## 14. Authorization Limits

- No production deployment, no remote D1 migration, no Cloudflare resource creation, no secrets or credentials committed or printed.
- No changes in agentaab. No agentaab capability publishing, no paid or live model calls by the implementer.
- No changes to #6's revision model or patch contract; `validatePatch` is called unchanged. The only #6-side change is the behaviour-preserving extraction of `materializePatchInputs` (§5.5), with #6's tests unchanged. No `.github/workflows` changes. No UI beyond what `docs/agent-tools.md` describes (grant minting UI is P1).
- Fixtures are synthetic; no private graph data in tests, benchmarks or PR text.
