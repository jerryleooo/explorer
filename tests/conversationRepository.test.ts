import { describe, expect, it } from "vitest";
import { ConversationError } from "../src/conversation/errors";
import { DRIVERS, FaultDatabase, completionFor, makeRepo, textPlan } from "./conversationHelpers";

describe.each(DRIVERS)("[%s] conversation repository (slice 1)", (_name, factory) => {
  const setup = () => {
    const { db, sqlite } = factory();
    const fault = new FaultDatabase(db);
    const { repo, clock: c } = makeRepo(fault);
    return { fault, sqlite, repo, c, convo: repo.conversation };
  };
  const count = (sqlite: ReturnType<typeof factory>["sqlite"], sql: string) => (sqlite.prepare(sql).get() as { n: number }).n;

  it("reading the thread before any turn writes nothing", async () => {
    const { convo, sqlite } = setup();
    const view = await convo.getThread();
    expect(view.persisted).toBe(false);
    expect(view.turns).toEqual([]);
    expect(count(sqlite, "SELECT COUNT(*) n FROM conversation_threads")).toBe(0);
  });

  it("admission persists the input first, takes the lock, and replays the same clientTurnId", async () => {
    const { convo, sqlite } = setup();
    const first = await convo.admitTurn(textPlan("c1", "Why does retention drop after day 7?"));
    expect(first.replayed).toBe(false);
    expect(first.turn.status).toBe("processing");
    expect(first.turn.seq).toBe(1);
    expect(first.sources).toHaveLength(1);
    expect(count(sqlite, "SELECT COUNT(*) n FROM conversation_thread_locks")).toBe(1);

    const again = await convo.admitTurn(textPlan("c1", "Why does retention drop after day 7?"));
    expect(again.replayed).toBe(true);
    expect(again.turn.id).toBe(first.turn.id);
    expect(count(sqlite, "SELECT COUNT(*) n FROM conversation_turns")).toBe(1);
    expect(count(sqlite, "SELECT COUNT(*) n FROM sources")).toBe(1);

    await expect(convo.admitTurn(textPlan("c1", "something else"))).rejects.toMatchObject({ status: 409, code: "IDEMPOTENCY_KEY_REUSED" });
    await expect(convo.admitTurn(textPlan("c2", "second"))).rejects.toMatchObject({ status: 409, code: "TURN_IN_PROGRESS" });
  });

  it("completing a turn writes the proposal, links, message and outcome atomically, and never touches accepted state", async () => {
    const { convo, repo, sqlite } = setup();
    const before = await repo.getGraph();
    const admitted = await convo.admitTurn(textPlan("c1", "Hypothesis: onboarding is too long"));
    const head = await repo.getHead();
    const out = await convo.completeTurnWithProposal(completionFor(admitted.turn.id, 1, admitted.sources[0]!.id, head.seq, ["Onboarding is too long"]));
    expect(out.applied).toBe(true);
    expect(out.turn.status).toBe("completed");
    expect(out.turn.proposal?.status).toBe("open");
    expect(out.turn.proposal?.opCounts.pending).toBe(1);
    expect((await repo.getGraph()).nodes).toEqual(before.nodes);
    expect(count(sqlite, "SELECT COUNT(*) n FROM proposals WHERE turn_id IS NOT NULL")).toBe(1);
    expect(count(sqlite, "SELECT COUNT(*) n FROM proposal_sources")).toBe(1);
    expect(count(sqlite, "SELECT COUNT(*) n FROM conversation_thread_locks")).toBe(0);
    expect(count(sqlite, "SELECT COUNT(*) n FROM conversation_messages WHERE proposal_id IS NOT NULL")).toBe(1);
    expect(count(sqlite, "SELECT COUNT(*) n FROM conversation_turn_outcomes")).toBe(1);
    expect((await convo.getThread()).pendingDrafts).toHaveLength(1);
  });

  it("a fault at every statement of the completion batch leaves the turn processing and no partial rows", async () => {
    const { convo, repo, fault, sqlite } = setup();
    const admitted = await convo.admitTurn(textPlan("c1", "Hypothesis: onboarding is too long"));
    const head = await repo.getHead();
    const input = () => completionFor(admitted.turn.id, 1, admitted.sources[0]!.id, head.seq, ["Onboarding is too long", "Users skip the tour"]);
    fault.failAt = 0;
    await expect(convo.completeTurnWithProposal(input())).rejects.toBeDefined();
    const size = fault.lastBatchSize;
    expect(size).toBeGreaterThan(5);
    for (let i = 0; i < size; i++) {
      fault.failAt = i;
      await expect(convo.completeTurnWithProposal(input())).rejects.toBeDefined();
      expect(count(sqlite, "SELECT COUNT(*) n FROM proposals")).toBe(0);
      expect(count(sqlite, "SELECT COUNT(*) n FROM nodes WHERE proposal_id IS NOT NULL")).toBe(0);
      expect(count(sqlite, "SELECT COUNT(*) n FROM proposal_sources")).toBe(0);
      expect(count(sqlite, "SELECT COUNT(*) n FROM conversation_turn_outcomes")).toBe(0);
      expect(count(sqlite, "SELECT COUNT(*) n FROM conversation_messages WHERE kind = 'summary'")).toBe(0);
      expect(count(sqlite, "SELECT COUNT(*) n FROM conversation_thread_locks")).toBe(1);
      expect((await convo.getTurn(admitted.turn.id)).status).toBe("processing");
    }
    const ok = await convo.completeTurnWithProposal(input());
    expect(ok.applied).toBe(true);
    expect(ok.turn.status).toBe("completed");
  });

  it("the outcome PK makes the first of cancel / complete win", async () => {
    const { convo, repo } = setup();
    const admitted = await convo.admitTurn(textPlan("c1", "Hypothesis: A"));
    const head = await repo.getHead();
    const cancelled = await convo.cancelTurn(admitted.turn.id);
    expect(cancelled.status).toBe("cancelled");
    const late = await convo.completeTurnWithProposal(completionFor(admitted.turn.id, 1, admitted.sources[0]!.id, head.seq, ["A"]));
    expect(late.applied).toBe(false);
    expect(late.turn.status).toBe("cancelled");
    expect(late.turn.proposal).toBeNull();
    expect((await convo.getThread()).pendingDrafts).toHaveLength(0);
    const retried = await convo.retryTurn(admitted.turn.id, 1);
    expect(retried.turn.attempt).toBe(2);
    const done = await convo.completeTurnWithProposal(completionFor(admitted.turn.id, 2, admitted.sources[0]!.id, head.seq, ["A"]));
    expect(done.applied).toBe(true);
    const stale = await convo.completeTurnWithProposal(completionFor(admitted.turn.id, 1, admitted.sources[0]!.id, head.seq, ["A"]));
    expect(stale.applied).toBe(false);
  });

  it("an overdue processing turn is claimed as timed_out by the next admission and a late completion loses", async () => {
    const { convo, repo, c } = setup();
    const a = await convo.admitTurn(textPlan("c1", "Hypothesis: A"));
    const head = await repo.getHead();
    c.advance(10 * 60_000);
    expect((await convo.getTurn(a.turn.id)).expired).toBe(true);
    const b = await convo.admitTurn(textPlan("c2", "Hypothesis: B"));
    expect(b.turn.status).toBe("processing");
    const first = await convo.getTurn(a.turn.id);
    expect(first.status).toBe("failed");
    expect(first.error?.code).toBe("timed_out");
    expect(first.error?.retryable).toBe(true);
    const late = await convo.completeTurnWithProposal(completionFor(a.turn.id, 1, a.sources[0]!.id, head.seq, ["A"]));
    expect(late.applied).toBe(false);
  });

  it("failTurn keeps the input and a retry is idempotent per attempt", async () => {
    const { convo } = setup();
    const a = await convo.admitTurn(textPlan("c1", "Hypothesis: A"));
    const failed = await convo.failTurn({ turnId: a.turn.id, attempt: 1, error: { code: "AI_UNAVAILABLE", message: "down", retryable: true, chargedPossibly: false } });
    expect(failed.turn.status).toBe("failed");
    expect(failed.turn.messages.some((m) => m.kind === "text")).toBe(true);
    const r1 = await convo.retryTurn(a.turn.id, 1);
    const r2 = await convo.retryTurn(a.turn.id, 1);
    expect(r1.replayed).toBe(false);
    expect(r2.replayed).toBe(true);
    expect(r2.turn.attempt).toBe(2);
    await expect(convo.retryTurn("nope", 1)).rejects.toBeInstanceOf(ConversationError);
  });

  it("two simultaneous admissions: exactly one wins the lock, the other gets TURN_IN_PROGRESS", async () => {
    const { convo, sqlite } = setup();
    const results = await Promise.allSettled([convo.admitTurn(textPlan("a", "one")), convo.admitTurn(textPlan("b", "two"))]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const lost = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(lost.reason).toMatchObject({ code: "TURN_IN_PROGRESS", status: 409 });
    expect(count(sqlite, "SELECT COUNT(*) n FROM conversation_turns")).toBe(1);
    expect(count(sqlite, "SELECT COUNT(*) n FROM sources")).toBe(1);
  });

  it("export carries the conversation tables", async () => {
    const { convo, repo } = setup();
    const a = await convo.admitTurn(textPlan("c1", "Hypothesis: A"));
    const head = await repo.getHead();
    await convo.completeTurnWithProposal(completionFor(a.turn.id, 1, a.sources[0]!.id, head.seq, ["A"]));
    const dump = await repo.exportAll();
    expect(dump.conversationThreads).toHaveLength(1);
    expect(dump.conversationTurns).toHaveLength(1);
    expect(dump.conversationMessages.length).toBeGreaterThanOrEqual(2);
    expect(dump.proposalSources).toHaveLength(1);
  });
});
