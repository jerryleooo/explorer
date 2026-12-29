export type ReceiptKind = "received" | "draft-ready" | "nothing-new" | "organizing" | "already-received" | "not-sent" | "failed" | "excluded";

export interface ReceiptRow {
  title: string;
  status: ReceiptKind;
  /** The error code (failed) or the reason (excluded). */
  detail?: string;
  captureId?: string;
  /** The memory this row is about, so a confirmed draft can leave the queue (#110 D §7.4). Not in `--receipt` output. */
  source?: { clientCaptureId: string; projectLabel: string; fileName: string };
}

const LABEL: Record<Exclude<ReceiptKind, "failed" | "excluded">, string> = {
  received: "received",
  "draft-ready": "draft ready · not in your map yet",
  "nothing-new": "nothing new",
  organizing: "received, still organizing",
  "already-received": "already received earlier",
  "not-sent": "not sent",
};

export const statusLabel = (row: ReceiptRow): string => (row.status === "already-received" && row.detail ? row.detail : row.status === "failed" ? `failed: ${row.detail ?? "unknown"}` : row.status === "excluded" ? `excluded: ${row.detail ?? "unknown"}` : LABEL[row.status]);

/** The link a person opens in Explorer (B3 resolves it to that capture's Graph Diff). */
export const captureLink = (origin: string, captureId: string): string => `${origin.replace(/\/+$/, "")}/?intent=capture&capture=${encodeURIComponent(captureId)}`;

const OK: ReadonlySet<ReceiptKind> = new Set(["received", "draft-ready", "nothing-new", "organizing", "already-received"]);

/** 0 when everything selected was received; 2 when some were excluded, failed or not sent. (1 is for usage and connection errors.) */
export const exitCodeFor = (rows: ReceiptRow[]): number => (rows.every((r) => OK.has(r.status)) ? 0 : 2);

export function renderReceipt(rows: ReceiptRow[], origin: string): string {
  const lines = rows.map((r) => `  ${r.title}  —  ${statusLabel(r)}${r.captureId ? `\n      ${captureLink(origin, r.captureId)}` : ""}`);
  return `${lines.join("\n")}\nNothing is in your map until you accept it in Explorer.\n`;
}

/** For `--receipt <file>`: ids, titles, statuses and links only. No token, no code, no memory content. */
export function receiptJson(rows: ReceiptRow[], origin: string): string {
  return JSON.stringify({ rows: rows.map((r) => ({ title: r.title, status: statusLabel(r), captureId: r.captureId ?? null, link: r.captureId ? captureLink(origin, r.captureId) : null })) }, null, 2);
}
