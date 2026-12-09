import { describe, expect, it } from "vitest";
import { backToContext, beginRun, fitBounds, loadRun, type CameraContext, type KeyValueStore } from "../src/domain/mapCamera";

const store = (): KeyValueStore => {
  const data = new Map<string, string>();
  return { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v), removeItem: (k) => void data.delete(k) };
};
const context = (over: Partial<CameraContext> = {}): CameraContext => ({
  path: "/map?view=diff&compare=last_seen",
  x: 1,
  y: 2,
  zoom: 0.8,
  selection: { kind: "node", id: "a" },
  focusId: null,
  collapsed: ["c"],
  expanded: [],
  revealed: [],
  selectionTitle: "Alpha",
  selectionAncestors: ["p", "root"],
  ...over,
});
let n = 0;
const newId = () => `run${++n}`;

describe("AC10: navigation runs and Back to Context", () => {
  it("AC10: later jumps keep the first origin until the user moves the camera", () => {
    const s = store();
    const first = beginRun(s, { userMoved: false, current: context(), newId });
    expect(beginRun(s, { activeId: first, userMoved: false, current: context({ x: 99 }), newId })).toBe(first);
    expect(loadRun(s, first)?.x).toBe(1);
    const next = beginRun(s, { activeId: first, userMoved: true, current: context({ x: 7 }), newId });
    expect(next).not.toBe(first);
    expect(loadRun(s, next)?.x).toBe(7);
    expect(loadRun(s, first)).toBeNull();
  });

  it("AC10: restores a stored origin after reload, once, including collapsed state", () => {
    const s = store();
    const id = beginRun(s, { userMoved: false, current: context(), newId });
    const restored = backToContext(s, id, () => true)!;
    expect(restored.context).toEqual(context());
    expect(restored.notice).toBeNull();
    expect(backToContext(s, id, () => true)).toBeNull();
  });

  it("AC10: a shared link has no stored origin", () => {
    expect(loadRun(store(), "someone-elses")).toBeNull();
    expect(backToContext(store(), undefined, () => true)).toBeNull();
  });

  it("AC10: substitutes the nearest surviving ancestor and says so", () => {
    const s = store();
    const id = beginRun(s, { userMoved: false, current: context(), newId });
    const restored = backToContext(s, id, (sel) => sel.id === "root")!;
    expect(restored.context.selection).toEqual({ kind: "node", id: "root" });
    expect(restored.context.x).toBe(1);
    expect(restored.notice).toBe("'Alpha' no longer exists in this comparison; restored nearby context");
  });

  it("AC10: region fit never exceeds the readable zoom", () => {
    expect(fitBounds([{ x: 0, y: 0 }], { width: 240, height: 92 }, { width: 1200, height: 800 })?.zoom).toBe(1);
    expect(fitBounds([], { width: 240, height: 92 }, { width: 1200, height: 800 })).toBeNull();
  });
});
