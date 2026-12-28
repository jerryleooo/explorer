/** Fetch helpers of the Import & export page. They live here, not in `web/api.ts`, which other work owns. */
export interface ApiProblem {
  status: number;
  message: string;
  errors: Array<{ code: string; severity: string; path: string; message: string }>;
}

export class InterchangeError extends Error {
  constructor(readonly problem: ApiProblem) {
    super(problem.message);
  }
}

async function problemOf(res: Response): Promise<InterchangeError> {
  const body = (await res.json().catch(() => null)) as { error?: string; errors?: ApiProblem["errors"] } | null;
  return new InterchangeError({ status: res.status, message: body?.error ?? `${res.status} ${res.statusText}`, errors: body?.errors ?? [] });
}

/** A ZIP starts with "PK"; everything else is sent as JSON. */
export const isZip = (bytes: Uint8Array) => bytes.length > 3 && bytes[0] === 0x50 && bytes[1] === 0x4b;

const headersFor = (bytes: Uint8Array, extra: Record<string, string> = {}) => ({ "content-type": isZip(bytes) ? "application/zip" : "application/json", ...extra });

export interface Preview {
  valid: boolean;
  kind: string | null;
  formatVersion: string | null;
  counts: Record<string, number>;
  diagnostics: Array<{ code: string; severity: string; path: string; message: string }>;
  lossReport: Array<{ code: string; message: string }>;
  preview?: { level: "compiled"; operations: Record<string, number>; newSources: number; rebasedFromUnknownBase: boolean; base: number | null };
  previewNote?: string;
}

export interface ImportOptions {
  ignoreLayout: boolean;
  rebaseToCurrentHead: boolean;
}

const query = (o: ImportOptions) => [o.ignoreLayout ? "layout=ignore" : "", o.rebaseToCurrentHead ? "rebaseToCurrentHead=1" : ""].filter(Boolean);

export async function previewFile(bytes: Uint8Array, options: ImportOptions): Promise<Preview> {
  const res = await fetch(`/api/interchange/validate?${["preview=1", ...query(options)].join("&")}`, { method: "POST", headers: headersFor(bytes), body: bytes as BodyInit });
  if (res.status !== 200) throw await problemOf(res);
  return (await res.json()) as Preview;
}

export interface ImportResult {
  job: { id: string; status: "proposal_created" | "no_change" };
  proposal: { id: string };
  counts: { operations: number; newSources: number };
}

export async function importFile(bytes: Uint8Array, options: ImportOptions, idempotencyKey: string): Promise<ImportResult> {
  const q = query(options);
  const res = await fetch(`/api/interchange/imports${q.length ? `?${q.join("&")}` : ""}`, {
    method: "POST",
    headers: headersFor(bytes, { "Idempotency-Key": idempotencyKey }),
    body: bytes as BodyInit,
  });
  if (!res.ok) throw await problemOf(res);
  return (await res.json()) as ImportResult;
}

/** Downloads through fetch so a refusal (a 4xx/5xx JSON body) is shown on the page instead of saving an error file. */
export async function downloadFile(url: string, fallbackName: string): Promise<void> {
  const res = await fetch(url);
  if (!res.ok) throw await problemOf(res);
  const disposition = res.headers.get("content-disposition") ?? "";
  const name = /filename="?([^";]+)"?/.exec(disposition)?.[1] ?? fallbackName;
  const href = URL.createObjectURL(await res.blob());
  const a = document.createElement("a");
  a.href = href;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(href), 10_000);
}

export interface RestoreResult {
  jobId: string;
  status: "published";
  namespace: string;
  head: { seq: number };
  counts: Record<string, number>;
  replayed: boolean;
}

/** Restore a whole-workspace archive into an EMPTY workspace. The key makes a retry replay instead of writing twice. */
export async function restoreArchive(bytes: Uint8Array, idempotencyKey: string): Promise<RestoreResult> {
  const res = await fetch("/api/interchange/restores?confirm=restore-into-empty-workspace", {
    method: "POST",
    headers: { "content-type": "application/zip", "Idempotency-Key": idempotencyKey },
    body: bytes as BodyInit,
  });
  if (!res.ok) throw await problemOf(res);
  return (await res.json()) as RestoreResult;
}
