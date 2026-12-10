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

/**
 * A spec decomposes into units; each unit needs exactly one distinct atom out of its candidate set (or is satisfied by
 * a fixed check). Matching units to atoms as a bipartite problem, rather than letting each spec grab the first atom it
 * sees, makes the outcome independent of atom (and therefore ID) order: a broad spec can never starve a narrower one.
 */
interface Unit {
  spec: EffectSpec;
  required: boolean;
  reason: string;
  cands: Atom[];
  /** Unit holds without consuming an atom (e.g. a selector satisfied by the node's own primary anchor). */
  fallback?: boolean;
  /** The node's own primary anchor atoms: consumed with a matched node unit if nothing else claimed them (last, lowest priority). */
  implicit?: Atom[];
  /** Fixed outcome of a non-atom check (`false` = unmet). */
  check?: boolean;
}

function unitsOf(ctx: Ctx, spec: EffectSpec, required: boolean): Unit[] {
  const pick = (pred: (a: Atom) => boolean) => ctx.atoms.filter(pred);
  const unit = (reason: string, cands: Atom[], extra: Partial<Unit> = {}): Unit => ({ spec, required, reason, cands, ...extra });
  const sourceId = (ref: string) => ctx.refs[ref] ?? "";

  switch (spec.effect) {
    case "node_added": {
      const id = ctx.assignment.get(spec.slot);
      const atom = id ? ctx.atoms.find((a) => a.kind === "node+" && a.id === id) : undefined;
      if (!atom || atom.kind !== "node+") return [unit(`no new node matches slot ${spec.slot}`, [])];
      const primary = ctx.atoms.filter((a) => a.kind === "anchor+" && a.primary && a.node === id);
      const units = [unit(`no new node matches slot ${spec.slot}`, [atom], { implicit: primary })];
      if (spec.attribution) units.push(unit(`attribution of ${spec.slot} does not match`, [], { check: attributionMatches(spec.attribution, atom.node.claimAttribution) }));
      const nodeAnchors = ctx.atoms.filter(isAnchorAdded).filter((a) => a.node === id);
      for (const sel of spec.anchors ?? []) {
        const matches = (a: (typeof nodeAnchors)[number]) => anchorMatches(sel, { sourceId: sourceId(sel.source) }, a);
        units.push(
          unit(`no anchor on ${spec.slot} covers ${sel.source}:${sel.lineStart}-${sel.lineEnd}`, nodeAnchors.filter(matches), { fallback: nodeAnchors.some((a) => a.primary && matches(a)) }),
        );
      }
      return units;
    }
    case "node_changed": {
      const id = ctx.refs[spec.ref];
      return Object.entries(spec.fields).map(([field, match]) =>
        unit(
          `no ${field} change on ${spec.ref}`,
          field === "status"
            ? pick((a) => a.kind === "status" && a.id === id && valueMatches(match, a.before, a.after))
            : pick((a) => a.kind === "field" && a.id === id && a.field === field && valueMatches(match, a.before, a.after)),
        ),
      );
    }
    case "edge_added": {
      const from = resolveEndpoint(ctx, spec.from);
      const to = resolveEndpoint(ctx, spec.to);
      const types = Array.isArray(spec.type) ? spec.type : [spec.type];
      return [unit(`no ${types.join("|")} edge ${spec.from} -> ${spec.to}`, from && to ? pick((a) => a.kind === "edge+" && a.src === from && a.dst === to && types.includes(a.type as never)) : [])];
    }
    case "source_attached": {
      const node = resolveEndpoint(ctx, spec.node);
      return [
        unit(
          `no anchor on ${spec.node} for ${spec.anchor.source}:${spec.anchor.lineStart}-${spec.anchor.lineEnd}`,
          node ? pick((a) => a.kind === "anchor+" && a.node === node && anchorMatches(spec.anchor, { sourceId: sourceId(spec.anchor.source) }, a) && (!spec.attribution || attributionMatches(spec.attribution, a.attribution))) : [],
        ),
      ];
    }
    case "frontier_set":
    case "frontier_cleared": {
      const id = ctx.refs[spec.ref];
      return [
        unit(
          `no ${spec.effect} on ${spec.ref}`,
          pick(
            (a) =>
              a.kind === "frontier" &&
              a.id === id &&
              (spec.effect === "frontier_cleared" ? a.action === "cleared" : a.action !== "cleared" && (!("value" in spec) || !spec.value || valueMatches(spec.value, a.before, a.after))),
          ),
        ),
      ];
    }
    case "status_set": {
      const id = ctx.refs[spec.ref];
      return [
        unit(`no status change on ${spec.ref}`, pick((a) => a.kind === "status" && a.id === id && (!spec.value || valueMatches(spec.value, a.before, a.after))), {
          implicit: pick((a) => a.kind === "field" && a.id === id && a.field === "stopNote"),
        }),
      ];
    }
    case "merged":
      return [unit(`no merge ${spec.from} -> ${spec.into}`, pick((a) => a.kind === "merge" && a.from === ctx.refs[spec.from] && a.into === ctx.refs[spec.into]))];
    case "removed":
      return [unit(`no removal of ${spec.ref}`, pick((a) => a.kind === "remove" && a.id === ctx.refs[spec.ref]))];
  }
}

interface Evaluation {
  consumedRequired: number;
  consumed: Atom[];
  unmet: Unmet[];
  score: number;
}

/** Maximum bipartite matching (Kuhn). Units are tried in order and never lose a match once made, so earlier units keep priority. */
class Matching {
  private readonly owner = new Map<string, Unit>();
  readonly matched = new Map<Unit, Atom>();

  private augment(u: Unit, seen: Set<string>): boolean {
    for (const atom of u.cands) {
      if (seen.has(atom.uid)) continue;
      seen.add(atom.uid);
      const holder = this.owner.get(atom.uid);
      if (!holder || this.augment(holder, seen)) {
        this.owner.set(atom.uid, u);
        this.matched.set(u, atom);
        return true;
      }
    }
    return false;
  }

  add(units: Unit[]): void {
    for (const u of units) if (u.check === undefined) this.augment(u, new Set());
  }
}

function evaluate(ctx: Ctx, required: EffectSpec[], permitted: EffectSpec[]): Evaluation {
  const reqUnits = required.flatMap((spec) => unitsOf(ctx, spec, true));
  const perUnits = permitted.flatMap((spec) => unitsOf(ctx, spec, false));
  const m = new Matching();
  // A matched node claims its own primary anchor last within its class, and only if nothing else needs it.
  const implicitOf = (units: Unit[]): Unit[] =>
    units.flatMap((u) => (u.implicit && m.matched.has(u) ? u.implicit.map((atom): Unit => ({ spec: u.spec, required: u.required, reason: "", cands: [atom] })) : []));
  // Priority classes (matching never un-matches an earlier unit): required units that need an atom, required selectors that
  // a primary anchor could satisfy for free, the required nodes' primary anchors, then the same three for permitted effects.
  // So a permitted effect can never lower a required TP, and a required selector never starves another required unit.
  m.add(reqUnits.filter((u) => !u.fallback));
  m.add(reqUnits.filter((u) => u.fallback));
  const reqImplicit = implicitOf(reqUnits);
  m.add(reqImplicit);
  m.add(perUnits.filter((u) => !u.fallback));
  m.add(perUnits.filter((u) => u.fallback));
  const perImplicit = implicitOf(perUnits);
  m.add(perImplicit);
  const units = [...reqUnits, ...perUnits, ...reqImplicit, ...perImplicit];
  const consumed: Atom[] = [...m.matched.values()];
  let consumedRequired = 0;
  const unmet: Unmet[] = [];
  for (const u of units) {
    const atom = m.matched.get(u);
    if (atom && u.required) consumedRequired += 1;
    if (u.reason === "") continue; // implicit units are never unmet
    const ok = u.check ?? (atom !== undefined || u.fallback === true);
    if (!ok && u.required) unmet.push({ spec: u.spec, reason: u.reason });
  }
  return { consumedRequired, consumed, unmet, score: consumed.length };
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
  const seen: Array<{ unmet: number; tp: number; score: number; tuple: string }> = [];
  for (const [groupIndex, group] of groups.entries()) {
    const required = [...expected.required, ...(group ?? [])];
    const slots = slotsOf([...required, ...permitted]);
    for (const assignment of assignments(slots, newNodes)) {
      tried += 1;
      const ev = evaluate({ atoms, refs, assignment }, required, permitted);
      const tuple = JSON.stringify(slots.map((s) => keys.get(assignment.get(s.slot) ?? "") ?? ""));
      seen.push({ unmet: ev.unmet.length, tp: ev.consumedRequired, score: ev.score, tuple });
      const better =
        !best ||
        ev.unmet.length < best.evaluation.unmet.length ||
        (ev.unmet.length === best.evaluation.unmet.length &&
          (ev.consumedRequired > best.evaluation.consumedRequired ||
            (ev.consumedRequired === best.evaluation.consumedRequired && (ev.score > best.evaluation.score || (ev.score === best.evaluation.score && tuple < best.tuple)))));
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
    ambiguousBest: new Set(seen.filter((x) => x.unmet === chosen.evaluation.unmet.length && x.tp === chosen.evaluation.consumedRequired && x.score === chosen.evaluation.score).map((x) => x.tuple)).size,
  };
}
