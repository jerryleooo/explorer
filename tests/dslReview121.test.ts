/** Regression tests for the review of #121 (the readable profile): each P1 and the two P2 items. */
import { describe, expect, it } from "vitest";
import { formatEgdl, validateEgdl } from "../src/interchange/dsl";
import { readableContextFor } from "../src/interchange/dsl/workspace";
import { SqlNamespaceStore } from "../src/storage/sqlWorkspaceStore";
import { D1SqlDatabase } from "../src/storage/d1";
import { SqlGraphRepository } from "../src/storage/sqlGraphRepository";
import { createApp } from "../worker/app";
import { D1Shim } from "./d1Shim";
import { seedGraphF } from "./fixtures/graphF";

const app = createApp(async (_c, next) => next());
const EGDL = { "content-type": "text/x-egdl; charset=utf-8" };
const TABLES = ["proposals", "proposal_operations", "nodes", "edges", "sources", "node_source_anchors", "interchange_jobs", "workspaces", "graph_revisions", "graph_cursors"];

async function harness(seed = true) {
  const shim = new D1Shim();
  const env = { DB: shim.asD1Database() } as unknown as Env;
  const db = new D1SqlDatabase(shim.asD1Database());
  const repo = new SqlGraphRepository(db);
  if (seed) await seedGraphF(repo);
  const call = (path: string, init?: RequestInit) => Promise.resolve(app.request(`http://localhost/api${path}`, init, env));
  const post = async (path: string, text: string) => {
    const res = await call(path, { method: "POST", headers: EGDL, body: text });
    return { status: res.status, body: (await res.json()) as any };
  };
  const exportText = async () => (await call("/interchange/snapshot?deterministic=1&encoding=egdl&profile=readable")).text();
  const writes = () => TABLES.map((t) => (shim.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n).join(",");
  const idOf = async (title: string) => (await repo.getGraph()).nodes.find((n) => n.title === title)!.id;
  return { shim, env, db, repo, call, post, exportText, writes, idOf };
}

const errors = (body: any): any[] => (body.diagnostics ?? body.errors ?? []).filter((d: any) => d.severity === "error");
const codes = (body: any) => errors(body).map((d: any) => d.code);

describe("review of #121", () => {
  it("P1: text nobody vouches for never gains a personal claim (graph nodes, anchors and patch adds)", async () => {
    const h = await harness();
    const exported = await h.exportText();
    const ns = /namespace (\S+)/.exec(exported)![1];
    const doc = (header: string) => `egdl 1.0 graph profile=readable\nnamespace ${ns}\n${header}\nnode mine question "Mine"\n  claim personal\n`;
    const undeclared = await h.post("/interchange/imports", doc(""));
    expect(undeclared.status, JSON.stringify(undeclared.body).slice(0, 400)).toBe(201);
    const rows = h.shim.sqlite.prepare(`SELECT * FROM nodes WHERE proposal_id = ?`).all(undeclared.body.proposal.id) as any[];
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows[0])).not.toContain("personal");
    expect(undeclared.body.lossReport.map((l: any) => l.code)).toContain("claim_not_personal");

    const declared = await h.post("/interchange/imports", doc('generator human "Jerry"\n').replace("Mine", "Mine too"));
    expect(declared.status).toBe(201);
    const human = h.shim.sqlite.prepare(`SELECT * FROM nodes WHERE proposal_id = ?`).all(declared.body.proposal.id) as any[];
    expect(JSON.stringify(human[0])).toContain("personal");

    const snap = JSON.parse(await (await h.call("/interchange/snapshot?deterministic=1")).text());
    const patch = `egdl 1.0 patch profile=readable\nnamespace ${snap.namespace}\nbase ${snap.revision.seq} ${snap.revision.revisionId}\n\nop a: add node $x question "Patch mine"\n  claim personal\n`;
    const viaPatch = await h.post("/interchange/imports", patch);
    expect(viaPatch.status, JSON.stringify(viaPatch.body).slice(0, 400)).toBe(201);
    const patched = h.shim.sqlite.prepare(`SELECT * FROM nodes WHERE proposal_id = ?`).all(viaPatch.body.proposal.id) as any[];
    expect(JSON.stringify(patched[0])).not.toContain("personal");
    // `fmt` keeps what the author wrote
    const formatted = await formatEgdl(patch);
    expect(formatted.text).toContain("claim personal");
  });

  it("P1: a revisionless document may not reuse an existing source ID or cite an existing source without writing it", async () => {
    const h = await harness();
    const exported = await h.exportText();
    const ns = /namespace (\S+)/.exec(exported)![1];
    const source = (await h.repo.listSources())[0]!;
    const head = `egdl 1.0 graph profile=readable\nnamespace ${ns}\n\n`;
    const before = h.writes();
    const reused = `${head}source ${source.id} ${source.kind} ${source.origin} "renamed"\n  text "other text"\n`;
    const a = await h.post("/interchange/imports", reused);
    expect(a.status).toBe(422);
    const hit = errors(a.body).find((d: any) => d.code === "READABLE_BASE_REQUIRED");
    expect(hit?.location?.line, JSON.stringify(a.body).slice(0, 400)).toBe(4);
    const cited = `${head}node n1 question "New"\nanchor n1 ${source.id} lines 1-1 quote "x"\n`;
    const b = await h.post("/interchange/imports", cited);
    expect(b.status).toBe(422);
    expect(codes(b.body)).toContain("READABLE_BASE_REQUIRED");
    expect(codes((await h.post("/interchange/validate", cited)).body)).toContain("READABLE_BASE_REQUIRED");
    expect(h.writes()).toBe(before);
  });

  it("P1: a node and an edge written with the same ID keep separate temp IDs", async () => {
    const h = await harness();
    const exported = await h.exportText();
    const ns = /namespace (\S+)/.exec(exported)![1];
    const doc = `egdl 1.0 graph profile=readable\nnamespace ${ns}\n\nnode same question "A node"\nnode other hypothesis "Another"\nedge same same supports other\n`;
    const validated = await validateEgdl(doc, { readable: await readableContextFor({ db: h.db, workspaceId: "default", repo: h.repo, namespaces: new SqlNamespaceStore(h.db, "default"), limits: undefined as never }, { create: false }) });
    expect(validated.valid, JSON.stringify(validated.diagnostics).slice(0, 400)).toBe(true);
    const ops = (validated.lowered as any).operations.map((o: any) => o.op);
    const node = ops.find((o: any) => o.kind === "add_node" && o.node.title === "A node");
    const edge = ops.find((o: any) => o.kind === "add_edge");
    expect(node.nodeId).not.toBe(edge.edgeId);
    expect(edge.sourceId).toBe(node.nodeId);
    const created = await h.post("/interchange/imports", doc);
    expect(created.status, JSON.stringify(created.body).slice(0, 400)).toBe(201);
    expect(created.body.counts.operations).toBe(3);
  });

  it("P1: a rejected readable import initializes nothing, even in a workspace that has no history; an accepted one does", async () => {
    const h = await harness(false);
    const none = h.writes();
    const unknown = await h.post("/interchange/imports", `egdl 1.0 graph profile=readable\nnamespace 00000000-0000-4000-8000-000000000001\nrevision 100 missing\n\nnode a question "x"\n`);
    expect(unknown.status).toBe(422);
    expect(codes(unknown.body)).toContain("BASE_REVISION_UNKNOWN");
    expect(h.writes()).toBe(none);
    const edge = await h.post("/interchange/imports", `egdl 1.0 graph profile=readable\nnamespace 00000000-0000-4000-8000-000000000001\n\nedge e1 x supports y\n`);
    expect(edge.status).toBe(422);
    expect(h.writes()).toBe(none);
    const ok = await h.post("/interchange/imports", `egdl 1.0 graph profile=readable\nnamespace 00000000-0000-4000-8000-000000000001\n\nnode a question "first"\n`);
    expect(ok.status, JSON.stringify(ok.body).slice(0, 400)).toBe(201);
    expect(h.writes()).not.toBe(none);
  });

  it("P1: two read-only compilations of the same revisionless text against an unnamed workspace are the same artifact", async () => {
    const h = await harness();
    h.shim.sqlite.prepare(`UPDATE workspaces SET namespace = NULL`).run();
    const deps = { db: h.db, workspaceId: "default", repo: h.repo, namespaces: new SqlNamespaceStore(h.db, "default"), limits: undefined as never };
    const doc = `egdl 1.0 graph profile=readable\nnamespace 00000000-0000-4000-8000-000000000001\n\nnode a question "x"\n`;
    const first = await validateEgdl(doc, { readable: () => readableContextFor(deps, { create: false }) });
    const second = await validateEgdl(doc, { readable: () => readableContextFor(deps, { create: false }) });
    expect(first.valid, JSON.stringify(first.diagnostics).slice(0, 300)).toBe(true);
    expect(JSON.stringify(first.lowered)).toBe(JSON.stringify(second.lowered));
  });

  it("P1: possibleDuplicateOf pointing at a node removed since the base is REFERENCE_REMOVED_SINCE_BASE with zero writes", async () => {
    const h = await harness();
    const snap = JSON.parse(await (await h.call("/interchange/snapshot?deterministic=1")).text());
    const gone = await h.idOf("Cycle closer");
    const patch = `egdl 1.0 patch profile=readable\nnamespace ${snap.namespace}\nbase ${snap.revision.seq} ${snap.revision.revisionId}\n\nop a: add node $x evidence "Looks like the closer"\n  duplicate-of ${gone} reason "same claim"\n`;
    expect((await h.post("/interchange/validate?preview=1", patch)).body.valid).toBe(true);
    await h.repo.deleteNode(gone);
    const before = h.writes();
    const preview = await h.post("/interchange/validate?preview=1", patch);
    expect(preview.body.valid).toBe(false);
    const hit = errors(preview.body).find((d: any) => d.code === "REFERENCE_REMOVED_SINCE_BASE");
    expect(hit?.details?.role).toBe("add_node.possibleDuplicateOf");
    expect(hit?.location?.line).toBeGreaterThan(1);
    const created = await h.post("/interchange/imports", patch);
    expect(created.status).toBe(409); // §5.5: a removed reference without a preview digest is 409 with the code at the top level
    expect(created.body.code).toBe("REFERENCE_REMOVED_SINCE_BASE");
    expect(codes(created.body)).toContain("REFERENCE_REMOVED_SINCE_BASE");
    expect(h.writes()).toBe(before);
  });

  it("P1: an explicit empty `refs` is an edit and survives `fmt`", async () => {
    const h = await harness();
    const exported = await h.exportText();
    expect(exported).toMatch(/\n {2}refs [^\n]+/);
    const edited = exported.replace(/\n {2}refs [^\n]+/, "\n  refs");
    const formatted = await formatEgdl(edited);
    expect(formatted.text).toBe(edited);
    expect(formatted.text).toMatch(/\n {2}refs\n/);
    const preview = await h.post("/interchange/validate?preview=1", edited);
    expect(preview.body.preview.operations).toEqual({ update_node: 1 });
    // the exported text has no empty `refs` lines: nodes without references stay unprinted
    expect(exported).not.toMatch(/\n {2}refs\n/);
  });

  it("P1: the creation race is explained for a base equal to the head, never as a bare 500 (REMOVED / STALE / INTEGRITY)", async () => {
    const h = await harness();
    const snap = JSON.parse(await (await h.call("/interchange/snapshot?deterministic=1")).text());
    const [a, b] = snap.nodes.map((n: any) => n.id as string);
    const patch = `egdl 1.0 patch profile=readable\nnamespace ${snap.namespace}\nbase ${snap.revision.seq} ${snap.revision.revisionId}\n\nop link: add edge $x ${a} contradicts ${b}\n`;
    const second = new SqlGraphRepository(new D1SqlDatabase(h.shim.asD1Database()));
    h.shim.beforeBatch = async () => {
      h.shim.beforeBatch = undefined;
      await second.deleteNode(b);
    };
    const removed = await h.post("/interchange/imports", patch);
    expect(removed.status, JSON.stringify(removed.body).slice(0, 400)).toBe(409);
    expect(removed.body.code).toBe("REFERENCE_REMOVED_SINCE_BASE");
    expect(errors(removed.body).some((d: any) => d.code === "REFERENCE_REMOVED_SINCE_BASE")).toBe(true);

    const fresh = await harness();
    const snap2 = JSON.parse(await (await fresh.call("/interchange/snapshot?deterministic=1")).text());
    const [c, d] = snap2.nodes.map((n: any) => n.id as string);
    const patch2 = `egdl 1.0 patch profile=readable\nnamespace ${snap2.namespace}\nbase ${snap2.revision.seq} ${snap2.revision.revisionId}\n\nop link: add edge $x ${c} contradicts ${d}\n`;
    const other = new SqlGraphRepository(new D1SqlDatabase(fresh.shim.asD1Database()));
    fresh.shim.beforeBatch = async () => {
      fresh.shim.beforeBatch = undefined;
      await other.updateNode(snap2.nodes[3].id, { body: "head moves, references stay" });
      throw new Error("D1_ERROR: FOREIGN KEY constraint failed: SQLITE_CONSTRAINT");
    };
    const stale = await fresh.post("/interchange/imports", patch2);
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe("PREVIEW_STALE");

    const third = await harness();
    const snap3 = JSON.parse(await (await third.call("/interchange/snapshot?deterministic=1")).text());
    const [e, f] = snap3.nodes.map((n: any) => n.id as string);
    const patch3 = `egdl 1.0 patch profile=readable\nnamespace ${snap3.namespace}\nbase ${snap3.revision.seq} ${snap3.revision.revisionId}\n\nop link: add edge $x ${e} contradicts ${f}\n`;
    third.shim.beforeBatch = () => {
      third.shim.beforeBatch = undefined;
      throw new Error("D1_ERROR: FOREIGN KEY constraint failed: SQLITE_CONSTRAINT");
    };
    const integrity = await third.post("/interchange/imports", patch3);
    expect(integrity.status).toBe(500);
    expect(integrity.body.code).toBe("STORAGE_INTEGRITY_ERROR");
  });

  it("P2: `fmt` keeps a non-default format-version; the matrix lists the readable header shapes", async () => {
    const h = await harness();
    const exported = await h.exportText();
    const versioned = exported.replace("\nnamespace ", "\nformat-version 1.0.1\nnamespace ");
    const formatted = await formatEgdl(versioned);
    expect(formatted.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    expect(formatted.text).toContain("format-version 1.0.1");
    const fields = (await import("node:fs")).readFileSync("docs/egdl/fields.md", "utf8");
    expect(fields).toMatch(/revision int id/);
  });

  it("round 2: a fresh workspace stays untouched by every kind of rejected readable import (version, node type, patch with a source)", async () => {
    const h = await harness(false);
    const none = h.writes();
    const ns = "00000000-0000-4000-8000-000000000001";
    const attempts: Array<[string, string]> = [
      ["unsupported format version", `egdl 1.0 graph profile=readable\nformat-version 9.0\nnamespace ${ns}\n\nnode a question "x"\n`],
      ["invalid node type", `egdl 1.0 graph profile=readable\nnamespace ${ns}\n\nnode a banana "x"\n`],
      ["patch with a source that edits an unknown node on an unknown base", `egdl 1.0 patch profile=readable\nnamespace ${ns}\nbase 5 nope\n\nsource s1 text external "n.txt"\n  text "hello"\n\nop a: update node ghost set confidence 0.5\n`],
      ["duplicate ids", `egdl 1.0 graph profile=readable\nnamespace ${ns}\n\nnode a question "x"\nnode a question "y"\n`],
    ];
    for (const [name, text] of attempts) {
      const res = await h.post("/interchange/imports", text);
      expect(res.status, name + " " + JSON.stringify(res.body).slice(0, 300)).toBeGreaterThanOrEqual(400);
      expect(h.writes(), name).toBe(none);
    }
  });

  it("round 2: a workspace with accepted nodes but no revision history still knows its live IDs; a preview of an unknown revision is invalid", async () => {
    const h = await harness();
    // simulate a migrated workspace: nodes exist, the revision history does not
    h.shim.sqlite.exec("PRAGMA foreign_keys = OFF");
    for (const t of ["graph_revision_changes", "graph_cursors", "graph_revisions"]) h.shim.sqlite.prepare(`DELETE FROM ${t}`).run();
    h.shim.sqlite.exec("PRAGMA foreign_keys = ON");
    const live = (await h.repo.getGraph()).nodes[0]!;
    const ns = "00000000-0000-4000-8000-000000000001";
    const before = h.writes();
    const reuse = await h.post("/interchange/imports", `egdl 1.0 graph profile=readable\nnamespace ${ns}\n\nnode ${live.id} question "reused"\n`);
    expect(reuse.status).toBe(422);
    expect(codes(reuse.body)).toContain("READABLE_BASE_REQUIRED");
    expect(h.writes()).toBe(before);
    const fresh = await harness(false);
    for (const path of ["/interchange/validate", "/interchange/validate?preview=1"]) {
      const unknown = await fresh.post(path, `egdl 1.0 graph profile=readable\nnamespace ${ns}\nrevision 100 missing\n\nnode a question "x"\n`);
      expect(unknown.body.valid, path).toBe(false);
      expect(codes(unknown.body), path).toContain("BASE_REVISION_UNKNOWN");
    }
  });

  it("round 2: a removal between the importer's preflight and the proposal's admission is 409 with located diagnostics and the refreshed preview", async () => {
    const h = await harness();
    const snap = JSON.parse(await (await h.call("/interchange/snapshot?deterministic=1")).text());
    const [a, b] = snap.nodes.map((n: any) => n.id as string);
    const patch = `egdl 1.0 patch profile=readable\nnamespace ${snap.namespace}\nbase ${snap.revision.seq} ${snap.revision.revisionId}\n\nop link: add edge $x ${a} contradicts ${b}\n`;
    const second = new SqlGraphRepository(new D1SqlDatabase(h.shim.asD1Database()));
    // the app builds its repository per request: remove the node after the importer's own check, right before #6 admits the proposal
    const original = SqlGraphRepository.prototype.createPatchProposalCore;
    SqlGraphRepository.prototype.createPatchProposalCore = async function (this: SqlGraphRepository, ...args: Parameters<typeof original>) {
      SqlGraphRepository.prototype.createPatchProposalCore = original;
      await second.deleteNode(b);
      return original.apply(this, args);
    };
    try {
      const before = h.writes();
      const res = await h.post("/interchange/imports", patch);
      expect(res.status, JSON.stringify(res.body).slice(0, 400)).toBe(409);
      expect(res.body.code).toBe("REFERENCE_REMOVED_SINCE_BASE");
      expect(res.body.preview).toBeDefined();
      expect(errors(res.body).find((d: any) => d.code === "REFERENCE_REMOVED_SINCE_BASE")?.location?.line).toBeGreaterThan(1);
      expect(res.body.preview.valid).toBe(false);
      void before;
    } finally {
      SqlGraphRepository.prototype.createPatchProposalCore = original;
    }
  });

  it("round 2 (P2): an undeclared readable patch reports the personal-claim downgrade in its loss report", async () => {
    const h = await harness();
    const snap = JSON.parse(await (await h.call("/interchange/snapshot?deterministic=1")).text());
    const patch = `egdl 1.0 patch profile=readable\nnamespace ${snap.namespace}\nbase ${snap.revision.seq} ${snap.revision.revisionId}\n\nop a: add node $x question "Patch mine"\n  claim personal\n`;
    const preview = await h.post("/interchange/validate?preview=1", patch);
    expect(preview.body.lossReport.map((l: any) => l.code)).toContain("claim_not_personal");
    const created = await h.post("/interchange/imports", patch);
    expect(created.status).toBe(201);
    expect(created.body.lossReport.map((l: any) => l.code)).toContain("claim_not_personal");
  });

  it("round 3: a #16-valid document that #6 admission refuses (blank title, self-edge) initializes nothing, in graph and patch form", async () => {
    const h = await harness(false);
    const none = h.writes();
    const ns = "00000000-0000-4000-8000-000000000001";
    const attempts: Array<[string, string]> = [
      ["blank title (graph)", `egdl 1.0 graph profile=readable\nnamespace ${ns}\n\nnode n question "   "\n`],
      ["self edge (graph)", `egdl 1.0 graph profile=readable\nnamespace ${ns}\n\nnode n question "New"\nedge e n supports n\n`],
      ["blank title (patch)", `egdl 1.0 patch profile=readable\nnamespace ${ns}\nbase 0 unknown\n\nop a: add node $x question "   "\n`],
      ["self edge (patch)", `egdl 1.0 patch profile=readable\nnamespace ${ns}\nbase 0 unknown\n\nop a: add node $x question "New"\nop b: add edge $e $x supports $x after a\n`],
      ["blank title (full patch)", `egdl 1.0 patch profile=full\nformat-version 1.0\nnamespace ${ns}\ngenerator explorer "0.1.0" schema-level "0007"\nbase 0 unknown\nfeatures\nrequires\n\nop a: add node $x question "   "\n`],
    ];
    for (const [name, text] of attempts) {
      const preview = await h.post("/interchange/validate", text);
      expect(preview.status, name).toBeLessThan(500);
      const res = await h.post("/interchange/imports", text);
      expect(res.status, name + " " + JSON.stringify(res.body).slice(0, 300)).toBe(422);
      expect(h.writes(), name).toBe(none);
    }
    // the same documents are accepted once they are valid, and then the workspace is initialized
    const ok = await h.post("/interchange/imports", `egdl 1.0 graph profile=readable\nnamespace ${ns}\n\nnode n question "New"\n`);
    expect(ok.status, JSON.stringify(ok.body).slice(0, 300)).toBe(201);
    expect(h.writes()).not.toBe(none);
  });

  it("round 3b: a rejected patch never mints the namespace of a workspace that has history but no namespace", async () => {
    const h = await harness();
    const ns = "00000000-0000-4000-8000-000000000002";
    const id = await h.idOf("Cycle closer");
    const hasNamespace = () => (h.shim.sqlite.prepare(`SELECT COUNT(*) AS n FROM workspaces`).get() as { n: number }).n;
    expect(hasNamespace()).toBe(0);
    const before = h.writes();
    const attempts: Array<[string, string, string]> = [
      ["unknown base", `egdl 1.0 patch profile=readable\nnamespace ${ns}\nbase 5 unknown\n\nop a: update node ${id} set confidence 0.5\n`, "BASE_REVISION_UNKNOWN"],
      ["blank title (readable patch)", `egdl 1.0 patch profile=readable\nnamespace ${ns}\nbase 0 unknown\n\nop a: add node $x question "   "\n`, "INVALID_PATCH"],
      ["self edge (readable patch)", `egdl 1.0 patch profile=readable\nnamespace ${ns}\nbase 0 unknown\n\nop a: add node $x question "New"\nop b: add edge $e $x supports $x after a\n`, "INVALID_PATCH"],
      ["blank title (full patch)", `egdl 1.0 patch profile=full\nformat-version 1.0\nnamespace ${ns}\ngenerator explorer "0.1.0" schema-level "0007"\nbase 0 unknown\nfeatures\nrequires\n\nop a: add node $x question "   "\n`, "INVALID_PATCH"],
    ];
    for (const [name, text, code] of attempts) {
      const res = await h.post("/interchange/imports", text);
      expect(res.status, name + " " + JSON.stringify(res.body).slice(0, 300)).toBe(422);
      expect(JSON.stringify(res.body), name).toContain(code);
      expect(hasNamespace(), name).toBe(0);
      expect(h.writes(), name).toBe(before);
    }
    // a JSON patch with the same problem is held to the same rule
    const json = await h.call("/interchange/imports", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ kind: "patch", formatVersion: "1.0", namespace: ns, base: { seq: 5, revisionId: "nope" }, operations: [] }) });
    expect(json.status).toBeGreaterThanOrEqual(400);
    expect(hasNamespace()).toBe(0);
    // an accepted import still mints it
    const ok = await h.post("/interchange/imports", `egdl 1.0 patch profile=readable\nnamespace ${ns}\nbase 0 unknown\n\nop a: add node $x question "Fine"\n`);
    expect(ok.status, JSON.stringify(ok.body).slice(0, 300)).toBe(201);
    expect(hasNamespace()).toBe(1);
  });
});
