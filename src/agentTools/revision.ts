/**
 * The §5.2 comparison rule for the revision a response claims against the revision a grant pinned: exactly the keys
 * `seq` and `revisionId`, `seq` the same integer, `revisionId` the same string. agentaab applies the same rule on its
 * side (#1477); the shared negative fixtures (`revision.mismatch.json`) exercise it here.
 */
export function revisionMatches(expected: { seq: number; revisionId: string }, got: unknown): boolean {
  if (typeof got !== "object" || got === null || Array.isArray(got)) return false;
  const keys = Object.keys(got).sort();
  if (keys.length !== 2 || keys[0] !== "revisionId" || keys[1] !== "seq") return false;
  const r = got as { seq: unknown; revisionId: unknown };
  return typeof r.seq === "number" && Number.isInteger(r.seq) && r.seq === expected.seq && typeof r.revisionId === "string" && r.revisionId === expected.revisionId;
}
