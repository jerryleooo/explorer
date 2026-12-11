/**
 * The instruction a person copies into their agent (#42 §8.1). It carries the real guide URL of this origin and no secret: no
 * token, no workspace id, no code (the code appears only after the agent starts the device flow).
 */
export interface InstructionOptions {
  origin: string;
  /** The person's own words about what to capture; optional and plain text. */
  scope?: string;
  variant: "url" | "inline";
}

const clean = (s: string) => s.replace(/[\r\n]+/g, " ").trim().slice(0, 300);

export function captureInstruction({ origin, scope, variant }: InstructionOptions): string {
  const base = origin.replace(/\/+$/, "");
  const focus = scope?.trim() ? `Focus on: ${clean(scope)}\n` : "";
  if (variant === "url") {
    return [
      `Please hand my exploration so far to my Explorer map as a draft for my review.`,
      `Read ${base}/agents.md and follow it exactly. It explains what to capture, how to connect (I will approve a short code in Explorer) and how to upload.`,
      focus.trimEnd(),
      `Rules: show me the exact payload and get my yes before uploading; never send credentials or things I did not mean to share; tell me it was "received" for review, never "saved".`,
      `If you cannot reach that address, prepare the memory as explorer-capture.json, show it to me, and I will upload the file myself.`,
    ]
      .filter(Boolean)
      .join("\n");
  }
  return [
    `Please prepare my exploration so far as an Explorer memory I can upload for review.`,
    focus.trimEnd(),
    `Write one JSON object: {"format":"explorer-capture","formatVersion":"1.0","clientCaptureId":"<fresh unique id>","title":"…","items":[{"id":"i1","kind":"question|hypothesis|finding|evidence|decision|unresolved","title":"…","origin":"personal|external|ai|mixed|unknown"}],"limitations":["what you could not see"]}.`,
    `Use origin "unknown" when unsure. Mark an item "personal" only with an anchor: an excerpt with speaker "user" and an exact quote from it. Add optional body, relations, frontier and short excerpts as needed. Do not include credentials, transcripts, tool logs or files.`,
    `Show me the exact JSON and wait for my yes. Then save it as explorer-capture.json; I will upload it in Explorer → Capture → Upload a capture file. Full guide: ${base}/agents.md`,
  ]
    .filter(Boolean)
    .join("\n");
}
