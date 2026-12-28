# Spec/TD: local memory backfill CLI (#110 slice B)

**Status:** design for issue [#110](https://github.com/jerryleooo/explorer/issues/110) slice B. It is referenced from [`spec-agent-capture.md` §17](./spec-agent-capture.md#17-continuous-capture-and-backfill-110). Owner decisions **#110 J1–J6** (#110 §6) are taken as given. They are not #95's J1–J3 in [`spec-agent-capture.md` §16.11](./spec-agent-capture.md#1611-decisions-for-jerry-open-recommendations-not-decisions). Checked against `main` @ `15ae7a95` (2026-12-12). Docs only: nothing here is implemented, deployed, migrated or published.

**One sentence.** The person runs a small CLI from their own Explorer checkout. It lists their local Claude Code memory **by project name and file name only**, lets them tick up to 20 files, reads only those, screens them for secrets and shows the exact payloads. After one **yes** it runs the existing #42 device flow and uploads one memory per request, as a typed `explorer-capture` 1.0 envelope with one item, into the review queue. Every upload ends as a pending proposal that only an explicit accept in Graph Diff can put into the map.

**What it reuses unchanged:** the device flow and capture grant (#42 §5), `/capture-api/v1` (§6), the typed envelope and its validator (§4.1, `src/capture/validate.ts`), server-side secret screening (§4.1.9, as a backstop), processing into a #9 turn and #6 proposal (§7), Graph Diff review (#7) and the activation path (#29). **What it adds:** a zero-dependency local package, one front-end landing rule (§8, B3) and docs. **No API, schema, Worker or D1 change**, and **no migration** (§9).

## 1. Boundaries (from #110 §3 and §6)

- **Only the person runs it (#110 J1).** The agent never runs the CLI and never lists other projects. The guide says "tell the person to run it". The agent rule from slice A stays: the current conversation, or a project the person names.
- **No silent scanning.** Discovery runs only when the person starts the command. It reads **directory entries only** (names, sizes, modification times) before selection. File contents are read only for ticked files (§4, AC-B2).
- **Review queue only.** There is no auto-accept, no flag that skips review, and no write to accepted state (#42 K1).
- **Rule 2 unchanged (#110 J3).** Nothing is sent before the person types `yes` to the exact previewed payloads. There is **no `--yes` flag**, so the confirmation cannot be scripted away. Tests drive stdin.
- **At most 20 per approval, one memory per upload (#110 J6).**
- **Credentials:** the grant token lives only in process memory. It is never printed, written to a file or log, or put in a URL, and it is revoked when the run ends (§6.4, AC-B8).
- **Out of scope:** MCP and the long-lived credential (slice C, #110 J2), hooks (slice D, #110 J3), npm publish (#110 J4), deploys, remote migrations, paid calls and real user data. §10 reserves interfaces for C and D.

## 2. Research: where the memories are (verified on 2026-12-12)

Verified on one macOS machine by inspecting **structure only**: directory shapes, file-name patterns and frontmatter key names. No memory content, project name or path from that machine appears in this document or in the fixtures.

| Source | Location and format | Verified | Used by B |
| --- | --- | --- | --- |
| **Claude Code** (2.1.330) | `~/.claude/projects/<encoded-cwd>/memory/`. `<encoded-cwd>` is the session's absolute working directory with every character outside `[A-Za-z0-9-]` replaced by `-` (so `/` and `.` both become `-`, e.g. `/a/b/.c` → `-a-b--c`). The encoding is lossy. Each memory is `<slug>.md` with YAML frontmatter: top-level `name`, `description`, `metadata`, where `metadata` holds `type` (`user` / `feedback` / `project` / `reference`) and, on most files, `node_type: memory`, `modified` and `originSessionId`. The body is Markdown. `MEMORY.md` is an index whose lines read `- [Title](slug.md) — hook`. Folders without memories have no `memory/` directory. Observed: 54 project folders, 8 with `memory/` (0–10 files each), files ≤ 1.5 KB | **Verified** (structure) | Yes: the default source |
| Other Claude config roots | `CLAUDE_CONFIG_DIR` relocates `~/.claude`. A second root on the same machine (a wrapper's config dir) had `projects/` but no `memory/` folders | Verified (structure) | Yes: `--claude-dir <path>` and `CLAUDE_CONFIG_DIR` are honoured |
| **Codex** | `~/.codex/memories_1.sqlite` (or `$CODEX_HOME`): an internal SQLite pipeline (`stage1_outputs` keyed by `thread_id` with `raw_memory` / `rollout_summary`, a `jobs` table, `consolidation_progress`). There is **no per-project layout**, no documented format, and 0 rows on the inspected machine. No `memories/` folder of files was found | **Unverified** as a memory format; only the schema was seen | **No** automatic discovery (BJ2). The person can export or collect notes and pass them with `--dir` |
| Any folder the person names | `--dir <path>` (repeatable): `*.md` / `*.markdown` / `*.txt` directly inside it, not recursive | n/a | Yes: the generic source, and the drop-in point for D's local drafts (§10) |

The Claude Code format is not a documented public contract. The adapter therefore tolerates missing or extra frontmatter keys (§5.2) and records the Claude Code version it was tested with in `packages/capture-cli/README.md`. A file without frontmatter is still offered, with its file name as the title.

## 3. Where it lives and how it runs (#110 J4)

- **Package:** `packages/capture-cli/`, with `"private": true`, **zero dependencies** (Node built-ins only: `fs/promises`, `readline`, `crypto`, `fetch`), `"type": "module"`, `"engines": { "node": ">=22.18" }` and `"bin": { "explorer-capture": "bin/explorer-capture.mjs" }`. It is not part of the app bundle and is not listed in `pnpm-workspace.yaml`, so `pnpm install` is unaffected.
- **Source:** `packages/capture-cli/src/*.ts`, written with **erasable TypeScript only** (no enums, namespaces or parameter properties) and explicit `.ts` import extensions. Node ≥ 22.18 runs it directly with built-in type stripping, with no build step. `bin/explorer-capture.mjs` checks the Node version (a clear message below 22.18), then imports `../src/main.ts`.
- **Shared rules, not copies:** the CLI imports the server's secret shapes from `src/capture/secrets.ts` (`scanText`, `scanForSecrets`), which has no imports. B1 adds a test that imports that file under plain `node` so it stays importable. It imports the size limits (`CAPTURE_LIMITS`, `CAPTURE_MD_FORMAT`, `CAPTURE_FORMAT_VERSION`) from `src/capture/limits.ts`, which is also import-free today. The same plain-`node` import test keeps both files that way.
- **Run (from the checkout root, or anywhere with an absolute path):**

  ```
  npx ./packages/capture-cli --origin https://<your-explorer-host>
  npx /path/to/explorer/packages/capture-cli --origin http://localhost:5173
  ```

  Probe on 2026-12-12 (npm 11.20, Node 26.11): `npx <folder>` on a private zero-dependency package with a `bin` runs it from another working directory and from the checkout. The package imported `src/capture/secrets.ts` through the symlinked folder and flagged a planted token. **No npm publish** (#110 J4, separately approved later).
- **Always-works form.** `npx <folder>` relies on npm linking the folder. With a user config of `install-links=true`, npm copies it into `node_modules`, where Node refuses type stripping and `../../src/...` no longer resolves. The README and `--help` therefore also give `node packages/capture-cli/bin/explorer-capture.mjs --origin …`, which needs no npm at all.
- **Typecheck:** the CLI's tests live in `tests/captureCli*.test.ts` (vitest's existing `tests/**/*.test.ts`), and `tsconfig.node.json` compiles `tests`. They import the CLI's `.ts` files with explicit extensions, so B1 changes **`tsconfig.node.json`** rather than adding a separate project: add `"packages/capture-cli/src"` to `include` (`src/capture/secrets.ts` and `limits.ts` are already covered by `"src"`), and set `allowImportingTsExtensions: true` (the base config already has `noEmit`). `erasableSyntaxOnly` is **not** turned on for the node project, because existing `src` code uses parameter properties (e.g. `CaptureStructuralPatcher`); strippability of the CLI and the two shared files is enforced instead by AC-B1 actually running them under plain `node`. Without this, `tsc -b` fails with TS5097 (a `.ts` extension in an import) and TS6307 (a file outside the composite project's list); the reviewer reproduced both in an isolated project. `pnpm typecheck` then covers the package and its tests.

### 3.1 Command surface

```
explorer-capture --origin <url> [--claude-dir <path>] [--dir <path>]... [--list] [--open] [--receipt <file>]
```

| Flag | Meaning |
| --- | --- |
| `--origin` | **Required for an upload run**; not needed for `--list`, `--help` or `--version`, which make no network call. The Explorer to upload to. It must be `https://`, or `http://` on `localhost` / `127.0.0.1` / `[::1]` (the same rule as the server, `worker/captureApi.ts:63`). There is no default host, so a run never goes somewhere the person didn't type |
| `--claude-dir` | Claude config root. Default `$CLAUDE_CONFIG_DIR`, else `~/.claude` |
| `--dir` | An extra folder of notes. Repeatable. Disables nothing else |
| `--list` | Print the project and file list and exit. It reads no file content and makes no network call |
| `--open` | Open `verificationUri` in the default browser (`open` / `xdg-open` / `start`). Default: print it |
| `--receipt` | Also write the receipt table as JSON to this path: capture ids, titles, statuses and links only. **No token, no code, no memory content** |

`--help` and `--version` exist. There is deliberately no `--yes`, no `--all`, no "send anyway" for secrets, and no flag that keeps the grant after the run.

## 4. The run, step by step

1. **Discover (no content read).** For each source, list directory entries only. Claude Code: `readdir(<root>/projects)`, then for each entry `readdir(<entry>/memory)` if it exists. A `memory/` folder with no `.md` file other than `MEMORY.md` produces **no project row**. `--dir`: `readdir(<dir>)`. `MEMORY.md` is skipped and never opened (BJ1). Sessions (`*.jsonl`) and anything outside `memory/` are never listed. Symlinks are not offered.
2. **Show names and titles.** The list is grouped by project. The project label is the **raw folder name**, because the encoding is lossy (a `-` in a real directory name cannot be told apart from a separator). The encoded home prefix is removed when it matches the encoded `$HOME`: `-Users-me-dev-side-projects-explorer` → `dev-side-projects-explorer`. If two labels collide, they get a stable `#2`, `#3` suffix in sorted folder order. Each file is numbered, and its title is the **humanised file name**: `.md` dropped, `_` and `-` turned into spaces, a leading type word kept (`feedback_testing.md` → "feedback testing", `prefer-squash-merges.md` → "prefer squash merges"). Size and modified date are shown. Nothing else is.
3. **Tick.** At the prompt `Select (e.g. 1-3,7  ·  p2 = all of project 2  ·  q = quit):` the person enters numbers or ranges. More than 20 is refused with "Pick at most 20 per approval (you picked N). Run again for the rest." (#110 J6). An empty selection exits with nothing done.
4. **Read only the ticked files.** Each ticked file is read once, through the file-access port (§5.1), and parsed into a title (frontmatter `name`, else the humanised file name), `description`, `metadata.type` if present, and a body (the Markdown after the frontmatter). `originSessionId` and `modified` are **not** forwarded (no session ids leave the machine).
5. **Build the payloads** (§5.2) and **screen locally** (§5.3). A memory with a finding is **excluded** and shown as `excluded: possible <kind> at <path>` (e.g. `items[0].body`), never with the matched text. The person can fix the file and run again. There is no override.
6. **Preview, adjust kinds, confirm.** For each remaining memory: its number, title, project label, the proposed item **kind** (§5.2, BJ3), size in bytes, and `v <n>` to print the **exact JSON** that will be sent. `k <n> <kind>` changes a kind (one of `question`, `hypothesis`, `finding`, `evidence`, `decision`, `unresolved`), and `x <n>` drops a memory from the batch. Then: `Upload N memories to <origin> for review? They will not change your map until you accept them in Explorer. Type yes to continue:`. Anything but `yes` (case-insensitive, trimmed) exits with nothing sent and **no device request created** (AC-B5).
7. **Connect (existing device flow).** `POST /capture-api/v1/device` with `{"client":{"name":"Explorer capture CLI","kind":"cli","version":"<pkg version>"}}`. The CLI prints:
   - `Open <verificationUri> and enter <userCode>` (or opens it with `--open`).
   - `In Explorer, choose "Up to <M> uploads"`, where M is the smallest of 1/3/5/10/20 that is ≥ N. This mirrors the approval form (`web/components/AgentConnect.tsx:143`); the CLI cannot set the budget (#42 K3), see BJ5.
   - `Code expires in <expiresIn> s.`

   It then polls `POST /capture-api/v1/token` at `interval`, honouring `slow_down`. `access_denied` or `expired_token` → exit with nothing sent (AC-B6). `503 CAPTURE_DISABLED`, a 404 or a non-JSON answer → exit with "This Explorer does not accept connections from tools. Use Capture → Upload a capture file with the files listed below." (rung 2, #110 J5), naming the ticked files.
8. **Check the approved budget before sending (resume model, S3).** The token response carries `limits.maxUploads`. If it is **below N**, nothing is sent yet. The CLI says "You approved <B> uploads for <N> memories" and asks the person to drop memories (`x <n>`) until N ≤ B, or `q` to stop (the grant is then revoked). Nothing is ever sent past the budget, and no run ends half-sent because of the budget.
9. **Upload sequentially.** One `POST /capture-api/v1/captures` per memory, `Content-Type: application/json`, bearer in the header only. Dispatch is on the response's **`error.code`, never the HTTP status** (`GRANT_BUDGET_EXHAUSTED` and `RATE_LIMITED` are both 429; `GRANT_REVOKED`, `GRANT_EXPIRED` and `TOKEN_*` are 401):
   - `202`, or `200` with `replayed: true` → received.
   - `duplicate: true` → "already received earlier" (no new capture).
   - `PARALLEL_LIMIT` → retry after 1 s, at most 3 times.
   - `RATE_LIMITED` → wait `retryAfterSeconds`.
   - `POSSIBLE_SECRET` (the server backstop) → mark that one excluded and continue.
   - Other `SCHEMA_INVALID` / `INPUT_TOO_LARGE` → mark failed with the code and continue.
   - `IDEMPOTENCY_KEY_REUSED` (same `clientCaptureId`, different body in this grant, which can only mean the file changed mid-run) → mark failed and continue.
   - `INSECURE_TRANSPORT`, `TOOL_NOT_GRANTED` or `CAPTURE_DISABLED` → stop: the setup is wrong for every remaining upload.
   - **Default:** any other code, a `5xx` without a code, a non-JSON answer, a network error, or `PARALLEL_LIMIT` after its 3 retries → retry once after 2 s. If it fails again, mark that memory failed with the code (or `NETWORK`) and continue. Three failures in a row stop the run, with the rest listed "not sent".
   - `GRANT_BUDGET_EXHAUSTED`, `GRANT_REVOKED`, `GRANT_EXPIRED`, `TOKEN_*` → stop. The rest are listed as "not sent".
10. **Follow status (bounded, within the server's rate).** The server allows **30 `capture_status` calls per minute per grant** (`STATUS_PER_MINUTE`, `worker/captureApi.ts`). The CLI polls the not-yet-settled captures **round-robin with at most 25 calls per minute in total** (one call every 2.4 s, whichever capture is next), until each is `ready`, `no_change` or `failed`, for at most 90 s overall. `RATE_LIMITED` on this route waits `retryAfterSeconds`. Captures still processing at the end are reported as "received, still organizing". Status calls do not use upload budget.
11. **End access.** `DELETE /capture-api/v1/grant`, always, including after an error or Ctrl-C (a `finally` plus a `SIGINT` handler). The token is dropped from memory.
12. **Receipt.** A table with title, status (received / draft ready · not in your map yet / nothing new / failed: code / excluded: reason / not sent / already received earlier) and one link per received capture: `<origin>/?intent=capture&capture=<captureId>`, which B3 resolves (§8). The last line is "Nothing is in your map until you accept it in Explorer." The exit code is 0 if everything selected was received, 2 if some were excluded, failed or not sent, and 1 on a usage or connection error.

**Reruns.** Idempotent replay is scoped to one grant (`(workspace, grant, clientCaptureId)`, `captureService.ts`). A rerun is a new approval, so a memory received in an earlier run comes back `duplicate: true`. That creates no new capture or proposal, but **it still uses one upload of the new budget**, because the debit happens before the content check. The receipt's "not sent" list is what to tick on a rerun. The CLI does not keep a local resume file.

## 5. Components

All of these live in `packages/capture-cli/src/`. Every module except `fsPort.ts` and `main.ts` is pure and unit-tested.

### 5.1 File-access port (`fsPort.ts`)

The **only** module that imports `node:fs`. Interface:

```ts
interface FileAccess {
  listDir(path: string): Promise<Array<{ name: string; isDir: boolean; isFile: boolean; isSymlink: boolean; size: number; mtimeMs: number }>>; // readdir + lstat only
  exists(path: string): Promise<boolean>;                                                                 // lstat only
  readText(path: string, maxBytes: number): Promise<string>;                                              // the only content read
}
```

Discovery offers only entries with `isFile && !isSymlink` (from `lstat`, which does not follow links). `readText` refuses files over `maxBytes` (64 KB; observed memory files are ≤ 1.5 KB) and **refuses symlinks** (`lstat`), so a link inside `memory/` cannot pull in another file. Discovery receives a `FileAccess` that has no `readText` at all (a type-level split, `ListingAccess`), so a discovery bug cannot read content. A lint-style unit test greps `packages/capture-cli/src/` and fails if any file other than `fsPort.ts` imports `node:fs`, `fs` or `fs/promises`.

### 5.2 Sources and payload (`sources/claudeCode.ts`, `sources/dir.ts`, `payload.ts`)

- `MemorySource` interface (also the seam for C and D, §10): `list(listing: ListingAccess): Promise<Candidate[]>` and `read(candidate, access: FileAccess): Promise<Memory>`. A `Candidate` has `{ id, sourceKind: "claude-code" | "dir", projectLabel, fileName, title, size, mtime }`, and `title` is derived from the file name only.
- `Memory` is `{ title, description?, body, memoryType?: string }`. Frontmatter parsing is a strict, minimal YAML subset: `key: value` lines and one level of indented `metadata` keys. Anything else is treated as body text, never evaluated.
- **Payload: a typed `explorer-capture` 1.0 JSON envelope with exactly one item per memory** (BJ3, pending Jerry), serialised with `JSON.stringify`, so no hand-written YAML is involved:

  ```json
  {
    "format": "explorer-capture",
    "formatVersion": "1.0",
    "clientCaptureId": "cli-<first 32 hex of sha256(sourceKind \n projectLabel \n fileName \n body)>",
    "title": "<memory title, ≤ 160 chars>",
    "client": { "name": "Explorer capture CLI", "kind": "other", "version": "<pkg version>" },
    "transfer": { "previewedToUser": true },
    "items": [{
      "id": "m1",
      "kind": "<proposed from metadata.type, confirmed or changed by the person in the preview>",
      "title": "<memory title>",
      "body": "<description, blank line, memory body; ≤ CAPTURE_LIMITS.itemBody (8,000 chars)>",
      "origin": "unknown",
      "references": [{ "label": "Claude Code memory", "citation": "<projectLabel> · <fileName>" }]
    }]
  }
  ```

- **Provenance (S1, settled here).** The project label and file name go in `items[0].references` (`label`, `citation`), which the schema already allows. A `--dir` note uses `label: "Local note"`. `transfer` carries only `previewedToUser: true`, the only keys `transfer` accepts being `previewedToUser`, `userEdited` and `excludedByUser`. `client.sessionRef` is not used. References are part of the content digest, so the same text in two projects becomes two captures. That is intended, because their provenance differs.
- **Kinds (BJ3).** The proposed kind comes from a fixed table that the preview shows next to each memory: `feedback` → `decision`, `project` → `finding`, `reference` → `evidence`, `user` → `finding`, no type → `finding`. The person can change any kind with `k <n> <kind>` before `yes`. The proposal is a visible default the person confirms, never a silent guess (#42 K6). `origin` is always `unknown`: the CLI cannot tell who held a belief, and `personal` would need an anchor quote.
- **What the server makes of it.** A typed item becomes one claim through `CaptureStructuralPatcher` (`decision` → a finding whose title is the item title and whose text starts with `Decision: `, `unresolved` → a question). So each memory yields a non-empty draft unless the same claim is already in the map (`no_change`). The Markdown fallback (§4.2) is **not** used: its importer (`src/import/heuristicExtractor.ts`) keeps only lines prefixed `Question:`, `Finding:` and the like, and prose memories produce **0 nodes** there (measured by the reviewer on synthetic bodies). Most memories would come back "nothing new".
- A memory whose title or body exceeds `CAPTURE_LIMITS` (`limits.ts`) is excluded locally with "too long (n > limit)", never truncated silently.
- `excerpts` are not sent: a memory is the person's or the agent's summary, not a quoted exchange.
- Every payload is validated **with the real `validateCapture`** in unit tests (AC-B4), not against a copied key list.

### 5.3 Local screening (`screen.ts`)

The CLI runs `scanForSecrets` from `src/capture/secrets.ts` on **the same envelope object it will send**. That covers `title`, `client`, `transfer` and every item field including `references`, so the file name and project label are screened too. This is the shape the server screens (`scanForSecrets(submitted)` in `validate.ts`), so findings carry the same `{ path, kind }` (e.g. `items[0].body`). A hit excludes that memory and reports only path and kind. The server's `POSSIBLE_SECRET` check stays as the backstop (§4 step 9). Because the rules are shared, a server-side shape added later reaches the CLI without a second list. AC-B3 asserts that both agree on the fixture.

### 5.4 Transport (`transport.ts`)

`CaptureTransport` interface: `connect(): Promise<Session>` and `upload(session, payload): Promise<Receipt>`, plus `status(session, captureId)` and `end(session)`. B ships `DeviceGrantTransport` (§4 steps 7–10) over `fetch`. Slice C adds a second implementation for its long-lived credential (§10) without touching discovery, preview or screening. The token is a field of the closed-over `Session` and never leaves the transport module. Error messages are built from response codes, never from request headers.

### 5.5 Prompts (`prompt.ts`)

Plain `readline` on stdin/stdout. Commands at the preview: `v <n>`, `k <n> <kind>`, `x <n>`, `yes`, `q`. It works with piped stdin (tests) and in a TTY. No colours are required, and `NO_COLOR` is honoured.

## 6. Security and privacy

1. **Reads:** directory entries before selection; only ticked regular files after it; no symlinks; nothing outside the chosen roots; `MEMORY.md` and sessions never. This is enforced by the type split and the fs-import test, and proven by AC-B2.
2. **Sends:** only the previewed bytes, after `yes`, to the typed `--origin`. No analytics or telemetry, and no other host.
3. **Secrets:** local screening before the preview, so excluded memories are never shown as sendable. The server re-screens.
4. **Token:** held in memory, sent only in `Authorization`, revoked at the end (`DELETE /grant`), never logged. AC-B8 greps stdout, stderr, the receipt file and the fixture home for `egt_` / `edc_`.
5. **Workspace:** decided by the person's approval in the browser (#42 K3). The CLI never names one.
6. **Writes on disk:** none, except the optional `--receipt` file.

## 7. Limits (#110 J6) and what the server already allows

- `CAPTURE_GRANT.maxCallsHard = 20` and `ttlMaxS = 3600` (`src/agentTools/catalog.ts`). The approval form already offers "Up to 20 uploads" and up to 60 minutes. A batch of 20 therefore needs **no server change**: one approval, 20 sequential uploads, each debiting one call.
- Default approval is 5 uploads and 30 minutes. The CLI tells the person which budget to pick (§4 step 7) and, if the approved budget is lower, asks them to shrink the batch **before** sending anything (§4 step 8).
- Timing: 20 uploads of a few KB each, sequential, well inside 30 minutes. Status polling is capped at 25 calls per minute in total (§4 step 10), under the server's 30.
- A rerun costs one upload per memory already received earlier (§4, Reruns).
- **Raising any limit above 20 is out of scope.** It would be a #42 D4 change (catalog constants and approval form options; still no migration, since `max_calls` is an existing column).

## 8. Graph Diff link (B3, front end only)

Today the receipt's `reviewUrl` is `/?intent=capture&capture=<id>`. `Landing` (`src/capture/landing.ts`) ignores `capture` and opens the Capture tab, and the capture grant cannot read proposal ids (#42 K4). B3 makes the person's signed-in browser resolve it (BJ4):

- `resolveLanding` stays synchronous and pure. It gains an input `captureId` and one resolution, `"capture-lookup"`, returned when `intent=capture`, a `captureId` is present and the graph has loaded or failed. `capture=` without `intent=capture` is ignored (plain Home, as today).
- `Landing` then fetches `GET /api/capture/captures/:id` (Access session, existing route, returns `proposal`). It maps the result through a second pure function, `resolveCaptureLink(view, nodeCount)`, unit-tested on its own:

| Capture state | Workspace with nodes | Empty workspace (S4, settled here) |
| --- | --- | --- |
| `ready`, `proposal.status = "open"` with `opCounts.pending + opCounts.conflict > 0` (including stale, and including partly accepted, i.e. `opCounts.accepted > 0`) | `/map?view=diff&compare=input:<proposalId>&layer=all&mode=diff` | the same Graph Diff. After the explicit accept, #95 O3's first-map switch (§16.6) shows the map |
| `received` / `processing` | Capture → *From an agent*, that Recent row highlighted and followed | Home first-memory card, which already follows receipts (§16.4), with that capture's receipt shown |
| `ready`, `proposal.status` is `"accepted"`, or any other non-open status with `opCounts.accepted > 0`, or `"open"` with nothing pending or in conflict and `opCounts.accepted > 0` | `/map` | `/map` |
| Fallback to the Recent row (or the Home card's receipt): `ready` with `proposal.status` in `discarded` / `superseded` / `no_change` and `opCounts.accepted = 0`; `ready` with an `open` proposal whose ops are all rejected (`pending + conflict = 0`, `accepted = 0`); `ready` with `proposal = null`; capture `no_change`, `failed`, `discarded` | the Capture Recent row with its existing label | the Home card's receipt with its existing label |
| 404, or the fetch fails | the existing `/?intent=capture` resolution, plus the notice "That capture was not found in this workspace" (404) or "Could not load that capture" (failure) | same |

- **Intended consequence:** every `reviewUrl` an agent prints (not only the CLI's) now opens that capture's Graph Diff when it is ready, instead of the Capture tab.
- Files: `src/capture/landing.ts`, `web/App.tsx` (`Landing` only), and the Recent row highlight in the Capture tab component and the Home card. No API change.

## 9. API, data and migration

- **No API or schema change.** B uses `POST /capture-api/v1/device`, `/token`, `/captures`, `GET /captures/:id` and `DELETE /grant` as they are, plus the human `GET /api/capture/captures/:id` in B3. Payloads use only fields the 1.0 schema already accepts (`items[].references` for provenance, `transfer.previewedToUser`); AC-B4 proves it with the real validator.
- **No D1 migration.** No table or column is added. Limits are the existing constants.
- **No Worker change.** B3 is front end only.
- **Archive (#79) audit (B2).** Checked against `main` @ `4ecddb7b`. (1) #110 adds **no table or column**, so the three capture tables (`captures`, `capture_receipts`, `capture_device_requests`) are the only storage a CLI upload touches. All three are in `EXCLUDED_TABLES` (`src/interchange/archive/codec.ts`), and the coverage test in `tests/interchangeArchive.test.ts` fails on any table in neither list, so no silent gap appears. (2) CLI captures are ordinary captures (`client.name = "Explorer capture CLI"`), so the #79 consequence applies unchanged: export/restore drops unprocessed envelopes and receipts; drafts already turned into #6 proposals travel through the existing archive paths; `conversation_turns.capture_id` stays an implicit column, so a restored turn is a plain turn. (3) A receipt link `?capture=<id>` for a capture that did not survive a restore is a 404, which B3 turns into the "That capture was not found" notice and the plain capture landing, so nothing breaks. (4) The CLI keeps no local state (no resume file), so there is nothing else to archive. (5) For C/D: a long-lived upload credential (#110 J2) will add its own table; it must be listed in `EXCLUDED_TABLES` like `agent_tool_grants` (hash and budgets, never exported), and the closing of #79 (archiving captures with a sensitive-data warning) should land before continuous capture ships, because pending raw envelopes then accumulate. No change is made here.

## 10. Room for C and D (interfaces only)

- **C (MCP, #110 J2 long-lived upload-only credential):** adds a `CaptureTransport` implementation and, if wanted, an `explorer-capture connect` subcommand that installs the MCP entry with consent. Discovery, screening, preview and the receipt are reused unchanged.
- **D (hooks, #110 J3 local drafts):** designed in [`spec-capture-hooks.md`](./spec-capture-hooks.md). Drafts list memory file names only (no content), and the person confirms a batch with a new `--drafts` source rather than `--dir`, because the trigger must reach the payload (D §3, §7). The list, tick, preview and `yes` are this slice's, so `/agents.md` rule 2 holds.
- **Codex:** a `sources/codex.ts` adapter is added only after the format is documented or verified (BJ2). The `MemorySource` interface needs no change for it.

## 11. Slices and file coordination

| Slice | Scope | Files | Depends on | Exit gate |
| --- | --- | --- | --- | --- |
| **B1 CLI core (offline)** | Package scaffold, bin, Node check, fs port, Claude Code + `--dir` sources, `--list`, selection, typed payload with kind table and `k`/`x`, local screening, preview, `yes` gate, receipts model. **No network** | `packages/capture-cli/**`, `tsconfig.node.json` (one include entry + `allowImportingTsExtensions`), `tests/captureCli*.test.ts`, `tests/fixtures/capture-cli/**` | — (parallel with A) | AC-B1, AC-B2, AC-B3, AC-B4, AC-B5 (`no`/`q` legs), AC-B10 |
| **B2 Transport** | `DeviceGrantTransport`, budget check before sending, sequential upload with code-based dispatch, rate-capped status follow, revoke on every exit, rung-2 message, `--open`, `--receipt`; Playwright projects `backfill` and `backfill-expiry` (the existing `devServer` helper; `backfill-expiry` with `EXPLORER_DEV_DEVICE_TTL_S=5`, as the `expiry` project does) | `packages/capture-cli/src/transport.ts`, `main.ts`, `playwright.onboarding.config.ts` (two projects), `tests/e2e/backfill.app.spec.ts`, the §17 pointer in `spec-agent-capture.md` if A has not added it | B1 | AC-B5–AC-B9, AC-B12 |
| **B3 Graph Diff link** | §8 | `src/capture/landing.ts`, `web/App.tsx` (`Landing`), the Capture tab Recent highlight and the Home card receipt, `tests/onboardingEntry.test.ts` | — (parallel with B2) | AC-B7 (link leg), AC-B11 |
| **B4 Docs** | Guide pointer (§12), `docs/getting-started.md` "Bring in memories from several projects", `docs/agent-capture-status.md` row, `packages/capture-cli/README.md` (tested Claude Code version) | `docs/agent-capture-guide.md` → `public/agents.md`, `docs/getting-started.md`, `docs/agent-capture-status.md`, package README | B2 and B3 merged; **A merged** | drift and no-secret tests green |

**Coordination.**

| Other work | Its files | Rule |
| --- | --- | --- |
| **#110 A** (CodingAda; `prompt.ts`, guide §1.1/§4, `public/agents.md`, spec §16.5 and §17) | B1–B3 touch none of these | A and B1–B3 run in parallel. **B4 waits for A** (same guide file). This design PR adds `## 17` with a placeholder `17.1` for A and `17.2` pointing here. A's implementation PR fills `17.1` and rebases over the heading (a one-hunk conflict at most) |
| **#95 O3** (`web/diff/DiffWorkspace.tsx`, `web/components/FirstRun.tsx`) | — | No overlap |
| **#95 O5** (`docs/acceptance/95-first-run-memory/*`, `docs/agent-capture-status.md`, guide verified-clients table) | B4 touches the status doc and the guide | Whichever of O5 and B4 opens second rebases. Both are additive rows |
| `playwright.onboarding.config.ts` | B2 adds two projects | Additive. Before opening, each PR states `gh pr list --state open --json number,files` shows no other open PR on its files (the #95 rule) |
| `web/App.tsx` `Landing`, `src/capture/landing.ts` (owned by #95 E2, merged) | B3 | B3 keeps every existing resolution and only adds the `captureId` branch. `tests/onboardingEntry.test.ts` keeps its current cases |

**Owners:** proposed as the #42/#95 implementation task `15c66fe5-c45e-4392-aadb-54282d3e2445` for B1–B4, which knows the capture code and the onboarding config. CodingAda confirms.

## 12. Guide pointer (after B merges)

Added in **B4**, not before, so the guide never points to a CLI that is not on `main`. In `docs/agent-capture-guide.md` §1.1 (after A's named-project bullet), regenerate `public/agents.md` and bump the guide's minor version:

> *If the person wants memories from several projects at once, do not look for them yourself. Tell them they can run the Explorer capture CLI in their own terminal, from their Explorer checkout: `npx ./packages/capture-cli --origin <ORIGIN>`. It lists project and file names, lets them pick, and uploads only what they confirm. Do not run it for them.*

`src/capture/prompt.ts`'s empty-conversation line (added by A) gains the same choice as a third option in B4: "or run the Explorer capture CLI yourself for several projects". `harness` omitted stays byte-identical.

## 13. Acceptance

All runs are local: the dev entry, a fresh local D1, no AGENTAAB key, no model or paid call. Only **synthetic** memory fixtures are used:

- `tests/fixtures/capture-cli/home/.claude/projects/` holds four project folders: `-Users-test-alpha`, `-Users-test-beta--app`, `-Users-test-gamma`, and `-Users-test-delta` whose `memory/` folder is empty.
- They contain 7 memory files with Claude Code–style frontmatter: all four `metadata.type`s, **prose bodies with `**Why:**` / `**How to apply:**` lines and no `Question:`/`Finding:` prefixes** (the real shape), and one file without frontmatter. Hostile titles are **not** fixture files (one file can hold only one `name`); they are an inline table in the AC-B4 unit test.
- There is also a `MEMORY.md` index, a `sessions.jsonl` beside `memory/`, and a symlink inside one `memory/` pointing outside the fixture.
- One extra `--dir` folder has two `.md` notes.
- The **planted secret** is written at test setup by string concatenation (as `capture.client.app.spec.ts` does), never committed as a literal.

`HOME` and `CLAUDE_CONFIG_DIR` point at the fixture. Real home directories are never read in tests.

| AC | Scenario | Pass |
| --- | --- | --- |
| **AC-B1** | (B1) `npx ./packages/capture-cli --help` from the repo root; `npx <abs path> --help` from a temp directory; `node packages/capture-cli/bin/explorer-capture.mjs --help`; `--list` with no `--origin`. Below the minimum Node (the version check's unit test) | All exit 0 with usage or the list, and make no network call. The version check prints the minimum and exits 1. A plain-`node` import test loads `src/capture/secrets.ts` and `limits.ts` |
| **AC-B2** | (B1) **File-access test.** (i) In-process: discovery and `--list` against the fixture with an instrumented `FileAccess` recording every call, then tick 2 of the 9 candidates and finish an offline run with a fake transport. (ii) Child process: the same run under `node --import tests/fixtures/capture-cli/trace-fs.mjs`, a preload that wraps `fs` / `fs/promises` open and read functions before the CLI loads (then `module.syncBuiltinESMExports()`) and appends every opened path to a trace file | Before selection: **zero** content reads in both. After: the read set equals exactly the 2 ticked paths. `MEMORY.md`, `sessions.jsonl`, the symlink target, the empty project and every unticked file are never opened. The empty `delta` project has no row. The fs-import lint test passes |
| **AC-B3** | (B1) Planted secret in one memory body, and one in a file name: tick both with 2 clean files | Both are shown as `excluded: possible github-token at <path>` (`items[0].body`, `items[0].references[0].citation`) with no matched text, are not in the preview, and are not passed to the transport. The server's `scanForSecrets` on the same envelope returns the same `{ path, kind }` |
| **AC-B4** | (B1) Payload, table-driven: every fixture memory, plus an inline table of hostile titles and bodies (`> quoted`, `true`, `a, b`, `{x}`, a `"`, a non-Latin string, a 161-char title, an 8,001-char body) | Each in-limit payload passes the **real** `validateCapture(json, { contentType: "application/json" })` with no `SCHEMA_INVALID`. The over-limit title and body are excluded locally ("too long") and, fed to `validateCapture` directly, are the server's `413`. `clientCaptureId` is stable across runs and changes when the body changes. There is no `originSessionId`, absolute path or user name anywhere. The bytes shown by `v <n>` equal the bytes given to the transport. The kind table and `k <n> <kind>` change exactly that item's `kind`. Selecting 21 is refused with the #110 J6 message |
| **AC-B5** | (B1+B2) **Cancel paths**: answer `no` at the preview; `q` at selection; Ctrl-C after connect | For `no` and `q`, `--origin` points at a **counting fake HTTP server**, which records **zero requests** (so no device request was created). For Ctrl-C after connect (dev entry), the grant shows as revoked in `GET /api/capture/grants` and no capture exists |
| **AC-B6** | (B2) **Deny / expiry**: the person clicks Deny; and, in the `backfill-expiry` project (`EXPLORER_DEV_DEVICE_TTL_S=5`), lets the code expire | The CLI exits 1 with "not approved" or "expired". No capture, no grant, oracle unchanged (#42 §11.3 queries) |
| **AC-B7** | (B2+B3) **Happy path**: the CLI runs as a child process with the fixture home and scripted stdin (tick 3 prose memories from 2 projects, change one kind with `k`, `yes`). The person types the code in the browser and approves "Up to 3 uploads". The CLI uploads, follows status and revokes | Stdout shows the code and exact `verificationUri`, then 3 receipts "draft ready · not in your map yet" and 3 links. In the app, 3 pending proposals show the capture badge, **each with one claim** whose title is the memory title (the changed kind reflected), and the oracle is unchanged. Opening a printed link lands on that input's Graph Diff. **Accept** one → the map changes only then. The grant shows as revoked |
| **AC-B8** | (B2) Token hygiene | `egt_` / `edc_` appear nowhere in stdout, stderr, the `--receipt` file or the fixture home after the run. The receipt file has no memory content |
| **AC-B9** | (B2) **Budget**: tick 4 and approve "Up to 3" | Before any upload, the CLI reports "approved 3 uploads for 4 memories" and asks to drop one. After `x 4` and `yes`, 3 are received and nothing else is sent. A rerun ticking all 4 with "Up to 5" reports 3 "already received earlier" (no new proposals; each used one upload) and 1 received |
| **AC-B10** | (B1) `--dir` notes and a file without frontmatter | Listed with file-name titles. Payload reference label is `Local note` (dir) or `Claude Code memory`. The humaniser handles `_` and `-` |
| **AC-B11** | (B3) `resolveLanding` and `resolveCaptureLink` unit tests over every row of the §8 table, for both workspace states, plus `capture=` without `intent=capture` | Each lands as §8 says. Existing `tests/onboardingEntry.test.ts` cases are unchanged |
| **AC-B12** | (B2) Transport unit tests against a local fake HTTP server: status route answers `429 RATE_LIMITED` with `retryAfterSeconds`; upload answers `429` with `GRANT_BUDGET_EXHAUSTED`, `401 GRANT_REVOKED` and `422 POSSIBLE_SECRET`; 20 captures still processing | The status poller waits `retryAfterSeconds` and never exceeds 25 calls per rolling minute. Dispatch follows `error.code` (budget → stop, revoked → stop, secret → excluded and continue). After 90 s the remaining captures are reported "received, still organizing" |

**Commands** (each implementation PR pastes the output):

```
pnpm typecheck && pnpm test                                                       # AC-B1 (unit), B2–B4, B10–B12
npx ./packages/capture-cli --help && (cd "$(mktemp -d)" && npx "$OLDPWD/packages/capture-cli" --help) && node packages/capture-cli/bin/explorer-capture.mjs --help   # AC-B1
pnpm exec playwright test -c playwright.onboarding.config.ts --project backfill --project backfill-expiry   # AC-B5–B9 (B2), AC-B7 link leg (B3)
pnpm e2e:onboarding && pnpm e2e:app                                               # existing suites stay green
pnpm agent-docs:generate && git diff --exit-code public/agents.md public/agents     # B4
```

**Live run (not counted until run).** The same CLI against the person's real `~/.claude` is **owner-run** and needs Jerry's go-ahead (BJ6). It ticks only files he chooses, on the local dev entry first. Nothing from it is committed: only counts, timings and blockers go into `docs/agent-capture-status.md`.

## 14. Risks

- **The Claude Code memory layout is not a public contract.** It could change in a Claude Code update. The adapter is tolerant (§5.2), the tested version is recorded, and `--dir` always works.
- **Codex has no usable memory source yet** (§2). Codex users get `--dir` only until BJ2 changes.
- **Lossy project labels.** The folder encoding cannot be reversed, so labels are raw folder names minus the home prefix, with a `#n` suffix on collision.
- **The person may pick a budget below their selection.** The CLI checks the approved budget before sending and asks them to shrink the batch (§4 step 8). Reruns of already-received memories cost one upload each (§4, Reruns). BJ5 (b) would make both rarer, at the cost of an API change.
- **The kind table is a convenience, not knowledge.** `feedback → decision` and the others are defaults the person sees and can change. A memory under a wrong kind is still only a pending claim until accepted, and can be edited in review.
- **Node ≥ 22.18 is required** for type stripping. The version check fails clearly. A machine with an older Node needs an upgrade, or a later bundled build (not in B).
- **Same text in two projects** becomes two captures, because the reference (project label and file name) is part of the content digest. The person reviews both and can reject the second.

## 15. Decisions for Jerry (open; recommendations, not decisions)

| # | Question | Options | Recommendation |
| --- | --- | --- | --- |
| **BJ1** | Titles before selection | (a) File names only: **zero** file reads before the tick (humanised slugs like "feedback testing"). (b) Also read each project's `MEMORY.md` index for the human titles. That reads one index file per project, which contains one-line descriptions | **(a)**: matches "unticked files are never read" literally, and the slugs Claude Code writes are readable. (b) could be an opt-in flag later |
| **BJ2** | Codex in slice B | (a) Claude Code plus a generic `--dir`; a Codex adapter only after its memory format is documented or verified. (b) Read Codex's internal `memories_1.sqlite` (`stage1_outputs.raw_memory`): undocumented, keyed by thread not project, and empty on the machine inspected. (c) Hold B until Codex is verified | **(a)**: ships the cold-start fix now without depending on an internal schema |
| **BJ3** (reopened after review round 1) | Upload shape | (a) The #42 Markdown fallback, no typed items. Prose memories give **0 claims** in the line-prefix importer, so most uploads would report "nothing new". (b) Typed JSON, one item per memory, kind **proposed** from `metadata.type` by a fixed visible table and **confirmed or changed by the person** in the preview (§5.2). (c) The CLI rewrites each memory under a `Finding:`-style prefix line for the Markdown importer: the same type choice, but hidden from the person | **(b)**: every memory yields a reviewable claim, and the person, not Explorer, settles the kind (K6 holds). The spec is written for (b) |
| **BJ4** | Graph Diff link | (a) The web app resolves `/?intent=capture&capture=<id>` to that capture's Graph Diff (B3, front end only; agents benefit too). (b) The CLI prints only the Capture-tab link | **(a)**: the issue asks for a Graph Diff link, and the grant cannot read proposal ids |
| **BJ5** | Approval budget | (a) No API change; the CLI tells the person which "Up to N" to choose and, if they approve less, asks them to shrink the batch before sending (§4 step 8). (b) An additive device-start hint `requested: { uploads }` that only **preselects** the approval form (capped at 20; the person can lower it; the grant still takes the human's value) | **(a)** for B; (b) is a small #42 API change better made together with C |
| **BJ6** | Live run with real memories | (a) Jerry runs the CLI himself on the local dev entry, ticking only files he chooses; only counts, timings and blockers are recorded. (b) Also against the private preview, after a separate go-ahead. (c) Synthetic only for now | **(a)** after B2 merges; (b) later with its own go-ahead |
