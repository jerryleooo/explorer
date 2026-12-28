import { parseArgs } from "node:util";

export interface Args {
  origin?: string;
  claudeDir?: string;
  dirs: string[];
  list: boolean;
  drafts: boolean;
  open: boolean;
  receipt?: string;
  help: boolean;
  version: boolean;
}

export type ParsedArgs = { ok: true; args: Args } | { ok: false; message: string };

export const USAGE = `explorer-capture: pick saved AI-tool memories, preview them, and send them to your Explorer's review queue.

Usage:
  explorer-capture hooks <install|uninstall|pause|resume|status|clear>   optional hooks (off by default; see hooks --help)
  npx ./packages/capture-cli --origin https://<your-explorer-host>
  node packages/capture-cli/bin/explorer-capture.mjs --origin http://localhost:5173

Options:
  --origin <url>        The Explorer to upload to (https, or http on localhost). Required to upload; not needed for --list.
  --claude-dir <path>   Claude Code config folder (default: $CLAUDE_CONFIG_DIR, else ~/.claude).
  --dir <path>          An extra folder of notes (*.md, *.markdown, *.txt). Repeatable.
  --list                Print the projects and file names, then exit. Reads no file content and makes no network call.
  --drafts              Use the drafts that optional hooks wrote, instead of discovering memories (see: explorer-capture hooks --help).
  --open                Open the approval page in your browser instead of only printing it.
  --receipt <file>      Also write the receipt (titles, statuses, links; no token, no memory text) as JSON.
  -h, --help            Show this help.
  -v, --version         Show the version.

Nothing is sent until you type "yes" to the exact payloads shown. Everything lands in Explorer's review queue;
nothing changes your map until you accept it there. There is no flag that skips the confirmation.
`;

export function parseCliArgs(argv: string[]): ParsedArgs {
  try {
    const { values } = parseArgs({
      args: argv,
      allowPositionals: false,
      strict: true,
      options: {
        origin: { type: "string" },
        "claude-dir": { type: "string" },
        dir: { type: "string", multiple: true },
        list: { type: "boolean" },
        drafts: { type: "boolean" },
        open: { type: "boolean" },
        receipt: { type: "string" },
        help: { type: "boolean", short: "h" },
        version: { type: "boolean", short: "v" },
      },
    });
    const args: Args = { dirs: values.dir ?? [], list: !!values.list, drafts: !!values.drafts, open: !!values.open, help: !!values.help, version: !!values.version };
    if (args.drafts && (args.dirs.length || values["claude-dir"] !== undefined)) return { ok: false, message: "--drafts cannot be combined with --dir or --claude-dir." };
    if (values.origin !== undefined) args.origin = values.origin;
    if (values["claude-dir"] !== undefined) args.claudeDir = values["claude-dir"];
    if (values.receipt !== undefined) args.receipt = values.receipt;
    return { ok: true, args };
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message.split("\n")[0]! : String(e) };
  }
}

/** The same rule as the server: https, or http on localhost / 127.0.0.1 / [::1]. There is no default host. */
export function normalizeOrigin(value: string): { ok: true; origin: string } | { ok: false; message: string } {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return { ok: false, message: `--origin "${value}" is not a URL.` };
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) return { ok: false, message: "--origin must be https://, or http:// on localhost." };
  if (url.username || url.password) return { ok: false, message: "--origin must not contain a user name or password." };
  return { ok: true, origin: url.origin };
}
