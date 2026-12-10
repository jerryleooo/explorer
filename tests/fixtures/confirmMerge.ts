import { ConflictError, type DecideOperationsInput, type GraphRepository } from "../../src/domain/repository";
import type { AttributionConflictPair, MergeConflictConfirmation } from "../../src/domain/types";

const confirmationOf = (pair: AttributionConflictPair): MergeConflictConfirmation => ({
  fromId: pair.fromId,
  intoId: pair.intoId,
  ...(pair.opId ? { opId: pair.opId } : {}),
  from: pair.from,
  into: pair.into,
});

/**
 * Merges nodes whose perspectives differ the way a user does: read the conflict the server reports, then confirm exactly
 * what it showed. Tests of merge mechanics (anchors, edges, history) use this so they stay about the mechanics.
 */
export async function mergeConfirmed(repo: GraphRepository, fromId: string, intoId: string) {
  try {
    return await repo.mergeNodes(fromId, intoId);
  } catch (err) {
    if (!(err instanceof ConflictError) || err.code !== "ATTRIBUTION_CONFLICT") throw err;
    const [pair] = (err.details as { pairs: AttributionConflictPair[] }).pairs;
    return repo.mergeNodes(fromId, intoId, { confirm: confirmationOf(pair!) });
  }
}

/** Confirmations learned per proposal, so an identical retry (a replay) sends the same request as the original. */
const learned = new Map<string, MergeConflictConfirmation[]>();
const learn = (proposalId: string, confirmations: MergeConflictConfirmation[]) => learned.set(proposalId, confirmations);

/** Decides operations, confirming every cross-perspective merge the server reports (chains resolve one pair per round). */
export async function decideConfirmed(repo: GraphRepository, proposalId: string, input: DecideOperationsInput) {
  const confirmations: MergeConflictConfirmation[] = [...(input.confirmMergeConflicts ?? learned.get(proposalId) ?? [])];
  for (let round = 0; round < 10; round++) {
    try {
      const done = await repo.decideOperations(proposalId, { ...input, ...(confirmations.length > 0 ? { confirmMergeConflicts: confirmations } : {}) });
      learn(proposalId, confirmations);
      return done;
    } catch (err) {
      if (!(err instanceof ConflictError) || err.code !== "ATTRIBUTION_CONFLICT") throw err;
      const pairs = (err.details as { pairs: AttributionConflictPair[] }).pairs;
      for (const pair of pairs) {
        const next = confirmationOf(pair);
        const at = confirmations.findIndex((c) => c.opId === next.opId);
        if (at >= 0) confirmations[at] = next;
        else confirmations.push(next);
      }
    }
  }
  throw new Error("confirmations did not converge");
}

/** HTTP twin of `decideConfirmed` for tests that go through the API. */
export async function postDecisionConfirmed<T extends { status: number; body: unknown }>(
  send: (body: Record<string, unknown>) => Promise<T>,
  body: Record<string, unknown>,
): Promise<T> {
  const confirmations: MergeConflictConfirmation[] = [];
  let res = await send(body);
  for (let round = 0; round < 10 && res.status === 409 && (res.body as { code?: string }).code === "ATTRIBUTION_CONFLICT"; round++) {
    for (const pair of (res.body as { pairs: AttributionConflictPair[] }).pairs) {
      const next = confirmationOf(pair);
      const at = confirmations.findIndex((c) => c.opId === next.opId);
      if (at >= 0) confirmations[at] = next;
      else confirmations.push(next);
    }
    res = await send({ ...body, confirmMergeConflicts: confirmations });
  }
  return res;
}

/** `acceptProposal` that confirms every cross-perspective merge or attach the server reports. */
export async function acceptConfirmed(repo: GraphRepository, proposalId: string, nodeIds?: string[], options: Parameters<GraphRepository["acceptProposal"]>[2] = {}) {
  const confirmations: MergeConflictConfirmation[] = [...(options.confirmMergeConflicts ?? learned.get(proposalId) ?? [])];
  for (let round = 0; round < 10; round++) {
    try {
      const done = await repo.acceptProposal(proposalId, nodeIds, { ...options, ...(confirmations.length > 0 ? { confirmMergeConflicts: confirmations } : {}) });
      learn(proposalId, confirmations);
      return done;
    } catch (err) {
      if (!(err instanceof ConflictError) || err.code !== "ATTRIBUTION_CONFLICT") throw err;
      for (const pair of (err.details as { pairs: AttributionConflictPair[] }).pairs) {
        const next = confirmationOf(pair);
        const at = confirmations.findIndex((c) => c.opId === next.opId);
        if (at >= 0) confirmations[at] = next;
        else confirmations.push(next);
      }
    }
  }
  throw new Error("confirmations did not converge");
}
