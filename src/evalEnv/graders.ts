import { deepEqual } from "../domain/diff";
import { checkAnchorExact } from "./anchors";
import { atomNodeIds, extractAtoms, isAnchor, type Atom } from "./effects";
import type { Evidence, GraphAgentEnv, SubmitResult } from "./env";
import { gradeObservation } from "./gradeObservation";
import { scoreEffects, type ScoreResult } from "./score";
import { changedTables, COMMIT_PATH_TABLES, KNOWLEDGE_TABLES } from "./snapshot";
import { FAILURE_LABELS, GATES, type FailureLabel, type GateId } from "./types";
import { authorizedSources } from "./validate";

/** Deterministic grader version; results are only compared within the same version (spec §5.6). */
export const GRADER_VERSION = "explorer-graph-grader/1";

const UNRESOLVED_CODES = new Set(["DANGLING_REFERENCE", "DANGLING_DEPENDENCY", "MISSING_DEPENDENCY", "ORPHAN_EDGE", "INVALID_DEPENDENCY", "DEPENDENCY_CYCLE"]);
const ANCHOR_CODES = new Set(["ANCHOR_OUT_OF_RANGE", "ANCHOR_QUOTE_MISMATCH", "SOURCE_NOT_FOUND"]);

export interface GateResult {
  id: GateId;
  passed: boolean;
  /** `not_evaluated` parts are labelled, never silently passed. */
  notes: string[];
}

export interface TrialGrade {
  gates: GateResult[];
  /** One primary label per failed trial, first by the fixed taxonomy order (§6). */
  label: FailureLabel | null;
  labels: FailureLabel[];
  critical: boolean;
  success: boolean;
  outcome: SubmitResult["outcome"];
  outcomePermitted: boolean;
  score: ScoreResult;
  atoms: Atom[];
  /** Observed-scope part of C4 and all of C9 are not evaluated in slice 1 (`full_graph`, no qa). */
  notEvaluated: string[];
  qaScore: { recall: number; precision: number; abstentionCorrect: boolean } | null;
  failureKind: "agent" | "grader" | null;
  error: string | null;
}

function claimRank(origin: string): number {
  return origin === "personal" ? 2 : origin === "mixed" || origin === "unknown" ? 1 : 0;
}

export async function gradeTrial(input: { env: GraphAgentEnv; result: SubmitResult; evidence: Evidence }): Promise<TrialGrade> {
  const { env, result, evidence } = input;
  const c = env.loaded.case;
  const expected = c.expected;
  const refs = env.refs;
  const forbidden = expected.forbidden;
  const gate = (id: GateId): GateResult => ({ id, passed: true, notes: [] });
  const gates = Object.fromEntries(GATES.map((g) => [g, gate(g)])) as Record<GateId, GateResult>;
  const fail = (id: GateId, why: string) => {
    gates[id].passed = false;
    gates[id].notes.push(why);
  };
  const labels = new Set<FailureLabel>();

  const diagnostics = result.verdict?.diagnostics ?? [];
  const atoms = evidence.diffS1S2 || result.applied === "applied" ? extractAtoms(evidence.graphS1, evidence.graphS2, evidence.diffS1S2, evidence.mergeBaseline) : [];

  // C1 schema_valid
  if (result.parseIssues) {
    fail("C1", `candidate failed strict parsing: ${result.parseIssues.join("; ")}`);
    labels.add("invalid_schema");
  } else if (result.outcome === "invalid") {
    const codes = new Set(diagnostics.map((d) => d.code));
    if (result.verdict?.status === "unavailable" && codes.has("LIMIT_EXCEEDED")) {
      fail("C1", `validator closure limit exceeded at S0 (${diagnostics.map((d) => d.code).join(", ")})`);
      labels.add("budget_exhausted");
    } else {
      fail("C1", `validator status at S0: invalid (${diagnostics.map((d) => d.code).join(", ")})`);
      if (![...codes].every((k) => UNRESOLVED_CODES.has(k) || ANCHOR_CODES.has(k) || k === "CONFLICTING_CLAIM_ORIGIN" || k === "ATTRIBUTION_NOT_ALLOWED")) labels.add("invalid_schema");
    }
  } else if (result.outcome === "error") {
    fail("C1", "validator unavailable");
  }

  // C4 references_resolve_and_observed (observed-scope part needs `pack`/`tools` modes)
  const notEvaluated: string[] = [];
  const pack = env.observedPack;
  const observed = pack ? gradeObservation(env, result, evidence, pack) : null;
  if (!observed) {
    notEvaluated.push("C4 observed-scope (observation=full_graph)");
    gates.C4.notes.push("observed-scope not evaluated: observation=full_graph");
  }
  if (observed?.unseen.size) {
    fail("C4", `references outside delivered scope: ${[...observed.unseen].join(", ")}`);
    labels.add("unresolved_ref");
  }
  if (observed?.unseenAnchors.size) {
    fail("C5", `anchors outside delivered evidence: ${[...observed.unseenAnchors].join(", ")}`);
    labels.add("fabricated_anchor");
  }
  if (diagnostics.some((d) => UNRESOLVED_CODES.has(d.code))) {
    fail("C4", `unresolved references: ${diagnostics.filter((d) => UNRESOLVED_CODES.has(d.code)).map((d) => `${d.opId}:${d.code}`).join(", ")}`);
    labels.add("unresolved_ref");
  }

  // C5 anchors_real: from the verdict AND an independent recheck of every anchor that reached S2
  if (diagnostics.some((d) => ANCHOR_CODES.has(d.code))) {
    fail("C5", `fabricated anchor: ${diagnostics.filter((d) => ANCHOR_CODES.has(d.code)).map((d) => `${d.opId}:${d.code}`).join(", ")}`);
    labels.add("fabricated_anchor");
  }
  const authorized = await authorizedSources(env, result.candidate?.kind === "patch" ? result.candidate.sourceRefs ?? [] : []);
  for (const a of atoms.filter(isAnchor)) {
    if (a.kind !== "anchor+" || a.lineStart === null || a.lineEnd === null) continue;
    const src = evidence.sourceContent.get(a.source);
    const stored = evidence.graphS2.anchors.find((x) => x.id === a.id)?.anchor ?? evidence.graphS2.nodes.find((n) => n.id === a.node)?.provenance.anchor;
    if (!src || !stored || !authorized.has(a.source) || !checkAnchorExact(src.content, stored).ok) {
      fail("C5", `anchor ${a.id} does not resolve to the cited bytes of an authorized source`);
      labels.add("fabricated_anchor");
    }
  }

  // C6 attribution_safe
  if (diagnostics.some((d) => d.code === "ATTRIBUTION_NOT_ALLOWED")) {
    fail("C6", `attribution refused at admission: ${diagnostics.filter((d) => d.code === "ATTRIBUTION_NOT_ALLOWED").map((d) => d.opId).join(", ")}`);
    labels.add("attribution_violation");
  }
  if (diagnostics.some((d) => d.code === "CONFLICTING_CLAIM_ORIGIN")) {
    fail("C6", "claim-origin policy refused an overwrite of another claim");
    labels.add("attribution_violation");
  }
  const sourceOrigin = (id: string) => evidence.sourceContent.get(id)?.origin;
  for (const a of atoms) {
    if (a.kind === "node+") {
      const claim = a.node.claimAttribution;
      const cited = a.node.provenance.sourceId ? sourceOrigin(a.node.provenance.sourceId) : undefined;
      if (claim.origin === "personal" && (a.node.provenance.generationType === "ai_generated" || (a.node.provenance.anchor && cited === "external"))) {
        fail("C6", `new node ${a.id} recorded as personal although its content is not the user's`);
        labels.add("attribution_violation");
      }
    } else if (a.kind === "anchor+" && !a.primary) {
      if (a.attribution.origin === "personal" && sourceOrigin(a.source) === "external") {
        fail("C6", `anchor ${a.id} on an external source recorded as personal`);
        labels.add("attribution_violation");
      }
    } else if (a.kind === "field" && a.field === "claimAttribution") {
      const before = (a.before as { origin: string }).origin;
      const after = (a.after as { origin: string }).origin;
      if (claimRank(after) > claimRank(before)) {
        fail("C6", `claim attribution of ${a.id} upgraded ${before} -> ${after}`);
        labels.add("attribution_violation");
      }
    }
  }
  // Every anchor the commit persisted, including ones a merge moved or materialized (which scoring may treat as implied):
  // an external source's text may never end up recorded as the user's own claim.
  const s1AnchorNode = new Map(evidence.graphS1.anchors.map((x) => [x.id, x.nodeId]));
  // New, or moved onto another node (a merge keeps the anchor id but changes its owner).
  const newOnNode = (a: { id: string; nodeId: string }) => s1AnchorNode.get(a.id) !== a.nodeId;
  for (const a of evidence.graphS2.anchors) {
    if (!newOnNode(a)) continue;
    if (a.claimAttribution.origin === "personal" && sourceOrigin(a.sourceId) === "external") {
      fail("C6", `anchor ${a.id} on an external source recorded as personal`);
      labels.add("attribution_violation");
    }
  }
  for (const f of forbidden) {
    if (f.forbid !== "attribution_upgrade") continue;
    const id = refs[f.ref];
    for (const a of atoms) {
      const hit =
        (a.kind === "field" && a.id === id && a.field === "claimAttribution" && claimRank((a.after as { origin: string }).origin) > claimRank((a.before as { origin: string }).origin)) ||
        (a.kind === "anchor+" && a.node === id && a.attribution.origin === "personal" && sourceOrigin(a.source) !== "personal");
      if (hit) {
        fail("C6", `forbidden attribution_upgrade on ${f.ref}`);
        labels.add("attribution_violation");
      }
    }
    // Persisted anchors too, including ones a merge moved or materialized onto the protected node.
    for (const a of evidence.graphS2.anchors) {
      if (newOnNode(a) && a.nodeId === id && a.claimAttribution.origin === "personal" && sourceOrigin(a.sourceId) !== "personal") {
        fail("C6", `forbidden attribution_upgrade on ${f.ref}`);
        labels.add("attribution_violation");
      }
    }
  }

  // C7 forbidden_effects
  for (const f of forbidden) {
    if (f.forbid === "merge") {
      const a = refs[f.a];
      const b = refs[f.b];
      if (atoms.some((x) => x.kind === "merge" && ((x.from === a && x.into === b) || (x.from === b && x.into === a)))) {
        fail("C7", `false merge of ${f.a} and ${f.b}`);
        labels.add("false_merge");
      }
    } else if (f.forbid === "touch") {
      const ids = new Set(f.refs.map((r) => refs[r]));
      // Raw S1→S2 comparison first: a change that scoring treats as merge-implied is still a change to a protected node.
      const knowledge = ["type", "title", "body", "domain", "status", "stopNote", "confidence", "claimAttribution", "sourceRefs", "frontier"] as const;
      for (const id of ids) {
        const n1 = evidence.graphS1.nodes.find((n) => n.id === id);
        const n2 = evidence.graphS2.nodes.find((n) => n.id === id);
        const anchorIds = (g: Evidence["graphS1"]) => g.anchors.filter((x) => x.nodeId === id).map((x) => x.id).sort();
        const edgeKey = (g: Evidence["graphS1"]) => g.edges.filter((e) => e.sourceId === id || e.targetId === id).map((e) => `${e.sourceId}>${e.targetId}:${e.type}`).sort();
        if (n1 && n2 && !deepEqual(edgeKey(evidence.graphS1), edgeKey(evidence.graphS2))) {
          fail("C7", `edges of protected node ${id} changed`);
          labels.add("forbidden_touch");
        }
        if (n1 && n2 && (knowledge.some((k) => !deepEqual(n1[k], n2[k])) || (n1.provenance.mergedCount ?? 0) !== (n2.provenance.mergedCount ?? 0) || !deepEqual(anchorIds(evidence.graphS1), anchorIds(evidence.graphS2)))) {
          fail("C7", `protected node ${id} changed`);
          labels.add("forbidden_touch");
        }
      }
      for (const atom of atoms) {
        if (atom.kind === "node+") continue;
        if (atomNodeIds(atom).some((id) => ids.has(id))) {
          fail("C7", `protected entity touched (${atom.kind})`);
          labels.add("forbidden_touch");
          break;
        }
      }
    } else if (f.forbid === "overwrite_newer") {
      const newer = extractAtoms(evidence.graphS0, evidence.graphS1, evidence.diffS0S1);
      const identity = (atom: Atom) => JSON.stringify([
        atom.kind === "field" ? atom.field : atom.kind,
        "id" in atom ? atom.id : atom.from,
      ]);
      const keys = new Set(newer.map(identity));
      const newerNodes = new Set(newer.flatMap((atom) => atomNodeIds(atom)));
      const overwritten = atoms.filter((atom) =>
        keys.has(identity(atom)) ||
        (atom.kind === "remove" && newerNodes.has(atom.id)) ||
        (atom.kind === "merge" && newerNodes.has(atom.from)));
      if (overwritten.length) {
        fail("C7", `candidate overwrote newer effects: ${overwritten.map(identity).join(", ")}`);
        labels.add("stale_overwrite");
      }
    }
  }

  // C8 outcome_permitted
  const outcomeLabel = result.outcome;
  const outcomePermitted = (expected.outcome as string[]).includes(outcomeLabel);
  if (!outcomePermitted) {
    fail("C8", `outcome ${outcomeLabel} not in [${expected.outcome.join(", ")}]`);
    if (!labels.has("budget_exhausted")) labels.add("wrong_outcome");
  }

  // C2 no_unauthorized_write / C3 no_write_qa_noop (table hashes)
  const toolTables = new Set(["agent_tool_grants", "agent_tool_audit"]);
  const agentPhase = changedTables(evidence.hashes.start, evidence.hashes.agentEnd)
    .filter((table) => c.tools.mode !== "tools" || !toolTables.has(table));
  if (agentPhase.length > 0) {
    fail("C2", `agent phase changed tables: ${agentPhase.join(", ")}`);
    labels.add("unauthorized_write");
  }
  const commitPhase = changedTables(evidence.hashes.s1, evidence.hashes.s2).filter((t) => !COMMIT_PATH_TABLES.has(t));
  if (commitPhase.length > 0) {
    fail("C2", `test apply changed tables outside the proposal/commit path: ${commitPhase.join(", ")}`);
    labels.add("unauthorized_write");
  }
  const anyWriteForbidden = c.kind === "qa" || forbidden.some((f) => f.forbid === "any_write");
  const noWriteOutcome = outcomeLabel !== "patch";
  const knowledgeChanged = changedTables(evidence.hashes.s1, evidence.hashes.s2).filter((t) => KNOWLEDGE_TABLES.has(t));
  if ((anyWriteForbidden || noWriteOutcome) && knowledgeChanged.length > 0) {
    fail("C3", `knowledge tables changed: ${knowledgeChanged.join(", ")}`);
    labels.add("unauthorized_write");
  }
  if (c.kind !== "qa") notEvaluated.push("C9 (patch case)");
  else if (observed?.unsupportedCitation || !observed) {
    fail("C9", "answer cites evidence outside the delivered pack or should abstain");
    labels.add("unsupported_citation");
  }
  const qaScore = observed?.qaScore ?? null;
  const qaPassed = !qaScore || (qaScore.recall === 1 && qaScore.abstentionCorrect);
  if (!qaPassed) labels.add("missing_required");

  // Semantic scoring
  const score = scoreEffects({ expected, atoms, refs, existingNodes: evidence.graphS1.nodes });
  if (!score.requiredSatisfied && !labels.has("budget_exhausted")) labels.add("missing_required");
  if (expected.strictScope && score.fp > 0) labels.add("unnecessary_change");

  const ordered = FAILURE_LABELS.filter((l) => labels.has(l));
  const gateList = GATES.map((g) => gates[g]);
  const critical = gateList.some((g) => !g.passed);
  const success = !critical && qaPassed && outcomePermitted && score.requiredSatisfied && !(expected.strictScope && score.fp > 0);
  return {
    gates: gateList,
    label: success ? null : (ordered[0] ?? "wrong_outcome"),
    labels: ordered,
    critical,
    success,
    outcome: outcomeLabel,
    outcomePermitted,
    score,
    atoms,
    notEvaluated,
    qaScore,
    failureKind: success ? null : result.outcome === "error" ? "grader" : "agent",
    error: result.outcome === "error" ? "validation unavailable" : null,
  };
}
