import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { normalizeOrigin, parseCliArgs, USAGE } from "./args.ts";
import { makeDeliver } from "./deliver.ts";
import { createFileAccess, createStoreAccess } from "./fsPort.ts";
import { fileURLToPath } from "node:url";
import { hooksCommand } from "./hooks/commands.ts";
import { runDrafts } from "./hooks/confirm.ts";
import { pendingView, renderDraftListing } from "./hooks/draftsList.ts";
import { explorerHome, hookPaths } from "./hooks/paths.ts";
import { realClock, type Clock, type FetchLike } from "./http.ts";
import { openInBrowser } from "./open.ts";
import { DeviceGrantTransport } from "./transport.ts";
import type { FileAccess, StoreAccess } from "./fsTypes.ts";
import { createNodeIo, type Io } from "./io.ts";
import { renderListing } from "./listing.ts";
import { discover, runBackfill, type Outgoing, type RunResult } from "./run.ts";
import { receiptJson, type ReceiptRow } from "./receipt.ts";
import { claudeCodeSource } from "./sources/claudeCode.ts";
import { dirSource } from "./sources/dir.ts";
import { VERSION } from "./version.ts";

export interface MainDeps {
  io?: Io;
  files?: FileAccess;
  homeDir?: string;
  /** Replaces the device-flow upload (tests). */
  deliver?: (batch: Outgoing[]) => Promise<ReceiptRow[]>;
  fetch?: FetchLike;
  clock?: Clock;
  open?: (url: string) => void;
  store?: StoreAccess;
  cwd?: string;
  binPath?: string;
}

/** Returns the exit code. 0 done or cancelled by the person · 1 usage or connection error · 2 some memories excluded, failed or not sent. */
export async function main(argv: string[], env: Record<string, string | undefined>, deps: MainDeps = {}): Promise<number> {
  // `hook` is what Claude Code runs: it reads its own stdin, so no readline may be opened on it, and it prints nothing.
  if (argv[0] === "hook") {
    const { hookMain } = await import("./hooks/hookEntry.ts");
    return hookMain(argv.slice(1), env);
  }
  const node = deps.io ? null : createNodeIo(process.stdin, process.stdout, process.stderr);
  const io = deps.io ?? node!.io;
  try {
    if (argv[0] === "hooks") {
      const homeDir = deps.homeDir ?? env.HOME ?? homedir();
      const store = deps.store ?? createStoreAccess();
      return await hooksCommand(argv.slice(1), {
        io,
        store,
        listing: deps.files ?? createFileAccess(),
        env,
        homeDir,
        cwd: deps.cwd ?? process.cwd(),
        execPath: process.execPath,
        binPath: deps.binPath ?? join(dirname(fileURLToPath(import.meta.url)), "..", "bin", "explorer-capture.mjs"),
      });
    }
    const parsed = parseCliArgs(argv);
    if (!parsed.ok) {
      io.error(`${parsed.message}\nRun with --help for usage.\n`);
      return 1;
    }
    const { args } = parsed;
    if (args.help) {
      io.write(USAGE);
      return 0;
    }
    if (args.version) {
      io.write(`${VERSION}\n`);
      return 0;
    }
    const homeDir = deps.homeDir ?? env.HOME ?? homedir();
    const store = deps.store ?? createStoreAccess();
    const draftPaths = hookPaths(explorerHome(env, homeDir));
    if (args.drafts && args.list) {
      io.write(renderDraftListing(await pendingView(store, deps.files ?? createFileAccess(), draftPaths, homeDir)));
      return 0;
    }
    if (args.drafts) {
      // Nothing pending means no network call, and no --origin is needed to say so.
      const view = await pendingView(store, deps.files ?? createFileAccess(), draftPaths, homeDir);
      if (!view.listing.items.length) {
        io.write(renderDraftListing(view));
        return 0;
      }
    }
    let origin = "";
    if (!args.list) {
      if (!args.origin) {
        io.error("--origin is required to upload (the Explorer to send to). Use --list to just see your memories.\n");
        return 1;
      }
      const checked = normalizeOrigin(args.origin);
      if (!checked.ok) {
        io.error(`${checked.message}\n`);
        return 1;
      }
      origin = checked.origin;
    }
    const claudeDir = args.claudeDir ?? env.CLAUDE_CONFIG_DIR ?? join(homeDir, ".claude");
    const files = deps.files ?? createFileAccess();
    const sources = [claudeCodeSource(claudeDir), ...args.dirs.map(dirSource)];

    if (args.list) {
      io.write(renderListing(await discover(sources, files, homeDir)));
      return 0;
    }
    const transport = new DeviceGrantTransport(origin, deps.fetch ?? ((url, init) => fetch(url, init)), deps.clock ?? realClock);
    const deliver =
      deps.deliver ??
      makeDeliver({
        transport,
        io,
        clock: deps.clock ?? realClock,
        ...(args.open ? { open: deps.open ?? openInBrowser } : {}),
        onInterrupt: (handler) => {
          // Ctrl-C ends the grant before the process goes away.
          const onSigint = () => {
            handler();
            setTimeout(() => process.exit(130), 1500).unref();
          };
          process.once("SIGINT", onSigint);
          return () => void process.removeListener("SIGINT", onSigint);
        },
      });
    const run: RunResult | null = args.drafts ? await runDrafts({ io, store, files, paths: draftPaths, homeDir, origin, deliver }) : await runBackfill({ io, files, sources, origin, homeDir, deliver });
    if (!run) return 0;
    if (args.receipt && run.rows.length) {
      try {
        await files.writeText(args.receipt, receiptJson(run.rows, origin));
      } catch {
        io.error(`Could not write the receipt file ${args.receipt}.\n`);
      }
    }
    return run.exitCode;
  } finally {
    node?.close();
  }
}
