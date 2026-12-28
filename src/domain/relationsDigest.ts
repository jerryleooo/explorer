/**
 * A fingerprint of the accepted relations around a node. A delete or merge confirmation shows the reader these
 * relations; sending the digest back lets the write refuse (409 STALE_ENTITY) when another request added, removed or
 * retyped one meanwhile. Not a security hash: it only has to differ when the set differs.
 */
export interface DigestEdge {
  id: string;
  type: string;
  sourceId: string;
  targetId: string;
}

export function relationsDigest(edges: readonly DigestEdge[]): string {
  const text = [...edges]
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((e) => `${e.id}|${e.type}|${e.sourceId}|${e.targetId}`)
    .join("\n");
  // cyrb53: two independent 32-bit lanes combined into a 53-bit integer.
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return `${edges.length}:${(4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36)}`;
}
