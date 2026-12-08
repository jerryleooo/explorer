import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import type { ExplorationSession, Graph, Proposal, Source } from "../src/domain/types";
import { api } from "./api";

interface Store {
  graph: Graph | null;
  proposals: Proposal[];
  sources: Source[];
  aiExtraction: boolean;
  refresh: () => Promise<void>;
  session: ExplorationSession | null;
  sessionChanges: number;
  notice: string | null;
  setNotice: (message: string | null) => void;
  /** Runs a mutation, then reloads the graph. Errors surface as a notice and resolve to undefined. */
  mutate: <T>(fn: () => Promise<T>) => Promise<T | undefined>;
  /** Persists spatial layout coordinates without creating knowledge revisions or full-graph reload flicker. */
  persistLayout: (updates: Array<{ id: string; x: number; y: number }>, respectPins?: boolean) => Promise<void>;
}

const StoreContext = createContext<Store | null>(null);

export function StoreProvider({ children }: { children: ReactNode }) {
  const [graph, setGraph] = useState<Graph | null>(null);
  const [proposals, setProposals] = useState<Proposal[]>([]);
  const [sources, setSources] = useState<Source[]>([]);
  const [aiExtraction, setAiExtraction] = useState(false);
  const [session, setSession] = useState<ExplorationSession | null>(null);
  const [sessionChanges, setSessionChanges] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    const [g, s, p, srcs] = await Promise.all([api.graph(), api.activeSession(), api.proposals(), api.sources()]);
    setGraph(g);
    setProposals(p);
    setSources(srcs);
    setSession(s);
    setSessionChanges(s ? (await api.events({ sessionId: s.id })).length : 0);
  }, []);

  useEffect(() => {
    refresh().catch((e: Error) => setNotice(`Could not load graph: ${e.message}`));
    api.capabilities().then((c) => setAiExtraction(c.aiExtraction), () => undefined);
  }, [refresh]);

  const mutate = useCallback(
    async <T,>(fn: () => Promise<T>) => {
      try {
        const result = await fn();
        await refresh();
        return result;
      } catch (e) {
        setNotice((e as Error).message);
        return undefined;
      }
    },
    [refresh],
  );

  const persistLayout = useCallback(
    async (updates: Array<{ id: string; x: number; y: number }>, respectPins = true) => {
      if (updates.length === 0) return;
      const byId = new Map(updates.map((u) => [u.id, u]));
      setGraph((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          nodes: prev.nodes.map((n) => {
            const u = byId.get(n.id);
            if (!u || (respectPins && n.pinned)) return n;
            return { ...n, x: u.x, y: u.y };
          }),
        };
      });
      try {
        await api.updateLayout({ updates, respectPins });
      } catch (e) {
        setNotice(`Could not persist layout: ${(e as Error).message}`);
      }
    },
    [],
  );

  const value = useMemo(
    () => ({ graph, proposals, sources, aiExtraction, refresh, session, sessionChanges, notice, setNotice, mutate, persistLayout }),
    [graph, proposals, sources, aiExtraction, refresh, session, sessionChanges, notice, mutate, persistLayout],
  );
  return <StoreContext.Provider value={value}>{children}</StoreContext.Provider>;
}

export function useStore(): Store {
  const store = useContext(StoreContext);
  if (!store) throw new Error("useStore must be used inside StoreProvider");
  return store;
}
