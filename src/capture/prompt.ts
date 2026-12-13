/**
 * The instruction a person copies into their agent (#42 §8.1). It carries the real guide URL of this origin and no secret: no
 * token, no workspace id, no code (the code appears only after the agent starts the device flow).
 */
export interface InstructionOptions {
  origin: string;
  /** The person's own words about what to capture; optional and plain text. */
  scope?: string;
  variant: "url" | "inline";
  /**
   * The tool the person picked (#95 §16.5). Omitted keeps the instruction exactly as before; any explicit value adds the selection,
   * preview and one-memory lines, and "claude-code" / "codex" also add that tool's saved-memory sentence and client hint.
   */
  harness?: Harness;
}

export type Harness = "claude-code" | "codex" | "other";

/** `named` is the per-tool rule for a project the person names. Codex's exact location is unverified (#110 B research), so no path is named. */
const HARNESS: Record<Exclude<Harness, "other">, { name: string; named: string }> = {
  "claude-code": {
    name: "Claude Code",
    named: `If I name a project, read only that project's memory folder under ~/.claude/projects/ and list its entries by title first. If you cannot locate that one folder without listing other projects, ask me for its path.`,
  },
  codex: {
    name: "Codex",
    named: `If I name a project, read only that project's saved memories and list its entries by title first. If you cannot locate them without listing other projects, ask me for their path.`,
  },
};

/** What the person's tool must do before anything is sent. Explorer cannot see the tool, so this is advisory (§16.10). */
function selectionLines(harness: Harness): string[] {
  const lines = [
    `Use this conversation, or saved memories from a project I name. Do not list, open or search any other project, session, history file or my home directory on your own.`,
    `If this conversation has nothing to hand over yet, do not stop silently. Tell me, and offer three choices: running the Explorer capture CLI myself for several projects, saved memories from a project I name, or waiting until we have explored something.`,
    `Before you write the memory, list what you plan to include as a numbered list (one line each) and let me remove items. Then show me the final payload and wait for my yes.`,
    `Send at most one memory per upload; keep it to what matters (the guide's limits apply).`,
  ];
  if (harness !== "other") lines.splice(2, 0, HARNESS[harness].named);
  return lines;
}

/** The device request takes kind "cli"; the memory's own `client.kind` has its own enum (claude-code, codex, other, manual). */
const clientHint = (harness: Harness, variant: "url" | "inline"): string | null =>
  harness === "other"
    ? null
    : variant === "url"
      ? `The client hint for this connection is {"name":"${HARNESS[harness].name}","kind":"cli"}.`
      : `Set the memory's "client" to {"name":"${HARNESS[harness].name}","kind":"${harness}"}.`;

/** Sandbox with an egress allowlist (#110 J5): say so first, then the file route or an allowlist; no relay domain. */
function unreachable(base: string): string {
  let host = base; // hostname only: a port is not part of an allowlist entry
  try {
    host = new URL(base).hostname;
  } catch {
    /* keep the raw origin */
  }
  return `If you cannot reach that address (for example a sandbox that blocks it), say so in your first reply. Then prepare the memory as explorer-capture.json and show it to me; I will upload the file myself, or allowlist ${host} and ask you to retry.`;
}

const clean = (s: string) => s.replace(/[\r\n]+/g, " ").trim().slice(0, 300);

export function captureInstruction({ origin, scope, variant, harness }: InstructionOptions): string {
  const base = origin.replace(/\/+$/, "");
  const focus = scope?.trim() ? `Focus on: ${clean(scope)}\n` : "";
  const selection = harness ? selectionLines(harness) : [];
  const hint = harness ? clientHint(harness, variant) : null;
  if (variant === "url") {
    return [
      `Please hand my exploration so far to my Explorer map as a draft for my review.`,
      `Read ${base}/agents.md and follow it exactly. It explains what to capture, how to connect (I will approve a short code in Explorer) and how to upload.`,
      focus.trimEnd(),
      ...selection,
      hint,
      `Rules: show me the exact payload and get my yes before uploading; never send credentials or things I did not mean to share; tell me it was "received" for review, never "saved".`,
      harness ? unreachable(base) : `If you cannot reach that address, prepare the memory as explorer-capture.json, show it to me, and I will upload the file myself.`,
    ]
      .filter(Boolean)
      .join("\n");
  }
  const uploadLocation = harness ? `${base}/?intent=capture → Upload a capture file` : "Explorer → Capture → Upload a capture file";
  return [
    `Please prepare my exploration so far as an Explorer memory I can upload for review.`,
    focus.trimEnd(),
    ...selection,
    hint,
    `Write one JSON object: {"format":"explorer-capture","formatVersion":"1.0","clientCaptureId":"<fresh unique id>","title":"…","items":[{"id":"i1","kind":"question|hypothesis|finding|evidence|decision|unresolved","title":"…","origin":"personal|external|ai|mixed|unknown"}],"limitations":["what you could not see"]}.`,
    `Use origin "unknown" when unsure. Mark an item "personal" only with an anchor: an excerpt with speaker "user" and an exact quote from it. Add optional body, relations, frontier and short excerpts as needed. Do not include credentials, transcripts, tool logs or files.`,
    `Show me the exact JSON and wait for my yes. Then save it as explorer-capture.json; I will upload it in ${uploadLocation}. Full guide: ${base}/agents.md`,
  ]
    .filter(Boolean)
    .join("\n");
}
