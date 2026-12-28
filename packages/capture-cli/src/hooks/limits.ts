/** Local caps for the hooks (#110 D §5.1, §8). They bound disk and noise on this machine and change nothing on the server. */
export const MAX_FILES_PER_DRAFT = 20;
export const MAX_DRAFTS_PER_PROJECT = 50;
export const MAX_DRAFTS_PER_MACHINE = 200;
export const MAX_LEDGER_IDS = 1000;
/** The hook reads at most this much of what Claude Code writes to its stdin. */
export const MAX_STDIN_BYTES = 64 * 1024;
/** Explorer's own JSON files are small; a bigger one is treated as damaged. */
export const MAX_STORE_BYTES = 512 * 1024;
/** Claude Code's settings file. */
export const MAX_SETTINGS_BYTES = 1024 * 1024;
/** Written into `"timeout"` of both handlers: SessionEnd's default budget is about 1.5 s (D0). */
export const HOOK_TIMEOUT_S = 10;
