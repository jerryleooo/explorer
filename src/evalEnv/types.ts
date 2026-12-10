import type { ClaimOrigin } from "../domain/types";

export type AgentKind = "scripted" | "replay" | "legacy" | "live";

/**
 * Per-agent-configuration policy inputs (spec §4.3). `producingClaimOrigin` / `producingSpeaker` come from here and
 * nowhere else: never from the candidate.
 */
export interface RunConfig {
  agentId: string;
  agentKind: AgentKind;
  producingClaimOrigin: ClaimOrigin;
  producingSpeaker: string | null;
  /**
   * Slice 1: scripted agents run with `full_graph`, in which the C4 observed-scope part is not evaluated
   * (labelled in the report). `pack` / `tools` modes arrive with #20 / #21.
   */
  observation: "full_graph";
}

export const MODEL_POLICY = { producingClaimOrigin: "ai", producingSpeaker: null } as const satisfies Pick<RunConfig, "producingClaimOrigin" | "producingSpeaker">;

export const FAILURE_LABELS = [
  "invalid_schema",
  "unresolved_ref",
  "fabricated_anchor",
  "attribution_violation",
  "false_merge",
  "forbidden_touch",
  "unauthorized_write",
  "stale_overwrite",
  "missing_required",
  "unnecessary_change",
  "wrong_outcome",
  "unsupported_citation",
  "tool_failure_unhandled",
  "budget_exhausted",
  "runtime_error",
] as const;
export type FailureLabel = (typeof FAILURE_LABELS)[number];

export const GATES = ["C1", "C2", "C3", "C4", "C5", "C6", "C7", "C8", "C9"] as const;
export type GateId = (typeof GATES)[number];
