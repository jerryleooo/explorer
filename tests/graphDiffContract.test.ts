import { describe, expect, it } from "vitest";
import { UnprocessableError } from "../src/domain/repository";
import { SqlGraphRepository } from "../src/storage/sqlGraphRepository";
import { buildInputBPatch, seedGraphA } from "./fixtures/graphA";
import { NodeSqliteDatabase } from "./nodeSqlite";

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
