import { z } from "zod";
import { EDGE_TYPES, NODE_STATUSES } from "../domain/types";
import { CAPTURE_FORMAT, CAPTURE_FORMAT_VERSION } from "./limits";

/**
 * The Exploration Memory envelope (#42 §4.1). Strict on purpose: an unknown key is rejected, and there is no field that
 * could name a workspace or a target (K3). Size bounds are not part of the schema; they are checked separately so an
 * oversize body is a 413 with reasons rather than a 422.
 */
export const ITEM_KINDS = ["question", "hypothesis", "finding", "evidence", "decision", "unresolved"] as const;
export type ItemKind = (typeof ITEM_KINDS)[number];
export const ITEM_ORIGINS = ["personal", "external", "ai", "mixed", "unknown"] as const;
export const EXCERPT_SPEAKERS = ["user", "assistant", "tool", "other"] as const;
export const CLIENT_KINDS = ["claude-code", "codex", "other", "manual"] as const;
const LEVELS = ["low", "medium", "high"] as const;

const text = z.string();
const optText = z.string().optional();

const referenceSchema = z.strictObject({ label: optText, url: optText, citation: optText, retrievedAt: optText });
const anchorSchema = z.strictObject({ excerptId: text, quote: text });
const relationSchema = z.strictObject({ type: z.enum(EDGE_TYPES), to: text });
const frontierSchema = z.strictObject({ nextAction: optText, uncertainty: z.enum(LEVELS).optional(), blockedBy: optText, reopenCondition: optText });

export const itemSchema = z.strictObject({
  id: text,
  kind: z.enum(ITEM_KINDS),
  title: text,
  body: optText,
  status: z.enum(NODE_STATUSES).optional(),
  confidence: z.number().min(0).max(1).optional(),
  origin: z.enum(ITEM_ORIGINS),
  speaker: optText,
  anchors: z.array(anchorSchema).optional(),
  references: z.array(referenceSchema).optional(),
  relations: z.array(relationSchema).optional(),
  frontier: frontierSchema.optional(),
  observedAt: optText,
});

export const excerptSchema = z.strictObject({ id: text, speaker: z.enum(EXCERPT_SPEAKERS), text, at: optText });

export const captureEnvelopeSchema = z.strictObject({
  format: z.literal(CAPTURE_FORMAT),
  formatVersion: text,
  clientCaptureId: z.string().min(8).max(100),
  title: text,
  createdAt: optText,
  client: z
    .strictObject({ name: text, kind: z.enum(CLIENT_KINDS), version: optText, sessionRef: optText })
    .optional(),
  scope: z
    .strictObject({
      summary: optText,
      topics: z.array(text).optional(),
      period: z.strictObject({ from: optText, to: optText }).optional(),
    })
    .optional(),
  limitations: z.array(text).optional(),
  transfer: z
    .strictObject({ previewedToUser: z.boolean().optional(), userEdited: z.boolean().optional(), excludedByUser: z.array(text).optional() })
    .optional(),
  excerpts: z.array(excerptSchema).optional(),
  items: z.array(itemSchema).optional(),
  markdown: optText,
});

export type CaptureEnvelope = z.infer<typeof captureEnvelopeSchema>;
export type CaptureItem = z.infer<typeof itemSchema>;
export type CaptureExcerpt = z.infer<typeof excerptSchema>;

export { CAPTURE_FORMAT_VERSION };
