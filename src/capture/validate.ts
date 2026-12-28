import { digestOf } from "../interchange/canonical";
import type { ValidationNote } from "../conversation/types";
import { CaptureError } from "./errors";
import { CAPTURE_FORMAT, CAPTURE_FORMAT_VERSION, CAPTURE_LIMITS, CAPTURE_MD_FORMAT, SUPPORTED_CAPTURE_VERSIONS } from "./limits";
import { captureEnvelopeSchema, type CaptureEnvelope, type CaptureItem } from "./schema";
import { scanForSecrets } from "./secrets";

export interface ValidatedCapture {
  /** Normalized: downgrades applied, dangling anchors and relations dropped. This is what is rendered and compiled. */
  envelope: CaptureEnvelope;
  /** The envelope exactly as submitted (after schema parse); this is what `raw_envelope` keeps. */
  submitted: CaptureEnvelope;
  notes: ValidationNote[];
  /** Digest of the content only (title, scope, excerpts, items, markdown), never of who sent it (§4.1.11). */
  digest: string;
  /** Digest of the whole request body, for same-key replay detection. */
  requestHash: string;
  format: typeof CAPTURE_FORMAT | typeof CAPTURE_MD_FORMAT;
  itemCount: number;
  byteSize: number;
}

export interface ValidateOptions {
  /** `application/json` (default) or `text/markdown`. */
  contentType?: string;
  /** Manual upload only: a file the user wrote by hand has no idempotency key, so one is supplied. */
  fillClientCaptureId?: () => string;
  /** The human accepted a per-finding warning for these locations (manual upload only, §9). */
  allowSecretPaths?: ReadonlySet<string> | "all";
}

const utf8 = (s: string) => new TextEncoder().encode(s).byteLength;

const issue = (path: string, reason: string) => ({ path, reason });
const pathOf = (segments: ReadonlyArray<PropertyKey>): string =>
  segments.reduce<string>((acc, s) => (typeof s === "number" ? `${acc}[${s}]` : acc ? `${acc}.${String(s)}` : String(s)), "");

// ------------------------------------------------------------------ Markdown fallback (§4.2)

const FRONT_KEYS = new Set(["format", "formatVersion", "title", "client", "transfer", "clientCaptureId"]);

function scalar(raw: string): string | boolean {
  let v = raw.trim();
  if (v === "true") return true;
  if (v === "false") return false;
  if ((v.startsWith('"') && v.endsWith('"') && v.length >= 2) || (v.startsWith("'") && v.endsWith("'") && v.length >= 2)) v = v.slice(1, -1);
  return v;
}

/** Strict allowlist front matter: `key: value` and one-level `{ a: b, c: d }`. No anchors, aliases, tags or nesting. */
export function parseFrontMatter(block: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const line of block.split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const m = /^([A-Za-z][A-Za-z0-9]*):\s*(.*)$/.exec(line);
    if (!m) throw new CaptureError("The front matter is not valid.", 422, "SCHEMA_INVALID", [issue("(front matter)", "invalid_line")]);
    const [, key, rest] = m as unknown as [string, string, string];
    if (!FRONT_KEYS.has(key)) throw new CaptureError("The front matter has an unknown key.", 422, "SCHEMA_INVALID", [issue(key, "unrecognized_key")]);
    if (/^[&*!|>]/.test(rest.trim())) throw new CaptureError("YAML anchors, aliases, tags and block scalars are not accepted.", 422, "SCHEMA_INVALID", [issue(key, "unsupported_yaml")]);
    const t = rest.trim();
    if (t.startsWith("{")) {
      if (!t.endsWith("}")) throw new CaptureError("The front matter is not valid.", 422, "SCHEMA_INVALID", [issue(key, "invalid_map")]);
      const map: Record<string, unknown> = {};
      for (const part of t.slice(1, -1).split(",")) {
        if (!part.trim()) continue;
        const kv = /^\s*([A-Za-z][A-Za-z0-9]*)\s*:\s*(.*)$/.exec(part);
        if (!kv) throw new CaptureError("The front matter is not valid.", 422, "SCHEMA_INVALID", [issue(key, "invalid_map")]);
        map[kv[1]!] = scalar(kv[2]!);
      }
      out[key] = map;
    } else {
      out[key] = scalar(rest);
    }
  }
  return out;
}

function envelopeFromMarkdown(text: string, opts: ValidateOptions): unknown {
  const m = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)([\s\S]*)$/.exec(text);
  if (!m) throw new CaptureError("A Markdown capture starts with a front matter block.", 422, "SCHEMA_INVALID", [issue("(front matter)", "missing")]);
  const [, block, body] = m as unknown as [string, string, string];
  if (utf8(block) > CAPTURE_LIMITS.frontMatterBytes) throw new CaptureError("The front matter is too large.", 413, "INPUT_TOO_LARGE", [issue("(front matter)", "too_large")]);
  const front = parseFrontMatter(block);
  if (front.format !== CAPTURE_MD_FORMAT) throw new CaptureError("The front matter must declare format explorer-capture-md.", 422, "SCHEMA_INVALID", [issue("format", "invalid_value")]);
  const client = (front.client as Record<string, unknown> | undefined) ?? undefined;
  return {
    format: CAPTURE_FORMAT,
    formatVersion: String(front.formatVersion ?? CAPTURE_FORMAT_VERSION),
    clientCaptureId: typeof front.clientCaptureId === "string" ? front.clientCaptureId : opts.fillClientCaptureId?.(),
    title: typeof front.title === "string" ? front.title : "",
    ...(client ? { client: { kind: "other", ...client } } : {}),
    ...(front.transfer ? { transfer: front.transfer } : {}),
    items: [],
    markdown: body.trim(),
  };
}

// ------------------------------------------------------------------ Validation

function checkBounds(e: CaptureEnvelope): void {
  const L = CAPTURE_LIMITS;
  const reasons: Array<{ path: string; reason: string; limit: number }> = [];
  const over = (path: string, len: number, limit: number) => len > limit && reasons.push({ path, reason: "too_long", limit });
  over("title", e.title.length, L.title);
  over("markdown", (e.markdown ?? "").length, L.markdownChars);
  if ((e.items?.length ?? 0) > L.items) reasons.push({ path: "items", reason: "too_many", limit: L.items });
  if ((e.excerpts?.length ?? 0) > L.excerpts) reasons.push({ path: "excerpts", reason: "too_many", limit: L.excerpts });
  over("excerpts", (e.excerpts ?? []).reduce((n, x) => n + x.text.length, 0), L.excerptChars);
  (e.items ?? []).forEach((item, i) => {
    over(`items[${i}].title`, item.title.length, L.itemTitle);
    over(`items[${i}].body`, (item.body ?? "").length, L.itemBody);
    if ((item.references?.length ?? 0) > L.referencesPerItem) reasons.push({ path: `items[${i}].references`, reason: "too_many", limit: L.referencesPerItem });
  });
  if (reasons.length) throw new CaptureError("This capture is over the size limits. Nothing was stored.", 413, "INPUT_TOO_LARGE", reasons);
}

function checkIds(e: CaptureEnvelope): void {
  const dup: Array<{ path: string; reason: string }> = [];
  const seen = (list: ReadonlyArray<{ id: string }> | undefined, base: string) => {
    const ids = new Set<string>();
    (list ?? []).forEach((x, i) => {
      if (!x.id.trim() || ids.has(x.id)) dup.push(issue(`${base}[${i}].id`, ids.has(x.id) ? "duplicate_id" : "empty_id"));
      ids.add(x.id);
    });
  };
  seen(e.items, "items");
  seen(e.excerpts, "excerpts");
  if (!e.title.trim()) dup.push(issue("title", "required"));
  (e.items ?? []).forEach((item, i) => {
    if (!item.title.trim()) dup.push(issue(`items[${i}].title`, "required"));
  });
  if (dup.length) throw new CaptureError("This capture does not match the schema. Nothing was stored.", 422, "SCHEMA_INVALID", dup);
}

const isHttpUrl = (value: string): boolean => {
  try {
    const u = new URL(value);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
};

/** Applies §4.1 rules 3, 4, 5 and 6: nothing is invented, and whatever is dropped or downgraded becomes a visible note. */
export function normalizeEnvelope(source: CaptureEnvelope): { envelope: CaptureEnvelope; notes: ValidationNote[] } {
  const notes: ValidationNote[] = [];
  const excerpts = new Map((source.excerpts ?? []).map((x) => [x.id, x]));
  const itemIds = new Set((source.items ?? []).map((i) => i.id));
  const ordered: Array<[string, string, string]> = [];
  const wouldCycle = (from: string, to: string, type: string): boolean => {
    const edges = ordered.filter((e) => e[2] === type);
    const stack = [to];
    const seen = new Set<string>();
    while (stack.length) {
      const n = stack.pop()!;
      if (n === from) return true;
      if (seen.has(n)) continue;
      seen.add(n);
      for (const e of edges) if (e[0] === n) stack.push(e[1]);
    }
    return false;
  };

  const items = (source.items ?? []).map((item): CaptureItem => {
    const next: CaptureItem = { ...item };
    const anchors = (item.anchors ?? []).filter((a) => {
      const ex = excerpts.get(a.excerptId);
      const ok = !!ex && a.quote.length > 0 && ex.text.includes(a.quote);
      if (!ok) notes.push({ code: "ANCHOR_DROPPED", nodeId: item.id, message: `An anchor on "${item.title}" was dropped: ${ex ? "its quote is not in that excerpt" : "the excerpt does not exist"}.`, detail: { itemId: item.id } });
      return ok;
    });
    if (item.anchors) next.anchors = anchors;
    if (item.origin === "personal") {
      const supported = anchors.some((a) => excerpts.get(a.excerptId)?.speaker === "user");
      if (!supported) {
        next.origin = "ai";
        notes.push({ code: "PERSONAL_DOWNGRADED", nodeId: item.id, message: `"${item.title}" was marked as your own thinking, but no excerpt of yours supports it. It is shown as AI-written.`, detail: { itemId: item.id } });
      }
    }
    if (item.references) {
      next.references = item.references.map((r) => {
        if (r.url === undefined) return r;
        if (r.url.length <= CAPTURE_LIMITS.referenceUrl && isHttpUrl(r.url)) return r;
        notes.push({ code: "REFERENCE_URL_DROPPED", nodeId: item.id, message: `A reference link on "${item.title}" was not an http(s) link within the size limit, so only its text was kept.`, detail: { itemId: item.id } });
        const { url: _url, ...rest } = r;
        return rest;
      });
    }
    if (item.relations) {
      next.relations = item.relations.filter((r) => {
        const reason = !itemIds.has(r.to) ? "it points at an item that is not in this capture" : r.to === item.id ? "it points at itself" : (r.type === "led_to" || r.type === "derived_from") && wouldCycle(item.id, r.to, r.type) ? "it would close a cycle" : null;
        if (reason) {
          notes.push({ code: "RELATION_DROPPED", nodeId: item.id, message: `A relation from "${item.title}" was dropped: ${reason}.`, detail: { itemId: item.id } });
          return false;
        }
        ordered.push([item.id, r.to, r.type]);
        return true;
      });
    }
    return next;
  });
  return { envelope: { ...source, items }, notes };
}

/**
 * The one validator for every entry point (§4.1). Pure: no storage, no clock. Order matters: size, schema, version,
 * bounds, content, secrets, then normalization. A rejection stores nothing.
 */
export async function validateCapture(body: string, options: ValidateOptions = {}): Promise<ValidatedCapture> {
  const byteSize = utf8(body);
  if (byteSize > CAPTURE_LIMITS.bodyBytes) throw new CaptureError("This capture is over the size limit. Nothing was stored.", 413, "INPUT_TOO_LARGE", [{ path: "(body)", reason: "too_large", limit: CAPTURE_LIMITS.bodyBytes }]);
  const markdown = (options.contentType ?? "application/json").toLowerCase().startsWith("text/markdown");
  let raw: unknown;
  if (markdown) raw = envelopeFromMarkdown(body, options);
  else {
    try {
      raw = JSON.parse(body);
    } catch {
      throw new CaptureError("The body is not valid JSON.", 422, "SCHEMA_INVALID", [issue("(body)", "invalid_json")]);
    }
    if (options.fillClientCaptureId && raw && typeof raw === "object" && !Array.isArray(raw) && (raw as Record<string, unknown>).clientCaptureId === undefined) {
      raw = { ...(raw as Record<string, unknown>), clientCaptureId: options.fillClientCaptureId() };
    }
  }

  const version = raw && typeof raw === "object" ? (raw as Record<string, unknown>).formatVersion : undefined;
  if (typeof version === "string" && !(SUPPORTED_CAPTURE_VERSIONS as readonly string[]).includes(version) && !SUPPORTED_CAPTURE_VERSIONS.some((v) => v.split(".")[0] === version.split(".")[0])) {
    throw new CaptureError("This capture format version is not supported.", 422, "UNSUPPORTED_VERSION", [{ path: "formatVersion", reason: "unsupported", supported: [...SUPPORTED_CAPTURE_VERSIONS] }]);
  }
  const parsed = captureEnvelopeSchema.safeParse(raw);
  if (!parsed.success) {
    throw new CaptureError(
      "This capture does not match the schema. Nothing was stored.",
      422,
      "SCHEMA_INVALID",
      parsed.error.issues.slice(0, 50).map((i) => issue(pathOf(i.path) || "(body)", i.code)),
    );
  }
  const submitted = parsed.data;
  checkBounds(submitted);
  checkIds(submitted);
  if (!(submitted.items?.length ?? 0) && !(submitted.markdown ?? "").trim()) {
    throw new CaptureError("There is nothing readable in this capture.", 422, "NOTHING_READABLE");
  }

  if (options.allowSecretPaths !== "all") {
    const allowed = options.allowSecretPaths;
    const findings = scanForSecrets(submitted).filter((f) => !allowed?.has(`${f.path}|${f.kind}`));
    if (findings.length) {
      throw new CaptureError("This capture may contain a secret. Nothing was stored; redact it and send it again.", 422, "POSSIBLE_SECRET", findings.slice(0, 50).map((f) => ({ path: f.path, kind: f.kind })));
    }
  }

  const { envelope, notes } = normalizeEnvelope(submitted);
  const digest = await digestOf({ title: submitted.title, scope: submitted.scope, excerpts: submitted.excerpts, items: submitted.items, markdown: submitted.markdown });
  const requestHash = await digestOf(markdown ? { markdown: body } : (raw as Record<string, unknown>));
  return { envelope, submitted, notes, digest, requestHash, format: markdown ? CAPTURE_MD_FORMAT : CAPTURE_FORMAT, itemCount: submitted.items?.length ?? 0, byteSize };
}
