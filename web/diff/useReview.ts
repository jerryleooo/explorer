import { getMessages } from "../messages";
import { useCallback, useRef, useState } from "react";
import { api, ApiError } from "../api";
import type { AttributionConflictPair, MergeConflictConfirmation } from "../../src/domain/types";
import type { ReviewOp } from "./format";

export interface ReviewConflict {
  message: string;
  items: Array<{ opId: string; entityId?: string; changedInSeq?: number | null; reason: string }>;
  /** The input itself was reviewed elsewhere since it was displayed; reloading is enough. */
  changed: boolean;
}

/** A merge or attach across perspectives the server held back until the reviewer confirms exactly what they see. */
export interface PerspectiveConfirmation {
  pairs: AttributionConflictPair[];
}

/** Later confirmations replace earlier ones for the same op; the rest carry over. */
export function mergeConfirmations(earlier: MergeConflictConfirmation[], later: MergeConflictConfirmation[]): MergeConflictConfirmation[] {
  const byOp = new Map<string, MergeConflictConfirmation>();
  for (const c of [...earlier, ...later]) byOp.set(c.opId ?? `${c.fromId}>${c.intoId}`, c);
  return [...byOp.values()];
}

export function confirmationOf(pair: AttributionConflictPair): MergeConflictConfirmation {
  return { fromId: pair.fromId, intoId: pair.intoId, ...(pair.opId ? { opId: pair.opId } : {}), from: pair.from, into: pair.into };
}

export interface Review {
  /** True while a decision is in flight or the displayed version is still being read. */
  busy: boolean;
  /** Operations the server says must be accepted too, with the selection that asked. */
  dependencies: { accept: string[]; missing: string[] } | null;
  conflict: ReviewConflict | null;
  /** Set when something would blend different perspectives; nothing was applied. */
  perspective: PerspectiveConfirmation | null;
  /** Sends the held decision again with confirmations for exactly the pairs shown. */
  confirmPerspective: () => void;
  error: string | null;
  retry: (() => void) | null;
  accept: (opIds: string[], includeDependencies?: boolean) => void;
  reject: (opIds: string[]) => void;
  discard: () => void;
  refreshReview: () => void;
  edit: (opId: string, input: Parameters<typeof api.editOperation>[2]) => void;
  resolveMerge: (proposedNodeId: string, existingNodeId: string, decision: "merge" | "keep", confirm?: MergeConflictConfirmation) => void;
  dismiss: () => void;
}

/** The input on screen and the review version it was read at; `version` is null while reading. */
export interface ReviewTarget {
  proposalId: string | null;
  version: number | null;
}

interface Outcome {
  /** The input these messages belong to. They are never shown on, or retried from, another one. */
  owner: string | null;
  busy: boolean;
  dependencies: { accept: string[]; missing: string[]; version: number } | null;
  conflict: ReviewConflict | null;
  perspective: (PerspectiveConfirmation & { proceed: (confirmations: MergeConflictConfirmation[]) => void }) | null;
  error: string | null;
  retry: (() => void) | null;
}

const idle = (owner: string | null): Outcome => ({ owner, busy: false, dependencies: null, conflict: null, perspective: null, error: null, retry: null });

/** Every write here follows an explicit click; nothing is applied optimistically. */
export function useReview({ proposalId, version }: ReviewTarget, ops: ReviewOp[], onDone: (message: string) => Promise<void> | void): Review {
  const [outcome, setOutcome] = useState<Outcome>(() => idle(proposalId));
  const shown = useRef(proposalId);
  shown.current = proposalId;

  const run = useCallback(
    async (
      owner: string,
      action: () => Promise<string>,
      asked?: { accept: string[]; version: number },
      proceed?: (confirmations: MergeConflictConfirmation[]) => void,
    ) => {
      // A reply that arrives after another input started its own request is dropped.
      const settle = (patch: Partial<Outcome>) => setOutcome((now) => (now.owner === owner ? { ...now, busy: false, ...patch } : now));
      const reload = async (message: string) => {
        try {
          await onDone(shown.current === owner ? message : "");
        } catch {
          // The caller keeps decisions off and offers its own retry when the re-read fails.
        }
      };
      setOutcome({ ...idle(owner), busy: true });
      try {
        const message = await action();
        await reload(message);
        settle({});
      } catch (e) {
        if (e instanceof ApiError && e.code === "DEPENDENCY_REQUIRED" && asked) {
          const missing = (e.details.missing as Array<{ opId: string }> | undefined) ?? [];
          settle({ dependencies: { ...asked, missing: [...new Set(missing.map((m) => m.opId))] } });
        } else if (e instanceof ApiError && e.code === "ATTRIBUTION_CONFLICT" && proceed) {
          // Nothing was written; the reviewer decides whether to blend the perspectives.
          settle({ perspective: { pairs: (e.details.pairs as AttributionConflictPair[] | undefined) ?? [], proceed } });
        } else if (e instanceof ApiError && e.status === 409) {
          // The graph or the review moved: reload and let the reviewer look again.
          const changed = e.code === "REVIEW_CHANGED" || e.code === "REVIEW_CONFLICT" || e.code === "ALREADY_DECIDED";
          await reload("");
          settle({ conflict: { changed, message: e.message, items: (e.details.conflicts as ReviewConflict["items"] | undefined) ?? [] } });
        } else if (e instanceof ApiError) {
          settle({ error: e.message });
        } else {
          // The request may have reached the server: retry reuses the same key and version.
          // `proceed` must travel with it. A chained accept fails here, then answers 409 ATTRIBUTION_CONFLICT;
          // without proceed that 409 becomes a generic conflict and the next perspective confirmation never reopens (#54).
          settle({ error: getMessages().rvNetworkError, retry: () => void run(owner, action, asked, proceed) });
        }
      }
    },
    [onDone],
  );

  /** Starts a write against exactly the version on screen; does nothing while that is unknown. */
  const submit = useCallback(
    (
      write: (id: string, precondition: { expectedReviewSeq: number }, idempotencyKey: string) => Promise<string>,
      accepting?: string[],
      proceed?: (confirmations: MergeConflictConfirmation[]) => void,
    ) => {
      if (!proposalId || version === null) return;
      const idempotencyKey = crypto.randomUUID();
      void run(
        proposalId,
        () => write(proposalId, { expectedReviewSeq: version }, idempotencyKey),
        accepting ? { accept: accepting, version } : undefined,
        proceed,
      );
    },
    [proposalId, version, run],
  );

  const acceptWith = useCallback(
    (opIds: string[], includeDependencies: boolean, confirmations?: MergeConflictConfirmation[]) => {
      if (opIds.length === 0) return;
      submit(
        async (id, precondition, idempotencyKey) => {
          const result = await api.decide(id, {
            ...precondition,
            accept: opIds,
            includeDependencies,
            idempotencyKey,
            ...(confirmations && confirmations.length > 0 ? { confirmMergeConflicts: confirmations } : {}),
          });
          const m = getMessages();
          return result.revision ? m.rvCommitted(result.revision.seq) : m.rvDecisionRecorded;
        },
        opIds,
        // The same selection keeps what was already confirmed, so a chain reaches the end one confirmation at a time.
        (confirm) => acceptWith(opIds, includeDependencies, mergeConfirmations(confirmations ?? [], confirm)),
      );
    },
    [submit],
  );
  const accept = useCallback((opIds: string[], includeDependencies = false) => acceptWith(opIds, includeDependencies), [acceptWith]);

  const reject = useCallback(
    (opIds: string[]) => {
      if (opIds.length === 0) return;
      submit(async (id, precondition, idempotencyKey) => {
        await api.decide(id, { ...precondition, reject: opIds, idempotencyKey });
        const dependents = ops.filter((o) => !opIds.includes(o.op.id) && o.op.dependsOn.some((dep) => opIds.includes(dep))).length;
        return getMessages().rvRejected(opIds.length, dependents);
      });
    },
    [ops, submit],
  );

  const discard = useCallback(() => {
    if (!confirm(getMessages().rvDiscardConfirm)) return;
    submit(async (id, precondition, idempotencyKey) => {
      await api.discardProposal(id, precondition, idempotencyKey);
      return getMessages().rvDiscarded;
    });
  }, [submit]);

  const refreshReview = useCallback(() => {
    submit(async (id, precondition, idempotencyKey) => {
      const result = await api.refreshProposal(id, { ...precondition, idempotencyKey });
      const m = getMessages();
      return result.conflicts.length ? m.rvRefreshedConflicts(result.head, result.conflicts.length) : m.rvRefreshed(result.head);
    });
  }, [submit]);

  const edit = useCallback<Review["edit"]>(
    (opId, input) => {
      submit(async (id, precondition, idempotencyKey) => {
        await api.editOperation(id, opId, { ...input, ...precondition, idempotencyKey });
        return getMessages().rvEdited;
      });
    },
    [submit],
  );

  const resolveMerge = useCallback<Review["resolveMerge"]>(
    (proposedNodeId, existingNodeId, decision, confirm) => {
      submit(
        async (id, precondition, idempotencyKey) => {
          await api.resolveMerge(id, { ...precondition, proposedNodeId, existingNodeId, decision, ...(confirm ? { confirm } : {}) }, idempotencyKey);
          return "";
        },
        undefined,
        (confirmations) => resolveMerge(proposedNodeId, existingNodeId, decision, confirmations[0]),
      );
    },
    [submit],
  );

  const dismiss = useCallback(() => setOutcome(idle(shown.current)), []);

  const mine = outcome.owner === proposalId ? outcome : idle(proposalId);
  // A dependency prompt only holds for the version it was asked about.
  const dependencies = mine.dependencies && mine.dependencies.version === version ? mine.dependencies : null;
  return {
    busy: mine.busy || version === null,
    dependencies,
    conflict: mine.conflict,
    perspective: mine.perspective ? { pairs: mine.perspective.pairs } : null,
    confirmPerspective: () => {
      const held = mine.perspective;
      if (!held) return;
      setOutcome(idle(shown.current));
      held.proceed(held.pairs.map(confirmationOf));
    },
    error: mine.error,
    retry: mine.retry,
    accept,
    reject,
    discard,
    refreshReview,
    edit,
    resolveMerge,
    dismiss,
  };
}
