import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { importSource } from "../src/import/importSource";
import { HeuristicExtractor } from "../src/import/heuristicExtractor";
import { SqlGraphRepository } from "../src/storage/sqlGraphRepository";
import {
  DRIVER_NAMES,
  insertLegacyNode,
  layoutVersion,
  legacyDb,
  m1Violations,
  makeHarness,
  nodeRows,
  placementRows,
  type DriverName,
  type Harness,
} from "./layoutHarness";

const VIEW = "hybrid-map";
const SIZE = { width: 240, height: 92 };
const root = join(import.meta.dirname, "..");

describe.each(DRIVER_NAMES)("[%s] map presentation migration", (driver: DriverName) => {
  it("a fresh database has the three tables and no rows", () => {
    const h = makeHarness(driver);
    for (const table of ["map_placements", "map_layout_versions", "map_layout_guards"]) {
      expect(h.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get(), table).toEqual({ n: 0 });
    }
    expect(h.sqlite.prepare(`SELECT COUNT(*) AS n FROM graph_revisions`).get()).toEqual({ n: 0 });
  });

  it("a seeded legacy database keeps every row: placed, unplaced, half-null, pinned-unplaced and draft cards, per workspace, with no revision", () => {
    const legacy = legacyDb(driver);
    const { sqlite } = legacy;
    sqlite.exec(`
      INSERT INTO sources (id, workspace_id, kind, origin, name, content, created_at) VALUES ('s', 'default', 'text', 'unknown', 's', 'c', '2026-11-01T00:00:00.000Z');
      INSERT INTO proposals (id, workspace_id, source_id, status, domain, extractor, merge_candidates, created_at) VALUES ('p', 'default', 's', 'open', 'd', '{}', '[]', '2026-11-01T00:00:00.000Z');`);
    insertLegacyNode(sqlite, "placed", "default", 10.5, -20.25, 0);
    insertLegacyNode(sqlite, "pinned", "default", 30, 40, 1);
    insertLegacyNode(sqlite, "unplaced", "default", null, null, 0);
    insertLegacyNode(sqlite, "x-only", "default", 5, null, 0);
    insertLegacyNode(sqlite, "y-only", "default", null, 5, 1);
    insertLegacyNode(sqlite, "pinned-unplaced", "default", null, null, 1);
    insertLegacyNode(sqlite, "draft-placed", "default", 70, 80, 0, "p");
    insertLegacyNode(sqlite, "draft-unplaced", "default", null, null, 0, "p");
    insertLegacyNode(sqlite, "elsewhere", "other", 1, 2, 1);
    const nodesBefore = JSON.stringify(sqlite.prepare(`SELECT * FROM nodes ORDER BY id`).all());
    legacy.migrate();

    const rows = placementRows(sqlite);
    expect([...rows.keys()].sort()).toEqual(["draft-placed", "draft-unplaced", "pinned", "pinned-unplaced", "placed", "unplaced", "x-only", "y-only"]);
    expect(rows.get("placed")).toMatchObject({ x: 10.5, y: -20.25, pinned: false, width: null, height: null });
    expect(rows.get("pinned")).toMatchObject({ x: 30, y: 40, pinned: true });
    expect(rows.get("x-only")).toMatchObject({ x: null, y: null });
    expect(rows.get("y-only")).toMatchObject({ x: null, y: null, pinned: false });
    expect(rows.get("pinned-unplaced")).toMatchObject({ x: null, y: null, pinned: false });
    expect(rows.get("draft-placed")).toMatchObject({ x: 70, y: 80 });
    expect(rows.get("draft-unplaced")).toMatchObject({ x: null, y: null });
    expect([...placementRows(sqlite, "other").keys()]).toEqual(["elsewhere"]);
    expect(layoutVersion(sqlite)).toBe(0);
    expect(sqlite.prepare(`SELECT workspace_id FROM map_layout_versions ORDER BY workspace_id`).all()).toEqual([{ workspace_id: "default" }, { workspace_id: "other" }]);
    // Additive: the node rows are untouched, and nothing is a knowledge revision.
    expect(JSON.stringify(sqlite.prepare(`SELECT * FROM nodes ORDER BY id`).all())).toBe(nodesBefore);
    expect(sqlite.prepare(`SELECT COUNT(*) AS n FROM graph_revisions`).get()).toEqual({ n: 0 });
    expect(sqlite.prepare(`SELECT COUNT(*) AS n FROM graph_revision_changes`).get()).toEqual({ n: 0 });
  });

  it("the placement constraints reject a half position, a bad envelope and a pin without a position", () => {
    const h = makeHarness(driver);
    const insert = (cols: string) => () =>
      h.sqlite.exec(`INSERT INTO map_placements (workspace_id, view_id, node_id, updated_at, ${cols.split("=")[0]}) VALUES ('w', 'v', 'n', 't', ${cols.split("=")[1]})`);
    expect(insert("x=1")).toThrow(/CHECK/);
    expect(insert("width=10")).toThrow(/CHECK/);
    expect(insert("pinned=1")).toThrow(/CHECK/);
    expect(() => h.sqlite.exec(`INSERT INTO map_placements (workspace_id, view_id, node_id, updated_at, width, height) VALUES ('w', 'v', 'n', 't', 0, 5)`)).toThrow(/CHECK/);
    expect(() => h.sqlite.exec(`INSERT INTO map_layout_guards (batch_id, seq, ok) VALUES ('b', 0, 0)`)).toThrow(/CHECK constraint failed: ok = 1/);
  });

  describe("M1 after each #6 write-path switch point", () => {
    async function room() {
      const h = makeHarness(driver);
      const check = (label: string) => expect(m1Violations(h.sqlite), label).toEqual([]);
      return { h, check };
    }

    it("1-2: manual creation is unplaced unless positioned, never guesses a spot, and a pin needs a position", async () => {
      const { h, check } = await room();
      const parent = (await h.repo.createNode({ type: "question", title: "Root", x: 120, y: 80, pinned: true })).node;
      const child = (await h.repo.createNode({ type: "hypothesis", title: "Child", parent: { nodeId: parent.id, edgeType: "led_to" } })).node;
      const placed = (await h.repo.createNode({ type: "hypothesis", title: "Placed", x: 5, y: 6 })).node;
      check("create");
      expect(child).toMatchObject({ x: null, y: null, pinned: false });
      expect(placementRows(h.sqlite).get(child.id)).toMatchObject({ x: null, y: null });
      expect(placementRows(h.sqlite).get(placed.id)).toMatchObject({ x: 5, y: 6 });
      await expect(h.repo.createNode({ type: "question", title: "Half", x: 1 })).rejects.toThrow(/together/);
      await expect(h.repo.createNode({ type: "question", title: "Pin", pinned: true })).rejects.toMatchObject({ code: "CANNOT_PIN_UNPOSITIONED" });
    });

    it("2-3: drafts start unplaced, carry their settled placement through acceptance, and keep it through reject and discard", async () => {
      const { h, check } = await room();
      const root = (await h.repo.createNode({ type: "question", title: "Root", x: 0, y: 0 })).node;
      const first = await h.repo.createPatchProposal({
        operations: [
          { opId: "a", kind: "add_node", node: { id: "d-a", type: "hypothesis", title: "A", x: 900, y: 10 } },
          { opId: "b", kind: "add_node", node: { id: "d-b", type: "hypothesis", title: "B" } },
          { opId: "c", kind: "add_node", node: { id: "d-c", type: "hypothesis", title: "C", x: 1 } },
          { kind: "add_edge", edge: { sourceId: root.id, targetId: "d-b", type: "led_to" }, dependsOn: ["b"] },
        ],
      });
      check("draft creation");
      expect(placementRows(h.sqlite).get("d-a")).toMatchObject({ x: 900, y: 10 });
      expect(placementRows(h.sqlite).get("d-b")).toMatchObject({ x: null, y: null });
      expect(placementRows(h.sqlite).get("d-c")).toMatchObject({ x: null, y: null });

      // The map settles the previewed drafts and saves their envelopes.
      const snap = await h.repo.getPlacements({ viewId: VIEW, proposalId: first.proposal.id });
      await h.repo.applyLayout({
        viewId: VIEW,
        snapshotToken: snap.snapshotToken,
        mode: "incremental",
        targets: [{ id: "d-b", x: 300, y: 0, ...SIZE, expectX: null, expectY: null }],
        envelopes: [{ id: "d-a", width: 250, height: 100 }],
      });
      check("preview settle");
      const settled = placementRows(h.sqlite);

      await h.repo.decideOperations(first.proposal.id, { accept: ["a", "b"], reject: ["c"], idempotencyKey: "k1" });
      check("accept and reject");
      const after = placementRows(h.sqlite);
      for (const id of ["d-a", "d-b"]) expect(after.get(id), id).toEqual(settled.get(id));
      expect((await h.repo.getNode("d-b"))).toMatchObject({ proposalId: null, x: 300, y: 0 });
      expect(after.has("d-c")).toBe(true);

      const second = await h.repo.createPatchProposal({ operations: [{ kind: "add_node", node: { id: "d-z", type: "question", title: "Z" } }] });
      await h.repo.discardProposal(second.proposal.id);
      check("discard");
      // The row is kept until membership no longer includes it, and the next snapshot does not list it.
      expect(placementRows(h.sqlite).has("d-z")).toBe(true);
      expect((await h.repo.getPlacements({ viewId: VIEW })).items.map((i) => i.id)).not.toContain("d-z");
    });

    it("2 and 5: a structural import, explore-next style, creates unplaced drafts and accepting them keeps M1", async () => {
      const { h, check } = await room();
      const proposal = await importSource(h.repo, new HeuristicExtractor(), {
        kind: "text",
        name: "doc.md",
        content: "Question: Why is latency high?\n  - Hypothesis: Queueing delay\n    - Evidence: p99 spikes at peak",
      });
      check("import");
      const view = await h.repo.getProposal(proposal.id);
      expect(view.graph.nodes.filter((n) => n.proposalId === proposal.id).every((n) => n.x === null)).toBe(true);
      await h.repo.acceptProposal(proposal.id);
      check("accept");
      expect(placementRows(h.sqlite).size).toBeGreaterThanOrEqual(3);
    });

    it("4: delete and merge retain the placement; legacy spatial fields and layout batches keep M1", async () => {
      const { h, check } = await room();
      const made = [];
      for (const i of [0, 1, 2]) made.push((await h.repo.createNode({ type: "question", title: `N${i}`, x: i * 300, y: 0 })).node);
      const [a, b, c] = made;
      await h.repo.updateNode(a!.id, { x: 11, y: 12, pinned: true });
      await h.repo.updateNode(a!.id, { pinned: false });
      check("legacy spatial");
      await h.repo.updateNode(b!.id, { title: "renamed" });
      check("knowledge edit");
      await h.repo.mergeNodes(b!.id, c!.id);
      check("merge");
      expect(placementRows(h.sqlite).get(b!.id)).toMatchObject({ x: 300, y: 0 });
      await h.repo.deleteNode(c!.id);
      check("delete");
      expect(placementRows(h.sqlite).get(c!.id)).toMatchObject({ x: 600, y: 0 });
      expect(nodeRows(h.sqlite).has(c!.id)).toBe(false);
    });
  });

  describe("history after a migration", () => {
    it("a node dragged, edited and deleted after the migration keeps the dragged position in its history, and a later drag moves nothing else", async () => {
      const legacy = legacyDb(driver);
      const before = legacy.repoFor("default");
      const hId = (await before.createNode({ type: "question", title: "H", x: 10, y: 10 })).node.id;
      const gId = (await before.createNode({ type: "question", title: "G", x: 400, y: 10 })).node.id;
      const kId = (await before.createNode({ type: "question", title: "K", x: 800, y: 10 })).node.id;
      legacy.migrate();

      const repo = legacy.repoFor("default");
      await repo.setNodeLayout(hId, { change: { x: 222, y: 333 }, expect: { x: 10, y: 10, pinned: false } });
      await repo.updateNode(hId, { title: "H edited" });
      const editSeq = (await repo.getHead()).seq;
      await repo.deleteNode(hId);
      const deleteSeq = (await repo.getHead()).seq;

      const edit = (await repo.getGraphRevision(editSeq)).changes.find((c) => c.entityId === hId)!;
      expect(edit.before).toMatchObject({ x: 222, y: 333 });
      expect(edit.after).toMatchObject({ x: 222, y: 333 });
      const removal = (await repo.getGraphRevision(deleteSeq)).changes.find((c) => c.entityId === hId)!;
      expect(removal.before).toMatchObject({ title: "H edited", x: 222, y: 333 });
      expect((await repo.getGraphAt(editSeq)).nodes.find((n) => n.id === hId)).toMatchObject({ x: 222, y: 333 });
      expect(placementRows(legacy.sqlite).get(hId)).toMatchObject({ x: 222, y: 333 });

      const snapshotBefore = JSON.stringify([...nodeRows(legacy.sqlite)].filter(([id]) => id !== gId));
      await repo.setNodeLayout(gId, { change: { x: 450, y: 60 }, expect: { x: 400, y: 10, pinned: false } });
      // A new session sees exactly that one move.
      const reloaded = legacy.repoFor("default");
      const page = await reloaded.getPlacements({ viewId: VIEW });
      expect(page.items.map((i) => [i.id, i.x, i.y]).sort()).toEqual([[gId, 450, 60], [kId, 800, 10]].sort());
      expect(JSON.stringify([...nodeRows(legacy.sqlite)].filter(([id]) => id !== gId))).toBe(snapshotBefore);
      expect(placementRows(legacy.sqlite).get(hId)).toMatchObject({ x: 222, y: 333 });
      expect(m1Violations(legacy.sqlite)).toEqual([]);
    });
  });

  describe("knowledge writes racing a drag (spec 13.2)", () => {
    const P0 = { x: 100, y: 100 };
    const P1 = { x: 300, y: 320 };
    type Scenario = {
      name: string;
      /** Which card the drag moves. */
      moves: "a" | "b";
      /** The card the knowledge write removes, if any. */
      gone?: "a" | "b";
      write: (h: Harness, ids: { a: string; b: string }) => Promise<() => Promise<unknown>>;
    };
    const viaPatch = (op: (ids: { a: string; b: string }) => Record<string, unknown>) => async (h: Harness, ids: { a: string; b: string }) => {
      const { proposal } = await h.repo.createPatchProposal({ operations: [{ opId: "op", ...op(ids) } as never] });
      return () => h.repo.decideOperations(proposal.id, { accept: "all", idempotencyKey: `k-${proposal.id}` });
    };
    const scenarios: Scenario[] = [
      { name: "update_node (manual edit)", moves: "a", write: async (h, { a }) => () => h.repo.updateNode(a, { title: "Edited" }) },
      { name: "update_node (patch op)", moves: "a", write: viaPatch(({ a }) => ({ kind: "update_node", nodeId: a, set: { title: "Edited" } })) },
      { name: "remove_node (manual delete)", moves: "a", gone: "a", write: async (h, { a }) => () => h.repo.deleteNode(a) },
      { name: "remove_node (patch op)", moves: "a", gone: "a", write: viaPatch(({ a }) => ({ kind: "remove_node", nodeId: a })) },
      { name: "merge_nodes as source (manual)", moves: "a", gone: "a", write: async (h, { a, b }) => () => h.repo.mergeNodes(a, b) },
      { name: "merge_nodes as target (manual)", moves: "a", gone: "b", write: async (h, { a, b }) => () => h.repo.mergeNodes(b, a) },
      { name: "merge_nodes as source (patch op)", moves: "a", gone: "a", write: viaPatch(({ a, b }) => ({ kind: "merge_nodes", fromId: a, intoId: b })) },
      { name: "merge_nodes as target (patch op)", moves: "a", gone: "b", write: viaPatch(({ a, b }) => ({ kind: "merge_nodes", fromId: b, intoId: a })) },
    ];

    async function setup(scenario: Scenario) {
      const h = makeHarness(driver);
      const a = (await h.repo.createNode({ type: "question", title: "A", x: P0.x, y: P0.y })).node.id;
      const b = (await h.repo.createNode({ type: "question", title: "B", x: 900, y: 900 })).node.id;
      const ids = { a, b };
      const run = await scenario.write(h, ids);
      const moved = ids[scenario.moves];
      const drag = () => h.repo.setNodeLayout(moved, { change: P1, expect: { ...P0, pinned: false } });
      const locator = async () => {
        const head = (await h.repo.getHead()).seq;
        const rows = (await h.repo.getGraphRevision(head)).changes.filter((c) => c.entityType === "node" && c.entityId === moved);
        return rows[0];
      };
      return { h, ids, run, moved, drag, locator };
    }

    describe.each(scenarios)("$name", (scenario) => {
      it("the drag commits first: the write keeps the new position in both tables and in its #6 snapshot", async () => {
        const { h, ids, run, moved, drag, locator } = await setup(scenario);
        h.gate.run = drag;
        await run();

        expect(m1Violations(h.sqlite)).toEqual([]);
        const row = (await locator())!;
        if (scenario.gone === scenario.moves) {
          expect(nodeRows(h.sqlite).has(moved)).toBe(false);
          expect(row.before).toMatchObject(P1);
          expect(placementRows(h.sqlite).get(moved)).toMatchObject(P1);
        } else {
          expect(nodeRows(h.sqlite).get(moved)).toMatchObject({ ...P1, pinned: false });
          expect(placementRows(h.sqlite).get(moved)).toMatchObject(P1);
          expect(row.before).toMatchObject(P1);
          if (row.after && "x" in (row.after as object)) expect(row.after).toMatchObject(P1);
        }
        // The card nobody dragged stays where it was, whether it survived or not.
        const other = ids[scenario.moves === "a" ? "b" : "a"];
        expect(placementRows(h.sqlite).get(other)).toMatchObject({ x: 900, y: 900 });
      });

      it("the write commits first: it leaves the position alone, and a later drag either lands (survivor) or is 409 (removed)", async () => {
        const { h, run, moved, drag, locator } = await setup(scenario);
        await run();
        // Knowledge writes never carried coordinates.
        const removed = scenario.gone === scenario.moves;
        if (!removed) expect(nodeRows(h.sqlite).get(moved)).toMatchObject({ ...P0, pinned: false });

        if (removed) {
          await expect(drag()).rejects.toMatchObject({ code: "STALE_LAYOUT" });
          expect(placementRows(h.sqlite).get(moved)).toMatchObject(P0);
          expect((await locator())!.before).toMatchObject(P0);
        } else {
          await drag();
          expect(nodeRows(h.sqlite).get(moved)).toMatchObject({ ...P1, pinned: false });
          expect(placementRows(h.sqlite).get(moved)).toMatchObject(P1);
        }
        expect(m1Violations(h.sqlite)).toEqual([]);
      });
    });
  });

  describe("rollback to an older build and re-upgrade", () => {
    const statements = (): string[] =>
      readFileSync(join(root, "scripts", "reconcile-map-placements.sql"), "utf8")
        .split("\n")
        .filter((line) => !line.trimStart().startsWith("--"))
        .join("\n")
        .split(/;\s*\n/)
        .map((s) => s.trim())
        .filter(Boolean);

    it("reconciles what the older build wrote to nodes, per workspace, idempotently", async () => {
      const h = makeHarness(driver);
      const other = h.repoFor("other");
      const mk = async (repo: SqlGraphRepository, title: string, x: number, pinned = false) => (await repo.createNode({ type: "question", title, x, y: 0, pinned })).node.id;
      const [a, b, c, d] = [await mk(h.repo, "a", 0), await mk(h.repo, "b", 300), await mk(h.repo, "c", 600), await mk(h.repo, "d", 900)] as [string, string, string, string];
      const keep = await mk(other, "keep", 40, true);
      await h.repo.setNodeLayout(a, { change: { x: 10, y: 10 }, expect: { x: 0, y: 0, pinned: false } });
      await h.repo.setNodeLayout(b, { change: { pinned: true }, expect: { x: 300, y: 0, pinned: false } });
      const otherBefore = { nodes: nodeRows(h.sqlite, "other"), placements: placementRows(h.sqlite, "other"), version: layoutVersion(h.sqlite, "other") };
      const versionBefore = layoutVersion(h.sqlite);

      // The older build writes `nodes` only: it moves, unpins, creates, and removes a moved node.
      h.sqlite.prepare(`UPDATE nodes SET x = 111, y = 222 WHERE id = ?`).run(a);
      h.sqlite.prepare(`UPDATE nodes SET pinned = 0 WHERE id = ?`).run(b);
      h.sqlite.prepare(`UPDATE nodes SET x = 650, y = 5, pinned = 1 WHERE id = ?`).run(c);
      insertLegacyNode(h.sqlite, "born-old", "default", 700, 0, 1);
      h.sqlite.prepare(`UPDATE nodes SET x = 950, y = 50 WHERE id = ?`).run(d);
      await new SqlGraphRepository(h.db, { now: () => new Date("2026-12-10T09:00:00.000Z") }).deleteNode(d);
      expect(m1Violations(h.sqlite).length).toBeGreaterThan(0);

      await h.db.batch(statements().map((sql) => ({ sql })));

      expect(m1Violations(h.sqlite)).toEqual([]);
      const rows = placementRows(h.sqlite);
      expect(rows.get(a)).toMatchObject({ x: 111, y: 222 });
      expect(rows.get(b)).toMatchObject({ x: 300, pinned: false });
      expect(rows.get(c)).toMatchObject({ x: 650, y: 5, pinned: true });
      expect(rows.get("born-old")).toMatchObject({ x: 700, y: 0, pinned: true });
      expect(rows.get(d)).toMatchObject({ x: 950, y: 50 });
      expect(layoutVersion(h.sqlite)).toBe(versionBefore + 1);
      // The other workspace is untouched, version included.
      expect({ nodes: nodeRows(h.sqlite, "other"), placements: placementRows(h.sqlite, "other"), version: layoutVersion(h.sqlite, "other") }).toEqual(otherBefore);
      expect(nodeRows(h.sqlite, "other").has(keep)).toBe(true);

      // Running it again finds nothing to do, so no version moves and nothing is rewritten.
      await h.db.batch(statements().map((sql) => ({ sql })));
      expect(layoutVersion(h.sqlite)).toBe(versionBefore + 1);
      expect(placementRows(h.sqlite)).toEqual(rows);

      // The upgraded build carries on from the reconciled state, with the envelope kept.
      const snap = await h.repo.getPlacements({ viewId: VIEW });
      expect(snap.items.find((i) => i.id === a)).toMatchObject({ x: 111, y: 222 });
    });

    it("keeps an envelope across reconciliation", async () => {
      const h = makeHarness(driver);
      const a = (await h.repo.createNode({ type: "question", title: "a", x: 0, y: 0 })).node.id;
      const snap = await h.repo.getPlacements({ viewId: VIEW });
      await h.repo.applyLayout({ viewId: VIEW, snapshotToken: snap.snapshotToken, mode: "tidy_full", targets: [{ id: a, x: 4, y: 4, ...SIZE, expectX: 0, expectY: 0 }], envelopes: [] });
      h.sqlite.prepare(`UPDATE nodes SET x = 50, y = 60 WHERE id = ?`).run(a);
      await h.db.batch(statements().map((sql) => ({ sql })));
      expect(placementRows(h.sqlite).get(a)).toMatchObject({ x: 50, y: 60, width: 240, height: 92 });
    });
  });
});
