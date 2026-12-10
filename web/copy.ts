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
