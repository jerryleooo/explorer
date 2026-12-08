import { useCallback, useState } from "react";
import { api, ApiError } from "../api";
import type { ReviewOp } from "./format";

export interface ReviewConflict {
  message: string;
  items: Array<{ opId: string; entityId?: string; changedInSeq?: number | null; reason: string }>;
}

export interface Review {
  busy: boolean;
  /** Operations the server says must be accepted too, with the selection that asked. */
  dependencies: { accept: string[]; missing: string[] } | null;
  conflict: ReviewConflict | null;
  error: string | null;
  retry: (() => void) | null;
  accept: (opIds: string[], includeDependencies?: boolean) => void;
  reject: (opIds: string[]) => void;
  discard: () => void;
  refreshReview: () => void;
  edit: (opId: string, input: Parameters<typeof api.editOperation>[2]) => void;
  dismiss: () => void;
}

/** Every write here follows an explicit click; nothing is applied optimistically. */
export function useReview(proposalId: string | null, ops: ReviewOp[], onDone: (message: string) => Promise<void> | void): Review {
  const [busy, setBusy] = useState(false);
  const [dependencies, setDependencies] = useState<Review["dependencies"]>(null);
  const [conflict, setConflict] = useState<ReviewConflict | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [retry, setRetry] = useState<(() => void) | null>(null);

  const run = useCallback(
    async (action: () => Promise<string>, requested: string[] = []) => {
      setBusy(true);
      setError(null);
      setConflict(null);
      setRetry(null);
      try {
        const message = await action();
        setDependencies(null);
        await onDone(message);
      } catch (e) {
        if (e instanceof ApiError && e.code === "DEPENDENCY_REQUIRED") {
          const missing = (e.details.missing as Array<{ opId: string }> | undefined) ?? [];
          setDependencies({ accept: requested, missing: [...new Set(missing.map((m) => m.opId))] });
        } else if (e instanceof ApiError && e.status === 409) {
          // STALE_CONFLICT, HEAD_MOVED or a concurrent decision: reload and let the reviewer look again.
          setConflict({ message: e.message, items: (e.details.conflicts as ReviewConflict["items"] | undefined) ?? [] });
          await onDone("");
        } else if (e instanceof ApiError) {
          setError(e.message);
        } else {
          // The request may have reached the server: retry reuses the same idempotency key.
          setError("Network error. Nothing is assumed applied.");
          setRetry(() => () => void run(action, requested));
        }
      } finally {
        setBusy(false);
      }
    },
    [onDone],
  );

  const accept = useCallback(
    (opIds: string[], includeDependencies = false) => {
      if (!proposalId || opIds.length === 0) return;
      const idempotencyKey = crypto.randomUUID();
      void run(async () => {
        const result = await api.decide(proposalId, { accept: opIds, includeDependencies, idempotencyKey });
        return result.revision ? `Committed as rev ${result.revision.seq}.` : "Decision recorded.";
      }, opIds);
    },
    [proposalId, run],
  );

  const reject = useCallback(
    (opIds: string[]) => {
      if (!proposalId || opIds.length === 0) return;
      const idempotencyKey = crypto.randomUUID();
      void run(async () => {
        await api.decide(proposalId, { reject: opIds, idempotencyKey });
        const dependents = ops.filter((o) => !opIds.includes(o.op.id) && o.op.dependsOn.some((id) => opIds.includes(id))).length;
        return `Rejected ${opIds.length} ${opIds.length === 1 ? "operation" : "operations"}.${dependents ? ` ${dependents} dependent now blocked.` : ""}`;
      });
    },
    [proposalId, ops, run],
  );

  const discard = useCallback(() => {
    if (!proposalId || !confirm("Discard this input? Pending operations are rejected; the accepted map is unchanged.")) return;
    const idempotencyKey = crypto.randomUUID();
    void run(async () => {
      await api.discardProposal(proposalId, idempotencyKey);
      return "Input discarded.";
    });
  }, [proposalId, run]);

  const refreshReview = useCallback(() => {
    if (!proposalId) return;
    const idempotencyKey = crypto.randomUUID();
    void run(async () => {
      const result = await api.refreshProposal(proposalId, idempotencyKey);
      return result.conflicts.length
        ? `Refreshed on rev ${result.head}. Re-review the ${result.conflicts.length} conflicting operations.`
        : `Refreshed on rev ${result.head}. Re-review before accepting.`;
    });
  }, [proposalId, run]);

  const edit = useCallback<Review["edit"]>(
    (opId, input) => {
      if (!proposalId) return;
      const idempotencyKey = crypto.randomUUID();
      void run(async () => {
        await api.editOperation(proposalId, opId, { ...input, idempotencyKey });
        return "Operation edited. Review the new version before accepting.";
      });
    },
    [proposalId, run],
  );

  const dismiss = useCallback(() => {
    setDependencies(null);
    setConflict(null);
    setError(null);
  }, []);

  return { busy, dependencies, conflict, error, retry, accept, reject, discard, refreshReview, edit, dismiss };
}
