import { useCallback, useEffect, useRef, useState } from "react";
import type { ConversationThreadView } from "../../src/conversation/types";
import { api } from "../api";
import { useStore } from "../store";

/** The thread as the server stores it. Reads never write; it polls only while a turn is processing. */
export function useConversation() {
  const { proposals, graph, setNotice } = useStore();
  const [thread, setThread] = useState<ConversationThreadView | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const alive = useRef(true);
  // Only the newest read may update the view: an older response must not undo a decision already shown.
  const latest = useRef(0);

  const reload = useCallback(async () => {
    const mine = ++latest.current;
    try {
      const next = await api.conversation();
      if (alive.current && mine === latest.current) {
        setThread(next);
        setLoadError(null);
      }
      return next;
    } catch (e) {
      if (alive.current && mine === latest.current) setLoadError((e as Error).message);
      return null;
    }
  }, []);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  // Reload on mount and whenever a review elsewhere (accept, discard, refresh) changed proposals or the graph.
  useEffect(() => {
    void reload();
  }, [reload, proposals, graph]);

  const processing = thread?.turns.some((t) => t.status === "processing") ?? false;
  useEffect(() => {
    if (!processing) return;
    const id = setInterval(() => void reload(), 2000);
    return () => clearInterval(id);
  }, [processing, reload]);

  return { thread, reload, loadError, setNotice };
}
