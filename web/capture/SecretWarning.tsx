import { useMessages } from "../messages";
import type { PendingSecret } from "./useCaptureUpload";

/** Shown when the secret screen stopped an upload. Nothing was stored; sending anyway is an explicit second choice. */
export function SecretWarning({ pending, busy, onCancel, onSendAnyway }: { pending: PendingSecret; busy: boolean; onCancel: () => void; onSendAnyway: () => void }) {
  const m = useMessages();
  return (
    <div role="alert" className="stack">
      <p>
        <strong>{m.mayContainSecret}</strong> {m.nothingStoredFound}
      </p>
      <ul className="plain">
        {pending.findings.map((f) => (
          <li key={`${f.path}|${f.kind}`}><code>{f.path}</code> · {f.kind}</li>
        ))}
      </ul>
      <div className="row">
        <button className="btn ghost small" type="button" onClick={onCancel}>{m.cancel}</button>
        <button className="btn small" type="button" disabled={busy} onClick={onSendAnyway}>{m.sendAnyway}</button>
      </div>
    </div>
  );
}
