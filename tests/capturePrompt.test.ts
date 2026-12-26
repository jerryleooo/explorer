import { describe, expect, it } from "vitest";
import { CLIENT_KINDS } from "../src/capture/schema";
import { canConnect, captureInstruction, type ConnectHarness, type Harness } from "../src/capture/prompt";

const origin = "https://explorer.example";
const SELECTION = [
  /Use this conversation, or saved memories from a project I name\. Do not list, open or search any other project, session, history file or my home directory on your own\./,
  /If this conversation has nothing to hand over yet, do not stop silently\. Tell me, and offer three choices: running the Explorer capture CLI myself for several projects, saved memories from a project I name, or waiting until we have explored something\./,
  /list what you plan to include as a numbered list \(one line each\) and let me remove items\. Then show me the final payload and wait for my yes\./,
  /Send at most one memory per upload/,
];

describe("captureInstruction harness variants (#95 §16.5)", () => {
  it("without a harness the text is what existing callers always got", () => {
    for (const variant of ["url", "inline"] as const) {
      const text = captureInstruction({ origin, variant });
      for (const re of SELECTION) expect(text).not.toMatch(re);
      expect(text).not.toMatch(/client hint|saved memories/i);
    }
  });

  for (const harness of ["claude-code", "codex", "other"] as Harness[]) {
    for (const variant of ["url", "inline"] as const) {
      it(`${harness} / ${variant}: selection, preview and yes lines, the guide URL, no secret`, () => {
        const text = captureInstruction({ origin: `${origin}/`, variant, harness, scope: "the pricing research" });
        for (const re of SELECTION) expect(text).toMatch(re);
        expect(text).toContain(`${origin}/agents.md`);
        expect(text).toContain("Focus on: the pricing research");
        expect(text).not.toMatch(/egt_|edc_|Bearer |workspace|[A-Z0-9]{4}-[0-9]{4}/);
        expect(text).not.toMatch(/\bsaved\b[^.]*\bExplorer\b|added to your map/i);
      });
    }
  }

  it("Claude Code and Codex carry the named-project rule with an ask-for-the-path fallback, and their own client hint", () => {
    for (const variant of ["url", "inline"] as const) {
      const cc = captureInstruction({ origin, variant, harness: "claude-code" });
      expect(cc).toContain("read only that project's memory folder under ~/.claude/projects/ and list its entries by title first");
      expect(cc).toContain("ask me for its path");
      const cx = captureInstruction({ origin, variant, harness: "codex" });
      expect(cx).toContain("read only that project's saved memories and list its entries by title first");
      expect(cx).toContain("ask me for their path");
      expect(cx).not.toContain("~/.codex");
      const other = captureInstruction({ origin, variant, harness: "other" });
      expect(other).not.toMatch(/client hint|If I name a project/);
    }
    expect(captureInstruction({ origin, variant: "url", harness: "claude-code" })).toContain('{"name":"Claude Code","kind":"cli"}');
    expect(captureInstruction({ origin, variant: "url", harness: "codex" })).toContain('{"name":"Codex","kind":"cli"}');
  });

  it("the url variant names the origin's host when it is unreachable; the inline variant has no network line", () => {
    for (const harness of ["claude-code", "codex", "other"] as Harness[]) {
      const url = captureInstruction({ origin: `${origin}/`, variant: "url", harness });
      expect(url).toContain("say so in your first reply");
      expect(url).toContain("allowlist explorer.example and ask you to retry");
      expect(captureInstruction({ origin, variant: "inline", harness })).not.toContain("allowlist");
    }
  });

  it("with no harness the old unreachable line is kept byte-for-byte", () => {
    expect(captureInstruction({ origin, variant: "url" }).split("\n").at(-1)).toBe(
      "If you cannot reach that address, prepare the memory as explorer-capture.json, show it to me, and I will upload the file myself.",
    );
  });

  it("the inline variant's client hint uses a kind the capture schema accepts", () => {
    for (const harness of ["claude-code", "codex"] as const) {
      const text = captureInstruction({ origin, variant: "inline", harness });
      const hint = JSON.parse(/"client" to (\{.*\})\./.exec(text)![1]!);
      expect(CLIENT_KINDS).toContain(hint.kind);
    }
  });
});

describe("captureInstruction connect variant (#110 slice C §8.3)", () => {
  const text = captureInstruction({ origin: `${origin}/`, variant: "connect", harness: "claude-code" });
  const lines = text.split("\n");

  it("shows the exact command, waits for a yes, and names the terminal sign-in and the new session", () => {
    expect(lines).toContain(`claude mcp add --transport http --scope user explorer-capture ${origin}/capture-api/v1/mcp`);
    expect(text).toContain("Show me this exact command and wait for my yes before you run it:");
    expect(text).toContain("sign in from a terminal with: claude mcp login explorer-capture");
    expect(text).toContain("capture_upload, appears only in a NEW session");
    expect(text).toContain("every upload still needs my yes to the exact payload");
    expect(text).toContain(`${origin}/agents.md`);
    expect(text).toContain(`${origin}/.well-known/oauth-protected-resource/capture-api/v1/mcp`);
    expect(text).toContain("use the one-time code flow");
  });

  it("never asks for or carries a token, and keeps the unreachable-host line of the url variant", () => {
    expect(text).toContain("Never ask me for a token, password or code");
    expect(text).not.toMatch(/egt_|ecr_|ecd_|ecl_|edc_|Bearer|--header|Authorization|workspace|[A-Z0-9]{4}-[0-9]{4}/i);
    expect(text).not.toMatch(/codex/i);
    expect(lines.at(-1)).toBe(captureInstruction({ origin, variant: "url", harness: "claude-code" }).split("\n").at(-1));
  });

  it("exists for Claude Code only: Codex and others cannot get it, by type or at run time (CJ5)", () => {
    expect(canConnect("claude-code")).toBe(true);
    for (const harness of ["codex", "other", undefined] as Array<Harness | undefined>) {
      expect(canConnect(harness)).toBe(false);
      expect(() => captureInstruction({ origin, variant: "connect", harness: harness as ConnectHarness })).toThrow();
    }
    // @ts-expect-error Codex is not probed, so the type refuses it.
    expect(() => captureInstruction({ origin, variant: "connect", harness: "codex" })).toThrow();
  });
});
