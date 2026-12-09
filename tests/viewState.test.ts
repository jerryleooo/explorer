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
