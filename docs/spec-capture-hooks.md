# Spec/TD: optional capture hooks (#110 slice D)

**Status:** design for issue [#110](https://github.com/jerryleooo/explorer/issues/110) slice D, referenced from [`spec-agent-capture.md` §17.4](./spec-agent-capture.md#174-slice-d-optional-hooks). Owner decisions **#110 J1–J6** (#110 §6) are taken as given; the two that shape D are **hooks are off by default** and **J3: hooks only prepare drafts locally, the person confirms a batch before anything is uploaded, and uploads only ever enter the review queue**. It builds on slice B ([`spec-capture-backfill-cli.md`](./spec-capture-backfill-cli.md), implemented) and fills the interfaces B reserved in its §10 and C reserved in [`spec-capture-persistent-connection.md` §13](./spec-capture-persistent-connection.md#13-risks). Checked against `main` @ `8601d064` (2026-12-28) and the Claude Code and Codex hooks documentation read on 2026-12-28 (§2). **Implemented** through D2 (#132, #133) and documented in D3; nothing is deployed, migrated or published, and the D4 live check on real memories is the owner's and is not counted until run. Differences found in review and implementation are in §4.1 (Windows), §7.1 and AC-D5.

**One sentence.** The person, in their own terminal, installs two Claude Code hooks for **one named project**. When a session in that project ends or is about to compact, the hook writes a small local **draft** that lists which of that project's saved memory files are new or changed since the last draft: file names, sizes and dates only, never their content. Later the person runs `explorer-capture --drafts`, which is slice B's flow unchanged (tick, read only ticked files, screen, preview, `yes`, one-shot device flow, one memory per upload). Each upload records its trigger on the pending proposal.

**Reused unchanged:** all of slice B: the CLI package, `FileAccess` split, payload builder, local secret screen, preview and `yes` gate, `DeviceGrantTransport`, budget check, receipt and Graph Diff link. The #42 Capture API, envelope, validator, server-side screen, processing and review. **Added:** a `hooks` subcommand family and a hidden `hook` entry in `packages/capture-cli`, a local drafts folder, a drafts source for the existing run, and docs. **No API, schema, Worker, D1 or migration change; no new credential; no limit change** (§8).

## 1. Boundaries

- **Off by default.** Nothing in Explorer, the guide or the instruction installs a hook. The only way a hook exists is the person running `explorer-capture hooks install` and typing `yes` to the exact settings change (§4.1). Every other subcommand leaves Claude Code's settings untouched (AC-D10).
- **One named project per install (J1).** A hook is installed into that project's `.claude/settings.local.json`, and it looks only at that project's memory folder, whose path is fixed at install time. It never derives a path from the hook's input, never lists other projects, and is never installed in user-level settings (DJ2).
- **The hook reads no content.** It lists directory entries (names, sizes, modification times) of one folder. It never opens a memory file, the session transcript (`transcript_path`) or anything else. Content is read only by the person's confirm run, and only for the files they tick, which keeps #110 §3's "reads only what was ticked" literally true (DJ1).
- **The hook never sends.** The hook code path imports no network module and makes no request (AC-D8). There is no background upload, no queue flush and no long-lived credential in D.
- **Rule 2 unchanged (J3).** An upload needs the person's `yes` to the exact previewed payloads in a confirm run, as in B. There is no `--yes`.
- **Review queue only.** Uploads are pending proposals; only an explicit accept in Graph Diff changes the map (#42 K1).
- **At most 20 per approval, one memory per upload (J6).**
- **Claude Code only.** Codex is out of D (§2.2). Hosted sandboxes are out of D (§2.1).
- **Out of scope:** reading or summarising the session transcript, model calls of any kind (including Claude Code `prompt`/`agent` hooks), uploads through slice C's `capture_upload`, agent-installed hooks (DJ3), npm publish (J4), deploys, remote migrations and real user data in tests.

## 2. Research (documentation read 2026-12-28)

### 2.1 Claude Code

Source: [Claude Code hooks reference](https://code.claude.com/docs/en/hooks). Rows marked *summary* came from an extracted summary of the page rather than its verbatim text; D0 (§9) observes each of them before D1 relies on it.

| Fact | Effect on D |
| --- | --- |
| Hooks can live in `~/.claude/settings.json` (all projects), `.claude/settings.json` (one project, committed), `.claude/settings.local.json` (one project, "gitignored when Claude Code saves a setting to it"), managed policy, plugins, and skill or subagent frontmatter | D writes only `.claude/settings.local.json` of the named project (§4.1). It is not committed, and it scopes the hook to one project. Because the file is ignored only when Claude Code itself saved to it, `install` prints a warning when the project is a git work tree and the file is not ignored (§4.1 step 3) |
| Shape: `{ "hooks": { "<Event>": [ { "matcher": "…", "hooks": [ { "type": "command", "command": "…", "timeout": <s> } ] } ] } }` | §4.1 |
| `PreCompact` matcher values `manual` (`/compact`) and `auto` (auto-compact and idle compaction). `SessionEnd` matcher values `clear`, `resume`, `logout`, `prompt_input_exit`, `other` | D installs both events **without a matcher**, so every reason fires. The reason is recorded as the trigger detail |
| Common stdin fields: `session_id`, `prompt_id`, `transcript_path`, `cwd`, `scratchpad_dir`, `permission_mode`, `effort`, `model`, `context_window`, `hook_event_name`. `PreCompact` adds `trigger` and `custom_instructions`; `SessionEnd` adds `reason` (*summary*) | The hook reads only `hook_event_name`, `trigger` and `reason`. It never opens `transcript_path`, ignores `cwd`, and stores no `session_id` (§5.1) |
| **`PreCompact` can block**, and plain stdout on exit 0 "becomes instructions for the compaction summary" | The hook **writes nothing to stdout and always exits 0**. Printing anything would inject text into the person's compaction. AC-D3 asserts zero stdout bytes; D0 checks the summary request carries nothing from the hook |
| `SessionEnd` cannot block; "Used for side effects like logging or cleanup". Its default budget is 1.5 s; a per-hook `timeout` raises it, up to 60 s (*summary*) | The hook does one directory listing and one small write. D sets `"timeout": 10` and targets < 500 ms (AC-D3) |
| Default command hook timeout 600 s; matching hooks of one event run in parallel | Two sessions of one project can fire at once; §5.4 makes concurrent runs safe without a lock |
| `CLAUDE_PROJECT_DIR` is "the directory the session started in" | Not used: the folder is fixed at install (§1). D0 records whether it equals the installed path for a session started at the project root |
| "Direct edits to hooks in settings files are normally picked up automatically by the file watcher" | Install and uninstall may take effect in an open session. D does not rely on either: the instruction says "from your next session", and D0 records what happens |
| `disableAllHooks: true` turns all hooks off; managed `allowManagedHooksOnly` blocks user, project and local hooks | Both are respected by Claude Code itself; `hooks status` cannot see them and says so (§4.3) |
| `prompt` and `agent` hook types exist (the latter experimental) | Not used: both are model calls, and the result would be content the person never chose (§1) |
| Hooks run in the terminal, IDE extensions, the desktop app and cloud sessions; "Cloud sessions don't read your local `~/.claude/settings.json`" | D is for a local Claude Code on the person's machine. In a cloud session the drafts would land in a throwaway container. The guide says hooks are local only |

#### D0 results (2026-12-28)

Claude Code 2.1.330 on macOS, `claude -p --input-format stream-json` (a headless session that stays open between messages), an isolated `CLAUDE_CONFIG_DIR`, a throwaway project whose `.claude/settings.local.json` holds a stub hook that records stdin, timings and env, and a local fake model API that records every request. No model or paid call. The probe's config, project and fake server were temporary and are not in the repo.

| Row of §2.1 | Observed | Verdict |
| --- | --- | --- |
| `PreCompact` stdin | `hook_event_name`, `trigger` (`manual` for `/compact`), `custom_instructions` (key present, `null`), plus `session_id`, `prompt_id`, `transcript_path`, `cwd` | Matches. The hook reads only `hook_event_name` and `trigger` |
| `SessionEnd` stdin | `hook_event_name`, `reason` (`other` when the headless session's input closes), plus `session_id`, `prompt_id`, `transcript_path`, `cwd`. The other common fields in §2.1 (`model`, `permission_mode`, …) were **not** present in these two events | Matches for the three fields D uses. D must treat every other field as optional |
| **`PreCompact` stdout becomes compaction instructions** | With a stub that printed a marker on exit 0, the compaction request to the model carried it under `Additional Instructions:`; with a silent stub, nothing was added | **Confirmed.** A hook that prints would change the person's compaction, so D's zero-stdout rule (AC-D3) is required |
| **`PreCompact` can block** | A stub that wrote to stderr and exited 2 produced **no** compaction request at all (the session made only the two chat requests) | **Confirmed.** D exits 0 on every path |
| `SessionEnd` budget | With no `timeout`, a 5 s stub was cut off (never finished) and the process exited 1.58 s after input closed. With `"timeout": 10` the same stub ran its full 5 s and the exit waited for it | **Confirmed**: about 1.5 s default; `"timeout": 10` raises it. D keeps `"timeout": 10` and a run under 500 ms |
| Hook stderr on exit 0 | A marker written to stderr on exit 0 appeared nowhere in the session's output or in any model request | Not shown in a headless session. An interactive terminal was **not** observed; D prints nothing either way |
| File watcher | Hooks written into `settings.local.json` **after** the session started fired on the next `/compact` and at session end, without a restart | **Confirmed for adding.** Removal mid-session was not tested; the instruction still says "from your next session" |
| `disableAllHooks: true` | No hook ran at compaction or at exit | **Confirmed** |
| `CLAUDE_PROJECT_DIR` | Equal to `cwd`, and to the project folder, for a session started at the project root | Matches. D still does not use it |
| Memory folder encoding | The session's transcript path was `<config>/projects/<path with every character outside [A-Za-z0-9-] replaced by "-">/<session>.jsonl`, the same rule as B §2 | Matches |

**Not observed** (needs an interactive terminal, another client or a longer run): `SessionEnd` reasons other than `other` (`clear`, `resume`, `logout`, `prompt_input_exit`), `PreCompact` with `trigger: "auto"`, the `timeout` ceiling of 60 s, IDE, desktop and cloud sessions, whether Claude Code git-ignores `settings.local.json` it did not create, and removal of a hook mid-session. D1 handles every unknown `reason`/`trigger` value as `other` (§5.1 step 1), so none of these can widen what a hook reads. D4 (the live check) is where the interactive ones are recorded.

**Blockers:** none. Every fact D1 depends on held or was not contradicted.

The memory folder is slice B's verified layout (B §2): `<claudeDir>/projects/<encoded-path>/memory/*.md`, where `<encoded-path>` replaces every character outside `[A-Za-z0-9-]` with `-`. `MEMORY.md` is an index and is not a memory.

### 2.2 Codex

The [Codex hooks page](https://learn.chatgpt.com/docs/hooks) (*summary*) documents `PreCompact` and `SessionEnd` hooks in `~/.codex/hooks.json`, `.codex/hooks.json` (trusted projects) or `[hooks]` in `config.toml`, with review in `/hooks` before non-managed hooks run. The trigger exists. What is missing is **a memory source to point at**: slice B's BJ2 found no documented per-project memory format (only an internal SQLite store), and the [config reference](https://learn.chatgpt.com/docs/config-file/config-reference) still names `$CODEX_HOME/memories/` without a format. A D hook lists memory files, so without a source it has nothing to list.

**Decided:** D supports Claude Code only. `hooks install --harness codex` does not exist. A Codex adapter is added after (a) slice B's `sources/codex.ts` exists (BJ2) and (b) a Codex probe like C0 has run. Both are follow-ups, and the `MemorySource` interface and draft format need no change for them (`trigger.harness` already names the tool).

## 3. Command surface

All new commands live in the existing `explorer-capture` bin, run from the person's checkout as in B §3 (`npx ./packages/capture-cli …` or `node packages/capture-cli/bin/explorer-capture.mjs …`).

```
explorer-capture hooks install   [--project <path>] [--claude-dir <path>]
explorer-capture hooks uninstall [--project <path>] [--discard-drafts]
explorer-capture hooks pause
explorer-capture hooks resume
explorer-capture hooks status
explorer-capture hooks clear     [--project <path>]
explorer-capture --drafts [--list] --origin <url> [--open] [--receipt <file>]
explorer-capture hook --project <path> --claude-dir <path>      # called by Claude Code only; not in --help
```

| Command | Effect |
| --- | --- |
| `hooks install` | §4.1. `--project` defaults to the current directory, resolved to an absolute real path. No `--yes` |
| `hooks uninstall` | §4.2. Removes only Explorer's entries. Drafts stay unless `--discard-drafts` |
| `hooks pause` / `resume` | §6. One switch for every installed project on this machine |
| `hooks status` | §4.3. Reads only Explorer's own files and the settings files it installed into |
| `hooks clear` | Deletes pending drafts (of one project with `--project`, else all) after a `yes` that names the count |
| `--drafts` | §7. Replaces the default sources (Claude Code discovery and `--dir`) with the drafts source. `--drafts` with `--dir` or `--claude-dir` is a usage error. `--drafts --list` prints the pending list and exits, with no network call and no content read |
| `hook` | §5. Reads stdin, writes at most one draft, prints nothing, exits 0 |

`args.ts` today rejects positionals (`allowPositionals: false`). D dispatches on `argv[0]` (`hooks`, `hook`) before `parseArgs`, so the existing B command line parses exactly as now (AC-D10 runs B's AC-B1 commands unchanged).

**Why `--drafts`, not `--dir <drafts>` (B §10).** `--dir` reads each file in the folder as a memory note and labels it "Local note". D's drafts hold no memory content (§1), and the trigger must reach the payload (§7.2), so the generic dir source cannot serve them. `--dir` keeps its B meaning.

## 4. Install, uninstall, status

### 4.1 Install

1. Resolve the project path (`realpath`), the Claude config root (`--claude-dir`, else `$CLAUDE_CONFIG_DIR`, else `~/.claude`), and the memory folder `<claudeDir>/projects/<encoded-path>/memory`. Refuse, with nothing written, if the project path is the home directory or `/`, or if `<claudeDir>/projects` does not exist ("Claude Code has not run here yet").
   **As built: `hooks install` refuses on Windows** (the command is a POSIX `sh` string with single-quoted paths): it prints "hooks install supports macOS and Linux", exits 1 and writes nothing. Other subcommands still run.
2. Build the exact command, with absolute paths so it does not depend on the shell's `PATH` or the current directory:

   ```
   '<process.execPath>' '<checkout>/packages/capture-cli/bin/explorer-capture.mjs' hook --project '<project>' --claude-dir '<claudeDir>'
   ```

   Each path is single-quoted, with `'` written as `'\''`. A path containing a newline is refused.
3. Show, before anything is written:
   - the settings file (`<project>/.claude/settings.local.json`), whether it exists, and the exact JSON that will be added:

     ```json
     { "hooks": {
         "SessionEnd": [ { "hooks": [ { "type": "command", "command": "<the command>", "timeout": 10 } ] } ],
         "PreCompact": [ { "hooks": [ { "type": "command", "command": "<the command>", "timeout": 10 } ] } ] } }
     ```
   - what the hook does: "When a Claude Code session in this project ends or compacts, it notes which saved memories in `<memory folder>` are new or changed: file names, sizes and dates only. It never opens a memory file or your conversation, never sends anything, and prints nothing. Drafts are kept in `<drafts folder>` until you run `explorer-capture --drafts`."
   - a warning when `<project>` is a git work tree and `.claude/settings.local.json` is not ignored (checked with a bounded read of `.gitignore` files on the path and `.git/info/exclude`; no `git` process): "This file is not git-ignored here. Add it to .gitignore so the hook's paths are not committed."
   - "It takes effect from your next Claude Code session in this project."
4. `Type yes to install:`. Anything else exits 0 with **no byte written anywhere**: no settings change, no `~/.explorer-capture` folder (AC-D1).
5. On `yes`:
   - Read and parse the settings file (missing = `{}`). Invalid JSON → stop with nothing written ("fix or move this file first").
   - Append one entry to each of `hooks.SessionEnd` and `hooks.PreCompact`, keeping every other key and entry as parsed.
   - Write with 2-space indentation by write-to-temp then rename. Keep the file's mode; a new file is `0600`.
   - Create the Explorer folder (§5.2) at `0700`. Record the install in `hooks/installs.json`.
   - Take the **baseline**: list the memory folder once and store it as the project's state (§5.3), so memories that already exist are not drafted. Those are slice B's backfill.
6. **Idempotent.** If an entry with Explorer's marker (§4.2) is already present for this project, nothing is appended; the command reports "already installed" and offers to rewrite the command if `execPath` or the checkout path changed (again behind `yes`).

### 4.2 Uninstall

- Explorer's entries are recognised by a marker, not by position: a `command` that contains `/packages/capture-cli/bin/explorer-capture.mjs' hook --project '<this project>'`. A hand-moved entry is still found.
- The command shows which entries it will remove, asks `yes`, then removes exactly those handler objects. An outer matcher group left with no handlers is removed, and so is an event array left empty, or a `hooks` object left empty, but only if D's install created them (recorded in `installs.json`). Every other key and entry stays deep-equal (AC-D2).
- The project's entry in `installs.json` and its state file are removed. Pending drafts stay, so the person can still confirm them, unless `--discard-drafts` was given.
- Uninstalling a project that has no Explorer entries exits 0 with "nothing to remove".
- **If the checkout is moved or deleted first,** Claude Code reports a failing hook command. `hooks status` names the stale install, and the README says to uninstall before moving the checkout.

### 4.3 Status

For each project in `installs.json`: project path, settings file, whether the entry is still present, whether the command's `execPath` and script still exist, pending drafts and files, the last trigger time, `overflow` and `skippedSecretNames` counts, and the last error code. Then the global pause state. Last line: "Claude Code's own `disableAllHooks` or managed-only policy can also turn hooks off; this command cannot see those."

## 5. The hook

### 5.1 What one run does

Claude Code runs the installed command with JSON on stdin. The hook:

1. Reads at most 64 KB of stdin and parses it. It keeps `hook_event_name` (must be `SessionEnd` or `PreCompact`, else exit), `reason` or `trigger` (one of the documented values, else `other`). Everything else, including `session_id`, `transcript_path` and `cwd`, is dropped unread.
2. **Paused?** If `hooks/paused` exists, exit. No listing happens (AC-D7).
3. Lists `<memory folder>` through a `ListingAccess` (B §5.1: `readdir` + `lstat`, no `readText` in the type). Candidates are B's rule: regular `*.md` files, not symlinks, not `MEMORY.md`. A symlinked or missing `memory/` lists nothing.
4. Compares with the project's state (§5.3). A file is **new** if absent from the state, **changed** if its size or `mtimeMs` differs. Removed files are dropped from the state silently.
5. **Name screen.** Each new or changed file name and the project path are passed through `scanText` from `src/capture/secrets.ts`. A file whose name matches a secret shape is **left out of the draft**, and `skippedSecretNames` is incremented. A project path that matches writes nothing and records `lastError: "PROJECT_PATH_SECRET"`. Content screening is not possible here, because the hook reads no content; it happens at confirm, on the exact envelope (§7.3).
6. No new or changed file → exit, nothing written.
7. **Caps.** At most **20 files per draft** (the newest by `mtimeMs`; J6 is the batch size anyway). The rest are left out of both the draft and the state, so the next trigger finds them again. If the project already has **50 pending drafts**, or the machine has **200**, nothing is written, the state is **not** advanced, and `overflow` is incremented. Nothing is dropped silently: `hooks status` and `--drafts` report both counts.
8. Writes the draft (§5.2), then advances the state for exactly the files in it.
9. Exits 0. stdout and stderr stay empty. Any exception is caught at the top: the hook records `lastError` as a fixed code (`STDIN_INVALID`, `STATE_INVALID`, `WRITE_FAILED`, …, never a message or a path) in the state file if it can, and still exits 0 with no output. A hook must never block or slow the person's session.

### 5.2 Where drafts live and what they contain

Root: `$EXPLORER_CAPTURE_HOME`, else `~/.explorer-capture`. Folders are `0700`, files `0600`. Nothing here is uploaded as-is.

```
~/.explorer-capture/
  hooks/installs.json              projects with hooks: path, settings file, command, created keys, installedAt
  hooks/paused                     present = paused (empty file)
  hooks/state/<pid>.json           last-seen { fileName: { size, mtimeMs } }, counters, lastError, lastTriggerAt
  drafts/<pid>/<createdAt>-<event>-<rand>.json
  sent.json                        clientCaptureIds already received from this machine (§7.4)
```

`<pid>` is the first 16 hex characters of `sha256(<absolute project path>)`, so file names carry no project name. `<createdAt>` is a compact UTC time (`20261228T100211Z`), and `<rand>` is 6 random hex characters, so two concurrent runs never pick the same name.

A draft (format `explorer-capture-draft`, version `1`):

```json
{
  "format": "explorer-capture-draft",
  "version": 1,
  "createdAt": "2026-12-28T10:02:11.123Z",
  "trigger": { "harness": "claude-code", "event": "SessionEnd", "detail": "prompt_input_exit" },
  "project": { "path": "/Users/me/dev/thing", "memoryDir": "/Users/me/.claude/projects/-Users-me-dev-thing/memory" },
  "files": [
    { "fileName": "feedback_testing.md", "size": 812, "mtimeMs": 1798452131000, "change": "new" },
    { "fileName": "project_scope.md", "size": 1290, "mtimeMs": 1798452120000, "change": "changed" }
  ],
  "truncated": 0
}
```

Allowed keys are exactly these (AC-D11 checks it). There is no memory text, no title from frontmatter, no session id and no transcript path. The absolute paths stay on this machine. The upload carries B's project label and file name, as today (§7.2).

### 5.3 Dedupe

| Level | Rule |
| --- | --- |
| Between triggers | The state holds each file's last drafted `size` and `mtimeMs`. `PreCompact` followed by `SessionEnd` with no memory change writes one draft, not two (AC-D4) |
| Across drafts | `--drafts` merges all pending drafts of a project to **one candidate per file name**, carrying the newest draft's trigger and time. Older drafts that only held that file are retired when it is received |
| Same bytes, new `mtimeMs` | The hook cannot tell (it reads no content), so it drafts the file again. At confirm, the CLI computes the `clientCaptureId` (B's digest of source, label, file name and body). If `sent.json` holds it, the file is shown as "already sent from this machine", is not offered for upload, and costs no upload (AC-D4) |
| Already received by another route | Same text uploaded by B earlier, without a local ledger entry: the server's content digest (`title`, `scope`, `excerpts`, `items`, `markdown`; `validate.ts:255`) is the same as B's, because the drafts source builds the same items (§7.2). The server answers `duplicate: true`: no new capture or proposal, one upload of the budget used (B §4, Reruns) |

### 5.4 Concurrency and failure

Two sessions of one project can end at the same moment. Each run writes its draft under a unique name and replaces the state file by write-temp-then-rename. The worst case is that both runs list the same change and two drafts name the same file. The "across drafts" merge in §5.3 turns them into one candidate, so no lock is needed. A state file that fails to parse is replaced by a fresh listing taken as the baseline, with `lastError: "STATE_INVALID"`; nothing is drafted on that run, so a corrupt file cannot flood the queue.

## 6. Pause, uninstall and revoke

#110 §5 asks that "pausing/revoking stops it". D has no long-lived credential and no background sender, so the things that can be stopped are drafting and a confirm run's uploads:

| Action | Stops | Mechanism |
| --- | --- | --- |
| `hooks pause` | Drafting, in every installed project, from the next trigger | Creates `hooks/paused`. The hook checks it before any listing and exits. State is not advanced, so `hooks resume` then drafts what changed while paused, once (AC-D7) |
| `hooks resume` | — | Removes `hooks/paused` |
| `hooks uninstall` | Drafting in that project, for good | Removes Explorer's settings entries (§4.2) |
| Claude Code `disableAllHooks` | All hooks, including Explorer's | Claude Code's own switch; nothing for D to build |
| **Deny** on the approval page, or letting the code expire | That confirm run, before anything is sent | B's device flow: exits with nothing sent (AC-B6) |
| **Revoke** the grant in Explorer during a confirm run | The rest of that batch | B's dispatch: `GRANT_REVOKED` stops the run. The rest are "not sent" and **their drafts stay pending** (AC-D8) |
| The run ends | Any further upload | B always revokes its grant at the end (`DELETE /grant`, also on Ctrl-C). The next upload needs a new approval |

So nothing can reach Explorer from D without a confirm run that the person starts, a `yes` and a fresh approval in the browser. AC-D8 checks the hook side statically and at run time.

## 7. Confirming a batch: `explorer-capture --drafts`

### 7.1 The run

B's `runBackfill` with one different source. Steps 1–12 of B §4 are unchanged, including the 20-per-approval cap (J6), the budget check before sending, sequential upload, revoke on every exit and the receipt.

1. **List (no content read).** The drafts source reads Explorer's own draft files (they contain names only) and merges them (§5.3). Each candidate shows B's project label (the trimmed encoded folder name, B §4 step 2), the humanised file name, size, date, `new` or `changed`, and its trigger, for example `session end · 2026-12-28 10:02` or `pre-compact (auto) · 2026-12-28 09:40`. Then any counts that need attention: `3 changes not drafted (queue was full)`, `1 file left out (its name looks like a secret)`. A file that no longer exists in the memory folder is listed as `gone` and cannot be ticked. A file whose current size or `mtimeMs` differs from the draft is marked `changed since the draft`: the preview shows what will actually be sent.
2. **Tick, read, build, screen, preview, `yes`:** exactly B §4 steps 3–6. The read goes through B's `FileAccess.readText` (no symlinks, 64 KB cap) on `<memoryDir>/<fileName>`; nothing else is opened.
3. **Connect, upload, follow, end access, receipt:** exactly B §4 steps 7–12.
4. **After the receipt** (§7.4): received files leave the queue; the rest stay.

`--drafts --list` stops after step 1. A `--drafts` run with nothing pending says "No drafts. Hooks are not installed" or "No drafts yet", and exits 0 with no network call. (As built: this message needs no `--origin`; with drafts pending, `--origin` is required as in B.)

### 7.2 The payload, and where the trigger is recorded

The envelope is B's (B §5.2): typed `explorer-capture` 1.0, one item, the kind proposed from `metadata.type` and confirmed by the person, `origin: "unknown"`, `references: [{ label: "Claude Code memory", citation: "<projectLabel> · <fileName>" }]`, `transfer: { previewedToUser: true }`. Only `client` differs:

```json
"client": { "name": "Explorer capture CLI (hook: session end)", "kind": "other", "version": "<pkg version>", "sessionRef": "hook:SessionEnd:prompt_input_exit:2026-12-28T10:02:11.123Z" }
```

| Event | `client.name` |
| --- | --- |
| `SessionEnd` | `Explorer capture CLI (hook: session end)` |
| `PreCompact` | `Explorer capture CLI (hook: pre-compact)` |

**Why `client`, and why no schema change.** The #110 acceptance says each upload "shows up as a pending proposal with its trigger recorded". The 1.0 schema has three places that could hold it. Checked on `main`:

| Field | Where it shows | Effect on dedupe | Verdict |
| --- | --- | --- | --- |
| `client.name` | The proposal's capture badge (`CaptureBadge`: "from agent capture · <name>", from the first receipt's `client`, `sqlGraphRepository.ts` `withCaptureInfo`) and the Capture tab's Recent row | `client` is **not** in the content digest (`validate.ts:255`) | **Used** for the human-readable trigger |
| `client.sessionRef` | Stored on the receipt (`capture_receipts.client`), returned by the signed-in `GET /api/capture/captures/:id` (`capture.receipts[].client`, `captureService.ts`); not displayed | Not in the digest | **Used** for the machine-readable trigger, event detail and draft time. It holds no session id |
| `items[].references` | Becomes a "References:" line in the claim's body (`structuralPatcher.ts` `bodyOf`), so it stays in the node after accept | **In** the digest: the same memory would become a new capture per trigger and never match B's upload | Not used |

Both `client` fields are part of the envelope `scanForSecrets` screens (B §5.3), and both are covered by the 1.0 schema (`schema.ts`: `client: { name, kind, version, sessionRef }`). The longer name is 40 characters; the badge trims at 80 (`sqlHelpers.ts` `captureClientName`). **No API or schema change.** A first-class `transfer.trigger` field was considered and not taken: it would change the strict 1.0 schema for every client, and nothing in the acceptance needs it.

`clientCaptureId` stays B's formula (`cli-` + digest of source kind `claude-code`, project label, file name and body). A memory uploaded through B and then through D therefore has the same id within a grant and the same server digest. The trigger and time are deliberately **not** part of either, so a second trigger over the same text never creates a second capture.

### 7.3 Secret screening

Two local layers and the server's backstop:

1. **At draft time (§5.1 step 5):** names only. A secret-shaped file name never enters a draft, and a secret-shaped project path stops the hook.
2. **At confirm time:** B's `screenEnvelope` on the exact envelope that would be sent, including `client.name` and `client.sessionRef`. A finding excludes that memory and shows only path and kind (`excluded: possible github-token at items[0].body`). There is no override. The draft stays pending, so after the person fixes the file the next confirm run offers it again.
3. **Server:** `POSSIBLE_SECRET` stays as the backstop (B §4 step 9).

### 7.4 After the receipt

For each receipt row (D2 adds the `clientCaptureId` and source file to `ReceiptRow`, which today carries only title, status, detail and capture id):

| Row status | Queue | `sent.json` |
| --- | --- | --- |
| `received`, `draft-ready`, `nothing-new`, `organizing`, `already-received` | The file leaves the queue. A draft whose files have all left is deleted | `clientCaptureId` added |
| `excluded` (local or server secret, too long), `failed`, `not-sent` | Stays pending | — |
| Not ticked, or dropped with `x <n>` | Stays pending | — |

`sent.json` keeps the newest 1,000 ids (about 40 KB). It holds hashes only, no titles or text. Deleting it only means a later identical draft costs one upload and comes back `already received earlier`.

## 8. API, data, limits and prerequisites

- **API and schema:** none (§7.2). D uses `POST /capture-api/v1/device`, `/token`, `/captures`, `GET /captures/:id` and `DELETE /grant` exactly as B does.
- **D1, Worker, migration:** none. No table, column or route.
- **Credential:** none new. Each confirm run uses B's one-shot device grant, revoked at the end. D does **not** use slice C's connection: C's limit of 10 receipts per rolling hour (CJ3) is below a 20-memory batch, and C's `capture_upload` is one call per memory with a client prompt each, which suits an agent, not a batch.
- **Limits:** unchanged. B's 20 per approval and the approval form's budgets. The local caps (20 files per draft, 50 pending drafts per project, 200 per machine, 1,000 ledger ids) are constants in `packages/capture-cli/src/hooks/limits.ts`. They bound local disk and noise and change nothing on the server.
- **Archive (#79): not a prerequisite for D.** Decided. B §9 and CJ4 tie #79 to continuous capture because a standing credential lets unreviewed envelopes pile up on the server. D adds no credential and no server state: drafts accumulate **locally**, and the server receives exactly what a person-run B batch would send. CJ4 still governs C's switch. If D ever uploads through C (not designed here), CJ4 applies to that route.
- **#29 accept/discard observation: not a gate for building D.** Decided. C §13 asked to watch the ratio "before slice D adds hooks" because more automatic sending means more to review. In D the person still starts each batch, ticks each memory and types `yes`, so review volume is bounded the way B's is. D4 (§9) records the counts of hook-sourced proposals accepted and discarded in the live check, and `agent-capture-status.md` carries them next to #29's numbers once #29's measurement lands. Nothing in D waits for #29.

## 9. Slices

| Slice | Scope | Files | Depends on | Exit gate |
| --- | --- | --- | --- | --- |
| **D0 Probe** | Real Claude Code against an isolated `CLAUDE_CONFIG_DIR`, a throwaway project and a local fake model API (as C0, §3.1 there): a stub hook that records stdin and timing. Observe every *summary* row of §2.1: stdin fields, `SessionEnd` reasons and budget with `"timeout": 10`, `PreCompact` stdout effect (the fake model API captures the compaction request), file-watcher pickup of `settings.local.json`, `disableAllHooks`, and whether exit-0 stderr is shown. Probe config is removed afterwards; nothing from it is committed except the result table | `docs/spec-capture-hooks.md` §2.1 (results table) | — | Table filled with versions. **A blocker (a fact D relies on is false) stops D1 and comes back to the design owner** |
| **D1 Hook and install (offline)** | `hooks` subcommands, `hook` entry, settings-file edit, drafts store, state, caps, name screen, pause. **No network module on the hook path** | `packages/capture-cli/src/hooks/{install,settingsFile,hook,drafts,state,limits}.ts`, `src/main.ts` (dispatch on `argv[0]`), `src/fsPort.ts` (atomic write, rename, mkdir, unlink: still the only `fs` importer), `src/fsTypes.ts`, `tests/captureCliHooks*.test.ts`, `tests/fixtures/capture-cli/hooks/**` | D0 | AC-D1–D7, AC-D8 (i), AC-D10, AC-D11 (drafts leg) |
| **D2 Confirm path** | `--drafts` source and listing, `client` override in `buildPayload`, `ReceiptRow` ids, post-receipt queue update, `sent.json`; Playwright project `hooks-drafts` (B's `devServer` helper, next free port) | `packages/capture-cli/src/sources/drafts.ts`, `payload.ts`, `receipt.ts`, `run.ts`, `args.ts`, `deliver.ts` (row ids only), `playwright.onboarding.config.ts` (one project), `tests/e2e/hooks-drafts.app.spec.ts` | D1 | AC-D4 (confirm legs), AC-D6 (confirm leg), AC-D8 (ii), AC-D9, AC-D11 |
| **D3 Docs** | README "Optional hooks"; `docs/getting-started.md` subsection; `docs/agent-capture-status.md` row; guide pointer (below) with version bump and regenerated `public/agents.md`; this spec's status line | those files | D2 merged | drift and no-secret tests green; AC-D10 (guide leg) |
| **D4 Live check** | Owner-run with a real Claude Code and real memories, local dev entry (DJ4) | `docs/agent-capture-status.md` (counts, timings, blockers only) | D3 | AC-D12. **Not counted until run** |

**Guide pointer (D3).** In `docs/agent-capture-guide.md` §1.1, after B's CLI bullet: *"If the person wants memories captured automatically at the end of sessions, tell them they can turn on Explorer's optional hooks for one project, in their own terminal: `npx ./packages/capture-cli hooks install`. The hooks only note which memories changed; nothing is sent until they run `explorer-capture --drafts` and confirm. Do not install or edit hooks for them."* Guide §7 hard rules and rule 2 are unchanged. The `captureInstruction` variants do not change.

**Coordination.** On 2026-12-28 no open PR touches `packages/capture-cli/**`, `tests/captureCli*`, `playwright.onboarding.config.ts` or the capture docs (`gh pr list --state open --json number,files`). Each D PR states the same check before opening. D3 waits for any open PR on `docs/agent-capture-guide.md` or `public/agents.md`. **Owner:** the #110 implementation task (`99109b20-89b2-46d8-b815-8a247bd62d6c`) for D0–D3.

## 10. Acceptance

All runs are local: unit tests, the dev entry with a fresh local D1, no AGENTAAB key, no model or paid call, and **synthetic** fixtures only. `HOME`, `CLAUDE_CONFIG_DIR` and `EXPLORER_CAPTURE_HOME` point at a temporary copy of `tests/fixtures/capture-cli/hooks/` (a project folder with a `.claude/settings.local.json` that already holds one unrelated hook and one unrelated key, a Claude config root whose `projects/<encoded>/memory/` has 4 memory files and `MEMORY.md`, a sentinel file used as `transcript_path`, and a second project that must never be touched). Planted secrets are built at test setup by string concatenation (B §13), never committed. Hook runs are child processes (`node bin/explorer-capture.mjs hook …` with stdin piped), so stdout, stderr and the exit code are the real ones. Each PR pastes the command output and the evidence named in the table.

| AC | How it is run | Pass (quantified) | Evidence |
| --- | --- | --- | --- |
| **AC-D1 Install** | (D1) `hooks install --project <fixture>` with stdin `yes`; again with `no`; again with `yes` (already installed); with a project path containing a space and a `'`; with the home directory; with invalid JSON in the settings file | `yes`: the settings file gains exactly 2 handlers (one per event) whose `command` equals §4.1's string, and the rest of the file is deep-equal to before. New file mode `0600`, folder `0700`; baseline state lists the 4 files. `no`: SHA-256 of the settings file unchanged **and** `EXPLORER_CAPTURE_HOME` does not exist. Second `yes`: still exactly 2 handlers. The quoted command runs under `/bin/sh -c` and reaches `hook`. Home directory and invalid JSON: exit 1, zero bytes written | Test output; before/after JSON snapshot in the test |
| **AC-D2 Uninstall** | (D1) After AC-D1, `hooks uninstall` with `yes`; with the Explorer entry hand-moved into another matcher group; twice in a row; with `--discard-drafts` | Only Explorer's handlers are removed; the unrelated hook and key are deep-equal to the pre-install file; containers D created and left empty are removed, containers that existed before are kept. Moved entry still found. Second run: exit 0, "nothing to remove", file hash unchanged. Drafts kept without the flag (count unchanged), all deleted with it | Test output, file diffs |
| **AC-D3 Hook run** | (D1) After install, add 2 memory files and modify 1, then run the hook with `SessionEnd` stdin (with `transcript_path` = the sentinel and a `cwd` of the second project); then a `PreCompact` run (`trigger: "auto"`) after one more change. Both under B's `trace-fs.mjs` preload, plus a preload that makes `fetch`, `node:net`, `node:http(s)` and `node:dns` throw and record any attempt. Timing: 20 runs over a 50-file memory folder | Exactly 2 drafts; the first has 3 files (`new`, `new`, `changed`) and trigger `SessionEnd/<reason>`, the second 1 file and `PreCompact/auto`. Each run: **0 bytes** of stdout and of stderr, exit 0. The trace shows **no open** of any memory file, the sentinel, or any path under the second project; only Explorer's own files are opened. **0** network attempts. Draft keys exactly §5.2's. p95 wall time **< 500 ms** | Test output with the trace summary and the timing line |
| **AC-D4 Dedupe** | (D1) `PreCompact` then `SessionEnd` with no change between. (D2) Two drafts naming the same file; a file whose `mtimeMs` changed but bytes did not, after it was received once; a memory first uploaded by B (no ledger entry), then drafted and confirmed | One draft, not two. One candidate per file, showing the newer trigger. The touched file is listed as "already sent from this machine" and **0** upload requests are made for it (counting fake server). B-then-D: the server answers `duplicate: true`, the proposal count is unchanged | Test output; e2e row counts |
| **AC-D5 Caps** | (D1) 25 new files; 50 pending drafts for the project then one more trigger; 200 across projects | Draft holds 20 files and `truncated: 5`; the next trigger drafts the remaining 5. At 50: no new draft, the state file's `files` is not advanced (so the new file is found again later), `overflow` = 1 and `lastTriggerAt` is updated, and `hooks status` and `--drafts --list` both show it. Same at 200 | Test output |
| **AC-D6 Secret screening** | (D1) A memory file whose **name** holds a planted token. (D2) A memory whose **body** holds a planted token, drafted, then ticked with 2 clean ones | The name: not in any draft, `skippedSecretNames` = 1, the name appears in no Explorer file and no output. The body: drafted by name (the hook reads no content), then at confirm shown as `excluded: possible github-token at items[0].body` with no matched text, not in the preview, not passed to the transport, and still pending afterwards. The server's `scanForSecrets` on the same envelope returns the same `{ path, kind }` | Test output |
| **AC-D7 Pause and resume** | (D1) `hooks pause`, change 2 files, run both events; `hooks resume`, run one event | While paused: **0** `listDir` calls (instrumented `ListingAccess`), no draft, state hash unchanged. After resume: one draft with exactly the 2 files | Test output |
| **AC-D8 No sending without a person** | (i, D1) A lint test walks the import graph from `src/hooks/hook.ts` and fails if it reaches `transport.ts`, `http.ts`, `deliver.ts`, `open.ts` or any `node:net`/`http`/`https`/`dns` import, or uses `fetch`; AC-D3's network trap stays at 0. (ii, D2) Transport against a local fake server: in a `--drafts` batch of 3, upload 2 answers `401 GRANT_REVOKED` | (i) Lint passes; reaching any of those fails it. (ii) Receipt: 1 received, 2 not sent; the 2 stay pending in the queue; `sent.json` gains exactly 1 id; `DELETE /grant` is still called; exit 2 | Test output |
| **AC-D9 Confirm, trigger recorded** | (D2, e2e project `hooks-drafts`) Fixture drafts from one `SessionEnd` and one `PreCompact`. The CLI runs `--drafts --origin <dev>` as a child process with scripted stdin (tick both, `yes`); the browser approves "Up to 3". Then a second run answers `no` at the preview against a counting fake server | 2 pending proposals. Their capture badges read `from agent capture · Explorer capture CLI (hook: session end)` and `… (hook: pre-compact)` (`data-testid="capture-badge"`). `GET /api/capture/captures/:id` returns `capture.receipts[0].client.sessionRef` = `hook:<event>:<detail>:<createdAt>` of the draft. Accepted graph and head are unchanged (#42 §11.3 oracle) until one is accepted in Graph Diff, and change only then. Both files leave the queue and both ids are in `sent.json`. The grant shows as revoked. `no`: **0** requests, queue unchanged | Playwright report; screenshot of the badge (1440, light) |
| **AC-D10 Off by default** | (D1) A fresh fixture home; run `--list`, `--drafts --list`, `hooks status`, `hooks pause`, `hooks resume`, B's AC-B1 commands. (D3) grep `public/agents.md` and `src/capture/prompt.ts` output | No settings file anywhere in the fixture is created or changed (hash every `settings*.json` before and after). `hooks status` says "not installed". B's commands behave as AC-B1. `--list` creates no `EXPLORER_CAPTURE_HOME`. In the guide, `hooks install` appears only in the "tell them they can… do not install or edit hooks for them" sentence, and no instruction variant contains it | Test output; grep output |
| **AC-D11 Hygiene** | (D1, D2) After AC-D3 and AC-D9, scan every file under `EXPLORER_CAPTURE_HOME`, the fixture home, stdout, stderr and the `--receipt` file | No `egt_` or `edc_`. Drafts and state contain no memory body text (each fixture body carries a unique marker string; 0 hits) and no `session_id` value from stdin | Test output |
| **AC-D12 Live** | (D4, owner-run, DJ4) Real Claude Code on the person's machine, one project they choose, local dev entry: install, work a session that writes memories, `/compact`, exit, `--drafts`, confirm, review; then pause, a session, resume; then uninstall, a session | Drafts appear after compaction and exit with the right triggers. Confirmed memories arrive as pending proposals with the trigger badge; the map changes only on accept. Nothing is drafted while paused or after uninstall. Claude Code version, hook timings, and counts of accepted and discarded hook proposals are recorded. **Not counted as passed until run** | Row in `docs/agent-capture-status.md`; no content |

**Commands** (each implementation PR pastes the output):

```
pnpm typecheck && pnpm test                                                          # AC-D1–D8, D10, D11 (unit and child-process)
pnpm exec playwright test -c playwright.onboarding.config.ts --project hooks-drafts  # AC-D9 (D2)
pnpm exec playwright test -c playwright.onboarding.config.ts --project backfill --project backfill-expiry   # B unchanged
pnpm e2e:onboarding && pnpm e2e:app                                                  # existing suites stay green
pnpm agent-docs:generate && git diff --exit-code public/agents.md public/agents        # D3
```

## 11. Risks

- **The Claude Code memory layout and hook input are not frozen contracts.** D0 observes them at one version, the README records it, and every unknown value degrades to `other` or to "nothing drafted", never to a wider read.
- **mtime-based change detection** drafts a touched but unchanged file. The ledger keeps that from costing an upload (§5.3).
- **A hook command with absolute paths goes stale** when Node or the checkout moves. Claude Code then reports a failing hook; `hooks status` names it and the README says to uninstall first.
- **`.claude/settings.local.json` may not be git-ignored** when D creates it. Install warns (§4.1 step 3). The command contains local paths, not secrets.
- **Drafts can sit unconfirmed.** That is by design (J3). The caps stop growth, and `hooks status` shows the count. A reminder (for example a `SessionStart` message) is not in D, because Claude Code would add it to the model's context.
- **Sessions started in a subfolder** write memory to a different folder than the installed project's and are not covered. D0 records what Claude Code does; the README says to install where sessions start.
- **Project labels can differ from B's in one edge case.** B adds a `#2` suffix when two folders trim to the same label, and which folders are listed differs between a B run and a `--drafts` run. Then the citation, and so the server digest, differs, and the same memory sent through both routes becomes two proposals. The person sees both and can reject one.
- **Codex users get nothing from D** until a Codex memory source exists (§2.2).

## 12. Decisions for Jerry (open; recommendations, not decisions)

None of these blocks D0–D3: each recommendation is the narrower option, and the design above is written for it.

| # | Question | Options | Recommendation |
| --- | --- | --- | --- |
| **DJ1** | What does a draft hold? | (a) Names, sizes and dates of new or changed memory files; content is read only at confirm, for ticked files. (b) A copy of each changed memory's content at trigger time, screened for secrets first. This freezes the text but means the hook reads content nobody ticked and keeps a second copy of it on disk. (c) Also read the session transcript to draft from the conversation itself | **(a)**: keeps #110 §3's "reads only what was ticked" literally true and needs no model. (b) and (c) widen what is read automatically; (c) also needs a model to turn a transcript into claims |
| **DJ2** | Install scope | (a) One named project per install, in its `.claude/settings.local.json`. (b) Also offer user-level `~/.claude/settings.json`, so every project's session end drafts that project's memories | **(a)**: consent is per project (J1's "the project the person names"). (b) is one command for all projects but turns on drafting in projects the person never named |
| **DJ3** | Who installs | (a) Only the person, with `explorer-capture hooks install` in their own terminal; the guide tells the agent to point at it and never install. (b) #110 §2's one-prompt flow lets the agent install hooks after a yes, as C's instruction does for the MCP server | **(a)**: an agent editing settings files that run commands later is a larger automation step than adding an MCP server, and the CLI is needed at confirm time anyway |
| **DJ4** | Live check with real memories | (a) Jerry runs D4 himself on the local dev entry, in a project he chooses; only counts, timings and blockers are recorded. (b) Synthetic only for now | **(a)** after D3 merges, like BJ6 |

## 13. Authorization limits

This document authorizes no deploy, remote migration, Cloudflare change, npm publish, paid call or use of real memories. D0 and the tests use synthetic content and isolated configuration directories; D4 needs Jerry's go-ahead (DJ4).
