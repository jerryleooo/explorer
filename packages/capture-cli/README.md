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
