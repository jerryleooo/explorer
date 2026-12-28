/** Plain JavaScript on purpose: it must run on a Node too old to strip types, so it can say so (#110 B §3). */
export const MIN_NODE = "22.18";

export function checkNodeVersion(version) {
  const [major = 0, minor = 0] = String(version).split(".").map((n) => Number.parseInt(n, 10) || 0);
  const ok = major > 22 || (major === 22 && minor >= 18);
  return ok ? { ok: true, message: "" } : { ok: false, message: `explorer-capture needs Node.js ${MIN_NODE} or newer (this is ${version}). Install a newer Node, then run it again.` };
}
