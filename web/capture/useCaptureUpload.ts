import { useCallback, useEffect, useState } from "react";
import type { CaptureView } from "../../src/capture/types";
import { ApiError, api } from "../api";
import { getMessages } from "../messages";
import { useStore } from "../store";

export interface SecretFinding {
  path: string;
  kind: string;
}

export interface PendingSecret {
  text: string;
  type: "application/json" | "text/markdown";
  findings: SecretFinding[];
}

/**
 * Manual capture upload and the capture list, shared by the Capture panel and the first-memory card (#95 §16.8). The secret screen
 * still stops a file that looks like a credential: it is stored only after the person chooses to send it anyway.
 */
export function useCaptureUpload() {
  const { setNotice } = useStore();
  const [captures, setCaptures] = useState<CaptureView[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<PendingSecret | null>(null);

  const load = useCallback(async () => {
    try {
      setCaptures((await api.captures()).captures);
    } catch {
      setCaptures([]);
    }
  }, []);
  useEffect(() => void load(), [load]);

  // Processing is deterministic and quick, but the upload response does not wait for it: follow a capture until it settles.
  const settling = captures?.some((c) => c.status === "processing" || (c.status === "received" && Date.now() - Date.parse(c.createdAt) < 60_000)) ?? false;
  useEffect(() => {
    if (!settling) return;
    const timer = setInterval(() => void load(), 1500);
    return () => clearInterval(timer);
  }, [settling, load]);

  const send = async (text: string, type: PendingSecret["type"], allow?: string[]) => {
    setBusy(true);
    try {
      const { capture } = await api.uploadCapture(text, type, allow);
      setPending(null);
      setNotice(getMessages().capReceivedNotice(capture.title));
      await load();
    } catch (e) {
      if (e instanceof ApiError && e.code === "POSSIBLE_SECRET") {
        setPending({ text, type, findings: (e.details.details as SecretFinding[] | undefined) ?? [] });
      } else {
        const details = e instanceof ApiError ? (e.details.details as Array<{ path: string; reason?: string }> | undefined) : undefined;
        const where = details?.length ? ` (${details.slice(0, 3).map((d) => `${d.path}: ${d.reason ?? ""}`).join("; ")})` : "";
        setNotice(getMessages().capNotSent((e as Error).message, where));
      }
    } finally {
      setBusy(false);
    }
  };

  const onFile = async (file: File | undefined) => {
    if (!file) return;
    const type = /\.(md|markdown)$/i.test(file.name) ? "text/markdown" : "application/json";
    await send(await file.text(), type);
  };

  /** The file input is made on demand, so the import area keeps its one file input (the batch import's). */
  const chooseFile = () => {
    const picker = document.createElement("input");
    picker.type = "file";
    picker.accept = ".json,.md,.markdown";
    picker.onchange = () => void onFile(picker.files?.[0]);
    picker.click();
  };

  const act = async (run: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await run();
      await load();
    } catch (e) {
      setNotice((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return { captures, busy, pending, setPending, send, chooseFile, act, load };
}
