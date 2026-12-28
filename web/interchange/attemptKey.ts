const ATTEMPTS = "explorer.egdl.attempts";
/** The unconfirmed attempt for this exact text (persisted, so it survives a reload), or a fresh one. */
export function attemptKey(text: string): { key: string; done: () => void } {
  let store: Record<string, string> = {};
  try {
    store = JSON.parse(localStorage.getItem(ATTEMPTS) ?? "{}") as Record<string, string>;
  } catch {
    /* an unreadable store only loses crash recovery */
  }
  const id = `${text.length}:${hash32(text)}`;
  const key = store[id] ?? `edit-text-${crypto.randomUUID()}`;
  store[id] = key;
  const keep = Object.entries(store).slice(-20);
  try {
    localStorage.setItem(ATTEMPTS, JSON.stringify(Object.fromEntries(keep)));
  } catch {
    /* storage may be unavailable */
  }
  return {
    key,
    done: () => {
      try {
        const now = JSON.parse(localStorage.getItem(ATTEMPTS) ?? "{}") as Record<string, string>;
        // only this attempt's own registration: a late receipt of an older attempt must not drop a newer attempt's key
        if (now[id] !== key) return;
        delete now[id];
        localStorage.setItem(ATTEMPTS, JSON.stringify(now));
      } catch {
        /* nothing to clean */
      }
    },
  };
}

function hash32(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(16);
}
