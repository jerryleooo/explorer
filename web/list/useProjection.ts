import { useCallback, useEffect, useRef, useState } from "react";
import type { ProjectionEntity, ProjectionResponse } from "../../src/projection/contract";
import { api } from "../api";

export type Params = Record<string, string | number | undefined>;

export interface Read {
  data: ProjectionResponse | null;
  error: string | null;
  loading: boolean;
}

/** One projection read, repeated when its parameters or `version` change. Older answers are dropped. */
export function useRead(workspaceId: string | null, params: Params | null, version: number): Read {
  const [state, setState] = useState<Read>({ data: null, error: null, loading: false });
  const key = JSON.stringify([workspaceId, params, version]);
  useEffect(() => {
    if (!workspaceId || !params) {
      setState({ data: null, error: null, loading: false });
      return;
    }
    const controller = new AbortController();
    setState((s) => ({ ...s, loading: true }));
    api.projection(workspaceId, params, controller.signal).then(
      (data) => setState({ data, error: null, loading: false }),
      (e: Error) => {
        if (controller.signal.aborted) return;
        setState((s) => ({ data: s.data, error: e.message, loading: false }));
      },
    );
    return () => controller.abort();
    // `key` stands for every input above.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return state;
}

export interface Paged<T> {
  items: T[];
  next: string | null;
  loading: boolean;
  error: string | null;
}

const empty = <T,>(): Paged<T> => ({ items: [], next: null, loading: true, error: null });

/**
 * Pages of several keyed lists (group members, change pages…): each key loads its first page on demand and
 * appends later pages when asked. Everything resets when `scopeKey` changes.
 */
export function usePagedLists<T>(
  workspaceId: string | null,
  scopeKey: string,
  wanted: readonly string[],
  fetchPage: (key: string, cursor: string | undefined, signal: AbortSignal) => Promise<{ items: T[]; next: string | null }>,
): { lists: Map<string, Paged<T>>; more: (key: string) => void } {
  const [lists, setLists] = useState<Map<string, Paged<T>>>(new Map());
  const epoch = useRef(0);
  const inflight = useRef(new Set<string>());
  const fetcher = useRef(fetchPage);
  fetcher.current = fetchPage;
  const current = useRef(lists);
  current.current = lists;

  useEffect(() => {
    epoch.current++;
    inflight.current.clear();
    setLists(new Map());
  }, [scopeKey, workspaceId]);

  const load = useCallback((key: string, cursor?: string) => {
    const mine = epoch.current;
    const flight = `${key}|${cursor ?? ""}`;
    if (inflight.current.has(flight)) return;
    inflight.current.add(flight);
    setLists((m) => new Map(m).set(key, { ...(m.get(key) ?? empty<T>()), loading: true, error: null }));
    fetcher.current(key, cursor, new AbortController().signal).then(
      (page) => {
        inflight.current.delete(flight);
        if (mine !== epoch.current) return;
        setLists((m) => {
          const old = cursor ? (m.get(key)?.items ?? []) : [];
          return new Map(m).set(key, { items: [...old, ...page.items], next: page.next, loading: false, error: null });
        });
      },
      (e: Error) => {
        inflight.current.delete(flight);
        if (mine !== epoch.current) return;
        setLists((m) => new Map(m).set(key, { ...(m.get(key) ?? empty<T>()), loading: false, error: e.message }));
      },
    );
  }, []);

  const wantedKey = wanted.join("\u0000");
  useEffect(() => {
    if (!workspaceId) return;
    for (const key of wanted) {
      const have = current.current.get(key);
      if (!have && !inflight.current.has(`${key}|`)) load(key);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wantedKey, lists, workspaceId, load]);

  const more = useCallback(
    (key: string) => {
      const have = current.current.get(key);
      if (have?.next && !have.loading) load(key, have.next);
    },
    [load],
  );
  return { lists, more };
}

export type EntityPage = { items: ProjectionEntity[]; next: string | null };
