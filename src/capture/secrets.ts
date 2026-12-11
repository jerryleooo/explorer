/**
 * Best-effort secret screening (#42 §4.1.9). It is defense in depth, not a guarantee: the guide tells the agent to
 * redact, the user previews, and this scanner catches the common shapes. A hit reports only where and what kind;
 * the matched text is never returned, stored or logged.
 */
export interface SecretFinding {
  path: string;
  kind: string;
}

const ZERO_WIDTH = /[​-‏⁠﻿­]/g;

const SHAPES: Array<[kind: string, re: RegExp]> = [
  ["private-key", /-----BEGIN [A-Z0-9 ]{0,24}PRIVATE KEY(?: BLOCK)?-----/],
  ["aws-access-key", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ["github-token", /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b|\bgithub_pat_[A-Za-z0-9_]{30,}\b/],
  ["api-key", /\bsk-(?:ant-|proj-|live-)?[A-Za-z0-9_-]{20,}\b/],
  ["slack-token", /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/],
  ["google-key", /\bAIza[0-9A-Za-z_-]{35}\b/],
  ["explorer-token", /\b(?:egt|edc)_[A-Za-z0-9_-]{20,}\b/],
  ["jwt", /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/],
  ["authorization-header", /\bauthorization\s*[:=]\s*(?:bearer|basic|token)\s+[A-Za-z0-9._~+/=-]{8,}/i],
  ["bearer-token", /\bbearer\s+[A-Za-z0-9._~+/=-]{24,}/i],
  ["connection-string", /\b[a-z][a-z0-9+.-]*:\/\/[^\s:@/]+:[^\s@/]{4,}@[^\s/]+/i],
];

const ASSIGNMENT = /\b([A-Za-z0-9_.-]*(?:key|token|secret|passwd|password|pwd|credential)s?)\s*[:=]\s*["'`]?([A-Za-z0-9+/_\-=.~!@#$%^&*]{12,})/gi;

function entropy(value: string): number {
  const counts = new Map<string, number>();
  for (const ch of value) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let h = 0;
  for (const n of counts.values()) {
    const p = n / value.length;
    h -= p * Math.log2(p);
  }
  return h;
}

/** Findings for one string; at most one per kind. */
export function scanText(raw: string): string[] {
  const input = raw.replace(ZERO_WIDTH, "");
  const kinds = new Set<string>();
  for (const [kind, re] of SHAPES) if (re.test(input)) kinds.add(kind);
  // Assignment to a name that says it is a secret, with a value that looks random rather than a word or a placeholder.
  for (const m of input.matchAll(ASSIGNMENT)) {
    const value = m[2]!;
    if (/^(?:x{4,}|\*{4,}|\.{3,}|<.*>|your[_-]|example|changeme|placeholder|redacted|null|none|true|false)/i.test(value)) continue;
    if (value.length >= 12 && entropy(value) >= 3.2 && /[0-9]/.test(value) && /[A-Za-z]/.test(value)) kinds.add("secret-assignment");
  }
  return [...kinds];
}

/** Walks every string value of a JSON-like body. Paths use `a.b[2].c`; object keys are scanned too. */
export function scanForSecrets(value: unknown, path = ""): SecretFinding[] {
  const out: SecretFinding[] = [];
  const visit = (v: unknown, p: string) => {
    if (typeof v === "string") {
      for (const kind of scanText(v)) out.push({ path: p || "(body)", kind });
    } else if (Array.isArray(v)) {
      v.forEach((item, i) => visit(item, `${p}[${i}]`));
    } else if (v && typeof v === "object") {
      for (const [k, item] of Object.entries(v as Record<string, unknown>)) {
        for (const kind of scanText(k)) out.push({ path: p ? `${p}.(key)` : "(key)", kind });
        visit(item, p ? `${p}.${k}` : k);
      }
    }
  };
  visit(value, path);
  return out;
}
