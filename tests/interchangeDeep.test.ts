import { describe, expect, it } from "vitest";
import { exportArchiveFiles } from "../src/interchange/archive/build";
import { entryDigest, manifestDigestOf, recordContentDigest } from "../src/interchange/archive/manifest";
import { validateArchiveFiles } from "../src/interchange/archive/validate";
import type { ArchiveFiles } from "../src/interchange/archive/zip";
import { canonicalize } from "../src/interchange/canonical";
import { API_LIMITS } from "../src/interchange/limits";
import { SqlGraphRepository } from "../src/storage/sqlGraphRepository";
import { SqlNamespaceStore } from "../src/storage/sqlWorkspaceStore";
import { completionFor, textPlan } from "./conversationHelpers";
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
  await repo.decideOperations(mixed.proposal.id, { accept: ["m-1"], reject: ["m-2", "m-3"], idempotencyKey: "mixed-1" });
  const gone = await repo.createPatchProposal({
    source: { kind: "text", origin: "personal", name: "gone.txt", content: "to discard" },
    domain: "chips",
    inputKind: "patch",
    operations: [{ opId: "g-1", kind: "add_node", node: { id: "g-node-1", type: "question", title: "Never", domain: "chips", generationType: "human" } }],
  });
  await repo.discardProposal(gone.proposal.id, { idempotencyKey: "gone-1" });
  const admitted = await repo.conversation.admitTurn(textPlan("c1", "Hypothesis: onboarding is too long"));
  const head = await repo.getHead();
  await repo.conversation.completeTurnWithProposal(completionFor(admitted.turn.id, 1, admitted.sources[0]!.id, head.seq, ["Onboarding is too long"]));
  const deps = { db, workspaceId: "default", repo, namespaces: new SqlNamespaceStore(db) };
  const { files } = await exportArchiveFiles(deps, { deterministic: true });
  return { db, repo, seed, deps, files, mixed };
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
  });
});
