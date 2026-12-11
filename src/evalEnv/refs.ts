/** Fixture refs: `@n:<name>` (node), `@s:<name>` (source). Cases never contain generated IDs. */
export type RefMap = Record<string, string>;

export function isFixtureRef(value: unknown): value is string {
  return typeof value === "string" && /^@[a-z]+:[a-z0-9][a-z0-9-]*$/.test(value);
}

/** Replaces every string that is exactly a known fixture ref with its resolved ID (deep, immutable). */
export function resolveRefs<T>(value: T, refs: RefMap): T {
  if (typeof value === "string") {
    const hit = refs[value];
    return (hit !== undefined ? hit : value) as T;
  }
  if (Array.isArray(value)) return value.map((v) => resolveRefs(v, refs)) as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = resolveRefs(v, refs);
    return out as T;
  }
  return value;
}

/** Fixture refs that appear anywhere in `value` but are not in `refs`. */
export function unresolvedRefs(value: unknown, refs: RefMap): string[] {
  const out = new Set<string>();
  const walk = (v: unknown) => {
    if (typeof v === "string") {
      if (isFixtureRef(v) && refs[v] === undefined) out.add(v);
    } else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === "object") Object.values(v).forEach(walk);
  };
  walk(value);
  return [...out];
}
