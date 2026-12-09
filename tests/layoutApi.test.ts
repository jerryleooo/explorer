import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SqlGraphRepository } from "../src/storage/sqlGraphRepository";
import { accessSeam } from "../worker/access";
import {
  DRIVER_NAMES,
  NOW,
  gated,
  insertLegacyNode as insertNode,
  knowledgeFingerprint,
  legacyDb,
  layoutVersion,
  m1Violations,
  makeHarness,
  nodeRows,
  placementRows,
  type DriverName,
  type Gate,
  type Harness,
} from "./layoutHarness";

const VIEW = "hybrid-map";
const SIZE = { width: 240, height: 92 };

afterEach(() => vi.restoreAllMocks());

async function seed(h: Harness, specs: Array<{ title: string; x?: number; y?: number; pinned?: boolean }>): Promise<string[]> {
  const ids: string[] = [];
  for (const spec of specs) {
    ids.push((await h.repo.createNode({ type: "question", title: spec.title, x: spec.x, y: spec.y, pinned: spec.pinned })).node.id);
  }
  return ids;
}

/** Walks every page of the placement read the way the client does. */
async function snapshot(h: Harness, extra = "") {
  const items: Array<Record<string, any>> = [];
  let url = `/layout?viewId=${VIEW}&limit=100${extra}`;
  let first: Record<string, any> | null = null;
  for (;;) {
    const page = await h.req("GET", url);
    expect(page.status).toBe(200);
    first ??= page.body;
    items.push(...page.body.items);
    if (!page.body.nextCursor) break;
    url = `/layout?viewId=${VIEW}&limit=100&cursor=${page.body.nextCursor}${extra}`;
  }
  return { token: first!.snapshotToken as string, version: first!.layoutVersion as number, items, byId: new Map(items.map((i) => [i.id as string, i])) };
}

const target = (id: string, x: number, y: number, expectX: number | null = null, expectY: number | null = null) => ({ id, x, y, ...SIZE, expectX, expectY });

describe.each(DRIVER_NAMES)("[%s] map layout API", (driver: DriverName) => {
  describe("AC3: PATCH /api/layout contract", () => {
    it("AC3 rejects malformed bodies and any pin field with 400 and writes nothing", async () => {
      const h = makeHarness(driver);
      const [a, b] = await seed(h, [{ title: "A", x: 10, y: 20 }, { title: "B" }]);
      const snap = await snapshot(h);
      const base = { viewId: VIEW, snapshotToken: snap.token, mode: "tidy_full" };
      const good = target(a!, 30, 40, 10, 20);
      const cases: Array<[string, Record<string, unknown>]> = [
        ["pinned at the top level", { ...base, pinned: true, targets: [good] }],
        ["respectPins at the top level", { ...base, respectPins: false, targets: [good] }],
        ["pinned on a target", { ...base, targets: [{ ...good, pinned: false }] }],
        ["empty targets", { ...base, targets: [] }],
        ["duplicate ids", { ...base, targets: [good, good] }],
        ["a string coordinate", { ...base, targets: [{ ...good, x: "30" }] }],
        ["a null coordinate", { ...base, targets: [{ ...good, y: null }] }],
        ["zero width", { ...base, targets: [{ ...good, width: 0 }] }],
        ["negative height", { ...base, targets: [{ ...good, height: -1 }] }],
        ["a missing expectation", { ...base, targets: [{ id: a, x: 1, y: 2, ...SIZE, expectY: 20 }] }],
        ["an unknown mode", { ...base, mode: "everything", targets: [good] }],
        ["an unknown view", { ...base, viewId: "compact-list", targets: [good] }],
        ["a garbage token", { ...base, snapshotToken: "nope", targets: [good] }],
      ];
      const before = { nodes: nodeRows(h.sqlite), placements: placementRows(h.sqlite), version: layoutVersion(h.sqlite) };
      for (const [name, body] of cases) {
        const res = await h.req("PATCH", "/layout", body);
        expect(res.status, name).toBe(400);
      }
      expect({ nodes: nodeRows(h.sqlite), placements: placementRows(h.sqlite), version: layoutVersion(h.sqlite) }).toEqual(before);
      expect(b).toBeDefined();
    });

    it("AC3 refuses to move a pinned node: Tidy has no bypass and returns 409 STALE_LAYOUT", async () => {
      const h = makeHarness(driver);
      const [p, m] = await seed(h, [{ title: "P", x: 50, y: 60, pinned: true }, { title: "M", x: 100, y: 100 }]);
      const snap = await snapshot(h);
      const res = await h.req("PATCH", "/layout", {
        viewId: VIEW,
        snapshotToken: snap.token,
        mode: "tidy_full",
        targets: [target(m!, 300, 300, 100, 100), target(p!, 0, 0, 50, 60)],
      });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe("STALE_LAYOUT");
      expect(res.body.conflicts).toEqual([{ id: p, current: { x: 50, y: 60, pinned: true } }]);
      expect(nodeRows(h.sqlite).get(m!)).toMatchObject({ x: 100, y: 100 });
      expect(nodeRows(h.sqlite).get(p!)).toMatchObject({ x: 50, y: 60, pinned: true });
    });

    it("AC3 stale Tidy rolls back the whole batch when a drag wins after the pre-read", async () => {
      const h = makeHarness(driver);
      const [a, b, c] = await seed(h, [{ title: "A", x: 0, y: 0 }, { title: "B", x: 300, y: 0 }, { title: "C", x: 600, y: 0 }]);
      const snap = await h.repo.getPlacements({ viewId: VIEW });
      h.gate.run = async () => {
        await h.repo.setNodeLayout(c!, { change: { x: 640, y: 80 }, expect: { x: 600, y: 0, pinned: false } });
      };
      await expect(
        h.repo.applyLayout({
          viewId: VIEW,
          snapshotToken: snap.snapshotToken,
          mode: "tidy_full",
          targets: [
            { id: a!, x: 4, y: 4, ...SIZE, expectX: 0, expectY: 0 },
            { id: b!, x: 304, y: 4, ...SIZE, expectX: 300, expectY: 0 },
            { id: c!, x: 604, y: 4, ...SIZE, expectX: 600, expectY: 0 },
          ],
          envelopes: [],
        }),
      ).rejects.toMatchObject({ code: "STALE_LAYOUT" });

      // Exactly the state right after the winner: the early targets were not left half written.
      expect(nodeRows(h.sqlite).get(a!)).toMatchObject({ x: 0, y: 0 });
      expect(nodeRows(h.sqlite).get(b!)).toMatchObject({ x: 300, y: 0 });
      expect(nodeRows(h.sqlite).get(c!)).toMatchObject({ x: 640, y: 80 });
      expect(placementRows(h.sqlite).get(a!)).toMatchObject({ x: 0, y: 0, width: null });
      expect(layoutVersion(h.sqlite)).toBe(snap.layoutVersion + 1);
      expect(m1Violations(h.sqlite)).toEqual([]);
    });

    it("AC3 stale Tidy loses to a pin that lands after the pre-read", async () => {
      const h = makeHarness(driver);
      const [a, c] = await seed(h, [{ title: "A", x: 0, y: 0 }, { title: "C", x: 600, y: 0 }]);
      const snap = await h.repo.getPlacements({ viewId: VIEW });
      h.gate.run = async () => {
        await h.repo.setNodeLayout(c!, { change: { pinned: true }, expect: { x: 600, y: 0, pinned: false } });
      };
      const res = h.repo.applyLayout({
        viewId: VIEW,
        snapshotToken: snap.snapshotToken,
        mode: "tidy_branch",
        targets: [
          { id: a!, x: 4, y: 4, ...SIZE, expectX: 0, expectY: 0 },
          { id: c!, x: 604, y: 4, ...SIZE, expectX: 600, expectY: 0 },
        ],
        envelopes: [],
      });
      await expect(res).rejects.toMatchObject({ code: "STALE_LAYOUT" });
      expect(nodeRows(h.sqlite).get(c!)).toEqual({ x: 600, y: 0, pinned: true });
      expect(nodeRows(h.sqlite).get(a!)).toMatchObject({ x: 0, y: 0 });
    });

    it("AC3 stale incremental cohort: the second settler of the same card gets 409 and writes nothing", async () => {
      const h = makeHarness(driver);
      const [u1, u2] = await seed(h, [{ title: "U1" }, { title: "U2" }]);
      const snap = await h.repo.getPlacements({ viewId: VIEW });
      h.gate.run = async () => {
        const fresh = await h.repo.getPlacements({ viewId: VIEW });
        await h.repo.applyLayout({ viewId: VIEW, snapshotToken: fresh.snapshotToken, mode: "incremental", targets: [target(u2!, 700, 0)], envelopes: [] });
      };
      await expect(
        h.repo.applyLayout({ viewId: VIEW, snapshotToken: snap.snapshotToken, mode: "incremental", targets: [target(u1!, 500, 0), target(u2!, 900, 0)], envelopes: [] }),
      ).rejects.toMatchObject({ code: "STALE_LAYOUT" });
      expect(nodeRows(h.sqlite).get(u1!)).toEqual({ x: null, y: null, pinned: false });
      expect(nodeRows(h.sqlite).get(u2!)).toMatchObject({ x: 700, y: 0 });
      expect(m1Violations(h.sqlite)).toEqual([]);
    });

    it("AC3 an injected failure after an early coordinate UPDATE rolls back every chunk", async () => {
      const h = makeHarness(driver);
      const specs = Array.from({ length: 30 }, (_, i) => ({ title: `N${i}`, x: i * 300, y: 0 }));
      const ids = await seed(h, specs);
      const snap = await h.repo.getPlacements({ viewId: VIEW, limit: 100 });
      const before = { nodes: nodeRows(h.sqlite), placements: placementRows(h.sqlite), version: layoutVersion(h.sqlite) };
      h.gate.rewrite = (statements) => {
        const at = statements.findIndex((s) => s.sql.includes("UPDATE map_placements SET x = t.x"));
        expect(at).toBeGreaterThan(0);
        // A different constraint than the layout guard: it must propagate as an error, not as 409.
        return [...statements.slice(0, at + 1), { sql: `INSERT INTO map_placements (workspace_id) VALUES (NULL)` }, ...statements.slice(at + 1)];
      };
      const failure = await h.repo
        .applyLayout({
          viewId: VIEW,
          snapshotToken: snap.snapshotToken,
          mode: "tidy_full",
          targets: ids.map((id, i) => ({ id, x: i * 300 + 8, y: 8, ...SIZE, expectX: i * 300, expectY: 0 })),
          envelopes: [],
        })
        .catch((e: unknown) => e);
      expect(failure).toBeInstanceOf(Error);
      expect((failure as { code?: string }).code).not.toBe("STALE_LAYOUT");
      expect((failure as Error).message).toMatch(/NOT NULL/i);
      expect({ nodes: nodeRows(h.sqlite), placements: placementRows(h.sqlite), version: layoutVersion(h.sqlite) }).toEqual(before);
      expect(h.sqlite.prepare(`SELECT COUNT(*) AS n FROM map_layout_guards`).get()).toEqual({ n: 0 });
    });

    it("AC3 a stale layout version alone is a 409 with the current version", async () => {
      const h = makeHarness(driver);
      const [a, b] = await seed(h, [{ title: "A", x: 0, y: 0 }, { title: "B", x: 300, y: 0 }]);
      const snap = await snapshot(h);
      await h.req("PATCH", `/nodes/${b}/layout`, { x: 320, y: 0, expect: { x: 300, y: 0, pinned: false } });
      const res = await h.req("PATCH", "/layout", { viewId: VIEW, snapshotToken: snap.token, mode: "tidy_full", targets: [target(a!, 4, 4, 0, 0)] });
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ code: "STALE_LAYOUT", layoutVersion: snap.version + 1, conflicts: [] });
      expect(nodeRows(h.sqlite).get(a!)).toMatchObject({ x: 0, y: 0 });
    });
  });

  describe("AC3: PATCH /api/nodes/:id/layout state machine", () => {
    async function fixture() {
      const h = makeHarness(driver);
      const [a, u, p] = await seed(h, [{ title: "A", x: 10, y: 20 }, { title: "U" }, { title: "P", x: 50, y: 60, pinned: true }]);
      const patch = (id: string, body: Record<string, unknown>) => h.req("PATCH", `/nodes/${id}/layout`, body);
      return { h, a: a!, u: u!, p: p!, patch };
    }

    it("AC3 drag requires an unpinned node: 200 when free, 409 NODE_PINNED when pinned", async () => {
      const { h, a, p, patch } = await fixture();
      const moved = await patch(a, { x: 30, y: 40, expect: { x: 10, y: 20, pinned: false } });
      expect(moved.status).toBe(200);
      expect(moved.body.node).toMatchObject({ x: 30, y: 40, pinned: false });
      const blocked = await patch(p, { x: 0, y: 0, expect: { x: 50, y: 60, pinned: true } });
      expect(blocked.status).toBe(409);
      expect(blocked.body.code).toBe("NODE_PINNED");
      expect(nodeRows(h.sqlite).get(p)).toEqual({ x: 50, y: 60, pinned: true });
      expect(m1Violations(h.sqlite)).toEqual([]);
    });

    it("AC3 pin-only needs a position (422) and is idempotent", async () => {
      const { h, a, u, patch } = await fixture();
      const unpositioned = await patch(u, { pinned: true, expect: { x: null, y: null, pinned: false } });
      expect(unpositioned.status).toBe(422);
      expect(unpositioned.body.code).toBe("CANNOT_PIN_UNPOSITIONED");

      expect((await patch(a, { pinned: true, expect: { x: 10, y: 20, pinned: false } })).status).toBe(200);
      const version = layoutVersion(h.sqlite);
      const again = await patch(a, { pinned: true, expect: { x: 10, y: 20, pinned: true } });
      expect(again.status).toBe(200);
      expect(layoutVersion(h.sqlite)).toBe(version);
      expect(nodeRows(h.sqlite).get(a)).toEqual({ x: 10, y: 20, pinned: true });
    });

    it("AC3 move + pin is atomic; already pinned at the same spot is a success, elsewhere is 409 NODE_PINNED", async () => {
      const { h, a, patch } = await fixture();
      const first = await patch(a, { x: 70, y: 80, pinned: true, expect: { x: 10, y: 20, pinned: false } });
      expect(first.status).toBe(200);
      expect(nodeRows(h.sqlite).get(a)).toEqual({ x: 70, y: 80, pinned: true });
      expect(placementRows(h.sqlite).get(a)).toMatchObject({ x: 70, y: 80, pinned: true });
      expect((await patch(a, { x: 70, y: 80, pinned: true, expect: { x: 70, y: 80, pinned: true } })).status).toBe(200);
      const elsewhere = await patch(a, { x: 71, y: 80, pinned: true, expect: { x: 70, y: 80, pinned: true } });
      expect(elsewhere.status).toBe(409);
      expect(elsewhere.body.code).toBe("NODE_PINNED");
    });

    it("AC3 unpin-only keeps the position; unpin + move needs the caller to have seen it pinned", async () => {
      const { h, a, p, patch } = await fixture();
      const unpinned = await patch(p, { pinned: false, expect: { x: 50, y: 60, pinned: true } });
      expect(unpinned.status).toBe(200);
      expect(nodeRows(h.sqlite).get(p)).toEqual({ x: 50, y: 60, pinned: false });

      expect((await patch(a, { pinned: true, expect: { x: 10, y: 20, pinned: false } })).status).toBe(200);
      const both = await patch(a, { x: 5, y: 6, pinned: false, expect: { x: 10, y: 20, pinned: true } });
      expect(both.status).toBe(200);
      expect(nodeRows(h.sqlite).get(a)).toEqual({ x: 5, y: 6, pinned: false });
      // The node is unpinned now, so a caller expecting it unpinned and sending unpin + move is not the documented gesture.
      const wrong = await patch(a, { x: 7, y: 8, pinned: false, expect: { x: 5, y: 6, pinned: false } });
      expect(wrong.status).toBe(409);
      expect(wrong.body.code).toBe("STALE_LAYOUT");
    });

    it("AC3 a stale expectation is 409 STALE_LAYOUT with the current state and writes nothing", async () => {
      const { h, a, patch } = await fixture();
      const version = layoutVersion(h.sqlite);
      const res = await patch(a, { x: 1, y: 2, expect: { x: 999, y: 20, pinned: false } });
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ code: "STALE_LAYOUT", current: { x: 10, y: 20, pinned: false } });
      expect(layoutVersion(h.sqlite)).toBe(version);
      expect(nodeRows(h.sqlite).get(a)).toMatchObject({ x: 10, y: 20 });
    });

    it("AC3 validates the body: x and y together, finite, a change, and a required expect", async () => {
      const { a, patch } = await fixture();
      const expect0 = { x: 10, y: 20, pinned: false };
      for (const body of [
        { x: 1, expect: expect0 },
        { y: 1, expect: expect0 },
        { x: "1", y: 2, expect: expect0 },
        { expect: expect0 },
        { x: 1, y: 2 },
        { pinned: "yes", expect: expect0 },
        { x: 1, y: 2, expect: { x: 10, y: null, pinned: false } },
      ]) {
        expect((await patch(a, body)).status, JSON.stringify(body)).toBe(400);
      }
    });

    it("AC3 an unknown node is 404", async () => {
      const { patch } = await fixture();
      expect((await patch("nope", { x: 1, y: 2, expect: { x: null, y: null, pinned: false } })).status).toBe(404);
    });
  });

  describe("AC2: incremental settlement", () => {
    it("AC2 settles unplaced cards in one batch, stores envelopes, and leaves moved and pinned cards untouched", async () => {
      const h = makeHarness(driver);
      const [pinned, moved, u1, u2] = await seed(h, [{ title: "P", x: 400, y: 400, pinned: true }, { title: "M", x: 100, y: 100 }, { title: "U1" }, { title: "U2" }]);
      await h.repo.getHead();
      const fingerprint = knowledgeFingerprint(h.sqlite);
      const snap = await snapshot(h);
      expect(snap.items).toHaveLength(4);
      expect(snap.byId.get(u1!)).toMatchObject({ x: null, y: null, pinned: false, width: null });

      const res = await h.req("PATCH", "/layout", {
        viewId: VIEW,
        snapshotToken: snap.token,
        mode: "incremental",
        targets: [target(u1!, 500, 0), target(u2!, 500, 120)],
      });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ updatedIds: [u1, u2], layoutVersion: snap.version + 1 });

      expect(nodeRows(h.sqlite).get(u1!)).toEqual({ x: 500, y: 0, pinned: false });
      expect(placementRows(h.sqlite).get(u2!)).toMatchObject({ x: 500, y: 120, width: 240, height: 92 });
      expect(nodeRows(h.sqlite).get(pinned!)).toEqual({ x: 400, y: 400, pinned: true });
      expect(nodeRows(h.sqlite).get(moved!)).toEqual({ x: 100, y: 100, pinned: false });
      expect(m1Violations(h.sqlite)).toEqual([]);
      expect(knowledgeFingerprint(h.sqlite)).toEqual(fingerprint);
    });

    it("AC2 an incremental batch may only target unplaced cards", async () => {
      const h = makeHarness(driver);
      const [placed, u] = await seed(h, [{ title: "A", x: 10, y: 10 }, { title: "U" }]);
      const snap = await snapshot(h);
      const res = await h.req("PATCH", "/layout", {
        viewId: VIEW,
        snapshotToken: snap.token,
        mode: "incremental",
        targets: [target(u!, 500, 0), target(placed!, 900, 900, 10, 10)],
      });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe("STALE_LAYOUT");
      expect(nodeRows(h.sqlite).get(u!)).toEqual({ x: null, y: null, pinned: false });
      expect(nodeRows(h.sqlite).get(placed!)).toMatchObject({ x: 10, y: 10 });
    });

    it("AC2 chunks a 150-card batch under D1's 100-bound-parameter limit and applies it atomically", async () => {
      const h = makeHarness(driver);
      const ids = await seed(h, Array.from({ length: 150 }, (_, i) => ({ title: `U${i}` })));
      const snap = await snapshot(h);
      expect(snap.items).toHaveLength(150);
      const res = await h.req("PATCH", "/layout", {
        viewId: VIEW,
        snapshotToken: snap.token,
        mode: "incremental",
        targets: ids.map((id, i) => target(id, (i % 15) * 300, Math.floor(i / 15) * 140)),
      });
      expect(res.status).toBe(200);
      expect(res.body.updatedIds).toHaveLength(150);
      expect([...nodeRows(h.sqlite).values()].every((n) => n.x !== null && n.y !== null)).toBe(true);
      expect(m1Violations(h.sqlite)).toEqual([]);
      expect(layoutVersion(h.sqlite)).toBe(snap.version + 1);

      // Tidy of the same 150 with moved coordinates is just as atomic and keeps the envelopes.
      const next = await snapshot(h);
      const tidy = await h.req("PATCH", "/layout", {
        viewId: VIEW,
        snapshotToken: next.token,
        mode: "tidy_full",
        targets: ids.map((id, i) => target(id, (i % 15) * 300 + 8, Math.floor(i / 15) * 140 + 8, (i % 15) * 300, Math.floor(i / 15) * 140)),
      });
      expect(tidy.status).toBe(200);
      expect(placementRows(h.sqlite).get(ids[149]!)).toMatchObject({ x: (149 % 15) * 300 + 8, width: 240 });
    });

    it("AC2 fills a missing envelope on a settled card without moving or unpinning it", async () => {
      const h = makeHarness(driver);
      const [fixed, u] = await seed(h, [{ title: "Legacy", x: 10, y: 10, pinned: true }, { title: "U" }]);
      const snap = await snapshot(h);
      const res = await h.req("PATCH", "/layout", {
        viewId: VIEW,
        snapshotToken: snap.token,
        mode: "incremental",
        targets: [target(u!, 400, 0)],
        envelopes: [{ id: fixed, width: 250, height: 100 }],
      });
      expect(res.status).toBe(200);
      expect(placementRows(h.sqlite).get(fixed!)).toMatchObject({ x: 10, y: 10, pinned: true, width: 250, height: 100 });
      expect(nodeRows(h.sqlite).get(fixed!)).toEqual({ x: 10, y: 10, pinned: true });
      // An envelope fill cannot carry coordinates or pins.
      const bad = await h.req("PATCH", "/layout", {
        viewId: VIEW,
        snapshotToken: (await snapshot(h)).token,
        mode: "tidy_full",
        targets: [target(u!, 404, 4, 400, 0)],
        envelopes: [{ id: fixed, width: 1, height: 1, x: 0, y: 0 }],
      });
      expect(bad.status).toBe(400);
    });

    it("AC2 the paged placement read covers every card in stable pages and a drag between pages aborts the walk", async () => {
      const h = makeHarness(driver);
      const ids = await seed(h, Array.from({ length: 250 }, (_, i) => ({ title: `N${i}`, x: i * 10, y: 0 })));
      const snap = await snapshot(h);
      expect(snap.items.map((i) => i.id).sort()).toEqual([...ids].sort());
      expect(new Set(snap.items.map((i) => i.id)).size).toBe(250);

      const first = await h.req("GET", `/layout?viewId=${VIEW}&limit=100`);
      expect(first.body.items).toHaveLength(100);
      await h.req("PATCH", `/nodes/${ids[0]}/layout`, { x: 5, y: 5, expect: { x: 0, y: 0, pinned: false } });
      const second = await h.req("GET", `/layout?viewId=${VIEW}&limit=100&cursor=${first.body.nextCursor}`);
      expect(second.status).toBe(409);
      expect(second.body.code).toBe("STALE_LAYOUT");
    });

    it("AC2 settling a draft needs the preview in the token; its review step invalidates the snapshot", async () => {
      const h = makeHarness(driver);
      const [root] = await seed(h, [{ title: "Root", x: 0, y: 0 }]);
      const { proposal, operations } = await h.repo.createPatchProposal({
        operations: [{ opId: "n", kind: "add_node", node: { id: "draft-1", type: "question", title: "Draft question" } }],
      });
      expect(operations).toHaveLength(1);

      const accepted = await snapshot(h);
      expect(accepted.items.map((i) => i.id)).toEqual([root]);
      const preview = await snapshot(h, `&proposalId=${proposal.id}`);
      expect(preview.items.map((i) => i.id).sort()).toEqual([root, "draft-1"].sort());
      expect(preview.items.find((i) => i.id === "draft-1")).toMatchObject({ x: null, node: { proposalId: proposal.id } });

      // Without the preview in its token the draft is not an eligible target.
      const refused = await h.req("PATCH", "/layout", { viewId: VIEW, snapshotToken: accepted.token, mode: "incremental", targets: [target("draft-1", 300, 0)] });
      expect(refused.status).toBe(409);
      const placed = await h.req("PATCH", "/layout", { viewId: VIEW, snapshotToken: preview.token, mode: "incremental", targets: [target("draft-1", 300, 0)] });
      expect(placed.status).toBe(200);
      expect(m1Violations(h.sqlite)).toEqual([]);

      // Layout is not a review step: the same preview token stays valid for the next card... until a real review happens.
      await h.repo.updateNode("draft-1", { title: "Edited by hand" });
      const stale = await h.req("PATCH", "/layout", { viewId: VIEW, snapshotToken: (await snapshot(h, `&proposalId=${proposal.id}`)).token, mode: "tidy_full", targets: [target("draft-1", 304, 4, 300, 0)] });
      expect(stale.status).toBe(200);
      const old = await h.req("PATCH", "/layout", { viewId: VIEW, snapshotToken: preview.token, mode: "tidy_full", targets: [target("draft-1", 308, 8, 304, 4)] });
      expect(old.status).toBe(409);
    });
  });

  describe("AC6: layout writes never touch knowledge", () => {
    it("AC6 drag, pin, unpin, settle, Tidy and the legacy route create zero revisions, node revisions, frontier touches or cursor moves", async () => {
      const h = makeHarness(driver);
      const [a, b, u] = await seed(h, [{ title: "A", x: 0, y: 0 }, { title: "B", x: 300, y: 0 }, { title: "U" }]);
      await h.repo.setFrontier(b!, { potential: "high", nextAction: "look" });
      await h.repo.getHead();
      await h.repo.ackCursor(0);
      const before = knowledgeFingerprint(h.sqlite);
      const head = (await h.repo.getHead()).seq;

      await h.req("PATCH", `/nodes/${a}/layout`, { x: 10, y: 10, expect: { x: 0, y: 0, pinned: false } });
      await h.req("PATCH", `/nodes/${a}/layout`, { pinned: true, expect: { x: 10, y: 10, pinned: false } });
      await h.req("PATCH", `/nodes/${a}/layout`, { pinned: false, expect: { x: 10, y: 10, pinned: true } });
      let snap = await snapshot(h);
      await h.req("PATCH", "/layout", { viewId: VIEW, snapshotToken: snap.token, mode: "incremental", targets: [target(u!, 600, 0)] });
      snap = await snapshot(h);
      const tidy = await h.req("PATCH", "/layout", {
        viewId: VIEW,
        snapshotToken: snap.token,
        mode: "tidy_full",
        targets: [target(a!, 12, 12, 10, 10), target(b!, 304, 4, 300, 0)],
      });
      expect(tidy.status).toBe(200);
      // The legacy route takes the same path for spatial fields, including on a node with a frontier.
      expect((await h.req("PATCH", `/nodes/${b}`, { x: 320, y: 8 })).status).toBe(200);
      expect((await h.req("PATCH", `/nodes/${b}`, { pinned: true })).status).toBe(200);

      expect(knowledgeFingerprint(h.sqlite)).toEqual(before);
      expect((await h.repo.getHead()).seq).toBe(head);
      expect((await h.req("GET", "/revisions/head")).body.seq).toBe(head);
      expect(m1Violations(h.sqlite)).toEqual([]);
    });

    it("AC6 a mixed legacy edit writes one manual revision for the knowledge part only and mirrors the spatial part", async () => {
      const h = makeHarness(driver);
      const [a] = await seed(h, [{ title: "A", x: 1, y: 2 }]);
      const head = (await h.repo.getHead()).seq;
      const res = await h.req("PATCH", `/nodes/${a}`, { title: "A2", x: 30, y: 40, pinned: true });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ title: "A2", x: 30, y: 40, pinned: true });
      expect((await h.repo.getHead()).seq).toBe(head + 1);
      expect(placementRows(h.sqlite).get(a!)).toMatchObject({ x: 30, y: 40, pinned: true });
      expect(m1Violations(h.sqlite)).toEqual([]);
      const detail = await h.repo.getGraphRevision(head + 1);
      const row = detail.changes.find((c) => c.entityId === a)!;
      expect(row.before).toMatchObject({ title: "A", x: 1, y: 2, pinned: false });
      expect(row.after).toMatchObject({ title: "A2", x: 30, y: 40, pinned: true });
    });
  });

  describe("AC3: legacy PATCH /api/nodes/:id uses the same pin guards", () => {
    it("AC3 a pinned node cannot be dragged through the legacy route, and an unpositioned node cannot be pinned", async () => {
      const h = makeHarness(driver);
      const [pinned, unplaced] = await seed(h, [{ title: "P", x: 50, y: 60, pinned: true }, { title: "U" }]);
      const drag = await h.req("PATCH", `/nodes/${pinned}`, { x: 0, y: 0 });
      expect(drag.status).toBe(409);
      expect(drag.body.code).toBe("NODE_PINNED");
      const pin = await h.req("PATCH", `/nodes/${unplaced}`, { pinned: true });
      expect(pin.status).toBe(422);
      expect(pin.body.code).toBe("CANNOT_PIN_UNPOSITIONED");
      expect((await h.req("PATCH", `/nodes/${pinned}`, { pinned: false })).status).toBe(200);
      expect((await h.req("PATCH", `/nodes/${pinned}`, { x: 1, y: 2 })).status).toBe(200);
      expect(m1Violations(h.sqlite)).toEqual([]);
    });

    it("AC3 spatial fields need both coordinates, finite", async () => {
      const h = makeHarness(driver);
      const [a] = await seed(h, [{ title: "A", x: 1, y: 2 }]);
      for (const body of [{ x: 5 }, { y: 5 }, { x: null, y: null }, { x: 1, y: "2" }]) {
        expect((await h.req("PATCH", `/nodes/${a}`, body)).status, JSON.stringify(body)).toBe(400);
      }
      expect(nodeRows(h.sqlite).get(a!)).toMatchObject({ x: 1, y: 2 });
    });
  });

  describe("AC8: retained placements and move then delete", () => {
    it("AC8 a drag then delete keeps the dragged position in the #6 locator and in the retained placement; a later drag is 409", async () => {
      const h = makeHarness(driver);
      const [hNode, other] = await seed(h, [{ title: "H", x: 100, y: 100 }, { title: "Other", x: 500, y: 100 }]);
      expect((await h.req("PATCH", `/nodes/${hNode}/layout`, { x: 220, y: 330, expect: { x: 100, y: 100, pinned: false } })).status).toBe(200);
      await h.repo.deleteNode(hNode!);

      const head = (await h.repo.getHead()).seq;
      const row = (await h.repo.getGraphRevision(head)).changes.find((c) => c.entityType === "node" && c.entityId === hNode)!;
      expect(row.before).toMatchObject({ x: 220, y: 330 });
      expect(placementRows(h.sqlite).get(hNode!)).toMatchObject({ x: 220, y: 330 });
      expect(nodeRows(h.sqlite).has(hNode!)).toBe(false);

      const late = await h.req("PATCH", `/nodes/${hNode}/layout`, { x: 1, y: 1, expect: { x: 220, y: 330, pinned: false } });
      expect(late.status).toBe(409);
      expect(late.body.code).toBe("STALE_LAYOUT");
      expect(placementRows(h.sqlite).get(hNode!)).toMatchObject({ x: 220, y: 330 });

      // Removed cards are not obstacles of the next snapshot, and the survivor did not move.
      const snap = await snapshot(h);
      expect(snap.items.map((i) => i.id)).toEqual([other]);
      expect(nodeRows(h.sqlite).get(other!)).toMatchObject({ x: 500, y: 100 });
    });
  });

  describe("AC3: review follow-ups", () => {
    it("AC3 without migration 0005 every layout write refuses before writing, and knowledge edits still work", async () => {
      const legacy = legacyDb(driver);
      const repo = legacy.repoFor("default");
      const a = (await repo.createNode({ type: "question", title: "A", x: 10, y: 20 })).node.id;
      const rows = () => JSON.stringify(legacy.sqlite.prepare(`SELECT id, x, y, pinned, updated_at FROM nodes ORDER BY id`).all());
      const before = rows();
      await expect(repo.setNodeLayout(a, { change: { x: 30, y: 40 }, expect: { x: 10, y: 20, pinned: false } })).rejects.toThrow(/map_placements/);
      await expect(repo.updateNode(a, { x: 30, y: 40 })).rejects.toThrow(/map_placements/);
      await expect(repo.updateNode(a, { title: "A2", pinned: true })).rejects.toThrow(/map_placements/);
      await expect(repo.getPlacements({ viewId: VIEW })).rejects.toThrow(/map_placements/);
      expect(rows()).toBe(before);
      await expect(repo.updateNode(a, { title: "A2" })).resolves.toMatchObject({ title: "A2", x: 10, y: 20 });
    });

    it("AC3 a first purely spatial legacy write does not create the #6 baseline", async () => {
      const legacy = legacyDb(driver);
      insertNode(legacy.sqlite, "old", "default", 1, 2, 0);
      legacy.migrate();
      const repo = legacy.repoFor("default");
      await repo.updateNode("old", { x: 5, y: 6 });
      await repo.updateNode("old", { pinned: true });
      expect(legacy.sqlite.prepare(`SELECT COUNT(*) AS n FROM graph_revisions`).get()).toEqual({ n: 0 });
      expect(placementRows(legacy.sqlite).get("old")).toMatchObject({ x: 5, y: 6, pinned: true });
    });

    it("AC2 an envelope fill must name a card of this snapshot: another proposal's draft rolls back the whole batch", async () => {
      const h = makeHarness(driver);
      const [u] = await seed(h, [{ title: "U" }]);
      const one = await h.repo.createPatchProposal({ operations: [{ kind: "add_node", node: { id: "d1", type: "question", title: "D1", x: 50, y: 50 } }] });
      await h.repo.createPatchProposal({ operations: [{ kind: "add_node", node: { id: "d2", type: "question", title: "D2", x: 60, y: 60 } }] });
      const preview = await snapshot(h, `&proposalId=${one.proposal.id}`);
      const accepted = await snapshot(h);
      const before = { placements: placementRows(h.sqlite), version: layoutVersion(h.sqlite) };

      const foreignDraft = await h.req("PATCH", "/layout", {
        viewId: VIEW, snapshotToken: preview.token, mode: "incremental", targets: [target(u!, 400, 0)], envelopes: [{ id: "d2", width: 200, height: 80 }],
      });
      expect(foreignDraft.status).toBe(409);
      const outsideSnapshot = await h.req("PATCH", "/layout", {
        viewId: VIEW, snapshotToken: accepted.token, mode: "incremental", targets: [target(u!, 400, 0)], envelopes: [{ id: "d1", width: 200, height: 80 }],
      });
      expect(outsideSnapshot.status).toBe(409);
      const unplaced = await h.req("PATCH", "/layout", {
        viewId: VIEW, snapshotToken: accepted.token, mode: "tidy_full", targets: [], envelopes: [],
      });
      expect(unplaced.status).toBe(400);
      expect({ placements: placementRows(h.sqlite), version: layoutVersion(h.sqlite) }).toEqual(before);

      const own = await h.req("PATCH", "/layout", {
        viewId: VIEW, snapshotToken: preview.token, mode: "incremental", targets: [target(u!, 400, 0)], envelopes: [{ id: "d1", width: 200, height: 80 }],
      });
      expect(own.status).toBe(200);
      expect(placementRows(h.sqlite).get("d1")).toMatchObject({ width: 200, height: 80 });
      expect(placementRows(h.sqlite).get("d2")).toMatchObject({ width: null });
      expect(m1Violations(h.sqlite)).toEqual([]);
    });

    it("AC2 retained placements of removed cards do not appear in or disturb the paged read", async () => {
      const h = makeHarness(driver);
      const ids = await seed(h, Array.from({ length: 12 }, (_, i) => ({ title: `N${i}`, x: i * 10, y: 0 })));
      for (const id of ids.slice(2, 8)) await h.repo.deleteNode(id);
      const first = await h.repo.getPlacements({ viewId: VIEW, limit: 3 });
      const rest = await h.repo.getPlacements({ viewId: VIEW, limit: 3, cursor: first.nextCursor! });
      expect([...first.items, ...rest.items].map((i) => i.id).sort()).toEqual([...ids.slice(0, 2), ...ids.slice(8)].sort());
      expect(rest.nextCursor).toBeNull();
    });
  });

  describe("access seam", () => {
    it("every layout endpoint is scoped to the workspace the seam resolves and refuses foreign targets", async () => {
      const h = makeHarness(driver);
      const [a] = await seed(h, [{ title: "A", x: 1, y: 2 }]);
      const snap = await snapshot(h);
      const before = { nodes: nodeRows(h.sqlite), placements: placementRows(h.sqlite), version: layoutVersion(h.sqlite) };

      vi.spyOn(accessSeam, "resolve").mockReturnValue({ workspaceId: "other", actor: "someone-else" });
      const read = await h.req("GET", `/layout?viewId=${VIEW}`);
      expect(read.status).toBe(200);
      expect(read.body.items).toEqual([]);
      expect((await h.req("PATCH", `/nodes/${a}/layout`, { x: 9, y: 9, expect: { x: 1, y: 2, pinned: false } })).status).toBe(404);
      expect((await h.req("PATCH", `/nodes/${a}`, { x: 9, y: 9 })).status).toBe(404);
      // A token minted for another workspace is refused, and a foreign ID is not found.
      const token = await h.req("PATCH", "/layout", { viewId: VIEW, snapshotToken: snap.token, mode: "tidy_full", targets: [target(a!, 9, 9, 1, 2)] });
      expect(token.status).toBe(422);
      expect(token.body.code).toBe("SNAPSHOT_MISMATCH");
      const own = (await h.req("GET", `/layout?viewId=${VIEW}`)).body.snapshotToken;
      expect((await h.req("PATCH", "/layout", { viewId: VIEW, snapshotToken: own, mode: "tidy_full", targets: [target(a!, 9, 9, 1, 2)] })).status).toBe(404);

      expect({ nodes: nodeRows(h.sqlite), placements: placementRows(h.sqlite), version: layoutVersion(h.sqlite) }).toEqual(before);
      expect(layoutVersion(h.sqlite, "other")).toBe(0);
    });
  });

  describe("AC12: migration, retry and isolation", () => {
    const legacyDatabase = () => legacyDb(driver);

    it("AC12 backfills legacy coordinates and pins verbatim, retries without overwriting a newer placement, and isolates workspaces", async () => {
      const legacy = legacyDatabase();
      insertNode(legacy.sqlite, "placed", "default", 10, 20, 0);
      insertNode(legacy.sqlite, "pinned", "default", 30, 40, 1);
      insertNode(legacy.sqlite, "unplaced", "default", null, null, 0);
      insertNode(legacy.sqlite, "half", "default", 5, null, 0);
      insertNode(legacy.sqlite, "pin-unplaced", "default", null, null, 1);
      insertNode(legacy.sqlite, "foreign", "other", 70, 80, 1);
      legacy.migrate();

      const rows = placementRows(legacy.sqlite);
      expect(rows.get("placed")).toMatchObject({ x: 10, y: 20, pinned: false });
      expect(rows.get("pinned")).toMatchObject({ x: 30, y: 40, pinned: true });
      expect(rows.get("unplaced")).toMatchObject({ x: null, y: null, pinned: false });
      expect(rows.get("half")).toMatchObject({ x: null, y: null, pinned: false });
      expect(rows.get("pin-unplaced")).toMatchObject({ x: null, y: null, pinned: false });
      expect(placementRows(legacy.sqlite, "other").get("foreign")).toMatchObject({ x: 70, y: 80, pinned: true });
      expect(legacy.sqlite.prepare(`SELECT COUNT(*) AS n FROM graph_revisions`).get()).toEqual({ n: 0 });

      // A user drags after the migration, then the backfill runs again: the newer placement wins.
      const repo = legacy.repoFor("default");
      await repo.setNodeLayout("placed", { change: { x: 111, y: 222 }, expect: { x: 10, y: 20, pinned: false } });
      const backfill = readFileSync(join(import.meta.dirname, "..", "migrations", "0005_map_presentation.sql"), "utf8").split("-- Backfill")[1]!;
      legacy.sqlite.exec(`-- Backfill${backfill}`);
      expect(placementRows(legacy.sqlite).get("placed")).toMatchObject({ x: 111, y: 222 });
      expect(m1Violations(legacy.sqlite)).toEqual([]);

      // The other workspace cannot see or move the first one's cards.
      expect((await legacy.repoFor("other").getPlacements({ viewId: VIEW })).items.map((i) => i.id)).toEqual(["foreign"]);
      await expect(legacy.repoFor("other").setNodeLayout("placed", { change: { x: 1, y: 1 }, expect: { x: 111, y: 222, pinned: false } })).rejects.toThrow(/not found/);
    });

    it("AC12 layout and pins are exact after a reload, and navigation reads leave head, pending proposals and last_seen alone", async () => {
      const h = makeHarness(driver);
      const [a, b] = await seed(h, [{ title: "A", x: 10, y: 20 }, { title: "B", x: 300, y: 20 }]);
      await h.req("PATCH", `/nodes/${a}/layout`, { x: 44, y: 55, pinned: true, expect: { x: 10, y: 20, pinned: false } });
      const { proposal } = await h.repo.createPatchProposal({ operations: [{ kind: "add_node", node: { type: "question", title: "Draft" } }] });
      const control = async () => ({
        head: (await h.repo.getHead()).seq,
        cursor: (await h.repo.getCursor()).revisionSeq,
        proposal: (await h.repo.getProposal(proposal.id)).proposal.status,
        ops: (await h.repo.getProposalDiff(proposal.id)).available,
      });
      const before = await control();
      const first = await snapshot(h);

      const reloaded = makeReloaded(h);
      const again = await reloaded.getPlacements({ viewId: VIEW, limit: 100 });
      expect(again.items.map((i) => [i.id, i.x, i.y, i.pinned])).toEqual(first.items.map((i) => [i.id, i.x, i.y, i.pinned]));
      expect(again.items.find((i) => i.id === a)).toMatchObject({ x: 44, y: 55, pinned: true });
      expect(again.items.find((i) => i.id === b)).toMatchObject({ x: 300, y: 20, pinned: false });
      expect(await control()).toEqual(before);
    });
  });
});

function makeReloaded(h: Harness): SqlGraphRepository {
  const gate: Gate = {};
  return new SqlGraphRepository(gated(h.db, gate), { now: NOW });
}
