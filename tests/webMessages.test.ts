import { describe, expect, it } from "vitest";
import { CATALOGUES as MESSAGE_CATALOGUES } from "../web/messageCatalogue";

describe("web messages", () => {
  it("English and Chinese define the same keys, with the same kind of value", () => {
    const en = MESSAGE_CATALOGUES.en as Record<string, unknown>;
    const zh = MESSAGE_CATALOGUES.zh as Record<string, unknown>;
    expect(Object.keys(zh).sort()).toEqual(Object.keys(en).sort());
    for (const key of Object.keys(en)) expect(typeof zh[key], key).toBe(typeof en[key]);
  });

  it("keeps the placeholders the first-run sample hint relies on", () => {
    for (const m of Object.values(MESSAGE_CATALOGUES)) {
      expect(m.sampleHint).toContain("{cmd}");
      expect(m.sampleHint).toContain("{doc}");
    }
  });
});
