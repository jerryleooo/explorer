/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Builders for EGDL tests (#17): hand-shaped graphs that exercise every grammar feature, and a seeded random
 * generator for round-trip property tests. The committed `tests/fixtures/egdl/*.egdl` files are printed from these.
 */
import { artifactDigest, contentHashOf } from "../../src/interchange/canonical";

export const NS = "6f1c2a9e-0000-4000-8000-000000000017";
const T = (n: number) => new Date(Date.UTC(2026, 11, 1, 9, 0, n)).toISOString();

export async function seal<T extends Record<string, any>>(body: T): Promise<T & { contentDigest: string }> {
  const { contentDigest: _c, ...rest } = body as any;
  return { ...rest, contentDigest: await artifactDigest(rest) } as any;
}

const attribution = (authorship: string, generationType: string, extra: Record<string, unknown> = {}, approvedAt: string | null = T(5)) => ({
  authorship,
  generationType,
  approvedByHuman: approvedAt !== null,
  approvedAt,
  provenance: { generationType, ...extra },
});
const claim = (origin: string, speaker: string | null = null, evidence: string | null = null, basis?: string) => ({ origin, speaker, evidence, ...(basis ? { basis } : {}) });

export async function source(id: string, kind: string, origin: string, name: string, content: string, extra: Record<string, unknown> = {}) {
  return { id, kind, origin, name, content, contentHash: await contentHashOf(content), createdAt: T(1), ...extra };
}

const envelope = () => ({
  format: "explorer-graph",
  formatVersion: "1.0",
  namespace: NS,
  features: ["layout:live"],
  requires: [] as string[],
  generator: { name: "explorer", version: "0.1.0", schemaLevel: "0007" },
});

/** A graph that uses every kind of statement and field. */
export async function richSnapshot() {
  const sources = [
    await source("s_notes", "markdown", "personal", "notes.md", "# HBM 供应\n第三行：HBM 产能紧张\nplain English line\n"),
    await source("s_call", "text", "external", "Q3 call.txt", "Analyst: HBM3E yields improved in Q3.\n", {
      author: "Analyst A",
      publisher: null,
      originalUrl: "https://example.com/q3",
      publishedAt: "2026-10-01",
    }),
  ].sort((a, b) => (a.id < b.id ? -1 : 1));
  const node = (id: string, type: string, title: string, extra: Record<string, unknown> = {}) => ({
    id,
    type,
    title,
    body: "",
    status: "open",
    stopNote: null,
    confidence: null,
    domain: "chips",
    sourceRefs: [] as string[],
    claimAttribution: claim("personal"),
    attribution: attribution("human", "human", { sessionId: "sess-1" }),
    createdAt: T(2),
    updatedAt: T(3),
    ...extra,
  });
  const edge = (id: string, s: string, t: string, type: string, extra: Record<string, unknown> = {}) => ({
    id,
    sourceId: s,
    targetId: t,
    type,
    metadata: {},
    attribution: attribution("human", "human"),
    createdAt: T(4),
    ...extra,
  });
  const nodes = [
    node("n_Q", "question", "为什么 HBM 供应紧张？ Why is HBM supply tight?", {
      body: "Why is HBM supply tight?\n跨语言正文，保留原样。\n  indented line\n\ttabbed\nquote \"x\" and \\ backslash\n\"\"\"\nlast line with trailing space ",
      confidence: 0.6,
      sourceRefs: ["s_call", "s_notes"],
      attribution: attribution("human", "human", { sourceId: "s_notes", anchor: { lineStart: 2, lineEnd: 2, quote: "第三行：HBM 产能紧张" }, sessionId: "sess-1" }),
      layout: { x: 120, y: -40.5, pinned: true },
    }),
    node("n_H", "hypothesis", "Capacity shifts to HBM3E", {
      status: "needs_more_evidence",
      stopNote: "waiting for the Q4 call",
      confidence: 0.35,
      domain: "fabs",
      claimAttribution: claim("external", "Analyst A", "Q3 call", "source"),
      attribution: attribution("ai", "ai_extracted", { capabilityId: "capture", capabilityVersion: "2", model: "m-1", traceId: "t-1", mergedCount: 2 }, null),
      layout: { x: null, y: null, pinned: false },
    }),
    node("n_C", "evidence", "Contradicting claim: capacity is fine", {
      claimAttribution: claim("external", "Analyst B", null, "content"),
      sourceRefs: ["s_call"],
    }),
    node("n_X", "finding", "A finding with 'quotes', $dollars, #hash and , commas"),
  ];
  const edges = [
    edge("e_1", "n_Q", "n_H", "led_to"),
    edge("e_2", "n_H", "n_Q", "supports"),
    edge("e_3", "n_Q", "n_H", "similar_to", { metadata: { weight: 3, tags: ["a", "b"], note: "整数 + text" } }),
    edge("e_4", "n_C", "n_H", "contradicts", { attribution: attribution("mixed", "ai_transformed", { interchange: { namespace: "ns2", externalId: "ext-1", artifactDigest: `sha256:${"a".repeat(64)}`, jobId: "job-1" } }) }),
    edge("e_5", "n_H", "n_X", "requires", { attribution: attribution("human", "import", { sourceId: "s_call" }) }),
  ];
  const frontiers = [
    { nodeId: "n_H", potential: "high", uncertainty: "medium", nextAction: "Check SK hynix capex", blockedBy: null, reopenCondition: "after Q4 results", lastExploredAt: T(7), authorship: "human", generationType: "human", approvedByHuman: true },
    { nodeId: "n_Q", potential: null, uncertainty: null, nextAction: null, blockedBy: "access to the paper", reopenCondition: null, lastExploredAt: T(8), authorship: "ai", generationType: "ai_generated", approvedByHuman: false },
  ];
  const anchors = [
    { id: "a_1", nodeId: "n_H", sourceId: "s_call", lineStart: 1, lineEnd: 1, quote: "Analyst: HBM3E yields improved in Q3.", claimAttribution: claim("external", "Analyst A"), createdAt: T(6) },
    { id: "a_2", nodeId: "n_H", sourceId: "s_notes", lineStart: 2, lineEnd: 3, quote: "第三行：HBM 产能紧张", claimAttribution: claim("personal", null, null, "human"), createdAt: T(6) },
    { id: "a_3", nodeId: "n_Q", sourceId: "s_notes", lineStart: null, lineEnd: null, quote: null, claimAttribution: claim("unknown"), createdAt: T(6) },
  ];
  const boundary = [
    {
      edge: edge("e_7", "n_H", "n_OUT", "requires", { metadata: { k: "v" } }),
      outside: { nodeId: "n_OUT", type: "question", title: "Out-of-scope node", domain: "fabs", side: "target" },
    },
    {
      edge: edge("e_8", "n_OUT2", "n_X", "derived_from"),
      outside: { nodeId: "n_OUT2", type: "evidence", title: "Another\nmultiline outside title", domain: "power", side: "source" },
    },
  ];
  return seal({
    ...envelope(),
    kind: "snapshot",
    profile: "knowledge",
    generatedAt: T(30),
    extensions: { "com.example.demo": { note: "x".repeat(10), n: [1, 2, { z: null }] } },
    revision: { namespace: NS, seq: 12, revisionId: "rev_9d1c", historyComplete: false },
    scope: { rootNodeIds: ["n_H"], depth: 2, domains: ["chips", "fabs"], edgeTypes: null },
    sourceMetadata: { mode: "live", cutoff: { s_call: 3 }, history: "from-baseline", replayable: false },
    nodes: nodes.sort((a, b) => (a.id < b.id ? -1 : 1)),
    edges: edges.sort((a, b) => (a.id < b.id ? -1 : 1)),
    boundary,
    frontiers: frontiers.sort((a, b) => (a.nodeId < b.nodeId ? -1 : 1)),
    anchors,
    sources,
  });
}

/** A patch that uses every one of the eleven #6 verbs and every absent / null / value distinction. */
export async function richPatch() {
  const s = await source("s_new", "text", "external", "analyst.txt", "Analyst: HBM3E yields improved in Q3.\nsecond line\n");
  const op = (opId: string, op: Record<string, unknown>, dependsOn: string[] = []) => ({ opId, dependsOn, op });
  const level = (potential: string | null, extra: Record<string, unknown> = {}) => ({ potential, uncertainty: null, nextAction: null, blockedBy: null, reopenCondition: null, ...extra });
  return seal({
    ...envelope(),
    features: [],
    kind: "patch",
    profile: "knowledge",
    base: { namespace: NS, seq: 12, revisionId: "rev_9d1c" },
    sources: [s],
    operations: [
      op("add-e2", {
        kind: "add_node",
        nodeId: "$e2",
        node: {
          type: "evidence",
          title: "HBM3E yields improved",
          body: "line 1\nline 2",
          domain: "chips",
          confidence: 0.7,
          status: "open",
          stopNote: null,
          generationType: "ai_extracted",
          anchor: { lineStart: 1, lineEnd: 1, quote: "Analyst: HBM3E yields improved in Q3." },
          claimAttribution: { origin: "external", speaker: "Analyst", evidence: null },
          frontier: { potential: "high", nextAction: null },
          x: 12.5,
          y: null,
        },
        possibleDuplicateOf: { nodeId: "n_H", reason: "same claim, other wording" },
      }),
      op("add-bare", { kind: "add_node", nodeId: "$n.2", node: { type: "question", title: "minimal", anchor: null, frontier: null, claimAttribution: {} } }),
      op("link", { kind: "add_edge", edgeId: "$x", sourceId: "n_H", targetId: "$e2", type: "supports", generationType: "ai_extracted" }, ["add-e2"]),
      op("link2", { kind: "add_edge", edgeId: "$a.b:c", sourceId: "$e2", targetId: "$n.2", type: "led_to" }, ["add-e2", "add-bare"]),
      op("conf", { kind: "update_node", nodeId: "n_H", set: { confidence: 0.7 }, expect: { confidence: 0.5 } }),
      op("stop", {
        kind: "update_node",
        nodeId: "n_H",
        set: { stopNote: null, title: "New title", claimAttribution: { origin: "personal", speaker: null, evidence: null }, sourceRefs: ["s_new", "s_notes"], type: "finding", status: "validated", domain: "fabs", body: "b" },
        expect: { stopNote: "waiting for data", sourceRefs: [] },
      }),
      op("reopen", { kind: "set_status", nodeId: "n_R", status: "open", stopNote: null, expect: { status: "parked" } }),
      op("reopen2", { kind: "set_status", nodeId: "n_R", status: "blocked" }),
      op("front", { kind: "set_frontier", nodeId: "n_R", set: { potential: "high", uncertainty: null, nextAction: "Re-check after Q4", blockedBy: null, reopenCondition: null }, expect: null }),
      op("front2", { kind: "set_frontier", nodeId: "n_Q", set: level("low"), expect: level("high", { nextAction: "x" }) }),
      op("front3", { kind: "set_frontier", nodeId: "n_Q", set: level("low") }),
      op("unfront", { kind: "clear_frontier", nodeId: "n_Z", expect: level("low", { uncertainty: "high" }) }),
      op("unfront2", { kind: "clear_frontier", nodeId: "n_Y" }),
      op("retype", { kind: "update_edge", edgeId: "e_3", set: { type: "contradicts" }, expect: { type: "similar_to" } }),
      op("retype2", { kind: "update_edge", edgeId: "e_3", set: { type: "led_to" } }),
      op("drop", { kind: "remove_edge", edgeId: "e_9", expect: { type: "blocked_by" } }),
      op("drop2", { kind: "remove_edge", edgeId: "e_10" }),
      op("gone", { kind: "remove_node", nodeId: "n_old", expect: { title: "Obsolete question", confidence: null } }),
      op("gone2", { kind: "remove_node", nodeId: "n_old2" }),
      op("fold", { kind: "merge_nodes", fromId: "n_dup", intoId: "n_H" }),
      op("fold2", { kind: "merge_nodes", fromId: "$e2", intoId: "n_H" }, ["add-e2"]),
      op("cite", { kind: "attach_source", nodeId: "n_E1", sourceId: "s_new", anchor: { lineStart: 1, lineEnd: 1, quote: "Analyst: HBM3E yields improved in Q3." }, claimAttribution: { origin: "external", speaker: "Analyst" } }),
      op("cite2", { kind: "attach_source", nodeId: "$e2", sourceId: "s_new", anchor: null, claimAttribution: {} }, ["add-e2"]),
      op("cite3", { kind: "attach_source", nodeId: "n_E1" }),
    ],
  });
}

// ------------------------------------------------------------------------------------------ seeded generator

export function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ALPHABET = [..."abcXYZ019 _-.:$,#\"'\\/{}[]"].concat(["\n", "\t", " ", "  ", "\r", "\u0001", "\u007f", "中", "文", "é", "🧠", "😀", " ", '"""', "\\u{20}", "\\", "''' ", "﻿"]);

export function randomText(rand: () => number, max = 40): string {
  const n = Math.floor(rand() * max);
  let s = "";
  for (let i = 0; i < n; i++) s += ALPHABET[Math.floor(rand() * ALPHABET.length)]!;
  return s;
}

const pick = <T>(rand: () => number, list: readonly T[]): T => list[Math.floor(rand() * list.length)]!;
const maybe = <T>(rand: () => number, value: () => T, p = 0.5): T | undefined => (rand() < p ? value() : undefined);
const ID_CHARS = "abcdefghijklmnopqrstuvwxyz0123456789._:-";
export const randomId = (rand: () => number, prefix = ""): string => prefix + Array.from({ length: 1 + Math.floor(rand() * 10) }, () => ID_CHARS[Math.floor(rand() * ID_CHARS.length)]).join("");
const KEYWORDISH = ["status", "lines", "source", "json", "null", "none", "text", "after"];

const NODE_TYPES = ["question", "hypothesis", "evidence", "experiment", "finding", "opportunity"];
const EDGE_TYPES = ["led_to", "supports", "contradicts", "derived_from", "requires", "blocked_by", "similar_to"];
const STATUSES = ["open", "validated", "rejected", "blocked", "parked", "low_roi", "needs_more_evidence"];
const GEN = ["human", "ai_extracted", "ai_generated", "ai_transformed", "import", "external_source"];
const ORIGINS = ["personal", "external", "ai", "mixed", "unknown"];
const LEVELS = ["low", "medium", "high"];

function randomJson(rand: () => number, depth = 0): unknown {
  const r = rand();
  if (depth > 3 || r < 0.3) return pick(rand, [null, true, false, Math.round(rand() * 1000) / 10, randomText(rand, 12), 0, -1.5, 1e21]);
  if (r < 0.65) return Array.from({ length: Math.floor(rand() * 4) }, () => randomJson(rand, depth + 1));
  const o: Record<string, unknown> = {};
  for (let i = 0; i < Math.floor(rand() * 4); i++) o[randomText(rand, 6)] = randomJson(rand, depth + 1);
  return o;
}

/** A structurally rich random Snapshot (not necessarily #16-valid: the round trip is on JSON structure). */
export async function randomSnapshot(seed: number) {
  const rand = prng(seed);
  const idPool = () => (rand() < 0.1 ? pick(rand, KEYWORDISH) : randomId(rand));
  const nodeIds = Array.from(new Set(Array.from({ length: 1 + Math.floor(rand() * 5) }, () => `n.${idPool()}`))).sort();
  const sourceIds = Array.from(new Set(Array.from({ length: Math.floor(rand() * 3) }, () => `s.${idPool()}`))).sort();
  const sources = [];
  for (const id of sourceIds) {
    const content = randomText(rand, 80);
    sources.push({
      id,
      kind: pick(rand, ["text", "markdown", "interchange"]),
      origin: pick(rand, ["personal", "external", "mixed", "unknown"]),
      name: randomText(rand, 12),
      content,
      contentHash: await contentHashOf(content),
      ...(rand() < 0.4 ? { author: maybe(rand, () => randomText(rand, 8), 0.5) ?? null } : {}),
      ...(rand() < 0.4 ? { publisher: maybe(rand, () => randomText(rand, 8), 0.5) ?? null } : {}),
      ...(rand() < 0.4 ? { originalUrl: maybe(rand, () => "https://e.x/" + randomId(rand), 0.5) ?? null } : {}),
      ...(rand() < 0.4 ? { publishedAt: maybe(rand, () => "2026-01-02", 0.5) ?? null } : {}),
      createdAt: T(1),
    });
  }
  const attr = () => {
    const generationType = pick(rand, GEN);
    const provenance: Record<string, unknown> = { generationType: rand() < 0.1 ? pick(rand, GEN) : generationType };
    if (sourceIds.length && rand() < 0.3) provenance.sourceId = pick(rand, sourceIds);
    if (rand() < 0.3) provenance.anchor = { lineStart: Math.floor(rand() * 5), lineEnd: Math.floor(rand() * 9), quote: randomText(rand, 20) };
    if (rand() < 0.3) provenance.sessionId = randomText(rand, 10);
    if (rand() < 0.2) provenance.mergedCount = Math.floor(rand() * 5);
    return {
      authorship: pick(rand, ["human", "ai", "mixed"]),
      generationType,
      provenance,
      approvedByHuman: rand() < 0.5,
      approvedAt: rand() < 0.5 ? T(9) : null,
    };
  };
  const rclaim = () => ({ origin: pick(rand, ORIGINS), speaker: maybe(rand, () => randomText(rand, 10)) ?? null, evidence: maybe(rand, () => randomText(rand, 10)) ?? null, ...(rand() < 0.4 ? { basis: pick(rand, ["source", "content", "model", "generated", "human", "merge", "legacy"]) } : {}) });
  const nodes = nodeIds.map((id) => ({
    id,
    type: pick(rand, NODE_TYPES),
    title: randomText(rand, rand() < 0.1 ? 600 : 30),
    body: rand() < 0.05 ? "y".repeat(5000 + Math.floor(rand() * 3000)) : randomText(rand, rand() < 0.2 ? 400 : 20),
    status: pick(rand, STATUSES),
    stopNote: maybe(rand, () => randomText(rand, 12)) ?? null,
    confidence: rand() < 0.5 ? Math.round(rand() * 100) / 100 : null,
    domain: rand() < 0.3 ? pick(rand, KEYWORDISH) : randomText(rand, 8),
    sourceRefs: sourceIds.filter(() => rand() < 0.4),
    claimAttribution: rclaim(),
    attribution: attr(),
    createdAt: T(2),
    updatedAt: T(3),
    ...(rand() < 0.4 ? { layout: { x: rand() < 0.2 ? null : Math.round(rand() * 1000) / 10 - 50, y: rand() < 0.2 ? null : Math.round(rand() * 1000) / 10, pinned: rand() < 0.5 } } : {}),
  }));
  const edges = Array.from({ length: Math.floor(rand() * 6) }, (_, i) => ({
    id: `e.${i}.${randomId(rand)}`,
    sourceId: pick(rand, nodeIds),
    targetId: pick(rand, nodeIds),
    type: pick(rand, EDGE_TYPES),
    metadata: rand() < 0.4 ? { a: randomJson(rand, 1) } : {},
    attribution: attr(),
    createdAt: T(4),
  })).sort((a, b) => (a.id < b.id ? -1 : 1));
  const frontiers = nodeIds
    .filter(() => rand() < 0.4)
    .map((nodeId) => ({
      nodeId,
      potential: maybe(rand, () => pick(rand, LEVELS)) ?? null,
      uncertainty: maybe(rand, () => pick(rand, LEVELS)) ?? null,
      nextAction: maybe(rand, () => randomText(rand, 20)) ?? null,
      blockedBy: maybe(rand, () => randomText(rand, 20)) ?? null,
      reopenCondition: maybe(rand, () => randomText(rand, 20)) ?? null,
      lastExploredAt: T(7),
      authorship: pick(rand, ["human", "ai", "mixed"]),
      generationType: pick(rand, GEN),
      approvedByHuman: rand() < 0.5,
    }));
  const anchors = sourceIds.length
    ? Array.from({ length: Math.floor(rand() * 4) }, (_, i) => ({
        id: `a.${i}.${randomId(rand)}`,
        nodeId: pick(rand, nodeIds),
        sourceId: pick(rand, sourceIds),
        lineStart: rand() < 0.2 ? null : Math.floor(rand() * 5),
        lineEnd: rand() < 0.2 ? null : Math.floor(rand() * 9),
        quote: maybe(rand, () => randomText(rand, 30)) ?? null,
        claimAttribution: rclaim(),
        createdAt: T(6),
      })).sort((a, b) => (a.id < b.id ? -1 : 1))
    : [];
  const boundary = Array.from({ length: Math.floor(rand() * 2) }, (_, i) => {
    const out = `out.${i}.${randomId(rand)}`;
    const inside = pick(rand, nodeIds);
    const sideTarget = rand() < 0.5;
    return {
      edge: { id: `eb.${i}.${randomId(rand)}`, sourceId: sideTarget ? inside : out, targetId: sideTarget ? out : inside, type: pick(rand, EDGE_TYPES), metadata: {}, attribution: attr(), createdAt: T(4) },
      outside: { nodeId: out, type: pick(rand, NODE_TYPES), title: randomText(rand, 20), domain: randomText(rand, 8), side: sideTarget ? "target" : "source" },
    };
  }).sort((a, b) => (a.edge.id < b.edge.id ? -1 : 1));
  const withNamespace = rand() < 0.3;
  return seal({
    ...envelope(),
    features: rand() < 0.5 ? ["layout:live", randomText(rand, 8), "x,y"] : [],
    requires: [],
    ...(rand() < 0.5 ? { generatedAt: T(30) } : {}),
    ...(withNamespace ? { extensions: { "com.example.big": { s: "z".repeat(rand() < 0.3 ? 70_000 : 20), j: randomJson(rand) } } } : {}),
    kind: "snapshot",
    profile: "knowledge",
    revision: { namespace: NS, seq: Math.floor(rand() * 100), revisionId: randomId(rand, "rev_"), historyComplete: rand() < 0.5 },
    scope: rand() < 0.4 ? null : { rootNodeIds: nodeIds.slice(0, 1), depth: Math.floor(rand() * 5), domains: rand() < 0.5 ? null : [randomText(rand, 5)], edgeTypes: rand() < 0.5 ? null : [pick(rand, EDGE_TYPES)] },
    sourceMetadata: { mode: pick(rand, ["fixed", "live"]), cutoff: rand() < 0.5 ? {} : Object.fromEntries(sourceIds.map((id) => [id, Math.floor(rand() * 5)])), history: "from-baseline", replayable: rand() < 0.5 },
    nodes,
    edges,
    boundary,
    frontiers,
    anchors,
    sources,
  });
}

export async function randomPatch(seed: number) {
  const rand = prng(seed);
  const refs = ["n_a", "n_b", "n.c", "$t1", "$t.2", "$" + "z".repeat(127), "status", "none"];
  const ref = () => pick(rand, refs);
  const nullable = <V>(v: () => V): V | null => (rand() < 0.3 ? null : v());
  const know = () => {
    const o: Record<string, unknown> = {};
    if (rand() < 0.3) o.type = pick(rand, NODE_TYPES);
    if (rand() < 0.3) o.title = randomText(rand, 20);
    if (rand() < 0.3) o.body = randomText(rand, 100);
    if (rand() < 0.3) o.status = pick(rand, STATUSES);
    if (rand() < 0.3) o.stopNote = nullable(() => randomText(rand, 10));
    if (rand() < 0.3) o.confidence = nullable(() => Math.round(rand() * 100) / 100);
    if (rand() < 0.3) o.domain = randomText(rand, 8);
    if (rand() < 0.3) o.claimAttribution = { origin: pick(rand, ORIGINS), speaker: nullable(() => randomText(rand, 6)), evidence: nullable(() => randomText(rand, 6)) };
    if (rand() < 0.3) o.sourceRefs = Array.from({ length: Math.floor(rand() * 3) }, () => randomId(rand));
    return o;
  };
  const front = () => ({ potential: nullable(() => pick(rand, LEVELS)), uncertainty: nullable(() => pick(rand, LEVELS)), nextAction: nullable(() => randomText(rand, 10)), blockedBy: nullable(() => randomText(rand, 10)), reopenCondition: nullable(() => randomText(rand, 10)) });
  const partialClaim = () => {
    const o: Record<string, unknown> = {};
    if (rand() < 0.5) o.origin = pick(rand, ORIGINS);
    if (rand() < 0.5) o.speaker = nullable(() => randomText(rand, 6));
    if (rand() < 0.5) o.evidence = nullable(() => randomText(rand, 6));
    return o;
  };
  const anchor = () => ({ lineStart: Math.floor(rand() * 4), lineEnd: Math.floor(rand() * 9), quote: randomText(rand, 25) });
  const ops: Array<{ opId: string; dependsOn: string[]; op: Record<string, unknown> }> = [];
  const n = 1 + Math.floor(rand() * 8);
  for (let i = 0; i < n; i++) {
    const opId = `op${i}${rand() < 0.2 ? ":" : ""}`;
    const dependsOn = i > 0 && rand() < 0.4 ? [ops[Math.floor(rand() * i)]!.opId] : [];
    const kind = pick(rand, ["add_node", "add_edge", "update_node", "remove_node", "update_edge", "remove_edge", "merge_nodes", "attach_source", "set_frontier", "clear_frontier", "set_status"]);
    let op: Record<string, unknown>;
    switch (kind) {
      case "add_node": {
        const node: Record<string, unknown> = { type: pick(rand, NODE_TYPES), title: randomText(rand, 20) };
        if (rand() < 0.4) node.body = randomText(rand, 60);
        if (rand() < 0.4) node.domain = randomText(rand, 6);
        if (rand() < 0.4) node.confidence = nullable(() => Math.round(rand() * 10) / 10);
        if (rand() < 0.3) node.status = pick(rand, STATUSES);
        if (rand() < 0.3) node.stopNote = nullable(() => randomText(rand, 9));
        if (rand() < 0.3) node.generationType = pick(rand, GEN);
        if (rand() < 0.3) node.anchor = nullable(anchor);
        if (rand() < 0.3) node.claimAttribution = partialClaim();
        if (rand() < 0.3) node.frontier = nullable(() => Object.fromEntries(Object.entries(front()).filter(() => rand() < 0.5)));
        if (rand() < 0.2) node.x = nullable(() => rand() * 10);
        if (rand() < 0.2) node.y = nullable(() => rand() * 10);
        op = { kind, nodeId: `$a${i}`, node, ...(rand() < 0.2 ? { possibleDuplicateOf: { nodeId: randomId(rand), reason: randomText(rand, 10) } } : {}) };
        break;
      }
      case "add_edge":
        op = { kind, edgeId: `$e${i}`, sourceId: ref(), targetId: ref(), type: pick(rand, EDGE_TYPES), ...(rand() < 0.3 ? { generationType: pick(rand, GEN) } : {}) };
        break;
      case "update_node":
        op = { kind, nodeId: ref(), set: know(), ...(rand() < 0.5 ? { expect: know() } : {}) };
        break;
      case "remove_node":
        op = { kind, nodeId: randomId(rand), ...(rand() < 0.5 ? { expect: know() } : {}) };
        break;
      case "update_edge":
        op = { kind, edgeId: randomId(rand), set: { type: pick(rand, EDGE_TYPES) }, ...(rand() < 0.5 ? { expect: { type: pick(rand, EDGE_TYPES) } } : {}) };
        break;
      case "remove_edge":
        op = { kind, edgeId: randomId(rand), ...(rand() < 0.5 ? { expect: { type: pick(rand, EDGE_TYPES) } } : {}) };
        break;
      case "merge_nodes":
        op = { kind, fromId: ref(), intoId: ref() };
        break;
      case "attach_source":
        op = {
          kind,
          nodeId: ref(),
          ...(rand() < 0.5 ? { sourceId: randomId(rand) } : {}),
          ...(rand() < 0.5 ? { anchor: nullable(anchor) } : {}),
          ...(rand() < 0.5 ? { claimAttribution: partialClaim() } : {}),
        };
        break;
      case "set_frontier":
        op = { kind, nodeId: ref(), set: front(), ...(rand() < 0.3 ? { expect: null } : rand() < 0.5 ? { expect: front() } : {}) };
        break;
      case "clear_frontier":
        op = { kind, nodeId: ref(), ...(rand() < 0.5 ? { expect: front() } : {}) };
        break;
      default:
        op = { kind: "set_status", nodeId: ref(), status: pick(rand, STATUSES), ...(rand() < 0.5 ? { stopNote: nullable(() => randomText(rand, 8)) } : {}), ...(rand() < 0.5 ? { expect: { status: pick(rand, STATUSES) } } : {}) };
    }
    ops.push({ opId, dependsOn, op });
  }
  const content = randomText(rand, 60);
  return seal({
    ...envelope(),
    features: [],
    kind: "patch",
    profile: "knowledge",
    base: { namespace: NS, seq: Math.floor(rand() * 50), revisionId: randomId(rand, "rev_") },
    sources: rand() < 0.5 ? [{ id: "s_gen", kind: "text", origin: "external", name: randomText(rand, 8), content, contentHash: await contentHashOf(content), createdAt: T(1) }] : [],
    operations: ops,
  });
}
