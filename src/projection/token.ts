import { UnprocessableError } from "../domain/repository";
import type { DetailSection } from "./contract";

/** What a continuation is bound to: workspace, resolved read point, scope and filters (§8.4). */
export interface PageToken {
  v: 1;
  w: string;
  /** Normalized query without paging fields. */
  k: string;
  p: {
    rev: number;
    from?: number;
    to?: number;
    /** Identity of a pending view: the preview head and the review-log position. */
    pending?: { proposalId: string; headSeq: number; reviewSeq: number };
  };
  off: number;
  /** Edges of the entity at `off` already delivered (an entity with more incident edges than the page cap spans pages). */
  es?: number;
  sec?: DetailSection;
}

function toBase64Url(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(text: string): string {
  const padded = text.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (text.length % 4)) % 4);
  const binary = atob(padded);
  return new TextDecoder().decode(Uint8Array.from(binary, (c) => c.charCodeAt(0)));
}

export function encodeToken(token: PageToken): string {
  return toBase64Url(JSON.stringify(token));
}

export function decodeToken(raw: string): PageToken {
  try {
    const token = JSON.parse(fromBase64Url(raw)) as PageToken;
    if (token?.v === 1 && typeof token.w === "string" && typeof token.k === "string" && Number.isInteger(token.off) && token.off >= 0 && (token.es === undefined || (Number.isInteger(token.es) && token.es > 0)) && token.p && Number.isInteger(token.p.rev)) {
      return token;
    }
  } catch {
    // falls through to the error below
  }
  throw new UnprocessableError("invalid page cursor", "INVALID_CURSOR");
}
