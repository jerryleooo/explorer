import { beforeAll, describe, expect, it } from "vitest";
import { FALLBACK_CHUNKS, FALLBACK_CHUNK_BYTES, locateLines } from "../../src/retrieval/evidence";
import { GraphQueryService } from "../../src/retrieval/service";
import type { QueryContext } from "../../src/retrieval/types";
import { openFixtureCopy } from "../fixtures/retrievalDb";
import type { RetrievalFixture } from "../fixtures/retrievalFixture";
import type { NodeSqliteDatabase } from "../nodeSqlite";

const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array | "work_cap" | null) => (b === null || b === "work_cap" ? b : new TextDecoder().decode(b));
const pad = (n: number) => new Uint8Array(n).fill(0x61); // 'a', no LF
const chunksOf = (...c: Uint8Array[]) => [...c, ...Array.from({ length: FALLBACK_CHUNKS - c.length }, () => new Uint8Array())];

describe("locateLines (§7.1 fallback chunk reader)", () => {
  it("finds a middle line, the first line and the last line of a source that ends inside the read bytes", () => {
    const c = chunksOf(enc("one\ntwo\r\nthree"));
    expect(dec(locateLines(c, 1, 1))).toBe("one");
    expect(dec(locateLines(c, 2, 1))).toBe("two\r");
    expect(dec(locateLines(c, 2, 2))).toBe("two\r\nthree");
    expect(dec(locateLines(c, 3, 1))).toBe("three");
  });
  it("returns null when the source has fewer lines than the citation starts at", () => {
    expect(locateLines(chunksOf(enc("one\ntwo")), 5, 1)).toBeNull();
  });
  it("keeps a multi-byte character and an embedded NUL that straddle a chunk boundary", () => {
    const text = "a".repeat(FALLBACK_CHUNK_BYTES - 2) + "😀\0x\nnext";
    const all = enc(text);
    const c = [all.slice(0, FALLBACK_CHUNK_BYTES), all.slice(FALLBACK_CHUNK_BYTES), new Uint8Array(), new Uint8Array()];
    expect(dec(locateLines(c, 1, 1))).toBe("a".repeat(FALLBACK_CHUNK_BYTES - 2) + "😀\0x");
    expect(dec(locateLines(c, 2, 1))).toBe("next");
  });
  it("is work_cap when the cited line does not end inside the chunks read and the source did not end", () => {
    const full = Array.from({ length: FALLBACK_CHUNKS }, () => pad(FALLBACK_CHUNK_BYTES));
    expect(locateLines(full, 1, 1)).toBe("work_cap");
    expect(locateLines(full, 3, 1)).toBe("work_cap");
  });
  it("a line that ends with an LF in the very last read byte is found (exactly 4 x 64 KiB)", () => {
    const body = "b".repeat(FALLBACK_CHUNK_BYTES * FALLBACK_CHUNKS - 4) + "end\n";
    const all = enc("first\n" + body.slice(6));
    expect(all.length).toBe(FALLBACK_CHUNK_BYTES * FALLBACK_CHUNKS);
    const c = Array.from({ length: FALLBACK_CHUNKS }, (_, k) => all.slice(k * FALLBACK_CHUNK_BYTES, (k + 1) * FALLBACK_CHUNK_BYTES));
    expect(dec(locateLines(c, 1, 1))).toBe("first");
    expect(dec(locateLines(c, 2, 1))).toBe(body.slice(6, -1));
    // Line 3 would start after the last read byte and the source may continue: not known to exist.
    expect(locateLines(c, 3, 1)).toBe("work_cap");
  });
  it("a multi-line citation that starts after line 1 and spans a chunk boundary is returned whole", () => {
    const l2 = "x".repeat(FALLBACK_CHUNK_BYTES - 4);
    const all = enc("l1\n" + l2 + "\nl3\nl4");
    const c = [all.slice(0, FALLBACK_CHUNK_BYTES), all.slice(FALLBACK_CHUNK_BYTES), new Uint8Array(), new Uint8Array()];
    expect(dec(locateLines(c, 2, 2))).toBe(l2 + "\nl3");
    expect(dec(locateLines(c, 3, 2))).toBe("l3\nl4");
  });
  it("is work_cap when a chunk was skipped by a cap", () => {
    expect(locateLines([enc("a\n"), null, new Uint8Array(), new Uint8Array()], 1, 1)).toBe("work_cap");
  });
});

const ctx: QueryContext = { workspaceId: "default", principal: { kind: "user", id: "t" } };
let db: NodeSqliteDatabase;
let fx: RetrievalFixture;
let svc: GraphQueryService;
let exactSource = "";
let largeSource = "";

beforeAll(async () => {
  ({ db, fixture: fx } = await openFixtureCopy());
  svc = new GraphQueryService(db);
  const indexed = await svc.getNodes(ctx, { ids: ["exact-bytes-node", "large-source-node"], evidencePerNode: 3 });
  exactSource = indexed.data.nodes.find((n) => n.id === "exact-bytes-node")!.evidence[0]!.ref.sourceId;
  largeSource = indexed.data.nodes.find((n) => n.id === "large-source-node")!.evidence[0]!.ref.sourceId;
  // A write path that bypassed indexSourceLines: no line rows, not even the terminal row.
  await db.all(`DELETE FROM graph_source_lines WHERE source_id IN (?, ?)`, [exactSource, largeSource]);
}, 120_000);

describe("unindexed source evidence (§7.1 fallback)", () => {
  it("exact bytes (astral, NUL, CRLF) are verified from chunks without line rows", async () => {
    const want = fx.evidence.find((e) => e.nodeId === "exact-bytes-node")!;
    const r = await svc.getNodes(ctx, { ids: ["exact-bytes-node"], evidencePerNode: 3 });
    const item = r.data.nodes[0]!.evidence.find((e) => e.lineStart === want.lineStart)!;
    expect(item.quote).toBe(want.quote);
    expect(item.quoteVerified).toBe(true);
    expect(r.trace.sourceBytesRead).toBeLessThanOrEqual(FALLBACK_CHUNKS * FALLBACK_CHUNK_BYTES);
    expect(r.trace.rounds).toBeLessThanOrEqual(12);
  });

  it("a cited line beyond the four chunks is partial work_cap with no stored quote posing as read", async () => {
    const r = await svc.getNodes(ctx, { ids: ["large-source-node"], evidencePerNode: 3 });
    expect(r.completeness).toBe("partial");
    expect(r.partialReasons).toContain("work_cap");
    expect(r.data.nodes[0]!.evidence.filter((e) => e.quoteVerified)).toHaveLength(0);
    expect(r.trace.sourceBytesRead).toBeLessThanOrEqual(FALLBACK_CHUNKS * FALLBACK_CHUNK_BYTES);
  });

  it("a byte allowance below the chunk size reads nothing and is partial work_cap", async () => {
    const small = new GraphQueryService(db, { limits: { maxSourceBytes: 10 } });
    const r = await small.getNodes(ctx, { ids: ["exact-bytes-node"], evidencePerNode: 3 });
    expect(r.completeness).toBe("partial");
    expect(r.partialReasons).toContain("work_cap");
    expect(r.trace.sourceBytesRead).toBe(0);
  });

  it("reading unindexed sources writes nothing", async () => {
    const count = async () => (await db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM graph_source_lines`))!.n;
    const before = await count();
    await svc.getNodes(ctx, { ids: ["exact-bytes-node", "large-source-node"], evidencePerNode: 3 });
    expect(await count()).toBe(before);
  });
});

describe("an indexed source is never mistaken for an unindexed one (review P3-1)", () => {
  it("a cited block outside the returned rows, with the terminal row present, takes no fallback read", async () => {
    const { db: db2 } = await openFixtureCopy();
    const s2 = new GraphQueryService(db2);
    const indexed = await s2.getNodes(ctx, { ids: ["large-source-node"], evidencePerNode: 3 });
    const sourceId = indexed.data.nodes[0]!.evidence[0]!.ref.sourceId;
    // Keep only the terminal row: every cited block is now beyond what the index covers, like a line past the end of the source.
    await db2.all(
      `DELETE FROM graph_source_lines WHERE source_id = ? AND block < (SELECT MAX(block) FROM graph_source_lines WHERE source_id = ?)`,
      [sourceId, sourceId],
    );
    const r = await s2.getNodes(ctx, { ids: ["large-source-node"], evidencePerNode: 3 });
    expect(r.completeness).toBe("complete");
    expect(r.trace.sourceBytesRead).toBe(0);
    expect(r.data.nodes[0]!.evidence.filter((e) => e.quoteVerified)).toHaveLength(0);
  }, 120_000);
});
