// The `hook` entry that Claude Code runs. Imports no network, browser or upload module (a test walks this graph).
import { homedir } from "node:os";
import { createFileAccess, createStoreAccess } from "../fsPort.ts";
import { MAX_STDIN_BYTES } from "./limits.ts";
import { explorerHome, hookPaths } from "./paths.ts";
import { runHook } from "./hook.ts";

function readStdin(input: NodeJS.ReadableStream, limit: number, timeoutMs: number): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const done = () => resolve(Buffer.concat(chunks).toString("utf8"));
    const timer = setTimeout(done, timeoutMs);
    timer.unref();
    input.on("data", (c: Buffer | string) => {
      const b = typeof c === "string" ? Buffer.from(c) : c;
      if (size < limit) {
        chunks.push(b.subarray(0, limit - size));
        size += b.length;
      }
    });
    input.on("end", () => {
      clearTimeout(timer);
      done();
    });
    input.on("error", () => {
      clearTimeout(timer);
      done();
    });
  });
}

const flag = (argv: string[], name: string): string | undefined => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};

/** `hook --project <path> --claude-dir <path>`. Prints nothing, ever. The caller sets exit code 0. */
export async function hookMain(argv: string[], env: Record<string, string | undefined>, input: NodeJS.ReadableStream = process.stdin): Promise<number> {
  try {
    const project = flag(argv, "--project");
    const claudeDir = flag(argv, "--claude-dir");
    if (!project || !claudeDir) return 0;
    const stdin = await readStdin(input, MAX_STDIN_BYTES, 3000);
    const homeDir = env.HOME ?? homedir();
    await runHook(stdin, { listing: createFileAccess(), store: createStoreAccess(), paths: hookPaths(explorerHome(env, homeDir)), project, claudeDir });
  } catch {
    // never block or slow the person's session
  }
  return 0;
}
