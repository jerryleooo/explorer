/** Fetch helpers of the "Edit as text" panel (#17 step 5). Text goes through the same /api/interchange routes as the CLI. */
import { InterchangeError, type ApiProblem } from "./client";

export type EgdlProfile = "readable" | "full";

export interface TextDiagnostic {
  code: string;
  severity: string;
  path: string;
  message: string;
  location?: { line: number; column: number; endLine?: number; endColumn?: number };
}

export interface TextOpPreview {
  opId: string;
  kind: string;
  state: "pending" | "conflict" | "blocked" | "invalid";
  conflict?: { entityType: string; entityId: string; changedInSeq: number };
  diagnostics: TextDiagnostic[];
}

export interface TextPreview {
  valid: boolean;
  status: string;
  diagnostics: TextDiagnostic[];
  lossReport: Array<{ code: string; message: string }>;
  ops: TextOpPreview[];
  diff?: Record<string, number>;
  head?: { seq: number };
  previewDigest?: string;
}

export interface TextImportResult {
  job: { id: string; status: "proposal_created" | "no_change" };
  proposal: { id: string };
}

export interface ExportScope {
  roots?: string[];
  depth?: number;
}

async function problemOf(res: Response): Promise<InterchangeError> {
  const body = (await res.json().catch(() => null)) as { error?: string; errors?: ApiProblem["errors"] } | null;
  return new InterchangeError({ status: res.status, message: body?.error ?? `${res.status} ${res.statusText}`, errors: body?.errors ?? [] });
}

export async function exportText(profile: EgdlProfile, scope: ExportScope = {}): Promise<string> {
  const q = ["revision=head", "encoding=egdl", `profile=${profile}`, ...(scope.roots ?? []).map((r) => `root=${encodeURIComponent(r)}`), ...(scope.depth === undefined ? [] : [`depth=${scope.depth}`])];
  const res = await fetch(`/api/interchange/snapshot?${q.join("&")}`);
  if (!res.ok) throw await problemOf(res);
  return await res.text();
}

const HEADERS = { "content-type": "text/x-egdl; charset=utf-8" };

/** Dry run: writes nothing. A 4xx body that carries a preview (invalid text) is returned like any other preview. */
export async function previewText(text: string): Promise<TextPreview> {
  const res = await fetch("/api/interchange/validate?preview=1", { method: "POST", headers: HEADERS, body: text });
  if (res.status !== 200 && res.status !== 413) throw await problemOf(res);
  return (await res.json()) as TextPreview;
}

export class PreviewStaleError extends Error {
  constructor(readonly preview: TextPreview, message: string) {
    super(message);
  }
}

/** Creates ONE draft proposal for review. `expectedPreviewDigest` makes a changed preview a refusal instead of a surprise. */
export async function createReview(text: string, expectedPreviewDigest: string, idempotencyKey: string): Promise<TextImportResult> {
  const res = await fetch(`/api/interchange/imports?expectedPreviewDigest=${encodeURIComponent(expectedPreviewDigest)}`, {
    method: "POST",
    headers: { ...HEADERS, "Idempotency-Key": idempotencyKey },
    body: text,
  });
  if (res.status === 409) {
    const body = (await res.json().catch(() => null)) as { error?: string; preview?: TextPreview } | null;
    if (body?.preview) throw new PreviewStaleError(body.preview, body.error ?? "the preview is out of date");
    throw new InterchangeError({ status: 409, message: body?.error ?? "conflict", errors: [] });
  }
  if (!res.ok) throw await problemOf(res);
  return (await res.json()) as TextImportResult;
}
