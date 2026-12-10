import type { DiffSummary } from "../domain/types";
import type { NormalizedPatch } from "./patchFromOutput";
import type { OutcomeMessage, TurnSummaryPayload, ValidationNote } from "./types";

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Counts come from the stored proposal's own preview diff (C4), never from what a producer claimed. */
export function describeSummary(summary: DiffSummary): string {
  const parts = [
    summary.nodesAdded ? plural(summary.nodesAdded, "new claim") : "",
    summary.edgesAdded ? plural(summary.edgesAdded, "new link") : "",
    summary.linksBetweenExisting ? plural(summary.linksBetweenExisting, "link between existing claims", "links between existing claims") : "",
    summary.sourcesAttached ? plural(summary.sourcesAttached, "added source", "added sources") : "",
    summary.nodesChanged ? plural(summary.nodesChanged, "changed claim") : "",
  ].filter(Boolean);
  return parts.join(", ");
}

export interface OutcomeInput {
  summary: DiffSummary | null;
  opCount: number;
  normalized: NormalizedPatch;
  notes: ValidationNote[];
  capability: string;
  semanticAnalysis: boolean;
  refinement?: { supersedes: string; added: number; changed: number; dropped: number };
  unsupported: number;
}

export function buildOutcomeMessage(input: OutcomeInput): OutcomeMessage {
  const payload: TurnSummaryPayload = {
    summary: input.summary ?? emptySummary(),
    opCount: input.opCount,
    notes: input.notes,
    rationales: [],
    ...(input.refinement ? { refinement: input.refinement } : {}),
    capability: input.capability,
    semanticAnalysis: input.semanticAnalysis,
  };
  const extra: Record<string, unknown> = { alreadyAccepted: input.normalized.alreadyAccepted, unsupported: input.unsupported };
  if (input.opCount > 0 && input.summary) {
    const what = describeSummary(input.summary);
    const lead = input.refinement ? "Updated the draft" : "Proposed";
    const tail = input.semanticAnalysis ? "" : " Structural mode only adds what is explicitly labelled; it does not rewrite existing claims.";
    return {
      kind: "summary",
      body: `${lead}: ${what || plural(input.opCount, "change")}. Nothing changes in your map until you accept it.${tail}`,
      payload: { ...payload, ...extra },
    };
  }
  const known = input.normalized.alreadyAccepted;
  const why = known.length
    ? `Already in your map: ${known.map((k) => `"${k.title}"`).join(", ")}.`
    : "No new claims were found in this input.";
  return {
    kind: "no_change",
    body: `No changes to propose. ${why}${input.semanticAnalysis ? "" : " Structural mode only reads explicitly labelled lines."}`,
    payload: { ...payload, ...extra },
  };
}

export function emptySummary(): DiffSummary {
  return {
    nodesAdded: 0,
    nodesChanged: 0,
    nodesRemoved: 0,
    nodesMerged: 0,
    nodesMovedDomain: 0,
    edgesAdded: 0,
    linksBetweenExisting: 0,
    edgesChanged: 0,
    edgesRemoved: 0,
    frontierOpened: 0,
    frontierReopened: 0,
    frontierResolved: 0,
    frontierChanged: 0,
    anchorsAdded: 0,
    anchorsRemoved: 0,
    sourcesAttached: 0,
  };
}
