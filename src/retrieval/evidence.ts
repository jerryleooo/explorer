import { normalizeSourceOrigin, type ClaimAttribution, type SourceOrigin } from "../domain/types";
import { MAX_QUOTE, quoteOfLines } from "../import/extraction";
import { AnchorWindows, NodeStates, Round } from "./reader";
import type { Planned, Session } from "./session";
import { anchorFromRow, anchorsByIds, sourceLineBlocksWithTail, sourceMeta, sourceMetaAt, sourceMetaFromRow, sourceSpan, type AnchorState, type NodeState, type SourceMeta } from "./statements";
import { LINES_PER_BLOCK, splitLines } from "./sourceLines";
import { evidenceTrust } from "./trust";
import type { EntityRef, EvidenceItem, EvidenceRef } from "./types";

export interface EvidenceOptions {
  /** Evidence items per node in `retrieveContext`. */
  perNode: number;
  maxLines: number;
  maxChars: number;
}
export const DEFAULT_EVIDENCE: EvidenceOptions = { perNode: 3, maxLines: 80, maxChars: 8_000 };

/** An association at r: which excerpt of which source a node (or one of its anchors) cites. */
export interface Association {
  ref: EvidenceRef;
  lineStart: number;
  lineEnd: number;
  storedQuote: string;
  extractedClaim: ClaimAttribution | null;
  nodeClaim: ClaimAttribution;
}

interface Excerpt {
  text: string;
  truncated: boolean;
  verified: boolean;
  /** Lines whose text is (at least partly) in `text`. */
  deliveredLines?: number;
}

const decoder = () => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function toBytes(value: unknown): Uint8Array | null {
  if (value == null) return null;
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (Array.isArray(value)) return Uint8Array.from(value as number[]);
  if (typeof value === "string") return new TextEncoder().encode(value);
  return null;
}

/** Bytes per fallback chunk and chunks per call (§7.1): the most an unindexed source can cost is 4 x 64 KiB. */
export const FALLBACK_CHUNK_BYTES = 65_536;
export const FALLBACK_CHUNKS = 4;

/**
 * The bytes of lines `first .. first + count - 1` inside consecutive fallback chunks, found by counting LFs.
 * `null` = the source has fewer lines (it ended before `first`); `"work_cap"` = the lines are not (fully) inside what
 * was read, or a chunk was skipped by a cap. A chunk shorter than its size means the source ended there.
 */
export function locateLines(chunks: ReadonlyArray<Uint8Array | null>, first: number, count: number): Uint8Array | "work_cap" | null {
  let total = 0;
  for (let k = 0; k < FALLBACK_CHUNKS; k++) if (!chunks[k]) return "work_cap";
  const bytes = new Uint8Array(chunks.reduce((n, c) => n + c!.length, 0));
  for (const c of chunks) {
    bytes.set(c!, total);
    total += c!.length;
  }
  const ended = chunks.some((c) => c!.length < FALLBACK_CHUNK_BYTES);
  let line = 1;
  let start = first === 1 ? 0 : -1;
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] !== 0x0a) continue;
    if (line === first + count - 1 && start >= 0) return bytes.subarray(start, i);
    line++;
    if (line === first) start = i + 1;
  }
  // No LF ended the last cited line: it is complete only if the source itself ended inside what was read.
  if (!ended) return "work_cap";
  if (start < 0) return null;
  return bytes.subarray(start);
}

/** Excerpt of `lines` lines of `text`, skipping the first `skip`; `verified` compares the rebuilt quote with the stored one (§7.1). */
function excerptOf(a: Association, text: string, skip: number, count: number, opts: EvidenceOptions): Excerpt {
  const all = splitLines(text);
  const lines = all.slice(skip, skip + count);
  const first = Math.max(1, a.lineStart);
  const clamped = a.lineEnd - first + 1 > opts.maxLines;
  let out = lines.join("\n");
  let truncated = clamped;
  if (out.length > opts.maxChars) {
    out = out.slice(0, opts.maxChars);
    truncated = true;
  }
  const rebuilt = quoteOfLines(lines);
  const verified = lines.length > 0 && rebuilt === a.storedQuote && (!clamped || rebuilt.length >= MAX_QUOTE);
  // How many of the lines actually reached the caller: the last one counts if any of it is in `out`.
  let delivered = 0;
  let at = 0;
  for (const line of lines) {
    if (delivered > 0 && at >= out.length) break;
    delivered++;
    at += line.length + 1;
  }
  return { text: out, truncated, verified, deliveredLines: Math.max(1, delivered) };
}

/**
 * Two rounds, independent of source size (§7.1): (A) source metadata and the byte span of the cited lines from the
 * line-offset index, (B) the span itself, sliced as BLOB so offsets are bytes. Bytes are reserved before reading.
 */
export async function readExcerpts(
  session: Session,
  assocs: Association[],
  opts: EvidenceOptions,
  /** Nodes whose evidence is required (seeds): their statements may use the allowance held for them. */
  essentialNodes: ReadonlySet<string> = new Set(assocs.map((a) => a.ref.nodeId)),
): Promise<{ excerpts: Map<Association, Excerpt | null>; sources: Map<string, SourceMeta | null>; skipped: Set<Association> }> {
  const skipped = new Set<Association>();
  const unreadSources = new Set<string>();
  const ess = (a: Association) => essentialNodes.has(a.ref.nodeId);
  const need = <T extends Planned>(p: T, essential: boolean): T => (essential ? { ...p, essential: true } : p);
  const sources = new Map<string, SourceMeta | null>();
  const pastOrigin = new Map<string, SourceOrigin>();
  const excerpts = new Map<Association, Excerpt | null>();
  const spans = new Map<Association, { from: number; to: number; b0: number; first: number; lines: number } | null>();
  /** Sources with no line-offset rows at all (a write path that bypassed `indexSourceLines`): read by the bounded chunk fallback (§7.1). */
  const unindexed = new Map<Association, { first: number; lines: number }>();
  const roundA = new Round();
  const history = session.r !== null && (await session.hasSourceHistory());
  // Required (seed) evidence first, so a work cap never starves it in favour of neighbours; the second round's
  // statements for the required associations stay reserved while the first round plans optional ones.
  const ordered = [...assocs.filter(ess), ...assocs.filter((a) => !ess(a))];
  const metaDone = new Set<string>();
  const addMeta = (id: string, essential: boolean) => {
    if (metaDone.has(id)) return;
    metaDone.add(id);
    // A read that was skipped by a cap is not "no row": any excerpt of this source is omitted, never described with
    // metadata that is not the metadata at r (§7.3).
    roundA.add(need(sourceMeta(session.ws, id), essential), (rows) => {
      if (!rows) unreadSources.add(id);
      sources.set(id, rows && rows[0] ? sourceMetaFromRow(rows[0]) : null);
    });
    // §7.3: pinned results keep the metadata of their revision, so a later correction never changes their trust.
    if (history) {
      roundA.add(need(sourceMetaAt(session.ws, id, session.r!), essential), (rows) => {
        if (!rows) unreadSources.add(id);
        const before = rows?.[0] ? (JSON.parse((rows[0] as { before: string }).before) as { origin?: string | null }) : null;
        if (before) pastOrigin.set(id, normalizeSourceOrigin(before.origin));
      });
    }
  };
  for (const a of ordered.filter(ess)) addMeta(a.ref.sourceId, true);
  for (const a of ordered) {
    addMeta(a.ref.sourceId, ess(a));
    const first = Math.max(1, a.lineStart);
    const last = Math.max(first, Math.min(a.lineEnd, first + opts.maxLines - 1));
    const b0 = Math.floor((first - 1) / LINES_PER_BLOCK);
    const b1 = Math.floor((last - 1) / LINES_PER_BLOCK);
    roundA.add(need(sourceLineBlocksWithTail(session.ws, a.ref.sourceId, b0, b1 + 1), ess(a)), (rows) => {
      if (!rows) skipped.add(a);
      const offsets = new Map((rows ?? []).map((r) => [(r as { block: number }).block, (r as { byte_offset: number }).byte_offset]));
      const from = offsets.get(b0);
      const topBlock = Math.max(...offsets.keys(), -1);
      const to = offsets.get(b1 + 1) ?? (topBlock >= b0 ? offsets.get(topBlock) : undefined);
      if (rows && rows.length === 0) unindexed.set(a, { first, lines: last - first + 1 });
      spans.set(a, from === undefined || to === undefined || !rows ? null : { from, to, b0, first, lines: last - first + 1 });
    });
  }
  // The hold is an estimate for the common indexed path (about 2 statements per required citation). An unindexed source costs
  // up to FALLBACK_CHUNKS more in the extra round; required (essential) statements are not limited by the hold, so they
  // are never starved by it, but optional ones may be skipped as work_cap.
  const essentialCount = assocs.filter(ess).length;
  session.reserve({ rounds: 0, statements: essentialCount, rows: essentialCount * 2 });
  await roundA.run(session);
  session.release();
  for (const a of assocs) if (unreadSources.has(a.ref.sourceId)) skipped.add(a);
  for (const [id, origin] of pastOrigin) {
    const live = sources.get(id);
    if (live) sources.set(id, { ...live, origin });
  }

  const roundB = new Round();
  for (const a of ordered) {
    const sp = spans.get(a);
    if (skipped.has(a) || !sp || sp.to <= sp.from) {
      excerpts.set(a, null);
      continue;
    }
    roundB.add(need(sourceSpan(session.ws, a.ref.sourceId, sp.from, sp.to - sp.from), ess(a)), (rows) => {
      if (!rows) skipped.add(a);
      const bytes = rows && rows[0] ? toBytes((rows[0] as { chunk: unknown }).chunk) : null;
      if (!bytes) return void excerpts.set(a, null);
      let text: string;
      try {
        text = decoder().decode(bytes);
      } catch {
        return void excerpts.set(a, { text: "", truncated: false, verified: false });
      }
      excerpts.set(a, excerptOf(a, text, sp.first - (sp.b0 * LINES_PER_BLOCK + 1), sp.lines, opts));
    });
  }
  if (roundB.size) await roundB.run(session);

  // Fallback (§7.1): a source without line rows is read as at most FALLBACK_CHUNKS BLOB chunks, each reserved before it is
  // issued, in one extra round. The cited lines are located by counting LFs; if they do not fit in what was read, the
  // excerpt is omitted as `work_cap` (never a stored quote posing as read).
  const roundC = new Round();
  const chunks = new Map<string, Array<Uint8Array | null> | null>();
  for (const a of ordered) {
    const fb = unindexed.get(a);
    if (!fb || skipped.has(a) || chunks.has(a.ref.sourceId)) continue;
    const list: Array<Uint8Array | null> = [];
    chunks.set(a.ref.sourceId, list);
    for (let k = 0; k < FALLBACK_CHUNKS; k++) {
      roundC.add(need(sourceSpan(session.ws, a.ref.sourceId, 1 + k * FALLBACK_CHUNK_BYTES, FALLBACK_CHUNK_BYTES), ess(a)), (rows) => {
        list[k] = rows && rows[0] ? toBytes((rows[0] as { chunk: unknown }).chunk) ?? new Uint8Array() : null;
      });
    }
  }
  if (roundC.size) await roundC.run(session);
  for (const a of ordered) {
    const fb = unindexed.get(a);
    if (!fb || skipped.has(a)) continue;
    const list = chunks.get(a.ref.sourceId) ?? [];
    const located = locateLines(list, fb.first, fb.lines);
    if (located === "work_cap") {
      skipped.add(a);
      session.markPartial("work_cap");
      continue;
    }
    if (located === null) {
      excerpts.set(a, null);
      continue;
    }
    let text: string;
    try {
      text = decoder().decode(located);
    } catch {
      excerpts.set(a, { text: "", truncated: false, verified: false });
      continue;
    }
    excerpts.set(a, excerptOf(a, text, 0, fb.lines, opts));
  }
  for (const a of assocs) if (!excerpts.has(a)) excerpts.set(a, null);
  return { excerpts, sources, skipped };
}

/** Evidence whose excerpt read was skipped by the work caps is omitted (never a stored quote posing as read). */
export function toItems(
  assocs: Association[],
  excerpts: Map<Association, Excerpt | null>,
  sources: Map<string, SourceMeta | null>,
  skipped: ReadonlySet<Association> = new Set(),
): EvidenceItem[] {
  const out: EvidenceItem[] = [];
  for (const a of assocs) {
    if (skipped.has(a)) continue;
    const src = sources.get(a.ref.sourceId);
    if (!src) continue;
    const ex = excerpts.get(a);
    const origin: SourceOrigin = src.origin;
    out.push({
      ref: a.ref,
      lineStart: a.lineStart,
      lineEnd: a.lineEnd,
      quote: ex?.text ?? a.storedQuote,
      ...(ex?.truncated ? { quoteTruncated: true, deliveredLineEnd: Math.min(a.lineEnd, Math.max(a.lineStart, 1) + (ex.deliveredLines ?? 1) - 1) } : {}),
      quoteVerified: ex?.verified ?? false,
      extractedClaim: a.extractedClaim,
      nodeClaim: a.nodeClaim,
      documentOrigin: origin,
      source: { id: src.id, name: src.name, kind: src.kind, contentHash: src.contentHash },
      trust: evidenceTrust(a.extractedClaim, a.nodeClaim, origin),
    });
  }
  return out;
}

export function primaryAssociation(node: NodeState): Association | null {
  const { sourceId, anchor } = node.provenance;
  if (!sourceId || !anchor) return null;
  return {
    ref: { nodeId: node.id, anchorId: null, sourceId },
    lineStart: anchor.lineStart,
    lineEnd: anchor.lineEnd,
    storedQuote: anchor.quote,
    extractedClaim: null,
    nodeClaim: node.claimAttribution,
  };
}

export function anchorAssociation(node: NodeState, anchor: AnchorState): Association | null {
  if (!anchor.anchor) return null;
  return {
    ref: { nodeId: node.id, anchorId: anchor.id, sourceId: anchor.sourceId },
    lineStart: anchor.anchor.lineStart,
    lineEnd: anchor.anchor.lineEnd,
    storedQuote: anchor.anchor.quote,
    extractedClaim: anchor.claimAttribution,
    nodeClaim: node.claimAttribution,
  };
}

/** Plans the anchor windows of `nodeIds` into `round`; the first `k` associations per node are evidence. */
export class EvidenceDiscovery {
  readonly anchors: AnchorWindows;

  constructor(
    private readonly session: Session,
    private readonly states: NodeStates,
    private readonly nodeIds: string[],
    private readonly k: number,
    private readonly essential: ReadonlySet<string> = new Set(nodeIds),
  ) {
    this.anchors = new AnchorWindows(session);
  }

  plan(round: Round): void {
    for (const id of this.nodeIds) this.anchors.want(round, id, this.k + 1, undefined, this.essential.has(id));
  }

  /** Widens inexact windows in further rounds while the caps allow, else marks `scan_window`. */
  async settle(): Promise<void> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const bad = this.anchors.inexact();
      if (!bad.length || this.session.exhausted()) break;
      const round = new Round();
      for (const b of bad) this.anchors.want(round, b.nodeId, this.k + 1, b.window, this.essential.has(b.nodeId));
      await round.run(this.session);
    }
    if (this.anchors.inexact().length) this.session.markPartial("scan_window");
    for (const id of this.nodeIds) if (!this.anchors.result.has(id)) this.session.markPartial("work_cap");
  }

  associations(nodeId: string): Association[] {
    const node = this.states.get(nodeId);
    if (!node) return [];
    const list: Association[] = [];
    const primary = primaryAssociation(node);
    if (primary) list.push(primary);
    for (const a of this.anchors.result.get(nodeId)?.items ?? []) {
      const assoc = anchorAssociation(node, a);
      if (assoc) list.push(assoc);
    }
    if (list.length > this.k) this.session.truncation.push({ kind: "evidence", entityRef: { type: "node", id: nodeId }, shown: this.k, hasMore: true });
    return list.slice(0, this.k);
  }
}

/** `getEvidence`: every ref is resolved against the accepted association at r (§7.1); any failure is `missing`. */
export async function resolveEvidenceRefs(
  session: Session,
  states: NodeStates,
  refs: EvidenceRef[],
  opts: EvidenceOptions,
): Promise<EvidenceItem[]> {
  const anchorStates = new Map<string, AnchorState | null>();
  const round = new Round();
  states.want(round, refs.map((r) => r.nodeId));
  const anchorIds = [...new Set(refs.flatMap((r) => (r.anchorId ? [r.anchorId] : [])))];
  for (const stmt of anchorsByIds(session.ws, anchorIds)) {
    const ids = stmt.params.slice(1) as string[];
    round.add(stmt, (rows) => {
      if (!rows) return;
      const live = new Map((rows as unknown[]).map((r) => anchorFromRow(r)).map((a) => [a.id, a] as const));
      for (const id of ids) anchorStates.set(id, session.stateOf<AnchorState>("anchor", id, live.get(id) ?? null));
    });
  }
  await round.run(session);

  const assocs: Array<{ ref: EvidenceRef; assoc: Association | null }> = refs.map((ref) => {
    const node = states.get(ref.nodeId);
    const miss = () => ({ ref, assoc: null });
    if (!node) return miss();
    if (ref.anchorId) {
      const anchor = anchorStates.get(ref.anchorId);
      if (!anchor || anchor.nodeId !== ref.nodeId || anchor.sourceId !== ref.sourceId) return miss();
      const a = anchorAssociation(node, anchor);
      return a ? { ref, assoc: a } : miss();
    }
    const p = primaryAssociation(node);
    return p && p.ref.sourceId === ref.sourceId ? { ref, assoc: p } : miss();
  });
  for (const { ref, assoc } of assocs) {
    if (!assoc) {
      const e: EntityRef = ref.anchorId ? { type: "anchor", id: ref.anchorId } : { type: "node", id: ref.nodeId };
      session.missing.push(e);
    }
  }
  const valid = assocs.flatMap((x) => (x.assoc ? [x.assoc] : []));
  const { excerpts, sources, skipped } = await readExcerpts(session, valid, opts);
  const items = toItems(valid, excerpts, sources, skipped);
  if (items.length < valid.length) {
    for (const nodeId of new Set(valid.filter((a) => skipped.has(a)).map((a) => a.ref.nodeId))) {
      session.truncation.push({ kind: "evidence", entityRef: { type: "node", id: nodeId }, shown: items.filter((i) => i.ref.nodeId === nodeId).length, hasMore: true });
    }
  }
  return items;
}
