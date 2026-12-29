# Getting started

Explorer keeps a **living map** of what you are working out: you add notes and AI conversations, review what each new
source changes in the map, and later pick up where you stopped. This page gets you from a fresh clone to that loop in
about ten minutes. Everything below runs on your own machine: no account, no network calls, no AI required.

> Status: this is a prototype. See [What works today](#what-works-today-and-what-does-not) before relying on it.

## 0. Requirements

A recent Node.js (developed on Node 26) and [pnpm](https://pnpm.io). Then, once:

```sh
pnpm install
```

## 1. Look around first: the sample workspace (2 minutes)

```sh
pnpm demo            # http://localhost:5199
pnpm demo --reset    # throw the sample away and start again
```

You get a small, made-up research trail ("Why do long agent runs fail more often than short ones?") on **its own local
database** (`node_modules/.tmp/demo-d1`, under its own database identity, so `pnpm dev` can never open it by mistake; `DEMO_STATE_DIR` must stay inside `node_modules/.tmp`, and start and `--reset` refuse a directory that holds any other database or resolves outside it through a symlink). A banner on every page says **Sample workspace — not your data**, and there is no
way to merge it into another workspace. The map was written by hand: nothing in it came from an AI, and nothing was
accepted on your behalf.

Try the loop on it. The inputs are in [`evals/product-demo/agent-harness-trail/`](../evals/product-demo/agent-harness-trail/):

1. Open **Map**. In the right-hand panel keep **Structural import (no AI)**, attach `input-2-ai-conversation.md`, set its
   origin to *Mixed / unknown*, and press **Add to map**. This is a draft: the map does not change.
2. Press **Review**. You see what the new source would change, including **evidence added to a hypothesis that is
   already in your map** and **new links to it**. Accept some changes, reject or edit others, then **Accept all** for the rest.
3. Add `input-3-followup.md` the same way. Come back later: Home shows **What's changed** since you last pressed
   **Mark as seen**, and the frontier you stopped at under **Continue exploring**.

## 2. Your own workspace (5 minutes)

```sh
pnpm db:migrate:local   # creates your local database (.wrangler/state)
pnpm dev                # http://localhost:5173
```

1. **First map.** Home shows an empty-state card. Press **Paste a note or AI conversation** (or drop a `.md` / `.txt`
   file). Notes work best with lines such as `Question:`, `Hypothesis:`, `Evidence:`, `Next:`; an AI transcript works too.
   Whatever you send becomes a **draft**; **nothing is in your map until you accept it**.
2. **Review and accept.** Every change shows its source lines and who said it (your own thinking, an external source,
   or an AI). Accept all, or pick.
3. **A second, related source.** This is where it pays off: a source that repeats or extends something you already
   have is attached to the existing node instead of duplicated, and its new claims are linked to it. The panel reminds
   you: *Add a related source to see what changes*.
4. **Edit by hand.** Open a node (`/graph/<id>` or click it on the map) to change its title and notes, add a branch, or
   link it to another node. Manual edits are saved as history like everything else.
5. **Frontier.** Mark an open question as a frontier and write its next action. Home shows it under **Continue
   exploring** with the reason you stopped.
6. **Come back.** Home shows **What's changed** since your last **Mark as seen**. Review it, then mark it seen. The
   cursor only moves when you press the button; opening the app never moves it.
7. **Export and import.** **Import / Export** in the top bar's ⋯ menu (`/data`) downloads a map snapshot, a ZIP of the whole workspace
   (also `GET /api/interchange/archive?acknowledgeSensitive=1`) or the older single-file JSON, and imports a file for review.

### Bring in memories from several projects

If your Claude Code keeps saved memories for several projects, you can send the ones you choose to the review queue in one go. Run this yourself in a terminal, from your Explorer checkout (Node.js 22.18 or newer):

```sh
npx ./packages/capture-cli --list                          # project and file names only, nothing is read
npx ./packages/capture-cli --origin http://localhost:5173
```

You tick up to 20 memories, see the exact text of each, and type `yes`. Explorer then shows a code to approve ("Up to N uploads"). Each memory arrives as a **draft**; your map changes only when you accept it. Details: [packages/capture-cli](../packages/capture-cli/README.md).

### Optional hooks: note changes as you work (off by default)

Hooks are off until you turn them on, for **one project at a time**, in your own terminal (Node.js 22.18 or newer, Mac or Linux). Nothing in Explorer or in an agent's instructions installs them.

```sh
npx ./packages/capture-cli hooks install --project /path/to/your/project   # shows the exact change, then asks you to type yes
npx ./packages/capture-cli hooks status                                    # what is installed, paused and waiting
npx ./packages/capture-cli --drafts --list                                 # waiting drafts: file names, sizes, dates
npx ./packages/capture-cli --drafts --origin http://localhost:5173         # tick, preview, type yes, approve: as above
npx ./packages/capture-cli hooks pause                                     # stop noting changes (resume to continue)
npx ./packages/capture-cli hooks uninstall --project /path/to/your/project
```

When a Claude Code session in that project ends or compacts, the hook writes a small local note of which saved memories are new or changed: **file names, sizes and dates only**. It never opens a memory file or your conversation, never uses the network and prints nothing. The notes sit under `~/.explorer-capture` (or `$EXPLORER_CAPTURE_HOME`). Only when you run `--drafts` do you see what is waiting, tick files, read the exact text, and type `yes`; the upload is the same one-time approval as above, and each memory still arrives as a **draft** for you to accept. The proposal in Review says which trigger it came from. Details: [packages/capture-cli](../packages/capture-cli/README.md#optional-hooks).

### Keep Claude Code connected (experimental)

Instead of typing a code each time, you can connect Claude Code once. It gets one tool that only puts memories into your review list, and each upload still needs your yes. With `pnpm dev` running and the database migrated:

```sh
claude mcp add --transport http --scope user explorer-capture http://localhost:5173/capture-api/v1/mcp
claude mcp login explorer-capture
```

Then start a new session. End it with **Revoke** under Capture → From an agent → Connected tools. This has not yet been checked with a real Claude Code against Explorer itself, and Codex is not verified. A deployed Explorer has it switched off by default. Details: [the guide](./agent-capture-guide.md), section 8.

The first-run checklist on Home is stored in your browser only and disappears after the second source.

## 3. Optional: AI

AI is optional. Without it, everything above works with the structural importer. To let a model read your sources,
configure an [agentaab](../agentaab) capability (`AGENTAAB_BUSINESS_SLUG`, `AGENTAAB_RUNTIME_TOKEN`; see the README).
Explorer holds no model key. Model calls may cost money and send your text to the provider you configure; the
structural mode never does.

## Where your data lives

In the local database you created above: `.wrangler/state` for `pnpm dev`, `node_modules/.tmp/demo-d1` for `pnpm demo`.
Nothing leaves your machine unless you configure AI. Back up by exporting the archive; delete by removing that
directory.

## What works today, and what does not

| Works | Not yet |
| --- | --- |
| Draft → review → accept for notes and AI conversations, with source and authorship shown | A **restore button** in the UI. Restore of an exported archive into a fresh instance works through the API (`POST /api/interchange/restores`) and is checked by `pnpm e2e:activation --project restore`. |
| Second-source additions: evidence attached to existing nodes, links to them (no AI needed) | **Field updates of an existing node from an AI run** (#9): the structural importer never proposes them and the AI producer cannot emit them yet |
| Edit, reject, or accept per change; manual editing; frontiers; since-last-visit | In-place review on the canvas (#9 slice 3b is in progress) |
| Sample workspace, local only | A hosted version, sign-in, sharing, billing |

## How this is checked

The whole path above is exercised by browser tests on a clean instance with synthetic data:

```sh
pnpm e2e:activation                       # api + browser + demo projects, each on its own database
RECORD=1 pnpm e2e:activation --project browser   # also keeps a video of each test under test-results/
```

Results and limits: [`docs/acceptance/29-activation-a0-a7.md`](./acceptance/29-activation-a0-a7.md).
