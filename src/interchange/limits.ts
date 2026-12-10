/** Untrusted-input limits (spec §9.1), reported by `GET /api/interchange/capabilities`. */
export interface InterchangeLimits {
  /** Snapshot/Patch request body, bytes. */
  documentBytes: number;
  nodes: number;
  edges: number;
  anchors: number;
  sources: number;
  operations: number;
  sourceChars: number;
  jsonDepth: number;
  titleChars: number;
  bodyChars: number;
  quoteChars: number;
  speakerChars: number;
  evidenceChars: number;
  extensionsBytes: number;
  /** Diagnostics returned per response. */
  diagnostics: number;
  /** Archive limits (spec §9.1). */
  revisions: number;
  revisionChanges: number;
  archiveCompressedBytes: number;
  archiveUncompressedBytes: number;
  archiveEntryBytes: number;
  /** Maximum uncompressed:compressed ratio, per entry and in total. */
  compressionRatio: number;
  /** One JSONL line, bytes. */
  jsonlLineBytes: number;
  /** History replay work in nodes and edges visited (revisions × live graph size), checked before the summaries are recomputed. */
  replayWork: number;
  /** Guarded write batches one restore may need (each is a subrequest to the database); larger archives restore through the CLI. */
  restoreBatches: number;
}

const MiB = 1024 * 1024;

export const API_LIMITS: InterchangeLimits = {
  documentBytes: 10 * MiB,
  nodes: 50_000,
  edges: 200_000,
  anchors: 200_000,
  sources: 2_000,
  operations: 5_000,
  sourceChars: 400_000,
  jsonDepth: 32,
  titleChars: 280,
  bodyChars: 100_000,
  quoteChars: 600,
  speakerChars: 120,
  evidenceChars: 240,
  extensionsBytes: 64 * 1024,
  diagnostics: 200,
  revisions: 100_000,
  revisionChanges: 1_000_000,
  archiveCompressedBytes: 25 * MiB,
  archiveUncompressedBytes: 100 * MiB,
  archiveEntryBytes: 25 * MiB,
  compressionRatio: 50,
  jsonlLineBytes: 2 * MiB,
  replayWork: 50_000_000,
  restoreBatches: 400,
};

export const CLI_LIMITS: InterchangeLimits = {
  ...API_LIMITS,
  documentBytes: 256 * MiB,
  nodes: 500_000,
  edges: 2_000_000,
  anchors: 2_000_000,
  operations: 50_000,
  revisions: 1_000_000,
  revisionChanges: 10_000_000,
  archiveCompressedBytes: 1024 * MiB,
  archiveUncompressedBytes: 4096 * MiB,
  archiveEntryBytes: 1024 * MiB,
  compressionRatio: 200,
  jsonlLineBytes: 64 * MiB,
  replayWork: 5_000_000_000,
  restoreBatches: 100_000_000,
};
