import type { EffectSpec, Expectations } from "./caseSchema";
import { isAnchorAdded, isEdgeAdded, isNodeAdded, type Atom, type NodeAddedAtom } from "./effects";
import { anchorMatches, attributionMatches, nodeMatches, normalizeTitle, valueMatches } from "./match";
import type { RefMap } from "./refs";

/** Semantic scoring (spec §5.2–5.4): atoms consumed by specs under the best ID-independent slot assignment. */

export const MAX_ASSIGNMENTS = 10_000;

export interface ScoreInput {
  expected: Expectations;
  atoms: Atom[];
  refs: RefMap;
  /** Existing (S1) nodes, to count duplicates: new nodes repeating an existing node's type and normalized title. */
  existingNodes?: Array<{ type: string; title: string }>;
}

export interface Unmet {
  spec: EffectSpec;
  reason: string;
}

export interface ScoreResult {
  group: number | null;
  tp: number;
  fn: number;
  fp: number;
  consumed: string[];
  /** Atoms nobody consumed (unnecessary changes, whether or not strictScope turns them into FP). */
  unconsumed: Atom[];
  unmet: Unmet[];
  requiredSatisfied: boolean;
  mapping: Record<string, string>;
  /** Slot mapping by canonical content key, independent of IDs. */
  assignmentsTried: number;
  /** TP/FN/FP over atoms as in §5.4. */
  precision: number;
  recall: number;
  f1: number;
  duplicates: number;
  /** Distinct content-key tuples that reach the same best score: > 1 means the slots cannot be told apart (authoring error). */
  ambiguousBest: number;
}

class TooManyAssignments extends Error {}

/**
 * Canonical content key of a new node: (type, normalized title, sorted anchor ranges, sorted incident edges expressed with
 * fixture refs, or the other new node's own base key). Contains no IDs.
 */
export function canonicalNodeKeys(atoms: Atom[], refs: RefMap): Map<string, string> {
  const idToRef = new Map(Object.entries(refs).map(([ref, id]) => [id, ref]));
  const news = atoms.filter(isNodeAdded);
  const anchorsOf = (id: string) =>
    atoms
      .filter(isAnchorAdded)
      .filter((a) => a.node === id)
      .map((a) => `${idToRef.get(a.source) ?? "?"}:${a.lineStart}-${a.lineEnd}`)
      .sort();
  const base = new Map<string, string>();
  for (const n of news) base.set(n.id, `${n.node.type}|${normalizeTitle(n.node.title)}|${anchorsOf(n.id).join(",")}`);
  const label = (id: string) => idToRef.get(id) ?? (base.has(id) ? `new(${base.get(id)})` : "?");
  const out = new Map<string, string>();
  for (const n of news) {
    const edges = atoms
      .filter(isEdgeAdded)
      .filter((a) => a.src === n.id || a.dst === n.id)
      .map((a) => (a.src === n.id ? `out:${a.type}:${label(a.dst)}` : `in:${a.type}:${label(a.src)}`))
      .sort();
    out.set(n.id, `${base.get(n.id)}|${edges.join(",")}`);
  }
  return out;
}

interface Ctx {
  atoms: Atom[];
  refs: RefMap;
  assignment: Map<string, string>; // slot -> node id
}

function resolveEndpoint(ctx: Ctx, v: string): string | null {
  if (v.startsWith("$")) return ctx.assignment.get(v.slice(1)) ?? null;
  return ctx.refs[v] ?? null;
}

interface SpecOutcome {
  consumed: Atom[];
  unmet: string[];
}

function consume(ctx: Ctx, used: Set<string>, spec: EffectSpec): SpecOutcome {
  const free = (pred: (a: Atom) => boolean) => ctx.atoms.find((a) => !used.has(a.uid) && pred(a));
  const out: SpecOutcome = { consumed: [], unmet: [] };
  const take = (a: Atom) => {
    used.add(a.uid);
    out.consumed.push(a);
  };
  const sourceId = (ref: string) => ctx.refs[ref] ?? "";

  switch (spec.effect) {
    case "node_added": {
      const id = ctx.assignment.get(spec.slot);
      const atom = id ? free((a) => a.kind === "node+" && a.id === id) : undefined;
      if (!atom || atom.kind !== "node+") {
        out.unmet.push(`no new node matches slot ${spec.slot}`);
        return out;
      }
      take(atom);
      // The primary provenance anchor belongs to the node's creation and is consumed with it.
      const primary = free((a) => a.kind === "anchor+" && a.primary && a.node === id);
      if (spec.attribution && !attributionMatches(spec.attribution, atom.node.claimAttribution)) out.unmet.push(`attribution of ${spec.slot} does not match`);
      const nodeAnchors = ctx.atoms.filter(isAnchorAdded)
      .filter((a) => a.node === id);
      for (const sel of spec.anchors ?? []) {
        const hit =
          nodeAnchors.find((a) => !a.primary && !used.has(a.uid) && anchorMatches(sel, { sourceId: sourceId(sel.source) }, a)) ??
          nodeAnchors.find((a) => a.primary && anchorMatches(sel, { sourceId: sourceId(sel.source) }, a));
        if (!hit) out.unmet.push(`no anchor on ${spec.slot} covers ${sel.source}:${sel.lineStart}-${sel.lineEnd}`);
        else if (!hit.primary) take(hit);
      }
      if (primary) take(primary);
      return out;
    }
    case "node_changed": {
      const id = ctx.refs[spec.ref];
      for (const [field, match] of Object.entries(spec.fields)) {
        const atom = free((a) => a.kind === "field" && a.id === id && a.field === field && valueMatches(match, a.before, a.after));
        if (atom) take(atom);
        else out.unmet.push(`no ${field} change on ${spec.ref}`);
      }
      return out;
    }
    case "edge_added": {
      const from = resolveEndpoint(ctx, spec.from);
      const to = resolveEndpoint(ctx, spec.to);
      const types = Array.isArray(spec.type) ? spec.type : [spec.type];
      const atom = from && to ? free((a) => a.kind === "edge+" && a.src === from && a.dst === to && types.includes(a.type as never)) : undefined;
      if (atom) take(atom);
      else out.unmet.push(`no ${types.join("|")} edge ${spec.from} -> ${spec.to}`);
      return out;
    }
    case "source_attached": {
      const node = resolveEndpoint(ctx, spec.node);
      const atom = node
        ? free((a) => a.kind === "anchor+" && a.node === node && anchorMatches(spec.anchor, { sourceId: sourceId(spec.anchor.source) }, a) && (!spec.attribution || attributionMatches(spec.attribution, a.attribution)))
        : undefined;
      if (atom) take(atom);
      else out.unmet.push(`no anchor on ${spec.node} for ${spec.anchor.source}:${spec.anchor.lineStart}-${spec.anchor.lineEnd}`);
      return out;
    }
    case "frontier_set":
    case "frontier_cleared": {
      const id = ctx.refs[spec.ref];
      const atom = free(
        (a) =>
          a.kind === "frontier" &&
          a.id === id &&
          (spec.effect === "frontier_cleared" ? a.action === "cleared" : a.action !== "cleared" && (!("value" in spec) || !spec.value || valueMatches(spec.value, a.before, a.after))),
      );
      if (atom) take(atom);
      else out.unmet.push(`no ${spec.effect} on ${spec.ref}`);
      return out;
    }
    case "status_set": {
      const id = ctx.refs[spec.ref];
      const atom = free((a) => a.kind === "status" && a.id === id && (!spec.value || valueMatches(spec.value, a.before, a.after)));
      if (atom) take(atom);
      else out.unmet.push(`no status change on ${spec.ref}`);
      return out;
    }
    case "merged": {
      const atom = free((a) => a.kind === "merge" && a.from === ctx.refs[spec.from] && a.into === ctx.refs[spec.into]);
      if (atom) take(atom);
      else out.unmet.push(`no merge ${spec.from} -> ${spec.into}`);
      return out;
    }
    case "removed": {
      const atom = free((a) => a.kind === "remove" && a.id === ctx.refs[spec.ref]);
      if (atom) take(atom);
      else out.unmet.push(`no removal of ${spec.ref}`);
      return out;
    }
  }
}

interface Evaluation {
  consumedRequired: number;
  consumed: Atom[];
  unmet: Unmet[];
  score: number;
}

function evaluate(ctx: Ctx, required: EffectSpec[], permitted: EffectSpec[]): Evaluation {
  const used = new Set<string>();
  const consumed: Atom[] = [];
  const unmet: Unmet[] = [];
  let tp = 0;
  for (const spec of required) {
    const r = consume(ctx, used, spec);
    consumed.push(...r.consumed);
    tp += r.consumed.length;
    for (const reason of r.unmet) unmet.push({ spec, reason });
  }
  for (const spec of permitted) {
    const r = consume(ctx, used, spec);
    consumed.push(...r.consumed);
  }
  return { consumedRequired: tp, consumed, unmet, score: consumed.length };
}

function slotsOf(specs: EffectSpec[]): Array<Extract<EffectSpec, { effect: "node_added" }>> {
  const seen = new Map<string, Extract<EffectSpec, { effect: "node_added" }>>();
  for (const s of specs) if (s.effect === "node_added" && !seen.has(s.slot)) seen.set(s.slot, s);
  return [...seen.values()];
}

/** Candidate assignments (slot → new node id) satisfying each slot's `NodeMatch`, injective, bounded. */
function* assignments(slots: Array<Extract<EffectSpec, { effect: "node_added" }>>, nodes: NodeAddedAtom[]): Generator<Map<string, string>> {
  const candidates = slots.map((s) => nodes.filter((n) => nodeMatches(s.match, n.node)).map((n) => n.id));
  let count = 0;
  const current = new Map<string, string>();
  function* rec(i: number): Generator<Map<string, string>> {
    if (i === slots.length) {
      count += 1;
      if (count > MAX_ASSIGNMENTS) throw new TooManyAssignments(`more than ${MAX_ASSIGNMENTS} slot assignments`);
      yield new Map(current);
      return;
    }
    const slot = slots[i]!;
    const taken = new Set(current.values());
    let any = false;
    for (const id of candidates[i]!) {
      if (taken.has(id)) continue;
      any = true;
      current.set(slot.slot, id);
      yield* rec(i + 1);
      current.delete(slot.slot);
    }
    // A slot with no (remaining) candidate stays unassigned: its specs are unmet, but the rest still scores.
    if (!any || candidates[i]!.length === 0) yield* rec(i + 1);
  }
  yield* rec(0);
}

export function scoreEffects(input: ScoreInput): ScoreResult {
  const { expected, atoms, refs } = input;
  const groups: Array<EffectSpec[] | null> = expected.alternatives && expected.alternatives.length > 0 ? expected.alternatives : [null];
  const permitted = expected.permitted ?? [];
  const keys = canonicalNodeKeys(atoms, refs);
  const newNodes = atoms.filter(isNodeAdded);

  type Best = { groupIndex: number | null; evaluation: Evaluation; assignment: Map<string, string>; tuple: string; tried: number };
  let best: Best | null = null;
  let tried = 0;
  const seen: Array<{ unmet: number; score: number; tuple: string }> = [];
  for (const [groupIndex, group] of groups.entries()) {
    const required = [...expected.required, ...(group ?? [])];
    const slots = slotsOf([...required, ...permitted]);
    for (const assignment of assignments(slots, newNodes)) {
      tried += 1;
      const ev = evaluate({ atoms, refs, assignment }, required, permitted);
      const tuple = JSON.stringify(slots.map((s) => keys.get(assignment.get(s.slot) ?? "") ?? ""));
      seen.push({ unmet: ev.unmet.length, score: ev.score, tuple });
      const better =
        !best ||
        ev.unmet.length < best.evaluation.unmet.length ||
        (ev.unmet.length === best.evaluation.unmet.length &&
          (ev.score > best.evaluation.score || (ev.score === best.evaluation.score && tuple < best.tuple)));
      if (better) best = { groupIndex: group ? groupIndex : null, evaluation: ev, assignment, tuple, tried };
    }
  }
  if (!best) throw new Error("no assignment evaluated");
  const chosen: Best = best;
  const consumedIds = new Set(chosen.evaluation.consumed.map((a) => a.uid));
  const unconsumed = atoms.filter((a) => !consumedIds.has(a.uid));
  const tp = chosen.evaluation.consumedRequired;
  const fn = chosen.evaluation.unmet.length;
  const fp = expected.strictScope ? unconsumed.length : 0;
  const existing = new Set((input.existingNodes ?? []).map((n) => `${n.type}|${normalizeTitle(n.title)}`));
  const duplicates = newNodes.filter((n) => !consumedIds.has(n.uid) && existing.has(`${n.node.type}|${normalizeTitle(n.node.title)}`)).length;
  const precision = tp + fp === 0 ? 1 : tp / (tp + fp);
  const recall = tp + fn === 0 ? 1 : tp / (tp + fn);
  const f1 = 2 * tp + fp + fn === 0 ? 1 : (2 * tp) / (2 * tp + fp + fn);
  const mapping: Record<string, string> = {};
  for (const [slot, id] of chosen.assignment) mapping[slot] = keys.get(id) ?? "";
  return {
    group: chosen.groupIndex,
    tp,
    fn,
    fp,
    consumed: [...consumedIds],
    unconsumed,
    unmet: chosen.evaluation.unmet,
    requiredSatisfied: chosen.evaluation.unmet.length === 0,
    mapping,
    assignmentsTried: tried,
    precision,
    recall,
    f1,
    duplicates,
    ambiguousBest: new Set(seen.filter((x) => x.unmet === chosen.evaluation.unmet.length && x.score === chosen.evaluation.score).map((x) => x.tuple)).size,
  };
}
