import { pickFocusTarget, type FocusTarget } from "../src/capture/focusTarget";

/** Focuses the first target that is on the page (#95 E6). Never throws. */
export function focusCaptureTarget(root: ParentNode = document): FocusTarget | null {
  const code = root.querySelector<HTMLElement>('[data-focus="agent-code"]');
  const upload = root.querySelector<HTMLElement>('[data-focus="capture-upload"]');
  const target = pickFocusTarget({ agentCode: code !== null, captureUpload: upload !== null });
  const el = target === "agent-code" ? code : target === "capture-upload" ? upload : null;
  el?.scrollIntoView({ block: "center" });
  el?.focus();
  return target;
}
