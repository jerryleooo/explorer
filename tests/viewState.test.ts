import { describe, expect, it } from "vitest";
import { historyMode, parseViewState, serializeViewState } from "../src/domain/viewState";

describe("AC7: view state round trip", () => {
  it("AC7: every parameter survives parse and serialize", () => {
    const query =
      "?view=diff&compare=input%3Ap1&from=1&to=4&layer=pending&mode=before&lens=changes&sel=node%3Ah&change=c1&segment=3&ctx=k&domain=AI";
    expect(serializeViewState(parseViewState(query))).toBe(query);
  });

  it("AC7: switching Exploration and Diff keeps comparison, layer, mode, lens and selection", () => {
    const diff = parseViewState("?view=diff&compare=input:p1&layer=pending&sel=node:h&mode=after&lens=full");
    const map = parseViewState(serializeViewState({ ...diff, view: "map" }));
    expect(map).toMatchObject({ view: "map", compare: "input:p1", layer: "pending", sel: "node:h", mode: "after", lens: "full" });
    expect(parseViewState(serializeViewState({ ...map, view: "diff" }))).toEqual(diff);
  });

  it("AC7: view and comparison changes push, display changes replace", () => {
    for (const key of ["view", "compare", "part", "segment"] as const) expect(historyMode(key)).toBe("push");
    for (const key of ["layer", "mode", "lens", "sel", "change", "op", "ctx", "domain"] as const) expect(historyMode(key)).toBe("replace");
  });
});

describe("#61: intent key", () => {
  it("round-trips and is replace-mode", () => {
    const query = "?intent=capture";
    expect(parseViewState(query).intent).toBe("capture");
    expect(serializeViewState(parseViewState(query))).toBe(query);
    expect(historyMode("intent")).toBe("replace");
  });

  it("ignores unknown values", () => {
    expect(parseViewState("?intent=review").intent).toBeUndefined();
    expect(parseViewState("?intent=").intent).toBeUndefined();
  });

  it("never switches the main view: view decides it, intent only names the panel content", () => {
    const both = parseViewState("?view=diff&compare=input:p1&intent=capture&sel=node:h");
    expect(both).toMatchObject({ view: "diff", intent: "capture", compare: "input:p1", sel: "node:h" });
    expect(serializeViewState(both)).toBe("?view=diff&compare=input%3Ap1&sel=node%3Ah&intent=capture");
    expect(parseViewState("?intent=capture").view).toBe("map");
  });

  it("removing the intent leaves every other key alone", () => {
    const next = { ...parseViewState("?view=diff&compare=last_seen&intent=capture"), intent: undefined };
    expect(serializeViewState(next)).toBe("?view=diff&compare=last_seen");
  });
});
