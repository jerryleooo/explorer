import { useNavigate } from "react-router";
import { useMessages } from "../messages";
import { useStore } from "../store";
import { inputPath } from "./arrival";

/** Shown instead of jumping when a result arrives while the reader is busy. */
export function ArrivalBanner({ onOpen }: { onOpen?: (path: string) => void }) {
  const { arrival, setArrival } = useStore();
  const navigate = useNavigate();
  const m = useMessages();
  if (!arrival) return null;
  return (
    <span className="arrival" role="status">
      <span className="truncate">{m.resultReady(arrival.sourceName)}</span>
      <button
        type="button"
        className="btn small primary"
        onClick={() => {
          setArrival(null);
          (onOpen ?? navigate)(inputPath(arrival.id));
        }}
      >
        {m.focusOnChanges}
      </button>
      <button type="button" className="btn small ghost" aria-label={m.dismissResult} onClick={() => setArrival(null)}>×</button>
    </span>
  );
}
