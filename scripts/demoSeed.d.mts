export function waitForDemo(base: string, options?: { timeoutMs?: number }): Promise<{ demo?: boolean }>;
/** Resolves "seeded", or "kept" when the workspace already has nodes; rejects unless the server reports demo: true. */
export function seedDemo(base: string): Promise<"seeded" | "kept">;
