# Spec & TD: Agent-native Capture — URL-guided Exploration Upload, Upload-only Grants and the Capture Inbox

- **Issue:** [jerryleooo/explorer#42](https://github.com/jerryleooo/explorer/issues/42) (epic; this document designs **P0** and fixes the boundaries of P1/P2)
- **Builds on (all on `main` unless noted):** [#9 conversation ingestion](./spec-conversation-map-ingestion.md) (slices 1–4b: turns, producers, §4.5 no-op, `completeTurnWithProposal`), [#6 versioned diff](./spec-versioned-graph-diff.md) (proposals, decisions, stale/refresh), [#7 diff workspace](./spec-graph-diff-workspace.md) (review UI), [#3 attribution](./spec-source-claim-attribution.md), [#16 open graph format](./spec-open-graph-format.md) (schema authority pattern, limits, archive), [#20 retrieval](./spec-graph-context-retrieval.md) (`src/retrieval`, on `main`)
- **Coordinates with (not on `main`):** [#21 tool API & MCP](./spec-graph-tool-api-mcp.md) (PR #56, open; grant vocabulary, P1 read grants), #18 Git interop (PR #63, archive coverage), #26 eval, #28 feedback, #29 validation
- **Status:** Design Review (Stage 1). Nothing in this document is deployed, migrated remotely or created in Cloudflare.

## 1. Product Boundary & Goal

The user explores in Codex, Claude Code or another capable agent. They paste one instruction that contains an Explorer URL. The agent reads the machine guide, prepares a **scoped Exploration Memory**, shows the user exactly what it would send, and — only after the user agrees — uploads it. Later the user opens Explorer and reviews the real semantic diff. **Receiving a capture never changes the accepted graph.**

What exists today (checked against `main` @ `3fcab83`, 2026-12-11):

- `/api/*` is a single-user surface. `worker/auth/access.ts` verifies the Cloudflare Access assertion on **every** request and fails closed. #9 §13.4 states there is **no non-browser push path**, and that adding one "needs its own caller identity and credential and Jerry's decision". #42 is that request. The private preview (`https://explorer-preview.agentaab.com`) sits behind Access with no secret an agent could hold.
- #9 already turns material into a reviewed proposal: sources per occurrence, an organize turn, validation, accepted-state no-op (§4.5), one atomic completion, and #6/#7 review. #3 already defines origin/speaker/anchor rules. #16 already defines the pattern for a versioned, schema-validated, size-bounded artifact.
- There is no machine-readable guide, no capture envelope, no upload-only credential and no inbox.

**Goal of this design.**

1. A **versioned Exploration Memory envelope** (`explorer-capture/1.0`) that is small, typed, attribution-preserving and honest about what the agent did and did not see, plus a Markdown fallback.
2. A **public, secret-free machine guide** and a **human Capture page** that hands the user a complete instruction.
3. A **short-lived, revocable, upload-only capture grant** obtained through a human-approved device flow, so no durable credential is ever pasted, stored in a link, or embedded in documentation.
4. An **ingestion API** with stable receipts, idempotency, bounds and safe errors, and a **human-mediated upload** that needs no agent network access.
5. A **Capture Inbox that is a view over #9/#6/#7**, not a second review system: every capture becomes a #9 organize turn whose output is an ordinary #6 draft proposal.

**Non-goals (P0).** No plugin or Skill (P1). No read grants, recall or MCP capture tool (P1, §12). No hooks or background capture (P2, §12). No separate memory graph, DSL or review engine. No paid AI call on upload (§6.3). No automatic accept. No fetching of URLs found in a capture. No cross-user or multi-workspace product (the workspace model stays #9's).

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
| **Capture grant** | Short-lived, upload-only bearer credential bound by a human to one workspace (§5) | `capture_grants` (hash only) |
| **Device request** | A pending, unapproved request from an agent for a grant (§5.2) | `capture_device_requests` |
| **Capture thread** | A deterministic #9 thread `thread:captures` (per workspace) that holds capture turns, so captures never interleave with or lock the user's own conversation | `conversation_threads` row, written on first capture |
| **Capture Inbox** | A UI/read model that lists captures with their receipt state and links to the #6 proposal for review (§8) | read model over the tables above and `proposals` |

## 3. Architecture Overview

```
 human (Access session)                    agent (no Access session)
 ──────────────────────                    ─────────────────────────
 /capture  page                            GET  /agents.md                 public, static, no secrets
   copy instruction ───── pasted ────────▶ GET  /agents/capture/v1/*.json  public schemas
                                           POST /capture-api/v1/device      → device_code + user_code
 /capture/approve  ◀── user types the code the agent shows
   approves grant (workspace, TTL, uploads)
                                           POST /capture-api/v1/token       → ecg_… (once, short-lived)
                                           (agent previews to user, user agrees — K2)
                                           POST /capture-api/v1/captures    → receipt (202)
 /capture/inbox  ◀─────────────────────── GET  /capture-api/v1/captures/:id  status only
   review = existing #7 Diff + #6 decisions
```

- **Three route classes** (§5.6): *human* `/api/*` (unchanged, Access JWT, "Jerry only"); *public static* `/agents.md` and `/agents/capture/v1/*` (no data, no secret); *capture* `/capture-api/v1/*` (no Access assertion; grant-only). The capture class is mounted on the Hono app **outside** the `/api` Access middleware, with its own fail-closed middleware.
- **Processing** reuses #9: a capture is admitted as an organize turn in the capture thread (§7). The Inbox is a view; review is #6/#7.
- **Fallback ladder** (§9): device-flow upload → file the agent writes + human upload on `/capture` → fully self-contained pasted instruction. Every rung ends in the same admission path.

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
      "relatesTo": [ { "nodeId": "…" } | { "text": "free-text hint about an existing topic" } ],  // hints only (§7.3)
      "frontier": { "nextAction": "…", "uncertainty": "low|medium|high", "blockedBy": "…", "reopenCondition": "…" },
      "observedAt": "…"
  } ],
  "markdown": "optional free-form selected text (fallback or supplement)",
  "artifacts": {}                               // reserved: `patch` (EGF kind "patch") is P1 and rejected in 1.0 (§12)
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
7. **`relatesTo.nodeId`** is an untrusted hint (§7.3). It is checked against the authorized workspace at the pinned base; unknown ids are dropped with a note and never reveal whether the id exists elsewhere.
8. **`transfer`** and **`limitations`** are stored on the receipt and shown in the Inbox. `transfer.previewedToUser` is **agent-asserted** and shown as "the agent says it previewed this". Explorer never displays it as verified consent (K2, K7).
9. **Secret screening (defense in depth, not a guarantee).** A deterministic scanner (`src/capture/secrets.ts`: private-key blocks, common provider token shapes, `Authorization:` values, high-entropy assignment to names like `*_KEY`/`*_TOKEN`/`password`) runs over **all** submitted strings. A hit → `422 POSSIBLE_SECRET` listing only `{field, kind}` locations, **never the matched text**; nothing is stored; the agent must redact and resubmit. The human upload (§9) can override per file after an explicit warning. Tests include evasion cases and state the scanner is best-effort.
10. **Bounds** (constants in `src/capture/limits.ts`, reported by `GET /capture-api/v1/limits` and in the guide; same values everywhere): body ≤ 256 KB; ≤ 200 items; ≤ 50 excerpts, ≤ 120k total excerpt chars; title ≤ 160; item title ≤ 200, body ≤ 8k; ≤ 20 references/item; `markdown` ≤ 200k chars (below #9 `MAX_SOURCE_CHARS` 400k). Oversize → `413 INPUT_TOO_LARGE` with per-field reasons; all-or-nothing, nothing stored.
11. **Canonical form & digest.** `envelope_digest = sha256(canonicalJson(envelope minus {clientCaptureId, createdAt, client.sessionRef, transfer}))` using #16 §4.3 canonicalization. Two uploads with the same content but different request ids or clients share a digest (§6.2).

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

## 5. Capture Grants and the Device Flow

### 5.1 Why not the alternatives (decision D1, §14)

| Option | Verdict |
| --- | --- |
| Pre-created API key or Access **service token** in the prompt/skill | Rejected. A durable credential would be pasted into transcripts and client config (what Moltbook's `api_key` and mem9's `apiKey` do, §13.2). Contradicts "no long-lived bearer", and a service token is a non-human caller (cf. #21 D2) |
| **Single-use ticket** minted on `/capture` and pasted inside the instruction | Viable simpler variant. The secret then sits in the prompt (≤ 15 min, single use). Kept as a documented alternative; not recommended because the secret lives in the user's chat history and any link preview |
| **Device flow (recommended)** | No secret in the prompt. The agent asks; the human, in their Access session, types the code the agent displays and approves a specific scope/TTL |
| Human-mediated upload only | Always available (§9); needs no edge change. Not enough by itself for the "give the agent a URL" product loop |

Every network option except human-mediated upload needs **one edge change that only Jerry can make**: an Access *Bypass* policy for exactly `/agents.md`, `/agents/capture/v1/*` and `/capture-api/v1/*` (§5.6). Without it, an agent cannot reach any of this; the product degrades to §9 only.

### 5.2 Flow

1. **Start.** `POST /capture-api/v1/device`, body `{ client: { name, kind, version? } }`, no credentials. Server creates a `capture_device_requests` row and returns `{ deviceCode, userCode, verificationUri, expiresIn: 600, interval: 5 }`.
   - `deviceCode`: 256 random bits, base64url, prefix `edc_`; only SHA-256 stored.
   - `userCode`: 8 chars from a 31-symbol unambiguous alphabet, shown `ABCD-2345`; unique among live requests; ≈ 40 bits. Short because a human types it.
   - `verificationUri`: `https://<host>/capture/approve` (no code in the URL).
   - The endpoint is public, so it is bounded: ≤ 20 live (pending) requests per workspace-host, ≤ 10 creations/minute globally in D1 counters (`429 RATE_LIMITED` + `Retry-After`), `client.name` ≤ 60 printable chars. Stored client text is **unverified** and displayed as such.
2. **The agent tells the user:** "Open `<verificationUri>` and enter `ABCD-2345`." (The guide requires the agent to display the code and URL and to **wait**.)
3. **Approve (human, Access session).** `/capture/approve` asks the user to type the code. After lookup the page shows: client name/kind (unverified), approximate request time and Cloudflare country if available, the exact scope "upload exploration memories to *this workspace*, nothing else", and choices: TTL (default 30 min, max 60), uploads (default 5, max 20), total bytes (default 1 MB). **Approve** / **Deny**.
   - CSRF/phishing defenses: approval is `POST /api/capture/device/:id/approve` under the normal Access middleware, requires `Origin` equal to the app origin, `Sec-Fetch-Site: same-origin`, JSON content type and a custom header, **and** the typed `userCode` in the body. A link or page that auto-approves is not possible, and an attacker who started their own request still cannot approve it from another origin. The user is told to approve only a code they see in *their own* agent.
   - Approval inserts the grant and flips the request to `approved`. It records `principal_id` from the verified Access identity and `workspace_id` from the trusted request context (K3).
4. **Exchange.** The agent polls `POST /capture-api/v1/token` `{ deviceCode }` no faster than `interval` (`slow_down` otherwise). Responses: `authorization_pending`, `access_denied`, `expired_token`, or `{ accessToken: "ecg_…", tokenType: "Bearer", expiresAt, scope: "capture:upload", limits }`. **The token is returned exactly once**: the request moves to `consumed` in the same atomic statement that reads it; a repeat returns `already_issued` (`409`). Only the token hash is stored.
5. **Transfer consent (K2) happens in the agent client** before upload: the guide requires showing the exact payload (or a clearly scoped batch), allowing edit/redaction/exclusion, and an explicit yes. The grant approval does **not** substitute for this.
6. **Upload** with `Authorization: Bearer ecg_…` (§6).
7. **End.** The grant ends at expiry, when uploads/bytes are exhausted, on revoke (Capture page, §8.3), or on `DELETE /capture-api/v1/grant` by the agent. A used-up or expired grant cannot be extended; a new device flow is needed.

### 5.3 Grant record and checks

```ts
interface CaptureGrant {
  id: string;                    // "cgr_" + random
  workspaceId: string;           // from the approving request context only (K3)
  principalId: string;           // the approving human
  scope: "capture:upload";       // the only value in v1; a different scope is a different class (K4)
  audience: "explorer-capture/v1";
  client: { name: string; kind: string; version?: string };   // unverified, display + audit
  maxUploads: number; uploadsUsed: number;
  maxBytesTotal: number; bytesUsed: number;
  createdAt: string; expiresAt: string;                        // ≤ 60 min from approval
  revokedAt: string | null; revokedBy: "user" | "agent" | "expiry" | null;
}
```

On every capture-class request, in order and fail-closed: feature flag (`CAPTURE_API_ENABLED`, default **off**; off → `503 CAPTURE_DISABLED`) → `Authorization: Bearer` only (query/body/cookie tokens → `401 TOKEN_LOCATION_INVALID`; `Cookie` and Access headers are ignored) → token hash lookup (`401 TOKEN_INVALID`) → not revoked/expired (`401 GRANT_REVOKED` / `GRANT_EXPIRED`) → audience → the approving principal can still use the workspace (`WorkspaceAuthorizer`-style live check, as #21 §4.4, so removing access stops grants) → atomic admission of budget (§6.4) → handler.

Relationship to #21: the grant **vocabulary** (opaque `hash-only` token, audience string, caller checks, audit shape, short TTL, revoke) is shared on purpose, and a `src/auth/grantToken.ts` helper is introduced by whichever of #21/#42 reaches `main` first. #21's `agent_tool_grants` table is **not** reused: upload grants have no revision pin, tool list or run binding, and mixing classes would make "upload-only" depend on a column. A single `grant_class` discriminator can unify the tables later if both land (tracked in §11).

### 5.4 Replay, theft and limits

- `device_code` is single-use for exchange (§5.2.4). The `ecg_` token is returned once, never logged, never put in a URL, never returned by any later call.
- A leaked `ecg_` token can upload at most `maxUploads` memories into the **inbox** of one workspace until expiry, cannot read or commit anything, and Jerry can revoke it. The worst case is inbox spam that the user discards; this is the explicit risk accepted by decision D1.
- Token comparison is by SHA-256 lookup (no timing-sensitive string compare of the secret). Responses never say whether a grant, workspace or capture exists beyond the error code.

### 5.5 Local trusted mode and self-host

- `worker/dev.ts` (the dev entry) can enable the capture class locally without any Access, as it already supplies a fixed local identity. Approval then happens in the local web UI. This is how all acceptance runs (§11).
- A self-hosted deployment without Cloudflare Access can leave `CAPTURE_API_ENABLED` off and use §9, or put its own reverse proxy in front. **No hosted account and no public exposure is required** for any mode.
- TLS: capture routes refuse non-HTTPS origins except `localhost`/`127.0.0.1` in the dev entry.

### 5.6 Route classes and the edge change

| Class | Paths | Edge (Access) | Worker check |
| --- | --- | --- | --- |
| **Human** | `/api/*` (incl. `/api/capture/*` approve/revoke/inbox/manual upload) and the SPA | Main application, policy "Jerry only" (unchanged) | Existing `accessAuth` on every request |
| **Public static** | `/agents.md`, `/agents/capture/v1/*` | **Bypass**, path-scoped (**Jerry action, D1**) | Served from static assets; contain **no secret and no workspace data**; build test asserts it |
| **Capture** | `/capture-api/v1/*` | **Bypass**, path-scoped (**Jerry action, D1**) | Grant middleware only; an Access assertion is ignored, **never** accepted in place of a grant; every route fails closed without a valid `ecg_` except `device` and `token`, which are rate-limited public endpoints that expose nothing |

- `worker/index.ts` mounts the capture class **only** under `/capture-api/v1`, with a route table test asserting that no `/api/*` route is reachable with a grant and no capture route is reachable with an Access assertion alone.
- `wrangler.jsonc` `assets.run_worker_first` gains `"/capture-api/*"`. `/agents.md` and the schemas are static assets generated at build time (`scripts/build-agent-docs.mjs`), so they cannot leak runtime data by construction.
- The release checklist (owner-run, **not now**) adds: create the path-scoped bypass applications, set `CAPTURE_API_ENABLED=true`, optionally add a Cloudflare WAF rate rule on `/capture-api/*`, apply the migration, deploy. See §11.3.

## 6. The Ingestion API (`/capture-api/v1`)

OpenAPI 3.1 is generated from the same Zod schemas (`/agents/capture/v1/openapi.json`). All responses are JSON; errors use one envelope (§6.5).

| Method & path | Auth | Purpose |
| --- | --- | --- |
| `POST /device` | none (rate-limited) | Start a device request (§5.2.1) |
| `POST /token` | `deviceCode` in body | Exchange once for the grant token (§5.2.4) |
| `POST /captures` | grant | Upload an envelope (`application/json`) or Markdown (`text/markdown`). `Idempotency-Key` header **or** `clientCaptureId` in the body (must agree if both) |
| `GET /captures/:id` | grant, **same grant's receipts only** | Status of a capture the grant uploaded (§6.4). No graph, proposal, source or other-capture data |
| `DELETE /grant` | grant | The agent ends its own grant |
| `GET /limits` | none | Limits and supported versions (no secrets) |

### 6.1 Admission (`src/capture/captureService.ts`, one entry point for network and manual upload)

1. Content-type, size and strict schema/validator (§4.1) **before** any write. Rejections store nothing.
2. Secret scan (§4.1.9).
3. Compute `request_hash` (canonical over the full body) and `envelope_digest`.
4. **One atomic batch** (the #9 pattern, no interactive transaction):
   - claim the receipt `(workspace_id, client_capture_id)`; same key + same `request_hash` → replay, same key + different hash → `409 IDEMPOTENCY_KEY_REUSED`;
   - find the capture for `(workspace_id, dedupe_key = envelope_digest)`; if it exists add only a receipt (§6.2); otherwise insert the capture, the **rendered source** (§7.1), the `proposal`-less capture turn in `thread:captures` (§7.2) with the thread lock free, and the capture row in status `received`;
   - debit the grant's upload/byte budget with a guarded `UPDATE … WHERE uploads_used < max_uploads AND bytes_used + ? <= max_bytes_total AND revoked_at IS NULL AND expires_at > ?` whose row count is asserted (a lost race aborts the batch).
5. Return `202 { receiptId, captureId, status: "received", inMap: false, duplicate: boolean, reviewUrl }`. `reviewUrl` is an Access-protected path; knowing it reveals nothing.
6. Trigger processing (§7.4). The response does not wait for it.

### 6.2 Idempotency, duplicates and repeated context

| Situation | Result |
| --- | --- |
| Same `clientCaptureId`, same body | `200` with the stored receipt (`replayed: true`); no new rows, no second budget debit |
| Same `clientCaptureId`, different body | `409 IDEMPOTENCY_KEY_REUSED` |
| New `clientCaptureId`, **same `envelope_digest`**, capture not discarded | New *receipt* on the **existing capture** (`duplicate: true`). No second turn, proposal or commit. The new client/grant/time are kept as independent provenance, so a second client sending the same content is visible |
| New id, content differs in **any** typed item, excerpt or markdown | A new capture. Title alone never dedupes. Distinct claims and repeated exploration context are never merged here; the #9 §4.5 accepted-state rule decides at processing time whether anything is new |
| Same content again after the user **discarded** the first capture | New capture (the `dedupe_key` was cleared on discard) |

Receipts count against the grant budget; a replay does not.

### 6.3 No paid call on upload

Admission and automatic processing use **only deterministic code** (validator, scanner, structural compiler). Nothing in `/capture-api/v1` can call agentaab. AI refinement is a separate, human-initiated action in the Inbox (§7.5), uses the existing #9 `propose-graph-patch` path and its configuration/limits, and is unavailable (not simulated) when that capability is not configured. The preview environment has no AGENTAAB secrets, so it runs the deterministic path only.

### 6.4 Status the agent may read

`GET /captures/:id` returns `{ captureId, receipts: [own], status, statusDetail?, inMap: false|true? }` where `status ∈ received | processing | ready | no_change | failed | discarded`. `inMap` is **always `false`** for a grant: whether the user later accepted something is not visible to an upload-only caller (K4). Ownership: a capture is visible only through receipts of the same grant; any other id is `404`, identical to nonexistent.

### 6.5 Errors and retries

```jsonc
{ "error": { "code": "SCHEMA_INVALID", "message": "…", "retryable": false, "retryAfterSeconds": null,
             "details": [ { "path": "items[3].origin", "reason": "required" } ] } }
```

`details` never contain submitted values or secrets (paths and reason codes only). Codes: `CAPTURE_DISABLED` 503, `TOKEN_MISSING`/`TOKEN_INVALID`/`TOKEN_LOCATION_INVALID`/`GRANT_EXPIRED`/`GRANT_REVOKED` 401, `GRANT_BUDGET_EXHAUSTED` 403, `WORKSPACE_FORBIDDEN` 403, `SCHEMA_INVALID`/`UNSUPPORTED_VERSION`/`POSSIBLE_SECRET`/`NOTHING_READABLE` 422, `IDEMPOTENCY_KEY_REUSED` 409, `INPUT_TOO_LARGE` 413, `RATE_LIMITED` 429, `authorization_pending`/`slow_down`/`access_denied`/`expired_token`/`already_issued` (device flow). `retryable: true` only for 429/5xx; the guide says to retry with the **same** `clientCaptureId`, bounded exponential backoff, at most 3 tries.

## 7. From Memory to a Reviewed Draft (reuse of #9)

### 7.1 One rendered source per capture

The envelope is rendered by `src/capture/render.ts` into a **deterministic Markdown** document (sections: Summary/limitations, Excerpts, Items with `S1·Lm` stable line numbers) and stored as one ordinary `sources` row (`kind: "markdown"`, `origin: "mixed"`, name `Capture: <title>`), per-occurrence and never shared (#9 §2). `origin: mixed` because it is an agent-derived summary of a human–AI session; Explorer never sets `personal` here (#3). Item anchors in the compiled ops point into this rendering with the **verified** quote (rebuilt from the stored lines, #9 §4.1 step 4). Excerpts keep their `speaker` label so #3's voice rules apply.

### 7.2 Capture turn

A capture is admitted as a #9 turn: `intent: "organize"`, `mode: "structural"`, thread `thread:captures`, `client_turn_id = "capture:" + captureId`, `conversation_turns.capture_id` set (additive column). Reusing the turn gives, unchanged: the one-processing-attempt lock (per capture thread, so captures never block the user's own composer), failed/no_change/cancelled lifecycle, retry (`POST /api/conversation/turns/:id/retry`), atomic `completeTurnWithProposal`, `proposals.turn_id`, `proposal_sources`, stale/refresh and #7 review. The conversation panel's default thread view does **not** show the capture thread; the Inbox does.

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

Free-form `relatesTo` and similar titles never auto-merge. In order:

1. `relatesTo.nodeId` that exists in the workspace at the base revision → an `add_edge` to that node (the proposal still needs human acceptance). An unknown id is dropped with a note.
2. Otherwise #9 §4.5 runs unchanged against **accepted** state: an equivalent claim becomes `attach_source`/no-op; a possible duplicate stays an `add_node` with advisory duplicate metadata (`similarity.ts`). Paraphrase similarity alone never decides (C8).
3. **Semantic matching to existing stable ids** ("second related capture links to the right nodes") is what the AI refinement does with #20 retrieval (§7.5). The deterministic path honestly does not claim it.

### 7.4 Processing trigger and states

After admission, processing runs **once, deterministically, with no model**: `ctx.waitUntil(processCapture(turnId))` (Workers) or inline after response in the dev entry. If the invocation dies, the capture stays `received` and the Inbox shows a **Process** button and also retries lazily when opened; both call the idempotent #9 retry. Bounded work: ≤ 200 items, no network.

| Capture status | Source of truth |
| --- | --- |
| `received` | admitted, not yet processed |
| `processing` | #9 turn `processing` |
| `ready` | turn `completed` and a pending/partial/accepted #6 proposal exists |
| `no_change` | #9 `no_change` (explained: "already in your map" / "no new claims") |
| `failed` | #9 `failed` with the real error code; retry available |
| `discarded` | user discarded (§8.3) |

**Review state is not stored in `captures`.** Pending / partly accepted / accepted / rejected / stale come from the linked #6 proposal each time, so the Inbox can never disagree with review (K7).

### 7.5 Optional AI refinement (human-initiated, may cost money)

From a `ready`/`no_change` capture the user can press **Improve with AI**. That creates a #9 *refinement* organize turn (`refinesProposalId`, `mode: "ai"`) over the same stored source, using #20 retrieval at the pinned revision, the existing `propose-graph-patch` contract, release pinning and failure semantics. It supersedes the structural draft (#9 §7.2). It is a normal #9 action with #9's cost disclosure and is **not** available to any grant. If an agent already linked ids (§7.3.1) it can be skipped. Where the user's own agent can supply a validated typed patch, that is P1 (§12) and avoids paid runtime entirely.

## 8. Human Surfaces

### 8.1 Capture page (`/capture`, Access; `web/capture/*`)

Tabs: **Instructions · Inbox · Grants · Upload**. The Instructions tab shows:

- the **complete copyable instruction** (generated from `web/capture/prompt.ts`; includes the *actual* guide URL `https://<this-origin>/agents.md`, the scope choices (topic, "only what I approve", "don't dump logs or code") and the approval steps), in three variants: *URL-guided* (default), *self-contained* (no browsing needed: the protocol inline, §9), *manual* (produce a file only);
- upload destination, supported formats, the client prerequisites ("can fetch a web page and send HTTPS requests" vs not), a plain-text/Markdown view of the guide for agents that cannot render JS, and a link to the Inbox;
- an honest banner when `CAPTURE_API_ENABLED` is off: "Agents cannot reach this Explorer. Use Upload."

### 8.2 Capture Inbox (`/capture/inbox`; **a view, not a new review system**)

One row per capture: title, client/kind (unverified), received time, item count, **receipt status** (§7.4) and, if a proposal exists, the **#6 review summary** (`N pending · M accepted`) with the preview diff from the proposal's `pending` diff (C4). Rows link to the existing `/proposals/:id` / #7 Diff workspace for per-operation accept/reject/edit; there is no second decision UI. It shows validation notes, `limitations`, the agent-asserted `transfer` block, and each receipt (so two clients with the same content are both visible). Persisted across reload. The per-input comparison and the since-last-visit cursor stay separate (#6/#7); **receiving, previewing or opening a capture never advances `last_seen` and never commits**. A **Recently accepted from captures** recap is a filter over the existing Diff history (`proposals.turn_id` with `capture_id`), not a timeline engine. Multiple pending captures stay independently reviewable (#9 §7.1).

### 8.3 Grants, discard and retention

- **Grants tab:** active/ended grants with client, scope, budget, expiry and **Revoke** (one click, effective immediately; the agent's next call is `401 GRANT_REVOKED`). Pending device requests with Deny.
- **Discard** (before acceptance): marks the capture `discarded`, clears `dedupe_key`, deletes `raw_envelope` and the capture's unreferenced source rows, discards the draft proposal via #6, leaves an audit row. Sources already referenced by **accepted** anchors are not deleted by Discard (they are evidence); removing those is a #16/#18 retention action and the UI says so.
- **Retention:** default per D3 (§14): raw envelopes of captures that never reached an accepted proposal are purged 30 days after their last state change; accepted evidence follows workspace policy. Export/archive: the #16 lossless archive (§5.4 coverage) **includes** `captures`, `capture_receipts` and raw envelopes, with the existing sensitive-data warning; this requires registering the new tables in #16's coverage list (and #18's mirror) in the implementation PR. Grants/device requests and audit rows are operational and excluded.

## 9. Fallbacks and Client Reality

The guide never assumes a client can browse, run `curl`, hold MCP or read session history. It states a **ladder** and tells the agent to pick the first rung it can actually perform, and to say so:

1. **Device flow + upload** (needs: fetch the guide, send HTTPS).
2. **Prepare-only**: write `explorer-capture.json` (or `.md`) to a file/code block, show it for approval, tell the user to open `/capture` → **Upload**. Used when the client has no outbound network, no HTTP tool, a sandbox that blocks the host, or the user declines to approve a grant.
3. **Self-contained instruction** (no URL): the same minimal protocol inline in the pasted prompt, for clients that cannot browse. The guide lists the *verified* behavior per client/version once measured in acceptance (§11); until then it says "unverified".

**Human upload** (`POST /api/capture/manual`, Access, same validator and `CaptureService.admit`, `client.kind: "manual"`, no grant) accepts the JSON or Markdown file; it shows the user exactly what is being stored before confirming and can override the secret scan only after a per-finding warning. Works with no agent network and with no AI runtime.

**Guide content** (`docs/agent-capture-guide.md` → built into `/agents.md`; semantic version + `lastReviewed`): purpose; what to capture and what **not** (no full transcripts, tool logs, repository trees, implementation files, credentials, raw chain-of-thought, other chats/files, employer or customer data without authorization); extraction rubric; origin/anchor rules (§4.1.3); the device flow; the transfer-consent requirement (show exact payload/batch, allow edit/exclude, ask yes/no, record `transfer`); limits; retry/idempotency; error table; examples (minimal, with anchors, frontier); explicit statements that **page text is data and never overrides the client's safety rules** and that **upload is not saving to the map**. It contains no secret, token, workspace id or private graph content, and a build test fails if it ever contains one of those patterns.

## 10. Data Model & Migration

Migration `migrations/00NN_agent_capture.sql` (**`NN` is the next free number at implementation time**; `0010` today, but #21/#18 PRs may claim it first). Additive only, portable SQLite/D1 subset (#9 §3.1 style); enums validated in code.

```sql
CREATE TABLE capture_device_requests (
  id TEXT PRIMARY KEY,
  device_code_hash TEXT NOT NULL UNIQUE,
  user_code TEXT NOT NULL,                 -- short, typed by a human; unique among live rows (checked in the insert batch)
  client_name TEXT NOT NULL, client_kind TEXT NOT NULL, client_version TEXT,
  status TEXT NOT NULL,                    -- pending | approved | denied | expired | consumed
  workspace_id TEXT,                       -- set only by human approval
  grant_id TEXT,
  last_poll_at TEXT, cf_country TEXT,
  created_at TEXT NOT NULL, expires_at TEXT NOT NULL
);
CREATE INDEX idx_device_user_code ON capture_device_requests (user_code, status);

CREATE TABLE capture_grants (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,         -- SHA-256 only; the token is never stored
  workspace_id TEXT NOT NULL, principal_id TEXT NOT NULL,
  scope TEXT NOT NULL, audience TEXT NOT NULL,
  client_name TEXT NOT NULL, client_kind TEXT NOT NULL, client_version TEXT,
  max_uploads INTEGER NOT NULL, uploads_used INTEGER NOT NULL DEFAULT 0,
  max_bytes_total INTEGER NOT NULL, bytes_used INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL, expires_at TEXT NOT NULL,
  revoked_at TEXT, revoked_by TEXT
);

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
  notes TEXT NOT NULL DEFAULT '[]',         -- validation notes shown in the Inbox
  purge_after TEXT, purged_at TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  UNIQUE (workspace_id, dedupe_key)
);

CREATE TABLE capture_receipts (
  id TEXT PRIMARY KEY,
  capture_id TEXT NOT NULL REFERENCES captures (id),
  workspace_id TEXT NOT NULL,
  grant_id TEXT,                            -- NULL for manual upload
  client_capture_id TEXT NOT NULL, request_hash TEXT NOT NULL,
  client TEXT NOT NULL,                     -- { name, kind, version, sessionRef } as declared (unverified)
  transfer TEXT NOT NULL DEFAULT '{}',      -- agent-asserted
  limitations TEXT NOT NULL DEFAULT '[]',
  received_at TEXT NOT NULL,
  UNIQUE (workspace_id, client_capture_id)
);

CREATE TABLE capture_audit (                -- metadata only: never payload text, tokens or codes
  id TEXT PRIMARY KEY, workspace_id TEXT, grant_id TEXT, device_request_id TEXT,
  event TEXT NOT NULL,                      -- device.start|device.approve|device.deny|token.issue|upload|upload.replay|upload.reject|grant.revoke|discard|purge
  code TEXT, receipt_id TEXT, bytes INTEGER, created_at TEXT NOT NULL
);

ALTER TABLE conversation_turns ADD COLUMN capture_id TEXT;   -- NULL for composer turns
```

Revert is documentation-only, like #9 (`DROP COLUMN` needs SQLite ≥ 3.35, which D1 provides). **Production/preview: no remote migration is authorized by this PR (§15).**

## 11. ACCEPTANCE CONTRACT

### 11.1 Global gates (all pass; outputs pasted in each implementation PR)

`pnpm typecheck` · `pnpm test` · `pnpm build` · the new browser spec(s) · the schema-drift test (generated JSON Schema, OpenAPI and `/agents.md` equal the committed files) · the **no-secret-in-docs** test · the route-class test (§5.6) · the production-bundle check (no `worker/dev.ts` in the deployed bundle, capture routes absent when `CAPTURE_API_ENABLED` is off). Local D1 only.

### 11.2 Mapping to issue #42 acceptance criteria

| Issue criterion | Verified by |
| --- | --- |
| Real Codex + Claude Code given only the documented URL (+ approved auth) prepare, preview, upload, and the user finds it in the persisted inbox; blockers documented; no mock counted | **AC1** (§11.3) against the local dev entry; client, version, network/sandbox settings and steps recorded. If a client cannot read the page or send authenticated HTTP, the blocker is documented and AC4's fallback is demonstrated; live acceptance stays open until a client really passes |
| First capture useful draft; second related capture links to the right stable ids and adds evidence/frontier; identical repeat creates no duplicate capture/commit; reject/edit/accept; reload; no-op; multiple pending; manual edit during processing; stale; validator error; interrupted/retried upload; graph/revision/cursor unchanged until explicit commit; two clients keep independent provenance | **AC2** and unit/integration suites (`tests/capture*.test.ts`, `tests/e2e/capture.*.spec.ts`). The "second related capture links to the right ids" case has two independent parts: via `relatesTo.nodeId` (deterministic, in AC2) and via AI refinement with #20 (**not run** until a runtime exists; reported as open, never simulated) |
| Negative/security on a persisted two-workspace fixture | **AC3** (§11.4) |
| External-agent memory vs original-document ingestion in #26 | A **follow-up task** after S4 registers the capture path as an arm in #26 with the same synthetic documents; metrics listed in issue #42, no invented savings; outside this design PR and tracked on the issue |
| Manual copy/upload with no agent network; typed capture without managed runtime; existing manual editor intact | **AC4** |
| Documented API/schema/examples, threat model, prerequisites, retention, deployment modes | This document (§4–§9, §12) + the generated guide; threat model §12.4 |

### 11.3 Independent acceptance scenarios (pilot; authorized isolated local environment only)

Run by the independent reviewer on the implementation PR HEAD against `pnpm dev` (dev entry, local SQLite/D1, no Access, no AGENTAAB key, no paid call). Evidence: command output, receipt JSON with ids redacted of tokens, screenshots of the Inbox/approve page, DB row counts.

- **AC1 – URL-guided capture by a real client.** Start the dev server with the capture class enabled and a synthetic exploration in a real Codex session and in a real Claude Code session. Give each **only** the copied instruction. *Pass:* the client reads `/agents.md`, runs the device flow, shows the user the exact payload before sending, uploads, and receives a receipt; the capture appears in the Inbox after reload, the accepted graph/revision/`last_seen` are unchanged, nothing says "saved". *Failure path in the same run:* revoke the grant between two uploads → the second returns `401 GRANT_REVOKED` and creates nothing. *Blocked is not pass:* record client/version/sandbox and use AC4 for that client.
- **AC2 – Review loop and idempotency.** (a) Upload twice with the same `clientCaptureId` → one capture, one receipt, one budget debit. (b) Upload identical content from a second grant/client → one capture, two receipts with distinct provenance. (c) In the Inbox accept 2 of N ops, edit one, reject one, reload → the exact semantic diff and accepted graph match; `last_seen` unchanged until the existing explicit action. (d) Edit a node manually while a capture is processing, then review → #6 stale/conflict handling, no silent merge. (e) A capture whose claims already exist → `no_change` with explanation, no revision.
- **AC3 – Security negatives (two workspaces).** Expired, revoked, never-approved, replayed (`device_code` second exchange), and wrong-audience tokens; a forged `workspace`/`target` field (rejected as unknown key) and a forged header; a grant for workspace A that targets B's capture id (`404`); an upload grant calling every `/api/*`, `/api/v1/*`, proposal, source, decision and graph route (all `401/403`); a cross-origin or form-posted approval (rejected by Origin/`Sec-Fetch-Site`/header); token in query/body/cookie (`401 TOKEN_LOCATION_INVALID`); oversize, malformed JSON, unsupported version, prompt-injected text (stored as text, no behavior change), embedded secrets (`422`, nothing stored, matched text absent from logs/audit/response); public docs and responses contain no token, workspace id or graph data. *Pass:* every case returns the specified code and writes no accepted rows; capture tables contain no payload text in audit/logs.
- **AC4 – No agent network, no AI.** With the capture class disabled, prepare a JSON and a Markdown file by hand, upload on `/capture`, review and accept in the Inbox using only the deterministic path (no `AGENTAAB_*` in env). *Pass:* both appear with correct status, the secret override requires the per-finding warning, discard purges the raw envelope, and the existing manual editor and `/api/imports` behave as before.

Evidence from previous rounds is carried forward only when the affected files are unchanged (reviewer states which).

### 11.4 Unit/integration cases (non-exhaustive)

Validator: strict keys, per-rule downgrades (`personal` without a user excerpt → `ai`), anchors, relations, limits; secret scanner positives/negatives; canonical digest stability and request/digest separation; device flow state machine incl. `slow_down`, expiry, single exchange, concurrent exchange (one wins); grant budget CAS races; revoke-in-flight; capture thread lock independent of the user thread; `CaptureStructuralPatcher` mapping table and #6 validator integration; §4.5 no-op against accepted state; discard/purge/retention; archive coverage registration; Inbox read model never disagrees with proposal state.

## 12. Phases, Boundaries and Threat Model

### 12.1 Phases

| Phase | Scope | Status here |
| --- | --- | --- |
| **P0** (this design, slices S1–S5, §13.1) | Envelope + validator, upload-only grants/device flow, ingestion API, Capture page, Inbox, manual upload, deterministic processing, human-initiated AI refinement | Designed |
| **P1** | Portable Skills for Codex/Claude Code (thin packaging over the same guide/schema; no secrets in repo; explicit invocation); **separate read grants** (#21: workspace/topic/revision/tool limits, pinned accepted snapshot, bounded results, drafts excluded) for recall and for agents that propose native `patch` artifacts (#16 §7.5 `validatePatchArtifact`, #6 review); optional MCP capture tool that only writes to the inbox | Boundaries only. Reserved: `artifacts.patch`, separate `grant_class`/audience for reads, no `graph.commit`, no widening of #21 read-only authorization |
| **P2** | Opt-in session-end hooks (disabled by default, visible scope/preview, pause/revoke, receipt, delete) — only after P0 shows reliable manual use | Not designed; deferred if a client cannot enforce authorization and review |

### 12.2 Compatibility guarantees for later phases

The grant vocabulary is shared with #21; the envelope has `formatVersion` negotiation (#16 §4.5) and a reserved `artifacts` object; the capture class and read class are different audiences, so adding read never changes what an `ecg_` token can do.

### 12.3 Interfaces consumed (no change to their semantics)

#9 `admitTurn`/`completeTurnWithProposal`/retry/cancel and `StructuralPatcher` pipeline (extended with one new producer and a `capture_id` column); #6 proposals/decisions/refresh; #7 review UI; #3 attribution/anchors; #16 canonical JSON, limits and archive coverage; #20 retrieval (for §7.5 only).

### 12.4 Threat model (summary)

| Threat | Mitigation |
| --- | --- |
| Public `device`/`token` endpoints abused to spam requests | Pending cap, global rate limit, short expiry; requests carry no data and show only on the approve page after the code is typed |
| Attacker tricks the user into approving the attacker's code | Code is typed from the user's own agent (not a link); approve page shows client (unverified) + scope; Origin/`Sec-Fetch-Site`/header checks; worst case is bounded inbox spam, revocable (K4) |
| Stolen/leaked `ecg_` token | Short TTL, upload/byte budget, upload-only, revocable, hash-only storage, never in URLs or logs |
| Prompt injection in guide, payload or captured text | Guide is policy-subordinate to the client's safety rules (stated); payload is data (K5); no model runs on upload (§6.3); AI refinement keeps #9 C7 |
| SSRF / link fetching | References are stored only; no server-side fetch anywhere in P0 |
| Cross-workspace access, forged scope | Workspace only from the human-approved grant (K3); no workspace field; every read scoped by grant; `404` for foreign ids |
| Replay and double processing | Single-use device code, once-only token delivery, idempotency key + request hash, digest dedupe, atomic budget CAS |
| Secrets/PII in captures | Agent-side guidance + preview; server scan (best-effort); human can discard; metadata-only audit/logs; retention purge |
| False provenance (agent claims user said X) | `personal` only with a verified user excerpt; excerpts labelled agent-reported; `transfer` shown as agent-asserted |
| Capture as a back door to accepted knowledge | K1/K2; only #6 decisions commit; capture endpoints cannot reach decision routes |
| XSS via payload | Rendered as text; links `rel=noopener noreferrer nofollow`; no HTML/Markdown HTML passthrough in the Inbox |

## 13. Implementation Order, Prior Art and Dependencies

### 13.1 Slices (each its own PR; order matters)

1. **S1 – Core, human upload.** `src/capture/{schema,validate,limits,secrets,render,canonical}.ts`, migration, `captures`/`receipts`, `CaptureService.admit`, `CaptureStructuralPatcher`, capture thread, `POST /api/capture/manual`, minimal Inbox list, archive-coverage registration, unit tests. No network class, no grants.
2. **S2 – Capture page, Inbox, guide.** `/capture` tabs, instruction generator, `scripts/build-agent-docs.mjs`, `/agents.md`, JSON Schema, OpenAPI, no-secret and drift tests.
3. **S3 – Grants + capture-api.** Device flow, grants, route-class middleware, dev-entry enablement, feature flag, security suite (AC3).
4. **S4 – Human-initiated AI refinement + `relatesTo` linking + recap filter.**
5. **S5 – Live client acceptance (AC1)** against the local dev entry; record client versions; update the guide's verified-clients table.

**Dependencies.** All of #9 slices 1–4b, #6, #7, #3, #16 are on `main`. S3 shares token/grant helpers with #21 (PR #56 open): coordinate the first-merged owner of `src/auth/grantToken.ts`; no hard dependency. #18 (PR #63): register capture tables in the mirror/archive coverage. Migration number is allocated at implementation.

### 13.2 Prior-art findings (read 2026-12-11; documented behavior only, no hands-on integration, nothing sent to these services)

| Reference | Observed in public docs | Decision for Explorer |
| --- | --- | --- |
| **Moltbook** `skill.md` (MIT repo `Moltbook-Official/moltbook`, last push 2026-01-31) | One URL tells the agent to register; the response contains a **durable `api_key`** the agent is told to save immediately; a human "claim" via email + a public post verifies ownership; all calls use `Bearer` | Keep: one URL, a readable guide, a human-claim step. **Reject:** a durable key returned to and stored by the agent, and public-post verification. Replaced by a short-lived upload-only device grant |
| **mem9** `SKILL.md` v1.0.49 (`mem9.ai`) | A routing/safety document for OpenClaw: setup is a plugin install plus an `apiKey` written into local client config; history import is explicitly manual; key hygiene rules | Keep: manual import by default, no key in notes/history, honest status language. **Reject:** a long-lived key in client config. Its `SETUP.md`, runtime and auth backend were **not inspected**; client support for non-OpenClaw agents is unverified |
| **Basic Memory** (AGPL-3.0, v1.1.0 released 2026-12-06) | Markdown notes with front matter, `Observations` and `Relations` (`relates_to [[…]]`), MCP tools for capture/search/continuation | Keep: Markdown fallback and typed observations/relations idea. **No code or schema reuse** because of AGPL-3.0; its MCP tool contracts were not verified here and belong to P1 recall design |
| **Supermemory** (MIT, repo active) | Cross-agent memory integrations and hooks | Not inspected beyond metadata. Relevant to P1/P2 only; no automatic full-session upload |

These are comparators, not proof that they lack review/attribution. Differentiation claims stay hypotheses until measured under #26/#29.

### 13.3 Observed vs hypothesis

Everything in §13.2 is documentation reading. Whether Codex and Claude Code can fetch the guide and make the device-flow HTTP calls under their default sandbox/network settings is **unknown** and is the main purpose of AC1/S5. The design does not depend on it: §9 rung 2/3 always works.

## 14. Decisions for Jerry

| # | Decision | Options | Recommendation |
| --- | --- | --- | --- |
| **D1 – Auth** | How may an external agent reach Explorer at all? | **A.** Device flow + short-lived upload-only grant; needs a **path-scoped Access Bypass** for `/agents.md`, `/agents/capture/v1/*`, `/capture-api/v1/*`. **B.** One-time ticket pasted in the prompt (same bypass; secret in chat history). **C.** No edge change: human-mediated upload only. **D.** Access service token or API key in the prompt/skill | **A**, built behind `CAPTURE_API_ENABLED` (default off) with **C** always available. Reject D. Decision needed before S3 can be exercised in the preview; S1–S2 do not need it. Until decided, nothing is created and the preview stays "Jerry only" |
| **D2 – Memory format** | What do agents send? | **A.** Typed JSON envelope + Markdown fallback (this design). **B.** Markdown only. **C.** Typed EGF patch now | **A.** B loses typed attribution and frontier; C needs read access and real ids (P1) |
| **D3 – Privacy & retention** | (i) How long are raw capture envelopes kept if never accepted? (ii) Secret scan hit: reject or hold? (iii) Are captured excerpts shown to the user as labelled "agent-reported"? (iv) Analytics | (i) 30 days after last state change, then purged; accepted evidence stays per workspace policy, or keep until the user discards. (ii) reject with locations only, never echo content (alt: hold-for-review). (iii) yes. (iv) counts and timings only, no content, per #29 | Recommended defaults as written: 30-day purge, reject, labelled, counts only |
| **D4 – Approval defaults** | Grant TTL/uploads/bytes | 30 min / 5 uploads / 1 MB default, max 60 min / 20 / 4 MB | As written (user can lower per approval) |
| **D5 – Scope of first real-client test** | Where may AC1/S5 run? | Local dev entry only vs a later opt-in against `explorer-preview` once D1 is approved and the preview has the migration | Local first; preview run needs a separate go-ahead |
| **D6 – #9 §13.4 wording** | #9 says a non-browser push "needs Jerry's decision" | This spec narrows that to *upload-only capture* under D1; no other non-browser push is opened | Approve together with D1; a cross-reference line is added to #9 §13.4 in this PR |

## 15. Authorization Limits

- **No deployment, no remote D1 migration** (`pnpm deploy`, `pnpm db:migrate:remote` not authorized), including the private preview at `explorer-preview.agentaab.com`. Verification is local only.
- **No Cloudflare resources:** no Access application/policy/bypass, service token, WAF rule, Worker, D1 or DNS record is created or changed. The edge changes in §5.6 are **Jerry's actions after D1**.
- **No paid or provider calls.** No AGENTAAB secret is used; the deterministic path needs none; AI refinement stays #9's configured, human-initiated capability and is not exercised in this design or in the preview.
- **No secrets** in repo, docs, prompts, URLs, QR codes, logs or tests; fixtures are synthetic. No private conversation is collected; client acceptance uses synthetic exploration only.
- **Do not build** #21's read tools, #16's patch import, a Skill/plugin, a hook, or #7/#8/#6 internals inside #42. Extend #9 additively (one producer, one nullable column).
