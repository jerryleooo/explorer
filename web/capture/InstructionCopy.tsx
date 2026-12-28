import { useId, useState } from "react";
import { canConnect, captureInstruction, type Harness } from "../../src/capture/prompt";
import { useMessages } from "../messages";
import { useStore } from "../store";

/** Copies an instruction and says so; a refused clipboard falls back to a read-only box the person can copy from. */
function useInstructionClipboard() {
  const m = useMessages();
  const { setNotice } = useStore();
  const [shown, setShown] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const copy = async (text: string) => {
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

  const fallback = (
    <>
      {error && <p role="alert" className="small">{error}</p>}
      {shown && <textarea readOnly rows={6} value={shown} aria-label={m.instructionToCopy} onFocus={(e) => e.currentTarget.select()} />}
    </>
  );
  return { copy, fallback };
}

/**
 * "What to bring" plus the copy buttons (#42 §8.1, #95 §16.4). The instruction carries this page's origin and the guide URL, never a
 * token or a code. A refused clipboard falls back to a read-only box the person can copy from.
 */
export function InstructionCopy({ harness, variants = ["url", "inline"], placeholder, primary = false }: { harness?: Harness; variants?: Array<"url" | "inline">; placeholder?: string; primary?: boolean }) {
  const m = useMessages();
  const [scope, setScope] = useState("");
  const { copy: copyText, fallback } = useInstructionClipboard();
  const copy = (variant: "url" | "inline") => copyText(captureInstruction({ origin: window.location.origin, scope, variant, harness }));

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
      {fallback}
    </>
  );
}

/**
 * "Keep this tool connected" (#110 slice C §8.3), a secondary action beside the one-shot instruction. It is offered only when the
 * server says both capture switches are on, and only for a tool that has a connect instruction. With no tool picked
 * (Capture → From an agent) it names the one tool it exists for.
 */
export function KeepConnected({ harness = "claude-code" }: { harness?: Harness }) {
  const m = useMessages();
  const { captureConnect } = useStore();
  const hintId = useId();
  const { copy, fallback } = useInstructionClipboard();
  if (!captureConnect || !canConnect(harness)) return null;
  return (
    <div className="keep-connected stack">
      <div className="row wrap">
        <button className="btn ghost small" type="button" aria-describedby={hintId} onClick={() => void copy(captureInstruction({ origin: window.location.origin, variant: "connect", harness }))}>
          {m.copyKeepConnected}
        </button>
        <span id={hintId} className="muted small">{m.keepConnectedHint}</span>
      </div>
      {fallback}
    </div>
  );
}
