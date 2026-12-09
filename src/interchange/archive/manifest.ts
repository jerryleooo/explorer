import { z } from "zod";
import { digestOf, sha256Hex } from "../canonical";
import { digestSchema, envelopeShape, idSchema, timestampSchema } from "../schema";
import { CONTENTS_PATH, RECORD_SPECS, recordSchemaFor, contentRecordSchema } from "./codec";

export const ARCHIVE_FEATURES = ["conversations", "map-placements"] as const;

const entrySchema = z.strictObject({
  path: z.string().max(200),
  record: z.string().max(40),
  count: z.number().int().min(0),
  bytes: z.number().int().min(0),
  sha256: digestSchema,
});

/** `manifest.json` of a Workspace Archive: the envelope plus the archive-specific fields (spec §4.2.3). */
export const archiveManifestSchema = z.strictObject({
  ...envelopeShape,
  kind: z.literal("archive-manifest"),
  profile: z.literal("lossless"),
  head: z.strictObject({ namespace: idSchema, seq: z.number().int().min(0), revisionId: idSchema }),
  baseline: z.strictObject({ seq: z.number().int().min(0), historyComplete: z.boolean(), createdAt: z.string().max(40) }),
  entries: z.array(entrySchema),
  counts: z.record(z.string(), z.number().int().min(0)),
  exclusions: z.array(z.strictObject({ data: z.string().max(80), reason: z.string().max(300) })),
  unavailable: z.array(z.strictObject({ feature: z.string().max(80), reason: z.string().max(300) })),
  manifestDigest: digestSchema,
});
export type ArchiveManifest = z.infer<typeof archiveManifestSchema>;
export type ArchiveEntry = z.infer<typeof entrySchema>;

export { timestampSchema };

/** Published JSON Schemas for archives: the manifest and every record type (generated, spec §4.4). */
export const ARCHIVE_SCHEMA_FILES = {
  "archive-manifest": archiveManifestSchema,
  "archive-records": z.strictObject({
    ...Object.fromEntries(RECORD_SPECS.map((spec) => [spec.record, recordSchemaFor(spec, undefined, true)])),
    content: contentRecordSchema,
  }),
} as const;

/** `contentDigest`: the digest of the record files only, `[[path, sha256], …]` sorted by path (spec §4.2.3). */
export async function recordContentDigest(entries: Array<{ path: string; sha256: string }>): Promise<string> {
  const pairs = entries.filter((e) => e.path !== "manifest.json").map((e) => [e.path, e.sha256] as const).sort((a, b) => (a[0] < b[0] ? -1 : 1));
  return digestOf(pairs);
}

/** `manifestDigest`: everything that can change what a restore or import does (spec §4.2.3). */
export async function manifestDigestOf(manifest: Record<string, unknown>): Promise<string> {
  const { generatedAt: _generatedAt, manifestDigest: _manifestDigest, ...rest } = manifest;
  return digestOf(rest);
}

export async function entryDigest(bytes: Uint8Array): Promise<string> {
  return `sha256:${await sha256Hex(bytes)}`;
}

export { CONTENTS_PATH };
