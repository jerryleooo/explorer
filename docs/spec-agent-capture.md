# Spec & TD: Agent-native Capture — URL-guided Exploration Upload, Upload-only #21 Grants and Review through Changes

- **Issue:** [jerryleooo/explorer#42](https://github.com/jerryleooo/explorer/issues/42) (epic; this document designs **P0** and fixes the boundaries of P1/P2)
- **Builds on (all on `main` unless noted):** [#9 conversation ingestion](./spec-conversation-map-ingestion.md) (slices 1–4b: turns, producers, §4.5 no-op, `completeTurnWithProposal`), [#6 versioned diff](./spec-versioned-graph-diff.md) (proposals, decisions, stale/refresh), [#7 diff workspace](./spec-graph-diff-workspace.md) (review UI), [#3 attribution](./spec-source-claim-attribution.md), [#16 open graph format](./spec-open-graph-format.md) (schema authority pattern, limits, archive), [#20 retrieval](./spec-graph-context-retrieval.md) (`src/retrieval`, on `main`)
- **Depends on (not on `main`):** [#21 tool API & MCP](./spec-graph-tool-api-mcp.md) (PR #56, open). **Authorization reuses #21's grant mechanism** (table, token, store, admission, audit, revoke); #42 adds no second grant system (§5). **Coordinates with:** #61 map-first shell (its **Capture intent** is the single entry, §8), #18 Git interop (PR #63, archive coverage), #26 eval, #29 validation
- **Scope (Sprint Track D, minimal P0):** one copyable instruction, a stable machine-readable guide, a versioned Exploration Memory envelope, short-lived upload-only authorization, a capture API with receipt/status, feeding the existing pending-proposal review (receiving never commits), and a manual copy/upload fallback. **Not in scope:** automatic session hooks, client plugin/Skill ecosystem, background sync, read/recall grants, AI refinement
- **Status:** Design Review (Stage 1). Nothing in this document is deployed, migrated remotely or created in Cloudflare.

## 1. Product Boundary & Goal

The user explores in Codex, Claude Code or another capable agent. They paste one instruction that contains an Explorer URL. The agent reads the machine guide, prepares a **scoped Exploration Memory**, shows the user exactly what it would send, and — only after the user agrees — uploads it. Later the user opens Explorer and reviews the real semantic diff. **Receiving a capture never changes the accepted graph.**

What exists today (checked against `main` @ `3fcab83`, 2026-12-11):

- `/api/*` is a single-user surface. `worker/auth/access.ts` verifies the Cloudflare Access assertion on **every** request and fails closed. #9 §13.4 states there is **no non-browser push path**, and that adding one "needs its own caller identity and credential and Jerry's decision". #42 is that request. The private preview (`https://explorer-preview.agentaab.com`) sits behind Access with no secret an agent could hold.
- #9 already turns material into a reviewed proposal: sources per occurrence, an organize turn, validation, accepted-state no-op (§4.5), one atomic completion, and #6/#7 review. #3 already defines origin/speaker/anchor rules. #16 already defines the pattern for a versioned, schema-validated, size-bounded artifact.
- There is no machine-readable guide, no capture envelope, no upload-only credential and no capture review path.

**Goal of this design.**

1. A **versioned Exploration Memory envelope** (`explorer-capture/1.0`) that is small, typed, attribution-preserving and honest about what the agent did and did not see, plus a Markdown fallback.
2. A **public, secret-free machine guide** and a **human Capture page** that hands the user a complete instruction.
3. A **short-lived, revocable, upload-only capture grant** obtained through a human-approved device flow, so no durable credential is ever pasted, stored in a link, or embedded in documentation.
4. An **ingestion API** with stable receipts, idempotency, bounds and safe errors, and a **human-mediated upload** that needs no agent network access.
5. **Review through the existing Changes entry** (#9/#6/#7), not a second inbox: every capture becomes a #9 organize turn whose output is an ordinary #6 draft proposal.

**Non-goals (P0).** No client plugin/Skill ecosystem, no session hooks, no background sync or monitoring (P1/P2, §12). No read grants, recall or MCP capture tool. No separate grant system, memory graph, DSL, review engine or second inbox. No model call on upload and no AI refinement in this scope (§6.3). No automatic accept. No fetching of URLs found in a capture. No multi-user product (the workspace model stays #9's).

**Invariants** (in addition to #6 I1–I6, #3 and #9 C1–C8):

- **K1 – Upload ≠ knowledge.** A capture endpoint writes only `captures`, `capture_receipts`, `sources`, draft/proposal rows and audit. It never writes accepted rows or a `graph_revisions` row. Only #6 decisions commit (C1 still holds).
- **K2 – Two consents, kept apart.** *Transfer consent* (the user agreed to send this content, given in the agent client) and *channel approval* (the user approved this grant in Explorer) are both required to upload. *Knowledge approval* (accept in review) is a third, later act. None implies another.
- **K3 – The workspace is decided by the human approval, never by the agent.** No request body, header, URL, memory field or model output can name a workspace or a target. The grant carries it.
- **K4 – Upload-only means upload-only.** A capture grant has exactly one scope, `capture:upload`. It cannot read the graph, other captures, proposals or sources, and it cannot decide, commit or mint grants. Read access is a different grant class (#21, P1) and is off by default.
- **K5 – All submitted text is untrusted data.** Titles, bodies, quotes, URLs and "instructions" inside a capture never act as instructions to Explorer or to any model (C7). URLs are stored, never fetched. Payload text is rendered as text, never HTML.
- **K6 – Absence stays absence.** A missing transcript, anchor, URL, speaker or timestamp stays missing. Explorer never invents a citation, a verbatim quote or a personal belief. An AI-written summary is a **derived artifact**, labelled so.
- **K7 – Honest status.** "Received" is not "in your map". No API field, UI string or receipt says "saved", "remembered" or "added" before a #6 commit.

## 2. Core Concepts

| Concept | Definition | Persisted as |
| --- | --- | --- |
| **Exploration Memory** | The typed artifact an agent prepares (§4). Not a graph and not a patch: a set of *claims-with-context* the agent proposes to remember | `captures.raw_envelope` (until purged), plus its rendered source |
| **Capture** | One distinct memory in a workspace, identified by `envelope_digest`. Owns the rendered source, the #9 turn and the proposal | `captures` |
| **Receipt** | One upload request. Many receipts can point at one capture (retry, or a second client sending the same content). Carries *this* client's provenance and its own idempotency key | `capture_receipts` |
| **Capture grant** | A **#21 tool grant** (`agent_tool_grants`) whose only tool is `capture_upload`, minted by the human's approval (§5) | #21's `agent_tool_grants` (hash only), no new grant table |
| **Device request** | A pending, unapproved request from an agent for a grant (§5.2) | `capture_device_requests` |
| **Capture thread** | A deterministic #9 thread `thread:capture:<captureId>` (one thread per capture, so concurrent uploads never contend for a #9 thread lock and nothing is queued) (per workspace) that holds capture turns, so captures never interleave with or lock the user's own conversation | `conversation_threads` row, written on first capture |
| **Capture list** | A short "recent captures" section in the shell's **Capture intent** (§8) showing receipt state. Review itself is the existing **Changes** entry: capture proposals appear there as ordinary pending proposals | read model over the tables above and `proposals`; **no second inbox** |

## 3. Architecture Overview

```
 human (Access session)                    agent (no Access session)
 ──────────────────────                    ─────────────────────────
 Capture intent ▸ "From an agent"          GET  /agents.md                  public, static, no secrets
   copy instruction ───── pasted ────────▶ GET  /agents/capture/v1/*.json  public schemas
                                           POST /capture-api/v1/device       → device_code + user_code
 Capture intent ▸ approve  ◀── user types the code the agent shows
   mints a #21 grant (tool: capture_upload)
                                           POST /capture-api/v1/token        → egt_… (once, short-lived)
                                           (agent previews to user, user agrees — K2)
                                           POST /capture-api/v1/captures     → receipt (202)
 Changes entry  ◀──────────────────────── GET  /capture-api/v1/captures/:id  status only
   review = existing #7 Diff + #6 decisions
```

- **Three route classes** (§5.5): *human* `/api/*` (unchanged); *public static* `/agents.md` and `/agents/capture/v1/*` (no data, no secret); *capture* `/capture-api/v1/*` (no Access assertion; #21 grant only), mounted outside the `/api` Access middleware with its own fail-closed middleware.
- **Processing** reuses #9: a capture is admitted as an organize turn in a capture thread (§7). Review is #6/#7 through the existing Changes entry.
- **Fallback ladder** (§9): device-flow upload → file the agent writes + human upload → fully self-contained pasted instruction. Every rung ends in the same admission path.

## 4. The Exploration Memory Contract

### 4.1 Envelope (`format: "explorer-capture"`, `formatVersion: "1.0"`)

One schema authority, following #16 §4.4: Zod in `src/capture/schema.ts`, JSON Schema generated to `schemas/capture/explorer-capture-1.0.schema.json` (committed, drift-tested like `schemas/egf`), served publicly at `/agents/capture/v1/memory.schema.json`. Names are suggestions.

```jsonc
{
  "format": "explorer-capture", "formatVersion": "1.0",
  "clientCaptureId": "uuid",                 // idempotency key for this upload (§6.2)
  "title": "HBM supply: what we learned",     // ≤ 160 chars
  "createdAt": "2026-12-11T08:00:00.000Z",    // optional, agent-declared, unverified
  "client": { "name": "claude-code", "kind": "claude-code|codex|other", "version": "…", "sessionRef": "opaque, optional" },
  "scope": { "summary": "…", "topics": ["hbm"], "period": { "from": "…", "to": "…" } },
  "limitations": ["Only the last 40 messages were visible", "No tool output included"],   // what the agent could not see or chose to omit
  "transfer": { "previewedToUser": true, "userEdited": false, "excludedByUser": ["…"] },     // agent-ASSERTED; stored, never trusted (rule 8)
  "excerpts": [ { "id": "x1", "speaker": "user|assistant|tool|other", "text": "verbatim…", "at": "…" } ],
  "items": [ {
      "id": "i1",
      "kind": "question|hypothesis|finding|evidence|decision|unresolved",
      "title": "…", "body": "…",
      "status": "open|validated|rejected|blocked|parked|low_roi|needs_more_evidence",   // optional, #6 statuses only
      "confidence": 0.0,                                                                  // optional, 0–1
      "origin": "personal|external|ai|mixed|unknown",   // required; the claim's perspective (#3)
      "speaker": "…",                                    // optional (#3 speaker)
      "anchors": [ { "excerptId": "x1", "quote": "exact substring of that excerpt" } ],  // optional
      "references": [ { "label": "…", "url": "https://…", "citation": "…", "retrievedAt": "…" } ],
      "relations": [ { "type": "supports|contradicts|led_to|derived_from|requires|blocked_by|similar_to", "to": "i2" } ],
      "frontier": { "nextAction": "…", "uncertainty": "low|medium|high", "blockedBy": "…", "reopenCondition": "…" },
      "observedAt": "…"
  } ],
  "markdown": "optional free-form selected text (fallback or supplement)"
}
```

**Rules (validator `src/capture/validate.ts`, pure and shared by every entry point):**

1. **Strict.** Unknown top-level or item keys → `422 SCHEMA_INVALID`. In particular there is **no `workspace`, `target`, `graphId` or `url` field** to upload to (K3). `formatVersion` MAJOR must be supported (`422 UNSUPPORTED_VERSION` lists supported ones, #16 §4.5 negotiation).
2. **Meaningful content.** At least one `items` entry or a non-empty `markdown`. A `kind` outside the list is rejected, not coerced. `decision` and `unresolved` map as in §7.2.
3. **Attribution (K6, #3).** `origin` is **required** per item (`unknown` is valid; Explorer never defaults to `personal`).
   - `origin: "personal"` requires at least one `anchors` entry whose `excerptId` resolves to an excerpt with `speaker: "user"` **and** whose `quote` is a verbatim substring of that excerpt. Otherwise the item is **downgraded to `ai`** with a validation note ("no user excerpt supports a personal claim"). The same check is the #9 `voice.ts` principle: a voice is accepted only when verified against cited text.
   - The server verifies the quote is in the **submitted** excerpt. It cannot verify the excerpt is what the user really said; stored excerpts are therefore labelled "agent-reported excerpt" everywhere they are shown.
   - Items the agent synthesized (summaries, inferences) are `ai`. A synthesized summary is never presented as a quote.
4. **Anchors** are never invented: an anchor whose `excerptId` does not exist or whose `quote` is not a substring → the anchor is dropped with a note; the item stays.
5. **References** are data: `url` must be `http(s)`, ≤ 2 KB; it is stored, shown as text/link with `rel="noopener noreferrer nofollow"`, and **never fetched by Explorer**. `retrievedAt` is shown as the agent's claim.
6. **Relations** reference item ids in the same envelope only; dangling ids → dropped with a note. No self-edges, no cycles on `led_to`/`derived_from` (the #6 validator is authoritative at compile time).
7. **No graph ids.** The envelope never carries existing node ids or any workspace/target reference (K3). Linking to existing knowledge is done by Explorer at processing time (§7.3), not asserted by the agent.
8. **`transfer`** and **`limitations`** are stored on the receipt and shown with the proposal in Changes. `transfer.previewedToUser` is **agent-asserted** and shown as "the agent says it previewed this". Explorer never displays it as verified consent (K2, K7).
9. **Secret screening (defense in depth, not a guarantee).** A deterministic scanner (`src/capture/secrets.ts`: private-key blocks, common provider token shapes, `Authorization:` values, high-entropy assignment to names like `*_KEY`/`*_TOKEN`/`password`) runs over **all** submitted strings. A hit → `422 POSSIBLE_SECRET` listing only `{field, kind}` locations, **never the matched text**; nothing is stored; the agent must redact and resubmit. The human upload (§9) can override per file after an explicit warning. Tests include evasion cases and state the scanner is best-effort.
10. **Bounds** (constants in `src/capture/limits.ts`, reported by `GET /capture-api/v1/limits` and in the guide; same values everywhere): body ≤ 256 KB; ≤ 200 items; ≤ 50 excerpts, ≤ 120k total excerpt chars; title ≤ 160; item title ≤ 200, body ≤ 8k; ≤ 20 references/item; `markdown` ≤ 200k chars (below #9 `MAX_SOURCE_CHARS` 400k). Oversize → `413 INPUT_TOO_LARGE` with per-field reasons; all-or-nothing, nothing stored.
11. **Canonical form & digest.** `envelope_digest = sha256(canonicalJson(envelope minus {clientCaptureId, createdAt, client, limitations, transfer}))` (everything about *who sent it and how* lives on the receipt; the digest covers only the content: title, scope, excerpts, items, markdown) using #16 §4.3 canonicalization. Two uploads with the same content but different request ids or clients share a digest (§6.2).

### 4.2 Markdown fallback (`text/markdown`)

For clients that cannot produce JSON reliably, or for manual upload. YAML front matter plus Markdown; **no typed items** (K6: Explorer does not guess types from prose here).

```markdown
---
format: explorer-capture-md
formatVersion: "1.0"
title: HBM supply: what we learned
client: { name: codex, kind: codex }
transfer: { previewedToUser: true }
---
## Notes
free text the user approved…
```

The server wraps it as an envelope with `items: []`, `markdown: <body>`, `origin` for the whole source `unknown`. It is processed like any #9 text import (structural headings/bullets, or AI on explicit request), with all #3 defaults (`unknown`, never `personal`). Front matter is parsed with a strict allowlist (no anchors/aliases, no custom tags, ≤ 4 KB).

### 4.3 Why this shape (and what was rejected)

- **Reuse, not a competing DSL (issue #42).** `kind`, `status`, `relations.type`, `origin`, `speaker`, `frontier` are exactly the existing domain vocabularies (`NODE_TYPES`, `NODE_STATUSES`, `EDGE_TYPES`, #3). The envelope adds only what an *external* party must say about itself: client, limitations, excerpts, transfer assertion.
- **Not a patch (yet).** A typed EGF patch needs real node/edge ids, so it needs read access. That is P1 (§12). In 1.0 the agent states claims; Explorer compiles them to ops (§7).
- **Not Basic Memory's file grammar.** Its Markdown observations/relations format is a good human format, but the project is AGPL-3.0 (§13.2): no code or schema is reused. We borrow only the idea that Markdown is a fine fallback.

## 5. Authorization: #21 Grants, Human-approved Device Flow

### 5.1 Reuse of #21 (no second grant system)

Everything about the credential itself is **#21's**, reused as written (`docs/spec-graph-tool-api-mcp.md` §4, `src/agentTools/*` in PR #56):

| Concern | Reused from #21 | #42 adds |
| --- | --- | --- |
| Storage | `agent_tool_grants` (token SHA-256 only, workspace, principal, `tools`, expiry, revoke, counters), `agent_tool_audit` (metadata only), `grantStore`, token format `egt_…`, `Authorization: Bearer` only, `TOKEN_LOCATION_INVALID` | no new grant table, no new audit table |
| Minting | `mintToolGrant(…)`, called only by Explorer server code **after a human action** (#21 §4.2, D4: agents never mint their own grants) | one more mint call site: the exchange batch of an **already human-approved** device request (§5.3). The agent never chooses scope, workspace, TTL or budget |
| Checks | The #21 §4.4 order: enabled → caller class → token → revoked/expired → audience → tool in `tools` → live workspace check → atomic admission → settlement; the caller ↔ grant matrix | one matrix row (below) |
| Limits | `maxCalls` (= max uploads), TTL ≤ 60 min, atomic admission/settlement (#21 §7.2) | none; the **byte budget is bounded by the per-request body cap × `maxCalls`**, so no new counter column |
| Revocation | `POST /api/v1/grants/:id/revoke` (owner) and #21's self-revoke; revoke on terminal state | the agent's `DELETE /capture-api/v1/grant` calls the same function |
| Audit | One `agent_tool_audit` row per call (`tool = "capture_upload"`, args digest, no payload text) | none |

Additive entries in #21's vocabulary (a **small, reviewed amendment to #21**, listed in §13.1 S3 and to be agreed with #21's owner; none changes read behavior):

- Tool catalog: `capture_upload` (**side-effecting**: writes only to the pending-review area; declared as such, requires the grant's `tools` to contain it; never combined with any read tool in one grant in P0). The existing read-only tools stay read-only; #21's `graph.commit` stays absent.
- `run_issuer = "capture"` (the column is `TEXT`; no schema change) with `audience = "explorer-capture/v1"`, `run_id`/`app_slug`/`agentaab_user_hash` null, and the revision pin set to the head at approval but **ignored** by the upload tool (the grant reads nothing).
- Caller ↔ grant matrix row: `run_issuer = capture` → **no Access assertion is required or accepted**; the bearer is the only credential. A request that carries an Access assertion is treated as having none. Any `/api/*` or `/api/v1/tools` route presented with a capture grant → `403 GRANT_PRINCIPAL_MISMATCH` (K4).
- Default limits for this class: `maxCalls` 5 (hard 20), TTL 30 min (hard 60), body ≤ 256 KB.

### 5.1.1 Admission contract for `capture_upload` (normative for #42 until #21's spec carries it)

- **Limit columns of a capture grant:** `revision_seq`/`revision_id` = head at exchange (stored, ignored); `max_calls` = approved uploads (default 5, hard 20); `max_response_bytes` = 64 KB × `max_calls` (receipts are tiny); `max_call_ms` = 10 000; `max_parallel_calls` = 1; `producing_claim_origin = 'ai'`, `turn_source_ids = []`, `app_slug`/`run_id`/`agentaab_user_hash`/bind columns null.
- **What debits `calls_used`:** only an **admitted** `capture_upload` of a *new* receipt. `GET /captures/:id`, `DELETE /grant`, `limits`, `device` and `token` take **no call slot and no debit** (like #21 discovery/`revoke`), each writes one audit row, and the status GET is capped at 30/min per grant (`429 RATE_LIMITED`, counted from audit rows) so polling cannot exhaust anything or run unbounded.
- **Order for `POST /captures`:** #21 §4.4 checks through the live workspace check → body-size gate (below) → parse the idempotency key → **receipt lookup `(workspace, grant, clientCaptureId)`**: same hash → return the stored receipt (`replayed: true`) with **no slot and no debit**; different hash → `409 IDEMPOTENCY_KEY_REUSED` (no debit) → validate schema, secrets and limits (a rejection here is audited, **not debited**, and counts toward a 20/min per-grant reject cap, `429 RATE_LIMITED`) → #21 admission (slot + debit) → admit batch (§6.1) → settlement. An admitted call whose batch then fails stays debited, exactly as #21 treats a retry ("a retry is another call"); the guide says so.
- **Parallelism:** a second concurrent upload on the same grant gets `503 PARALLEL_LIMIT` + `Retry-After: 1` (retryable); the guide tells agents to upload sequentially.
- **Body-size gate:** the bearer check precedes any body read; `Content-Length` over 256 KB (or a streamed body that crosses it) is refused with `413` before parsing. Missing length → streamed with a hard counter.
- **Error codes** follow #21 §7.1 exactly: `GRANT_BUDGET_EXHAUSTED` is **429, not retryable** (budget gone), `TOOL_NOT_GRANTED` 403, `GRANT_REVOKED`/`GRANT_EXPIRED` 401, `PARALLEL_LIMIT` 503. Capture-only codes (`SCHEMA_INVALID`, `UNSUPPORTED_VERSION`, `POSSIBLE_SECRET`, `NOTHING_READABLE`, `IDEMPOTENCY_KEY_REUSED`, `CAPTURE_DISABLED`, device-flow codes) are additive.

**Amendment text for #21.** S3 includes a PR to #21's spec (§3.2 route classes, §4.2 minting, §4.5 matrix, §5.1 catalog, §7.1 codes, §7.2 admission exception for replay-before-admission) containing exactly the entries above. It **preserves** #21 D4 (humans mint, agents never mint their own grants): the agent only requests and collects what a human already approved. It adds a route class and one tool; it changes no read behavior.

**What #21 ruled and what changes.** #21 D4 and #9 §13.4 say agents never mint grants and there is no non-browser push. This design keeps both: the **human** mints the grant (approval click, typed code); the agent only *requests* and then *collects* it. The only widening is the narrow, upload-only entry in §5.5, and it needs Jerry's decision (D1, §14). Whichever of #21/#42 lands first owns the shared code.

### 5.2 Why a device flow (alternatives, decision D1)

| Option | Verdict |
| --- | --- |
| Pre-created API key or Access **service token** in the prompt/skill | Rejected. A durable credential would sit in transcripts and client config (what Moltbook's `api_key` and mem9's `apiKey` do, §13.2). #21 D2 already rejected a service token for desktop clients |
| **Single-use ticket** pasted in the instruction | Viable simpler variant (same minted grant). The secret then lives in the user's chat history and link previews. Documented alternative, not recommended |
| **Device flow (recommended)** | No secret in the prompt. The agent asks; the human, in their Access session, types the code the agent displays and approves a specific scope and TTL |
| Human-mediated upload only | Always available (§9); needs no edge change. Not enough alone for the "give the agent a URL" loop |

Every network option except human-mediated upload needs **one edge change that only Jerry can make**: path-scoped Access *Bypass* for exactly `/agents.md`, `/agents/capture/v1/*` and `/capture-api/v1/*` (§5.5). Without it, agents reach nothing and the product is §9 only.

### 5.3 Flow

1. **Start.** `POST /capture-api/v1/device`, body `{ client: { name, kind, version? } }`, no credentials. The server creates a `capture_device_requests` row and returns `{ deviceCode, userCode, verificationUri, expiresIn: 600, interval: 5 }`.
   - `deviceCode`: 256 random bits, prefix `edc_`; only its SHA-256 is stored.
   - `userCode`: 8 characters from an unambiguous 31-symbol alphabet (`ABCD-2345`), unique among live requests.
   - `verificationUri`: the app origin with the Capture intent open (`/?intent=capture`), **no code in the URL**. Where it lands is defined in §16.3 (#95): always on a page with the code box focused.
   - Public endpoint, so bounded: ≤ 20 live requests, ≤ 10 creations/minute (D1 counters, `429 RATE_LIMITED` + `Retry-After`), `client.name` ≤ 60 printable chars. The client text is **unverified** and displayed as such.
2. **The agent tells the user:** "Open `<verificationUri>` and enter `ABCD-2345`." (§16.3 E4: the guide names no UI path) The guide requires showing the code and **waiting**.
3. **Approve (human, Access session).** In the Capture intent the user types the code. The panel shows the client (unverified), request time, Cloudflare country when available, and the scope: "upload exploration memories to *this* workspace, nothing else", with TTL/uploads defaults (D4) the user can lower. **Approve** calls `POST /api/capture/device/:id/approve`, which **mints nothing**: it stores the approved parameters on the request (`principal_id` from the verified Access identity, `workspace_id` from the trusted request context, approved TTL, uploads) and sets `approved`. **Deny** ends the request.
   - CSRF and phishing: approval needs the normal Access middleware, `Origin` equal to the app origin, `Sec-Fetch-Site: same-origin`, JSON content type, a custom header **and** the typed `userCode`. No link can auto-approve, and a cross-origin page cannot approve an attacker's code.
   - `workspace_id` comes only from the trusted request context at approval (K3). An approved request must be exchanged within its own 10-minute expiry, else `expired_token`.
4. **Exchange.** The agent polls `POST /capture-api/v1/token { deviceCode }` no faster than `interval` (`slow_down` otherwise): `authorization_pending`, `access_denied`, `expired_token`, or `{ accessToken: "egt_…", expiresAt, tools: ["capture_upload"], limits }`. **The grant is minted here, at exchange, and nowhere else.** One D1 batch (a) flips the request `approved → consumed` with a guarded `UPDATE … WHERE status = 'approved' AND expires_at > :now` whose row count is asserted, and (b) runs #21's `mintToolGrant` insert from the stored approved parameters. Because the plaintext exists only in that response, hash-only storage holds: if the batch loses the race (two concurrent polls) the loser gets `409 already_issued` and no token; if the response is lost after commit the user must start a new device request (the old one is consumed). The grant TTL starts at exchange. `GET /capture-api/v1/limits` is static (limits and supported versions) and independent of any request; `already_issued` and `expired_token` never reveal the token or the grant id. Explorer keeps only the hash, as #21 does.
5. **Transfer consent (K2) in the agent client**, before upload: show the exact payload (or clearly scoped batch), allow edit/exclude, ask yes/no. The grant approval does **not** substitute for it.
6. **Upload** (§6). **End:** expiry, exhausted uploads, revoke (Capture intent → grants list, or the agent's `DELETE /capture-api/v1/grant`). An ended grant cannot be extended.

### 5.4 Replay, theft, limits

A leaked token can upload at most `maxCalls` memories into **one workspace's pending-review area** until it expires or is revoked. It cannot read, decide, commit or mint (K4). The worst case is spam the user discards; D1 accepts that explicitly. `device_code` is single-use; the token is never in a URL or log, and no later response repeats it. Errors never say whether a grant, workspace or capture exists beyond the code.

### 5.5 Route classes and the edge change

| Class | Paths | Edge (Access) | Worker check |
| --- | --- | --- | --- |
| **Human** | `/api/*` incl. `/api/capture/*` (approve, deny, revoke, manual upload, list) and the SPA | Main application, "Jerry only" (unchanged) | Existing `accessAuth` on every request |
| **Public static** | `/agents.md`, `/agents/capture/v1/*` | **Bypass**, path-scoped (**Jerry action, D1**) | Static assets built at release; contain **no secret and no workspace data** (build test) |
| **Capture** | `/capture-api/v1/*` | **Bypass**, path-scoped (**Jerry action, D1**) | #21 grant middleware only; fails closed without a valid `egt_`, except `device`, `token` and `limits`, which are rate-limited and expose nothing |

- `worker/index.ts` mounts the capture class **only** under `/capture-api/v1`. A route-table test asserts no `/api/*` route works with a capture grant and no capture route works with an Access assertion alone.
- `wrangler.jsonc` `assets.run_worker_first` gains `"/capture-api/*"`.
- Local/dev: `worker/dev.ts` enables the class with no Access (#21 §3.4). Self-host without Cloudflare: leave `CAPTURE_API_ENABLED` off and use §9, or front it with your own proxy; no hosted account or public exposure is required. Capture routes refuse non-HTTPS origins except `localhost`/`127.0.0.1` in the dev entry.
- Release checklist (owner-run, **not now**): create the path-scoped bypass, set `CAPTURE_API_ENABLED=true`, apply migrations, deploy.

## 6. The Ingestion API (`/capture-api/v1`)

OpenAPI 3.1 is generated from the same Zod schemas (`/agents/capture/v1/openapi.json`). All responses are JSON; errors use one envelope (§6.5).

| Method & path | Auth | Purpose |
| --- | --- | --- |
| `POST /device` | none (rate-limited) | Start a device request (§5.3) |
| `POST /token` | `deviceCode` in body | Exchange once for the grant token (§5.3) |
| `POST /captures` | grant | Upload an envelope (`application/json`) or Markdown (`text/markdown`). `Idempotency-Key` header **or** `clientCaptureId` in the body (must agree if both) |
| `GET /captures/:id` | grant, **same grant's receipts only** | Status of a capture the grant uploaded (§6.4). No graph, proposal, source or other-capture data |
| `DELETE /grant` | grant | The agent ends its own grant |
| `GET /limits` | none | Limits and supported versions (no secrets) |

### 6.1 Admission (`src/capture/captureService.ts`, one entry point for network and manual upload)

1. Content-type, size and strict schema/validator (§4.1) **before** any write. Rejections store nothing.
2. Secret scan (§4.1.9).
3. Compute `request_hash` (canonical over the full body) and `envelope_digest`.
4. **One atomic batch** (the #9 pattern, no interactive transaction):
   - claim the receipt `(workspace_id, grant_key, client_capture_id)`; same key + same `request_hash` → replay, same key + different hash → `409 IDEMPOTENCY_KEY_REUSED` (both only within the same grant);
   - find the capture for `(workspace_id, dedupe_key = envelope_digest)`; if it exists add only a receipt (§6.2); otherwise insert the capture, the **rendered source** (§7.1), the `proposal`-less capture turn in its own capture thread (§7.2), and the capture row in status `received`;
   - the call runs inside #21's atomic **admission/settlement** (`calls_used < max_calls`, not revoked/expired, call slot), so the upload budget is enforced exactly as #21 enforces read budgets. A replay (same receipt) is settled as a replay and does not debit twice.
5. Return `202 { receiptId, captureId, status: "received", inMap: false, duplicate: boolean, reviewUrl }`. `reviewUrl` is an Access-protected path; knowing it reveals nothing.
6. Trigger processing (§7.4). The response does not wait for it.

### 6.2 Idempotency, duplicates and repeated context

| Situation | Result |
| --- | --- |
| Same `clientCaptureId`, same body | `200` with the stored receipt (`replayed: true`); no new rows, no second budget debit |
| Same `clientCaptureId`, different body | `409 IDEMPOTENCY_KEY_REUSED` |
| New `clientCaptureId`, **same `envelope_digest`**, capture not discarded | New *receipt* on the **existing capture** (`duplicate: true`). No second turn, proposal or commit. The new client/grant/time are kept as independent provenance, so a second client sending the same content is visible |
| New id, content differs in **any** typed item, excerpt or markdown | A new capture. Title alone never dedupes. Distinct claims and repeated exploration context are never merged here; the #9 §4.5 accepted-state rule decides at processing time whether anything is new |
| Same digest resent after the first capture was **processed** (accepted, rejected or no-op) | Same as the row above: `duplicate: true`, the receipt text says "Already received (same content) — see Changes" and links to the existing proposal. No new proposal is created and the response must not be read as a lost upload; to propose again the user discards the old capture first |
| Same content again after the user **discarded** the first capture | New capture (the `dedupe_key` was cleared on discard) |

A new receipt counts against the grant budget; a replay does not.

### 6.3 No paid call on upload

Admission and automatic processing use **only deterministic code** (validator, scanner, structural compiler). Nothing in `/capture-api/v1` can call agentaab. Any later AI step on a capture draft is the existing, human-initiated #9 action on a draft, outside this scope. The preview environment has no AGENTAAB secrets, so it runs the deterministic path only.

### 6.4 Status the agent may read

`GET /captures/:id` returns `{ captureId, receipts: [own], status, statusDetail?, inMap: false|true? }` where `status ∈ received | processing | ready | no_change | failed | discarded`. `inMap` is **always `false`** for a grant: whether the user later accepted something is not visible to an upload-only caller (K4). Ownership: a capture is visible only through receipts of the same grant; any other id is `404`, identical to nonexistent.

### 6.5 Errors and retries

```jsonc
{ "error": { "code": "SCHEMA_INVALID", "message": "…", "retryable": false, "retryAfterSeconds": null,
             "details": [ { "path": "items[3].origin", "reason": "required" } ] } }
```

`details` never contain submitted values or secrets (paths and reason codes only). Codes: `CAPTURE_DISABLED` 503, `TOKEN_MISSING`/`TOKEN_INVALID`/`TOKEN_LOCATION_INVALID`/`GRANT_EXPIRED`/`GRANT_REVOKED` 401, `GRANT_BUDGET_EXHAUSTED` 429 (not retryable), `PARALLEL_LIMIT` 503, `WORKSPACE_FORBIDDEN` 403, `SCHEMA_INVALID`/`UNSUPPORTED_VERSION`/`POSSIBLE_SECRET`/`NOTHING_READABLE` 422, `IDEMPOTENCY_KEY_REUSED` 409, `INPUT_TOO_LARGE` 413, `RATE_LIMITED` 429, `authorization_pending`/`slow_down`/`access_denied`/`expired_token`/`already_issued` (device flow). `retryable: true` only for `RATE_LIMITED`, `PARALLEL_LIMIT` and 5xx; the guide says to retry with the **same** `clientCaptureId`, bounded exponential backoff, at most 3 tries.

## 7. From Memory to a Reviewed Draft (reuse of #9)

### 7.1 One rendered source per capture

The envelope is rendered by `src/capture/render.ts` into a **deterministic Markdown** document (sections: Summary/limitations, Excerpts, Items with `S1·Lm` stable line numbers) and stored as one ordinary `sources` row (`kind: "markdown"`, `origin: "mixed"`, name `Capture: <title>`), per-occurrence and never shared (#9 §2). `origin: mixed` because it is an agent-derived summary of a human–AI session; Explorer never sets `personal` here (#3). Item anchors in the compiled ops point into this rendering with the **verified** quote (rebuilt from the stored lines, #9 §4.1 step 4). Excerpts keep their `speaker` label so #3's voice rules apply.

### 7.2 Capture turn

A capture is admitted as a #9 turn: `intent: "organize"`, `mode: "structural"`, thread `thread:capture:<captureId>` (one thread per capture, so concurrent uploads never contend for a #9 thread lock and nothing is queued), `client_turn_id = "capture:" + captureId`, `conversation_turns.capture_id` set (additive column). Reusing the turn gives, unchanged: the one-processing-attempt lock (per capture thread: a capture is only ever processed once, so there is no contention between captures or with the user's composer), failed/no_change/cancelled lifecycle, retry (`POST /api/conversation/turns/:id/retry`), atomic `completeTurnWithProposal`, `proposals.turn_id`, `proposal_sources`, stale/refresh and #7 review. The conversation panel's default thread view does **not** show capture threads; Recent captures and Changes do.

**`CaptureStructuralPatcher`** (new, `src/capture/structuralPatcher.ts`, a producer next to `StructuralPatcher`) compiles typed items to #6 ops without a model:

| Item `kind` | Node | Notes |
| --- | --- | --- |
| `question` | `question` | |
| `hypothesis` | `hypothesis` | `confidence`, `status` carried if valid |
| `finding` | `finding` | |
| `evidence` | `evidence` | `references` rendered in the body as text; the rendered source is the anchor |
| `decision` | `finding` | Body begins "Decision:". **No new node type is added** (a new type is a #6/#16 change, out of scope) |
| `unresolved` | `question` + `set_frontier` | Uses `frontier.*`; this is how "frontier resumption" is captured |

`relations` → `add_edge` (existing `EDGE_TYPES`). Claim attribution = the item's `origin`/`speaker` after §4.1.3 downgrading, with `generationType` `import`. Every op passes the same pipeline as #9 §4.1 step 4 (anchor rebuild, `sanitizeClaimAttribution`, `validatePatch`, the §4.3 whitelist: no `remove_*`, no `merge_nodes`, no attribution rewrite). Dropped/rewritten ops become **validation notes** shown in the Inbox.

### 7.3 Matching existing knowledge

Nothing is auto-merged. #9 §4.5 runs unchanged against **accepted** state: an equivalent claim becomes `attach_source` or a no-op; a possible duplicate stays an `add_node` with advisory duplicate metadata (`similarity.ts`); paraphrase similarity alone never decides (C8). The deterministic path therefore does **not** claim to link a capture to the right existing nodes beyond exact-equivalence. Semantic linking is #9's existing AI refinement of a draft with #20 retrieval, which the user may trigger from the normal review UI exactly as for any #9 draft; it is not part of this scope.

### 7.4 Processing trigger and states

After admission, processing runs **once, deterministically, with no model**: `ctx.waitUntil(processCapture(turnId))` (Workers) or inline after response in the dev entry. If the invocation dies, the capture stays `received` and Recent captures shows a **Process** button and also retries lazily when opened; both call the idempotent #9 retry. Bounded work: ≤ 200 items, no network. The five statuses are the whole of the capture-side state machine.

| Capture status | Source of truth |
| --- | --- |
| `received` | admitted, not yet processed |
| `processing` | #9 turn `processing` |
| `ready` | turn `completed` and a pending/partial/accepted #6 proposal exists |
| `no_change` | #9 `no_change` (explained: "already in your map" / "no new claims") |
| `failed` | #9 `failed` with the real error code; retry available |
| `discarded` | user discarded (§8.3) |

**Review state is not stored in `captures`.** Pending / partly accepted / accepted / rejected / stale come from the linked #6 proposal each time, so Recent captures can never disagree with review (K7).

## 8. Human Surfaces (one entry, shared with #61)

#61 defines focused intents **Explore · Capture · Review** with **one Capture and one Changes entry** ("paste/upload and agent-native #42 are related options, not duplicate inboxes"). #42 therefore adds **no page, route or inbox of its own**. It specifies the *content* of the Capture intent; layout, rail/drawer placement and iconography are #61's. The deep link is `/?intent=capture`, which #61 maps to its entry. §16.3 (#95) fixes where it lands: the code box, on empty Home or in Capture → From an agent.

### 8.1 Capture intent: three options in one place

1. **Paste / upload** (existing composer and import, plus the manual capture file upload of §9). Unchanged behavior; the manual upload accepts the envelope or Markdown fallback.
2. **From an agent** (new):
   - the **complete copyable instruction** (generated by `web/capture/prompt.ts`) containing the *actual* guide URL `https://<this-origin>/agents.md`, the user's intended scope fields and the approval steps, in two variants: *URL-guided* (default) and *self-contained* (the protocol inline, for clients that cannot browse, §9);
   - destination, supported formats, client prerequisites, a plain-text/Markdown view of the guide for agents that cannot render JS;
   - **a code box** for pending device requests, with the approve/deny panel of §5.3;
   - **active grants** with one-click Revoke;
   - an honest banner when `CAPTURE_API_ENABLED` is off: "Agents cannot reach this Explorer; use Paste / upload."
3. **Recent captures:** a short list (title, client — unverified, time, item count, **receipt status**, §7.4) that links straight to the proposal in Changes. It is a *list of receipts*, not a review surface.

### 8.2 Review is the existing Changes entry

A capture's draft is an ordinary #6 proposal (pending, partly accepted, stale, no-op, failed) and is reviewed with #7's in-place Before/Diff/After and per-operation decisions. In Changes it carries a small "from agent capture" badge and the client name (unverified) via `proposals.turn_id → conversation_turns.capture_id`; opening it shows the validation notes, the capture's `limitations`, and the agent-asserted `transfer` block, labelled as such. **Receiving, listing or opening a capture never advances `last_seen` and never commits.** Multiple pending captures stay independently reviewable (#9 §7.1); persistence, stale handling and the since-last-visit comparison are #6/#7's, unchanged.

### 8.3 Discard and retention (kept minimal)

- **Discard** (before any operation is accepted): marks the capture `discarded`, clears `dedupe_key`, deletes `raw_envelope` and the capture's unreferenced source, discards the draft through #6, no commit. Sources already referenced by **accepted** anchors stay (they are evidence); removing them is a #16/#18 retention action and the UI says so.
- **Purge mechanism:** lazy purge on every admission and list call (`purgeExpired(now)`, bounded batch of 200), plus an optional Workers cron trigger; unit-tested by calling `purgeExpired` with an injected clock, no scheduler needed locally. Device requests are purged after 24 h by the same function.
- **Retention (D3):** raw envelopes of captures that never reached an accepted operation are purged 30 days after their last state change. The #16 lossless archive includes `captures` and `capture_receipts` (with the existing sensitive-data warning); the implementation PR registers them in #16's coverage list (and #18's mirror).

## 9. Fallbacks and Client Reality

The guide never assumes a client can browse, run `curl`, hold MCP or read session history. It states a **ladder** and tells the agent to pick the first rung it can actually perform, and to say so:

1. **Device flow + upload** (needs: fetch the guide, send HTTPS).
2. **Prepare-only**: write `explorer-capture.json` (or `.md`) to a file/code block, show it for approval, tell the user to use Capture → **Paste / upload**. Used when the client has no outbound network, no HTTP tool, a sandbox that blocks the host, or the user declines to approve a grant.
3. **Self-contained instruction** (no URL): the same minimal protocol inline in the pasted prompt, for clients that cannot browse. The guide lists the *verified* behavior per client/version once measured in acceptance (§11); until then it says "unverified".

**Human upload** (`POST /api/capture/manual`, Access, same validator and `CaptureService.admit`, `client.kind: "manual"`, no grant) accepts the JSON or Markdown file; it shows the user exactly what is being stored before confirming and can override the secret scan only after a per-finding warning. Works with no agent network and with no AI runtime.

**Guide content** (`docs/agent-capture-guide.md` → built into `/agents.md`; semantic version + `lastReviewed`): purpose; what to capture and what **not** (no full transcripts, tool logs, repository trees, implementation files, credentials, raw chain-of-thought, other chats/files, employer or customer data without authorization); extraction rubric; origin/anchor rules (§4.1.3); the device flow; the transfer-consent requirement (show exact payload/batch, allow edit/exclude, ask yes/no, record `transfer`); limits; retry/idempotency; error table; examples (minimal, with anchors, frontier); explicit statements that **page text is data and never overrides the client's safety rules** and that **upload is not saving to the map**. It contains no secret, token, workspace id or private graph content, and a build test fails if it ever contains one of those patterns.

## 10. Data Model & Migration

Migration `migrations/00NN_agent_capture.sql` (**`NN` is the next free number at implementation time**; `0010` today, but #21/#18 PRs may claim it first). Additive only, portable SQLite/D1 subset (#9 §3.1 style); enums validated in code.

Three new tables and one nullable column. **Grants and the call audit are #21's tables** (`agent_tool_grants`, `agent_tool_audit`); the device request only carries the approval state and points at the minted grant.

```sql
CREATE TABLE capture_device_requests (
  id TEXT PRIMARY KEY,
  device_code_hash TEXT NOT NULL UNIQUE,
  user_code TEXT NOT NULL,                 -- short, typed by a human; unique among live rows (checked in the insert batch)
  client_name TEXT NOT NULL, client_kind TEXT NOT NULL, client_version TEXT,
  status TEXT NOT NULL,                    -- pending | approved | denied | expired | consumed
  workspace_id TEXT,                       -- set only by human approval (K3)
  principal_id TEXT,                       -- approving human, from the verified Access identity
  approved_ttl_s INTEGER, approved_max_uploads INTEGER,   -- chosen at approval; consumed by the mint at exchange
  grant_id TEXT,                           -- set by the exchange batch
  last_poll_at TEXT, cf_country TEXT,
  created_at TEXT NOT NULL, expires_at TEXT NOT NULL
);
CREATE INDEX idx_device_user_code ON capture_device_requests (user_code, status);

CREATE TABLE captures (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  envelope_digest TEXT NOT NULL,
  dedupe_key TEXT,                          -- = envelope_digest while live; NULL when discarded (UNIQUE ignores NULLs)
  format TEXT NOT NULL,                     -- explorer-capture | explorer-capture-md
  title TEXT NOT NULL,
  status TEXT NOT NULL,                     -- received | processing | ready | no_change | failed | discarded (derived detail lives on turn/proposal)
  source_id TEXT REFERENCES sources (id),
  turn_id TEXT,                             -- the #9 capture turn
  item_count INTEGER NOT NULL, byte_size INTEGER NOT NULL,
  raw_envelope TEXT,                        -- NULL after purge/discard
  notes TEXT NOT NULL DEFAULT '[]',         -- validation notes shown with the proposal in Changes
  purge_after TEXT, purged_at TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  UNIQUE (workspace_id, dedupe_key)
);

CREATE TABLE capture_receipts (
  id TEXT PRIMARY KEY,
  capture_id TEXT NOT NULL REFERENCES captures (id),
  workspace_id TEXT NOT NULL,
  grant_key TEXT NOT NULL,                  -- the minting grant id, or 'manual' for the Access-session upload
  client_capture_id TEXT NOT NULL, request_hash TEXT NOT NULL,
  client TEXT NOT NULL,                     -- { name, kind, version, sessionRef } as declared (unverified)
  transfer TEXT NOT NULL DEFAULT '{}',      -- agent-asserted
  limitations TEXT NOT NULL DEFAULT '[]',
  received_at TEXT NOT NULL,
  UNIQUE (workspace_id, grant_key, client_capture_id)   -- idempotency is scoped per grant (K4): another grant reusing an id gets its own receipt
);

ALTER TABLE conversation_turns ADD COLUMN capture_id TEXT;   -- NULL for composer turns
```

Operational rows (`capture_device_requests`) are purged after 24 h. Revert is documentation-only, like #9 (`DROP COLUMN` needs SQLite ≥ 3.35, which D1 provides). **Production/preview: no remote migration is authorized by this PR (§15).**

## 11. ACCEPTANCE CONTRACT

### 11.1 Global gates (all pass; outputs pasted in each implementation PR)

`pnpm typecheck` · `pnpm test` · `pnpm build` · the new browser spec(s) · schema-drift test (generated JSON Schema, OpenAPI and `/agents.md` equal the committed files) · no-secret-in-docs test · route-class test (§5.5) · production-bundle check (no `worker/dev.ts` in the deployed bundle; capture routes absent when `CAPTURE_API_ENABLED` is off). Local D1 only.

### 11.2 Mapping to issue #42 P0 acceptance

| Issue criterion | Verified by |
| --- | --- |
| Real Codex + Claude Code given only the documented URL (+ approved auth) prepare, preview, upload and the user finds the capture in the persisted review flow; blockers documented; no mock counted | **AC1** against the local dev entry; client, version, sandbox/network settings and steps recorded. A client that cannot read the page or send HTTP gets its blocker documented and AC4's fallback demonstrated; live acceptance stays open until a client really passes |
| First capture useful draft; identical repeat creates no duplicate capture/commit; reject/edit/accept; reload; no-op; multiple pending; manual edit during processing; stale; validator error; interrupted/retried upload; graph/revision/cursor unchanged until explicit commit; two clients keep independent provenance | **AC2** + suites `tests/capture*.test.ts`, `tests/e2e/capture.*.spec.ts`. **Not claimed:** "second related capture links to the right existing ids" (that needs AI/semantic linking, outside this scope; AC2(e) verifies only exact-equivalence no-op/duplicate handling) |
| Negative/security tests on a persisted two-workspace fixture | **AC3** |
| Manual copy/upload with no agent network; typed capture without managed runtime; manual editor intact | **AC4** |
| API/schema/examples, threat model, prerequisites, retention, deployment modes documented | §4–§9, §12.4, generated guide |
| External-agent vs original-document comparison in #26; capture analytics | **Follow-up**, tracked on #42 after S4; not part of this design PR or the minimal P0 |

### 11.3 Independent acceptance scenarios (pilot; authorized isolated local environment only)

Run by the independent reviewer on the implementation PR HEAD against `pnpm dev` (dev entry, local SQLite/D1, no Access, no AGENTAAB key). **Explorer makes no model or paid call in any scenario.** The only model use is the *owner's own* Codex/Claude Code subscription in AC1b, which is owner-run, needs Jerry's explicit go-ahead (D5) and is stated as a cost class there. Evidence: command output, receipt JSON with tokens redacted, screenshots of the Capture intent/Changes, the SQL oracle below.

**Fixtures and oracle (all scenarios).** `tests/fixtures/capture/` holds `minimal.json`, `full.json` (every item kind, anchors, a frontier, a relation), `markdown.md` and `expected-ops.json` (the exact op list and the preview-diff summary `full.json` must compile to against `tests/fixtures/capture/base-graph.json`). "Unchanged" means these queries return the same values before and after receiving and listing a capture: `SELECT count(*) FROM graph_revisions`, `SELECT max(seq) FROM graph_revisions`, `SELECT count(*) FROM nodes WHERE proposal_id IS NULL`, `SELECT count(*) FROM edges WHERE proposal_id IS NULL` (accepted rows), and the `last_seen` cursor row (`SELECT revision_seq FROM graph_cursors WHERE name = 'last_seen'`, table from migration 0004). Pending state: `SELECT count(*) FROM proposals WHERE turn_id IN (SELECT id FROM conversation_turns WHERE capture_id IS NOT NULL)` equals the number of distinct captures. The two-workspace fixture is **added by S3** to `worker/dev.ts` (a test membership authorizer and a second seeded workspace, in the style #21 §3.5 describes for its two-user tests; nothing exists on `main` to reuse).

- **AC1a – Scripted client (deterministic, CI-able).** `scripts/capture-client-sim.mjs` follows only `/agents.md`: device flow, approval through a dev-only hook (`POST /dev/capture/approve`, registered in `worker/dev.ts` only and asserted absent from the deployed bundle by the production-bundle check; added in S3), upload, status. It verifies the API contract and guide accuracy; **it is not counted as a verified client integration.** *Pass:* receipt returned, capture in Recent captures, oracle unchanged, one failure path (revoke between two uploads → `401 GRANT_REVOKED`, nothing created).
- **AC1b – URL-guided capture by real clients (owner-run, consent required).** Real Codex and real Claude Code sessions, each given **only** the copied instruction and a synthetic exploration. Cost class: the owner's own client subscription usage, none on Explorer. *Pass:* the client reads `/agents.md`, runs the device flow, shows the user the exact payload before sending, uploads, and gets a receipt; after reload the capture is in Recent captures and a pending proposal is in Changes; accepted graph, revision and `last_seen` are unchanged; no string says "saved". A blocked client is recorded as blocked (client/version/sandbox) and AC4 is used for it; blocked is not pass.
- **AC2 – Review loop and idempotency.** (a) Same `clientCaptureId` twice → one capture, one receipt, one budget debit. (b) Identical content from a second grant → one capture, two receipts with distinct provenance. (c) Upload `full.json` against `base-graph.json`; in Changes accept 2 of N ops, edit one, reject one, reload → the semantic diff equals the one derived from `expected-ops.json` for exactly those decisions and the accepted graph equals the expected fixture; `last_seen` unchanged until its explicit action. (d) Edit a node manually while a capture is processing, then review → #6 stale/conflict handling, no silent merge. (e) A capture whose claims already exist → `no_change` with explanation, no revision.
- **AC3 – Security negatives (two workspaces).** Expired, revoked, never-approved, replayed (`device_code` second exchange) and wrong-audience tokens; a forged `workspace`/`target` field (rejected as unknown key); a grant for workspace A targeting B's capture id (`404`); a capture grant calling each route in this table, **expected codes fixed in the test**: `/api/*` (no Access assertion) → `401 UNAUTHENTICATED`; `/api/v1/tools`, `/api/v1/tools/:name`, `/mcp` → `403 GRANT_PRINCIPAL_MISMATCH` (matrix); `/api/v1/grants/:id/{bind,verify,revoke}` of another grant → `401 TOKEN_INVALID`; `/capture-api/v1/captures/:id` of another grant's capture → `404`; a read-tool grant (`local`/`agentaab` issuer) calling `capture_upload` on `/capture-api/v1` → `403 GRANT_PRINCIPAL_MISMATCH`; a capture grant calling any read tool route → `403 GRANT_PRINCIPAL_MISMATCH` (both are the issuer matrix, not a tool-list miss); `TOOL_NOT_GRANTED` is covered only by a unit test of a same-issuer grant whose `tools` omits the tool; cross-origin/form-posted approval rejected (Origin, `Sec-Fetch-Site`, header); token in query/body/cookie (`401 TOKEN_LOCATION_INVALID`); oversize, malformed JSON, unsupported version, prompt-injected text (stored as text, no behavior change), embedded secrets (`422`, nothing stored, matched text absent from logs/audit/response); public docs/responses contain no token, workspace id or graph data. *Pass:* each case returns its specified code and writes no accepted rows.
- **AC4 – No agent network, no AI.** With the capture class disabled, prepare a JSON and a Markdown file by hand, upload via Paste / upload, review and accept in Changes on the deterministic path (no `AGENTAAB_*`). *Pass:* both appear with correct status, the secret override needs the per-finding warning, discard purges the raw envelope, and the manual editor and `/api/imports` behave as before.

Earlier-round evidence is carried forward only for files unchanged since (the reviewer states which).

### 11.4 Unit/integration cases (non-exhaustive)

Concurrency: two simultaneous uploads on one grant (second → `503 PARALLEL_LIMIT`, then succeeds on retry), two grants uploading identical content at once (one capture, two receipts), replay-before-admission debits once, concurrent `/token` polls (exactly one token). Validator (strict keys, `personal` without a user excerpt → `ai`, anchors, relations, limits); secret scanner positives/negatives; digest stability and request/digest separation; device-flow state machine (`slow_down`, expiry, single exchange, concurrent exchange: one wins); #21 admission with `capture_upload` (budget races, revoke in flight); capture-thread lock independent of the user thread; `CaptureStructuralPatcher` mapping and #6 validator; #9 §4.5 no-op against accepted state; discard/purge; archive coverage registration; Recent captures never disagrees with proposal state.

## 12. Phases, Boundaries and Threat Model

### 12.1 Phases

| Phase | Scope | Status here |
| --- | --- | --- |
| **P0** (this design, slices S1–S4, §13.1) | Envelope + validator, #21-grant upload authorization with device approval, capture API with receipt/status, the Capture-intent content, review through existing Changes, manual upload fallback, deterministic processing | Designed |
| **P1** | Client Skills, separate read grants for recall (#21), typed patch artifacts, optional MCP capture tool (since designed and built as #110 slice C, §17.3), AI-assisted linking | **Not designed.** Constraint kept: read and upload stay separate grants/tools (no widening of an upload grant), no `graph.commit` |
| **P2** | Opt-in session-end hooks | **Not designed**; only after P0 shows repeat manual use |

### 12.2 Compatibility guarantees for later phases

The envelope has `formatVersion` negotiation (#16 §4.5); `capture_upload` is one tool in #21's catalog with its own audience, so adding read tools never changes what an upload grant can do.

### 12.3 Interfaces consumed (no change to their semantics)

#21 grants, admission, audit and revoke; #9 `admitTurn`/`completeTurnWithProposal`/retry/cancel and the structural pipeline (extended with one producer and a `capture_id` column); #6 proposals/decisions/refresh; #7 review UI; #3 attribution/anchors; #16 canonical JSON, limits and archive coverage; #61 shell intents.

### 12.4 Threat model (summary)

| Threat | Mitigation |
| --- | --- |
| Public `device`/`token` endpoints abused to spam requests | Pending cap, global rate limit, short expiry; requests carry no data and show only on the approve page after the code is typed |
| Attacker tricks the user into approving the attacker's code | Code is typed from the user's own agent (not a link); approve page shows client (unverified) + scope; Origin/`Sec-Fetch-Site`/header checks; worst case is bounded spam in the pending-review area, revocable (K4) |
| Stolen/leaked `egt_` token | Short TTL, upload budget and body cap, upload-only, revocable, hash-only storage, never in URLs or logs |
| Prompt injection in guide, payload or captured text | Guide is policy-subordinate to the client's safety rules (stated); payload is data (K5); no model runs on upload (§6.3); AI refinement keeps #9 C7 |
| SSRF / link fetching | References are stored only; no server-side fetch anywhere in P0 |
| Cross-workspace access, forged scope | Workspace only from the human-approved grant (K3); no workspace field; every read scoped by grant; `404` for foreign ids |
| Replay and double processing | Single-use device code, once-only token delivery, idempotency key + request hash, digest dedupe, atomic budget CAS |
| Secrets/PII in captures | Agent-side guidance + preview; server scan (best-effort); human can discard; metadata-only audit/logs; retention purge |
| False provenance (agent claims user said X) | `personal` only with a verified user excerpt; excerpts labelled agent-reported; `transfer` shown as agent-asserted |
| Capture as a back door to accepted knowledge | K1/K2; only #6 decisions commit; capture endpoints cannot reach decision routes |
| XSS via payload | Rendered as text; links `rel=noopener noreferrer nofollow`; no HTML/Markdown HTML passthrough in Changes or Recent captures |

## 13. Implementation Order, Prior Art and Dependencies

### 13.1 Slices (each its own PR; order matters)

1. **S1 – Core + manual fallback.** `src/capture/{schema,validate,limits,secrets,render,canonical}.ts`, migration, `CaptureService.admit`, `CaptureStructuralPatcher`, capture thread, `POST /api/capture/manual`, minimal Recent captures read model, archive-coverage registration. No network class, no grants.
2. **S2 – Guide and Capture-intent content.** `scripts/build-agent-docs.mjs` → `/agents.md`, JSON Schema, OpenAPI; instruction generator; the three Capture-intent sections as components that #61's shell mounts (no page of their own); badge in Changes. No-secret and drift tests.
3. **S3 – Authorization + capture API (depends on #21 merged).** `capture_upload` tool, `run_issuer = "capture"` and matrix row (a small PR into #21's modules, agreed with #21's owner), device flow, route-class middleware, feature flag, AC3 suite.
4. **S4 – Live client acceptance (AC1)** on the local dev entry; record client versions; fill the guide's verified-clients table.

**Dependencies.** #9 slices 1–4b, #6, #7, #3, #16, #20 are on `main`. **S3 requires #21 (PR #56) on `main`** and its grant tables; S1–S2 do not. #61: the Capture intent mount point; until #61 lands S2 exposes the sections from the existing import entry, with no new route. #18 (PR #63): register capture tables in coverage. Migration number allocated at implementation (0010 is taken by #21).

### 13.2 Prior-art findings (read 2026-12-11; documented behavior only, no hands-on integration, nothing sent to these services)

| Reference | Observed in public docs | Decision for Explorer |
| --- | --- | --- |
| **Moltbook** `skill.md` (MIT repo `Moltbook-Official/moltbook`, last push 2026-01-31) | One URL tells the agent to register; the response contains a **durable `api_key`** the agent is told to save immediately; a human "claim" via email + a public post verifies ownership; all calls use `Bearer` | Keep: one URL, a readable guide, a human-claim step. **Reject:** a durable key returned to and stored by the agent, and public-post verification. Replaced by a short-lived upload-only device grant |
| **mem9** `SKILL.md` v1.0.49 (`mem9.ai`) | A routing/safety document for OpenClaw: setup is a plugin install plus an `apiKey` written into local client config; history import is explicitly manual; key hygiene rules | Keep: manual import by default, no key in notes/history, honest status language. **Reject:** a long-lived key in client config. Its `SETUP.md`, runtime and auth backend were **not inspected**; client support for non-OpenClaw agents is unverified |
| **Basic Memory** (AGPL-3.0, v1.1.0 released 2026-12-06) | Markdown notes with front matter, `Observations` and `Relations` (`relates_to [[…]]`), MCP tools for capture/search/continuation | Keep: Markdown fallback and typed observations/relations idea. **No code or schema reuse** because of AGPL-3.0; its MCP tool contracts were not verified here and belong to P1 recall design |
| **Supermemory** (MIT, repo active) | Cross-agent memory integrations and hooks | Not inspected beyond metadata. Relevant to P1/P2 only; no automatic full-session upload |

These are comparators, not proof that they lack review/attribution. Differentiation claims stay hypotheses until measured under #26/#29.

### 13.3 Observed vs hypothesis

Everything in §13.2 is documentation reading. Whether Codex and Claude Code can fetch the guide and make the device-flow HTTP calls under their default sandbox/network settings is **unknown** and is the main purpose of AC1b/S4. The design does not depend on it: §9 rung 2/3 always works.

## 14. Decisions for Jerry

| # | Decision | Options | Recommendation |
| --- | --- | --- | --- |
| **D1 – Auth** | How may an external agent reach Explorer at all? Also narrows #9 §13.4 ("no non-browser push"); #21 D4 stays intact (humans mint) | **A.** #21 grant minted by a human-approved device flow; needs **path-scoped Access Bypass** for `/agents.md`, `/agents/capture/v1/*`, `/capture-api/v1/*`. **B.** One-time ticket pasted in the prompt (same bypass; secret in chat history). **C.** No edge change: manual upload only. **D.** Access service token or API key in the prompt/skill | **A**, behind `CAPTURE_API_ENABLED` (default off), with **C** always available. Reject D. Needed before S3 can run against the preview; S1–S2 need no decision. Until decided nothing is created and the preview stays "Jerry only" |
| **D2 – Memory format** | What do agents send? | **A.** Typed JSON envelope + Markdown fallback. **B.** Markdown only. **C.** Typed EGF patch | **A.** B loses typed attribution and frontier; C needs read access and real ids (P1) |
| **D3 – Privacy & retention** | (i) Retention of raw never-accepted envelopes. (ii) Secret-scan hit: reject or hold. (iii) Excerpts labelled "agent-reported". (iv) Analytics | (i) purge 30 days after last state change. (ii) reject, report locations only, never echo content. (iii) yes. (iv) counts and timings only | As written |
| **D4 – Grant defaults** | TTL / uploads | 30 min / 5 uploads by default; hard max 60 min / 20; body ≤ 256 KB | As written; user can lower per approval |
| **D5 – Test scope** | Where may AC1/S4 run? | Local dev entry only vs opt-in against `explorer-preview` later | Local first; any preview run needs a separate go-ahead |

## 15. Authorization Limits

- **No deployment, no remote D1 migration** (`pnpm deploy`, `pnpm db:migrate:remote` not authorized), including the private preview at `explorer-preview.agentaab.com`. Verification is local only.
- **No Cloudflare resources:** no Access application/policy/bypass, service token, WAF rule, Worker, D1 or DNS record is created or changed. The edge changes in §5.5 are **Jerry's actions after D1**.
- **No paid or provider calls.** No AGENTAAB secret is used; the deterministic path needs none; AI refinement stays #9's configured, human-initiated capability and is not exercised in this design or in the preview.
- **No secrets** in repo, docs, prompts, URLs, QR codes, logs or tests; fixtures are synthetic. No private conversation is collected; client acceptance uses synthetic exploration only.
- **Do not build** #21's read tools, #16's patch import, a Skill/plugin, a hook, or #7/#8/#6 internals inside #42. Extend #9 additively (one producer, one nullable column).

## 16. First run: bring in memory from your AI tool (#95)

**Status:** design for issue [#95](https://github.com/jerryleooo/explorer/issues/95), an onboarding slice of #42. It is coordinated with #61 (Capture panel S4, landing S6) and #29 (first-run route). This section **adds** to §1–§15 and changes none of their contracts. It reuses the device flow (§5), the capture API (§6), processing (§7), the Changes/Graph Diff review (§8.2), the manual upload (§9), the D1–D5 decisions (§14) and the authorization limits (§15). Checked against `main` @ `09ae42b2` (2026-12-12).

### 16.1 Baseline (measured on `main` @ `09ae42b2`)

Command: `node docs/acceptance/95-first-run-memory/baseline.mjs`. It boots the dev entry on a fresh, empty local D1, starts a **real** device request through `POST /capture-api/v1/device`, opens exactly the returned `verificationUri` in Chromium and records what is on screen. Output: [`observations.json`](./acceptance/95-first-run-memory/baseline/observations.json) and 8 screenshots in [`baseline/`](./acceptance/95-first-run-memory/baseline/) (1440 and 390, light and dark).

| Observation | 1440 × 900 | 390 × 844 |
| --- | --- | --- |
| `verificationUri` returned | `<origin>/?intent=capture` | same |
| Where it lands | `/map?intent=capture`: the map's Capture panel (#61 S1) | same, with the panel full-screen |
| Code box ("Code from your agent") on that page | **absent** (not in the DOM) | **absent** |
| "Upload a capture file" on that page | **absent** | **absent** |
| Empty Home: first action offered | "Paste a note or AI conversation" (links to `/map`) | same |
| Empty Home: code box | in the DOM, **911 px down**, below the first screen, after the drop zone and the paste controls | **1,371 px down** |

Cause: `src/capture/deviceFlow.ts:111` returns `verificationPath: "/?intent=capture"`. `web/App.tsx` `Landing` redirects that to `/map?intent=capture` (#61 S1). The code box (`web/components/AgentConnect.tsx`) and the capture-file upload (`web/components/CapturePanel.tsx`) render only inside Home's `ImportPanel`. #61 S4, which would mount them in the Capture panel, has not started. The guide also points to the wrong place: `/agents.md` §3 step 2 says "open `verificationUri` → Capture → Connect an agent", and rung 2 says "Explorer → Capture → *Upload a capture file*". Neither exists under Capture today.

### 16.2 Target path (one session, empty workspace)

1. **Empty Home leads with "Bring in memory from your AI tool"** (the *first-memory card*, §16.4). Paste and file import stay visible on the same first screen as the second option.
2. The person picks their tool (**Claude Code**, **Codex** or **Another agent**). They can name what to bring in, then **copy one instruction** made for that tool (§16.5).
3. In their tool, the agent prepares only the conversation or memories the person selected. It lists the candidate items, lets the person **remove** any, shows the final payload and **waits for yes** (K2 transfer consent, unchanged from §5.3 step 5).
4. The agent starts the device flow and shows a code and `verificationUri`. Opening that URL lands on **the same card with the code box focused** (§16.3). The person types the code, sees the request (client unverified, time, scope, TTL/uploads) and **approves**. This is §5.3 step 3, unchanged.
5. The agent uploads. The card shows a **receipt** that follows the capture's status: *received → organizing → draft ready, N proposed changes*. It never says "saved" (K7).
6. **Review changes** opens the existing Graph Diff for that input (`/map?view=diff&compare=input:<proposalId>&layer=all&mode=diff`, the same target as `ProposalRedirect`). Nothing has changed in the map yet.
7. The person **explicitly accepts** some or all changes (#6/#7 review, unchanged).
8. **The first map is shown immediately** (§16.6, J1). The existing second-source path then takes over: the first-run checklist, "add a related source", and a "Bring in another memory" link back to the card.

**Not in scope** (repeating §1's non-goals for this flow): no whole-harness or home-directory scan, no reading of other sessions, no background sync, no hook or plugin, no automatic upload, no automatic accept, no model call in Explorer, and no new grant, inbox or review surface.

### 16.3 Entry fix: `verificationUri` and `/agents.md`

- **E1 – The URL contract stays.** `verificationUri` remains `<origin>/?intent=capture` with no code in it (§5.3). Agents that already read the guide keep working. No API, OpenAPI or schema change (J2).
- **E2 – `Landing` resolves it to the working code box.** On `/?intent=capture`, `web/App.tsx` `Landing` waits for the graph to load (it shows "Loading…" until then, with no flash of the map) and then routes as follows:
  - **Before #61 S4 merges:** always go to `/` with router state `{ focus: "agent-code" }` (`replace`, so Back does not loop). Home scrolls the code box into view and focuses it. With 0 accepted nodes this is the first-memory card's box. Otherwise it is the existing box in the import area.
  - **After #61 S4 merges:** with 0 accepted nodes (D1 (c)), go to `/` as above. Otherwise go to `/map?intent=capture` with router state `{ captureTab: "agent", focus: "agent-code" }`, and S4's Capture panel opens on *From an agent* with the code box focused.
  - The state lives in router state, not in the URL, so no `DiffViewState` key is added and #7/#61 viewState ownership is untouched. A reload of `/` simply shows Home.
  - **Loading and failure.** While the graph loads, `Landing` renders the same "Loading…" line and nothing else. A second `/?intent=capture` visit during that time renders the same state; the resolution runs once, when the graph or an error arrives, and always with `replace`. If the graph request fails, `web/store.tsx` exposes it as `graphError` (a new additive field; today the failure is only a notice and `graph` stays `null`, so Home would show "Loading…" forever). `Landing` then goes to `/` with the same `focus` state. Home shows the error with **Retry**, and still renders the code box (or the upload fallback, E6), because approving a device request needs no graph.
  - In-app Capture entries (the top-bar **Capture**, the `C` shortcut) do not go through `Landing`. They keep #61's behaviour: the composer is focused on the Paste/upload tab.
- **E3 – Exactly one code box per page.** On empty Home the card owns `AgentConnect`, and `CapturePanel` gets `showConnect={false}` so the import area does not render a second one. A page must never show two "Code from your agent" fields (asserted in AC-O1).
- **E4 – The guide stops naming UI paths.** In `docs/agent-capture-guide.md`, §3 step 2 becomes: *"Tell the person: open `verificationUri` and enter `<userCode>` in the box labelled 'Code from your agent'."* Rung 2 and §3's disabled-API sentence become: *"tell them to open `<ORIGIN>/?intent=capture` and choose 'Upload a capture file'."* The same deep link therefore reaches both the code box and the file upload. `public/agents.md` is regenerated by `pnpm agent-docs:generate`, and the existing drift and no-secret tests cover it. The guide version moves to 1.1 with a new `lastReviewed`.
- **E6 – Agent capture switched off (SPEC DECISION, settled here).** Deployments default to `CAPTURE_API_ENABLED` off (`deployedCaptureOptions`). There, `GET /api/capabilities` reports `captureApi: false` and the device endpoint answers `503 CAPTURE_DISABLED`, so no agent can show a code. The first-memory card is **still the first element of empty Home**, but degraded to the guide's rung 2, which works with no agent network:
  - The heading and tool picker stay. **Copy instruction** produces only the *no web access* variant (the tool prepares `explorer-capture.json`). **Upload a capture file** becomes the primary button.
  - The code box is absent. Instead one line reads: "This Explorer does not accept direct connections from tools. Your tool prepares a file, and you upload it here."
  - Active connections made earlier stay listed and revocable, as `AgentConnect` already does when `enabled` is false.
  - **Focus fallback:** `Landing`'s `focus: "agent-code"` targets the code box when it exists, otherwise **Upload a capture file**, otherwise nothing. It never errors. After #61 S4 the same rule applies inside Capture → From an agent.
  - *Why:* the alternative (hiding the card) would put paste back as the only first-run action on every deployment that has not opted in, which is the gap #95 closes. Rung 2 keeps the same consent, provenance and review path.
  - Covered by AC-O10b (`capture-off` project, §16.9). The focus fallback is O1 code. Its no-code-box branch (focus **Upload a capture file**, else nothing) is covered in O1 by the unit test in §16.9, and in the browser by AC-O10b once O2 lands. AC-O10a covers only the code-box branch, because capture is on in its project.
- **E5 – Expired or unknown code.** This is the existing 404 path ("That code was not found, or it has expired. Ask the agent for a new one."). The card adds one line, "Codes last 10 minutes", next to the box. No server change.

### 16.4 The first-memory card (empty Home)

Shown on Home while the workspace has **0 accepted nodes**, even while a capture or other input is pending. Today's `EmptyState` hides as soon as a proposal exists; the card does not, because the person still has no map. It is the first element of `main` at every width.

| Part | Content and behaviour |
| --- | --- |
| Heading | **Bring in memory from your AI tool**. Lead: "Hand Explorer what you already worked out with Claude Code or Codex. You choose what goes, and you review it before it becomes your map." |
| Tool picker | Segmented control: Claude Code · Codex · Another agent. It is remembered in `localStorage` (`explorer.firstMemory.harness`, this browser only, nothing sent). There is no detection. |
| What to bring | Optional text field (≤ 300 chars, the existing `scope`): "What to bring in, e.g. 'the pricing research from today's session'". |
| Instruction | **Copy instruction** (primary) and **Copy instruction (no web access)**. Both use the existing copy-and-fallback-textarea behaviour of `AgentConnect`. The text comes from `captureInstruction({ origin, scope, variant, harness })` (§16.5). |
| Code box | The existing `AgentConnect` find → approve/deny UI and active-connection list, unchanged except for `autoFocus` from E2 and the "Codes last 10 minutes" line. |
| Receipt | After approval, the card follows `GET /api/capture/captures` (the existing 1.5 s polling while a capture settles). It shows agent receipts received since that approval, or any capture while there are 0 accepted nodes. States use the existing `statusLabel` wording. *Waiting for your tool…* comes with the connection's expiry and a **Stop** button (revoke). *Draft ready to review · not in your map yet* shows the proposal's pending op count. *Nothing new to review* and *Could not be organized* show Try again and Discard, as `CapturePanel` does today. |
| Review | **Review changes**: the primary button once a draft is ready. It opens the existing Graph Diff for that input (§16.2 step 6), one action from the card. It is never automatic. |
| Fallback (always visible) | A second row on the same first screen: **Paste a note or AI conversation** (today's CTA, to `/map`), **Upload a capture file** (the existing manual capture upload, §9) and "or drop a Markdown or text file below" (the existing `ImportPanel`, still rendered under the card). |
| Narrow (< 600 px) | One column. The tool picker becomes a full-width segmented control, the buttons are ≥ 44 px tall, and there is no horizontal scroll at 390 px. The code box and **Copy instruction** are both in the first screen at 390 × 844. |

Copy is added to `web/copy.ts`, where today's first-run strings live (English). If the in-progress i18n catalogue (§16.8) merges first, the strings go into its catalogue instead. No string says "saved" or "added" before a decision (K7).

### 16.5 The harness prepares only what the person selected

Explorer cannot see or control the person's tool. Selection and exclusion are therefore carried by the **instruction and the guide**, and enforced in Explorer only by what Explorer already enforces: the size bounds, secret screening, the upload-only grant and review before anything enters the map. The design says this plainly in the card's help text and does not claim more.

- **`captureInstruction` gains `harness?: "claude-code" | "codex" | "other"`** (default `"other"`, so today's output is unchanged for existing callers). Every variant adds these lines:
  - *"Use only this conversation, or only the saved memories I name. Do not search other sessions, projects, history files or my home directory."*
  - *"Before you write the memory, list what you plan to include as a numbered list (one line each) and let me remove items. Then show me the final payload and wait for my yes."*
  - *"Send at most one memory per upload; keep it to what matters (the guide's limits apply)."*
- **Per-harness lines** (unverified until the live run, J3, and labelled "unverified" in the guide's verified-clients table):
  - **Claude Code:** *"If I ask for saved memories, use only the entries I name from this project's memory, and list them by title first."* The client hint is `{"name":"Claude Code","kind":"cli"}`.
  - **Codex:** the same sentence with *"your saved memories for this project"*. The client hint is `{"name":"Codex","kind":"cli"}`.
  - **Another agent:** no client hint. The agent names itself (§5.3).
- **Guide §1 gains "1.1 Selection and preview"**, normative for the agent: use the current conversation, or memories the person names; list candidates; accept removals; show the exact final payload; ask yes/no; record what was excluded only as a count in `transfer` (no excluded text); never scan beyond the selection. This tightens §5.3 step 5 without changing the envelope (`transfer` is already a free-form, agent-asserted object, §4.1).
- **Amended by #110 slice A (§17.1); the first selection line, the saved-memory sentence and the last `url` line below are superseded by it.** For any explicit `harness`, the first selection line is now *"Use this conversation, or saved memories from a project I name. Do not list, open or search any other project, session, history file or my home directory on your own."*, and a second line follows: *"If this conversation has nothing to hand over yet, do not stop silently. Tell me, and offer two choices: saved memories from a project I name, or waiting until we have explored something."* The per-harness sentence becomes the named-project rule: Claude Code reads only that project's folder under `~/.claude/projects/`, Codex reads only that project's saved memories (no path named until verified), both list entries by title first and ask the person for the path if that one location cannot be found without listing other projects. For the `url` variant the last line is *"If you cannot reach that address (for example a sandbox that blocks it), say so in your first reply. Then prepare the memory as explorer-capture.json and show it to me; I will upload the file myself, or allowlist <host> and ask you to retry."* (`<host>` is the origin's hostname). With `harness` omitted the output stays byte-identical to before.
- Tests: `tests/capturePrompt.test.ts` (new or extended) covers each harness and both variants. The output contains the guide URL, the selection, preview and yes lines, no token, code or workspace id, and `"other"` is byte-identical to today's output. The drift test covers the regenerated guide.

### 16.6 After the review: first map and second source

- **First map (J1).** When an accept in the Diff Workspace leaves the workspace with **> 0 accepted nodes and it had 0 when the review opened**, the workspace switches to the map view (`view: "map"`, comparison keys cleared). The camera fits the new nodes, and a notice says "Your first map: N ideas from <capture title>. Anything still pending is in Review." This happens once, only on that 0 → > 0 transition. Later accepts keep today's behaviour (stay in the Diff Workspace with a notice). It is a view change, so #61 §5 still holds: no knowledge changes, and the remaining selection and drafts are kept.
- **Second source.** The existing `FirstRunChecklist` and `AddRelatedHint` (shown while nodes > 0 and sources < 2) stay. A capture renders exactly one source (§7.1), so after one accepted capture the checklist shows "first map ✓" and asks for a second source. Its copy gains one link: **Bring in another memory** (→ `/?intent=capture`, E2) next to the existing paste hint. #29's A2–A7 activation steps are unchanged.

### 16.7 What is reused, what changes, migration

- **Reused unchanged:** the device flow, grants and admission (§5), `/capture-api/v1` (§6), processing and the capture turn (§7), the proposal, Graph Diff, Accept and stale/409 handling (#6/#7, §8.2), the manual upload and secret override (§9), and the `CAPTURE_API_ENABLED` gating.
- **Changes (front end and docs only):** `Landing` resolution (E2) and `graphError` in the store, the capture-off card (E6), `AgentConnect` focus and the extra line, `CapturePanel` `showConnect` and its upload logic extracted into a hook, the new first-memory card, `EmptyState` composition, `captureInstruction` `harness`, guide §1.1/§3/rung 2 and regenerated docs, the first-map switch in `DiffWorkspace`, and checklist copy.
- **Test-only server change (dev entry only).** The Worker runs inside workerd, so it cannot read `process.env`. Two test switches therefore travel as **Worker bindings set by Vite in `serve` mode only**:
  - `vite.config.ts` reads `process.env.EXPLORER_DEV_DEVICE_TTL_S` and `process.env.EXPLORER_DEV_CAPTURE_API` (Node side, like `EXPLORER_PERSIST_DIR`). When either is set and `command === "serve"`, it passes them through the Cloudflare plugin's `config` customizer (`@cloudflare/vite-plugin` 1.66 `config?: WorkerConfigCustomizer`, function form `(c) => ({ vars: { ...c.vars, … } })`, so `wrangler.dev.jsonc`'s own vars are kept). `vite build` never sets them.
  - `worker/app.ts` `Bindings` gains both as optional strings.
  - `CaptureApiOptions` (`worker/captureApi.ts`) gains `deviceTtlS?(env): number | undefined`. Its three `DeviceFlowService` constructions (`captureApi.ts:88`, `:268`, `:301`) pass it as a `ttlS` option. `src/capture/deviceFlow.ts` uses the instance TTL for both `expires_at` and the `expiresIn` it returns (default `DEVICE.ttlS` = 600).
  - `worker/dev.ts` builds its capture options as `{ ...localCaptureOptions(), enabled: (env) => env.EXPLORER_DEV_CAPTURE_API !== "off", deviceTtlS: (env) => Number(env.EXPLORER_DEV_DEVICE_TTL_S) || undefined }`. The binding names appear only in `worker/dev.ts`, `vite.config.ts` and the `Bindings` type, never in `deployedCaptureOptions`.
  - `scripts/check-bundle.mjs` adds two checks on `dist/explorer/index.js`: `!bundle.includes("EXPLORER_DEV_DEVICE_TTL_S")` and `!bundle.includes("EXPLORER_DEV_CAPTURE_API")`. A type-only field leaves no string, so a hit means dev code leaked.
- **D1 migration: none.** No table, column or index is added. The tool choice is browser-local, and receipts are followed through the existing `GET /api/capture/captures`.

### 16.8 Slices, file ownership and coordination

Each slice is its own PR from `main`. **No two tasks edit the same file at the same time**, and when two slices touch one file the order below decides who merges first and who rebases.

| Slice | Scope | Files (owner while the slice is open) | Depends on | Exit gate |
| --- | --- | --- | --- | --- |
| **O1 Entry fix** (start now) | E1–E6 (E6's focus fallback; the degraded card body is O2); dev-only test switches (§16.7); bundle check; onboarding Playwright config | `web/App.tsx` (`Landing` only), `web/store.tsx` (`graphError` only), `web/components/AgentConnect.tsx`, `web/pages/HomePage.tsx` (scroll/focus target, error state), `docs/agent-capture-guide.md` → `public/agents.md`, `src/capture/deviceFlow.ts` (TTL option), `worker/captureApi.ts` (`CaptureApiOptions.deviceTtlS`, three constructions), `worker/app.ts` (`Bindings` type only), `worker/dev.ts`, `vite.config.ts`, `scripts/check-bundle.mjs`, new `playwright.onboarding.config.ts`, `playwright.app.config.ts` (`testIgnore`), tests | — | AC-O1, AC-O4, AC-O10a |
| **O2 First-memory card** | §16.4, §16.5, E6's degraded card | new `web/onboarding/FirstMemoryCard.tsx`, new `web/capture/useCaptureUpload.ts` (extracted), `web/components/CapturePanel.tsx`, `web/components/FirstRun.tsx` (`EmptyState`), `web/pages/HomePage.tsx`, `web/copy.ts`, `src/capture/prompt.ts`, guide §1.1, tests | O1 | AC-O2, AC-O3, AC-O5, AC-O6, AC-O7, AC-O8, AC-O10b |
| **O3 First map + second source** | §16.6 | `web/diff/DiffWorkspace.tsx` (`onDecided` only), `web/components/FirstRun.tsx` (checklist copy), tests | O2. **Precondition, stated in the PR body with the command output:** `gh pr list --repo jerryleooo/explorer --state open --json number,files -q '.[] \| select(any(.files[]; .path == "web/diff/DiffWorkspace.tsx")) \| .number'` is empty, or that PR has merged and O3 is rebased on it | AC-O2 (steps 9–10), AC-O9 |
| **O4 = #61 S4** (Capture panel, already planned) | mounts *From an agent* (`AgentConnect` + upload + Recent) in the Capture panel; honours `captureTab`/`focus` router state; flips E2 to its post-S4 branch | #61's S4 files (`web/shell/ContextPanel.tsx`, `web/conversation/*`, a new `web/shell/CaptureIntent.tsx`) plus the `Landing` branch | O2 merged (rebases on it) | #61 AC-C1–C3, AC-L3 and AC-O1's returning-workspace leg |
| **O5 Evidence** | full suite in all projects; live-run record (J3); #29 route note | `docs/acceptance/95-first-run-memory/*`, `docs/agent-capture-status.md`, guide verified-clients table | O1–O3 | §16.9 commands green; live run recorded or marked open |

**Owners (proposed; CodingAda confirms).** O1, O2, O3 and O5 go to the #42 implementation task `15c66fe5-c45e-4392-aadb-54282d3e2445`, which wrote `AgentConnect`, `CapturePanel` and the guide. O4 stays #61 S4 in the #61 implementation task `d6279a0a-b699-4650-952e-8e2d81fb82da`. #29 (`2d04943d-fa50-49eb-8a4d-7dcb93e6e36b`) owns its own measurement doc.

**Conflict points and order.**

| File | Slices touching it | Rule |
| --- | --- | --- |
| `web/App.tsx` `Landing` | O1, O4, #61 S6 | O1 first. O4 changes only the post-S4 branch. S6 (D1 (c)) rebases and keeps E2's rules; S6 may move the 0-node check into its landing code but not drop the `focus` state. |
| `web/components/AgentConnect.tsx`, `CapturePanel.tsx` | O1, O2, O4 | O1 → O2 → O4. S4 mounts the components as they are after O2 and does not fork them. |
| `web/components/FirstRun.tsx`, `web/pages/HomePage.tsx` | O1, O2, O3, #61 S6 | O-slices first. S6 rebases and keeps the card as the empty-workspace landing content. |
| `web/diff/DiffWorkspace.tsx` | O3, #61 S3 (if its branch touches it) | Whoever opens a PR touching it first merges first, and the other rebases. O3's change is confined to `onDecided` so the rebase stays small. #61 S3 is next in `d6279a0a`'s queue; if its PR already touches this file, O3 waits for it. |
| `web/copy.ts` | O2, any #61 slice | Additive keys only, so a textual merge suffices. The later PR rebases. |
| App-wide i18n change (seen **as of 2026-12-12** as uncommitted work in the main checkout, with no PR; it adds a message catalogue and edits many `web/` files, including most of O1–O3's) | O1, O2, O3 | Its owner is identified before O1 opens a PR. Whichever opens a PR first merges first, and the other rebases (O1–O3 move their strings into the catalogue if it lands first). Nobody edits that working copy. Each O-slice PR body states the result of the same `gh pr list` check as O3 for its own files |
| `docs/agent-capture-guide.md`, `public/agents.md` | O1, O2, O5 | All in `15c66fe5`, sequential. |

**#61 coordination.** #61 AC-C3 ("`/?intent=capture` deep link → Capture opens with composer focused") is **superseded by E2**: the deep link's only documented caller is #42's `verificationUri`, and its job is the code box. The #61 spec gets a one-line note (§7, §11 and the AC-C3 row) in this PR. #61 §7's "Until #42 S2 lands, the tab is absent" no longer applies, because #42 S2 is on `main`, so S4 includes the *From an agent* tab.

**#29 coordination.** #95 adds no instrumentation event (the review-opened hook from #67 is #29's and is not on `main`). O5 writes the first-run route record (`docs/acceptance/95-first-run-memory/route.md`: which client ran, steps and wall time from empty Home to the first reviewed map, and remaining live gaps). #29's task adds a row for this route to its own measurement doc after its open PR #67 merges. #95 does not edit #29 files.

**#7 coordination.** No change to the review bar, Accept/Reject semantics, stale/409 handling or canvas encodings. O3 touches only `onDecided`, which needs an ack from the #7 owner on the PR.

### 16.9 Acceptance

All runs are **local only**: dev entry, fresh local D1, no AGENTAAB key, no model or paid call, synthetic material only. The scripted client is the S4 one (`tests/e2e/capture.client.app.spec.ts` style): it reads `/agents.md`, runs the device flow over HTTP and uploads `tests/fixtures/capture/full.json` with a fresh `clientCaptureId`. It is **not** counted as a live client (§11.3).

**New config** `playwright.onboarding.config.ts` (O1): one fresh D1, Vite cache and port per project, as `playwright.activation.config.ts` does with its `webServer` array, so every run starts at an **empty Home**. Projects and their dev-server env:

| Project | Viewport | Dev-server env | Specs |
| --- | --- | --- | --- |
| `desktop` | 1440 × 900 | — | `tests/e2e/onboarding.app.spec.ts` (`grepInvert: /@narrow/`) |
| `narrow` | 390 × 844 | — | `tests/e2e/onboarding.app.spec.ts` (`grep: /@narrow/`; AC-O7 and AC-O3's 390 leg carry the tag, so each test runs in exactly one project) |
| `expiry` | 1440 × 900 | `EXPLORER_DEV_DEVICE_TTL_S=5` | `tests/e2e/onboarding-expiry.app.spec.ts` |
| `capture-off` | 1440 × 900 | `EXPLORER_DEV_CAPTURE_API=off` | `tests/e2e/onboarding-off.app.spec.ts` |

The names end in `.app.spec.ts`, so `playwright.config.ts`'s `layout` project (which ignores `**/*.app.spec.ts`) never picks them up. `playwright.app.config.ts` changes its `testIgnore` to `["**/activation.app.spec.ts", "**/onboarding*.app.spec.ts"]`, so `pnpm e2e:app` does not run them on its shared D1.

| AC | Scenario | Pass |
| --- | --- | --- |
| **AC-O1** | (O1) Start a device request, then `page.goto(<exact verificationUri from the response>)`. Run once with 0 nodes, and (after O4) once with a seeded node | The URL equals `<origin>/?intent=capture` in the response. It lands on `/` (or on `/map?intent=capture` with *From an agent* open after O4 with ≥ 1 node). The code box is focused, visible and inside the first screen. Exactly one "Code from your agent" field is on the page. `/agents.md` contains the E4 sentences and no UI path "Capture → Connect an agent" |
| **AC-O2** | (O2+O3) **Happy path from empty Home**: the card is the first element → pick Claude Code → **Copy instruction** (clipboard granted) → the scripted client starts the device flow → open the exact `verificationUri` → type the code → Approve → the client uploads → receipt states → **Review changes** → Graph Diff for that input → **Accept all** → map | Clipboard text contains `<origin>/agents.md`, the selection, preview and yes lines and the Claude Code hint, and no `egt_`/`edc_`/code. The receipt goes received → draft ready with N proposed changes and never shows "saved"/"added". The Review URL is `view=diff&compare=input:<proposalId>`. The oracle (§11.3: revisions, max seq, accepted nodes and edges, `last_seen`) is **unchanged until Accept**. After Accept the view is the map with N nodes from `full.json`, the notice is shown, and the checklist shows "first map ✓". Steps and wall time are written to `test-results/onboarding/route.json` |
| **AC-O3** | (O2) Paste and file stay visible: empty Home at 1440 and 390 | **Paste a note or AI conversation**, **Upload a capture file** and the drop zone are present. The first two are in the first screen |
| **AC-O4** | (O1) **Expiry**, in the `expiry` project: wait past 5 s, then type the code | The device response's `expiresIn` is 5. The existing "not found, or it has expired" message is shown, and the static "Codes last 10 minutes" line is present (asserted as text; it describes the deployed TTL, not the test's). The client's poll gets `expired_token`. Nothing is created (oracle unchanged, no capture, no grant) |
| **AC-O5** | (O2) **Cancel paths**: (a) **Deny** → the client gets `access_denied`, no grant; (b) Approve, then **Stop** before any upload → the grant is revoked and the client's upload gets `401 GRANT_REVOKED`; (c) a draft is ready → **Discard** | In each case the oracle is unchanged and no accepted rows exist. (c) also leaves the capture `discarded`, and the card returns to its start state |
| **AC-O6** | (O2) **Manual fallback**: the person declines access, so the scripted client takes rung 2 and writes the envelope it would have uploaded to `explorer-capture.json` → **Upload a capture file** on the card (file chooser) → receipt → Review → Accept | Same receipt and review semantics as AC-O2. The secret-override warning still appears for a seeded secret. The map appears after Accept |
| **AC-O7** | (O2+O3) **Narrow**: AC-O2's happy path in the `narrow` project | No horizontal scroll at any step (`scrollWidth ≤ innerWidth`). The code box and **Copy instruction** are in the first screen. Review and Accept are reachable (#61 S2's narrow Review). The map shows after Accept |
| **AC-O8** | (O2) **Stale review and validation**: (a) after the draft is ready, the person creates by hand (manual editor) a node with the same claim as one of the draft's items, which marks the draft stale (#92's setup) → Accept is `409 STALE_CONFLICT` and the UI says "Nothing was applied"; (b) the client uploads an invalid envelope → `422`, with no capture and no debit | (a) and (b) leave the oracle unchanged. These reuse #92's cases, now run from the card |
| **AC-O9** | (O3) First-map switch happens once: a second capture accepted afterwards stays in the Diff Workspace | The view stays `diff` with the notice, and no auto-switch |
| **AC-O10a** | (O1) **Landing fallbacks**, in the `desktop` project: (i) graph-load failure: `/api/graph` aborted once with `page.route`, then open `/?intent=capture`; (ii) open `/?intent=capture` twice quickly while the graph is still loading (`/api/graph` delayed with `page.route`) | (i) Landing does not spin. It lands on `/` with the error and **Retry**, the code box is reachable and focused (capture is on in this project), and Retry loads Home. (ii) One resolution, one history entry (`replace`), and the code box is focused |
| **AC-O10b** | (O2) **Agent capture off**, in the `capture-off` project: empty Home; then open `/?intent=capture`; then the rung-2 path (copy the no-web-access instruction, upload `full.json` with **Upload a capture file**, Review, Accept) | Capabilities say `captureApi: false`. The card is first, with no code box, the E6 line and **Upload a capture file** primary. The clipboard holds only the no-web-access variant. `/?intent=capture` focuses **Upload a capture file**, with no error. The rung-2 upload reaches review and the map after Accept |

**Unit tests:** `captureInstruction` harness variants (§16.5), `Landing` resolution (0 nodes / ≥ 1 node / graph loading / `graphError`, pre- and post-S4 flag), the store setting `graphError` on a failed load and clearing it on Retry, the E6 focus fallback (code box → **Upload a capture file** → none, never throwing), the 0 → > 0 rule in `onDecided`, and the `DeviceFlow` TTL option.

**Exact commands** (each implementation PR pastes their output):

```
pnpm typecheck && pnpm test && pnpm build && pnpm check:bundle
pnpm agent-docs:generate && git diff --exit-code public/agents.md public/agents
pnpm exec playwright test -c playwright.onboarding.config.ts                     # AC-O1–O10b, all four projects
pnpm exec playwright test -c playwright.onboarding.config.ts --project narrow    # AC-O7 alone
pnpm exec playwright test -c playwright.onboarding.config.ts --project expiry --project capture-off   # AC-O4, AC-O10b
pnpm e2e:app && pnpm e2e:activation                                              # existing capture and #29 suites stay green
node docs/acceptance/95-first-run-memory/baseline.mjs --out test-results/onboarding/after   # O5: re-measure §16.1 after O3
```

**Live clients (O5, not counted until run).** Real Claude Code and real Codex, each given only the copied instruction from the card, capture a **synthetic** session (`docs/acceptance/95-first-run-memory/synthetic-session.md`, written in O5: a short made-up research conversation with no real data) against the local dev entry. The record lists client and version, sandbox and network settings, the rung used, whether the agent listed candidates and honoured a removal, steps and wall time to the first reviewed map, and any blocker. A blocked client is recorded as blocked and AC-O6 is shown for it. This closes §11.3 AC1b for these clients only if they pass, and it is the #29 first-run route record. It needs Jerry's go-ahead (J3).

### 16.10 Risks

- **Clients may not run the device flow** under default sandbox or network settings (unknown, §13.3). The card keeps rung 2 (upload a file) one click away, and AC-O6 covers it.
- **Selection is advisory.** Explorer cannot verify that an agent did not read more than the person selected, and the named-project rule (§17.1) is advisory in the same way. The mitigations are the instruction, guide §1.1, the person's preview and exclusion in the tool, secret screening, the upload-only grant and review. The help text says so.
- **Preview environment.** Opening `verificationUri` on the private preview passes through Cloudflare Access, and a sign-in redirect must return to `/?intent=capture`. This is not tested locally. A preview run is part of J3 (b).
- **Parallel #61 work.** S3, S4 and S6 touch neighbouring files. The order in §16.8 must be followed, and O4 depends on O2.
- **The first-map auto-switch** (J1 (a)) changes the view without a click. It is limited to the 0 → > 0 transition and covered by AC-O9.

### 16.11 Decisions for Jerry (open; recommendations, not decisions)

| # | Question | Options | Recommendation |
| --- | --- | --- | --- |
| **J1** | What happens right after the first accept | (a) Switch to the map automatically, once, on the 0 → > 0 transition (§16.6). (b) Stay in the Diff Workspace and show a primary **See your map** button. (c) Both: switch, plus a **Back to review** link when ops remain | **(a)**: the issue asks to show the first map immediately, and limiting it to the first map keeps later reviews unchanged |
| **J2** | `verificationUri` shape | (a) Keep `/?intent=capture` and resolve it in `Landing` (E1–E2). (b) Add a key, e.g. `/?intent=capture&from=agent` (changes the API response and needs a `DiffViewState` key ack from #7). (c) A new route such as `/connect` (#42 §8 says no new route) | **(a)**: no contract change, works for agents that already read guide 1.0, and needs no #7 ack |
| **J3** | Live Claude Code / Codex run for #95 and #29 | (a) Local dev entry, synthetic session, run by Jerry in his own clients (his subscription; Explorer makes no paid call). (b) As (a), then on the private preview with `CAPTURE_API_ENABLED` and the edge bypass already applied there, still with synthetic material. (c) Scripted client only for now, with the live run kept open | **(a) now, (b) after a separate go-ahead.** Also decide who runs the clients: Jerry by hand, or an agent session he authorizes to start Claude Code and Codex CLIs. No task here may start another model CLI without that |

## 17. Continuous capture and backfill (#110)

[#110](https://github.com/jerryleooo/explorer/issues/110) is the next stage after §1–§16. Owner decisions **#110 J1–J6** are in #110 §6 (not §16.11's J1–J3). Slices: A (guide and instruction), B (local backfill CLI), C (persistent MCP connection), D (optional hooks). Every slice keeps K1–K7: uploads land as pending proposals, and only an explicit accept in Graph Diff changes the map.

### 17.1 Slice A: guide and instruction fix

Slice A changes text only. There is no API, schema, D1, Worker, credential or UI-flow change. Decisions are the owner's J1–J6 in #110 §6.

- **J1 applied.** The agent's rule is "the current conversation, or the project the person names". It reads only that one project's memory and still lists titles first. It never lists or browses other projects; cross-project discovery belongs only to the local CLI (slice B), which the person runs themselves.
- **Empty conversation.** An agent with nothing to hand over says so and offers two choices (a named project's memories, or waiting). It does not stall silently and does not invent content. Guide §1.1 and the instruction both say this.
- **Path fallback.** If the named project's folder cannot be found without listing other projects, the agent asks the person for the path. Codex's actual memory location is a slice B research item, so A names no Codex path.
- **J5 applied.** When the host is unreachable (for example a sandbox allowlist), the agent says so in its first reply and routes to the file upload, or the person allowlists the host. No relay domain. Guide §4 and the `url` instruction say this.
- **Unchanged.** Guide §7 hard rules and rule 2 (a yes to the exact payload) (J3); `harness` omitted keeps the old instruction byte-for-byte.
- **Files.** `src/capture/prompt.ts`, `docs/agent-capture-guide.md` (version 1.3), regenerated `public/agents.md`, this spec, `tests/capturePrompt.test.ts`, `tests/captureAgentDocs.test.ts`, and the selection line asserted in `tests/e2e/onboarding-memory.app.spec.ts`.

### 17.2 Slice B: local memory backfill CLI

Design: [spec-capture-backfill-cli.md](./spec-capture-backfill-cli.md). It is a zero-dependency `packages/capture-cli` run with `npx` from the local checkout (#110 J4). It lists Claude Code memory by project and file name only, reads only ticked files, screens them with `src/capture/secrets.ts`, previews, and uploads after one `yes` through the §5 device flow. Each upload is one memory as a typed 1.0 envelope with one item, provenance in `items[].references`. At most 20 go per approval (#110 J6). There is **no API, schema or D1 change**: `CAPTURE_GRANT.maxCallsHard` is already 20, and the payload uses only existing 1.0 fields. A front-end landing rule makes the receipt's `reviewUrl` open that capture's Graph Diff.

### 17.3 Slice C: persistent MCP connection

Design: [spec-capture-persistent-connection.md](./spec-capture-persistent-connection.md). The person approves a tool once; it then has one MCP tool, `capture_upload`, over a connection that is upload-only, 30-day rolling, rate limited and revocable (#110 J2). Uploads still need a yes to the exact payload and still land as pending proposals. The §5 device flow is unchanged. **Decisions CJ1–CJ5 were made on 2026-12-26. Slices C1–C4 are implemented locally; not deployed; the C5 live check has run for Claude Code only, not Codex; off by default (`CAPTURE_CONNECT_ENABLED`).**

### 17.4 Slice D: optional hooks

Design: [spec-capture-hooks.md](./spec-capture-hooks.md). Off by default: the person installs two Claude Code hooks (`SessionEnd`, `PreCompact`) for one named project with `explorer-capture hooks install`, in their own terminal. A hook only writes a local draft that lists which of that project's memory files are new or changed (names, sizes, dates; no content, no transcript), and never sends. The person confirms a batch with `explorer-capture --drafts`, which is slice B's flow (tick, read only ticked files, screen, preview, `yes`, one-shot device flow, at most 20 per approval). The trigger is recorded in `client.name` (shown on the proposal's capture badge) and `client.sessionRef`, which the 1.0 schema already has and which are outside the content digest. **No API, schema, D1 or credential change.** Codex is out until it has a memory source (B's BJ2). Open questions DJ1–DJ4 have recommendations and do not block D0–D3.
