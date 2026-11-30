import { useQueries, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { GraphPage } from "../../ipc/bindings/GraphPage";
import type { GraphPageRow } from "../../ipc/bindings/GraphPageRow";
import { toIpcError } from "../../ipc/errors";
import type { IpcError } from "../../ipc/errors";
import { getGraphPage } from "../../ipc/repo";
import { noteGraphGeneration, useRepoGeneration } from "../repo/generation";

export const GRAPH_PAGE_SIZE = 500;
/** Coalesces fast scrolling (e.g. dragging the scrollbar) into one set of page fetches... */
const RANGE_DEBOUNCE_MS = 60;
/** ...but a long, continuous scroll still loads pages on the way. */
const RANGE_MAX_WAIT_MS = 150;

/**
 * Pages out of the observed range are dropped from the cache this long after they leave
 * it, so a long scroll through a large history doesn't retain every page.
 */
const PAGE_GC_MS = 45_000;

/**
 * Pages each mounted graph showed on its last render, by repoId: placeholders while a
 * new generation's pages load (old pages may already be removed from the cache).
 */
const shownPages = new Map<string, Map<number, GraphPage>>();

/** commit id -> row index, built once per cached page on first lookup. */
const pageIndexes = new WeakMap<GraphPage, Map<string, number>>();

function indexOfPage(page: GraphPage): Map<string, number> {
  let index = pageIndexes.get(page);
  if (!index) {
    index = new Map(page.rows.map((r) => [r.commit.id, r.index]));
    pageIndexes.set(page, index);
  }
  return index;
}

/** Graph pages are keyed by the graph generation they belong to (see `invalidateRepo`). */
export const graphPageKey = (repoId: string | null, generation: number, page: number) =>
  ["graph", repoId, generation, page] as const;

export interface GraphRows {
  /** `idle` while the tab's repository is still being restored (no repoId yet). */
  status: "idle" | "loading" | "error" | "ready";
  /** First failure among the pages in use. */
  error: IpcError | null;
  /** Graph generation the rows are keyed by (placeholders may still be older). */
  generation: number;
  total: number;
  maxLanes: number;
  getRow(index: number): GraphPageRow | undefined;
  /** Index of `commitId` among the pages loaded so far. */
  findIndex(commitId: string): number | undefined;
  /** Reports the visible row range; pages for it ± 1 are fetched (debounced). */
  setVisibleRange(start: number, end: number): void;
  /** Refetches the observed pages that failed. */
  retry(): void;
}

function pageRange(start: number, end: number): [number, number] {
  return [
    Math.max(0, Math.floor(start / GRAPH_PAGE_SIZE) - 1),
    Math.floor(end / GRAPH_PAGE_SIZE) + 1,
  ];
}

/**
 * Lazily paged graph rows for one repository (TanStack Query, key
 * `['graph', repoId, graphGeneration, pageIndex]`). Page 0 stays observed for the
 * totals; other pages are observed while they are within one page of the viewport,
 * and stay in the cache for a quick return.
 *
 * When the graph generation rises (refs or config changed), the keys change and the
 * observed pages refetch; until they arrive, the rows on screen stay as placeholders
 * so the graph keeps its scroll position instead of flashing a skeleton. A response
 * from a newer generation than its key raises the current generation and is stored
 * under the new key, so it is not fetched twice. A page older than the current
 * generation is refetched (once).
 */
export function useGraphRows(repoId: string | null): GraphRows {
  const client = useQueryClient();
  const generation = useRepoGeneration(repoId);
  /** `generation:page` pairs already refetched for being stale; never twice. */
  const refetchedStale = useRef(new Set<string>());
  const [range, setRange] = useState<[number, number]>(() => pageRange(0, 0));
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const pendingSince = useRef<number | null>(null);

  useEffect(() => () => clearTimeout(timer.current), []);

  const setVisibleRange = useCallback((start: number, end: number) => {
    const [first, last] = pageRange(start, end);
    const apply = () => {
      pendingSince.current = null;
      setRange((prev) => (prev[0] === first && prev[1] === last ? prev : [first, last]));
    };
    clearTimeout(timer.current);
    const now = Date.now();
    pendingSince.current ??= now;
    const waited = now - pendingSince.current;
    timer.current = setTimeout(
      apply,
      Math.max(0, Math.min(RANGE_DEBOUNCE_MS, RANGE_MAX_WAIT_MS - waited)),
    );
  }, []);

  // While a new generation loads, the page 0 on screen still knows the size.
  const meta =
    client.getQueryData<GraphPage>(graphPageKey(repoId, generation, 0)) ??
    (repoId === null ? undefined : shownPages.get(repoId)?.get(0));
  const lastPage =
    meta === undefined ? range[1] : Math.max(0, Math.ceil(meta.total / GRAPH_PAGE_SIZE) - 1);
  const observedPages = useMemo(() => {
    const out = [0];
    for (let p = Math.max(1, range[0]); p <= Math.min(range[1], lastPage); p++) out.push(p);
    return out;
  }, [range, lastPage]);

  const results = useQueries({
    queries: observedPages.map((page) => ({
      queryKey: graphPageKey(repoId, generation, page),
      queryFn: async () => {
        let data: GraphPage;
        try {
          data = await getGraphPage(repoId ?? "", page * GRAPH_PAGE_SIZE, GRAPH_PAGE_SIZE);
        } catch (e) {
          throw toIpcError(e);
        }
        if (repoId !== null && data.graphGeneration > generation) {
          // Newer than this key: file it under its own generation before switching to it.
          client.setQueryData(graphPageKey(repoId, data.graphGeneration, page), data);
          noteGraphGeneration(repoId, data.graphGeneration);
        }
        return data;
      },
      placeholderData: () => (repoId === null ? undefined : shownPages.get(repoId)?.get(page)),
      enabled: repoId !== null,
      gcTime: PAGE_GC_MS,
      // Pages are large and immutable once fetched: skip the deep structural compare.
      structuralSharing: false,
    })),
  });

  const first = results[0];
  const pages = new Map<number, GraphPageRow[]>();
  let error: IpcError | null = null;
  let pagesKey = "";
  const shownNow = new Map<number, GraphPage>();
  const stale: number[] = [];
  results.forEach((r, i) => {
    const page = observedPages[i];
    if (r.data) {
      pages.set(page, r.data.rows);
      shownNow.set(page, r.data);
      pagesKey += `${page}@${r.dataUpdatedAt}${r.isPlaceholderData ? "p" : ""},`;
      if (!r.isPlaceholderData && !r.isFetching && r.data.graphGeneration < generation) {
        stale.push(page);
      }
    }
    if (r.error && !error) error = toIpcError(r.error);
  });
  const staleKey = stale.join(",");

  useEffect(() => {
    if (repoId !== null) shownPages.set(repoId, shownNow);
  });
  useEffect(() => {
    if (repoId === null) return;
    return () => {
      shownPages.delete(repoId);
    };
  }, [repoId]);

  // Once the observers have moved to a newer generation's keys, drop the older pages.
  useEffect(() => {
    if (repoId === null) return;
    client.removeQueries({
      queryKey: ["graph", repoId],
      predicate: (q) =>
        typeof q.queryKey[2] === "number" &&
        q.queryKey[2] < generation &&
        q.getObserversCount() === 0,
    });
  }, [client, repoId, generation]);

  // A page built for an older generation than the newest seen: refetch it, once.
  useEffect(() => {
    if (staleKey === "" || repoId === null) return;
    for (const page of staleKey.split(",").map(Number)) {
      const id = `${generation}:${page}`;
      if (refetchedStale.current.has(id)) continue;
      refetchedStale.current.add(id);
      void client.refetchQueries({
        queryKey: graphPageKey(repoId, generation, page),
        exact: true,
      });
    }
  }, [staleKey, generation, repoId, client]);

  // Stable per loaded-page set: consumers redraw/re-render only when data actually arrives.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const loaded = useMemo(() => pages, [repoId, generation, pagesKey]);

  const getRow = useCallback(
    (index: number) => {
      if (index < 0) return undefined;
      const page = Math.floor(index / GRAPH_PAGE_SIZE);
      const rows =
        loaded.get(page) ??
        client.getQueryData<GraphPage>(graphPageKey(repoId, generation, page))?.rows;
      return rows?.[index - page * GRAPH_PAGE_SIZE];
    },
    [loaded, client, repoId, generation],
  );

  const findIndex = useCallback(
    (commitId: string) => {
      const current = client.getQueriesData<GraphPage>({
        queryKey: ["graph", repoId, generation],
      });
      for (const [, page] of current) {
        const hit = page && indexOfPage(page).get(commitId);
        if (hit !== undefined) return hit;
      }
      return undefined;
    },
    [client, repoId, generation],
  );

  let status: GraphRows["status"] = "ready";
  if (repoId === null) status = "idle";
  else if (first.error) status = "error";
  else if (!first.data) status = "loading";

  const retry = useCallback(() => {
    void client.refetchQueries({
      queryKey: ["graph", repoId, generation],
      predicate: (q) => q.state.status === "error",
    });
  }, [client, repoId, generation]);

  return {
    retry,
    status,
    error,
    generation,
    total: first.data?.total ?? 0,
    maxLanes: first.data?.maxLanes ?? 0,
    getRow,
    findIndex,
    setVisibleRange,
  };
}
