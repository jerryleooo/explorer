# explorer-capture (local backfill CLI, #110 slice B)

Run it yourself, in your own terminal, from your Explorer checkout. It lists your saved Claude Code memories **by project and file name only**, lets you tick up to 20, reads only those, screens them for secrets, shows the exact payloads and, after you type `yes`, sends each as one memory to Explorer's **review queue**. Nothing changes your map until you accept it in Explorer.

```
npx ./packages/capture-cli --list
npx ./packages/capture-cli --origin https://<your-explorer-host>
node packages/capture-cli/bin/explorer-capture.mjs --origin http://localhost:5173   # needs no npm
```

Needs Node.js 22.18 or newer (it runs the TypeScript sources with Node's built-in type stripping; there is no build step and no dependency). It is private and is not published to npm.

Status: **Slice B complete (B1–B4).** After you type `yes` it asks Explorer for a code (the existing device flow), you approve it in Explorer ("Up to N uploads", which the CLI tells you), it sends one memory per upload, follows each draft for up to 90 s, and **always ends the access** (also on Ctrl-C). On POSIX it uses `O_NOFOLLOW` to refuse symlinks atomically at open; on Windows (where `O_NOFOLLOW` is undefined) it falls back to an `lstat` check before opening. Nothing in Explorer's map changes until you accept the drafts there.

Design: [`docs/spec-capture-backfill-cli.md`](../../docs/spec-capture-backfill-cli.md). Source: Claude Code memory format as verified on 2026-12-12 (Claude Code 2.1.330); it is not a public contract, so `--dir <folder>` always works.

## Optional hooks

Off by default. `explorer-capture hooks install [--project <path>] [--claude-dir <path>]` shows the exact change to that project's `.claude/settings.local.json` (a `SessionEnd` and a `PreCompact` handler) and writes it only after you type `yes`. It refuses on Windows and when the settings file is not valid JSON or is a symlink. Other subcommands: `hooks uninstall [--discard-drafts]`, `hooks pause`, `hooks resume`, `hooks status`, `hooks clear`.

The hook only lists the project's memory folder and records **file names, sizes and modified times** in a small draft under `$EXPLORER_CAPTURE_HOME` (default `~/.explorer-capture`). It never opens a memory file, the conversation or any other project, never touches the network, prints nothing and always exits 0. Names that look like a secret are counted, not stored. Limits: 20 files per draft, 50 pending per project, 200 per machine.

`explorer-capture --drafts --list` shows what is waiting. `explorer-capture --drafts --origin <url>` is the normal run over those drafts: tick, read only the ticked files, screen, preview, type `yes`, one-time approval, one memory per upload. Received files leave the queue and their ids go to `sent.json`, so the same memory is not offered twice. The trigger is recorded on the proposal in Review (`Explorer capture CLI (hook: session end | pre-compact)`).

Design and acceptance: [`docs/spec-capture-hooks.md`](../../docs/spec-capture-hooks.md).
