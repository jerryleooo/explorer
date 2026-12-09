import { execSync } from "node:child_process";
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { cpus, platform, release, totalmem } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it } from "vitest";
import { lexicalMergeCandidates } from "../../src/import/similarity";
import { encodeExistingGraph, estimateTokens } from "../../src/retrieval/pack";
import type { ExtractedNode } from "../../src/domain/types";
import { builtFixture } from "../fixtures/retrievalDb";
import type { Expectations, ExpectationCase } from "../fixtures/retrievalExpectations";
import { d1ShimDriver, nodeDriver, type Driver, type DriverName } from "./driver";
import { localD1Driver } from "./localD1";

/**
 * `pnpm bench:retrieval [--driver node|d1shim|local-d1] [--runs 30]` — spec §13.4. Two strategies over every case of
 * expectations.v1.json: baseline (the first 400 accepted nodes by insertion order plus a full-scan of all node titles for
 * merge candidates, i.e. the old importer) and bounded retrieval. No target is asserted: this reports data.
 */
const driverName = (process.env.BENCH_DRIVER ?? "node") as DriverName;
const RUNS = Number(process.env.BENCH_RUNS ?? "30");
const FIRST_N = 400;
const K = 10;

const pct = (sorted: number[], p: number) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]! : 0);
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const round = (n: number, d = 3) => Math.round(n * 10 ** d) / 10 ** d;
const bytes = (s: string) => new TextEncoder().encode(s).length;

interface NodeRow {
  id: string;
  type: string;
  domain: string;
  title: string;
}

it(`bench:retrieval (${driverName})`, async () => {
  const { file, fixture } = await builtFixture();
  const expectations = JSON.parse(readFileSync(join(import.meta.dirname, "..", "fixtures", "retrieval", "expectations.v1.json"), "utf8")) as Expectations;
  const driver: Driver = driverName === "node" ? await nodeDriver() : driverName === "d1shim" ? await d1ShimDriver() : await localD1Driver();
  const ro = new DatabaseSync(file, { readOnly: true });
  const all = ro.prepare(`SELECT id, type, domain, title FROM nodes WHERE workspace_id = 'default' AND proposal_id IS NULL ORDER BY rowid`).all() as unknown as NodeRow[];
  const first = all.slice(0, FIRST_N);
  const titleOf = new Map(all.map((n) => [n.id, n.title]));
  const baselineText = encodeExistingGraph(first).text;
  const edgeCount = (ro.prepare(`SELECT COUNT(*) AS n FROM edges WHERE workspace_id = 'default' AND proposal_id IS NULL`).get() as { n: number }).n;

  const perCase: Array<Record<string, unknown>> = [];
  const failures: string[] = [];
  const latency: Record<string, number[]> = { "patch_matching": [], "qa": [], "baseline-merge": [], "bounded-merge": [] };
  const work = { statements: [] as number[], rowsScanned: [] as number[], rowsReturned: [] as number[], sourceBytesRead: [] as number[], responseBytes: [] as number[], rounds: [] as number[] };

  for (const c of expectations.cases as ExpectationCase[]) {
    const body = { purpose: c.purpose, query: c.query };
    // ---- bounded retrieval: warm-up, then RUNS timed calls ------------------------------------------------------------------
    let res = await driver.post("context", body);
    for (let i = 0; i < RUNS; i++) {
      const t0 = performance.now();
      res = await driver.post("context", body);
      latency[c.purpose]!.push(performance.now() - t0);
    }
    if (res.status !== 200) throw new Error(`${c.id}: ${res.status} ${JSON.stringify(res.body).slice(0, 200)}`);
    const data = res.body.data;
    const nodes = data.nodes as Array<{ id: string; reasons: Array<{ kind: string }>; evidence: Array<{ lineStart: number; lineEnd: number; quote: string; quoteVerified: boolean }> }>;
    const ids = nodes.map((n) => n.id);
    const topK = ids.slice(0, K);
    const hitsK = c.expectedIds.filter((id) => topK.includes(id)).length;
    const hitsAll = c.expectedIds.filter((id) => ids.includes(id)).length;
    // Every forbidden ID returned is a fixture failure (draft, other-workspace and deleted nodes must never appear, whether
    // matched by text or reached as a neighbour); how it arrived is reported next to the count.
    const forbiddenReturned = [
      ...c.forbiddenIds.filter((id) => ids.includes(id)),
      ...c.forbiddenLexicalIds.filter((id) => nodes.some((n) => n.id === id && n.reasons.some((r) => r.kind === "lexical"))),
    ];
    const forbiddenHits = forbiddenReturned.length;
    // Informational: other topics' targets reached only as graph neighbours (allowed).
    const forbiddenAsNeighbour = c.forbiddenLexicalIds.filter((id) => ids.includes(id)).length - c.forbiddenLexicalIds.filter((id) => nodes.some((n) => n.id === id && n.reasons.some((r) => r.kind === "lexical"))).length;
    const evidenceItems = nodes.flatMap((n) => n.evidence);
    const evidenceOmitted = ((res.body.truncation ?? []) as Array<{ kind: string }>).filter((t) => t.kind === "evidence").length;
    const evidenceHit = c.expectedEvidence.filter((e) => nodes.find((n) => n.id === e.nodeId)?.evidence.some((x) => x.lineStart === e.lineStart && x.lineEnd === e.lineEnd && x.quote === e.quote && x.quoteVerified)).length;
    work.statements.push(res.body.trace.statements);
    work.rowsScanned.push(res.body.trace.rowsScanned);
    work.rowsReturned.push(res.body.trace.rowsReturned);
    work.sourceBytesRead.push(res.body.trace.sourceBytesRead);
    work.rounds.push(res.body.trace.rounds);
    work.responseBytes.push(bytes(JSON.stringify(res.body)));

    // ---- baseline selection: the old importer's first 400 ----------------------------------------------------------------------
    const baseHits = c.expectedIds.filter((id) => first.some((n) => n.id === id)).length;
    const baseForbidden = [...c.forbiddenIds, ...c.forbiddenLexicalIds].filter((id) => first.some((n) => n.id === id)).length;

    // ---- merge candidates: a new node whose title equals the expected node's (a duplicate) is offered to the reviewer --------------
    let baseDup = 0, baseFalse = 0, boundDup = 0, boundFalse = 0, merged = 0;
    for (const target of c.expectedIds) {
      const title = titleOf.get(target);
      if (!title) continue;
      merged += 1;
      const extracted: ExtractedNode[] = [{ key: "x", type: "finding", title, body: "", generationType: "ai_extracted", confidence: null, anchor: null, claimAttribution: null, frontier: null } as never];
      let t0 = performance.now();
      const base = lexicalMergeCandidates(extracted, all);
      latency["baseline-merge"]!.push(performance.now() - t0);
      t0 = performance.now();
      const found = await driver.post("search", { query: title, limit: 5 });
      const bounded = lexicalMergeCandidates(extracted, (found.body.data.items ?? []) as Array<{ id: string; title: string }>);
      latency["bounded-merge"]!.push(performance.now() - t0);
      if (!base.some((m) => m.existingNodeId === target)) baseDup += 1;
      baseFalse += base.filter((m) => m.existingNodeId !== target).length;
      if (!bounded.some((m) => m.existingNodeId === target)) boundDup += 1;
      boundFalse += bounded.filter((m) => m.existingNodeId !== target).length;
    }

    if (hitsK < c.expectedIds.length) failures.push(`${c.id}: bounded top-${K} missed ${c.expectedIds.filter((id) => !topK.includes(id)).join(",")}`);
    if (forbiddenHits > 0) failures.push(`${c.id}: bounded returned ${forbiddenHits} forbidden (${forbiddenReturned.join(",")})`);
    const unexpectedPartial = (res.body.partialReasons as string[]).filter((x) => x !== "term_postings_capped");
    if (unexpectedPartial.length) failures.push(`${c.id}: partial ${unexpectedPartial.join(",")} with default caps (statements ${res.body.trace.statements})`);
    if (c.expectedEvidence.length && evidenceHit < c.expectedEvidence.length) failures.push(`${c.id}: verified evidence covered ${evidenceHit}/${c.expectedEvidence.length}`);
    if (boundDup > 0) failures.push(`${c.id}: bounded merge candidates missed the duplicate`);
    perCase.push({
      id: c.id, lang: c.lang, purpose: c.purpose, expected: c.expectedIds.length,
      bounded: { selected: ids.length, recallAtK: round(hitsK / c.expectedIds.length), recallAll: round(hitsAll / c.expectedIds.length), precisionAtK: round(hitsK / Math.max(1, Math.min(K, ids.length))), forbiddenHits, forbiddenAsNeighbour, partialReasons: res.body.partialReasons, statements: res.body.trace.statements, rounds: res.body.trace.rounds, statementsByLabel: res.body.trace.statementsByLabel, selectedNodes: ids.length, evidenceItems: evidenceItems.length, evidenceUnverified: evidenceItems.filter((x) => !x.quoteVerified).length, evidenceOmitted, forbiddenIds: forbiddenReturned, evidenceCovered: c.expectedEvidence.length ? round(evidenceHit / c.expectedEvidence.length) : null, packChars: data.pack.chars, packBytes: data.pack.bytes, packTokens: data.pack.estimatedTokens, completeness: res.body.completeness },
      baseline: { selected: first.length, recall: round(baseHits / c.expectedIds.length), precision: round(baseHits / first.length), forbiddenHits: baseForbidden, evidenceCovered: c.expectedEvidence.length ? 0 : null, packChars: baselineText.length, packBytes: bytes(baselineText), packTokens: estimateTokens(baselineText) },
      merge: { cases: merged, baselineDuplicateMissed: baseDup, baselineFalseMerges: baseFalse, boundedDuplicateMissed: boundDup, boundedFalseMerges: boundFalse },
    });
  }

  // ---- same-title / distinct-claim discrimination: an exact restatement must rank its own node first; the node that
  // states the opposite claim with a near-identical title must not be preferred, and is reported as a false-merge risk ----
  const discrimination: Array<Record<string, unknown>> = [];
  for (const [truth, other] of [["sim-personal", "sim-external"], ["sim-external", "sim-personal"]] as const) {
    const title = titleOf.get(truth)!;
    const extracted: ExtractedNode[] = [{ key: "x", type: "hypothesis", title, body: "", generationType: "ai_extracted", confidence: null, anchor: null, claimAttribution: null, frontier: null } as never];
    const baseTop = lexicalMergeCandidates(extracted, all)[0]?.existingNodeId ?? null;
    const found = await driver.post("search", { query: title, limit: 5 });
    const items = (found.body.data.items ?? []) as Array<{ id: string; title: string }>;
    const boundedTop = lexicalMergeCandidates(extracted, items)[0]?.existingNodeId ?? null;
    discrimination.push({ probe: title, truth, distinctClaim: other, baselineTop: baseTop, boundedTop, boundedOffersDistinctClaim: items.some((i) => i.id === other), boundedRankedFirst: items[0]?.id ?? null });
    if (boundedTop !== truth) failures.push(`merge discrimination: bounded top candidate for "${title}" was ${boundedTop}, expected ${truth}`);
  }

  const sel = <T,>(f: (r: any) => T) => perCase.map(f); // eslint-disable-line @typescript-eslint/no-explicit-any
  const lat = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return { n: s.length, p50: round(pct(s, 50), 2), p95: round(pct(s, 95), 2) }; };
  const mergeCases = sel((r) => r.merge.cases).reduce((a, b) => a + b, 0);
  const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
  const evidenceVals = sel((r) => r.bounded.evidenceCovered).filter((v): v is number => v !== null);
  const aggregate = {
    cases: perCase.length,
    byPurpose: { patch_matching: perCase.filter((r) => r.purpose === "patch_matching").length, qa: perCase.filter((r) => r.purpose === "qa").length },
    byLang: { en: perCase.filter((r) => r.lang === "en").length, zh: perCase.filter((r) => r.lang === "zh").length },
    bounded: { recallAtK: round(mean(sel((r) => r.bounded.recallAtK))), precisionAtK: round(mean(sel((r) => r.bounded.precisionAtK))), forbiddenLexicalHits: sum(sel((r) => r.bounded.forbiddenHits)), forbiddenAsNeighbour: sum(sel((r) => r.bounded.forbiddenAsNeighbour)), complete: perCase.filter((r) => (r.bounded as { completeness: string }).completeness === "complete").length, partial: perCase.filter((r) => (r.bounded as { completeness: string }).completeness === "partial").length, evidenceCoverage: round(mean(evidenceVals)), meanSelected: round(mean(sel((r) => r.bounded.selected)), 1), packChars: round(mean(sel((r) => r.bounded.packChars)), 0), packBytes: round(mean(sel((r) => r.bounded.packBytes)), 0), packTokens: round(mean(sel((r) => r.bounded.packTokens)), 0) },
    baseline: { recall: round(mean(sel((r) => r.baseline.recall))), precision: round(mean(sel((r) => r.baseline.precision)), 4), forbiddenHits: sum(sel((r) => r.baseline.forbiddenHits)), evidenceCoverage: 0, selected: first.length, packChars: baselineText.length, packBytes: bytes(baselineText), packTokens: estimateTokens(baselineText) },
    mergeDiscrimination: discrimination,
    merge: { cases: mergeCases, baselineDuplicateRate: round(sum(sel((r) => r.merge.baselineDuplicateMissed)) / Math.max(1, mergeCases)), baselineFalseMergeRate: round(sum(sel((r) => r.merge.baselineFalseMerges)) / Math.max(1, mergeCases)), boundedDuplicateRate: round(sum(sel((r) => r.merge.boundedDuplicateMissed)) / Math.max(1, mergeCases)), boundedFalseMergeRate: round(sum(sel((r) => r.merge.boundedFalseMerges)) / Math.max(1, mergeCases)) },
    latencyMs: { patch_matching: lat(latency.patch_matching!), qa: lat(latency.qa!), baselineMergeScan: lat(latency["baseline-merge"]!), boundedMergeSearch: lat(latency["bounded-merge"]!) },
    dbWork: { statements: { mean: round(mean(work.statements), 1), max: Math.max(...work.statements) }, rounds: { mean: round(mean(work.rounds), 1), max: Math.max(...work.rounds) }, rowsScanned: { mean: round(mean(work.rowsScanned), 1), max: Math.max(...work.rowsScanned) }, rowsReturned: { mean: round(mean(work.rowsReturned), 1) }, sourceBytesRead: { mean: round(mean(work.sourceBytesRead), 0), max: Math.max(...work.sourceBytesRead) }, responseBytes: { mean: round(mean(work.responseBytes), 0), max: Math.max(...work.responseBytes) }, baselineRowsLoaded: { nodes: all.length, edges: edgeCount } },
  };
  let commit = "unknown";
  try {
    commit = execSync("git rev-parse HEAD", { encoding: "utf8" }).trim();
    if (execSync("git status --porcelain --untracked-files=no", { encoding: "utf8" }).trim()) commit += "+dirty";
  } catch { /* not a git checkout */ }
  const meta = { driver: driverName, runsPerCase: RUNS, warmup: 1, sample: { cases: perCase.length, graphNodes: all.length, headSeq: fixture.headSeq }, machine: { platform: `${platform()} ${release()}`, cpu: cpus()[0]?.model ?? "unknown", cores: cpus().length, memGB: round(totalmem() / 2 ** 30, 1), node: process.version }, commit };
  const out = join(process.cwd(), "artifacts", "bench-retrieval");
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, `${driverName}.json`), JSON.stringify({ meta, aggregate, failures, perCase }, null, 2));
  console.log(`\nBENCH_STATEMENTS\n${perCase.filter((r) => r.purpose === "patch_matching").map((r) => { const b = r.bounded as Record<string, unknown>; return `${r.id}\tnodes=${b.selectedNodes}\trounds=${b.rounds}\tstatements=${b.statements}\t${JSON.stringify(b.statementsByLabel)}\t${JSON.stringify(b.partialReasons)}`; }).join("\n")}\nBENCH_CASES\n${perCase.map((r) => { const b = r.bounded as Record<string, unknown>; return `${r.id}\t${r.purpose}\t${b.completeness}\t${JSON.stringify(b.partialReasons)}\trecall@${K}=${b.recallAtK}\tevidence=${b.evidenceCovered}\titems=${b.evidenceItems}/unverified=${b.evidenceUnverified}/omitted=${b.evidenceOmitted}\tforbidden=${b.forbiddenHits}`; }).join("\n")}\nBENCH_META ${JSON.stringify(meta)}\nBENCH_AGGREGATE ${JSON.stringify(aggregate, null, 2)}\nBENCH_FAILURES (${failures.length})\n${failures.join("\n")}`);
  ro.close();
  await driver.close();
});
