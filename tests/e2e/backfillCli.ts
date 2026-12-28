/** Drives the real CLI as a child process against the dev entry (#110 B2): fixture home, scripted stdin, no real memories. */
import { spawn, type ChildProcess } from "node:child_process";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "../..");
export const fixtureHome = resolve(root, "tests/fixtures/capture-cli/home");

export class Cli {
  readonly out: string[] = [];
  readonly err: string[] = [];
  private child: ChildProcess;
  readonly exited: Promise<number | null>;

  /** `run` replaces the default command line (and `env` the default environment): the hooks e2e runs `--drafts` against its own fixture home. */
  constructor(origin: string, extra: string[] = [], run: { args?: string[]; env?: Record<string, string> } = {}) {
    this.child = spawn(process.execPath, [resolve(root, "packages/capture-cli/bin/explorer-capture.mjs"), ...(run.args ?? ["--origin", origin, "--claude-dir", resolve(fixtureHome, ".claude")]), ...extra], {
      env: run.env ?? { PATH: process.env.PATH ?? "", HOME: fixtureHome },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child.stdout!.on("data", (d: Buffer) => this.out.push(d.toString()));
    this.child.stderr!.on("data", (d: Buffer) => this.err.push(d.toString()));
    this.exited = new Promise((r) => this.child.on("close", (code) => r(code)));
  }

  get stdout() {
    return this.out.join("");
  }
  get stderr() {
    return this.err.join("");
  }

  async waitFor(re: RegExp, timeoutMs = 30_000): Promise<RegExpExecArray> {
    const end = Date.now() + timeoutMs;
    for (;;) {
      const m = re.exec(this.stdout);
      if (m) return m;
      if (Date.now() > end) throw new Error(`timed out waiting for ${re}\n--- stdout ---\n${this.stdout}\n--- stderr ---\n${this.stderr}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  send(line: string) {
    this.child.stdin!.write(`${line}\n`);
  }
  interrupt() {
    this.child.kill("SIGINT");
  }
  private prompts() {
    return (this.stdout.match(/Type yes to continue: /g) ?? []).length;
  }

  /** Start the run: pick, adjust, confirm, then return the code the person must enter in Explorer. */
  async toApproval(picks: string, adjust: string[] = []): Promise<string> {
    await this.waitFor(/Select \(/);
    this.send(picks);
    await this.waitFor(/Type yes to continue: /);
    for (const line of adjust) {
      const seen = this.prompts();
      this.send(line);
      for (let i = 0; i < 100 && this.prompts() === seen; i++) await new Promise((r) => setTimeout(r, 100));
    }
    this.send("yes");
    return (await this.waitFor(/enter ([A-Z0-9]{4}-[A-Z0-9]{4})/))[1]!;
  }
}
