import { createHash } from "node:crypto";
import { CAPTURE_FORMAT, CAPTURE_FORMAT_VERSION, CAPTURE_LIMITS } from "../../../src/capture/limits.ts";
import { VERSION } from "./version.ts";
import type { Candidate, Memory } from "./sources/types.ts";

export const KINDS = ["question", "hypothesis", "finding", "evidence", "decision", "unresolved"] as const;
export type Kind = (typeof KINDS)[number];

/** The visible default for each Claude Code memory type (#110 B §5.2, BJ3). The person confirms or changes it before `yes`. */
export const KIND_BY_TYPE: Readonly<Record<string, Kind>> = { feedback: "decision", project: "finding", reference: "evidence", user: "finding" };
export const proposeKind = (memoryType?: string): Kind => KIND_BY_TYPE[memoryType ?? ""] ?? "finding";
export const isKind = (v: string): v is Kind => (KINDS as readonly string[]).includes(v);

export interface Envelope {
  format: string;
  formatVersion: string;
  clientCaptureId: string;
  title: string;
  client: { name: string; kind: "other"; version: string };
  transfer: { previewedToUser: true };
  items: Array<{ id: string; kind: Kind; title: string; body: string; origin: "unknown"; references: Array<{ label: string; citation: string }> }>;
}

export type Built = { ok: true; envelope: Envelope; json: string; bytes: number } | { ok: false; reason: string };

/** What `v <n>` shows is exactly this string, and exactly this string is what the transport sends. */
export const serialize = (envelope: Envelope): string => JSON.stringify(envelope, null, 2);

/** A memory over a limit is excluded, never truncated. */
export function buildPayload(candidate: Candidate, memory: Memory, kind: Kind): Built {
  const title = memory.title.trim();
  if (!title) return { ok: false, reason: "no title" };
  const body = [memory.description?.trim(), memory.body.trim()].filter(Boolean).join("\n\n");
  if (!body) return { ok: false, reason: "empty" };
  if (title.length > CAPTURE_LIMITS.title) return { ok: false, reason: `title too long (${title.length} > ${CAPTURE_LIMITS.title})` };
  if (body.length > CAPTURE_LIMITS.itemBody) return { ok: false, reason: `too long (${body.length} > ${CAPTURE_LIMITS.itemBody})` };
  const digest = createHash("sha256").update(`${candidate.sourceKind}\n${candidate.projectLabel}\n${candidate.fileName}\n${body}`).digest("hex").slice(0, 32);
  const envelope: Envelope = {
    format: CAPTURE_FORMAT,
    formatVersion: CAPTURE_FORMAT_VERSION,
    clientCaptureId: `cli-${digest}`,
    title,
    client: { name: "Explorer capture CLI", kind: "other", version: VERSION },
    transfer: { previewedToUser: true },
    items: [
      {
        id: "m1",
        kind,
        title,
        body,
        origin: "unknown",
        references: [{ label: candidate.sourceKind === "dir" ? "Local note" : "Claude Code memory", citation: `${candidate.projectLabel} · ${candidate.fileName}` }],
      },
    ],
  };
  const json = serialize(envelope);
  return { ok: true, envelope, json, bytes: new TextEncoder().encode(json).byteLength };
}
