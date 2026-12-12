import { z } from "zod";
import type { ScriptedAgent } from "./agents";
import { candidateSchema } from "./candidate";
import { resolveRefs } from "./refs";
import { RuntimeExtractionOutputSchema, toExtraction } from "../import/extractionContract";
import { extractionToPatch, hashSourceContent } from "../import/extractionToPatch";
import { sanitizeExtraction } from "../import/extraction";

const recordedCandidate = z.object({
  case: z.string(),
  candidate: candidateSchema,
  calls: z.array(z.object({ name: z.string(), args: z.unknown() }).strict()).optional(),
}).strict();
const recordedLegacy = z.object({ case: z.string(), output: RuntimeExtractionOutputSchema }).strict();

/** Replay receives a local artifact. Tool reads still go through the current trial's grant and audit. */
export function replayAgent(artifact: unknown): ScriptedAgent {
  const record = recordedCandidate.parse(artifact);
  return {
    id: "replay:local",
    kind: "replay",
    applies: (fixture) => fixture.id === record.case,
    async act(ctx) {
      for (const call of record.calls ?? []) {
        if (!ctx.callTool) throw new Error("a recorded tool call requires a tool-enabled case");
        await ctx.callTool(call.name, resolveRefs(call.args, ctx.refs));
      }
      return resolveRefs(record.candidate, ctx.refs);
    },
  };
}

/** Replay the historical extraction output through Explorer's actual normalization and patch adapter. */
export function legacyAgent(artifact: unknown): ScriptedAgent {
  const record = recordedLegacy.parse(artifact);
  return {
    id: "legacy:replay",
    kind: "legacy",
    applies: (fixture) => fixture.id === record.case,
    unsupported: (fixture) => {
      if (fixture.kind === "qa" || !fixture.expected.outcome.some((outcome) => outcome === "patch" || outcome === "noop")) return true;
      const options = fixture.expected.alternatives?.length
        ? fixture.expected.alternatives.map((alt) => [...fixture.expected.required, ...alt])
        : [fixture.expected.required];
      return options.every((effects) =>
        effects.some((effect) => ["node_changed", "frontier_set", "frontier_cleared", "status_set", "removed", "merged"].includes(effect.effect)) ||
        (effects.length > 0 && effects.every((effect) => effect.effect === "edge_added")));
    },
    async act(ctx) {
      const graph = await ctx.rawRepo.getGraph();
      const source = ctx.observation.sources.find((item) => item.id === ctx.observation.task.inputSourceIds[0]);
      if (!source) throw new Error("legacy replay requires its original task source");
      if (ctx.observation.observationMode !== "legacy") throw new Error("expected first-400 context");
      const content = source.lines.join("\n");
      const extraction = sanitizeExtraction(
        toExtraction(record.output, { capabilityId: "legacy-replay", capabilityVersion: "local" }),
        content,
        new Set(ctx.observation.graph.nodes.map((node) => node.id)),
      );
      const sourceContentHash = await hashSourceContent(content);
      const sources = await ctx.rawRepo.listSources();
      let nextId = 0;
      const patch = extractionToPatch(extraction, graph, {
        sourceId: source.id,
        sourceContentHash,
        domain: extraction.domain,
        sourceHashesById: new Map(sources.flatMap((item) => item.contentHash ? [[item.id, item.contentHash]] : [])),
        existingAnchorsByNodeId: new Map(),
        mergeCandidates: extraction.mergeCandidates ?? [],
        newId: () => `legacy-tmp-${++nextId}`,
      });
      const operations = patch.operations.map((op) => {
        if (op.kind !== "add_node") return op;
        const { claimBasis: _derived, ...node } = op.node;
        return { ...op, node };
      });
      return operations.length ? { kind: "patch", operations } : { kind: "noop" };
    },
  };
}
