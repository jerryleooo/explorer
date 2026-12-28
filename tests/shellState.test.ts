import { describe, expect, it } from "vitest";
import { isKnowledgeWrite } from "../e2e/knowledgeWrites";
import {
  clampPanelWidth,
  layoutModeFor,
  PANEL_DEFAULT,
  PANEL_MAX,
  PANEL_MIN,
  panelContent,
  withoutIntent,
  exploreSearch,
  listSearch,
} from "../web/shell/shellState";

describe("#61 shell state: breakpoints", () => {
  it("docks the panel from 1280, overlays from 768, goes full-screen below", () => {
    expect(layoutModeFor(1440)).toBe("docked");
    expect(layoutModeFor(1280)).toBe("docked");
    expect(layoutModeFor(1279)).toBe("overlay");
    expect(layoutModeFor(768)).toBe("overlay");
    expect(layoutModeFor(767)).toBe("mobile");
    expect(layoutModeFor(390)).toBe("mobile");
  });
});

describe("#61 shell state: panel width", () => {
  it("clamps to the existing 320–560 range and falls back for junk", () => {
    expect(clampPanelWidth(100)).toBe(PANEL_MIN);
    expect(clampPanelWidth(9999)).toBe(PANEL_MAX);
    expect(clampPanelWidth(400)).toBe(400);
    expect(clampPanelWidth(Number.NaN)).toBe(PANEL_DEFAULT);
    expect(PANEL_MIN).toBe(320);
    expect(PANEL_MAX).toBe(560);
  });
});

describe("#61 shell state: what the Context panel holds", () => {
  it("is closed with nothing selected and no intent", () => {
    expect(panelContent({ intent: undefined, selectionKey: null, dismissedKey: null })).toBe("none");
  });
  it("opens the node reader on a selection (D2)", () => {
    expect(panelContent({ intent: undefined, selectionKey: "node:a", dismissedKey: null })).toBe("node");
  });
  it("stays closed for a selection the user dismissed, reopens for a different one", () => {
    expect(panelContent({ intent: undefined, selectionKey: "node:a", dismissedKey: "node:a" })).toBe("none");
    expect(panelContent({ intent: undefined, selectionKey: "node:b", dismissedKey: "node:a" })).toBe("node");
  });
  it("Capture wins over the node, and the node returns when Capture closes", () => {
    expect(panelContent({ intent: "capture", selectionKey: "node:a", dismissedKey: null })).toBe("capture");
    expect(panelContent({ intent: undefined, selectionKey: "node:a", dismissedKey: null })).toBe("node");
  });
});

describe("#61 shell state: URL helpers", () => {
  it("drops only intent when closing Capture", () => {
    expect(withoutIntent("?view=diff&compare=last_seen&intent=capture&sel=node%3Aa")).toBe("?view=diff&compare=last_seen&sel=node%3Aa");
    expect(withoutIntent("?intent=capture")).toBe("");
  });
  it("switching to Explore removes view, compare and intent but keeps the selection and perspective", () => {
    expect(exploreSearch("?view=diff&compare=input%3Ap1&layer=pending&mode=diff&intent=capture&sel=node%3Aa&perspective=ai")).toBe("?sel=node%3Aa&perspective=ai");
  });
  it("Map to List carries the comparison and the selection", () => {
    expect(listSearch("?view=diff&compare=input%3Ap1&layer=pending&sel=node%3Aa&intent=capture&perspective=ai", null)).toBe(
      "?compare=input%3Ap1&layer=pending&sel=node%3Aa&perspective=ai",
    );
    expect(listSearch("", "node:z")).toBe("?sel=node%3Az");
  });
});

describe("#61 knowledge writes are fail-closed (§5)", () => {
  it("GETs are never writes", () => {
    expect(isKnowledgeWrite("GET", "/api/graph")).toBe(false);
  });
  it("allowlists exactly the #8 layout routes", () => {
    expect(isKnowledgeWrite("PATCH", "/api/layout")).toBe(false);
    expect(isKnowledgeWrite("PATCH", "/api/nodes/abc/layout")).toBe(false);
  });
  it("counts everything else, including acknowledgment, decisions and node edits", () => {
    expect(isKnowledgeWrite("POST", "/api/cursors/last_seen/ack")).toBe(true);
    expect(isKnowledgeWrite("POST", "/api/proposals/p1/decisions")).toBe(true);
    expect(isKnowledgeWrite("PATCH", "/api/nodes/abc")).toBe(true);
    expect(isKnowledgeWrite("POST", "/api/conversation/turns")).toBe(true);
  });
  it("matches by exact route, never by prefix", () => {
    expect(isKnowledgeWrite("PATCH", "/api/layout/extra")).toBe(true);
    expect(isKnowledgeWrite("DELETE", "/api/layout")).toBe(true);
    expect(isKnowledgeWrite("PATCH", "/api/nodes/abc/layout/more")).toBe(true);
  });
  it("a route not yet allowlisted (the #29 beacon before it exists) is a write until someone adds it", () => {
    expect(isKnowledgeWrite("POST", "/api/pilot/review-opened")).toBe(true);
  });
});
