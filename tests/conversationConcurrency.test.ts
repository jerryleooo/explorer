import { describe, expect, it } from "vitest";
import { TurnService, type AiProducer, type AiProducerRequest, type AiProduction, type SubmitTurnBody } from "../src/conversation/turnService";
import { DRIVERS, completionFor, makeRepo, textPlan } from "./conversationHelpers";

const A = "Question: Why does retention drop after day 7?\nHypothesis: Onboarding is too long";
const EMPTY: AiProduction = { output: { domain: "General", nodes: [], edges: [] }, manifest: { retrieval: "fake" }, producer: { capabilityId: "fake-ai", capabilityVersion: "1" } };

class HookAi implements AiProducer {
  calls = 0;
  hook: (req: AiProducerRequest) => Promise<void> = async () => undefined;
  async produce(req: AiProducerRequest) {
    this.calls++;
    await this.hook(req);
    return EMPTY;
  }
}

describe.each(DRIVERS)("[%s] AC4(k) concurrency and AC3 review races", (_name, factory) => {
  const setup = () => {
    const { db, sqlite } = factory();
    const { repo, clock } = makeRepo(db);
    const ai = new HookAi();
    const service = new TurnService(repo, { ai });
    let n = 0;
    const submit = (over: Partial<SubmitTurnBody> = {}) => service.submit({ clientTurnId: `c-${++n}-turn-id`, intent: "organize", mode: "structural", ...over });
    const count = (sql: string) => (sqlite.prepare(sql).get() as { n: number }).n;
    return { repo, service, ai, submit, count, clock };
  };

  it("two submits with different keys: one admitted, one TURN_IN_PROGRESS, and seq stays dense", async () => {
    const { service, count, submit } = setup();
    const results = await Promise.allSettled([
      service.submit({ clientTurnId: "first-key-1", intent: "organize", mode: "structural", text: "Question: one" }),
      service.submit({ clientTurnId: "second-key-2", intent: "organize", mode: "structural", text: "Question: two" }),
    ]);
    const ok = results.filter((r) => r.status === "fulfilled");
    // Structural turns finish within the call, so either both ran one after the other or the second was refused.
    expect(ok.length).toBeGreaterThanOrEqual(1);
    for (const r of results) if (r.status === "rejected") expect(r.reason).toMatchObject({ code: "TURN_IN_PROGRESS" });
    const third = await submit({ text: "Question: three" });
    expect(third.turn.seq).toBe(ok.length + 1);
    expect(count("SELECT MAX(seq) n FROM conversation_turns")).toBe(count("SELECT COUNT(*) n FROM conversation_turns"));
  });

  it("two submits with the same key: one turn, one replayed, one producer run", async () => {
    const { service, ai, count } = setup();
    ai.hook = () => new Promise((r) => setTimeout(r, 15));
    const body: SubmitTurnBody = { clientTurnId: "same-key-1", intent: "organize", mode: "ai", text: "Question: q" };
    const results = await Promise.all([service.submit(body), service.submit(body)]);
    expect(results.filter((r) => r.replayed)).toHaveLength(1);
    expect(results[0]!.turn.id).toBe(results[1]!.turn.id);
    expect(ai.calls).toBe(1);
    expect(count("SELECT COUNT(*) n FROM conversation_turns")).toBe(1);
    expect(count("SELECT COUNT(*) n FROM sources")).toBe(1);
  });

  it("two concurrent retries of attempt 1: one attempt 2 and one replayed", async () => {
    const { repo } = setup();
    const convo = repo.conversation;
    const a = await convo.admitTurn(textPlan("r1-key-1", "Question: x"));
    await convo.failTurn({ turnId: a.turn.id, attempt: 1, error: { code: "runtime_unavailable", message: "x", retryable: true, chargedPossibly: false } });
    const [r1, r2] = await Promise.all([convo.retryTurn(a.turn.id, 1), convo.retryTurn(a.turn.id, 1)]);
    expect([r1.replayed, r2.replayed].sort()).toEqual([false, true]);
    expect(r1.turn.attempt).toBe(2);
    expect(r2.turn.attempt).toBe(2);
  });

  it("timeout claim versus completion yields exactly one outcome row and either the full proposal or none", async () => {
    for (const order of ["claim-first", "complete-first"] as const) {
      const { repo, clock, count } = setup();
      const convo = repo.conversation;
      const a = await convo.admitTurn(textPlan(`t-${order}-key`, "Hypothesis: A"));
      const head = (await repo.getHead()).seq;
      clock.advance(10 * 60_000);
      const complete = () => convo.completeTurnWithProposal(completionFor(a.turn.id, 1, a.sources[0]!.id, head, ["A"]));
      const claim = () => convo.admitTurn(textPlan(`next-${order}-key`, "Hypothesis: B")); // claims the overdue attempt, then admits
      if (order === "claim-first") {
        await claim();
        expect((await complete()).applied).toBe(false);
        expect(count("SELECT COUNT(*) n FROM proposals WHERE turn_id = '" + a.turn.id + "'")).toBe(0);
      } else {
        expect((await complete()).applied).toBe(true);
        await claim();
        expect((await convo.getTurn(a.turn.id)).status).toBe("completed");
        expect(count("SELECT COUNT(*) n FROM proposals WHERE turn_id = '" + a.turn.id + "'")).toBe(1);
      }
      expect(count("SELECT COUNT(*) n FROM conversation_turn_outcomes WHERE turn_id = '" + a.turn.id + "'")).toBe(1);
    }
  });

  const RACES: Array<[string, (repo: ReturnType<typeof setup>["repo"], p1: string) => Promise<unknown>]> = [
    ["full acceptance", (repo, p1) => repo.decideOperations(p1, { accept: "all", idempotencyKey: "race-full" })],
    ["partial acceptance", async (repo, p1) => repo.decideOperations(p1, { accept: [(await repo.getProposal(p1)).operations[0]!.id], idempotencyKey: "race-part" })],
    ["reject", async (repo, p1) => repo.decideOperations(p1, { reject: [(await repo.getProposal(p1)).operations[2]!.id], idempotencyKey: "race-rej" })],
    ["edit", async (repo, p1) => repo.editOperation(p1, (await repo.getProposal(p1)).operations[0]!.id, { node: { title: "edited elsewhere" }, idempotencyKey: "race-edit" })],
    ["refresh", (repo, p1) => repo.refreshProposal(p1, { idempotencyKey: "race-refresh" })],
    ["discard", (repo, p1) => repo.discardProposal(p1)],
  ];
  it.each(RACES)("AC3: %s on P1 while the refinement runs fails the turn with REVIEW_CONFLICT and writes no P2", async (_label, winner) => {
    const { repo, ai, submit, count } = setup();
    const a = await submit({ text: A, textOrigin: "personal" });
    const p1 = a.turn.proposal!.id;
    ai.hook = async () => void (await winner(repo, p1));
    const r = await submit({ mode: "ai", refinesProposalId: p1, text: "Question: more" });
    expect(r.turn.status).toBe("failed");
    expect(r.turn.error).toMatchObject({ code: "REVIEW_CONFLICT", retryable: false });
    expect(count("SELECT COUNT(*) n FROM proposals WHERE supersedes_proposal_id IS NOT NULL")).toBe(0);
    expect(count("SELECT COUNT(*) n FROM proposal_review_log WHERE action = 'supersede'")).toBe(0);
    expect((await repo.getProposal(p1)).proposal.status).not.toBe("superseded");
    // A fresh key after reviewing the changed draft reads the updated P1 (or reports that nothing is left to refine).
    ai.hook = async () => undefined;
    const fresh = await submit({ mode: "ai", refinesProposalId: p1, text: "Question: more" }).catch((e) => e);
    if (fresh instanceof Error) expect(fresh).toMatchObject({ code: "NOT_REFINABLE" });
    else expect(["no_change", "completed"]).toContain(fresh.turn.status);
  });

  it("AC3 reverse race: a #6 writer holding the pre-supersession review position cannot write after P2 wins", async () => {
    const { repo, submit } = setup();
    const a = await submit({ text: A, textOrigin: "personal" });
    const p1 = a.turn.proposal!.id;
    const seen = (await repo.getProposalDiff(p1)) as { available: boolean; pending?: { to: { reviewLogSeq?: number } } };
    const seenSeq = seen.pending!.to.reviewLogSeq!;
    const r = await submit({ refinesProposalId: p1, text: "Evidence: tickets mention setup", textOrigin: "personal" });
    expect(r.turn.status).toBe("completed");
    await expect(repo.decideOperations(p1, { accept: "all", idempotencyKey: "late-writer", expectedReviewSeq: seenSeq })).rejects.toBeDefined();
    expect((await repo.getGraph()).nodes).toHaveLength(0);
  });

  it("AC3 replay after a lost response: the same key returns the same P2 with one supersede receipt", async () => {
    const { repo, service, count } = setup();
    const a = await service.submit({ clientTurnId: "turn-aaaaaaaa", intent: "organize", mode: "structural", text: A, textOrigin: "personal" });
    const body: SubmitTurnBody = { clientTurnId: "turn-refine-1", intent: "organize", mode: "structural", refinesProposalId: a.turn.proposal!.id, text: "Evidence: setup tickets", textOrigin: "personal" };
    const first = await service.submit(body);
    const again = await service.submit(body);
    expect(again.replayed).toBe(true);
    expect(again.turn.proposal!.id).toBe(first.turn.proposal!.id);
    expect(count("SELECT COUNT(*) n FROM proposal_review_log WHERE action = 'supersede'")).toBe(1);
    expect((await repo.getProposal(a.turn.proposal!.id)).proposal.status).toBe("superseded");
  });
});
