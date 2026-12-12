# explorer-capture (local backfill CLI, #110 slice B)

Run it yourself, in your own terminal, from your Explorer checkout. It lists your saved Claude Code memories **by project and file name only**, lets you tick up to 20, reads only those, screens them for secrets, shows the exact payloads and, after you type `yes`, sends each as one memory to Explorer's **review queue**. Nothing changes your map until you accept it in Explorer.

```
npx ./packages/capture-cli --list
npx ./packages/capture-cli --origin https://<your-explorer-host>
node packages/capture-cli/bin/explorer-capture.mjs --origin http://localhost:5173   # needs no npm
```

Needs Node.js 22.18 or newer (it runs the TypeScript sources with Node's built-in type stripping; there is no build step and no dependency). It is private and is not published to npm.

Status: **B1 (offline core)**. Listing, selection, local screening, the exact preview and the `yes` gate work. The upload step (device-code approval, sending, receipts) arrives with B2; until then a confirmed run sends nothing and says so.

Design: [`docs/spec-capture-backfill-cli.md`](../../docs/spec-capture-backfill-cli.md). Source: Claude Code memory format as verified on 2026-12-12 (Claude Code 2.1.330); it is not a public contract, so `--dir <folder>` always works.
