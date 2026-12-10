import { describe, expect, it } from "vitest";
import { UnprocessableError } from "../src/domain/repository";
import { SqlGraphRepository } from "../src/storage/sqlGraphRepository";
import { buildInputBPatch, seedGraphA } from "./fixtures/graphA";
import { NodeSqliteDatabase } from "./nodeSqlite";
import { mergeConfirmed } from "./fixtures/confirmMerge";

describe("I10: proposed is a pure function of the original patch", () => {
  it("stays byte-identical after edit, partial accept, manual delete, refresh and reload", async () => {
    const db = new NodeSqliteDatabase();
    const repo = new SqlGraphRepository(db, { now: () => new Date("2026-12-08T10:00:00.000Z") });
    const seed = await seedGraphA(repo);
    const created = await repo.createPatchProposal(buildInputBPatch(seed, "i10-e2", "i10-e2-h", "i10-q-e1"));
    const first = await repo.getProposalDiff(created.proposal.id);
    expect(first.available).toBe(true);
    if (!first.available || !first.proposed) return;
    const snapshot = JSON.stringify(first.proposed);
    const ids = first.proposed.entries.map((entry) => entry.changeId);
    expect(ids.every((id) => id.endsWith(`@r${first.inputBaseSeq}..d${created.proposal.id}.original`))).toBe(true);
    const originals = async () =>
      db.all<{ original_payload: string }>(
        `SELECT original_payload FROM proposal_operations WHERE proposal_id = ? ORDER BY ord`,
        [created.proposal.id],
      );
    const sealed = JSON.stringify(await originals());

    const addNode = created.operations.find((op) => op.op.kind === "add_node")!;
    await repo.editOperation(created.proposal.id, addNode.id, { node: { title: "Edited title", body: "Edited body" } });
    await repo.decideOperations(created.proposal.id, { accept: ["op-add-e2"], includeDependencies: true, idempotencyKey: "i10-partial" });
    await repo.updateNode("i10-e2", { title: "Manual edit" });
    await repo.deleteNode("i10-e2");
    await repo.refreshProposal(created.proposal.id);
    const remaining = (await repo.getProposal(created.proposal.id)).operations.filter((op) => op.status === "pending" || op.status === "conflict");
    if (remaining.length) {
      await repo.decideOperations(created.proposal.id, { accept: remaining.map((op) => op.id), idempotencyKey: "i10-rest" }).catch(() => undefined);
    }
    const reloaded = new SqlGraphRepository(db, { now: () => new Date("2026-12-08T12:00:00.000Z") });
    const after = await reloaded.getProposalDiff(created.proposal.id);
    expect(after.available).toBe(true);
    if (!after.available) return;
    expect(JSON.stringify(after.proposed)).toBe(snapshot);
    expect(after.inputPatchHash).toBe(first.inputPatchHash);
    expect(after.inputBaseSeq).toBe(first.inputBaseSeq);
    expect(JSON.stringify(await originals())).toBe(sealed);
  });
});

describe("I11: committed attribution ignores foreign writes", () => {
  it("reports only this input's field writes and lists the interleaved revision", async () => {
    const repo = new SqlGraphRepository(new NodeSqliteDatabase(), { now: () => new Date("2026-12-08T10:00:00.000Z") });
    const seed = await seedGraphA(repo);
    const created = await repo.createPatchProposal({
      operations: [
        { opId: "title", kind: "update_node", nodeId: seed.h.id, set: { title: "B" } },
        { opId: "conf", kind: "update_node", nodeId: seed.h.id, set: { confidence: 0.7 } },
      ],
    });
    await repo.decideOperations(created.proposal.id, { accept: ["title"], idempotencyKey: "i11-title" });
    await repo.updateNode(seed.h.id, { title: "C" });
    await repo.refreshProposal(created.proposal.id);
    await repo.decideOperations(created.proposal.id, { accept: ["conf"], idempotencyKey: "i11-conf" });
    const diff = await repo.getProposalDiff(created.proposal.id);
    expect(diff.available).toBe(true);
    if (!diff.available || !diff.committed) return;
    const entry = diff.committed.entries.find((item) => item.entityId === seed.h.id);
    expect(entry?.fields.find((field) => field.field === "title")).toMatchObject({ before: seed.h.title, after: "B", composed: true });
    expect(entry?.fields.find((field) => field.field === "confidence")).toMatchObject({ after: 0.7, composed: true });
    expect(JSON.stringify(entry)).not.toContain('"after":"C"');
    expect(entry?.interleavedChanges?.some((change) => change.fields.includes("title"))).toBe(true);
    expect(diff.committed.segments).toHaveLength(2);
    expect(diff.committed.segments[0]?.entries.length).toBeGreaterThan(0);
  });

  it("splits a title chain when a later proposal write follows a foreign edit", async () => {
    const repo = new SqlGraphRepository(new NodeSqliteDatabase(), { now: () => new Date("2026-12-08T10:00:00.000Z") });
    const seed = await seedGraphA(repo);
    const created = await repo.createPatchProposal({
      operations: [
        { opId: "title-b", kind: "update_node", nodeId: seed.h.id, set: { title: "B" } },
        { opId: "title-d", kind: "update_node", nodeId: seed.h.id, set: { title: "D" } },
      ],
    });
    await repo.decideOperations(created.proposal.id, { accept: ["title-b"], idempotencyKey: "chain-b" });
    await repo.updateNode(seed.h.id, { title: "C" });
    await repo.refreshProposal(created.proposal.id);
    await repo.decideOperations(created.proposal.id, { accept: ["title-d"], idempotencyKey: "chain-d" });
    const diff = await repo.getProposalDiff(created.proposal.id);
    expect(diff.available).toBe(true);
    if (!diff.available || !diff.committed) return;
    const title = diff.committed.entries.find((entry) => entry.entityId === seed.h.id)?.fields.find((field) => field.field === "title");
    expect(title).toMatchObject({
      composed: false,
      segments: [
        { before: seed.h.title, after: "B" },
        { before: "C", after: "D" },
      ],
    });
  });

  it("keeps a superseded title when a later manual edit reverts it", async () => {
    const repo = new SqlGraphRepository(new NodeSqliteDatabase(), { now: () => new Date("2026-12-08T10:00:00.000Z") });
    const seed = await seedGraphA(repo);
    const created = await repo.createPatchProposal({
      operations: [{ opId: "title-b", kind: "update_node", nodeId: seed.h.id, set: { title: "B" } }],
    });
    await repo.decideOperations(created.proposal.id, { accept: "all", idempotencyKey: "super-b" });
    await repo.updateNode(seed.h.id, { title: seed.h.title });
    const diff = await repo.getProposalDiff(created.proposal.id);
    expect(diff.available).toBe(true);
    if (!diff.available || !diff.committed) return;
    const entry = diff.committed.entries.find((item) => item.entityId === seed.h.id);
    expect(entry?.fields.find((field) => field.field === "title")).toMatchObject({ before: seed.h.title, after: "B", composed: true });
    expect(entry?.supersededBy?.some((change) => change.fields.includes("title"))).toBe(true);
  });
});

describe("manual merge re-points anchors", () => {
  it("moves an attached anchor onto the survivor and materializes the primary quote", async () => {
    const db = new NodeSqliteDatabase();
    const repo = new SqlGraphRepository(db, { now: () => new Date("2026-12-08T10:00:00.000Z") });
    const seed = await seedGraphA(repo);
    const attached = await repo.createPatchProposal({
      operations: [{
        opId: "extra-anchor",
        kind: "attach_source",
        nodeId: seed.e1.id,
        sourceId: seed.sourceE1.id,
        anchor: { lineStart: 4, lineEnd: 4, quote: "extra attached quote" },
        claimAttribution: { origin: "external", speaker: "SemiAnalysis", evidence: "extra" },
      }],
    });
    await repo.decideOperations(attached.proposal.id, { accept: "all", idempotencyKey: "extra-anchor-ok" });
    const extraId = (await db.all<{ id: string }>(
      `SELECT id FROM node_source_anchors WHERE node_id = ? AND quote = ?`,
      [seed.e1.id, "extra attached quote"],
    ))[0]!.id;
    await mergeConfirmed(repo, seed.e1.id, seed.h.id);
    const moved = await db.all<{ node_id: string; quote: string }>(`SELECT node_id, quote FROM node_source_anchors WHERE id = ?`, [extraId]);
    expect(moved[0]).toEqual({ node_id: seed.h.id, quote: "extra attached quote" });
    const mergeRev = await db.all<{ id: string }>(`SELECT id FROM graph_revisions ORDER BY seq DESC LIMIT 1`);
    const changes = await db.all<{ entity_id: string; change_kind: string; cause: string; quote: string | null }>(
      `SELECT entity_id, change_kind, cause, json_extract(after, '$.anchor.quote') AS quote
       FROM graph_revision_changes WHERE revision_id = ? AND entity_type = 'anchor' ORDER BY change_kind, entity_id`,
      [mergeRev[0]!.id],
    );
    const updated = changes.find((row) => row.change_kind === "updated" && row.entity_id === extraId);
    const created = changes.find((row) => row.change_kind === "created" && row.quote === seed.e1.provenance.anchor?.quote);
    expect(updated).toMatchObject({ cause: JSON.stringify({ mergedFrom: seed.e1.id, mergedInto: seed.h.id }) });
    expect(created?.entity_id).toBeTruthy();
    expect(created?.entity_id).not.toBe(extraId);
    expect(created).toMatchObject({ cause: JSON.stringify({ mergedFrom: seed.e1.id, mergedInto: seed.h.id }) });
  });
});

describe("edit idempotency", () => {
  it("replays the same edit and rejects a different body", async () => {
    const db = new NodeSqliteDatabase();
    const repo = new SqlGraphRepository(db, { now: () => new Date("2026-12-08T10:00:00.000Z") });
    const seed = await seedGraphA(repo);
    const created = await repo.createPatchProposal(buildInputBPatch(seed));
    const opId = created.operations.find((op) => op.op.kind === "add_node")!.id;
    const first = await repo.editOperation(created.proposal.id, opId, { node: { title: "Edited once" }, idempotencyKey: "edit-1" });
    const replay = await repo.editOperation(created.proposal.id, opId, { node: { title: "Edited once" }, idempotencyKey: "edit-1" });
    expect(replay).toEqual(first);
    await expect(repo.editOperation(created.proposal.id, opId, { node: { title: "Edited twice" }, idempotencyKey: "edit-1" })).rejects.toMatchObject({
      code: "IDEMPOTENCY_KEY_REUSED",
    });
    const rows = await db.all<{ c: number }>(`SELECT COUNT(*) AS c FROM proposal_review_log WHERE idempotency_key = ?`, ["edit-1"]);
    expect(rows[0]!.c).toBe(1);
  });
});

describe("round-3 contract gaps", () => {
  it("keeps proposed immutable after an edit and records a creation replay", async () => {
    const repo = new SqlGraphRepository(new NodeSqliteDatabase(), { now: () => new Date("2026-12-08T10:00:00.000Z") });
    const seed = await seedGraphA(repo);
    const created = await repo.createPatchProposal({ ...buildInputBPatch(seed), idempotencyKey: "create-1" });
    const before = await repo.getProposalDiff(created.proposal.id);
    expect(before.available).toBe(true);
    if (!before.available) return;
    expect(before.proposed?.entries.every((entry) => entry.changeId.endsWith(".original"))).toBe(true);
    const snapshot = JSON.stringify(before.proposed);

    await repo.editOperation(created.proposal.id, created.operations[0]!.id, { node: { title: "Edited title", body: "Edited body" } });
    const after = await repo.getProposalDiff(created.proposal.id);
    expect(after.available).toBe(true);
    if (!after.available) return;
    expect(JSON.stringify(after.proposed)).toBe(snapshot);
    expect(after.proposalId).toBe(created.proposal.id);

    const replay = await repo.createPatchProposal({ ...buildInputBPatch(seed), idempotencyKey: "create-1" });
    expect(replay.proposal.id).toBe(created.proposal.id);
    await expect(repo.createPatchProposal({ ...buildInputBPatch(seed), idempotencyKey: "create-1", domain: "Other" })).rejects.toBeInstanceOf(UnprocessableError);
  });

  it("replays a reject-only decision and does not move the input base on refresh", async () => {
    const repo = new SqlGraphRepository(new NodeSqliteDatabase(), { now: () => new Date("2026-12-08T10:00:00.000Z") });
    const seed = await seedGraphA(repo);
    const created = await repo.createPatchProposal(buildInputBPatch(seed));
    const inputBase = created.proposal.inputBaseRevisionSeq;
    const rejectId = created.operations[0]!.id;
    const first = await repo.decideOperations(created.proposal.id, { reject: [rejectId], idempotencyKey: "reject-1" });
    expect(first.revision).toBeNull();
    const replay = await repo.decideOperations(created.proposal.id, { reject: [rejectId], idempotencyKey: "reject-1" });
    expect(replay.replayed).toBe(true);
    await expect(repo.decideOperations(created.proposal.id, { reject: [created.operations[1]!.id], idempotencyKey: "reject-1" })).rejects.toMatchObject({
      code: "IDEMPOTENCY_KEY_REUSED",
    });

    await repo.createNode({ type: "question", title: "Later manual note", domain: "Semiconductors", claimAttribution: { origin: "personal", speaker: null, evidence: null } });
    const refreshed = await repo.refreshProposal(created.proposal.id);
    expect(refreshed.proposal.inputBaseRevisionSeq).toBe(inputBase);
    expect(refreshed.proposal.reviewBaseRevisionSeq).toBe((await repo.getHead()).seq);
  });

  it("exposes exact commit segments for a partial acceptance", async () => {
    const repo = new SqlGraphRepository(new NodeSqliteDatabase(), { now: () => new Date("2026-12-08T10:00:00.000Z") });
    const seed = await seedGraphA(repo);
    const created = await repo.createPatchProposal(buildInputBPatch(seed, "seg-e2", "seg-edge", "seg-q"));
    const add = created.operations.find((op) => op.op.kind === "add_node");
    expect(add).toBeDefined();
    await repo.decideOperations(created.proposal.id, { accept: [add!.id], includeDependencies: true, idempotencyKey: "seg-1" });
    const diff = await repo.getProposalDiff(created.proposal.id);
    expect(diff.available).toBe(true);
    if (!diff.available) return;
    expect(diff.committed?.segments.length).toBe(1);
    expect(diff.committed?.segments[0]?.entries.length).toBeGreaterThan(0);
  });
});
