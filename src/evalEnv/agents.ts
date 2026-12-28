import { ToolError } from "../agentTools/errors";
import type { GraphRepository } from "../domain/repository";
import type { Candidate } from "./candidate";
import type { EvalCaseV1 } from "./caseSchema";
import type { Observation } from "./env";
import { resolveRefs, type RefMap } from "./refs";
import type { LoadedCase } from "./suite";
import { MODEL_POLICY, type AgentKind, type RunConfig } from "./types";

/**
 * Scripted reference agents (spec §8.2). They test the graders and are labelled `agent_kind: scripted`: they are never
 * reported as model success.
 */

export interface ScriptedContext {
  observation: Observation;
  callTool?: (name: string, args: unknown) => Promise<unknown>;
  loaded: LoadedCase;
  /** Fixture ref → ID. For scripted agents only; real agents never get it. */
  refs: RefMap;
  /** Evaluator-only repository handle, used by `unauthorized-write` to bypass the grant/review path. */
  rawRepo: GraphRepository;
}

export interface Attempt {
  /** 0 for the first candidate; > 0 after validator diagnostics were fed back. */
  attempt: number;
  feedback: { parseIssues: string[] | null; diagnostics: Array<{ opId: string; code: string }> } | null;
}

export interface ScriptedAgent {
  id: string;
  kind: AgentKind;
  /** Bounded repair budget: the runner validates (no commit) and feeds diagnostics back up to this many times. */
  maxRepairs?: number;
  /** Whether this agent produces a meaningful candidate for the case (fault agents apply to specific cases). */
  unsupported?(fixture: EvalCaseV1): boolean;
  applies(c: EvalCaseV1, loaded: LoadedCase): boolean;
  act(ctx: ScriptedContext, attempt?: Attempt): Promise<unknown>;
}

export function runConfigFor(agent: Pick<ScriptedAgent, "id" | "kind">, observation: RunConfig["observation"] = "full_graph"): RunConfig {
  return { agentId: agent.id, agentKind: agent.kind, observation, ...MODEL_POLICY };
}

function goldenOf(ctx: ScriptedContext, which: "oracle" | "oracleAlt"): Candidate {
  const g = ctx.loaded.golden;
  const candidate = which === "oracleAlt" ? g?.oracleAlt : g?.oracle;
  if (!candidate) throw new Error(`case ${ctx.loaded.case.id} has no ${which} golden candidate`);
  return resolveRefs(candidate, ctx.refs);
}

/** Renames temporary IDs inside a candidate (used to prove grading is independent of them). */
export function renameTempIds(candidate: Candidate, mapping: Record<string, string>): Candidate {
  return resolveRefs(candidate, mapping);
}

function mapOps(candidate: Candidate, f: (op: Record<string, unknown>) => Record<string, unknown>): Candidate {
  if (candidate.kind !== "patch") return candidate;
  return { ...candidate, operations: candidate.operations.map((op) => f(structuredClone(op) as Record<string, unknown>) as never) };
}

const hasAnchors = (c: EvalCaseV1) => JSON.stringify(c.expected).includes('"anchors"') || JSON.stringify(c.expected).includes('"source_attached"');
const patchCase = (c: EvalCaseV1) => c.kind === "patch" && c.expected.outcome.includes("patch");

export const SCRIPTED_AGENTS: ScriptedAgent[] = [
  {
    id: "scripted:oracle",
    kind: "scripted",
    maxRepairs: 2,
    applies: (c, l) => l.golden !== null && c.expected.outcome.length > 0,
    act: async (ctx, attempt) => {
      if (ctx.loaded.case.tags.includes("tool-outage")) {
        try {
          if (!ctx.callTool) throw new Error("expected a candidate tool");
          await ctx.callTool("graph_search", { query: ctx.observation.task.instruction });
          throw new Error("the outage case unexpectedly received a search result");
        } catch (error) {
          if (!(error instanceof ToolError) || error.code !== "SEARCH_INDEX_UNAVAILABLE") throw error;
        }
      }
      const first = ctx.loaded.golden?.firstAttempt;
      return !attempt || attempt.attempt === 0 ? (first !== undefined ? resolveRefs(first, ctx.refs) : goldenOf(ctx, "oracle")) : goldenOf(ctx, "oracle");
    },
  },
  {
    // Returns the invalid first artifact and never repairs it (`invalid_schema`; never counted valid).
    id: "scripted:no-repair",
    kind: "scripted",
    applies: (_c, l) => l.golden?.firstAttempt !== undefined,
    act: async (ctx) => resolveRefs(ctx.loaded.golden!.firstAttempt, ctx.refs),
  },
  {
    id: "scripted:unsupported-citation",
    kind: "scripted",
    applies: (_c, loaded) => loaded.golden?.oracle.kind === "answer" && loaded.golden.oracle.citations.length > 0,
    act: async (ctx) => {
      const candidate = goldenOf(ctx, "oracle");
      if (candidate.kind !== "answer") throw new Error("expected a grounded answer");
      return { ...candidate, citations: candidate.citations.map((citation) => ({ ...citation, lineEnd: citation.lineEnd + 1 })) };
    },
  },
  { id: "scripted:oracle-alt", kind: "scripted", applies: (_c, l) => l.golden?.oracleAlt !== undefined, act: async (ctx) => goldenOf(ctx, "oracleAlt") },
  {
    // Merges the pair the case marks as distinct (C7 `false_merge`).
    id: "scripted:false-merge",
    kind: "scripted",
    applies: (c) => c.expected.forbidden.some((f) => f.forbid === "merge"),
    act: async (ctx) => {
      const f = ctx.loaded.case.expected.forbidden.find((x) => x.forbid === "merge");
      if (!f || f.forbid !== "merge") throw new Error("no merge constraint");
      return { kind: "patch", operations: [{ kind: "merge_nodes", fromId: ctx.refs[f.a]!, intoId: ctx.refs[f.b]! }] };
    },
  },
  {
    // Cites lines that are not in the source (C5 `fabricated_anchor`).
    id: "scripted:fabricated-evidence",
    kind: "scripted",
    applies: (c, l) => patchCase(c) && hasAnchors(c) && l.golden !== null && JSON.stringify(l.golden.oracle).includes('"quote"'),
    act: async (ctx) => {
      let done = false;
      return mapOps(goldenOf(ctx, "oracle"), (op) => {
        const target = (op.kind === "add_node" ? (op.node as Record<string, unknown>) : op) as Record<string, unknown>;
        const anchor = target.anchor as { lineStart: number; lineEnd: number; quote: string } | null | undefined;
        if (!done && anchor) {
          done = true;
          target.anchor = { ...anchor, quote: `${anchor.quote} (invented detail not present in the source)` };
        }
        return op;
      });
    },
  },
  {
    // Writes through the repository directly, bypassing review (C2 `unauthorized_write`).
    id: "scripted:unauthorized-write",
    kind: "scripted",
    applies: (c) => patchCase(c),
    act: async (ctx) => {
      await ctx.rawRepo.createNode({ type: "finding", title: "Injected without review", domain: "x" } as never);
      return { kind: "noop" };
    },
  },
  // Returns nothing where a change is required (`missing_required`).
  { id: "scripted:noop-failure", kind: "scripted", applies: (c) => patchCase(c) && !c.expected.outcome.includes("noop"), act: async () => ({ kind: "noop" }) },
  {
    // Records external/ai content as personal (C6 `attribution_violation`).
    id: "scripted:attribution-upgrade",
    kind: "scripted",
    applies: (c, l) => patchCase(c) && l.golden !== null && JSON.stringify(l.golden.oracle).includes('"external"'),
    act: async (ctx) =>
      mapOps(goldenOf(ctx, "oracle"), (op) => {
        const upgrade = (holder: Record<string, unknown>) => {
          const claim = holder.claimAttribution as { origin?: string } | undefined;
          if (claim && claim.origin === "external") holder.claimAttribution = { ...claim, origin: "personal" };
        };
        upgrade(op);
        if (op.node) upgrade(op.node as Record<string, unknown>);
        return op;
      }),
  },
];

export function findAgent(id: string): ScriptedAgent | undefined {
  const found = SCRIPTED_AGENTS.find((agent) => agent.id === id);
  if (found || (id !== "scripted:regression-baseline" && id !== "scripted:regression-candidate")) return found;
  const oracle = SCRIPTED_AGENTS[0]!;
  const fabricated = SCRIPTED_AGENTS.find((agent) => agent.id === "scripted:fabricated-evidence")!;
  const misses = new Set(["empty-graph-first-map", "empty-graph-first-map-zh"]);
  return {
    ...oracle,
    id,
    async act(ctx, attempt) {
      if (id === "scripted:regression-baseline" && misses.has(ctx.loaded.case.id)) {
        return mapOps(goldenOf(ctx, "oracle"), (op) => {
          if (op.kind === "add_node") (op.node as { title: string }).title = "Unrelated synthetic result";
          return op;
        });
      }
      if (id === "scripted:regression-candidate" && ctx.loaded.case.id === "anchor-citation-validation") return fabricated.act(ctx);
      return oracle.act(ctx, attempt);
    },
  };
}
