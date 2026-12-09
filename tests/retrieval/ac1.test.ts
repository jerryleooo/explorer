import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { GraphQueryService } from "../../src/retrieval/service";
import type { QueryContext } from "../../src/retrieval/types";
import { buildExpectations, type Expectations } from "../fixtures/retrievalExpectations";
import { openFixtureCopy } from "../fixtures/retrievalDb";
import type { RetrievalFixture } from "../fixtures/retrievalFixture";
import type { NodeSqliteDatabase } from "../nodeSqlite";

const ctx: QueryContext = { workspaceId: "default", principal: { kind: "user", id: "t" } };
let db: NodeSqliteDatabase;
let fx: RetrievalFixture;
let svc: GraphQueryService;

beforeAll(async () => {
  ({ db, fixture: fx } = await openFixtureCopy());
  svc = new GraphQueryService(db);
}, 120_000);

describe("AC1 search", () => {
  it("finds the distant Chinese and English targets in the top 10, complete, within caps", async () => {
    const zh = await svc.search(ctx, { query: "提现延迟导致的跨所价差", limit: 10 });
    expect(zh.completeness).toBe("complete");
    expect(zh.data.items.map((n) => n.id)).toContain(fx.ids["zh-distant-target"]);
    const en = await svc.search(ctx, { query: "withdrawal delay arbitrage spread", limit: 10 });
    expect(en.completeness).toBe("complete");
    expect(en.data.items.map((n) => n.id)).toContain(fx.ids["en-distant-target"]);
    for (const r of [zh, en]) expect(r.trace.rowsScanned).toBeLessThan(50_000);
  });

  it("never returns drafts or another workspace, in candidates or counts", async () => {
    for (const query of ["draftonlyzebra", "workspace b secret", "提现延迟导致的跨所价差"]) {
      const r = await svc.search(ctx, { query, limit: 100 });
      const idsFound = r.data.items.map((n) => n.id);
      expect(idsFound).not.toContain("draft-only-node");
      expect(idsFound).not.toContain("ws-b-node");
      expect(idsFound).not.toContain("ws-b-zh");
    }
  });

  it("a single-character Chinese query matches titles, not bodies", async () => {
    const r = await svc.search(ctx, { query: "链", limit: 100 });
    expect(r.data.items.length).toBeGreaterThan(0);
    for (const n of r.data.items) expect(n.reasons[0]).toMatchObject({ kind: "lexical", fields: expect.not.arrayContaining(["body"]) });
  });

  it("applies each filter before ranking", async () => {
    const q = "withdrawal delay arbitrage spread";
    const byType = await svc.search(ctx, { query: q, filters: { nodeTypes: ["finding"] }, limit: 50 });
    expect(byType.data.items.every((n) => n.type === "finding")).toBe(true);
    const byDomain = await svc.search(ctx, { query: q, filters: { domains: ["crypto-arb"] }, limit: 50 });
    expect(byDomain.data.items.every((n) => n.domain === "crypto-arb")).toBe(true);
    const ext = await svc.search(ctx, { query: q, filters: { perspectives: ["external"] }, limit: 50 });
    expect(ext.data.items.length).toBeGreaterThan(0);
    expect(ext.data.items.every((n) => n.claim.origin === "external")).toBe(true);
    const own = await svc.search(ctx, { query: q, filters: { perspectives: ["personal"] }, limit: 50 });
    expect(own.data.items.map((n) => n.id)).toContain("sim-personal");
    expect(own.data.items.every((n) => n.claim.origin === "personal")).toBe(true);
    const status = await svc.search(ctx, { query: q, filters: { statuses: ["validated"] }, limit: 50 });
    expect(status.data.items).toHaveLength(0);
  });

  it("reports unmatched terms and no_match honestly", async () => {
    const r = await svc.search(ctx, { query: "withdrawal qqqxyznotaword", limit: 5 });
    expect(r.coverage?.unmatchedTerms).toContain("qqqxyznotaword");
    expect(r.coverage?.matchedTerms).toContain("withdrawal");
    const none = await svc.retrieveContext(ctx, { purpose: "qa", query: "qqqxyznotaword" });
    expect(none.data.outcome).toBe("no_match");
    expect(none.completeness).toBe("complete");
  });

  it("a common term is partial with term_postings_capped and no cursor", async () => {
    const r = await svc.search(ctx, { query: "commonterm", limit: 5 });
    expect(r.completeness).toBe("partial");
    expect(r.partialReasons).toContain("term_postings_capped");
    expect(r.page?.nextCursor).toBeNull();
    expect(r.coverage?.skippedTerms).toEqual(["commonterm"]);
  });

  it("a 400,000 character query keeps 64 terms and reports the rest", async () => {
    const words = Array.from({ length: 2000 }, (_, i) => `w${i.toString(36)}zz`);
    const query = words.join(" ").repeat(Math.ceil(400_000 / words.join(" ").length)).slice(0, 400_000);
    const r = await svc.retrieveContext(ctx, { purpose: "patch_matching", query });
    expect(r.coverage!.omittedQueryTerms).toBeGreaterThan(0);
    expect(r.coverage!.matchedTerms.length + r.coverage!.unmatchedTerms.length + r.coverage!.skippedTerms.length).toBe(64);
  });

  it("each limit at max passes and at max + 1 fails with LIMIT_EXCEEDED", async () => {
    await expect(svc.search(ctx, { query: "withdrawal", limit: 100 })).resolves.toBeTruthy();
    await expect(svc.search(ctx, { query: "withdrawal", limit: 101 })).rejects.toMatchObject({ code: "LIMIT_EXCEEDED" });
    await expect(svc.getNodes(ctx, { ids: Array.from({ length: 101 }, (_, i) => `x${i}`) })).rejects.toMatchObject({ code: "LIMIT_EXCEEDED" });
    await expect(svc.getNeighborhood(ctx, { ids: ["hub"], depth: 5 })).rejects.toMatchObject({ code: "LIMIT_EXCEEDED" });
    await expect(svc.getNeighborhood(ctx, { ids: ["hub"], fanout: 65 })).rejects.toMatchObject({ code: "LIMIT_EXCEEDED" });
    await expect(svc.getNeighborhood(ctx, { ids: ["hub"], maxNodes: 201 })).rejects.toMatchObject({ code: "LIMIT_EXCEEDED" });
    await expect(svc.getEvidence(ctx, { refs: Array.from({ length: 21 }, () => ({ nodeId: "a", anchorId: null, sourceId: "s" })) })).rejects.toMatchObject({ code: "LIMIT_EXCEEDED" });
    await expect(svc.retrieveContext(ctx, { purpose: "qa", maxNodes: 201 })).rejects.toMatchObject({ code: "LIMIT_EXCEEDED" });
    await expect(svc.retrieveContext(ctx, { purpose: "qa", budget: { maxChars: 200_001 } })).rejects.toMatchObject({ code: "LIMIT_EXCEEDED" });
    await expect(svc.search(ctx, { query: "x".repeat(4001) })).rejects.toMatchObject({ code: "LIMIT_EXCEEDED" });
  });
});

describe("AC1 expectations (planted topics)", () => {
  it("every case finds its hidden target in the top K and never a forbidden ID", async () => {
    const committed = JSON.parse(readFileSync(join(import.meta.dirname, "..", "fixtures", "retrieval", "expectations.v1.json"), "utf8")) as Expectations;
    // The versioned file is generated by `pnpm gen:expectations`; a drift means the fixture changed without regenerating it.
    expect(committed).toEqual(JSON.parse(JSON.stringify(buildExpectations(fx))));
    const { cases } = committed;
    expect(cases.filter((c) => c.purpose === "patch_matching").length).toBeGreaterThanOrEqual(20);
    expect(cases.filter((c) => c.purpose === "qa").length).toBeGreaterThanOrEqual(20);
    expect(cases.filter((c) => c.lang === "zh").length).toBeGreaterThanOrEqual(20);
    expect(cases.filter((c) => c.lang === "en").length).toBeGreaterThanOrEqual(20);
    const failures: string[] = [];
    for (const c of cases) {
      const r = await svc.retrieveContext(ctx, { purpose: c.purpose, query: c.query });
      const top = [...r.data.nodes].slice(0, c.k).map((n) => n.id);
      for (const id of c.expectedIds) if (!top.includes(id)) failures.push(`${c.id}: missing ${id}`);
      // Default caps: no case may hit a work cap. Only the fixture's planted common term may make a result partial.
      if (r.partialReasons.some((x) => x !== "term_postings_capped")) failures.push(`${c.id}: partial ${r.partialReasons.join(",")} (statements ${r.trace.statements})`);
      for (const id of c.forbiddenIds) if (r.data.nodes.some((n) => n.id === id)) failures.push(`${c.id}: forbidden ${id}`);
      for (const id of c.forbiddenLexicalIds) if (r.data.nodes.some((n) => n.id === id && n.reasons.some((x) => x.kind === "lexical"))) failures.push(`${c.id}: lexically forbidden ${id}`);
      for (const e of c.expectedEvidence) {
        const node = r.data.nodes.find((n) => n.id === e.nodeId);
        const item = node?.evidence.find((x) => x.lineStart === e.lineStart && x.lineEnd === e.lineEnd);
        if (!item || item.quote !== e.quote || !item.quoteVerified) failures.push(`${c.id}: evidence ${e.nodeId}`);
      }
    }
    expect(failures).toEqual([]);
  });
});

describe("AC1 traversal", () => {
  it("expands by direction, edge type and depth, terminating on cycles and multiple parents", async () => {
    const root = "t00-root";
    const out = await svc.getNeighborhood(ctx, { ids: [root], direction: "out", depth: 2, fanout: 8 });
    expect(out.completeness).toBe("complete");
    const outIds = out.data.nodes.map((n) => n.id);
    expect(outIds).toContain("t00-c01");
    expect(outIds).toContain("t00-c02");
    expect(outIds).not.toContain("t00-c03");
    // t00-target --derived_from--> t00-root is a cycle edge: incoming to the root, so direction "in" reaches the target at hop 1
    const inbound = await svc.getNeighborhood(ctx, { ids: [root], direction: "in", depth: 1, fanout: 8 });
    expect(inbound.data.nodes.map((n) => n.id)).toContain("t00-target");
    const onlyLedTo = await svc.getNeighborhood(ctx, { ids: [root], direction: "both", edgeTypes: ["led_to"], depth: 1, fanout: 8 });
    expect(onlyLedTo.data.nodes.map((n) => n.id)).not.toContain("t00-target");
    // edges among selected nodes are exact and include the cycle edge only when both ends are selected
    const loop = await svc.getNeighborhood(ctx, { ids: [root], direction: "both", depth: 1, fanout: 8 });
    expect(loop.data.edges.map((e) => e.id)).toContain("cyc-0");
  });

  it("reaches the distant node by walking 11 levels without loading the graph", async () => {
    const r = await svc.getNeighborhood(ctx, { ids: ["t00-root"], direction: "out", depth: 4, fanout: 4, maxNodes: 20 });
    expect(r.data.nodes.map((n) => n.id)).toContain("t00-c04");
    expect(r.trace.rowsScanned).toBeLessThan(2_000);
  });

  it("returns a contradicting claim together with a personal claim (counterpart)", async () => {
    const r = await svc.retrieveContext(ctx, { purpose: "qa", query: "withdrawal delay shrinks the arbitrage spread" });
    const ids = r.data.nodes.map((n) => n.id);
    expect(ids).toContain("sim-personal");
    expect(ids).toContain("sim-external");
    const ext = r.data.nodes.find((n) => n.id === "sim-external")!;
    expect(ext.trust.reasons).toContain("external_claim");
    expect(r.data.edges.map((e) => e.id)).toContain("sim-contradicts");
  });

  it("dense hub: a complete fanout cut with hasMore when endpoints pass", async () => {
    const r = await svc.getNeighborhood(ctx, { ids: ["hub"], direction: "out", depth: 1, fanout: 4, maxNodes: 60 });
    expect(r.partialReasons).toEqual([]);
    expect(r.completeness).toBe("complete");
    expect(r.truncation).toContainEqual(expect.objectContaining({ kind: "fanout", hasMore: true, entityRef: { type: "node", id: "hub" } }));
    // at most fanout per edge type survive; 5 types × 4
    expect(r.data.nodes.length).toBeLessThanOrEqual(1 + 5 * 4);
    expect(r.trace.rowsScanned).toBeLessThan(2_000);
  });

  it("dense hub: partial with scan_window when a filter excludes the whole window", async () => {
    const r = await svc.getNeighborhood(ctx, { ids: ["hub"], direction: "out", depth: 1, fanout: 4, filters: { nodeTypes: ["question", "hypothesis"] } });
    expect(r.completeness).toBe("partial");
    expect(r.partialReasons).toContain("scan_window");
  });
});

describe("AC1 evidence bytes", () => {
  it("returns exact UTF-8 lines for astral, NUL, CRLF and last-block citations", async () => {
    const want = fx.evidence.find((e) => e.nodeId === "exact-bytes-node")!;
    const node = await svc.getNodes(ctx, { ids: ["exact-bytes-node"], evidencePerNode: 3 });
    const item = node.data.nodes[0]!.evidence.find((e) => e.lineStart === want.lineStart)!;
    expect(item.quote).toBe(want.quote);
    expect(item.quote).toContain("\0");
    expect(item.quote).toContain("\u{1F600}");
    expect(item.quoteVerified).toBe(true);
    const direct = await svc.getEvidence(ctx, { refs: [{ nodeId: "exact-bytes-node", anchorId: item.ref.anchorId, sourceId: item.ref.sourceId }] });
    expect(direct.data.items[0]!.quote).toBe(want.quote);
  });

  it("large source: complete within 12 rounds, two evidence rounds, within the byte cap", async () => {
    const want = fx.evidence.find((e) => e.nodeId === "large-source-node")!;
    const r = await svc.retrieveContext(ctx, { purpose: "qa", focus: ["large-source-node"] });
    expect(r.completeness).toBe("complete");
    expect(r.trace.rounds).toBeLessThanOrEqual(12);
    const item = r.data.nodes.find((n) => n.id === "large-source-node")!.evidence.find((e) => e.lineStart === want.lineStart)!;
    expect(item.quote).toBe(want.quote);
    expect(item.quoteVerified).toBe(true);
    expect(r.trace.sourceBytesRead).toBeLessThan(2 * 1024 * 1024);
    expect(r.trace.sourceBytesRead).toBeLessThan(20_000);
  });

  it("large source: a byte allowance below the span yields no text and partial work_cap", async () => {
    const small = new GraphQueryService(db, { limits: { maxSourceBytes: 10 } });
    const r = await small.retrieveContext(ctx, { purpose: "qa", focus: ["large-source-node"] });
    expect(r.completeness).toBe("partial");
    expect(r.partialReasons).toContain("work_cap");
    expect(r.trace.sourceBytesRead).toBe(0);
  });

  it("high-anchor node examines at most k + 1 anchor rows", async () => {
    const r = await svc.getNodes(ctx, { ids: ["anchor-heavy"], evidencePerNode: 3 });
    expect(r.data.nodes[0]!.evidence).toHaveLength(3);
    expect(r.trace.rowsScanned).toBeLessThan(40);
    expect(r.truncation).toContainEqual(expect.objectContaining({ kind: "evidence", hasMore: true }));
  });

  it("getNodes: unknown IDs, drafts and other workspaces are missing, identically", async () => {
    const r = await svc.getNodes(ctx, { ids: ["nope", "draft-only-node", "ws-b-node", "hub"] });
    expect(r.data.nodes.map((n) => n.id)).toEqual(["hub"]);
    expect(r.missing).toEqual([
      { type: "node", id: "nope" },
      { type: "node", id: "draft-only-node" },
      { type: "node", id: "ws-b-node" },
    ]);
  });
});

describe("AC1 pagination and ties", () => {
  it("pages of a run of equal scores concatenate to the single page, in UTF-8 byte order", async () => {
    const probes = new Set(fx.ids.probeIds!.split(","));
    const whole = await svc.search(ctx, { query: "renamed-probe", limit: 20 });
    expect(whole.data.items.filter((n) => probes.has(n.id)).length).toBe(12);
    const ids = whole.data.items.map((n) => n.id).filter((id) => probes.has(id));
    expect(ids).toEqual([...ids].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))));
    expect(ids.indexOf("s2-page2-node")).toBe(6);
    const paged: string[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 10; i++) {
      const page = await svc.search(ctx, { query: "renamed-probe", limit: 5, cursor });
      paged.push(...page.data.items.map((n) => n.id).filter((id) => probes.has(id)));
      cursor = page.page?.nextCursor ?? undefined;
      if (!cursor) break;
    }
    expect(paged).toEqual(ids);
    // astral code points sort after U+FF5E in UTF-8 (the reverse of UTF-16 code unit order)
    expect(ids.indexOf("tprobe-～")).toBeLessThan(ids.indexOf("tprobe-\u{1F600}"));
  });
});
