/**
 * First-run copy (#29 §3.4, §5.4). Value before architecture: it says what the user gets, never "revisions" or "patches".
 * Two tagline variants exist only for interviews and are chosen at build time (`VITE_TAGLINE_VARIANT=mindmap`); there is no
 * runtime A/B, no assignment and no tracking of which variant anyone saw.
 */
const VARIANTS = {
  living: {
    title: "A living mind map — see how your understanding changes",
    lead: "Paste a note or an AI conversation. Explorer turns it into a map you can edit, then shows you what each new, related source changes.",
  },
  mindmap: {
    title: "An AI mind map from your notes",
    lead: "Paste a note or an AI conversation. Explorer turns it into a map you can edit, then shows you what each new, related source changes.",
  },
} as const;

export const TAGLINE = VARIANTS[import.meta.env.VITE_TAGLINE_VARIANT === "mindmap" ? "mindmap" : "living"];

export const FIRST_RUN_STEPS = [
  { id: "first-map", label: "Paste a note or AI conversation and accept the map it proposes" },
  { id: "second-source", label: "Add a second, related source and see what it changes" },
  { id: "review", label: "Review the changes: accept some, reject or edit others" },
] as const;

export const ADD_RELATED_HINT = "Add a related source to see what changes";

/** The first-memory card on an empty Home (#95 §16.4). None of it says "saved" or "added" before a review decision (K7). */
export const FIRST_MEMORY = {
  title: "Bring in memory from your AI tool",
  lead: "Hand Explorer what you already worked out with Claude Code or Codex. You choose what goes, and you review it before it becomes your map.",
  help: "Explorer cannot see your tool, so what goes in is limited by the instruction you paste and by what you approve in the tool. Nothing reaches your map until you review it here.",
  scopePlaceholder: "What to bring in, e.g. “the pricing research from today’s session”",
  off: "This Explorer does not accept direct connections from tools. Your tool prepares a file, and you upload it here.",
  harnesses: [
    { id: "claude-code", label: "Claude Code" },
    { id: "codex", label: "Codex" },
    { id: "other", label: "Another agent" },
  ],
} as const;
