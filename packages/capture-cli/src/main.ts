import { homedir } from "node:os";
import { join } from "node:path";
import { normalizeOrigin, parseCliArgs, USAGE } from "./args.ts";
import { createFileAccess } from "./fsPort.ts";
import type { FileAccess } from "./fsTypes.ts";
import { createNodeIo, type Io } from "./io.ts";
import { renderListing } from "./listing.ts";
import { discover, runBackfill, type Outgoing, type RunResult } from "./run.ts";
import type { ReceiptRow } from "./receipt.ts";
import { claudeCodeSource } from "./sources/claudeCode.ts";
import { dirSource } from "./sources/dir.ts";
import { VERSION } from "./version.ts";

export interface MainDeps {
  io?: Io;
  files?: FileAccess;
  homeDir?: string;
  /** Slice B2 supplies the device-flow upload. */
  deliver?: (batch: Outgoing[]) => Promise<ReceiptRow[]>;
}

/** Returns the exit code. 0 done or cancelled by the person · 1 usage or connection error · 2 some memories excluded, failed or not sent. */
export async function main(argv: string[], env: Record<string, string | undefined>, deps: MainDeps = {}): Promise<number> {
  const node = deps.io ? null : createNodeIo(process.stdin, process.stdout, process.stderr);
  const io = deps.io ?? node!.io;
  try {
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
    const homeDir = deps.homeDir ?? env.HOME ?? homedir();
    const claudeDir = args.claudeDir ?? env.CLAUDE_CONFIG_DIR ?? join(homeDir, ".claude");
    const files = deps.files ?? createFileAccess();
    const sources = [claudeCodeSource(claudeDir), ...args.dirs.map(dirSource)];

    if (args.list) {
      io.write(renderListing(await discover(sources, files, homeDir)));
      return 0;
    }
    const run: RunResult = await runBackfill({ io, files, sources, origin, homeDir, ...(deps.deliver ? { deliver: deps.deliver } : {}) });
    if (run.outcome === "confirmed") io.error("Uploading is added in the next slice (B2). Nothing was sent.\n");
    return run.exitCode;
  } finally {
    node?.close();
  }
}
