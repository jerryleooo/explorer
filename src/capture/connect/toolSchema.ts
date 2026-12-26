import { z } from "zod";
import { captureEnvelopeSchema } from "../schema";

/**
 * The `capture_upload` tool (#110 slice C §6.2). Its input schema is generated from the Zod envelope schema and cut down to
 * stay under Codex's 5,000-byte default: top-level fields, item required fields and enums. It is only a hint, looser than
 * the real one and never stricter; the server always validates with the full `validateCapture`.
 */
export const CAPTURE_SCHEMA_PATH = "/agents/capture/v1/memory.schema.json";
export const CAPTURE_TOOL_SCHEMA_MAX_BYTES = 5_000;

type Json = Record<string, unknown>;

/** Keeps types, enums, bounds, required fields and names; below `depth` only the type remains. Never adds a constraint. */
function compact(node: Json, depth: number): Json {
  const out: Json = {};
  for (const key of ["type", "enum", "const", "minLength", "maxLength", "minimum", "maximum"]) if (node[key] !== undefined) out[key] = node[key];
  if (depth <= 0) return out;
  if (node.items) out.items = compact(node.items as Json, depth - 1);
  if (node.properties) {
    out.properties = Object.fromEntries(Object.entries(node.properties as Record<string, Json>).map(([name, child]) => [name, compact(child, depth - 1)]));
    if (node.required) out.required = node.required;
  }
  return out;
}

export function captureToolInputSchema(origin = ""): Json {
  const full = z.toJSONSchema(captureEnvelopeSchema, { target: "draft-2020-12", io: "input" }) as Json;
  return {
    type: "object",
    additionalProperties: false,
    required: ["memory"],
    properties: {
      // Depth 5 reaches the enum of items[].relations[].type and the required fields of each item.
      memory: { ...compact(full, 5), description: `An explorer-capture 1.0 envelope. No other keys. Full schema: ${origin}${CAPTURE_SCHEMA_PATH}` },
    },
  };
}

export function captureTool(origin = "") {
  return {
    name: "capture_upload",
    title: "Send a memory to Explorer for review",
    description:
      "Explorer memory upload for review: send one memory from this conversation to the person's Explorer review queue. " +
      "Before every call, show the person the exact payload and get an explicit yes. Never include secrets, keys, passwords or credentials; redact them first. " +
      "One memory per call. A success means it was received, never saved: nothing enters their map until they accept it in Explorer. " +
      "Say \"received\", give the reviewUrl, and reuse the same clientCaptureId only to retry the same memory.",
    inputSchema: captureToolInputSchema(origin),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    _meta: { "anthropic/requiresUserInteraction": true },
  };
}
