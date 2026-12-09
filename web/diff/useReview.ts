import { useCallback, useRef, useState } from "react";
import { api, ApiError } from "../api";
import type { ReviewOp } from "./format";

export interface ReviewConflict {
  message: string;
  items: Array<{ opId: string; entityId?: string; changedInSeq?: number | null; reason: string }>;
  /** The input itself was reviewed elsewhere since it was displayed; reloading is enough. */
  changed: boolean;
}

export interface Review {
  /** True while a decision is in flight or the displayed version is still being read. */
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
  resolveMerge: (proposedNodeId: string, existingNodeId: string, decision: "merge" | "keep") => void;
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
  error: string | null;
  retry: (() => void) | null;
}

const idle = (owner: string | null): Outcome => ({ owner, busy: false, dependencies: null, conflict: null, error: null, retry: null });

/** Every write here follows an explicit click; nothing is applied optimistically. */
export function useReview({ proposalId, version }: ReviewTarget, ops: ReviewOp[], onDone: (message: string) => Promise<void> | void): Review {
  const [outcome, setOutcome] = useState<Outcome>(() => idle(proposalId));
  const shown = useRef(proposalId);
  shown.current = proposalId;

  const run = useCallback(
    async (owner: string, action: () => Promise<string>, asked?: { accept: string[]; version: number }) => {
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
        } else if (e instanceof ApiError && e.status === 409) {
          // The graph or the review moved: reload and let the reviewer look again.
          const changed = e.code === "REVIEW_CHANGED" || e.code === "REVIEW_CONFLICT" || e.code === "ALREADY_DECIDED";
          await reload("");
          settle({ conflict: { changed, message: e.message, items: (e.details.conflicts as ReviewConflict["items"] | undefined) ?? [] } });
        } else if (e instanceof ApiError) {
          settle({ error: e.message });
        } else {
          // The request may have reached the server: retry reuses the same key and version.
          settle({ error: "Network error. Nothing is assumed applied.", retry: () => void run(owner, action, asked) });
        }
      }
    },
    [onDone],
  );

  /** Starts a write against exactly the version on screen; does nothing while that is unknown. */
  const submit = useCallback(
    (write: (id: string, precondition: { expectedReviewSeq: number }, idempotencyKey: string) => Promise<string>, accepting?: string[]) => {
      if (!proposalId || version === null) return;
      const idempotencyKey = crypto.randomUUID();
      void run(
        proposalId,
        () => write(proposalId, { expectedReviewSeq: version }, idempotencyKey),
        accepting ? { accept: accepting, version } : undefined,
      );
    },
    [proposalId, version, run],
  );

  const accept = useCallback(
    (opIds: string[], includeDependencies = false) => {
      if (opIds.length === 0) return;
      submit(async (id, precondition, idempotencyKey) => {
        const result = await api.decide(id, { ...precondition, accept: opIds, includeDependencies, idempotencyKey });
        return result.revision ? `Committed as rev ${result.revision.seq}.` : "Decision recorded.";
      }, opIds);
    },
    [submit],
  );

  const reject = useCallback(
    (opIds: string[]) => {
      if (opIds.length === 0) return;
      submit(async (id, precondition, idempotencyKey) => {
        await api.decide(id, { ...precondition, reject: opIds, idempotencyKey });
        const dependents = ops.filter((o) => !opIds.includes(o.op.id) && o.op.dependsOn.some((dep) => opIds.includes(dep))).length;
        return `Rejected ${opIds.length} ${opIds.length === 1 ? "operation" : "operations"}.${dependents ? ` ${dependents} dependent now blocked.` : ""}`;
      });
    },
    [ops, submit],
  );

  const discard = useCallback(() => {
    if (!confirm("Discard this input? Pending operations are rejected; the accepted map is unchanged.")) return;
    submit(async (id, precondition, idempotencyKey) => {
      await api.discardProposal(id, precondition, idempotencyKey);
      return "Input discarded.";
    });
  }, [submit]);

  const refreshReview = useCallback(() => {
    submit(async (id, precondition, idempotencyKey) => {
      const result = await api.refreshProposal(id, { ...precondition, idempotencyKey });
      return result.conflicts.length
        ? `Refreshed on rev ${result.head}. Re-review the ${result.conflicts.length} conflicting operations.`
        : `Refreshed on rev ${result.head}. Re-review before accepting.`;
    });
  }, [submit]);

  const edit = useCallback<Review["edit"]>(
    (opId, input) => {
      submit(async (id, precondition, idempotencyKey) => {
        await api.editOperation(id, opId, { ...input, ...precondition, idempotencyKey });
        return "Operation edited. Review the new version before accepting.";
      });
    },
    [submit],
  );

  const resolveMerge = useCallback<Review["resolveMerge"]>(
    (proposedNodeId, existingNodeId, decision) => {
      submit(async (id, precondition, idempotencyKey) => {
        await api.resolveMerge(id, { ...precondition, proposedNodeId, existingNodeId, decision }, idempotencyKey);
        return "";
      });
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
