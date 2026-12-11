/** Bounds shared by every capture entry point and published in the guide (#42 §4.1.10). One set of numbers, everywhere. */
export const CAPTURE_LIMITS = {
  bodyBytes: 256 * 1024,
  items: 200,
  excerpts: 50,
  excerptChars: 120_000,
  title: 160,
  itemTitle: 200,
  itemBody: 8_000,
  referencesPerItem: 20,
  referenceUrl: 2_048,
  markdownChars: 200_000,
  frontMatterBytes: 4_096,
} as const;

export const CAPTURE_FORMAT = "explorer-capture";
export const CAPTURE_MD_FORMAT = "explorer-capture-md";
export const CAPTURE_FORMAT_VERSION = "1.0";
export const SUPPORTED_CAPTURE_VERSIONS = ["1.0"] as const;

/** Raw captures that never reached an accepted operation are purged this long after their last state change (D3). */
export const CAPTURE_RETENTION_DAYS = 30;
