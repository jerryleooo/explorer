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
  ["explorer-token", /\b(?:egt|edc|ecr|ecd)_[A-Za-z0-9_-]{20,}\b/],
  ["jwt", /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/],
  ["authorization-header", /\bauthorization\s*[:=]\s*(?:bearer|basic|token)\s+[A-Za-z0-9._~+/=-]{8,}/i],
  ["bearer-token", /\bbearer\s+[A-Za-z0-9._~+/=-]{24,}/i],
  ["stripe-key", /\b[sr]k_(?:live|test)_[A-Za-z0-9]{16,}\b/],
  ["npm-token", /(?<![\w-])npm_[A-Za-z0-9]{36}(?![\w-])/],
  ["gitlab-token", /\bglpat-[A-Za-z0-9_-]{20,}\b/],
  ["connection-string", /\b[a-z][a-z0-9+.-]*:\/\/[^\s:@/]+:[^\s@/]{4,}@[^\s/]+/i],
];

/**
 * `name = value` where the *name* says it is a secret. The name is split into words, so `monkey` and `cache_key` are not
 * secrets but `API_KEY`, `aws_secret_access_key`, `clientSecret` and `db_password` are. A quoted name (`"api_key": "…"`, as in
 * JSON pasted into a field) counts too.
 */
const ASSIGNMENT = /\b([A-Za-z][A-Za-z0-9_.-]{0,60})["'`]?\s*[:=]\s*(["'`]?)([A-Za-z0-9+/_\-=.~!@#$%^&*]{12,})/g;
const SECRET_WORDS = new Set(["token", "secret", "password", "passwd", "pwd", "credential", "passphrase"]);
const PASSWORD_WORDS = new Set(["password", "passwd", "pwd", "passphrase"]);
const KEY_QUALIFIERS = new Set(["api", "access", "secret", "private", "auth", "signing", "encryption", "master", "license", "ssh", "bearer", "session", "client", "service"]);

function nameIsSecret(name: string): "password" | "other" | null {
  const words = name
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  const last = words[words.length - 1]?.replace(/(?<=[a-z]{3})s$/, "");
  if (!last) return null;
  if (PASSWORD_WORDS.has(last)) return "password";
  if (SECRET_WORDS.has(last)) return "other";
  return last === "key" && words.length > 1 && KEY_QUALIFIERS.has(words[words.length - 2]!) ? "other" : null;
}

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
  // Re-scan from just after each name so a long value cannot swallow a later assignment (`?a=1234567890ab&token=…`).
  const re = new RegExp(ASSIGNMENT.source, "g");
  for (let m = re.exec(input); m; m = re.exec(input)) {
    re.lastIndex = m.index + m[1]!.length;
    const nameKind = nameIsSecret(m[1]!);
    if (!nameKind) continue;
    // A value ends where a sentence or a query string does: drop trailing punctuation and a following `&name=`.
    // A value inside matching quotes is taken literally; only a bare value is cut at a sentence or query boundary.
    const quote = m[2]!;
    const quoted = quote !== "" && input[m.index + m[0].length] === quote;
    const value = quoted ? m[3]! : m[3]!.replace(/&[A-Za-z_][A-Za-z0-9_.-]*=.*$/s, "").replace(/[.,;:!?)\]]+$/, "");
    if (/^(?:x{4,}|\*{4,}|\.{3,}|<.*>|your[_-]|example|changeme|placeholder|redacted|null|none|true|false)/i.test(value)) continue;
    // A field that says "password" is taken at its word; for token/key/secret a lowercase word with digits (`refactor2024plan`)
    // is prose, so there the value must look random: mixed case, a symbol, or long hex.
    const shaped = nameKind === "password" || (/[A-Z]/.test(value) && /[a-z]/.test(value)) || /[^A-Za-z0-9]/.test(value) || /^[0-9a-f]{20,}$/i.test(value);
    if (value.length >= 12 && shaped && entropy(value) >= 3.2 && /[0-9]/.test(value) && /[A-Za-z]/.test(value)) kinds.add("secret-assignment");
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
