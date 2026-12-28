import { describe, expect, it } from "vitest";
import { CONTEXT_MAX_CHARS, CONTEXT_MAX_NODES, CONTEXT_QUERY_CHARS, readTurnContext } from "../src/conversation/context";
import { ProducerError } from "../src/conversation/errors";
import { RetrievalError, type RetrievalErrorCode } from "../src/retrieval/errors";
import type { SqlGraphRepository } from "../src/storage/sqlGraphRepository";

type Request = Record<string, unknown>;

/** A repository whose only method is the one the adapter calls, so the test sees exactly what #9 asks #20. */
function stubRepo(reply: () => unknown, seen: Request[] = []): SqlGraphRepository {
  return {
    retrieveContext: async (req: Request) => {
      seen.push(req);
      return reply();
    },
  } as unknown as SqlGraphRepository;
}

const node = (id: string) => ({ id, title: id });
function result(over: { seq?: number; nodes?: string[]; packed?: string[]; text?: string } = {}) {
  const nodes = over.nodes ?? ["n1", "n2", "n3"];
  return {
    revision: { seq: over.seq ?? 7 },
    truncation: [],
    trace: { queryId: "q1" },
    data: {
      nodes: nodes.map(node),
      edges: [],
      pack: { text: over.text ?? '{"t":"node","id":"n1"}', nodeIds: over.packed ?? nodes, truncated: false, omittedCount: 0 },
    },
  };
}

describe("AC3-#20: #9 adapter over the retrieval service", () => {
  it("maps purpose, pinned revision, seeds and the constant bounds into the request", async () => {
    const seen: Request[] = [];
    const repo = stubRepo(() => result({ seq: 7 }), seen);
    await readTurnContext(repo, { purpose: "patch_matching", query: "q".repeat(CONTEXT_QUERY_CHARS + 50), focus: { nodeIds: ["a", "b"] }, extraSeedIds: ["b", "c"], revision: 7 });
    await readTurnContext(repo, { purpose: "qa", query: "why", revision: 7 });
    expect(seen[0]).toMatchObject({ purpose: "patch_matching", focus: ["a", "b", "c"], revision: 7, maxNodes: CONTEXT_MAX_NODES, budget: { maxChars: CONTEXT_MAX_CHARS } });
    expect((seen[0]!.query as string).length).toBe(CONTEXT_QUERY_CHARS);
    expect(seen[1]).toMatchObject({ purpose: "qa", revision: 7 });
    expect(seen[1]).not.toHaveProperty("focus");
  });

  it("C5: the IDs the producer may name are exactly the returned selection, not everything the query reached", async () => {
    const repo = stubRepo(() => result({ nodes: ["n1", "n2", "n3"], packed: ["n1", "n3"] }));
    const ctx = await readTurnContext(repo, { purpose: "qa", query: "q", revision: 7 });
    expect([...ctx.allowedNodeIds].sort()).toEqual(["n1", "n3"]);
    expect(ctx.manifest).toMatchObject({ retrieval: "graph_query", nodeIds: ["n1", "n3"], revisionServed: 7, traceId: "q1" });
  });

  it("an empty selection yields an empty context, never a stale pack", async () => {
    const ctx = await readTurnContext(stubRepo(() => result({ nodes: [], packed: [], text: "header only" })), { purpose: "qa", query: "q", revision: 7 });
    expect(ctx.graphContext).toBe("");
    expect(ctx.allowedNodeIds.size).toBe(0);
  });

  it("a result served at another revision fails the turn: no silent head substitution", async () => {
    const err = await readTurnContext(stubRepo(() => result({ seq: 8 })), { purpose: "qa", query: "q", revision: 7 }).catch((e) => e);
    expect(err).toBeInstanceOf(ProducerError);
    expect(err).toMatchObject({ code: "CONTEXT_UNAVAILABLE", retryable: false, chargedPossibly: false });
  });

  const CODES: Array<[RetrievalErrorCode, string, boolean]> = [
    ["INVALID_QUERY", "CONTEXT_INVALID", false],
    ["LIMIT_EXCEEDED", "CONTEXT_INVALID", false],
    ["CURSOR_INVALID", "CONTEXT_INVALID", false],
    ["REVISION_NOT_FOUND", "CONTEXT_UNAVAILABLE", false],
    ["REVISION_MISMATCH", "CONTEXT_UNAVAILABLE", false],
    ["REVISION_NOT_GRANTED", "CONTEXT_UNAVAILABLE", false],
    ["HISTORICAL_DELTA_TOO_LARGE", "CONTEXT_UNAVAILABLE", false],
    ["BUDGET_TOO_SMALL", "CONTEXT_UNAVAILABLE", false],
    ["REVISION_HISTORY_UNINITIALIZED", "CONTEXT_UNAVAILABLE", true],
    ["SEARCH_INDEX_UNAVAILABLE", "CONTEXT_UNAVAILABLE", true],
  ];
  it.each(CODES)("§9 %s -> %s (retryable: %s), uncharged, with the real code and no content", async (code, mapped, retryable) => {
    const repo = stubRepo(() => {
      throw new RetrievalError(code, { field: "secret-node-title" });
    });
    const err = await readTurnContext(repo, { purpose: "qa", query: "secret query text", revision: 7 }).catch((e) => e);
    expect(err).toBeInstanceOf(ProducerError);
    expect(err).toMatchObject({ code: mapped, retryable, chargedPossibly: false });
    expect(err.message).toContain(code);
    expect(err.message).not.toContain("secret");
  });

  it("covers every §9 code the service can raise", () => {
    const covered = new Set(CODES.map(([c]) => c));
    expect([...covered].sort()).toEqual(["BUDGET_TOO_SMALL", "CURSOR_INVALID", "HISTORICAL_DELTA_TOO_LARGE", "INVALID_QUERY", "LIMIT_EXCEEDED", "REVISION_HISTORY_UNINITIALIZED", "REVISION_MISMATCH", "REVISION_NOT_FOUND", "REVISION_NOT_GRANTED", "SEARCH_INDEX_UNAVAILABLE"]);
  });

  it("an error that is not a retrieval error is not swallowed", async () => {
    const repo = stubRepo(() => {
      throw new TypeError("boom");
    });
    await expect(readTurnContext(repo, { purpose: "qa", query: "q", revision: 7 })).rejects.toBeInstanceOf(TypeError);
  });
});
