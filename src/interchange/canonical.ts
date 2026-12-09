/**
 * Canonical JSON (RFC 8785 / JCS) and SHA-256 digests (spec §4.3).
 * Pure: Web Crypto only, so the same code runs in Workers, Node and the browser.
 */

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json | undefined };

/** Thrown for values that have no canonical JSON form (NaN, Infinity, bigint, functions, lone surrogates). */
export class CanonicalError extends Error {}

/** True when every UTF-16 code unit of `value` belongs to a well-formed string (no lone surrogates). */
export function isWellFormedString(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

/** JCS serialization: sorted keys (UTF-16 order), ECMAScript number formatting, no whitespace. `undefined` members are omitted. */
export function canonicalize(value: unknown): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "number":
      if (!Number.isFinite(value)) throw new CanonicalError("non-finite number has no canonical form");
      return Object.is(value, -0) ? "0" : JSON.stringify(value);
    case "string":
      if (!isWellFormedString(value)) throw new CanonicalError("lone surrogate in string");
      return JSON.stringify(value);
    case "object": {
      if (Array.isArray(value)) return `[${value.map((item) => canonicalize(item === undefined ? null : item)).join(",")}]`;
      const record = value as Record<string, unknown>;
      const keys = Object.keys(record)
        .filter((key) => record[key] !== undefined)
        .sort();
      return `{${keys.map((key) => `${canonicalize(key)}:${canonicalize(record[key])}`).join(",")}}`;
    }
    default:
      throw new CanonicalError(`cannot serialize ${typeof value}`);
  }
}

/** Human-readable form: the same key order as the canonical form, 2-space indentation, trailing newline. */
export function prettyCanonical(value: unknown): string {
  return `${JSON.stringify(JSON.parse(canonicalize(value)) as unknown, null, 2)}\n`;
}

const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

export async function sha256Hex(data: string | Uint8Array): Promise<string> {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>)));
}

/** `sha256:<hex>` of the canonical serialization. */
export async function digestOf(value: unknown): Promise<string> {
  return `sha256:${await sha256Hex(canonicalize(value))}`;
}

/** `sha256:<hex>` of the exact UTF-8 bytes of a source text (no normalization, spec §4.2.1). */
export async function contentHashOf(text: string): Promise<string> {
  return `sha256:${await sha256Hex(text)}`;
}

/** The artifact content digest: everything except the volatile `generatedAt` and the digest itself (§4.3). */
export function digestContent<T extends Record<string, unknown>>(artifact: T): Omit<T, "generatedAt" | "contentDigest"> {
  const { generatedAt: _generatedAt, contentDigest: _contentDigest, ...rest } = artifact;
  return rest;
}

export async function artifactDigest(artifact: Record<string, unknown>): Promise<string> {
  return digestOf(digestContent(artifact));
}
