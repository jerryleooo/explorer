import { describe, expect, it } from "vitest";
import { exportArchiveFiles } from "../src/interchange/archive/build";
import { entryDigest, manifestDigestOf, recordContentDigest } from "../src/interchange/archive/manifest";
import { validateArchiveFiles } from "../src/interchange/archive/validate";
import type { ArchiveFiles } from "../src/interchange/archive/zip";
import { canonicalize } from "../src/interchange/canonical";
import { API_LIMITS } from "../src/interchange/limits";
import { SqlGraphRepository } from "../src/storage/sqlGraphRepository";
import { SqlNamespaceStore } from "../src/storage/sqlWorkspaceStore";
import { HeuristicExtractor } from "../src/import/heuristicExtractor";
import { importSource } from "../src/import/importSource";
import { completionFor, textPlan } from "./conversationHelpers";
import { buildInputBPatch, seedGraphA } from "./fixtures/graphA";
import { seedGraphF } from "./fixtures/graphF";
import { NodeSqliteDatabase } from "./nodeSqlite";

const enc = new TextEncoder();
const dec = new TextDecoder();
type Rec = Record<string, any>;

const jsonl = (files: ArchiveFiles, path: string): Rec[] => dec.decode(files.get(path)!).split("\n").filter(Boolean).map((l) => JSON.parse(l));

async function reseal(files: ArchiveFiles): Promise<ArchiveFiles> {
  const manifest = JSON.parse(dec.decode(files.get("manifest.json")!));
  for (const entry of manifest.entries) {
    const bytes = files.get(entry.path)!;
    entry.bytes = bytes.byteLength;
    entry.sha256 = await entryDigest(bytes);
    entry.count = dec.decode(bytes).split("\n").filter(Boolean).length;
  }
  manifest.contentDigest = await recordContentDigest(manifest.entries);
  manifest.manifestDigest = await manifestDigestOf(manifest);
  const out = new Map(files);
  out.set("manifest.json", enc.encode(JSON.stringify(manifest, null, 2)));
  return out;
}

async function edited(files: ArchiveFiles, path: string, change: (lines: Rec[]) => Rec[]): Promise<ArchiveFiles> {
  const out = new Map(files);
  out.set(path, enc.encode(change(jsonl(files, path)).map((l) => `${canonicalize(l)}\n`).join("")));
  return reseal(out);
}

/** Replaces a JSON column with a parsed value and drops its text sidecar, so the record stays self-consistent. */
const setJson = (record: Rec, field: string, value: unknown): Rec => {
  const { [`${field}Text`]: _text, ...rest } = record;
  return { ...rest, [field]: value };
};

const codes = (r: { diagnostics: Array<{ code: string }> }) => [...new Set(r.diagnostics.map((d) => d.code))].sort();

async function setup() {
  const db = new NodeSqliteDatabase();
  const repo = new SqlGraphRepository(db);
  const seed = await seedGraphF(repo);
  // Decisions that are not "accept all": one accepted operation, two rejected, and a proposal that is discarded.
  const mixed = await repo.createPatchProposal({
    source: { kind: "text", origin: "personal", name: "mixed.txt", content: "mixed decisions" },
    domain: "chips",
    inputKind: "patch",
    operations: [
      { opId: "m-1", kind: "add_node", node: { id: "m-node-1", type: "question", title: "Kept", domain: "chips", generationType: "human" } },
      { opId: "m-2", kind: "add_node", node: { id: "m-node-2", type: "question", title: "Dropped", domain: "chips", generationType: "human" } },
      { opId: "m-3", kind: "add_edge", edge: { id: "m-edge-1", sourceId: "m-node-1", targetId: "m-node-2", type: "led_to" }, dependsOn: ["m-1", "m-2"] },
    ],
  });
  await repo.decideOperations(mixed.proposal.id, { accept: ["m-1"], idempotencyKey: "mixed-1" });
  await repo.decideOperations(mixed.proposal.id, { reject: ["m-2", "m-3"], idempotencyKey: "mixed-2" });
  const gone = await repo.createPatchProposal({
    source: { kind: "text", origin: "personal", name: "gone.txt", content: "to discard" },
    domain: "chips",
    inputKind: "patch",
    operations: [{ opId: "g-1", kind: "add_node", node: { id: "g-node-1", type: "question", title: "Never", domain: "chips", generationType: "human" } }],
  });
  await repo.discardProposal(gone.proposal.id, { idempotencyKey: "gone-1" });
  // A draft grown by hand (#6): operations added after the proposal was created are not part of its input hash.
  const handmade = await repo.createPatchProposal({
    source: { kind: "text", origin: "personal", name: "hand.txt", content: "draft to extend" },
    domain: "chips",
    inputKind: "patch",
    operations: [{ opId: "h-1", kind: "add_node", node: { id: "h-node-1", type: "question", title: "Draft root", domain: "chips", generationType: "human" } }],
  });
  await repo.createNode({ type: "question", title: "Hand-added child", domain: "chips", parent: { nodeId: "h-node-1", edgeType: "led_to" } } as any);
  const admitted = await repo.conversation.admitTurn(textPlan("c1", "Hypothesis: onboarding is too long"));
  const head = await repo.getHead();
  await repo.conversation.completeTurnWithProposal(completionFor(admitted.turn.id, 1, admitted.sources[0]!.id, head.seq, ["Onboarding is too long"]));
  const deps = { db, workspaceId: "default", repo, namespaces: new SqlNamespaceStore(db) };
  const { files } = await exportArchiveFiles(deps, { deterministic: true });
  return { db, repo, seed, deps, files, mixed, handmade };
}

describe("deep archive validation (spec §6.2)", () => {
  it("accepts what the application wrote, at level full with nothing deferred", async () => {
    const { files } = await setup();
    const check = await validateArchiveFiles(files);
    expect(check.diagnostics).toEqual([]);
    expect(check).toMatchObject({ valid: true, level: "full", deferred: [] });
  });

  it("recomputes the head from the history: an edited node, a lost edge or a rewritten change is HISTORY_MISMATCH", async () => {
    const { files } = await setup();
    const retitled = await edited(files, "graph/nodes.jsonl", (l) => {
      const target = l.find((r) => r.proposalId === null)!; // draft rows are not part of the replayed head
      return l.map((r) => (r === target ? { ...r, title: `${r.title} (forged)` } : r));
    });
    expect(codes(await validateArchiveFiles(retitled))).toEqual(["HISTORY_MISMATCH"]);

    const rewired = await edited(files, "graph/edges.jsonl", (l) => l.map((r) => (r.proposalId === null && r.type === "led_to" ? { ...r, type: "requires" } : r)));
    expect(codes(await validateArchiveFiles(rewired))).toEqual(["HISTORY_MISMATCH"]);

    const rewritten = await edited(files, "history/revision-changes.jsonl", (l) => {
      const target = l.find((r) => r.entityType === "node" && r.changeKind === "updated" && r.after?.title?.includes("(edited)"))!;
      return l.map((r) => (r === target ? setJson(r, "after", { ...target.after, title: "rewritten" }) : r));
    });
    const result = await validateArchiveFiles(rewritten);
    expect(codes(result)).toEqual(["HISTORY_MISMATCH"]);
    expect(result.valid).toBe(false);
  });

  it("requires one change per entity and revision, and an ord that is unique within the revision", async () => {
    const { files } = await setup();
    const twin = await edited(files, "history/revision-changes.jsonl", (l) => {
      const base = l.find((r) => r.changeKind === "updated")!;
      return [...l, { ...base, id: "zzz-twin-change" }].sort((a, b) => a.seq - b.seq || a.ord - b.ord);
    });
    expect(codes(await validateArchiveFiles(twin))).toContain("HISTORY_MISMATCH");
  });

  it("checks which operation a change names: it must belong to the proposal of the revision, and statusOpIds ⊆ opIds", async () => {
    const { files } = await setup();
    const foreign = jsonl(files, "proposals/operations.jsonl").find((o) => o.id === "o-1")!;
    const crossed = await edited(files, "history/revision-changes.jsonl", (l) => {
      const target = l.find((r) => r.opId === "f-e1")!;
      return l.map((r) => (r === target ? { ...r, opId: foreign.id } : r));
    });
    expect(codes(await validateArchiveFiles(crossed))).toContain("HISTORY_MISMATCH");

    const widened = await edited(files, "history/revision-changes.jsonl", (l) => {
      const target = l.find((r) => r.opId === "f-e1" && r.entityType === "node")!;
      return l.map((r) => (r === target ? setJson(r, "cause", { opIds: ["f-e1", "f-e1-edge"], statusOpIds: ["s-e2"] }) : r));
    });
    const result = await validateArchiveFiles(widened);
    expect(result.diagnostics.some((d) => d.code === "HISTORY_MISMATCH" && d.path.endsWith("/cause/statusOpIds"))).toBe(true);
  });

  it("recomputes summaries: a revision that claims more or less than its changes did is SUMMARY_MISMATCH", async () => {
    const { files } = await setup();
    const inflated = await edited(files, "history/revisions.jsonl", (l) => l.map((r) => (r.seq === 2 ? setJson(r, "summary", { ...r.summary, nodesAdded: 41 }) : r)));
    const result = await validateArchiveFiles(inflated);
    expect(codes(result)).toEqual(["SUMMARY_MISMATCH"]);
    expect(result.diagnostics[0]!.path).toContain("/summary/nodesAdded");
  });

  it("recomputes inputPatchHash from the original operations (HASH_MISMATCH)", async () => {
    const { files } = await setup();
    const forgedHash = await edited(files, "proposals/proposals.jsonl", (l) => l.map((r, i) => (i === 0 ? { ...r, inputPatchHash: "0".repeat(64) } : r)));
    expect(codes(await validateArchiveFiles(forgedHash))).toEqual(["HASH_MISMATCH"]);
    const swapped = await edited(files, "proposals/operations.jsonl", (l) => l.map((r) => (r.id === "f-e1" ? setJson(r, "originalPayload", { ...r.originalPayload, node: { ...(r.originalPayload.node ?? {}), title: "different" } }) : r)));
    expect(codes(await validateArchiveFiles(swapped))).toContain("HASH_MISMATCH");
  });

  it("checks the decision of every operation against its proposal", async () => {
    const { files, mixed } = await setup();
    // An undecided operation cannot carry a commit.
    const committedPending = await edited(files, "proposals/operations.jsonl", (l) => {
      const accepted = l.find((r) => r.status === "accepted" && r.committedRevisionId)!;
      return l.map((r) => (r.proposalId === mixed.proposal.id && r.status === "rejected" ? { ...r, committedRevisionId: accepted.committedRevisionId } : r));
    });
    expect(codes(await validateArchiveFiles(committedPending))).toContain("PROPOSAL_INCONSISTENT");
    // A decision cannot point at the review-log entry of another proposal.
    const elsewhere = await edited(files, "proposals/operations.jsonl", (l) => {
      const other = jsonl(files, "proposals/review-log.jsonl").find((r) => r.proposalId !== mixed.proposal.id)!;
      return l.map((r) => (r.proposalId === mixed.proposal.id && r.status === "rejected" ? setJson(r, "decision", { ...r.decision, reviewLogId: other.id }) : r));
    });
    expect(codes(await validateArchiveFiles(elsewhere))).toContain("PROPOSAL_INCONSISTENT");
    // A rejected operation without a decision.
    const undecided = await edited(files, "proposals/operations.jsonl", (l) => l.map((r) => (r.proposalId === mixed.proposal.id && r.status === "rejected" ? setJson(r, "decision", null) : r)));
    expect(codes(await validateArchiveFiles(undecided))).toContain("PROPOSAL_INCONSISTENT");
  });

  it("keeps draft rows to the add_* operations of open proposals", async () => {
    const { files, seed } = await setup();
    const reopened = await edited(files, "proposals/proposals.jsonl", (l) => l.map((r) => (r.id === seed.openProposalId ? { ...r, status: "discarded" } : r)));
    expect(codes(await validateArchiveFiles(reopened))).toContain("PROPOSAL_INCONSISTENT");
    const ghost = await edited(files, "graph/nodes.jsonl", (l) => l.map((r) => (r.id === "f-open-node" ? { ...r, id: "zzz-ghost-draft" } : r)).sort((a, b) => (a.id < b.id ? -1 : 1)));
    const result = await validateArchiveFiles(ghost);
    expect(codes(result)).toContain("PROPOSAL_INCONSISTENT");
  });

  it("refuses a link between a revision and a review-log entry or proposal that is not its own", async () => {
    const { files } = await setup();
    const log = jsonl(files, "proposals/review-log.jsonl");
    const revisions = jsonl(files, "history/revisions.jsonl");
    const target = revisions.find((r) => r.kind === "proposal" && r.reviewLogId)!;
    const other = log.find((e) => e.id !== target.reviewLogId && e.proposalId !== target.proposalId)!;
    const crossed = await edited(files, "history/revisions.jsonl", (l) => l.map((r) => (r.id === target.id ? { ...r, reviewLogId: other.id } : r)));
    expect(codes(await validateArchiveFiles(crossed))).toContain("PROPOSAL_INCONSISTENT");
  });

  it("finds a copiedFromTurnId cycle (REFERENCE_CYCLE)", async () => {
    const { files } = await setup();
    const looped = await edited(files, "conversations/turns.jsonl", (l) => l.map((r, i) => (i === 0 ? { ...r, copiedFromTurnId: r.id } : r)));
    expect(codes(await validateArchiveFiles(looped))).toContain("REFERENCE_CYCLE");
  });

  it("does not run the deep checks on an archive that fails the structural ones, and says what it did not check", async () => {
    const { files } = await setup();
    const broken = await edited(files, "graph/nodes.jsonl", (l) => [...l, l[0]!]);
    const result = await validateArchiveFiles(broken);
    expect(result.valid).toBe(false);
    expect(result.level).toBe("structural");
    expect(result.deferred).toEqual(["history-replay", "proposal-consistency", "summaries", "historical-references"]);
  });

  it("bounds the replay work as a limit (413 at the API), never by skipping a check", async () => {
    const { files } = await setup();
    const result = await validateArchiveFiles(files, { limits: { ...API_LIMITS, replayWork: 10 } });
    expect(result.valid).toBe(false);
    expect(result.diagnostics.map((d) => d.code)).toEqual(["LIMIT_EXCEEDED"]);
    expect(result.diagnostics[0]!.limit).toEqual({ name: "replayWork", max: 10 });
    expect(result.deferred).toEqual(["summaries"]);
  });

  it("hashes only the operations a proposal was created with: a draft grown by hand is valid", async () => {
    const { files, handmade } = await setup();
    const ops = jsonl(files, "proposals/operations.jsonl").filter((o) => o.proposalId === handmade.proposal.id);
    expect(ops.some((o) => o.originalKind === "hand")).toBe(true);
    expect((await validateArchiveFiles(files)).diagnostics).toEqual([]);
    // Operations recorded with a hash but a hash that is missing is only legitimate without operations.
    const unhashed = await edited(files, "proposals/proposals.jsonl", (l) => l.map((r) => (r.id === handmade.proposal.id ? { ...r, inputPatchHash: null } : r)));
    expect(codes(await validateArchiveFiles(unhashed))).toEqual(["HASH_MISMATCH"]);
  });

  it("accepts the attribution basis that migration 0006 backfilled without touching history, and nothing else", async () => {
    const { files } = await setup();
    const structural = { generationType: "import", sourceId: jsonl(files, "sources/sources.jsonl")[0]!.id, capabilityId: "structural-import" };
    const claim = { origin: "personal", speaker: null, evidence: "Inherited from personal source" };
    // The history as it stood before 0006: structural import provenance, no `basis`; only the row carries the backfill.
    const target = jsonl(files, "graph/nodes.jsonl").find((n) => n.proposalId === null)!;
    const retrofit = async (basis: string): Promise<ArchiveFiles> => {
      const asSnapshot = (state: Rec | null) => (state && state.id === target.id ? { ...state, authorship: "human", provenance: structural, claimAttribution: claim } : state);
      const history = await edited(files, "history/revision-changes.jsonl", (l) => l.map((r) => (r.entityType === "node" && r.entityId === target.id ? setJson(setJson(r, "before", asSnapshot(r.before)), "after", asSnapshot(r.after)) : r)));
      return edited(history, "graph/nodes.jsonl", (l) => l.map((r) => (r.id === target.id ? { ...setJson(r, "provenance", structural), authorship: "human", claimOrigin: "personal", claimSpeaker: null, claimEvidence: claim.evidence, claimBasis: basis } : r)));
    };
    expect((await validateArchiveFiles(await retrofit("source"))).diagnostics).toEqual([]);
    // A basis the node's own evidence does not support is a change of attribution, not a backfill.
    expect(codes(await validateArchiveFiles(await retrofit("merge")))).toEqual(["HISTORY_MISMATCH"]);
  });

  it("pairs operations, decisions, revisions and review-log entries in both directions", async () => {
    const { files, mixed } = await setup();
    const log = jsonl(files, "proposals/review-log.jsonl");
    const ops = jsonl(files, "proposals/operations.jsonl");
    const revisions = jsonl(files, "history/revisions.jsonl");
    // An accepted operation whose decision is another entry of the same proposal.
    const decide = log.filter((e) => e.proposalId === mixed.proposal.id);
    const swapped = await edited(files, "proposals/operations.jsonl", (l) =>
      l.map((r) => (r.proposalId === mixed.proposal.id && r.status === "accepted" ? setJson(r, "decision", { ...r.decision, reviewLogId: decide.find((e) => e.id !== r.decision.reviewLogId)?.id ?? "zzz" }) : r)),
    );
    expect(codes(await validateArchiveFiles(swapped))).toEqual(expect.arrayContaining(["PROPOSAL_INCONSISTENT"]));
    // A revision that its review-log entry does not name back.
    const target = revisions.find((r) => r.kind === "proposal" && r.proposalId === mixed.proposal.id)!;
    const orphan = await edited(files, "proposals/review-log.jsonl", (l) => l.map((e) => (e.id === target.reviewLogId ? { ...e, revisionId: null } : e)));
    expect(codes(await validateArchiveFiles(orphan))).toContain("PROPOSAL_INCONSISTENT");
    // Two revisions claiming one decision.
    const other = revisions.find((r) => r.kind === "proposal" && r.id !== target.id)!;
    const shared = await edited(files, "history/revisions.jsonl", (l) => l.map((r) => (r.id === other.id ? { ...r, reviewLogId: target.reviewLogId, proposalId: target.proposalId } : r)));
    expect(codes(await validateArchiveFiles(shared))).toContain("PROPOSAL_INCONSISTENT");
    // A change attributed to an operation that was rejected, or committed elsewhere.
    const rejected = ops.find((o) => o.status === "rejected" && o.proposalId === mixed.proposal.id)!;
    const blamed = await edited(files, "history/revision-changes.jsonl", (l) => {
      const change = l.find((r) => r.revisionId === target.id)!;
      return l.map((r) => (r === change ? { ...r, opId: rejected.id } : r));
    });
    expect(codes(await validateArchiveFiles(blamed))).toContain("HISTORY_MISMATCH");
    // Review slots without a gap.
    const gap = await edited(files, "proposals/review-log.jsonl", (l) => l.map((e) => (e.id === decide[decide.length - 1]!.id ? { ...e, seq: e.seq + 5 } : e)));
    expect(codes(await validateArchiveFiles(gap))).toContain("PROPOSAL_INCONSISTENT");
  });

  it("types every change and its cause before replaying it", async () => {
    const { files } = await setup();
    const bogus = await edited(files, "history/revision-changes.jsonl", (l) => l.map((r, i) => (i === l.length - 1 ? { ...r, entityType: "bogus" } : r)));
    expect(codes(await validateArchiveFiles(bogus))).toEqual(["HISTORY_MISMATCH"]);
    const wrongKind = await edited(files, "history/revision-changes.jsonl", (l) => l.map((r, i) => (i === l.length - 1 ? setJson({ ...r, changeKind: "deleted" }, "after", r.after ?? {}) : r)));
    expect(codes(await validateArchiveFiles(wrongKind))).toContain("HISTORY_MISMATCH");
    const badCause = await edited(files, "history/revision-changes.jsonl", (l) => {
      const target = l.find((r) => r.opId === "f-e1" && r.entityType === "edge") ?? l.find((r) => r.opId === "f-e1")!;
      return l.map((r) => (r === target ? setJson(r, "cause", { opIds: "f-e1" }) : r));
    });
    expect(codes(await validateArchiveFiles(badCause))).toContain("HISTORY_MISMATCH");
    const statusOnEdge = await edited(files, "history/revision-changes.jsonl", (l) => {
      const target = l.find((r) => r.opId === "f-e1-edge")!;
      return l.map((r) => (r === target ? setJson(r, "cause", { opIds: ["f-e1-edge", "f-e1"], statusOpIds: ["f-e1"] }) : r));
    });
    expect(codes(await validateArchiveFiles(statusOnEdge))).toContain("HISTORY_MISMATCH");
  });

  it("resolves what operations target against the history: never-existing and not-yet-existing targets are refused", async () => {
    const { files, seed } = await setup();
    const ghost = await edited(files, "proposals/operations.jsonl", (l) => l.map((r) => (r.kind === "update_node" && r.status === "pending" ? setJson(r, "payload", { ...r.payload, nodeId: "zzz-never-existed" }) : r)));
    expect(codes(await validateArchiveFiles(ghost))).toContain("UNKNOWN_REFERENCE");
    // An accepted operation cannot target a node that only came into being after its commit.
    const ops = jsonl(files, "proposals/operations.jsonl");
    const accepted = ops.find((o) => o.status === "accepted" && o.kind === "attach_source")!;
    const later = await edited(files, "proposals/operations.jsonl", (l) => l.map((r) => (r.id === accepted.id ? setJson(r, "payload", { ...r.payload, nodeId: "m-node-1" }) : r)));
    expect(codes(await validateArchiveFiles(later))).toContain("UNKNOWN_REFERENCE");
    void seed;
  });

  it("validates the shape of a recorded summary", async () => {
    const { files } = await setup();
    const none = await edited(files, "history/revisions.jsonl", (l) => l.map((r) => (r.seq === 1 ? setJson(r, "summary", [1]) : r)));
    expect(codes(await validateArchiveFiles(none))).toContain("SUMMARY_MISMATCH");
    const odd = await edited(files, "history/revisions.jsonl", (l) => l.map((r) => (r.seq === 1 ? setJson(r, "summary", { ...r.summary, nodesAdded: "1", extra: 1 }) : r)));
    const result = await validateArchiveFiles(odd);
    expect(codes(result)).toEqual(["SUMMARY_MISMATCH"]);
    expect(result.diagnostics.length).toBeGreaterThanOrEqual(2);
  });

  it("counts the real replay work, including churn on a small graph, and keeps the unrun check in `deferred`", async () => {
    const { files } = await setup();
    const changes = jsonl(files, "history/revision-changes.jsonl").length;
    const result = await validateArchiveFiles(files, { limits: { ...API_LIMITS, replayWork: changes } });
    expect(result.diagnostics.map((d) => d.code)).toEqual(["LIMIT_EXCEEDED"]);
    expect(result.level).toBe("structural");
    expect(result.deferred).toEqual(["summaries"]);
  });

  it("a database upgraded through 0006: real structural-import history without `basis`, rows backfilled, stays valid after an edit", async () => {
    const db = new NodeSqliteDatabase();
    const repo = new SqlGraphRepository(db);
    const proposal = await importSource(repo, new HeuristicExtractor(), { kind: "markdown", name: "notes.md", content: "# Topic\nQ: Is it real?\n- Hypothesis: thin liquidity\n  - Evidence: spreads widen at night" });
    await repo.decideOperations(proposal.id, { accept: "all", idempotencyKey: "import-1" });
    // The state 0006 leaves behind: no #6 snapshot knows `basis`, the rows carry the backfilled value.
    const strip = (column: string) => `UPDATE graph_revision_changes SET ${column} = json_remove(${column}, '$.claimAttribution.basis') WHERE entity_type = 'node' AND ${column} IS NOT NULL`;
    db.db.exec(`${strip("before")}; ${strip("after")}; UPDATE nodes SET claim_basis = 'source' WHERE json_extract(provenance, '$.generationType') = 'import'`);
    const backfilled = db.db.prepare(`SELECT COUNT(*) AS n FROM nodes WHERE claim_basis = 'source'`).get() as { n: number };
    expect(backfilled.n).toBeGreaterThan(0);
    const deps = { db, workspaceId: "default", repo, namespaces: new SqlNamespaceStore(db) };
    expect((await validateArchiveFiles((await exportArchiveFiles(deps, { deterministic: true })).files)).diagnostics).toEqual([]);
    // After the first edit the new snapshot carries the basis; the chain stays explainable.
    const node = (await repo.getGraph()).nodes.find((n) => n.claimAttribution.basis === "source")!;
    await repo.updateNode(node.id, { body: "edited after the upgrade" });
    expect((await validateArchiveFiles((await exportArchiveFiles(deps, { deterministic: true })).files)).diagnostics).toEqual([]);
  });

  it("requires the decide that accepted an operation, keeps `legacy` as audit only, and accepts a real legacy acceptance", async () => {
    const { files, mixed } = await setup();
    const nameless = await edited(files, "proposals/operations.jsonl", (l) =>
      l.map((r) => (r.proposalId === mixed.proposal.id && r.status === "accepted" ? setJson(r, "decision", { at: r.decision.at, legacy: true }) : r)),
    );
    expect(codes(await validateArchiveFiles(nameless))).toContain("PROPOSAL_INCONSISTENT");
    const notDecide = await edited(files, "proposals/review-log.jsonl", (l) => {
      const entry = jsonl(files, "history/revisions.jsonl").find((r) => r.kind === "proposal" && r.proposalId === mixed.proposal.id)!.reviewLogId;
      return l.map((e) => (e.id === entry ? { ...e, action: "edit" } : e));
    });
    expect(codes(await validateArchiveFiles(notDecide))).toContain("PROPOSAL_INCONSISTENT");

    // A pre-0004 open proposal (no operations, no base) accepted through the legacy endpoint: operations are synthesized
    // as pending with `legacy: true`, and accepting them still records this decide.
    const db = new NodeSqliteDatabase();
    const repo = new SqlGraphRepository(db);
    await seedGraphF(repo);
    const created = await repo.createPatchProposal({
      source: { kind: "text", origin: "personal", name: "legacy.txt", content: "legacy proposal" },
      domain: "chips",
      inputKind: "patch",
      operations: [{ opId: "l-1", kind: "add_node", node: { id: "l-node-1", type: "question", title: "Legacy draft", domain: "chips", generationType: "human" } }],
    });
    db.db.prepare(`DELETE FROM proposal_operations WHERE proposal_id = ?`).run(created.proposal.id);
    db.db.prepare(`DELETE FROM proposal_review_log WHERE proposal_id = ?`).run(created.proposal.id);
    db.db.prepare(`UPDATE proposals SET base_revision_seq = NULL, input_base_revision_seq = NULL, review_base_revision_seq = NULL, input_patch_hash = NULL WHERE id = ?`).run(created.proposal.id);
    await repo.acceptProposal(created.proposal.id, ["l-node-1"]);
    const legacy = await exportArchiveFiles({ db, workspaceId: "default", repo, namespaces: new SqlNamespaceStore(db) }, { deterministic: true });
    expect(jsonl(legacy.files, "proposals/operations.jsonl").some((o) => o.proposalId === created.proposal.id && o.decision?.legacy === true && o.status === "accepted")).toBe(true);
    expect((await validateArchiveFiles(legacy.files)).diagnostics).toEqual([]);
  });

  it("a proposal with only hand-made operations still has a hash to check", async () => {
    const { files, handmade } = await setup();
    const handOnly = await edited(files, "proposals/operations.jsonl", (l) => l.map((r) => (r.proposalId === handmade.proposal.id ? { ...r, originalKind: "hand" } : r)));
    const unhashed = await edited(handOnly, "proposals/proposals.jsonl", (l) => l.map((r) => (r.id === handmade.proposal.id ? { ...r, inputPatchHash: null } : r)));
    expect(codes(await validateArchiveFiles(unhashed))).toContain("HASH_MISMATCH");
  });

  it("resolves original payloads against the input base, edge endpoints and evidence anchors against the history", async () => {
    const { files } = await setup();
    const ops = jsonl(files, "proposals/operations.jsonl");
    // The immutable original names a node that only exists after the input base.
    const open = ops.find((o) => o.id === "o-2")!;
    const future = await edited(files, "proposals/operations.jsonl", (l) => l.map((r) => (r.id === open.id ? setJson(r, "originalPayload", { ...r.originalPayload, nodeId: "m-node-1" }) : r)));
    expect(result(await validateArchiveFiles(future))).toContain("UNKNOWN_REFERENCE");
    // An original add_edge whose endpoint was never part of the base.
    const addEdge = ops.find((o) => o.id === "f-e1-edge")!;
    const ghostEnd = await edited(files, "proposals/operations.jsonl", (l) => l.map((r) => (r.id === addEdge.id ? setJson(r, "originalPayload", { ...r.originalPayload, edge: { ...r.originalPayload.edge, targetId: "zzz-ghost" } }) : r)));
    expect(result(await validateArchiveFiles(ghostEnd))).toContain("UNKNOWN_REFERENCE");
    // A snapshot edge hanging on a node that does not exist at its revision (the node of a later revision).
    const changes = jsonl(files, "history/revision-changes.jsonl");
    const late = changes.find((c) => c.entityType === "node" && c.changeKind === "created" && c.seq > 10)!;
    const edgeChange = changes.find((c) => c.entityType === "edge" && c.changeKind === "created")!;
    const dangling = await edited(files, "history/revision-changes.jsonl", (l) => l.map((r) => (r === l.find((x) => x.id === edgeChange.id) ? setJson(r, "after", { ...r.after, targetId: late.entityId }) : r)));
    expect(result(await validateArchiveFiles(dangling))).toContain("UNKNOWN_REFERENCE");
    // An accepted attach_source naming an anchor that its revision never wrote.
    const attach = ops.find((o) => o.id === "s-attach")!;
    const noAnchor = await edited(files, "proposals/operations.jsonl", (l) => l.map((r) => (r.id === attach.id ? setJson(r, "payload", { ...r.payload, anchorId: "zzz-no-anchor" }) : r)));
    expect(result(await validateArchiveFiles(noAnchor))).toContain("UNKNOWN_REFERENCE");
  });
});

const result = (r: { diagnostics: Array<{ code: string }> }) => r.diagnostics.map((d) => d.code);

describe("deep validation accepts every state the real write paths reach (spec §6.2)", () => {
  const exportAndValidate = async (db: NodeSqliteDatabase, repo: SqlGraphRepository) => {
    try {
      const { files } = await exportArchiveFiles({ db, workspaceId: "default", repo, namespaces: new SqlNamespaceStore(db) }, { deterministic: true });
      return validateArchiveFiles(files);
    } catch (e) {
      // An export that refuses its own data is a failed check, with the reasons.
      const diagnostics = (e as { details?: { diagnostics?: unknown[] } }).details?.diagnostics;
      if (diagnostics) return { diagnostics } as { diagnostics: unknown[] };
      throw e;
    }
  };

  it("after each of the review activities: edits, merge-candidate rewrite with edges, partial accept, manual delete, refresh, rejection", async () => {
    const db = new NodeSqliteDatabase();
    const repo = new SqlGraphRepository(db, { now: () => new Date("2026-12-08T10:00:00.000Z") });
    const seed = await seedGraphA(repo);
    const patch = buildInputBPatch(seed);
    patch.operations.push({ opId: "op-add-dup", kind: "add_node", node: { id: "node-dup", type: "hypothesis", title: "Packaging limits HBM" } });
    patch.operations.push({ opId: "op-edge-dup", kind: "add_edge", edge: { id: "edge-dup", sourceId: "node-dup", targetId: seed.q.id, type: "led_to", generationType: "ai_extracted" }, dependsOn: ["op-add-dup"] });
    patch.mergeCandidates = [{ proposedNodeId: "node-dup", existingNodeId: seed.h.id, likelihood: 0.8, reason: "same idea" }];
    const { proposal } = await repo.createPatchProposal(patch);
    const id = proposal.id;
    const check = async (step: string) => expect((await exportAndValidate(db, repo)).diagnostics, step).toEqual([]);
    await check("0 created");
    await repo.editOperation(id, "op-add-e2", { node: { title: "Edited title", body: "Edited body" }, idempotencyKey: "s1" });
    await check("1 edit add_node");
    await repo.editOperation(id, "op-edge-q-e1", { edge: { sourceId: seed.h.id, targetId: seed.q.id }, idempotencyKey: "s2" });
    await check("2 edit add_edge endpoints");
    await repo.editOperation(id, "op-attach-e1", { op: { anchor: { lineStart: 1, lineEnd: 2, quote: "re-cut quote" } }, idempotencyKey: "s3" });
    await check("3 edit attach_source anchor");
    await repo.resolveMergeCandidate(id, "node-dup", seed.h.id, "merge");
    await check("4 merge-candidate rewrite");
    await repo.decideOperations(id, { accept: ["op-add-e2"], idempotencyKey: "s5" });
    await check("5 partial accept");
    await repo.updateNode("node-e2-stable", { title: "Manual rename" });
    await repo.deleteNode("node-e2-stable");
    await check("6 manual edit and delete");
    await repo.refreshProposal(id, { idempotencyKey: "s7" });
    await check("7 refresh");
    const open = (await repo.getProposal(id)).operations.filter((o) => o.status === "pending" || o.status === "conflict");
    await repo.decideOperations(id, { reject: open.map((o) => o.id), idempotencyKey: "s8" });
    await check("8 finish review");
  });

  it("an attach_source accepted in the same batch that removes its target has no effect and no anchor", async () => {
    const db = new NodeSqliteDatabase();
    const repo = new SqlGraphRepository(db);
    const seed = await seedGraphA(repo);
    const { proposal } = await repo.createPatchProposal({
      source: { kind: "text", origin: "personal", name: "batch.txt", content: "remove then attach" },
      domain: "chips",
      inputKind: "patch",
      operations: [
        { opId: "b-remove", kind: "remove_node", nodeId: seed.e1.id },
        { opId: "b-attach", kind: "attach_source", nodeId: seed.e1.id, anchor: { lineStart: 1, lineEnd: 1, quote: "remove then attach" }, dependsOn: ["b-remove"] },
      ],
    } as any);
    await repo.decideOperations(proposal.id, { accept: "all", idempotencyKey: "batch-1" });
    const after = (await repo.getProposal(proposal.id)).operations.map((o) => o.status);
    expect(after.every((status) => status === "accepted")).toBe(true);
    expect((await exportAndValidate(db, repo)).diagnostics).toEqual([]);
  });

  it("a pending attach_source whose target was deleted by hand becomes a conflict without its draft anchor", async () => {
    const db = new NodeSqliteDatabase();
    const repo = new SqlGraphRepository(db);
    const seed = await seedGraphA(repo);
    const { proposal } = await repo.createPatchProposal({
      source: { kind: "text", origin: "personal", name: "attach.txt", content: "evidence line" },
      domain: "chips",
      inputKind: "patch",
      operations: [{ opId: "c-attach", kind: "attach_source", nodeId: seed.e1.id, anchor: { lineStart: 1, lineEnd: 1, quote: "evidence line" } }],
    } as any);
    await repo.deleteNode(seed.e1.id);
    await repo.refreshProposal(proposal.id, { idempotencyKey: "refresh-c" });
    expect((await repo.getProposal(proposal.id)).operations.map((o) => o.status)).toEqual(["conflict"]);
    expect((await exportAndValidate(db, repo)).diagnostics).toEqual([]);
  });

  it("requires the anchor of an effective attach to be created by that operation, not merely present in the revision", async () => {
    const db = new NodeSqliteDatabase();
    const repo = new SqlGraphRepository(db);
    const seed = await seedGraphF(repo);
    void seed;
    const { files } = await exportArchiveFiles({ db, workspaceId: "default", repo, namespaces: new SqlNamespaceStore(db) }, { deterministic: true });
    const change = jsonl(files, "history/revision-changes.jsonl").find((c) => c.entityType === "anchor" && c.opId === "s-attach")!;
    expect(change.changeKind).toBe("created");
    const unattributed = await edited(files, "history/revision-changes.jsonl", (l) => l.map((r) => (r.id === change.id ? { ...r, opId: null } : r)));
    expect(result(await validateArchiveFiles(unattributed))).toContain("UNKNOWN_REFERENCE");
    const otherOp = await edited(files, "history/revision-changes.jsonl", (l) => l.map((r) => (r.id === change.id ? { ...r, opId: "s-e2" } : r)));
    expect(result(await validateArchiveFiles(otherOp))).toContain("UNKNOWN_REFERENCE");
    const updated = await edited(files, "history/revision-changes.jsonl", (l) => l.map((r) => (r.id === change.id ? setJson({ ...r, changeKind: "updated" }, "before", r.after) : r)));
    expect(result(await validateArchiveFiles(updated))).toContain("UNKNOWN_REFERENCE");
  });

  it("a pending add_edge may only be missing its draft row when one of its endpoints is gone", async () => {
    const db = new NodeSqliteDatabase();
    const repo = new SqlGraphRepository(db);
    const seed = await seedGraphA(repo);
    const { proposal } = await repo.createPatchProposal(buildInputBPatch(seed));
    const refused = async () => {
      try {
        const { files } = await exportArchiveFiles({ db, workspaceId: "default", repo, namespaces: new SqlNamespaceStore(db) }, { deterministic: true });
        return (await validateArchiveFiles(files)).diagnostics.map((d) => d.code);
      } catch (e) {
        return ((e as { details?: { diagnostics?: Array<{ code: string }> } }).details?.diagnostics ?? []).map((d) => d.code);
      }
    };
    expect(await refused()).toEqual([]);
    // Both endpoints (Q and E1) still exist, yet the draft edge row is gone: nothing explains it.
    db.db.prepare(`DELETE FROM edges WHERE id = 'edge-q-e1-stable' AND proposal_id = ?`).run(proposal.id);
    expect(await refused()).toContain("PROPOSAL_INCONSISTENT");
  });

  it("a hand-made draft edge removed by deleting its accepted endpoint is explained by that endpoint, edited or not", async () => {
    const db = new NodeSqliteDatabase();
    const repo = new SqlGraphRepository(db);
    const seed = await seedGraphA(repo);
    await repo.createPatchProposal({
      source: { kind: "text", origin: "personal", name: "hand-edge.txt", content: "draft with a hand-made edge" },
      domain: "chips",
      inputKind: "patch",
      operations: [{ opId: "he-1", kind: "add_node", node: { id: "he-node-1", type: "question", title: "Draft end", domain: "chips", generationType: "human" } }],
    });
    await repo.createEdge({ sourceId: "he-node-1", targetId: seed.e1.id, type: "supports" } as any);
    const run = async () => {
      try {
        const { files } = await exportArchiveFiles({ db, workspaceId: "default", repo, namespaces: new SqlNamespaceStore(db) }, { deterministic: true });
        const checked = await validateArchiveFiles(files);
        return { diagnostics: checked.diagnostics, deferred: checked.deferred };
      } catch (e) {
        return { diagnostics: (e as { details?: { diagnostics?: unknown[] } }).details?.diagnostics ?? [String(e)], deferred: [] as string[] };
      }
    };
    expect((await run()).diagnostics).toEqual([]);
    await repo.deleteNode(seed.e1.id); // takes the draft edge away, keeps its pending operation
    const after = await run();
    expect(after.diagnostics).toEqual([]);
    expect(after.deferred).toEqual([]);
  });

  it("malformed fields are diagnosed, never thrown on", async () => {
    const { files } = await setup();
    const change = jsonl(files, "history/revision-changes.jsonl").find((c) => c.entityType === "anchor" && c.opId === "s-attach")!;
    const hostile = await edited(files, "history/revision-changes.jsonl", (l) => l.map((r) => (r.id === change.id ? setJson(r, "cause", { opIds: 5, statusOpIds: { a: 1 } }) : r)));
    expect(result(await validateArchiveFiles(hostile))).toContain("HISTORY_MISMATCH");
    const deps = await edited(files, "proposals/operations.jsonl", (l) => l.map((r, i) => (i % 2 === 0 ? setJson(setJson(r, "dependsOn", "not-a-list"), "decision", 7) : setJson(r, "payload", null))));
    const depsResult = await validateArchiveFiles(deps);
    expect(depsResult.valid).toBe(false);
    const states = await edited(files, "history/revision-changes.jsonl", (l) => l.map((r, i) => (i % 3 === 0 ? setJson(setJson(r, "before", "text"), "after", [1]) : r)));
    expect((await validateArchiveFiles(states)).valid).toBe(false);
  });

  it("a re-pointed draft edge is judged by its current endpoints: losing the original one explains nothing", async () => {
    const db = new NodeSqliteDatabase();
    const repo = new SqlGraphRepository(db);
    const seed = await seedGraphA(repo);
    const { proposal } = await repo.createPatchProposal(buildInputBPatch(seed));
    // Created as Q -> E1, re-pointed to H -> E1; the original source Q goes away, both current endpoints stay.
    await repo.editOperation(proposal.id, "op-edge-q-e1", { edge: { sourceId: seed.h.id, targetId: seed.e1.id }, idempotencyKey: "repoint" });
    await repo.deleteNode(seed.q.id);
    const diagnostics = async () => {
      try {
        const { files } = await exportArchiveFiles({ db, workspaceId: "default", repo, namespaces: new SqlNamespaceStore(db) }, { deterministic: true });
        const checked = await validateArchiveFiles(files);
        return { codes: checked.diagnostics.map((d) => d.code), deferred: checked.deferred };
      } catch (e) {
        return { codes: ((e as { details?: { diagnostics?: Array<{ code: string }> } }).details?.diagnostics ?? []).map((d) => d.code), deferred: [] as string[] };
      }
    };
    expect(await diagnostics()).toEqual({ codes: [], deferred: [] });
    db.db.prepare(`DELETE FROM edges WHERE id = 'edge-q-e1-stable' AND proposal_id = ?`).run(proposal.id);
    expect((await diagnostics()).codes).toContain("PROPOSAL_INCONSISTENT");
  });
});
