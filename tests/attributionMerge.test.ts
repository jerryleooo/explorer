import { describe, expect, it } from "vitest";
import { attributionConflict, confirmationMatches } from "../src/domain/attribution";
import { ConflictError, type GraphRepository } from "../src/domain/repository";
import type { AttributionConflictPair, ExplorationNode, MergeConflictConfirmation, PerspectiveView } from "../src/domain/types";
import { HeuristicExtractor } from "../src/import/heuristicExtractor";
import { importSource } from "../src/import/importSource";
import { D1SqlDatabase } from "../src/storage/d1";
import type { SqlDatabase } from "../src/storage/sql";
import { SqlGraphRepository } from "../src/storage/sqlGraphRepository";
import { createApp } from "../worker/app";
import { D1Shim } from "./d1Shim";
import { NodeSqliteDatabase } from "./nodeSqlite";

const app = createApp(async (_c, next) => next());
const NOW = () => new Date("2026-12-09T10:00:00.000Z");
const ANALYST = "Analyst (SemiAnalysis)";

const DRIVERS: Array<[string, () => { db: SqlDatabase }]> = [
  ["NodeSqliteDatabase", () => ({ db: new NodeSqliteDatabase() })],
  ["D1SqlDatabase(d1Shim)", () => ({ db: new D1SqlDatabase(new D1Shim().asD1Database()) })],
];

const personalView: PerspectiveView = { origin: "personal", speaker: null };
const analystView: PerspectiveView = { origin: "external", speaker: ANALYST };

async function conflictOf(promise: Promise<unknown>): Promise<{ code: string; pairs: AttributionConflictPair[] }> {
  const err = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(ConflictError);
  const conflict = err as ConflictError;
  return { code: conflict.code, pairs: (conflict.details as { pairs: AttributionConflictPair[] }).pairs };
}

const confirmationOf = (pair: Pick<AttributionConflictPair, "fromId" | "intoId" | "opId" | "from" | "into">): MergeConflictConfirmation => ({
  fromId: pair.fromId,
  intoId: pair.intoId,
  ...(pair.opId ? { opId: pair.opId } : {}),
  from: pair.from,
  into: pair.into,
});

describe("attributionConflict and confirmationMatches", () => {
  it("flags different known origins and distinct external speakers only", () => {
    const view = (origin: PerspectiveView["origin"], speaker: string | null = null): PerspectiveView => ({ origin, speaker });
    expect(attributionConflict(view("external", "A"), view("personal"))).toBe(true);
    expect(attributionConflict(view("ai"), view("personal"))).toBe(true);
    expect(attributionConflict(view("mixed"), view("personal"))).toBe(true);
    expect(attributionConflict(view("mixed"), view("mixed"))).toBe(false);
    expect(attributionConflict(view("external", "A"), view("external", "B"))).toBe(true);
    expect(attributionConflict(view("external", "A"), view("external", "A"))).toBe(false);
    expect(attributionConflict(view("external", "A"), view("external", null))).toBe(false);
    expect(attributionConflict(view("unknown"), view("personal"))).toBe(false);
    expect(attributionConflict(view("external", "A"), view("unknown"))).toBe(false);
  });

  it("binds a confirmation to the pair, the op and the attributions shown", () => {
    const pair = { fromId: "a", intoId: "b", opId: "op", from: analystView, into: personalView };
    expect(confirmationMatches(confirmationOf(pair), pair)).toBe(true);
    expect(confirmationMatches(undefined, pair)).toBe(false);
    expect(confirmationMatches({ ...confirmationOf(pair), opId: "other" }, pair)).toBe(false);
    expect(confirmationMatches({ ...confirmationOf(pair), intoId: "c" }, pair)).toBe(false);
    expect(confirmationMatches({ ...confirmationOf(pair), into: { origin: "mixed", speaker: null } }, pair)).toBe(false);
  });
});

describe.each(DRIVERS)("C6: perspective-safe merge [%s]", (_name, make) => {
  const setup = () => {
    const { db } = make();
    const repo = new SqlGraphRepository(db, { now: NOW });
    const external = async (title: string, speaker = ANALYST) =>
      (await repo.createNode({ type: "hypothesis", title, claimAttribution: { origin: "external", speaker } })).node;
    const personal = async (title: string) => (await repo.createNode({ type: "hypothesis", title, claimAttribution: { origin: "personal" } })).node;
    const patch = async (operations: Parameters<GraphRepository["createPatchProposal"]>[0]["operations"]) =>
      (await repo.createPatchProposal({ operations })).proposal.id;
    return { db, repo, external, personal, patch };
  };

  it("manual merge: unconfirmed, stale and confirmed; a same-perspective merge is unchanged", async () => {
    const { repo, external, personal } = setup();
    const analyst = await external("HBM supply will be constrained");
    const mine = await personal("HBM demand may be overestimated");
    const head = (await repo.getHead()).seq;

    const unconfirmed = await conflictOf(repo.mergeNodes(analyst.id, mine.id));
    expect(unconfirmed).toMatchObject({
      code: "ATTRIBUTION_CONFLICT",
      pairs: [{ fromId: analyst.id, intoId: mine.id, from: analystView, into: personalView, reason: "unconfirmed" }],
    });
    expect((await repo.getHead()).seq).toBe(head);
    expect(await repo.getNode(analyst.id)).not.toBeNull();

    // The user then corrects the target before confirming what they saw: the confirmation is stale.
    const seen = confirmationOf({ fromId: analyst.id, intoId: mine.id, from: analystView, into: personalView });
    await repo.updateNode(mine.id, { claimAttribution: { origin: "external", speaker: "Another analyst" } });
    const stale = await conflictOf(repo.mergeNodes(analyst.id, mine.id, { confirm: seen }));
    expect(stale.pairs[0]).toMatchObject({ reason: "stale", into: { origin: "external", speaker: "Another analyst" } });
    expect(await repo.getNode(analyst.id)).not.toBeNull();

    // Confirmed with what is true now: the result is a merge, and both originals stay recoverable.
    const merged = await repo.mergeNodes(analyst.id, mine.id, { confirm: confirmationOf(stale.pairs[0]!) });
    expect(merged.claimAttribution).toMatchObject({ origin: "external", basis: "merge" });
    expect(merged.claimAttribution.speaker).toContain("Another analyst");
    expect(await repo.getNode(analyst.id)).toBeNull();
    const events = await repo.listEvents({ entityId: analyst.id });
    expect(events.some((e) => e.eventType === "merged" || e.eventType === "deleted")).toBe(true);

    const one = await personal("Mine one");
    const two = await personal("Mine two");
    expect((await repo.mergeNodes(one.id, two.id)).claimAttribution.origin).toBe("personal");
  });

  it("a decision with one conflicting and one plain merge fails as a whole until the conflicting one is confirmed", async () => {
    const { repo, external, personal, patch } = setup();
    const analyst = await external("Analyst claim");
    const mine = await personal("My claim");
    const p1 = await personal("Plain one");
    const p2 = await personal("Plain two");
    const id = await patch([
      { opId: "m-conflict", kind: "merge_nodes", fromId: analyst.id, intoId: mine.id },
      { opId: "m-plain", kind: "merge_nodes", fromId: p1.id, intoId: p2.id },
    ]);
    const head = (await repo.getHead()).seq;

    // Confirming only the non-conflicting one is ignored; the conflicting one is unconfirmed and nothing is applied.
    const first = await conflictOf(
      repo.decideOperations(id, {
        accept: ["m-conflict", "m-plain"],
        idempotencyKey: "k1",
        confirmMergeConflicts: [{ fromId: p1.id, intoId: p2.id, opId: "m-plain", from: personalView, into: personalView }],
      }),
    );
    expect(first.pairs).toEqual([{ fromId: analyst.id, intoId: mine.id, opId: "m-conflict", from: analystView, into: personalView, reason: "unconfirmed" }]);
    expect((await repo.getHead()).seq).toBe(head);
    expect(await repo.getNode(p1.id)).not.toBeNull();
    expect(await repo.getNode(analyst.id)).not.toBeNull();

    const done = await repo.decideOperations(id, {
      accept: ["m-conflict", "m-plain"],
      idempotencyKey: "k2",
      confirmMergeConflicts: [confirmationOf({ ...first.pairs[0]!, opId: "m-conflict" })],
    });
    expect(done.revision).not.toBeNull();
    expect((await repo.getNode(mine.id))!.claimAttribution).toMatchObject({ origin: "mixed", basis: "merge" });
    expect(await repo.getNode(p1.id)).toBeNull();
    // The stored decision keeps what the user confirmed.
    const ops = (await repo.getProposal(id)).operations;
    expect(ops.find((o) => o.id === "m-conflict")?.decision?.attributionConfirmation).toMatchObject({ opId: "m-conflict", from: analystView });
  });

  it("a confirmation goes stale when a side is corrected after it was given", async () => {
    const { repo, external, personal, patch } = setup();
    const analyst = await external("Stale analyst claim");
    const mine = await personal("Stale mine");
    const id = await patch([{ opId: "m", kind: "merge_nodes", fromId: analyst.id, intoId: mine.id }]);
    const seen = confirmationOf({ fromId: analyst.id, intoId: mine.id, opId: "m", from: analystView, into: personalView });

    await repo.updateNode(mine.id, { claimAttribution: { origin: "external", speaker: "Another analyst" } });
    await repo.refreshProposal(id, { idempotencyKey: "r1" });
    const head = (await repo.getHead()).seq;
    const stale = await conflictOf(repo.decideOperations(id, { accept: ["m"], idempotencyKey: "k-old", confirmMergeConflicts: [seen] }));
    expect(stale.pairs[0]).toMatchObject({ opId: "m", reason: "stale", into: { origin: "external", speaker: "Another analyst" } });
    expect((await repo.getHead()).seq).toBe(head);
    expect(await repo.getNode(analyst.id)).not.toBeNull();

    // Without any confirmation it is unconfirmed, with the fresh values it commits.
    expect((await conflictOf(repo.decideOperations(id, { accept: ["m"], idempotencyKey: "k-none" }))).pairs[0]!.reason).toBe("unconfirmed");
    const ok = await repo.decideOperations(id, { accept: ["m"], idempotencyKey: "k-new", confirmMergeConflicts: [confirmationOf(stale.pairs[0]!)] });
    expect(ok.revision).not.toBeNull();
  });

  it("a chained selection is reported with the simulated pre-op attribution and commits once confirmed with it", async () => {
    const { repo, external, personal, patch } = setup();
    const a = await external("Chain A");
    const b = await personal("Chain B");
    const c = await personal("Chain C");
    const id = await patch([
      { opId: "a-b", kind: "merge_nodes", fromId: a.id, intoId: b.id },
      { opId: "b-c", kind: "merge_nodes", fromId: b.id, intoId: c.id, dependsOn: ["a-b"] },
    ]);
    const head = (await repo.getHead()).seq;
    const confirmAB = confirmationOf({ fromId: a.id, intoId: b.id, opId: "a-b", from: analystView, into: personalView });

    const chained = await conflictOf(repo.decideOperations(id, { accept: "all", idempotencyKey: "k1", confirmMergeConflicts: [confirmAB] }));
    expect(chained.pairs).toEqual([
      { fromId: b.id, intoId: c.id, opId: "b-c", from: { origin: "mixed", speaker: ANALYST }, into: personalView, reason: "chained" },
    ]);
    expect((await repo.getHead()).seq).toBe(head);
    expect(await repo.getNode(a.id)).not.toBeNull();

    const done = await repo.decideOperations(id, {
      accept: "all",
      idempotencyKey: "k2",
      confirmMergeConflicts: [confirmAB, confirmationOf(chained.pairs[0]!)],
    });
    expect(done.revision).not.toBeNull();
    expect(await repo.getNode(a.id)).toBeNull();
    expect(await repo.getNode(b.id)).toBeNull();
    expect((await repo.getNode(c.id))!.claimAttribution.origin).toBe("mixed");
  });

  it("a confirmed conflicting merge candidate from a real import survives the target being corrected only through re-confirmation", async () => {
    const { db, repo, personal } = setup();
    const mine = await personal("HBM demand may be overestimated");
    const imported = await importSource(repo, new HeuristicExtractor(), {
      kind: "markdown",
      origin: "external",
      name: "analyst.md",
      content: `> ${ANALYST}: Hypothesis: HBM demand may be overestimated`,
    });
    const candidate = imported.mergeCandidates.find((c) => c.existingNodeId === mine.id);
    expect(candidate, "the import proposes merging into the personal note").toBeDefined();
    const proposedId = candidate!.proposedNodeId;
    const opsBefore = (await repo.getProposal(imported.id)).operations;

    // Unconfirmed: 409 and the review edit wrote nothing.
    const unconfirmed = await conflictOf(repo.resolveMergeCandidate(imported.id, proposedId, mine.id, "merge"));
    expect(unconfirmed.pairs[0]).toMatchObject({ fromId: proposedId, intoId: mine.id, reason: "unconfirmed", from: analystView, into: personalView });
    const unchanged = await repo.getProposal(imported.id);
    expect(unchanged.proposal.mergeCandidates).toHaveLength(imported.mergeCandidates.length);
    expect(unchanged.operations).toEqual(opsBefore);

    // Confirmed: the add_node is rewritten into an attach_source that carries the confirmation.
    const confirm = confirmationOf({ fromId: proposedId, intoId: mine.id, from: analystView, into: personalView });
    await repo.resolveMergeCandidate(imported.id, proposedId, mine.id, "merge", { confirm });
    const attach = (await repo.getProposal(imported.id)).operations.find((o) => o.op.kind === "attach_source")!;
    expect(attach.decision?.attributionConfirmation).toMatchObject({ opId: attach.id, fromId: proposedId, intoId: mine.id, into: personalView });

    // The existing node is corrected afterwards: accepting is refused by #6 first, nothing written.
    await repo.updateNode(mine.id, { claimAttribution: { origin: "mixed" } });
    const head = (await repo.getHead()).seq;
    await expect(repo.decideOperations(imported.id, { accept: [attach.id], idempotencyKey: "a1" })).rejects.toMatchObject({ code: "STALE_CONFLICT" });
    expect((await repo.getHead()).seq).toBe(head);

    // Refresh holds the op and moves the old confirmation into history.
    const refreshed = await repo.refreshProposal(imported.id, { idempotencyKey: "r1" });
    const held = refreshed.operations.find((o) => o.id === attach.id)!;
    expect(held.status).toBe("conflict");
    expect(held.decision?.attributionConfirmation).toBeUndefined();
    expect(held.decision?.attributionConfirmationHistory).toHaveLength(1);

    const oldConfirmation = { ...confirm, opId: attach.id };
    expect((await conflictOf(repo.decideOperations(imported.id, { accept: [attach.id], idempotencyKey: "a2", confirmMergeConflicts: [oldConfirmation] }))).pairs[0]).toMatchObject({
      reason: "stale",
      into: { origin: "mixed", speaker: null },
    });
    expect((await conflictOf(repo.decideOperations(imported.id, { accept: [attach.id], idempotencyKey: "a3" }))).pairs[0]!.reason).toBe("unconfirmed");
    expect((await repo.getHead()).seq).toBe(head);

    const fresh = { ...oldConfirmation, into: { origin: "mixed", speaker: null } } satisfies MergeConflictConfirmation;
    const done = await repo.decideOperations(imported.id, { accept: [attach.id], idempotencyKey: "a4", confirmMergeConflicts: [fresh] });
    expect(done.revision).not.toBeNull();

    // The existing node keeps its (corrected) perspective; the analyst's claim is evidence with its own attribution.
    expect((await repo.getNode(mine.id))!.claimAttribution.origin).toBe("mixed");
    const anchors = await db.all<{ claim_origin: string; claim_speaker: string | null }>(
      `SELECT claim_origin, claim_speaker FROM node_source_anchors WHERE node_id = ?`,
      [mine.id],
    );
    expect(anchors).toEqual([{ claim_origin: "external", claim_speaker: ANALYST }]);
  });

  it("refresh clears a stored confirmation when a perspective changed in the window, even if it was restored", async () => {
    const { repo, personal } = setup();
    const mine = await personal("HBM demand may be overestimated");
    const imported = await importSource(repo, new HeuristicExtractor(), {
      kind: "markdown",
      origin: "external",
      name: "analyst.md",
      content: `> ${ANALYST}: Hypothesis: HBM demand may be overestimated`,
    });
    const proposedId = imported.mergeCandidates.find((c) => c.existingNodeId === mine.id)!.proposedNodeId;
    await repo.resolveMergeCandidate(imported.id, proposedId, mine.id, "merge", {
      confirm: confirmationOf({ fromId: proposedId, intoId: mine.id, from: analystView, into: personalView }),
    });
    const attach = (await repo.getProposal(imported.id)).operations.find((o) => o.op.kind === "attach_source")!;
    expect(attach.decision?.attributionConfirmation).toBeDefined();

    // personal -> mixed -> personal: the value is the same again, but the confirmation was not for a node that moved.
    await repo.updateNode(mine.id, { claimAttribution: { origin: "mixed" } });
    await repo.updateNode(mine.id, { claimAttribution: { origin: "personal" } });
    expect((await repo.getNode(mine.id))!.claimAttribution).toMatchObject({ origin: "personal" });

    const refreshed = await repo.refreshProposal(imported.id, { idempotencyKey: "r-restored" });
    const held = refreshed.operations.find((o) => o.id === attach.id)!;
    expect(held.decision?.attributionConfirmation).toBeUndefined();
    expect(held.decision?.attributionConfirmationHistory).toHaveLength(1);

    // A second refresh moves nothing more into history, and without a new confirmation the op cannot commit.
    const again = await repo.refreshProposal(imported.id, { idempotencyKey: "r-restored-2" });
    expect(again.operations.find((o) => o.id === attach.id)!.decision?.attributionConfirmationHistory).toHaveLength(1);
    const head = (await repo.getHead()).seq;
    expect((await conflictOf(repo.decideOperations(imported.id, { accept: [attach.id], idempotencyKey: "a-none" }))).pairs[0]!.reason).toBe("unconfirmed");
    expect((await repo.getHead()).seq).toBe(head);
  });

  it("keep separate is recorded with both attributions and offers Link as once both nodes are accepted", async () => {
    const { db, repo, personal } = setup();
    const mine = await personal("HBM demand may be overestimated");
    const imported = await importSource(repo, new HeuristicExtractor(), {
      kind: "markdown",
      origin: "external",
      name: "analyst.md",
      content: `> ${ANALYST}: Hypothesis: HBM demand may be overestimated`,
    });
    const candidate = imported.mergeCandidates.find((c) => c.existingNodeId === mine.id)!;
    const proposedId = candidate.proposedNodeId;

    await repo.resolveMergeCandidate(imported.id, proposedId, mine.id, "keep");
    const [logged] = await db.all<{ result: string }>(
      `SELECT result FROM proposal_review_log WHERE proposal_id = ? AND json_extract(result, '$.decision') = 'keep'`,
      [imported.id],
    );
    expect(JSON.parse(logged!.result)).toEqual({
      decision: "keep",
      proposedNodeId: proposedId,
      existingNodeId: mine.id,
      proposedAttribution: analystView,
      existingAttribution: personalView,
    });

    // While the claim is still a draft nothing is offered.
    expect(await repo.listKeptSeparate(mine.id)).toEqual([]);

    await repo.acceptProposal(imported.id);
    const offered = await repo.listKeptSeparate(mine.id);
    expect(offered).toMatchObject([{ otherNodeId: proposedId, thisAttribution: personalView, otherAttribution: analystView }]);
    expect(await repo.listKeptSeparate(proposedId)).toMatchObject([{ otherNodeId: mine.id, thisAttribution: analystView }]);

    // Link as is one manual edge creation: a retry reports the existing edge and never duplicates it.
    const first = await repo.createEdge({ sourceId: proposedId, targetId: mine.id, type: "contradicts" });
    const retry = await repo.createEdge({ sourceId: proposedId, targetId: mine.id, type: "contradicts" });
    expect(retry.id).toBe(first.id);
    const edges = (await repo.getGraph()).edges.filter((e) => e.type === "contradicts");
    expect(edges).toHaveLength(1);
    expect(await repo.getNode(proposedId)).not.toBeNull();
    expect(await repo.getNode(mine.id)).not.toBeNull();

    // Deleting a node removes the offer.
    await repo.deleteNode(proposedId);
    expect(await repo.listKeptSeparate(mine.id)).toEqual([]);
  });

  it("a rejected typed merge leaves the same Link as offer", async () => {
    const { repo, external, personal, patch } = setup();
    const analyst = await external("Rejected merge analyst");
    const mine = await personal("Rejected merge mine");
    const id = await patch([{ opId: "m", kind: "merge_nodes", fromId: analyst.id, intoId: mine.id }]);
    await repo.decideOperations(id, { reject: ["m"], idempotencyKey: "rej" });
    expect(await repo.listKeptSeparate(mine.id)).toMatchObject([{ otherNodeId: analyst.id, otherTitle: "Rejected merge analyst" }]);
  });
});

describe.each(DRIVERS)("C7: make my own version [%s]", (_name, make) => {
  it("creates a personal, human-basis node derived from the original and leaves the original untouched", async () => {
    const repo = new SqlGraphRepository(make().db, { now: NOW });
    const original: ExplorationNode = (
      await repo.createNode({ type: "finding", title: "HBM supply will be constrained", claimAttribution: { origin: "external", speaker: ANALYST } })
    ).node;
    const before = await repo.getNode(original.id);

    const { node, edge } = await repo.createNode({
      type: original.type,
      title: "HBM supply: my own take",
      claimAttribution: { origin: "personal" },
      parent: { nodeId: original.id, edgeType: "derived_from" },
    });
    expect(node.claimAttribution).toMatchObject({ origin: "personal", basis: "human" });
    expect(edge).toMatchObject({ sourceId: original.id, targetId: node.id, type: "derived_from" });

    const after = await repo.getNode(original.id);
    expect(after!.claimAttribution).toEqual(before!.claimAttribution);
    expect(after!.status).toBe(before!.status);
    expect(after!.title).toBe(before!.title);
    expect(after!.provenance).toEqual(before!.provenance);
  });
});

describe("S4 over HTTP", () => {
  const harness = () => {
    const shim = new D1Shim();
    const env = { DB: shim.asD1Database() } as unknown as Env;
    const repo = new SqlGraphRepository(new D1SqlDatabase(shim.asD1Database()), { now: NOW });
    const req = async (method: string, path: string, body?: unknown) => {
      const res = await app.request(
        `http://localhost/api${path}`,
        { method, headers: body === undefined ? undefined : { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) },
        env,
      );
      return { status: res.status, body: (await res.json()) as Record<string, any> };
    };
    return { repo, req };
  };

  it("POST /nodes/:id/merge answers 409 ATTRIBUTION_CONFLICT with the pair, then merges with the confirmation", async () => {
    const { repo, req } = harness();
    const analyst = (await repo.createNode({ type: "hypothesis", title: "Analyst", claimAttribution: { origin: "external", speaker: ANALYST } })).node;
    const mine = (await repo.createNode({ type: "hypothesis", title: "Mine", claimAttribution: { origin: "personal" } })).node;

    const refused = await req("POST", `/nodes/${analyst.id}/merge`, { intoId: mine.id });
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ code: "ATTRIBUTION_CONFLICT", pairs: [{ fromId: analyst.id, intoId: mine.id, reason: "unconfirmed" }] });

    expect((await req("POST", `/nodes/${analyst.id}/merge`, { intoId: mine.id, confirm: { fromId: analyst.id, intoId: mine.id, from: { origin: "bogus" }, into: personalView } })).status).toBe(400);

    const ok = await req("POST", `/nodes/${analyst.id}/merge`, {
      intoId: mine.id,
      confirm: { fromId: analyst.id, intoId: mine.id, from: analystView, into: personalView },
    });
    expect(ok.status).toBe(200);
    expect(ok.body.claimAttribution).toMatchObject({ origin: "mixed", basis: "merge" });
  });

  it("decisions need opId on every confirmation, and GET /nodes/:id/kept-separate answers", async () => {
    const { repo, req } = harness();
    const analyst = (await repo.createNode({ type: "hypothesis", title: "Analyst", claimAttribution: { origin: "external", speaker: ANALYST } })).node;
    const mine = (await repo.createNode({ type: "hypothesis", title: "Mine", claimAttribution: { origin: "personal" } })).node;
    const created = await repo.createPatchProposal({ operations: [{ opId: "m", kind: "merge_nodes", fromId: analyst.id, intoId: mine.id }] });
    const id = created.proposal.id;

    const noOpId = await req("POST", `/proposals/${id}/decisions`, {
      accept: ["m"],
      idempotencyKey: "h1",
      confirmMergeConflicts: [{ fromId: analyst.id, intoId: mine.id, from: analystView, into: personalView }],
    });
    expect(noOpId.status).toBe(400);

    const refused = await req("POST", `/proposals/${id}/decisions`, { accept: ["m"], idempotencyKey: "h2" });
    expect(refused).toMatchObject({ status: 409, body: { code: "ATTRIBUTION_CONFLICT", pairs: [{ opId: "m", reason: "unconfirmed" }] } });

    expect(await req("POST", `/proposals/${id}/decisions`, { reject: ["m"], idempotencyKey: "h3" })).toMatchObject({ status: 200 });
    const kept = await req("GET", `/nodes/${mine.id}/kept-separate`);
    expect(kept.status).toBe(200);
    expect(kept.body).toMatchObject([{ otherNodeId: analyst.id }]);
  });
});
