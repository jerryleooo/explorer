import { beforeEach, describe, expect, it } from "vitest";
import { attemptKey } from "../web/interchange/attemptKey";

describe("Edit as text attempt keys", () => {
  beforeEach(() => {
    const mem = new Map<string, string>();
    (globalThis as any).localStorage = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v) };
  });
  it("an unconfirmed attempt is reused for the same text", () => {
    expect(attemptKey("t").key).toBe(attemptKey("t").key);
  });
  it("a late receipt of an older attempt does not drop a newer attempt's key", () => {
    const a = attemptKey("same");
    const b = attemptKey("same");
    b.done();
    const c = attemptKey("same");
    expect(c.key).not.toBe(a.key);
    a.done();
    expect(attemptKey("same").key, "the new attempt's key survives").toBe(c.key);
  });
});
