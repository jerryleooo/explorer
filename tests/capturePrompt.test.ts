import { describe, expect, it } from "vitest";
import { CLIENT_KINDS } from "../src/capture/schema";
import { captureInstruction, type Harness } from "../src/capture/prompt";

const origin = "https://explorer.example";
const SELECTION = [
  /Use only this conversation, or only the saved memories I name\. Do not search other sessions, projects, history files or my home directory\./,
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

  it("Claude Code and Codex name only the memories the person names, and carry their own client hint", () => {
    const cc = captureInstruction({ origin, variant: "url", harness: "claude-code" });
    expect(cc).toContain("use only the entries I name from this project's memory, and list them by title first");
    expect(cc).toContain('{"name":"Claude Code","kind":"cli"}');
    const cx = captureInstruction({ origin, variant: "url", harness: "codex" });
    expect(cx).toContain("use only the entries I name from your saved memories for this project, and list them by title first");
    expect(cx).toContain('{"name":"Codex","kind":"cli"}');
    expect(captureInstruction({ origin, variant: "url", harness: "other" })).not.toMatch(/client hint|entries I name/);
  });

  it("the inline variant's client hint uses a kind the capture schema accepts", () => {
    for (const harness of ["claude-code", "codex"] as const) {
      const text = captureInstruction({ origin, variant: "inline", harness });
      const hint = JSON.parse(/"client" to (\{.*\})\./.exec(text)![1]!);
      expect(CLIENT_KINDS).toContain(hint.kind);
    }
  });
});
