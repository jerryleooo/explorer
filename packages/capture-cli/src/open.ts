import { spawn } from "node:child_process";

/** `--open`: hand the approval page to the system browser. Only the URL goes in; nothing is read back. */
export function openInBrowser(url: string): void {
  const [cmd, args]: [string, string[]] = process.platform === "darwin" ? ["open", [url]] : process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] : ["xdg-open", [url]];
  try {
    spawn(cmd, args, { stdio: "ignore", detached: true }).on("error", () => undefined).unref();
  } catch {
    // The URL is printed anyway.
  }
}
