import { useState } from "react";
import { captureInstruction, type Harness } from "../../src/capture/prompt";
import { useMessages } from "../messages";
import { useStore } from "../store";

/**
 * "What to bring" plus the copy buttons (#42 §8.1, #95 §16.4). The instruction carries this page's origin and the guide URL, never a
 * token or a code. A refused clipboard falls back to a read-only box the person can copy from.
 */
export function InstructionCopy({ harness, variants = ["url", "inline"], placeholder, primary = false }: { harness?: Harness; variants?: Array<"url" | "inline">; placeholder?: string; primary?: boolean }) {
  const m = useMessages();
  const { setNotice } = useStore();
  const [scope, setScope] = useState("");
  const [shown, setShown] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const copy = async (variant: "url" | "inline") => {
    const text = captureInstruction({ origin: window.location.origin, scope, variant, harness });
    try {
      await navigator.clipboard.writeText(text);
      setError(null);
      setShown(null);
      setNotice(m.instructionCopied);
    } catch {
      setError(m.copyFailed);
      setShown(text);
    }
  };

  return (
    <>
      <input value={scope} onChange={(e) => setScope(e.target.value)} maxLength={300} placeholder={placeholder ?? m.focusPlaceholder} aria-label={m.focusLabel} />
      <div className="row wrap">
        {variants.includes("url") && (
          <button className={primary || variants.length === 1 ? "btn primary small" : "btn small"} type="button" onClick={() => void copy("url")}>
            {m.copyInstruction}
          </button>
        )}
        {variants.includes("inline") && (
          <button
            className={variants.includes("url") ? "btn ghost small" : "btn primary small"}
            type="button"
            onClick={() => void copy("inline")}
            title={m.copyInstructionNoWebTitle}
          >
            {variants.includes("url") ? m.copyInstructionNoWeb : m.copyInstruction}
          </button>
        )}
      </div>
      {error && <p role="alert" className="small">{error}</p>}
      {shown && <textarea readOnly rows={6} value={shown} aria-label={m.instructionToCopy} onFocus={(e) => e.currentTarget.select()} />}
    </>
  );
}
