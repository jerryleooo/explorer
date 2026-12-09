import { normalizeClaimText } from "../import/extractionToPatch";
import type { ClaimAttribution, FrontierKnowledge, NodeStatus, NodeType } from "../domain/types";

/** The fields strict proposition equivalence compares (#6 §4.1, #9 §4.5), as they would be persisted. */
export interface ClaimLike {
  type: NodeType;
  title: string;
  body?: string | null;
  claimAttribution: Pick<ClaimAttribution, "origin" | "speaker">;
  confidence?: number | null;
  status?: NodeStatus | null;
  stopNote?: string | null;
  domain?: string | null;
  frontier?: Partial<FrontierKnowledge> | null;
}

/** Same type, normalized title **and** body, claim origin **and** speaker, exact confidence and status. */
export function claimKey(c: ClaimLike): string {
  return JSON.stringify([
    c.type,
    normalizeClaimText(c.title),
    normalizeClaimText(c.body ?? ""),
    c.claimAttribution.origin,
    c.claimAttribution.speaker ?? null,
    c.confidence ?? null,
    c.status ?? "open",
  ]);
}

const sameFrontier = (incoming: Partial<FrontierKnowledge>, existing: Partial<FrontierKnowledge> | null | undefined): boolean =>
  !!existing &&
  (incoming.potential ?? null) === (existing.potential ?? null) &&
  (incoming.uncertainty ?? null) === (existing.uncertainty ?? null) &&
  (incoming.nextAction ?? null) === (existing.nextAction ?? null) &&
  (incoming.blockedBy ?? null) === (existing.blockedBy ?? null) &&
  (incoming.reopenCondition ?? null) === (existing.reopenCondition ?? null);

/**
 * Whether `incoming` adds nothing to `existing`. Beyond the strict key, a knowledge field the incoming claim sets
 * (a stop note, a domain, a frontier) must already be there, so the difference stays reviewable instead of being
 * dropped with the duplicate.
 */
export function sameClaim(incoming: ClaimLike, existing: ClaimLike): boolean {
  if (claimKey(incoming) !== claimKey(existing)) return false;
  if (incoming.stopNote && normalizeClaimText(incoming.stopNote) !== normalizeClaimText(existing.stopNote ?? "")) return false;
  if (incoming.domain && incoming.domain !== (existing.domain ?? "")) return false;
  if (incoming.frontier && !sameFrontier(incoming.frontier, existing.frontier)) return false;
  return true;
}
