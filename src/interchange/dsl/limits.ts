/** EGDL resource bounds (spec-graph-dsl §4.8). Record counts and field sizes come from #16 `InterchangeLimits`. */
import type { InterchangeLimits } from "../limits";
import { API_LIMITS } from "../limits";

const MiB = 1024 * 1024;

export interface DslLimits {
  /** Text size in UTF-8 bytes. */
  documentBytes: number;
  /** One physical line, UTF-16 code units. */
  lineChars: number;
  tokens: number;
  /** Fold width the printer uses for block strings and JSON literals. */
  foldChars: number;
}

export const DSL_API_LIMITS: DslLimits = { documentBytes: 12 * MiB, lineChars: 64 * 1024, tokens: 2_000_000, foldChars: 4096 };
export const DSL_CLI_LIMITS: DslLimits = { documentBytes: 256 * MiB, lineChars: 1 * MiB, tokens: 20_000_000, foldChars: 4096 };

/** The CLI profile of #16 raises the document limit to 256 MiB; the DSL bounds follow it. */
export function dslLimitsFor(limits: InterchangeLimits = API_LIMITS): DslLimits {
  return limits.documentBytes > 12 * MiB ? DSL_CLI_LIMITS : DSL_API_LIMITS;
}
