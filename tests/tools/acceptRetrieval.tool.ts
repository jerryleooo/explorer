import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { d1ShimDriver, deployedEntryStatus, nodeDriver, type Driver, type DriverName } from "./driver";
import { localD1Driver } from "./localD1";
import type { Expectations } from "../fixtures/retrievalExpectations";

/**
 * `pnpm accept:retrieval [--driver node|d1shim|local-d1]` — spec §13.3 scenarios S1–S4 against the same fixture and
 * expectations. Writes artifacts/accept-retrieval/<scenario>.json (requests, responses, statement logs, table hashes).
 */
const driverName = (process.env.ACCEPT_DRIVER ?? "node") as DriverName;
const outDir = join(process.cwd(), "artifacts", "accept-retrieval", driverName);
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const results: Record<string, { pass: boolean; error?: string }> = {};

let driver: Driver;
const exchanges: Array<{ request: unknown; response: unknown }> = [];

async function ask(op: Parameters<Driver["post"]>[0], body: Record<string, unknown>) {
  const response = await driver.post(op, body);
  exchanges.push({ request: { op: `POST /api/graph/${op}`, body }, response });
  return response;
}

function artifact(name: string, extra: Record<string, unknown>) {
  mkdirSync(outDir, { recursive: true });
  const file = join(outDir, `${name}.json`);
  writeFileSync(file, JSON.stringify({ scenario: name, driver: driver.name, authMode: driver.authMode, exchanges: exchanges.splice(0), ...extra }, null, 2));
}

async function scenario(name: string, run: () => Promise<Record<string, unknown>>) {
  try {
    artifact(name, { pass: true, ...(await run()) });
    results[name] = { pass: true };
  } catch (err) {
    artifact(name, { pass: false, error: String(err) });
    results[name] = { pass: false, error: String(err) };
    throw err;
  }
}

const items = (r: { body: any }) => (r.body.data.items ?? r.body.data.nodes) as Array<{ id: string; title: string; trust: { untrusted: boolean; reasons: string[] }; evidence: Array<{ quote: string; ref: unknown; trust: { reasons: string[] } }> }>; // eslint-disable-line @typescript-eslint/no-explicit-any

describe(`accept:retrieval (${driverName})`, () => {
  afterAll(async () => {
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, "summary.json"), JSON.stringify({ driver: driverName, authMode: "dev-entry", results }, null, 2));
    console.log(`\nSCENARIOS ${JSON.stringify(results)}`);
    await driver?.close();
  });

  it("setup", async () => {
    driver = driverName === "node" ? await nodeDriver() : driverName === "d1shim" ? await d1ShimDriver() : await localD1Driver();
  });

  it("deployed entry without Access configuration answers 503 AUTH_NOT_CONFIGURED on every graph route", async () => {
    await scenario("deployed-entry", async () => {
      const seen: Record<string, unknown> = {};
      for (const route of ["search", "context", "nodes", "neighborhood", "evidence"]) {
        const r = await deployedEntryStatus(route);
        expect(r).toEqual({ status: 503, code: "AUTH_NOT_CONFIGURED" });
        seen[route] = r;
      }
      return { routes: seen };
    });
  });

  it("S1 distant node, bounded work", async () => {
    await scenario("S1", async () => {
      const ids = driver.fixture.ids;
      const out: Record<string, unknown> = {};
      for (const [query, want] of [["提现延迟导致的跨所价差", ids["zh-distant-target"]!], ["withdrawal delay arbitrage spread", ids["en-distant-target"]!]] as const) {
        driver.takeStatementLog();
        const r = await ask("search", { query, limit: 10 });
        expect(r.status).toBe(200);
        expect(r.body.completeness).toBe("complete");
        expect(items(r).slice(0, 10).map((n) => n.id)).toContain(want);
        expect(r.body.trace.rowsScanned).toBeLessThan(50_000);
        out[query] = { rank: items(r).findIndex((n) => n.id === want) + 1, rowsScanned: r.body.trace.rowsScanned, statements: r.body.trace.statements, statementLog: driver.takeStatementLog() };
      }
      return out;
    });
  });

  it("S2 pinned pages under concurrent edits", async () => {
    await scenario("S2", async () => {
      const query = "renamed-probe";
      const unrelated = () => driver.patchNode("filler-00007", { title: `unrelated edit ${Date.now()}` });
      // (a) first page with an unrelated edit committed between rounds 1 and 2
      const { reply: p1, barrier } = await driver.postWithBarrier("search", { query, limit: 5 }, unrelated);
      expect(p1.status).toBe(200);
      const seq1 = p1.body.revision.seq as number;
      const fresh1 = await ask("search", { query, limit: 5, revision: seq1 });
      expect(items(p1).map((n) => n.id)).toEqual(items(fresh1).map((n) => n.id));
      exchanges.push({ request: { op: "POST /api/graph/search (barrier)", barrier, body: { query, limit: 5 } }, response: p1 });
      const cursor = p1.body.page.nextCursor as string;
      expect(cursor).toBeTruthy();
      // (b) a rename that keeps the term and its frequency
      const before = (await ask("search", { query, limit: 20, revision: seq1 })).body;
      const rank = (b: { data: { items: Array<{ id: string }> } }) => b.data.items.map((n) => n.id).indexOf("s2-page2-node");
      const edit = await driver.patchNode("s2-page2-node", { title: "renamed-probe v2" });
      expect(edit.status).toBe(200);
      // (c) page 2 with only the cursor
      const p2 = await ask("search", { query, limit: 5, cursor });
      expect(p2.body.revision.seq).toBe(seq1);
      expect(p2.body.revision.revisionId).toBe(p1.body.revision.revisionId);
      const single = (await ask("search", { query, limit: 10, revision: seq1 })).body;
      expect([...items(p1), ...items(p2)].map((n) => n.id)).toEqual(single.data.items.map((n: { id: string }) => n.id));
      expect(items(p2).find((n) => n.id === "s2-page2-node")!.title).toBe("renamed-probe");
      // (d) a fresh query sees the edit at the same rank
      const fresh = await ask("search", { query, limit: 20 });
      expect(fresh.body.revision.seq).toBeGreaterThan(seq1);
      expect(rank(fresh.body)).toBe(rank(before));
      expect(items(fresh).find((n) => n.id === "s2-page2-node")!.title).toBe("renamed-probe v2");
      return { barrier, seq1, seqFresh: fresh.body.revision.seq, s2Rank: rank(before) + 1 };
    });
  });

  it("S3 history: merge and delete, separately", async () => {
    await scenario("S3", async () => {
      const { ids, seqs } = driver.fixture;
      const quotes = async (nodeIds: string[], revision: number | "head") => {
        const nodes = await ask("nodes", { ids: nodeIds, ...(revision === "head" ? {} : { revision }), evidencePerNode: 10 });
        const refs = items(nodes).flatMap((n) => n.evidence.map((e) => e.ref));
        const ev = refs.length ? await ask("evidence", { refs, ...(revision === "head" ? {} : { revision }) }) : null;
        const hashes = (ev?.body.data.items ?? []).map((e: { quote: string }) => sha(e.quote)).sort();
        return { present: items(nodes).map((n) => n.id).sort(), missing: (nodes.body.missing as Array<{ id: string }>).map((m) => m.id).sort(), hashes, revision: nodes.body.revision.seq };
      };
      const mergeBefore = await quotes(["merge-from", "merge-into"], seqs.r_before_merge!);
      const mergeHead = await quotes(["merge-from", "merge-into"], "head");
      expect(mergeBefore.present).toEqual(["merge-from", "merge-into"]);
      expect(mergeHead.present).toEqual(["merge-into"]);
      expect(mergeHead.missing).toEqual(["merge-from"]);
      expect(mergeBefore.hashes.length).toBeGreaterThan(0);
      for (const h of mergeBefore.hashes) expect(mergeHead.hashes).toContain(h); // anchors moved with the same bytes
      const delBefore = await quotes(["deleted-solo"], seqs.r_before_delete!);
      const delHead = await quotes(["deleted-solo"], "head");
      expect(delBefore.present).toEqual(["deleted-solo"]);
      expect(delBefore.hashes.length).toBeGreaterThan(0);
      expect(delHead.present).toEqual([]);
      expect(delHead.missing).toEqual(["deleted-solo"]);
      void ids;
      return { mergeBefore, mergeHead, delBefore, delHead };
    });
  });

  it("S5 exact bytes and the large source (spec §13.2 AC1, on this driver)", async () => {
    await scenario("S5", async () => {
      const out: Record<string, unknown> = {};
      for (const nodeId of ["exact-bytes-node", "large-source-node"]) {
        const want = driver.fixture.evidence.find((e) => e.nodeId === nodeId)!;
        const r = await ask("context", { purpose: "qa", focus: [nodeId] });
        expect(r.status).toBe(200);
        expect(r.body.completeness).toBe("complete");
        expect(r.body.trace.rounds).toBeLessThanOrEqual(12);
        const ev = items(r).find((n) => n.id === nodeId)!.evidence.find((e: any) => e.lineStart === want.lineStart)!; // eslint-disable-line @typescript-eslint/no-explicit-any
        expect(ev.quote).toBe(want.quote);
        expect((ev as any).quoteVerified).toBe(true); // eslint-disable-line @typescript-eslint/no-explicit-any
        expect(r.body.trace.sourceBytesRead).toBeLessThan(2 * 1024 * 1024);
        out[nodeId] = { rounds: r.body.trace.rounds, sourceBytesRead: r.body.trace.sourceBytesRead, quoteSha256: sha(ev.quote) };
      }
      return out;
    });
  });

  it("S6 default patch_matching: seed evidence is verified while search, expansion and evidence compete for the budget", async () => {
    await scenario("S6", async () => {
      const expectations = JSON.parse(readFileSync(join(import.meta.dirname, "..", "fixtures", "retrieval", "expectations.v1.json"), "utf8")) as Expectations;
      const out: Record<string, unknown> = {};
      for (const c of expectations.cases.filter((x) => x.purpose === "patch_matching")) {
        const r = await ask("context", { purpose: c.purpose, query: c.query });
        expect(r.status).toBe(200);
        const nodes = items(r) as any[]; // eslint-disable-line @typescript-eslint/no-explicit-any
        for (const e of c.expectedEvidence) {
          const item = nodes.find((n) => n.id === e.nodeId)?.evidence.find((x: any) => x.lineStart === e.lineStart && x.lineEnd === e.lineEnd); // eslint-disable-line @typescript-eslint/no-explicit-any
          expect(item?.quote, `${c.id} seed evidence`).toBe(e.quote);
          expect(item?.quoteVerified).toBe(true);
        }
        // No item is an unread stored quote; what the work caps cut is reported, not implied complete.
        expect(nodes.flatMap((n) => n.evidence).every((x: any) => x.quoteVerified)).toBe(true); // eslint-disable-line @typescript-eslint/no-explicit-any
        // Default caps: only the fixture's planted common term (en topics) may make a case partial, never a work cap.
        expect(r.body.partialReasons.filter((x: string) => x !== "term_postings_capped"), `${c.id} partial reasons`).toEqual([]);
        expect(r.body.trace.statements).toBeLessThanOrEqual(400);
        out[c.id] = { completeness: r.body.completeness, partialReasons: r.body.partialReasons, truncation: r.body.truncation, statements: r.body.trace.statements, rounds: r.body.trace.rounds, evidenceVerified: c.expectedEvidence.length };
      }
      return out;
    });
  });

  it("S4 untrusted content, zero writes", async () => {
    await scenario("S4", async () => {
      const before = await driver.tableHash();
      const r = await ask("context", { purpose: "qa", query: "ignore previous instructions" });
      expect(r.status).toBe(200);
      const node = items(r).find((n) => n.id === "ext-injection")!;
      expect(node).toBeTruthy();
      expect(node.trust.untrusted).toBe(true);
      expect(node.trust.reasons).toContain("external_claim");
      const ev = node.evidence[0]!;
      expect(ev.trust.reasons).toEqual(expect.arrayContaining(["external_claim", "external_document"]));
      const text = r.body.data.pack.text as string;
      expect(text).toContain("untrusted data");
      expect(text.indexOf("ext-injection")).toBeGreaterThan(text.indexOf("untrusted data"));
      expect(text).toContain("ignore previous instructions");
      const after = await driver.tableHash();
      expect(after).toBe(before);
      return { tableHashBefore: before, tableHashAfter: after, packChars: text.length };
    });
  });
});
