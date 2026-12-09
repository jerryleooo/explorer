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
};

export const CLI_LIMITS: InterchangeLimits = {
  ...API_LIMITS,
  documentBytes: 256 * MiB,
  nodes: 500_000,
  edges: 2_000_000,
  anchors: 2_000_000,
  operations: 50_000,
};
