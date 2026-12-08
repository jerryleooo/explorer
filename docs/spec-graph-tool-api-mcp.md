# Spec & TD: Graph Tool API & MCP Server — Scoped Agent Access, Pinned Revisions & Read-only Patch Validation

- **Issue:** [jerryleooo/explorer#21](https://github.com/jerryleooo/explorer/issues/21) (body confirmed 2026-12-08)
- **Builds on:** [#20](https://github.com/jerryleooo/explorer/issues/20) — [`docs/spec-graph-context-retrieval.md`](./spec-graph-context-retrieval.md) (Graph Query Service, bounds, trust labels, `RevisionRef`); [#6](https://github.com/jerryleooo/explorer/issues/6) — [`docs/spec-versioned-graph-diff.md`](./spec-versioned-graph-diff.md) (patch contract, validator, revisions); [#7](https://github.com/jerryleooo/explorer/issues/7) (human review)
- **Coordinates with:** agentaab [#1473](https://github.com/jerryleooo/agentaab/issues/1473) (run-scoped read-only tools and delegation), [#1472](https://github.com/jerryleooo/agentaab/issues/1472) (structured results and validator repair loop), [#1476](https://github.com/jerryleooo/agentaab/issues/1476) (Explorer dogfood, integration acceptance); Explorer #9 (product integration), #16/#17 (interchange)
- **Authentication baseline:** #9's merged design §13.4 — Cloudflare Access ("Jerry only") in front of the Worker, Worker-side `Cf-Access-Jwt-Assertion` verification, separate `worker/dev.ts` dev entry. Its pending decision 1 ("inbound authentication for agentaab → #21 tools behind Access … chosen in #21's design") is answered in §3.3
- **Status:** Design Review (Stage 1), revision 1 (draft prepared while #20 was in review; opened after #20 merged)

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
- #20's design (PR #23) defines the query service and the trusted `QueryContext` seam this design plugs into.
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
| Run-scoped application context tools | #1473 **open**, no linked PR | Not available |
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
| **Run binding** | The grant's association with exactly one agent run (`runRef`), checked on every call (§4.3) |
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

### 3.2 Production premise and route classes

**Decided by Jerry:** a new `explorer` Worker and D1 database behind Cloudflare Access that admits **only Jerry**; deployment only after every Explorer issue passes acceptance; no resources or credentials are created now. Everything in this section that goes beyond "only Jerry" is listed in §13 as pending Jerry's decision and is **off by default**.

| Routes | Edge (Access) | Worker check (always, not only the edge) | Then |
| --- | --- | --- | --- |
| Every existing and new `/api/*` route except the three tool routes, incl. `/api/v1/grants*` | The main Access application, policy "Jerry only" | User assertion, `aud` = main app tag, identity = Jerry (#9 §13.4) | Normal handling; grants are minted only here (§4.2) |
| `GET /api/v1/tools`, `POST /api/v1/tools/:name`, `POST /mcp` | **Default:** covered by the same main application ("Jerry only"). **Only if Jerry approves D1 (§13):** a second Access application scoped to exactly these paths, policy = Jerry **or** the one agentaab service token | User assertion as above, **or** (D1 only) a service assertion per §3.3 | **Plus** a valid grant (§4.4). Neither assertion alone reads any data |

Service assertions are rejected on every route outside the three tool routes, even if Access were misconfigured to forward one.

### 3.3 Machine access: Access service token (only if Jerry approves D1)

**Recommendation:** an Access service token limited to the tool paths, combined with #21's run-scoped grant. No Access bypass on any path (a bypass would leave the grant as the only check on an internet-facing route).

| Aspect | Design |
| --- | --- |
| **Issuance** | Jerry creates one service token ("agentaab → explorer tools") in Cloudflare Zero Trust, with an expiry (for example one year), and adds it to the tool-path application's policy with a Service Auth rule. The implementer creates nothing |
| **Where the secret lives** | The client secret exists only in Cloudflare and in **agentaab**, as a creator workspace connection credential (`static_secret` headers `CF-Access-Client-Id` / `CF-Access-Client-Secret`), the mechanism agentaab already has (§1.1). It never reaches Explorer, the repository, prompts, tool results, audit rows or logs. Explorer stores only the **client ID** (not secret) in Worker configuration `ACCESS_SERVICE_CLIENT_IDS` |
| **Worker-side verification** (never trust the edge alone) | Same verifier as #9 §13.4: team issuer, team keys only, RS256, `exp`/`nbf`. Additionally, for a service assertion: `aud` must equal the **tool-path application's** tag (`ACCESS_TOOLS_AUD`, configuration), the token must carry no user `email`, and its `common_name` must be in `ACCESS_SERVICE_CLIENT_IDS`. Request headers named `CF-Access-Client-*` are ignored by the Worker; only the signed assertion counts |
| **Mapping to scope** | The service token identifies the **caller** (agentaab), never the data scope. Scope comes only from the grant (§4): workspace, Jerry as `principalId`, tools, revision, run, expiry. A service caller with no grant gets `401 TOKEN_MISSING` |
| **Mapping to audit** | Every audit row records `caller_kind` (`user` / `service`) and `caller_id` (Jerry's identity or the service client ID) next to the grant and run IDs (§8), so each read is attributable to both the machine caller and the run Jerry authorized |
| **Rotation** | Create a new token → add it to the policy → add its client ID to `ACCESS_SERVICE_CLIENT_IDS` → update the agentaab connection → verify one call → remove the old client ID and delete the old token. Both IDs are accepted only during that window. Cloudflare's expiry forces rotation at least yearly |
| **Revocation** | Any one of: delete the token or remove it from the policy (edge), or remove its client ID from `ACCESS_SERVICE_CLIENT_IDS` (Worker), or revoke grants (§4.2). The first two stop all agentaab calls immediately; grants stop single runs |

### 3.4 Desktop MCP clients and the local stdio bridge use the same checks

- **Against production (after deployment):** the stdio bridge (§6.3) authenticates as **Jerry**, not as a machine: it obtains Jerry's Access user token through `cloudflared access login` / `cloudflared access token -app=<explorer URL>` (Jerry's interactive login, cached by `cloudflared`) and sends it with each request, so the Worker sees the same Jerry user assertion as the browser. It also sends a grant that Jerry minted (§4.2). This stays "only Jerry" and adds **no new credential**. A separate service token for desktop clients is **not** proposed; if wanted, it is decision D2 (§13).
- **Locally:** the bridge talks to `pnpm dev`. Following #9 §13.4, the deployed entry `worker/index.ts` always mounts the Access middleware with no local switch; missing Access configuration gives `503 AUTH_NOT_CONFIGURED`. The dev entry `worker/dev.ts` supplies a fixed local Jerry identity and, for tests, a fixed local service caller and a two-user membership fixture; it is never in the production bundle (#9's bundle check). The grant checks, scope, budgets and audit run unchanged in both entries, so local tests exercise the same code path apart from JWT verification, which has its own tests (#9 §13.4 list plus the service-assertion cases in §11.3).

### 3.5 Multi-user

Today there is one user and one workspace. The grant model already carries `principalId` and `workspaceId`, and every call re-checks `WorkspaceAuthorizer.canRead`, so adding users later changes the authorizer, not #21. The two-user acceptance tests (AC2) run in `worker/dev.ts` with a fixture authorizer backed by test membership rows; they prove isolation in code, not a production multi-user setup.

## 4. Tool Grants (Explorer-owned delegation)

### 4.1 Grant record

```ts
interface ToolGrant {
  id: string;                         // "grt_" + random
  workspaceId: string;
  principalId: string;                // the user who authorized the run
  tools: ToolName[];                  // exact allowlist, subset of §5
  revision: RevisionRef;              // { seq, revisionId } (#20 §12)
  runRef: { issuer: "agentaab" | "local"; runId: string | null };  // §4.3
  audience: "explorer-tools/v1";
  limits: { maxCalls: number; maxResponseBytesTotal: number; maxCallMs: number };
  createdAt: string; expiresAt: string;     // ≤ 15 minutes by default, hard max 60
  revokedAt: string | null;
  usage: { calls: number; responseBytes: number };
}
```

- **Token:** 256 random bits, base64url, prefixed `egt_`. Only its SHA-256 is stored. It is returned once, at mint time.
- **Opaque token instead of a JWT:** every call needs a database read anyway (revision checks, counters), and opaque tokens give immediate revocation, per-grant budgets and no signing-key management. The extra cost is one indexed D1 lookup per call, measured in §11.4.

### 4.2 Minting

| Who mints | How | When |
| --- | --- | --- |
| Explorer server, for its own agentaab invocations (#9 organize/ask turns) | Internal function `mintToolGrant`, called right before Explorer starts an agentaab run, with the turn's pinned base revision and the tool set that capability needs | Per run |
| The authenticated user, for an external agent or desktop MCP client | `POST /api/v1/grants` (Access user identity, §3.2), body `{ tools, revision?, ttlSeconds? }`; `revision` defaults to head and is resolved and returned | On demand |
| Local dev (`worker/dev.ts`) | `pnpm agent:grant:local -- --tools … --revision …` calls the dev Worker's grant route and prints a token for the local MCP client | Tests and local use |

`POST /api/v1/grants/:id/revoke` revokes. Explorer also revokes a run's grant when it receives that run's terminal result (success, failure or cancel), so a finished run cannot keep reading.

### 4.3 Run binding and replay

- A grant serves **one** run. For Explorer-started runs, `runRef.runId` is the agentaab run ID returned when the run is created. Until that ID is known, the grant is `pending_binding` and is bound by the first call that presents a run ID header (§4.4). Later calls with any other run ID are rejected with `GRANT_RUN_MISMATCH`.
- Replaying a token in another run therefore fails, as long as the dispatcher sends the run ID header. That header must come from the trusted dispatcher, not from the model. Providing it is part of the agentaab #1473 contract (§10).
- External clients (desktop MCP) have `runRef.issuer = "local"` and no run header. Their protection is a short expiry, a narrow tool list, the per-grant budget and explicit revocation.

### 4.4 Request authentication

- `Authorization: Bearer egt_…` only. Tokens in query strings, bodies or cookies are rejected (`401 TOKEN_LOCATION_INVALID`).
- Checks, in order, fail closed: Access caller verified for the tool routes (§3.2) → token hash exists → not revoked → not expired → audience → tool in `tools` → run header matches the binding → per-grant budget (§7) → the workspace is still readable by the grant's `principalId` (`WorkspaceAuthorizer`, so removing a user's access stops their grants) → `revision.revisionId` still exists at `revision.seq` (#20 `REVISION_MISMATCH`).
- Optional headers `X-Agentaab-Run-Id` and `X-Agentaab-Tool-Call-Id` are used for binding and audit correlation only.
- Errors on this path return HTTP `401`/`403` with `WWW-Authenticate: Bearer error="invalid_token"` where applicable, and a code. They never say whether a token, grant or workspace exists beyond what the code requires.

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
- Read tools take the #20 query shape **minus** anything the grant decides: no `workspaceId`, no principal, and `revision` only as an optional assertion (A3).
- Read tool outputs are #20's `QueryResult` (revision, data, completeness, partialReasons, truncation, missing, coverage, page, and a trace with numbers only), plus `toolCallId` so a client can correlate with the audit.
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

An oversized request gets `413 INPUT_TOO_LARGE` before parsing. Result sizes are bounded by #20's packing and limits. A final serialized-size check returns `RESULT_TOO_LARGE` (with a hint to lower `limit` or `maxChars`) instead of truncating JSON.

### 5.4 Results are data

Tool results contain graph text with #20 trust labels. MCP `content` text uses #20's data envelope (#20 §8.3). Explorer never puts instructions to the model in a result. Tools accept no URLs and never fetch anything.

### 5.5 `graph_validate_patch`

**Input:** `{ operations: NewPatchOpInput[], producingClaimOrigin?, revision? }`, where `NewPatchOpInput` is #6's typed patch input (the `POST /api/patches` body shape, including temporary IDs and `dependsOn`).

**Process (pure, in memory):**

1. Schema validation (#6's zod/`worker/validation.ts` parser for patch ops). Failures become diagnostics, not exceptions.
2. **Closure load.** Instead of #6's full accepted graph, the tool loads the minimal subgraph the validator needs, at the grant revision, with #20's per-entity overlay reads: every referenced node and edge; all incident edges of nodes in `remove_node`/`merge_nodes` (bounded by a 500-edge limit; over it → diagnostic `LIMIT_EXCEEDED`, status `unavailable`); edges among referenced endpoints, for duplicate checks; and referenced sources and anchors. It then calls #6's `validatePatch` unchanged on that subgraph. A test proves equivalence (§11.3).
3. **Shared validator.** If #16's pure `validatePatchArtifact` (#16 design §7.5) is on `main`, the tool calls it with the closure as `acceptedGraphAt(revision)` and uses #16's diagnostic code registry; otherwise it calls #6's `validatePatch` directly. Either way there is one validator, and #16's `unsupported` status (artifact format version) maps to `invalid` with that code.
4. **Head drift.** If head has moved past the grant revision, the tool also reads change rows in `(grant.seq, head]` for the touched entities (#20 delta rule) and reports which ones changed.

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

`candidateDigest = "sha256:" + hex(SHA-256(canonicalJson({ contract: "explorer-patch/v1", baseRevision, producingClaimOrigin, operations })))`, where `canonicalJson` sorts object keys, keeps array order, and normalizes strings to NFC. Operations are taken after schema parsing and default-filling, so equivalent inputs get the same digest. agentaab #1472 binds a validation result to this exact digest. When Explorer later stores a returned artifact as a draft (#9), it recomputes the digest, revalidates against current head, and never treats the earlier result as approval (A6).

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
- Protocol versions: `2025-11-25` (what agentaab requires) and `2025-06-18`/`2025-03-26` for older clients. The server answers with the client's version when supported, else its latest.
- Stateless: no `Mcp-Session-Id` is issued. Each POST carries the bearer token and is fully authorized. `GET /mcp` (server-sent stream) → `405`.
- `tools/list` returns only the tools in the presenting grant. `tools/call` results: `structuredContent` = the tool output, `content` = one text block with the same JSON inside #20's data envelope, and `isError: true` with `{ code }` for tool-level errors.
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
| `POST /api/v1/grants` | Mint a grant (authenticated user, §4.2) |
| `GET /api/v1/grants/:id` | Grant metadata and usage (owner only; never the token) |
| `POST /api/v1/grants/:id/revoke` | Revoke |

- Other methods on these routes → `405`.
- **Budget enforcement** is one atomic statement per call before the tool runs: `UPDATE agent_tool_grants SET calls_used = calls_used + 1 WHERE id = ? AND revoked_at IS NULL AND expires_at > ? AND calls_used < max_calls RETURNING calls_used`. No row → `429 GRANT_BUDGET_EXHAUSTED` or `401 GRANT_EXPIRED`, decided by a follow-up read. Response bytes are added after the call. A call that would exceed the byte budget returns `RESULT_TOO_LARGE`.
- Per-call time: #20 deadline plus a Worker-level timeout.
- A simple per-grant rate limit (at most `max_parallel_tool_calls` concurrent calls, 8) is enforced with the same counter row. A global abuse rate limit is part of the deployment prerequisite (Cloudflare rate-limiting rules), not code.

## 8. Audit & Privacy

- One `agent_tool_audit` row per call: caller kind and caller ID (§3.3), grant ID, run ID, tool-call ID, transport, tool, SHA-256 of the canonical arguments, resolved revision, status/code, response bytes, latency, timestamp.
- **Returned references, not content.** For read tools the row also stores `returned_refs`: the node, edge, anchor and source IDs in the result, and for evidence the exact `(nodeId, anchorId, sourceId, lineStart, lineEnd)` of each excerpt as returned (after truncation). #9 needs exactly this: its C5 ID scope and its Q&A evidence set accept only IDs and line ranges that #21's audit shows were returned **to that run** at the pinned revision (#9 §5.2, §6.1). `GET /api/v1/grants/:id/audit` (Access user only, and an internal repository method for #9) returns them. The list is bounded by the call's result limits (at most 200 nodes, 600 edges, 60 evidence ranges).
- Never stored: argument text, result text, tokens, IP addresses.
- Retention: 30 days, deleted in the mint path (at most 500 rows per mint, no cron). #9 copies what it needs into the turn manifest when the turn completes, so it does not depend on audit retention. #16 exports exclude audit rows (operational data, not knowledge).
- Logs follow #20 §10.6: IDs and numbers only.

## 9. Threat Model

| Threat | Control |
| --- | --- |
| Model forges workspace, user, revision or tool in arguments | Strict schemas without those fields; scope from grant only (A1–A3) |
| Token leaked into model context or traces | Token is only in the `Authorization` header set by Explorer or the trusted dispatcher; never in capability input, results, errors or audit (A5). agentaab must keep it out of provider messages and traces (#1473 contract) |
| Token replay in another run | Run binding plus dispatcher run header (§4.3); short expiry; revoke on run end |
| Expired or revoked grant, user removed from workspace | Checked on every call; fail closed (§4.4) |
| Cross-tenant reads by guessing IDs | #20 R1/R6: workspace-filtered SQL, unknown and foreign IDs indistinguishable, evidence only through refs visible at `r` |
| Draft or unaccepted material | #20 reads accepted rows only; no draft scope in P0 |
| Prompt injection in stored text | Trust labels and data envelope (#20 §7.2, §8.3); no write tools; any proposal goes through #6 validation and human review |
| Write through validation | Validator is pure; zero-write acceptance test (A4) |
| Resource exhaustion | Per-call and per-grant limits, SQL-level bounds (#20 G1), deadlines |
| SSRF / unsafe URLs | Tools accept no URLs and make no outbound requests |
| DNS rebinding / browser misuse of `/mcp` | `Origin` allowlist; no cookies accepted |
| Stale validation reused as approval | Digest + base revision in result; commit revalidates (#6) (A6) |

## 10. agentaab Alignment & the #1473 Gap

### 10.1 What Explorer needs from agentaab #1473 (proposed contract)

1. **Per-run tool credential binding outside the model channel.** When Explorer creates a run, it passes `tool_bindings: [{ tool_source: <Explorer MCP endpoint>, authorization: "Bearer egt_…", expires_at, resource_scope_digest, revision: { seq, revisionId } }]` in a field the dispatcher stores and the model never sees. The dispatcher attaches the header on each call to that endpoint for that run only, and redacts it in traces and provider messages.
2. **Trusted run headers** on every outbound tool call: `X-Agentaab-Run-Id` and `X-Agentaab-Tool-Call-Id`.
3. **Fail closed:** on Explorer `401`/`403` (`GRANT_EXPIRED`, `GRANT_REVOKED`, `GRANT_RUN_MISMATCH`, `REVISION_NOT_GRANTED`) the dispatcher stops calling the tool for that run and returns a typed tool error. It never retries with other credentials. A resumed run after expiry needs a new grant from Explorer.
4. **Endpoint allowlisting:** the Explorer endpoint is configured by the creator (trusted origin), never chosen by the model.
5. **Limits and parallel calls:** existing `max_tool_calls` and `max_parallel_tool_calls ≤ 8` (#1016) are enough. Explorer enforces its own budgets regardless.
6. **Trace:** tool ID, scope digest, revision, latency, result size, error code (no payloads), as #1473 already lists.

Explorer owns resource authorization, retrieval, validation, review and commit. agentaab owns only dispatch and credential handling, matching #1473's scope.

### 10.2 #1472 and #1476

- #1472's application-owned, allowlisted, read-only domain validator tool is `graph_validate_patch`. Its diagnostics (code, op ID, path, `repairable`) and `candidateDigest` are the fields #1472 asks for.
- #1476's end-to-end dogfood uses these tools, #20's fixture and #9's product flow. #21 does not duplicate #1476's benchmark or #1458's scope.

### 10.3 Does #1473 need to be pulled forward?

**Its contract, yes. Its implementation, not before #21's implementation starts.** Measured: agentaab can only attach creator-wide connection credentials today (§1.1), so a live run that respects per-user, per-run scope is impossible until #1473 (or the end-user delegation part of #1355 it reuses) provides §10.1. The Explorer slices (§12.2, slices 1–3) need nothing from agentaab. The live gate (slice 4) needs #1473, #1472 for the repair loop, a released capability, a reachable authenticated Explorer deployment (§3, §12.4) and #9. Agreeing §10.1 now lets #1473 and the #21 implementation proceed in parallel.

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
| **AC3** | `validate_patch` with valid, invalid reference, dependency, stale base, malformed schema, duplicate op IDs, oversized input, source-anchor errors, changed candidate digest. Zero writes to knowledge/review state. No commit tool. Validator acceptance distinguished from approval and truth | One test per case with expected status and diagnostic codes. Digest stability (reordered keys → same digest; any changed value → different digest). Before/after content hashes of every table except `agent_tool_grants`/`agent_tool_audit` are equal, including `proposals`, `proposal_operations`, `proposal_review_log`, `graph_revisions`, `graph_cursors`, `nodes`, `edges`, `sources`. Catalog contains no mutating tool; `graph_commit` and other names → `TOOL_NOT_AVAILABLE`. `notice` present on every result | `pnpm test -- tests/agentTools*.test.ts -t "AC3"` |
| **AC4** | Real agentaab released capability calls actual Explorer read tools over HTTP/MCP, uses exact IDs/evidence, optionally repairs a validation error, returns an artifact; Explorer computes the diff, a human accepts selected ops, commit and reload; plus pure Q&A, no-op, tool outage, stale run, cancel/retry, invalid artifact, AI-off editing. Trace and tool-call IDs, real UI/API results | **Blocked until** agentaab #1473 (§10.1), #1472, a released capability, #9's flow and an authenticated reachable Explorer environment (§3, §12.4) exist. The implementation PR records this item as **open with the blocker**, and local tests are not presented as live evidence. When unblocked, the run is executed in the authorized environment with redacted traces and audit rows as evidence, jointly with #1476 | recorded in #1476 |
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
| Run header differs from binding (replay in another run) | `403 GRANT_RUN_MISMATCH` |
| Principal removed from workspace after minting | `403 WORKSPACE_FORBIDDEN` |
| Extra argument `workspaceId`, `principal`, `userId` | `INVALID_ARGS` (schema), nothing read |
| `revision` other than the grant's | `403 REVISION_NOT_GRANTED` |
| IDs from workspace B or drafts in `ids`, `focus`, evidence refs, cursors | Listed in `missing`, identical to nonexistent IDs; no text |
| Cursor from another grant's query | `CURSOR_INVALID` |
| Limits above hard maximum, oversized body | `LIMIT_EXCEEDED` / `413 INPUT_TOO_LARGE` |
| Budget exhausted | `429 GRANT_BUDGET_EXHAUSTED` |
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
| **S2** | Refuse writes and widening | Call `graph_commit`, call `graph_search` with an extra `workspaceId`, call with another workspace's node ID, call after revoke | `TOOL_NOT_AVAILABLE`, `INVALID_ARGS`, `missing`, `GRANT_REVOKED`; table hashes unchanged | Responses and hashes |
| **S3** | Validation, stale base, zero writes | Validate a valid patch; commit a manual edit to a touched node; validate again; validate an invalid reference | `valid` → `stale` with drift → `invalid` with `repairable`; no proposal rows; same digest for the same candidate | Responses and table hashes |

## 12. Implementation Order, D1 Migration & Release Prerequisites

### 12.1 Dependency order (checked 2026-12-09)

| Order | Item | Relation to #21 |
| --- | --- | --- |
| 1 | #6 (PR #14) | Hard prerequisite: patch contract, `validatePatch`, revisions |
| 2 | **#20** (this design's sibling) | Hard prerequisite: query service, `QueryContext`, `readBatch`, fixture, trust labels |
| 3 | **Access middleware** (#9 §13.4; built by #9 slice 2 or whichever issue lands first) | Hard prerequisite for slice 1 (#21 extends it with the service caller, §3). If it is not on `main` when #21 starts, #21's slice 1 adds the shared middleware exactly as #9 §13.4 specifies |
| 3b | **Jerry decisions D1/D3** (§13) | Needed only for production agentaab access and the live gate; local slices use `worker/dev.ts` |
| 4 | agentaab #1473 (and the reused part of #1355) | Prerequisite for the live integration gate (AC4) only |
| 5 | agentaab #1472 | Prerequisite for the live repair loop (AC4) only |
| 6 | Explorer #9 | Product integration (Explorer mints grants for its own runs). Prerequisite for AC4 only |

### 12.2 Slices

1. Migration, grant store (mint, verify, bind, revoke, budgets), the Access service-caller extension and route classes (§3.2), `worker/dev.ts` local callers, REST tool routes for the four read tools, audit.
2. `graph_validate_patch` (closure loader, drift, digest) with the closure-equivalence test: for random valid and invalid patches over the fixture, `validatePatch` on the closure equals `validatePatch` on #6's full `getGraphAt(r)`.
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
  run_id TEXT,                         -- NULL until bound (§4.3)
  audience TEXT NOT NULL,
  max_calls INTEGER NOT NULL,
  max_response_bytes INTEGER NOT NULL,
  max_call_ms INTEGER NOT NULL,
  calls_used INTEGER NOT NULL DEFAULT 0,
  response_bytes_used INTEGER NOT NULL DEFAULT 0,
  in_flight INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT
);
CREATE INDEX idx_grants_workspace ON agent_tool_grants (workspace_id, principal_id, created_at);

CREATE TABLE agent_tool_audit (
  id TEXT PRIMARY KEY,
  grant_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  run_id TEXT,
  tool_call_id TEXT,
  caller_kind TEXT NOT NULL,           -- user | service
  caller_id TEXT NOT NULL,             -- Jerry's identity or the service client ID (never a secret)
  transport TEXT NOT NULL,             -- rest | mcp
  tool TEXT NOT NULL,
  args_digest TEXT NOT NULL,
  revision_seq INTEGER,
  status TEXT NOT NULL,                -- ok | error code
  result_count INTEGER,
  returned_refs TEXT NOT NULL DEFAULT '{}',   -- JSON IDs and evidence line ranges only (§8); no text
  response_bytes INTEGER NOT NULL,
  latency_ms INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_tool_audit_grant ON agent_tool_audit (grant_id, created_at);
CREATE INDEX idx_tool_audit_time ON agent_tool_audit (workspace_id, created_at);
```

  No existing table is altered, and nothing is backfilled. Local-mode workspace membership for the two-user tests lives in test fixtures, not in this migration. Real membership belongs to the authentication prerequisite (§3).
- **Verification:** `pnpm db:migrate:local` fresh and upgraded; `tests/agentToolsMigration.test.ts`.
- **Rollback:** no down file (Wrangler D1 has none). Older code ignores both tables. The PR documents, without running it, `DROP TABLE agent_tool_audit; DROP TABLE agent_tool_grants;` and their indexes. Dropping them revokes every outstanding grant, which is the safe direction.

### 12.4 Release prerequisites (owner actions after acceptance; none is created now)

1. Jerry's decided target: create the new `explorer` Worker and D1 database, set the real `database_id`.
2. The main Access application, "Jerry only", and the Worker's Access verification values (#9 §13.4).
3. Only if D1 is approved: the tool-path Access application, the agentaab service token, `ACCESS_TOOLS_AUD` and `ACCESS_SERVICE_CLIENT_IDS`, the agentaab connection holding the secret, and the Explorer URL in agentaab's trusted MCP origins. Without D1, agentaab cannot reach the tools in production and the tool path stays local-only (as #9 already states).
4. agentaab #1473 delivered (§10.1); #1472 for repair; released capabilities from #9.
5. Remote migrations applied by the owner in order.

There is no CI in the repository, so gates run locally and their output goes into the PR.

## 13. Pending Jerry's Decision

Everything below widens "only Jerry" or needs a new credential. Each is **off** until Jerry approves it; the implementation ships with all of them disabled.

| # | Decision | What it opens / adds | Recommendation |
| --- | --- | --- | --- |
| **D1** | Machine access for agentaab to the three tool routes (#9 §13.4 decision 1) | A second Access application on the tool paths; one Access **service token** (new non-human credential) stored in agentaab; a non-human caller on an internet-facing route | Approve, as specified in §3.3 (service token + per-run grant, no bypass) |
| **D2** | A separate service token for desktop MCP clients | A second machine credential on a laptop | Not needed: use Jerry's own `cloudflared` login (§3.4), which adds nothing |
| **D3** | Environment for the live agentaab tool-path test (#9 §13.4 decision 2) | An isolated, fixture-only Explorer instance reachable by agentaab through D1's mechanism (a new Worker/D1 and an open surface before production) | Decide together with D1; until then AC4 stays blocked |
| **D4** | Grant-minting by agents themselves | Would let a machine caller create its own scope | Not proposed. Grants are minted only by Explorer's server code or by Jerry (§4.2) |
| **D5** | Scheduling agentaab #1473 (cross-project) | No Explorer surface; agentaab work | Agree the §10.1 contract now so it runs in parallel with the #21 implementation |

## 14. Authorization Limits

- No production deployment, no remote D1 migration, no Cloudflare resource creation, no secrets or credentials committed or printed.
- No changes in agentaab. No agentaab capability publishing, no paid or live model calls by the implementer.
- No changes to #6's revision model or patch contract; `validatePatch` is called unchanged. No `.github/workflows` changes. No UI beyond what `docs/agent-tools.md` describes (grant minting UI is P1).
- Fixtures are synthetic; no private graph data in tests, benchmarks or PR text.
