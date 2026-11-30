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

/** The pages on screen: always all from one graph generation (one lane layout). */
interface ShownPages {
  generation: number;
  pages: ReadonlyMap<number, GraphPage>;
}

/**
 * What each mounted graph showed on its last render, by repoId. Kept on screen, whole,
 * while a new generation's pages load (the old pages may already be gone from the cache).
 */
const shownPages = new Map<string, ShownPages>();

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
  /**
   * Graph generation of the rows on screen. Every row comes from this one generation:
   * while a newer one loads, the previous rows stay until all its pages have arrived.
   */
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
 * observed pages refetch. Until every observed page of the new generation has arrived
 * (or failed), the previous generation's rows, total and lane count stay on screen as
 * one set, then everything switches at once: two lane layouts are never mixed, and the
 * graph keeps its scroll position instead of flashing a skeleton. A response from a
 * newer generation than its key raises the current generation and is stored under the
 * new key, so it is not fetched twice. A page older than the current generation is
 * refetched (once).
 */
export function useGraphRows(repoId: string | null): GraphRows {
  const client = useQueryClient();
  const generation = useRepoGeneration(repoId);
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

  const previous = repoId === null ? undefined : shownPages.get(repoId);
  // While a new generation loads, the page 0 on screen still knows the size.
  const meta =
    client.getQueryData<GraphPage>(graphPageKey(repoId, generation, 0)) ?? previous?.pages.get(0);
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
      enabled: repoId !== null,
      gcTime: PAGE_GC_MS,
      // Pages are large and immutable once fetched: skip the deep structural compare.
      structuralSharing: false,
    })),
  });

  const fresh = new Map<number, GraphPage>();
  let freshError: IpcError | null = null;
  let freshKey = "";
  /** Every observed page of this generation has arrived or failed. */
  let settled = true;
  const stale: number[] = [];
  results.forEach((r, i) => {
    const page = observedPages[i];
    if (r.error && !freshError) freshError = toIpcError(r.error);
    if (!r.data) {
      if (!r.error) settled = false;
      return;
    }
    if (r.data.graphGeneration < generation) {
      // Built for an older graph: refetched once; it only counts once that is done.
      // A failed refetch settles it as failed, like a first fetch that failed: the error
      // shows and the page stays a skeleton, never filled with the older rows.
      if (r.error && !r.isFetching) return;
      const updates = client.getQueryState(graphPageKey(repoId, generation, page))?.dataUpdateCount;
      const retried = (updates ?? 0) >= 2;
      if (!retried && !r.isFetching) stale.push(page);
      if (!retried || r.isFetching) {
        settled = false;
        return;
      }
    }
    fresh.set(page, r.data);
    freshKey += `${page}@${r.dataUpdatedAt},`;
  });
  const staleKey = stale.join(",");

  const holding = previous !== undefined && previous.generation < generation && !settled;
  const shownKey = holding ? `hold:${previous.generation}` : `${generation}:${freshKey}`;
  // Stable per shown set: consumers redraw/re-render only when data actually arrives.
  const shown = useMemo<ShownPages>(
    () => (holding ? previous : { generation, pages: fresh }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [repoId, shownKey],
  );
  const error = holding ? null : freshError;

  useEffect(() => {
    if (repoId !== null) shownPages.set(repoId, shown);
  }, [repoId, shown]);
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
      void client.refetchQueries({
        queryKey: graphPageKey(repoId, generation, page),
        exact: true,
      });
    }
  }, [staleKey, generation, repoId, client]);

  /** A cached page outside the shown set, only if it was built for the shown generation. */
  const sameGeneration = useCallback(
    (page: GraphPage | undefined) =>
      page !== undefined && page.graphGeneration === shown.generation ? page : undefined,
    [shown],
  );

  const getRow = useCallback(
    (index: number) => {
      if (index < 0) return undefined;
      const page = Math.floor(index / GRAPH_PAGE_SIZE);
      const rows =
        shown.pages.get(page)?.rows ??
        sameGeneration(client.getQueryData<GraphPage>(graphPageKey(repoId, shown.generation, page)))
          ?.rows;
      return rows?.[index - page * GRAPH_PAGE_SIZE];
    },
    [shown, sameGeneration, client, repoId],
  );

  const findIndex = useCallback(
    (commitId: string) => {
      const cached = client
        .getQueriesData<GraphPage>({ queryKey: ["graph", repoId, shown.generation] })
        .map(([, page]) => sameGeneration(page));
      for (const page of [...shown.pages.values(), ...cached]) {
        const hit = page && indexOfPage(page).get(commitId);
        if (hit !== undefined) return hit;
      }
      return undefined;
    },
    [shown, sameGeneration, client, repoId],
  );

  const first = shown.pages.get(0);
  let status: GraphRows["status"] = "ready";
  if (repoId === null) status = "idle";
  else if (!holding && results[0].error) status = "error";
  else if (!first) status = "loading";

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
    generation: shown.generation,
    total: first?.total ?? 0,
    maxLanes: first?.maxLanes ?? 0,
    getRow,
    findIndex,
    setVisibleRange,
  };
}
