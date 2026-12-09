import type { SourceOrigin } from "../../src/domain/types";

/** What the composer holds; kept in IndexedDB until the server acknowledges admission (§9, C2). */
export interface ComposerDraft {
  clientTurnId: string;
  text: string;
  textOrigin: SourceOrigin;
  attachments: Array<{ key: string; name: string; content: string; origin: SourceOrigin }>;
  unsupported: Array<{ name: string; reason: string }>;
  intent: "organize" | "ask";
  mode: "ai" | "structural";
  includeDrafts: boolean;
  refines: { proposalId: string; turnSeq: number } | null;
  focusDismissedFor: string | null;
  /** The last rejection, restored with the draft after a reload. */
  error: { message: string; code?: string; status?: number; items?: Array<{ name: string; reason: string; limit?: number }> } | null;
}

export function emptyDraft(): ComposerDraft {
  return {
    clientTurnId: crypto.randomUUID(),
    text: "",
    textOrigin: "unknown",
    attachments: [],
    unsupported: [],
    intent: "organize",
    mode: "structural",
    includeDrafts: false,
    refines: null,
    focusDismissedFor: null,
    error: null,
  };
}

const DB = "explorer-conversation";
const STORE = "composer";
const KEY = "draft";

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") return reject(new Error("IndexedDB is not available"));
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function run<T>(mode: IDBTransactionMode, fn: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await open();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const req = fn(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(req.result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

export async function loadDraft(): Promise<ComposerDraft | null> {
  try {
    const stored = await run<ComposerDraft | undefined>("readonly", (s) => s.get(KEY));
    return stored ? { ...emptyDraft(), ...stored } : null;
  } catch {
    return null;
  }
}

export async function saveDraft(draft: ComposerDraft): Promise<void> {
  try {
    await run("readwrite", (s) => s.put(draft, KEY));
  } catch {
    /* retention is best effort; the in-memory draft still works */
  }
}

export async function clearDraft(): Promise<void> {
  try {
    await run("readwrite", (s) => s.delete(KEY));
  } catch {
    /* ignore */
  }
}
