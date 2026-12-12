# Spec/TD: local memory backfill CLI (#110 slice B)

**Status:** design for issue [#110](https://github.com/jerryleooo/explorer/issues/110) slice B. It is referenced from [`spec-agent-capture.md` §17](./spec-agent-capture.md#17-continuous-capture-and-backfill-110). Owner decisions J1–J6 in #110 §6 are taken as given. Checked against `main` @ `15ae7a95` (2026-12-12). Docs only: nothing here is implemented, deployed, migrated or published.

**One sentence.** The person runs a small CLI from their own Explorer checkout. It lists their local Claude Code memory **by project name and file name only**, lets them tick up to 20 files, reads only those, screens them for secrets and shows the exact payloads. After one **yes** it runs the existing #42 device flow and uploads one memory per request into the review queue. Every upload ends as a pending proposal that only an explicit accept in Graph Diff can put into the map.

**What it reuses unchanged:** the device flow and capture grant (#42 §5), `/capture-api/v1` (§6), the Markdown fallback envelope (§4.2), server-side secret screening (§4.1.9, as a backstop), processing into a #9 turn and #6 proposal (§7), Graph Diff review (#7) and the activation path (#29). **What it adds:** a zero-dependency local package, one front-end landing rule (§8, B3) and docs. **No API, schema, Worker or D1 change**, and **no migration** (§9).

## 1. Boundaries (from #110 §3 and §6)

- **Only the person runs it (J1).** The agent never runs the CLI and never lists other projects. The guide says "tell the person to run it". The agent rule from slice A stays: the current conversation, or a project the person names.
- **No silent scanning.** Discovery runs only when the person starts the command. It reads **directory entries only** (names, sizes, modification times) before selection. File contents are read only for ticked files (§4, AC-B2).
- **Review queue only.** There is no auto-accept, no flag that skips review, and no write to accepted state (#42 K1).
- **Rule 2 unchanged (J3).** Nothing is sent before the person types `yes` to the exact previewed payloads. There is **no `--yes` flag**, so the confirmation cannot be scripted away. Tests drive stdin.
- **At most 20 per approval, one memory per upload (J6).**
- **Credentials:** the grant token lives only in process memory. It is never printed, written to a file or log, or put in a URL, and it is revoked when the run ends (§6.4, AC-B8).
- **Out of scope:** MCP and the long-lived credential (slice C, J2), hooks (slice D, J3), npm publish (J4), deploys, remote migrations, paid calls and real user data. §10 reserves interfaces for C and D.

## 2. Research: where the memories are (verified on 2026-12-12)

Verified on one macOS machine by inspecting **structure only**: directory shapes, file-name patterns and frontmatter key names. No memory content, project name or path from that machine appears in this document or in the fixtures.

| Source | Location and format | Verified | Used by B |
| --- | --- | --- | --- |
| **Claude Code** (2.1.330) | `~/.claude/projects/<encoded-cwd>/memory/`. `<encoded-cwd>` is the session's absolute working directory with every character outside `[A-Za-z0-9-]` replaced by `-` (so `/` and `.` both become `-`, e.g. `/a/b/.c` → `-a-b--c`). The encoding is lossy. Each memory is `<slug>.md` with YAML frontmatter: top-level `name`, `description`, `metadata`, where `metadata` holds `type` (`user` / `feedback` / `project` / `reference`) and, on most files, `node_type: memory`, `modified` and `originSessionId`. The body is Markdown. `MEMORY.md` is an index whose lines read `- [Title](slug.md) — hook`. Folders without memories have no `memory/` directory. Observed: 54 project folders, 8 with `memory/` (0–10 files each), files ≤ 1.5 KB | **Verified** (structure) | Yes: the default source |
| Other Claude config roots | `CLAUDE_CONFIG_DIR` relocates `~/.claude`. A second root on the same machine (a wrapper's config dir) had `projects/` but no `memory/` folders | Verified (structure) | Yes: `--claude-dir <path>` and `CLAUDE_CONFIG_DIR` are honoured |
| **Codex** | `~/.codex/memories_1.sqlite` (or `$CODEX_HOME`): an internal SQLite pipeline (`stage1_outputs` keyed by `thread_id` with `raw_memory` / `rollout_summary`, a `jobs` table, `consolidation_progress`). There is **no per-project layout**, no documented format, and 0 rows on the inspected machine. No `memories/` folder of files was found | **Unverified** as a memory format; only the schema was seen | **No** automatic discovery (BJ2). The person can export or collect notes and pass them with `--dir` |
| Any folder the person names | `--dir <path>` (repeatable): `*.md` / `*.markdown` / `*.txt` directly inside it, not recursive | n/a | Yes: the generic source, and the drop-in point for D's local drafts (§10) |

The Claude Code format is not a documented public contract. The adapter therefore tolerates missing or extra frontmatter keys (§5.2) and records the Claude Code version it was tested with in `packages/capture-cli/README.md`. A file without frontmatter is still offered, with its file name as the title.

## 3. Where it lives and how it runs (J4)

- **Package:** `packages/capture-cli/`, with `"private": true`, **zero dependencies** (Node built-ins only: `fs/promises`, `readline`, `crypto`, `fetch`), `"type": "module"`, `"engines": { "node": ">=22.18" }` and `"bin": { "explorer-capture": "bin/explorer-capture.mjs" }`. It is not part of the app bundle and is not listed in `pnpm-workspace.yaml`, so `pnpm install` is unaffected.
- **Source:** `packages/capture-cli/src/*.ts`, written with **erasable TypeScript only** (no enums, namespaces or parameter properties) and explicit `.ts` import extensions. Node ≥ 22.18 runs it directly with built-in type stripping, with no build step. `bin/explorer-capture.mjs` checks the Node version (a clear message below 22.18), then imports `../src/main.ts`.
- **Shared rules, not copies:** the CLI imports the server's secret shapes from `src/capture/secrets.ts` (`scanText`, `scanForSecrets`), which has no imports. B1 adds a test that imports that file under plain `node` so it stays importable. It imports the size limits (`CAPTURE_LIMITS`, `CAPTURE_MD_FORMAT`, `CAPTURE_FORMAT_VERSION`) from `src/capture/limits.ts`, which is also import-free today. The same plain-`node` import test keeps both files that way.
- **Run (from the checkout root, or anywhere with an absolute path):**

  ```
  npx ./packages/capture-cli --origin https://<your-explorer-host>
  npx /path/to/explorer/packages/capture-cli --origin http://localhost:5173
  ```

  Probe on 2026-12-12 (npm 11.20, Node 26.11): `npx <folder>` on a private zero-dependency package with a `bin` runs it from another working directory and from the checkout. The package imported `src/capture/secrets.ts` through the symlinked folder and flagged a planted token. **No npm publish** (J4, separately approved later).
- **Typecheck:** B1 adds `packages/capture-cli/tsconfig.json` (`noEmit`, `allowImportingTsExtensions`, `erasableSyntaxOnly`, `include: ["src", "../../src/capture/secrets.ts"]`) and a reference from the root `tsconfig.json`, so `pnpm typecheck` covers it. Tests live in `tests/captureCli*.test.ts` (vitest's existing `tests/**/*.test.ts`).

### 3.1 Command surface

```
explorer-capture --origin <url> [--claude-dir <path>] [--dir <path>]... [--list] [--open] [--receipt <file>]
```

| Flag | Meaning |
| --- | --- |
| `--origin` | **Required.** The Explorer to upload to. It must be `https://`, or `http://` on `localhost` / `127.0.0.1` / `[::1]` (the same rule as the server, `worker/captureApi.ts:63`). There is no default host, so a run never goes somewhere the person didn't type |
| `--claude-dir` | Claude config root. Default `$CLAUDE_CONFIG_DIR`, else `~/.claude` |
| `--dir` | An extra folder of notes. Repeatable. Disables nothing else |
| `--list` | Print the project and file list and exit. It reads no file content and makes no network call |
| `--open` | Open `verificationUri` in the default browser (`open` / `xdg-open` / `start`). Default: print it |
| `--receipt` | Also write the receipt table as JSON to this path: capture ids, titles, statuses and links only. **No token, no code, no memory content** |

`--help` and `--version` exist. There is deliberately no `--yes`, no `--all`, no "send anyway" for secrets, and no flag that keeps the grant after the run.

## 4. The run, step by step

1. **Discover (no content read).** For each source, list directory entries only. Claude Code: `readdir(<root>/projects)`, then for each entry `readdir(<entry>/memory)` if it exists. `--dir`: `readdir(<dir>)`. `MEMORY.md` is skipped and never opened (BJ1). Sessions (`*.jsonl`) and anything outside `memory/` are never listed.
2. **Show names and titles.** The list is grouped by project. Each project's label is the **decoded best-effort path** (`-Users-a-b--c` → `…/a/b/.c` style, last two segments, with the raw folder name on `--verbose`). Each file is numbered, and its title is the **humanised file name** (`feedback_testing.md` → "feedback testing"), with its size and modified date. Nothing else is shown.
3. **Tick.** At the prompt `Select (e.g. 1-3,7  ·  p2 = all of project 2  ·  q = quit):` the person enters numbers or ranges. More than 20 is refused with "Pick at most 20 per approval (you picked N). Run again for the rest." (J6). An empty selection exits with nothing done.
4. **Read only the ticked files.** Each ticked file is read once, through the file-access port (§5.1). It is parsed into a title (frontmatter `name`, else the humanised file name), a `metadata.type` if present, and a body (the Markdown after the frontmatter). The frontmatter's `originSessionId` and `modified` are **not** forwarded (no session ids leave the machine).
5. **Build the payloads** (§5.2) and **screen locally** (§5.3). A memory with a finding is **excluded** and shown as `excluded: possible <kind> at <field>` (never the matched text). The person can fix the file and run again. There is no override.
6. **Preview and confirm.** For each remaining memory: its number, title, project label, size in bytes, and `v <n>` to print the **exact bytes** that will be sent. Then: `Upload N memories to <origin> for review? They will not change your map until you accept them in Explorer. Type yes to continue:`. Anything but `yes` (case-insensitive, trimmed) exits with nothing sent and **no device request created** (AC-B5).
7. **Connect (existing device flow).** `POST /capture-api/v1/device` with `{"client":{"name":"Explorer capture CLI","kind":"cli","version":"<pkg version>"}}`. The CLI prints:
   - `Open <verificationUri> and enter <userCode>` (or opens it with `--open`).
   - `In Explorer, choose "Up to <M> uploads"`, where M is the smallest of 1/3/5/10/20 that is ≥ N. This mirrors the approval form's options (`web/components/AgentConnect.tsx`); the CLI cannot set the budget (#42 K3), see BJ5.
   - `Code expires in <expiresIn> s.`

   It then polls `POST /capture-api/v1/token` at `interval`, honouring `slow_down`. `access_denied` or `expired_token` → exit with nothing sent (AC-B6). `503 CAPTURE_DISABLED`, a 404 or a non-JSON answer → exit with "This Explorer does not accept connections from tools. Use Capture → Upload a capture file with the files listed below." (rung 2, J5), naming the ticked files.
8. **Upload sequentially.** One `POST /capture-api/v1/captures` per memory, `Content-Type: text/markdown`, bearer in the header only. Handling:
   - `202` or `200 replayed` → received.
   - `duplicate: true` → "already received earlier".
   - `503 PARALLEL_LIMIT` → retry after 1 s, at most 3 times.
   - `429 RATE_LIMITED` → wait `retryAfterSeconds`.
   - `422 POSSIBLE_SECRET` (the server backstop caught what the CLI did not) → mark that one excluded and continue.
   - Other `422` → mark failed with the code and continue.
   - `GRANT_BUDGET_EXHAUSTED` / `401` → stop. The rest are listed as "not sent; run again for these".
9. **Follow status (bounded).** For each received capture, poll `GET /capture-api/v1/captures/:id` every 3 s for up to 60 s per run (within the server's 30/min status budget) until `ready`, `no_change` or `failed`. A capture still processing at the end is reported as "received, still organizing".
10. **End access.** `DELETE /capture-api/v1/grant`, always, including after an error or Ctrl-C (a `finally` plus a `SIGINT` handler). The token is dropped from memory.
11. **Receipt.** A table with title, status (received / draft ready · not in your map yet / nothing new / failed: code / excluded: reason / not sent) and one link per received capture: `<origin>/?intent=capture&capture=<captureId>`, which B3 resolves to that capture's Graph Diff (§8). The last line is "Nothing is in your map until you accept it in Explorer." The exit code is 0 if everything selected was received, 2 if some were excluded, failed or not sent, and 1 on a usage or connection error.

## 5. Components

All of these live in `packages/capture-cli/src/`. Every module except `fsPort.ts` and `main.ts` is pure and unit-tested.

### 5.1 File-access port (`fsPort.ts`)

The **only** module that imports `node:fs`. Interface:

```ts
interface FileAccess {
  listDir(path: string): Promise<Array<{ name: string; isDir: boolean; size: number; mtimeMs: number }>>; // readdir + lstat only
  exists(path: string): Promise<boolean>;                                                                 // lstat only
  readText(path: string, maxBytes: number): Promise<string>;                                              // the only content read
}
```

`readText` refuses files over `maxBytes` (the server's `markdownChars` plus front matter, from `src/capture/limits.ts`) and **refuses symlinks** (`lstat`), so a link inside `memory/` cannot pull in another file. Discovery receives a `FileAccess` that has no `readText` at all (a type-level split, `ListingAccess`), so a discovery bug cannot read content. A lint-style unit test greps `packages/capture-cli/src/` and fails if any file other than `fsPort.ts` imports `node:fs`, `fs` or `fs/promises`.

### 5.2 Sources and payload (`sources/claudeCode.ts`, `sources/dir.ts`, `payload.ts`)

- `MemorySource` interface (also the seam for C and D, §10): `list(listing: ListingAccess): Promise<Candidate[]>` and `read(candidate, access: FileAccess): Promise<Memory>`. A `Candidate` has `{ id, sourceKind: "claude-code" | "dir", projectLabel, fileName, title, size, mtime }`, and `title` is derived from the file name only.
- `Memory` is `{ title, body, memoryType?: string }`. Frontmatter parsing is a strict, minimal YAML subset: `key: value` lines and one level of indented `metadata` keys. Anything else is treated as body text, never evaluated.
- **Payload = the #42 §4.2 Markdown fallback (BJ3)**, one memory per capture:

  ```
  ---
  format: explorer-capture-md
  formatVersion: "1.0"
  title: <memory title, ≤ 160 chars>
  clientCaptureId: cli-<first 32 hex of sha256(sourceKind + "\n" + projectLabel + "\n" + fileName + "\n" + body)>
  client: { name: Explorer capture CLI, kind: other, version: <pkg version> }
  transfer: { source: claude-code-memory, project: <projectLabel>, file: <fileName>, memoryType: <type or omitted>, previewedToUser: true, selected: <N>, excluded: <count> }
  ---
  <memory body>
  ```

  The server wraps it with `items: []` and whole-source `origin: unknown`. It is processed like a text import (structural headings and bullets), with no typing guessed from prose (#42 K6). `clientCaptureId` is deterministic, so re-running the CLI on an unchanged file is a free replay, and an edited file becomes a new capture. `transfer` is agent-asserted and shown as such (#42 §8.2). It carries the project **label** and file name the person saw, and no absolute path, session id or user name.
- Front matter is ≤ 4 KB (the server's limit). Titles and labels are cut to fit, with values quoted when they contain `:` or `{`.

### 5.3 Local screening (`screen.ts`)

`scanText` / `scanForSecrets` from `src/capture/secrets.ts` (the server's shapes) run on the **exact bytes** of each payload: body and front matter. A hit excludes that memory and reports `{ path, kind }` only. The server's `POSSIBLE_SECRET` check stays as the backstop (§4 step 8). Because the rules are shared, a server-side shape added later reaches the CLI without a second list. AC-B3 asserts that both agree on the fixture.

### 5.4 Transport (`transport.ts`)

`CaptureTransport` interface: `connect(): Promise<Session>` and `upload(session, payload): Promise<Receipt>`, plus `status(session, captureId)` and `end(session)`. B ships `DeviceGrantTransport` (§4 steps 7–10) over `fetch`. Slice C adds a second implementation for its long-lived credential (§10) without touching discovery, preview or screening. The token is a field of the closed-over `Session` and never leaves the transport module. Error messages are built from response codes, never from request headers.

### 5.5 Prompts (`prompt.ts`)

Plain `readline` on stdin/stdout. It works with piped stdin (tests) and in a TTY. No colours are required, and `NO_COLOR` is honoured.

## 6. Security and privacy

1. **Reads:** directory entries before selection; only ticked regular files after it; no symlinks; nothing outside the chosen roots; `MEMORY.md` and sessions never. This is enforced by the type split and the fs-import test, and proven by AC-B2.
2. **Sends:** only the previewed bytes, after `yes`, to the typed `--origin`. No analytics or telemetry, and no other host.
3. **Secrets:** local screening before the preview, so excluded memories are never shown as sendable. The server re-screens.
4. **Token:** held in memory, sent only in `Authorization`, revoked at the end (`DELETE /grant`), never logged. AC-B8 greps stdout, stderr, the receipt file and the fixture home for `egt_` / `edc_`.
5. **Workspace:** decided by the person's approval in the browser (#42 K3). The CLI never names one.
6. **Writes on disk:** none, except the optional `--receipt` file.

## 7. Limits (J6) and what the server already allows

- `CAPTURE_GRANT.maxCallsHard = 20` and `ttlMaxS = 3600` (`src/agentTools/catalog.ts:49–53`). The approval form already offers "Up to 20 uploads" and up to 60 minutes. A batch of 20 therefore needs **no server change**: one approval, 20 sequential uploads, each debiting one call.
- Default approval is 5 uploads and 30 minutes. The CLI tells the person which budget to pick (§4 step 7). If they pick less, the CLI uploads what the budget allows, stops on `GRANT_BUDGET_EXHAUSTED`, and lists the rest as "not sent; run again for these". The deterministic `clientCaptureId` makes the rerun skip what was already received.
- Timing: 20 uploads of ≤ 1.5 KB each, sequential, well inside 30 minutes. Status polling is ≤ 20 calls per minute, under the server's 30/min.
- **Raising any limit above 20 is out of scope.** It would be a #42 D4 change (catalog constants and approval form options; still no migration, since `max_calls` is an existing column).

## 8. Graph Diff link (B3, front end only)

Today the receipt's `reviewUrl` is `/?intent=capture&capture=<id>`. `Landing` (`src/capture/landing.ts`) ignores `capture` and opens the Capture tab, and the capture grant cannot read proposal ids (#42 K4). B3 makes the person's signed-in browser resolve it (BJ4):

- `resolveLanding` gains an input `captureId`. When present, `Landing` reads `GET /api/capture/captures/:id` (Access session, existing route) and goes to:
  - the capture's proposal is open → `/map?view=diff&compare=input:<proposalId>&layer=all&mode=diff` (the same target as `ProposalRedirect`);
  - still processing → Capture → *From an agent*, with that row in Recent highlighted and followed until ready;
  - `no_change`, `failed` or `discarded` → the same Recent row with its existing label;
  - 404 → Home with "That capture was not found in this workspace", with nothing else changed.
- Files: `src/capture/landing.ts`, `web/App.tsx` (`Landing` only), and the Recent row highlight in the Capture tab component. No API change. The agent-side `reviewUrl` and the guide's wording stay valid, and agents (not only the CLI) benefit.

## 9. API, data and migration

- **No API change.** B uses `POST /capture-api/v1/device`, `/token`, `/captures`, `GET /captures/:id` and `DELETE /grant` as they are, plus the human `GET /api/capture/captures/:id` in B3.
- **No D1 migration.** No table or column is added. Limits are the existing constants.
- **No Worker change.** B3 is front end only.
- **Archive (#79):** unchanged. B creates ordinary captures, and #79's open gap (capture tables not in the archive) applies to them as it does to agent uploads. It matters more once C/D make capture continuous, and is noted there.

## 10. Room for C and D (interfaces only)

- **C (MCP, J2 long-lived upload-only credential):** adds a `CaptureTransport` implementation and, if wanted, an `explorer-capture connect` subcommand that installs the MCP entry with consent. Discovery, screening, preview and the receipt are reused unchanged.
- **D (hooks, J3 local drafts):** hooks write drafts as Markdown files into a local drafts folder (path decided in D). The person confirms a batch with `explorer-capture --dir <drafts>`: the same list, tick, preview and `yes`, so `/agents.md` rule 2 holds. Optionally a `--drafts` alias is added for the default drafts path.
- **Codex:** a `sources/codex.ts` adapter is added only after the format is documented or verified (BJ2). The `MemorySource` interface needs no change for it.

## 11. Slices and file coordination

| Slice | Scope | Files | Depends on | Exit gate |
| --- | --- | --- | --- | --- |
| **B1 CLI core (offline)** | Package scaffold, bin, Node check, fs port, Claude Code + `--dir` sources, `--list`, selection, payload, local screening, preview, `yes` gate, receipts model. **No network** | `packages/capture-cli/**`, root `tsconfig.json` (one reference), `tests/captureCli*.test.ts`, `tests/fixtures/capture-cli/**` | — (parallel with A) | AC-B1, AC-B2, AC-B3, AC-B4, AC-B5 (offline half), AC-B10 |
| **B2 Transport** | `DeviceGrantTransport`, sequential upload, status follow, revoke on every exit, rung-2 message, `--open`, `--receipt`; Playwright projects `backfill` and `backfill-expiry` (the existing `devServer` helper; `backfill-expiry` with `EXPLORER_DEV_DEVICE_TTL_S=5`, as the `expiry` project does) | `packages/capture-cli/src/transport.ts`, `main.ts`, `playwright.onboarding.config.ts` (two projects), `tests/e2e/backfill.app.spec.ts`, the §17 pointer in `spec-agent-capture.md` if A has not added it | B1 | AC-B5–AC-B9 |
| **B3 Graph Diff link** | §8 | `src/capture/landing.ts`, `web/App.tsx` (`Landing`), the Capture tab Recent highlight, `tests/onboardingEntry.test.ts` | — (parallel with B2) | AC-B7 (link leg), AC-B11 |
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

- `tests/fixtures/capture-cli/home/.claude/projects/` holds three projects (`-Users-test-alpha`, `-Users-test-beta--app`, `-Users-test-gamma`).
- They contain 7 memory files with Claude Code–style frontmatter (all four `metadata.type`s, one file without frontmatter), a `MEMORY.md` index, a `sessions.jsonl` beside `memory/`, and one project with no `memory/` folder.
- A symlink inside one `memory/` points outside the fixture.
- One extra `--dir` folder has two `.md` notes.
- The **planted secret** is written at test setup by string concatenation (as `capture.client.app.spec.ts` does), never committed as a literal.

`HOME` and `CLAUDE_CONFIG_DIR` point at the fixture. Real home directories are never read in tests.

| AC | Scenario | Pass |
| --- | --- | --- |
| **AC-B1** | (B1) `npx ./packages/capture-cli --help` from the repo root, and `npx <abs path> --help` from a temp directory. Below the minimum Node (simulated by the version check's unit test) | Both exit 0 with usage. The version check prints the minimum and exits 1 |
| **AC-B2** | (B1) **File-access test.** Run discovery and `--list` against the fixture with an instrumented `FileAccess` that records every call, plus a guard that patches `fs.promises.open` / `readFile` / `createReadStream` and `fs.openSync` / `readFileSync` to record paths. Then tick 2 of the 9 candidates and finish an offline run (B1 has a fake transport) | Before selection: **zero** content reads. After: the read set equals exactly the 2 ticked paths. `MEMORY.md`, `sessions.jsonl`, the symlink target and every unticked file are never opened. The fs-import lint test passes |
| **AC-B3** | (B1) Planted secret: tick it with 2 clean files | The secret file is shown as `excluded: possible github-token at markdown` with no matched text, is not in the preview, and is not passed to the transport. `scanForSecrets` on the server path finds the same kind for the same bytes |
| **AC-B4** | (B1) Payload | The front matter has exactly the allowed keys. `clientCaptureId` is stable across runs and changes when the body changes. There is no `originSessionId`, absolute path or user name. The bytes shown by `v <n>` equal the bytes given to the transport. Selecting 21 is refused with the J6 message |
| **AC-B5** | (B1+B2) **Cancel paths**: answer `no` at the preview; `q` at selection; Ctrl-C during connect | Nothing sent. For `no` and `q`, **no device request is created** (`capture_device_requests` count unchanged). For Ctrl-C after connect, the grant is revoked |
| **AC-B6** | (B2) **Deny / expiry**: the person clicks Deny; and, in the `backfill-expiry` project (`EXPLORER_DEV_DEVICE_TTL_S=5`), lets the code expire | The CLI exits 1 with "not approved" or "expired". No capture, no grant, oracle unchanged (#42 §11.3 queries) |
| **AC-B7** | (B2+B3) **Happy path**: the CLI runs as a child process with the fixture home and scripted stdin (tick 3 clean memories from 2 projects, `yes`). The person types the code in the browser and approves "Up to 3 uploads". The CLI uploads, follows status and revokes | Stdout shows the code and exact `verificationUri`, 3 receipts "draft ready · not in your map yet" and 3 links. In the app, 3 pending proposals show the capture badge and the oracle is unchanged. Opening a printed link lands on that input's Graph Diff. **Accept** one → the map changes only then. The grant shows as revoked |
| **AC-B8** | (B2) Token hygiene | `egt_` / `edc_` appear nowhere in stdout, stderr, the `--receipt` file or the fixture home after the run. The receipt file has no memory content |
| **AC-B9** | (B2) **Budget and backstop**: tick 4 and approve "Up to 3" (e2e). Separately, a transport unit test against a local fake HTTP server that answers one upload with `422 POSSIBLE_SECRET` (the two scanners share rules, so the real server cannot be made to disagree; the CLI has no flag to skip screening) | 3 received, 1 "not sent; run again", exit 2. A rerun with the same selection replays the 3 for free and sends the 4th after a new approval. The `422 POSSIBLE_SECRET` is reported as excluded and the run continues |
| **AC-B10** | (B1) `--dir` and no-frontmatter files | Listed with file-name titles. Payload `transfer.source` is `dir` |
| **AC-B11** | (B3) Link resolution: open, processing, no-change and unknown capture ids | Each lands as §8 says. Existing `/?intent=capture` cases are unchanged (`tests/onboardingEntry.test.ts`) |

**Commands** (each implementation PR pastes the output):

```
pnpm typecheck && pnpm test                                                       # AC-B1 unit, B2, B3, B4, B10, B11 unit
npx ./packages/capture-cli --help && (cd "$(mktemp -d)" && npx "$OLDPWD/packages/capture-cli" --help)   # AC-B1
pnpm exec playwright test -c playwright.onboarding.config.ts --project backfill --project backfill-expiry   # AC-B5–B9 (B2), AC-B7 link leg (B3)
pnpm e2e:onboarding && pnpm e2e:app                                               # existing suites stay green
pnpm agent-docs:generate && git diff --exit-code public/agents.md public/agents     # B4
```

**Live run (not counted until run).** The same CLI against the person's real `~/.claude` is **owner-run** and needs Jerry's go-ahead (BJ6). It ticks only files he chooses, on the local dev entry first. Nothing from it is committed: only counts, timings and blockers go into `docs/agent-capture-status.md`.

## 14. Risks

- **The Claude Code memory layout is not a public contract.** It could change in a Claude Code update. The adapter is tolerant (§5.2), the tested version is recorded, and `--dir` always works.
- **Codex has no usable memory source yet** (§2). Codex users get `--dir` only until BJ2 changes.
- **Lossy project labels.** The folder encoding cannot be reversed exactly, so labels are best-effort. Raw names are shown with `--verbose`.
- **The person may pick a budget below their selection.** This is handled by stop-and-rerun with free replays (§7). BJ5 (b) would remove it, at the cost of an API change.
- **Node ≥ 22.18 is required** for type stripping. The version check fails clearly. A machine with an older Node needs an upgrade, or a later bundled build (not in B).
- **Same-name memory files in two projects** are kept apart by `projectLabel` in the `clientCaptureId`. Two different folders that encode to the same label would collide only if their file names and bodies were also identical, in which case the server's content dedupe treats them as one capture anyway.

## 15. Decisions for Jerry (open; recommendations, not decisions)

| # | Question | Options | Recommendation |
| --- | --- | --- | --- |
| **BJ1** | Titles before selection | (a) File names only: **zero** file reads before the tick (humanised slugs like "feedback testing"). (b) Also read each project's `MEMORY.md` index for the human titles. That reads one index file per project, which contains one-line descriptions | **(a)**: matches "unticked files are never read" literally, and the slugs Claude Code writes are readable. (b) could be an opt-in flag later |
| **BJ2** | Codex in slice B | (a) Claude Code plus a generic `--dir`; a Codex adapter only after its memory format is documented or verified. (b) Read Codex's internal `memories_1.sqlite` (`stage1_outputs.raw_memory`): undocumented, keyed by thread not project, and empty on the machine inspected. (c) Hold B until Codex is verified | **(a)**: ships the cold-start fix now without depending on an internal schema |
| **BJ3** | Upload shape | (a) The #42 Markdown fallback, one memory per capture, no typed items (K6). (b) Typed JSON with item kinds mapped from `metadata.type` (user/feedback/project/reference do not map to question/finding/decision without guessing) | **(a)**: no invented typing; the structural import still yields a reviewable draft |
| **BJ4** | Graph Diff link | (a) The web app resolves `/?intent=capture&capture=<id>` to that capture's Graph Diff (B3, front end only; agents benefit too). (b) The CLI prints only the Capture-tab link | **(a)**: the issue asks for a Graph Diff link, and the grant cannot read proposal ids |
| **BJ5** | Approval budget | (a) No API change; the CLI tells the person which "Up to N" to choose, and stops/reruns if too low. (b) An additive device-start hint `requested: { uploads }` that only **preselects** the approval form (capped at 20; the person can lower it; the grant still takes the human's value) | **(a)** for B; (b) is a small #42 API change better made together with C |
| **BJ6** | Live run with real memories | (a) Jerry runs the CLI himself on the local dev entry, ticking only files he chooses; only counts, timings and blockers are recorded. (b) Also against the private preview, after a separate go-ahead. (c) Synthetic only for now | **(a)** after B2 merges; (b) later with its own go-ahead |
