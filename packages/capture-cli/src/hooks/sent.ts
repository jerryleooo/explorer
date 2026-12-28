import type { StoreAccess } from "../fsTypes.ts";
import { MAX_LEDGER_IDS, MAX_STORE_BYTES } from "./limits.ts";
import type { HookPaths } from "./paths.ts";

/** `sent.json`: `clientCaptureId`s already received from this machine, newest last. Hashes only: no title, no text (#110 D §7.4). */
export async function loadSent(store: StoreAccess, paths: HookPaths): Promise<string[]> {
  if (!(await store.exists(paths.sent))) return [];
  try {
    const raw = JSON.parse(await store.readText(paths.sent, MAX_STORE_BYTES)) as { version?: unknown; ids?: unknown };
    return raw.version === 1 && Array.isArray(raw.ids) ? raw.ids.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export async function addSent(store: StoreAccess, paths: HookPaths, ids: string[]): Promise<void> {
  if (!ids.length) return;
  const have = await loadSent(store, paths);
  const merged = [...have.filter((x) => !ids.includes(x)), ...ids].slice(-MAX_LEDGER_IDS);
  await store.mkdirp(paths.root);
  await store.writeAtomic(paths.sent, `${JSON.stringify({ version: 1, ids: merged })}\n`);
}
