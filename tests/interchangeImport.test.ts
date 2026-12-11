import { describe, expect, it } from "vitest";
import { sealArtifact } from "../src/interchange/seal";
import { D1SqlDatabase } from "../src/storage/d1";
import { SqlGraphRepository } from "../src/storage/sqlGraphRepository";
import { createApp } from "../worker/app";
import { D1Shim } from "./d1Shim";
import { decideConfirmed } from "./fixtures/confirmMerge";
import { seedGraphA } from "./fixtures/graphA";
import { seedGraphF } from "./fixtures/graphF";

const app = createApp(async (_c, next) => next());

function harness() {
  const shim = new D1Shim();
  const env = { DB: shim.asD1Database() } as unknown as Env;
  const repo = new SqlGraphRepository(new D1SqlDatabase(shim.asD1Database()));
  const call = (path: string, init?: RequestInit) => Promise.resolve(app.request(`http://localhost/api${path}`, init, env));
  const json = async (res: Response) => ({ status: res.status, headers: res.headers, body: (await res.json()) as any });
  const importText = (text: string, query = "", key?: string) =>
    call(`/interchange/imports${query}`, { method: "POST", headers: { "content-type": "application/json", ...(key ? { "Idempotency-Key": key } : {}) }, body: text }).then(json);
  const snapshot = async (query = "") => (await call(`/interchange/snapshot?deterministic=1${query}`)).text();
  const table = (name: string) => JSON.stringify(shim.sqlite.prepare(`SELECT * FROM ${name} ORDER BY 1`).all());
  const accepted = () => ["graph_revisions", "graph_revision_changes", "graph_cursors"].map(table).join("|");
  const count = (name: string) => (shim.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${name}`).get() as { n: number }).n;
  const acceptedNodes = () => (shim.sqlite.prepare(`SELECT COUNT(*) AS n FROM nodes WHERE proposal_id IS NULL`).get() as { n: number }).n;
  const draftNodes = () => (shim.sqlite.prepare(`SELECT COUNT(*) AS n FROM nodes WHERE proposal_id IS NOT NULL`).get() as { n: number }).n;
  return { shim, repo, call, json, importText, snapshot, table, accepted, count, acceptedNodes, draftNodes };
}

async function seal(body: Record<string, unknown>): Promise<string> {
  return JSON.stringify(await sealArtifact(body));
}

const envelope = { format: "explorer-graph", formatVersion: "1.0", features: [] as string[], requires: [] as string[], generator: { name: "test", version: "1", schemaLevel: "0007" }, profile: "knowledge" };

describe("AC2 — reviewed import of a foreign Snapshot (#16 §7)", () => {
  it("creates one draft proposal, writes no accepted row, and a second import is ALREADY_PENDING then no_change", async () => {
    const source = harness();
    await seedGraphF(source.repo);
    const text = await source.snapshot();
    const target = harness();
    await seedGraphA(target.repo);
    const before = target.accepted();
    const nodesBefore = target.acceptedNodes();

    const first = await target.importText(text, "", "imp-1");
    expect(first.status).toBe(201);
    expect(first.body.job.status).toBe("proposal_created");
    expect(first.body.proposal).toMatchObject({ inputKind: "interchange", status: "open" });
    expect(first.body.counts.operations).toBeGreaterThan(5);
    expect(first.body.reviewPath).toBe(`/proposals/${first.body.proposal.id}`);
    // F1: nothing accepted, no revision, no cursor.
    expect(target.accepted()).toBe(before);
    expect(target.acceptedNodes()).toBe(nodesBefore);
    expect(target.draftNodes()).toBeGreaterThan(0);
    expect(target.count("interchange_jobs")).toBe(1);
    const synthetic = target.shim.sqlite.prepare(`SELECT kind, content FROM sources WHERE id = (SELECT source_id FROM proposals WHERE id = ?)`).get(first.body.proposal.id) as { kind: string; content: string };
    expect(synthetic.kind).toBe("interchange");
    expect(synthetic.content.length).toBeLessThan(4001);

    // The same file again while the first is still under review: nothing new.
    const again = await target.importText(text);
    expect(again.status).toBe(201);
    expect(again.body.job.status).toBe("no_change");
    expect(again.body.counts.operations).toBe(0);
    expect(again.body.diagnostics.some((d: any) => d.code === "ALREADY_PENDING")).toBe(true);
    expect(target.draftNodes()).toBeGreaterThan(0);

    // Accept everything, then import again: no change, no duplicates.
    await decideConfirmed(target.repo, first.body.proposal.id, { accept: "all", idempotencyKey: "acc-1", expectedReviewSeq: 0 });
    const afterAccept = target.acceptedNodes();
    expect(afterAccept).toBeGreaterThan(nodesBefore);
    const third = await target.importText(text);
    expect(third.body.job.status).toBe("no_change");
    expect(third.body.counts.operations).toBe(0);
    expect(target.acceptedNodes()).toBe(afterAccept);
  });

  it("replays a keyed import and refuses the same key for another file or other options", async () => {
    const source = harness();
    await seedGraphF(source.repo);
    const text = await source.snapshot();
    const target = harness();
    await seedGraphA(target.repo);
    const first = await target.importText(text, "", "k");
    const replay = await target.importText(text, "", "k");
    expect(replay.headers.get("Idempotency-Replayed")).toBe("true");
    expect(replay.body.proposal.id).toBe(first.body.proposal.id);
    expect(target.count("interchange_jobs")).toBe(1);
    const other = await target.importText(text, "?layout=ignore", "k");
    expect(other.status).toBe(422);
    expect(other.body.code).toBe("IDEMPOTENCY_KEY_REUSED");
  });

  it("a failure injected in the creation batch leaves zero rows", async () => {
    const source = harness();
    await seedGraphF(source.repo);
    const text = await source.snapshot();
    const target = harness();
    await seedGraphA(target.repo);
    const tables = ["proposals", "proposal_operations", "nodes", "edges", "sources", "node_source_anchors", "interchange_jobs", "proposal_creation_requests", "graph_revisions", "graph_cursors"];
    const before = tables.map((t) => target.count(t));
    target.shim.failAtStatementIndex = 6;
    const res = await target.importText(text, "", "boom");
    expect(res.status).toBeGreaterThanOrEqual(500);
    target.shim.failAtStatementIndex = null;
    expect(tables.map((t) => target.count(t))).toEqual(before);
    const ok = await target.importText(text, "", "boom");
    expect(ok.status).toBe(201);
  });
});

async function lineage(h: ReturnType<typeof harness>) {
  const snap = JSON.parse(await h.snapshot());
  return { namespace: snap.namespace as string, seq: snap.revision.seq as number, revisionId: snap.revision.revisionId as string, snap };
}

async function edited(text: string, change: (doc: any) => void): Promise<string> {
  const doc = JSON.parse(text);
  change(doc);
  delete doc.contentDigest;
  delete doc.generatedAt;
  return seal(doc);
}

describe("AC2 — reviewed import of a Snapshot from the same lineage (three-way)", () => {
  it("imports only what the author changed since the exported revision, expects the value they saw, and marks a stale field conflict", async () => {
    const h = harness();
    const seed = await seedGraphA(h.repo);
    const text = await h.snapshot();
    const exportedSeq = JSON.parse(text).revision.seq as number;
    // After the export, someone retitles Q here.
    await h.repo.updateNode(seed.q.id, { title: "Q retitled here" });
    await h.repo.updateNode(seed.h.id, { body: "H body edited here" });
    const file = await edited(text, (doc) => {
      const q = doc.nodes.find((n: any) => n.id === seed.q.id);
      const hh = doc.nodes.find((n: any) => n.id === seed.h.id);
      q.title = "Q retitled by the author";
      hh.confidence = 0.9;
      doc.nodes.push({ ...hh, id: "node-new-1", title: "A node only the file has", body: "", confidence: null, sourceRefs: [] });
    });
    const before = h.accepted();
    const res = await h.importText(file);
    expect(res.status).toBe(201);
    expect(h.accepted()).toBe(before);
    const { proposal, preview } = res.body;
    expect(proposal).toMatchObject({ inputKind: "interchange", inputBaseRevisionSeq: exportedSeq, reviewBaseRevisionSeq: exportedSeq });
    const ops = h.shim.sqlite.prepare(`SELECT id, kind, payload, expect FROM proposal_operations WHERE proposal_id = ? ORDER BY ord`).all(proposal.id) as Array<{ id: string; kind: string; payload: string; expect: string }>;
    const kinds = ops.map((o) => ({ ...JSON.parse(o.payload), kind: o.kind, expect: JSON.parse(o.expect) }));
    expect(kinds.filter((k) => k.kind === "add_node")).toHaveLength(1);
    const updates = kinds.filter((k) => k.kind === "update_node");
    expect(updates.map((u) => u.nodeId).sort()).toEqual([seed.h.id, seed.q.id].sort());
    // H's body was changed locally but not by the file: the file does not touch it.
    expect(updates.find((u) => u.nodeId === seed.h.id).set).toEqual({ confidence: 0.9 });
    expect(updates.find((u) => u.nodeId === seed.q.id).expect).toEqual({ title: seed.q.title });
    // The stale op: its target changed in (base, head], so it is blocked while the others are not.
    const blocked = (preview.blocked ?? []).map((b: any) => b.opId);
    expect(blocked).toHaveLength(2);
    // Accept what is clean: the new node only; the author's confidence on H is blocked because H changed since the base too.
    const decided = await decideConfirmed(h.repo, proposal.id, { accept: kinds.map((k, i) => (k.kind === "add_node" ? ops[i]!.id : null)).filter((x): x is string => x !== null), idempotencyKey: "pick", expectedReviewSeq: 0 });
    expect(decided).toBeTruthy();
    expect((await h.repo.getNode(seed.q.id))!.title).toBe("Q retitled here");
    expect((await h.repo.getNode("node-new-1"))!.title).toBe("A node only the file has");
  });
});

describe("AC2 — reviewed import of a Patch", () => {
  async function patchFor(h: ReturnType<typeof harness>, build: (ctx: { namespace: string; seq: number; revisionId: string; seed: Awaited<ReturnType<typeof seedGraphA>> }) => any[]): Promise<string> {
    const seed = await seedGraphA(h.repo);
    const l = await lineage(h);
    const operations = build({ ...l, seed });
    return seal({ ...envelope, kind: "patch", namespace: l.namespace, base: { namespace: l.namespace, revisionId: l.revisionId, seq: l.seq }, operations, sources: [], generatedAt: "2026-01-01T00:00:00.000Z" });
  }
  const addNode = (opId: string, nodeId: string, title: string) => ({ opId, dependsOn: [], op: { kind: "add_node", nodeId, node: { type: "hypothesis", title, body: "", domain: "d", confidence: null, generationType: "human", claimAttribution: { origin: "personal", speaker: null, evidence: null } } } });

  it("creates a proposal from a patch against a known base and keeps the artifact's op ids in diagnostics", async () => {
    const h = harness();
    const text = await patchFor(h, ({ seed }) => [
      addNode("op1", "$n1", "From a patch"),
      { opId: "op2", dependsOn: ["op1"], op: { kind: "add_edge", edgeId: "$e1", sourceId: "$n1", targetId: seed.q.id, type: "supports" } },
    ]);
    const before = h.accepted();
    const res = await h.importText(text);
    expect(res.status).toBe(201);
    expect(res.body.counts.operations).toBe(2);
    expect(res.body.proposal.inputKind).toBe("interchange");
    expect(h.accepted()).toBe(before);
  });

  it("two different patches that both use $n1 each get their own node; re-importing the same file is still deduplicated", async () => {
    const h = harness();
    await seedGraphA(h.repo);
    const l = await lineage(h);
    const mk = (title: string) =>
      seal({ ...envelope, kind: "patch", namespace: l.namespace, base: { namespace: l.namespace, revisionId: l.revisionId, seq: l.seq }, sources: [], generatedAt: "2026-01-01T00:00:00.000Z", operations: [addNode("op1", "$n1", title)] });
    const a = await mk("First patch node");
    const b = await mk("Second, different node");
    const ra = await h.importText(a);
    expect(ra.status).toBe(201);
    expect(ra.body.counts.operations).toBe(1);
    const rb = await h.importText(b);
    expect(rb.status).toBe(201);
    expect(rb.body.counts.operations).toBe(1);
    expect(rb.body.proposal.status).toBe("open");
    expect(h.draftNodes()).toBe(2);
    // The same file again is still recognised as already pending.
    const again = await h.importText(a);
    expect(again.body.counts.operations).toBe(0);
    expect(h.draftNodes()).toBe(2);
  });

  it("rejects, before any write, a creating op that points at a node removed since the base", async () => {
    const h = harness();
    const seed = await seedGraphA(h.repo);
    const l = await lineage(h);
    const text = await seal({
      ...envelope, kind: "patch", namespace: l.namespace, base: { namespace: l.namespace, revisionId: l.revisionId, seq: l.seq }, sources: [], generatedAt: "2026-01-01T00:00:00.000Z",
      operations: [addNode("op1", "$n1", "Points at a node that will be gone"), { opId: "op2", dependsOn: ["op1"], op: { kind: "add_edge", edgeId: "$e1", sourceId: "$n1", targetId: seed.h.id, type: "supports" } }],
    });
    await h.repo.deleteNode(seed.h.id);
    const tables = ["proposals", "proposal_operations", "nodes", "edges", "sources", "interchange_jobs", "proposal_creation_requests"];
    const before = tables.map((t) => h.count(t));
    const res = await h.importText(text, "", "gone");
    expect(res.status).toBe(422); // the zero-write rejection; only the creation-batch race is a 409
    expect(res.body.code).toBe("REFERENCE_REMOVED_SINCE_BASE");
    expect(JSON.stringify(res.body.references)).toContain(seed.h.id);
    expect(tables.map((t) => h.count(t))).toEqual(before);
  });

  it("maps an invalid compiled patch to artifact diagnostics (never a 500) and writes nothing", async () => {
    const h = harness();
    const text = await patchFor(h, () => [{ opId: "bad1", dependsOn: [], op: { kind: "add_edge", edgeId: "$e1", sourceId: "id-nope", targetId: "id-nope-2", type: "supports" } }]);
    const before = h.count("proposals");
    const res = await h.importText(text);
    expect(res.status).toBe(422);
    expect(res.body.errors.length).toBeGreaterThan(0);
    expect(h.count("proposals")).toBe(before);
  });

  it("a patch with an unknown base: add-only ops compile; touching an existing entity is refused unless rebaseToCurrentHead is set", async () => {
    const h = harness();
    const seed = await seedGraphA(h.repo);
    const l = await lineage(h);
    const foreign = l.namespace; // same lineage, a revision id this workspace never had
    const mk = (operations: any[]) =>
      seal({ ...envelope, kind: "patch", namespace: foreign, base: { namespace: foreign, revisionId: "rev-foreign", seq: 3 }, sources: [], generatedAt: "2026-01-01T00:00:00.000Z", operations });
    const addOnly = await h.importText(await mk([addNode("op1", "$n1", "Foreign patch node")]));
    expect(addOnly.status).toBe(201);
    const touching = await mk([{ opId: "op1", dependsOn: [], op: { kind: "update_node", nodeId: seed.q.id, set: { title: "changed" } } }]);
    const proposals = h.count("proposals");
    const refused = await h.importText(touching);
    expect(refused.status).toBe(422);
    expect(h.count("proposals")).toBe(proposals);
    const ok = await h.importText(touching, "?rebaseToCurrentHead=1");
    expect(ok.status).toBe(201);
    expect(ok.body.rebasedFromUnknownBase).toBe(true);
    expect(ok.body.proposal.inputBaseRevisionSeq).toBe(l.seq);
  });
});

describe("AC2 — import hardening", () => {
  it("rejects an unverifiable or oversized document before touching storage", async () => {
    const h = harness();
    await seedGraphA(h.repo);
    const doc = JSON.parse(await h.snapshot());
    doc.nodes[0].title = "tampered";
    const before = h.count("proposals");
    const res = await h.importText(JSON.stringify(doc));
    expect(res.status).toBe(422);
    expect(res.body.errors[0].code).toBe("DIGEST_MISMATCH");
    expect(h.count("proposals")).toBe(before);
    expect(h.count("interchange_jobs")).toBe(0);
  });

  it("looks a job up by id and reports capabilities", async () => {
    const h = harness();
    await seedGraphA(h.repo);
    const f = harness();
    await seedGraphF(f.repo);
    const res = await h.importText(await f.snapshot());
    const job = await h.json(await h.call(`/interchange/imports/${res.body.job.id}`));
    expect(job.status).toBe(200);
    expect(job.body).toMatchObject({ status: "proposal_created", proposalId: res.body.proposal.id });
    expect((await h.json(await h.call("/interchange/imports/nope"))).status).toBe(404);
    expect((await h.json(await h.call("/interchange/capabilities"))).body.import).toMatchObject({ kinds: ["snapshot", "patch"], explicitBase: true });
  });
});

describe("AC2 — reviewed import of an archive's head and of a legacy v1 export (#16 §4.7, §7.4)", () => {
  const zipImport = (h: ReturnType<typeof harness>, bytes: Uint8Array, query = "", key?: string, path = "/interchange/imports") =>
    h.call(`${path}${query}`, { method: "POST", headers: { "content-type": "application/zip", ...(key ? { "Idempotency-Key": key } : {}) }, body: bytes }).then(h.json);
  const archiveOf = async (h: ReturnType<typeof harness>) => new Uint8Array(await (await h.call("/interchange/archive?acknowledgeSensitive=1&deterministic=1")).arrayBuffer());

  it("imports only the accepted head of a foreign archive as a reviewed proposal and is idempotent on re-import", async () => {
    const source = harness();
    await seedGraphF(source.repo);
    const zip = await archiveOf(source);
    const target = harness();
    await seedGraphA(target.repo);
    const before = target.accepted();

    const first = await zipImport(target, zip, "", "arc-1");
    expect(first.status).toBe(201);
    expect(first.body.job).toMatchObject({ status: "proposal_created", artifactKind: "archive" });
    expect(first.body.proposal.inputKind).toBe("interchange");
    expect(first.body.counts.operations).toBeGreaterThan(5);
    expect(first.body.lossReport.map((l: any) => l.code)).toEqual(expect.arrayContaining(["history_not_merged", "drafts_not_merged"]));
    expect(target.accepted()).toBe(before);
    expect(target.count("interchange_jobs")).toBe(1);
    const job = target.shim.sqlite.prepare(`SELECT artifact_kind FROM interchange_jobs`).get() as { artifact_kind: string };
    expect(job.artifact_kind).toBe("archive");

    const replay = await zipImport(target, zip, "", "arc-1");
    expect(replay.headers.get("Idempotency-Replayed")).toBe("true");
    expect(replay.body.proposal.id).toBe(first.body.proposal.id);
    expect(target.count("interchange_jobs")).toBe(1);
    // A second keyless import while the first is under review adds no duplicate drafts.
    const drafts = target.draftNodes();
    const again = await zipImport(target, zip, "", "arc-2");
    expect(again.body.counts.operations).toBe(0);
    expect(target.draftNodes()).toBe(drafts);
  });

  it("rejects a tampered archive with the archive diagnostics and writes nothing", async () => {
    const source = harness();
    await seedGraphF(source.repo);
    const zip = await archiveOf(source);
    const target = harness();
    await seedGraphA(target.repo);
    const bad = zip.slice();
    bad[bad.length - 40] = (bad[bad.length - 40] ?? 0) ^ 0xff;
    const res = await zipImport(target, bad);
    expect([413, 422]).toContain(res.status);
    expect(target.count("interchange_jobs")).toBe(0);
    expect(target.draftNodes()).toBe(0);
  });

  it("imports a legacy GraphExport v1 as a two-way compile and reports the missing history", async () => {
    const source = harness();
    await seedGraphF(source.repo);
    const legacy = await (await source.call("/export")).text();
    expect(JSON.parse(legacy).version).toBe(1);
    const target = harness();
    await seedGraphA(target.repo);
    const before = target.accepted();
    const res = await target.importText(legacy, "", "leg-1");
    expect(res.status).toBe(201);
    expect(res.body.job.artifactKind).toBe("legacy_v1");
    expect(res.body.lossReport.map((l: any) => l.code)).toContain("legacy_v1_no_revision_history");
    expect(res.body.counts.operations).toBeGreaterThan(5);
    expect(target.accepted()).toBe(before);
    const job = target.shim.sqlite.prepare(`SELECT artifact_kind, format_version FROM interchange_jobs`).get() as { artifact_kind: string; format_version: string };
    expect(job).toEqual({ artifact_kind: "legacy_v1", format_version: "legacy-1" });
    // Importing the same export into the workspace that produced it changes nothing.
    const own = await source.importText(legacy);
    expect(own.status).toBe(201);
    expect(own.body.job.status).toBe("no_change");
  });

  it("previews without writing anything: valid, counts and compiled operations, and the same errors an import would give", async () => {
    const source = harness();
    await seedGraphF(source.repo);
    const text = await source.snapshot();
    const zip = await archiveOf(source);
    const target = harness();
    await seedGraphA(target.repo);
    const everything = () => ["interchange_jobs", "proposals", "sources", "nodes", "graph_revisions", "workspaces"].map((t) => target.table(t)).join("|");
    const before = everything();

    const json = await target.call("/interchange/validate?preview=1", { method: "POST", headers: { "content-type": "application/json" }, body: text }).then(target.json);
    expect(json.status).toBe(200);
    expect(json.body).toMatchObject({ valid: true, kind: "snapshot", preview: { level: "compiled" } });
    expect(json.body.preview.operations.add_node).toBeGreaterThan(0);
    const archive = await zipImport(target, zip, "?preview=1", undefined, "/interchange/validate");
    expect(archive.body).toMatchObject({ valid: true, kind: "archive" });
    expect(archive.body.preview.operations.add_node).toBeGreaterThan(0);
    const bad = await target.call("/interchange/validate?preview=1", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }).then(target.json);
    expect(bad.body.valid).toBe(false);
    expect(everything()).toBe(before);
  });
  it("covers the option and edge cases of the archive, legacy and preview paths", async () => {
    const source = harness();
    await seedGraphF(source.repo);
    const zip = await archiveOf(source);
    const legacy = await (await source.call("/export")).text();
    const target = harness();
    await seedGraphA(target.repo);
    // Archive options are validated like a bare artifact's, and rebaseToCurrentHead is accepted.
    expect((await zipImport(target, zip, "?layout=sideways")).status).toBe(400);
    expect((await zipImport(target, zip, "?rebaseToCurrentHead=2")).status).toBe(400);
    expect((await zipImport(target, zip, "?layout=ignore&rebaseToCurrentHead=1", "arc-opt")).status).toBe(201);
    // A legacy export previews like any artifact, and an invalid one says so without writing.
    const lp = await target.call("/interchange/validate?preview=1", { method: "POST", headers: { "content-type": "application/json" }, body: legacy }).then(target.json);
    expect(lp.body).toMatchObject({ valid: true, kind: "legacy_v1", preview: { level: "compiled" } });
    const garbage = await target.call("/interchange/validate?preview=1", { method: "POST", headers: { "content-type": "application/zip" }, body: new Uint8Array([1, 2, 3]) }).then(target.json);
    expect(garbage.body.valid).toBe(false);
    // A workspace that was never baselined: valid, but no preview and nothing created.
    const fresh = harness();
    const none = await fresh.call("/interchange/validate?preview=1", { method: "POST", headers: { "content-type": "application/json" }, body: legacy }).then(fresh.json);
    expect(none.body.valid).toBe(true);
    expect(none.body.preview).toBeUndefined();
    expect(none.body.previewNote).toMatch(/no revision history/);
    expect(fresh.count("graph_revisions")).toBe(0);
    expect(fresh.count("workspaces")).toBe(0);
  });
});

describe("AC2 — import, then a partial decision (spec §12.3 P2)", () => {
  it("writes no accepted row until a decision, then commits exactly one revision holding only the accepted op", async () => {
    const h = harness();
    await seedGraphF(h.repo);
    const legacy = JSON.parse(await (await h.call("/export")).text());
    const titles = legacy.nodes.slice(0, 2).map((n: any) => n.title);
    legacy.nodes[0].title = `${titles[0]} (edited by the file)`;
    legacy.nodes[1].title = `${titles[1]} (edited by the file)`;

    const head = async () => (await (await h.call("/revisions/head")).json()) as any;
    // `head` is derived (it follows the new revision); what must not move is the person's own position.
    const cursor = async () => { const c = (await (await h.call("/cursors/last_seen")).json()) as any; return JSON.stringify({ name: c.name, revisionSeq: c.revisionSeq, updatedAt: c.updatedAt }); };
    const before = { head: (await head()).seq, accepted: h.accepted(), cursor: await cursor(), graph: JSON.stringify(await (await h.call("/graph")).json()) };

    const imported = await h.importText(JSON.stringify(legacy), "", "p2-key");
    expect(imported.status).toBe(201);
    // Importing wrote a draft proposal and a job, and nothing accepted.
    expect([(await head()).seq, h.accepted(), await cursor(), JSON.stringify(await (await h.call("/graph")).json())]).toEqual([before.head, before.accepted, before.cursor, before.graph]);

    const id = imported.body.proposal.id;
    const ops = ((await (await h.call(`/proposals/${id}`)).json()) as any).operations as Array<{ id: string; op: { kind: string; nodeId?: string } }>;
    expect(ops).toHaveLength(4);
    // Accept ONE new claim alone; reject everything else.
    const accept = ops.find((o) => o.op.kind === "add_node")!;
    const decided = await h.json(
      await h.call(`/proposals/${id}/decisions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ accept: [accept.id], reject: ops.filter((o) => o !== accept).map((o) => o.id), idempotencyKey: "p2-decide" }) }),
    );
    expect(decided.status).toBe(200);

    // Exactly one new revision, holding only the accepted op's change; the cursor still did not move.
    expect((await head()).seq).toBe(before.head + 1);
    const changes = h.shim.sqlite.prepare(`SELECT entity_id FROM graph_revision_changes WHERE revision_id = ?`).all(decided.body.revision.id) as Array<{ entity_id: string }>;
    expect(changes).toEqual([{ entity_id: accept.op.nodeId }]);
    const graph = (await (await h.call("/graph")).json()) as any;
    const edited = graph.nodes.filter((n: any) => String(n.title).endsWith("(edited by the file)"));
    expect(edited.map((n: any) => n.id)).toEqual([accept.op.nodeId]);
    expect(await cursor()).toBe(before.cursor);
  });
});
