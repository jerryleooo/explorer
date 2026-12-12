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

const HARNESS: Record<Exclude<Harness, "other">, { name: string; memories: string }> = {
  "claude-code": { name: "Claude Code", memories: "this project's memory" },
  codex: { name: "Codex", memories: "your saved memories for this project" },
};

/** What the person's tool must do before anything is sent. Explorer cannot see the tool, so this is advisory (§16.10). */
function selectionLines(harness: Harness): string[] {
  const lines = [
    `Use only this conversation, or only the saved memories I name. Do not search other sessions, projects, history files or my home directory.`,
    `Before you write the memory, list what you plan to include as a numbered list (one line each) and let me remove items. Then show me the final payload and wait for my yes.`,
    `Send at most one memory per upload; keep it to what matters (the guide's limits apply).`,
  ];
  if (harness !== "other") lines.splice(1, 0, `If I ask for saved memories, use only the entries I name from ${HARNESS[harness].memories}, and list them by title first.`);
  return lines;
}

/** The device request takes kind "cli"; the memory's own `client.kind` has its own enum (claude-code, codex, other, manual). */
const clientHint = (harness: Harness, variant: "url" | "inline"): string | null =>
  harness === "other"
    ? null
    : variant === "url"
      ? `The client hint for this connection is {"name":"${HARNESS[harness].name}","kind":"cli"}.`
      : `Set the memory's "client" to {"name":"${HARNESS[harness].name}","kind":"${harness}"}.`;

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
      `If you cannot reach that address, prepare the memory as explorer-capture.json, show it to me, and I will upload the file myself.`,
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
