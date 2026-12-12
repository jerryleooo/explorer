/**
 * First-run copy variant (#29 §3.4, §5.4). The wording itself lives in `messages.ts` (English and Chinese); this only picks the
 * tagline. Two variants exist only for interviews and are chosen at build time (`VITE_TAGLINE_VARIANT=mindmap`); there is no
 * runtime A/B, no assignment and no tracking of which variant anyone saw.
 */
export const TAGLINE_VARIANT: "living" | "mindmap" = import.meta.env.VITE_TAGLINE_VARIANT === "mindmap" ? "mindmap" : "living";

export const FIRST_RUN_STEP_IDS = ["first-map", "second-source", "review"] as const;
