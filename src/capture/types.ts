import type { ValidationNote } from "../conversation/types";

/** Plain types of the capture read model; the web app imports these without pulling in server code. */
/** What the receiving side may say. "Received" is never "in your map" (K7). */
export type CaptureStatus = "received" | "processing" | "ready" | "no_change" | "failed" | "discarded";

export interface ReceiptView {
  id: string;
  grant: "manual" | "agent";
  /** Only for an upload through a persistent connection (#110 slice C): the label the person gave it. */
  connectionLabel?: string;
  client: { name?: string; kind?: string; version?: string; sessionRef?: string };
  /** Agent-asserted and unverified; always shown that way. */
  transfer: Record<string, unknown>;
  limitations: string[];
  receivedAt: string;
}

export interface CaptureView {
  id: string;
  title: string;
  format: string;
  status: CaptureStatus;
  statusDetail: string | null;
  itemCount: number;
  byteSize: number;
  createdAt: string;
  turnId: string | null;
  proposal: { id: string; status: string; reviewSeq: number; stale: boolean; opCounts: { pending: number; conflict: number; accepted: number; rejected: number } } | null;
  receipts: ReceiptView[];
  notes: ValidationNote[];
  /** Always false here: only a #6 decision puts anything in the map. */
  inMap: false;
}

export interface AdmitResult {
  receiptId: string;
  captureId: string;
  status: "received";
  inMap: false;
  duplicate: boolean;
  replayed: boolean;
  reviewUrl: string;
  /** True when this call created the capture and it still needs processing. */
  needsProcessing: boolean;
}

