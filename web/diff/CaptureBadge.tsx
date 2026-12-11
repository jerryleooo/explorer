/** Marks a draft that came from an agent capture (#42). The client name is what the agent declared, unverified. */
export function CaptureBadge({ clientName }: { clientName: string | null }) {
  return (
    <span className="draft-badge capture-badge" data-testid="capture-badge" title="Uploaded by an agent. The client name is self-declared and not verified.">
      from agent capture{clientName ? ` · ${clientName}` : ""}
      <span className="sr-only"> (the client name is self-declared and not verified)</span>
    </span>
  );
}
