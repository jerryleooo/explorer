import { useMessages } from "../messages";

/** Marks a draft that came from an agent capture (#42). The client name is what the agent declared, unverified. */
export function CaptureBadge({ clientName }: { clientName: string | null }) {
  const m = useMessages();
  return (
    <span className="draft-badge capture-badge" data-testid="capture-badge" title={m.captureBadgeTitle}>
      {m.fromAgentCapture2(clientName)}
      <span className="sr-only"> {m.captureBadgeSr}</span>
    </span>
  );
}
