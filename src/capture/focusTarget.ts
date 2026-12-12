/**
 * Where `Landing`'s `focus: "agent-code"` request lands (#95 E6): the code box when it exists, otherwise **Upload a capture file**,
 * otherwise nothing. It never throws, so a server with agent capture switched off still opens a useful place.
 */
export type FocusTarget = "agent-code" | "capture-upload";

export function pickFocusTarget(present: { agentCode: boolean; captureUpload: boolean }): FocusTarget | null {
  if (present.agentCode) return "agent-code";
  if (present.captureUpload) return "capture-upload";
  return null;
}
