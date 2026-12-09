import { describe, expect, it } from "vitest";
import { canonicalize, prettyCanonical } from "../src/interchange/canonical";
import { exportSnapshot } from "../src/interchange/export";
import { validateArtifact } from "../src/interchange/validate";
import { D1SqlDatabase } from "../src/storage/d1";
import type { SqlDatabase } from "../src/storage/sql";
import { SqlGraphRepository } from "../src/storage/sqlGraphRepository";
import { SqlNamespaceStore } from "../src/storage/sqlWorkspaceStore";
import { D1Shim } from "./d1Shim";
import { seedGraphF } from "./fixtures/graphF";
import { NodeSqliteDatabase } from "./nodeSqlite";

const drivers: Array<[string, () => SqlDatabase]> = [
  ["node:sqlite", () => new NodeSqliteDatabase()],
  ["d1 shim", () => new D1SqlDatabase(new D1Shim() as unknown as D1Database)],
];

describe.each(drivers)("snapshot export (%s)", (_name, create) => {
  const setup = async () => {
    const db = create();
    const repo = new SqlGraphRepository(db);
    const seed = await seedGraphF(repo);
    const namespaces = new SqlNamespaceStore(db);
    return { db, repo, seed, deps: { repo, namespaces } };
  };

  it("AC2: snapshots at two revisions contain exactly graphAt(seq) entities and validate", async () => {
    const { repo, seed, deps } = await setup();
    for (const seq of [1, Math.floor(seed.headSeq / 2), seed.headSeq]) {
      const snapshot = await exportSnapshot(deps, { revision: seq, deterministic: true });
      const at = await repo.getGraphAt(seq);
      expect(snapshot.nodes.map((n) => n.id).sort()).toEqual(at.nodes.map((n) => n.id).sort());
      expect(snapshot.edges.map((e) => e.id).sort()).toEqual(at.edges.map((e) => e.id).sort());
      expect(snapshot.anchors.map((a) => a.id).sort()).toEqual(at.anchors.map((a) => a.id).sort());
      expect(snapshot.revision.seq).toBe(seq);
      const result = await validateArtifact(prettyCanonical(snapshot));
      expect(result.diagnostics).toEqual([]);
      expect(result.valid).toBe(true);
    }
  });

  it("never exports draft rows and does not touch the accepted graph", async () => {
    const { repo, seed, deps } = await setup();
    const before = await repo.getHead();
    const snapshot = await exportSnapshot(deps, { revision: "head", deterministic: true });
    expect(snapshot.nodes.map((n) => n.id)).not.toContain("f-open-node");
    expect(snapshot.nodes).toHaveLength((await repo.getGraph()).nodes.length);
    expect((await repo.getHead()).seq).toBe(before.seq);
    expect(seed.openProposalId).toBeTruthy();
  });

  it("keeps bilingual text, parallel edges, the cycle and both sources exactly", async () => {
    const { seed, deps } = await setup();
    const snapshot = await exportSnapshot(deps, { revision: "head", deterministic: true });
    const q = snapshot.nodes.find((n) => n.id === seed.ids.q)!;
    expect(q.title).toBe("HBM 供应会紧张到 2027 吗? (edited)");
    expect(q.body).toBe("第一行\n第二行 with \"quotes\" and emoji 🧠\n  indented");
    const between = snapshot.edges.filter((e) => e.sourceId === seed.ids.a && e.targetId === seed.ids.b);
    expect(between.map((e) => e.type).sort()).toEqual(["led_to", "supports"]);
    expect(snapshot.sources.map((s) => s.origin).sort()).toEqual(["external", "personal"]);
    expect(snapshot.anchors.length).toBeGreaterThanOrEqual(1);
    expect(snapshot.nodes.find((n) => n.id === seed.ids.e1)!.attribution.provenance.anchor).toBeDefined();
    expect(snapshot.frontiers.map((f) => f.nodeId)).toContain(seed.ids.a);
  });

  it("is byte-identical across deterministic exports and ignores later layout drags for a revision (AC2)", async () => {
    const { repo, seed, deps } = await setup();
    const first = prettyCanonical(await exportSnapshot(deps, { revision: seed.headSeq, layout: true, deterministic: true }));
    await repo.updateNode(seed.ids.b!, { x: 999, y: 888 });
    const second = prettyCanonical(await exportSnapshot(deps, { revision: seed.headSeq, layout: true, deterministic: true }));
    expect(second).toBe(first);
    const liveBefore = await exportSnapshot(deps, { revision: "head", layout: true, deterministic: true });
    const live = liveBefore.nodes.find((n) => n.id === seed.ids.b)!;
    expect(live.layout).toEqual({ x: 999, y: 888, pinned: false });
    expect(liveBefore.features).toEqual(["layout:live"]);
  });

  it("scopes a subgraph with boundary stubs", async () => {
    const { seed, deps } = await setup();
    const snapshot = await exportSnapshot(deps, { revision: "head", roots: [seed.ids.p!], depth: 1, deterministic: true });
    expect(snapshot.nodes.map((n) => n.id).sort()).toEqual([seed.ids.p, seed.ids.q].sort());
    expect(snapshot.boundary.length).toBeGreaterThan(0);
    for (const ref of snapshot.boundary) {
      expect([ref.edge.sourceId, ref.edge.targetId]).toContain(ref.outside.nodeId);
    }
    expect((await validateArtifact(prettyCanonical(snapshot))).valid).toBe(true);
    const domainOnly = await exportSnapshot(deps, { revision: "head", domains: ["power"], deterministic: true });
    expect(domainOnly.nodes.every((n) => n.domain === "power")).toBe(true);
    await expect(exportSnapshot(deps, { revision: "head", roots: ["missing"] })).rejects.toMatchObject({ code: "UNKNOWN_ROOT" });
    await expect(exportSnapshot(deps, { revision: 9999 })).rejects.toMatchObject({ code: "INVALID_REVISION" });
  });

  it("mints one stable namespace per workspace", async () => {
    const { db } = await setup();
    const a = await new SqlNamespaceStore(db).getOrCreateNamespace();
    expect(await new SqlNamespaceStore(db).getOrCreateNamespace()).toBe(a);
    expect(await new SqlNamespaceStore(db, "other").getOrCreateNamespace()).not.toBe(a);
  });

  it("canonical output of an export is stable JSON", async () => {
    const { deps } = await setup();
    const snapshot = await exportSnapshot(deps, { revision: "head", deterministic: true });
    expect(JSON.parse(canonicalize(snapshot))).toEqual(JSON.parse(JSON.stringify(snapshot)));
  });
});
