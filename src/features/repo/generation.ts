import { create } from "zustand";

/**
 * Highest graph generation seen per repository, from `repo-changed` events, graph page
 * responses and `findCommitRow` results. Generations are monotonic and events can
 * arrive out of order, so this only ever rises (compare with `<`, never `≠`).
 */
const useGenerations = create<{ byRepo: Record<string, number> }>(() => ({ byRepo: {} }));

/** Current graph generation of `repoId` (0 before anything was seen). */
export function graphGenerationOf(repoId: string): number {
  return useGenerations.getState().byRepo[repoId] ?? 0;
}

/** Records a seen graph generation; returns the (possibly unchanged) current one. */
export function noteGraphGeneration(repoId: string, generation: number): number {
  const current = graphGenerationOf(repoId);
  if (generation <= current) return current;
  useGenerations.setState((s) => ({ byRepo: { ...s.byRepo, [repoId]: generation } }));
  return generation;
}

/** Forgets a closed repository: a reopened session may count from zero again. */
export function forgetGraphGeneration(repoId: string): void {
  const without = (map: Record<string, number>) => {
    if (!(repoId in map)) return map;
    const copy = { ...map };
    delete copy[repoId];
    return copy;
  };
  useGenerations.setState((s) => ({ byRepo: without(s.byRepo) }));
  useRefsGenerations.setState((s) => ({ seen: without(s.seen), fresh: without(s.fresh) }));
  forgetRefreshes(repoId);
}

/** Test helper: forgets every repository. */
export function resetRepoGenerations(): void {
  useGenerations.setState({ byRepo: {} });
  useRefsGenerations.setState({ seen: {}, fresh: {} });
  for (const repoId of [...latestRefresh.keys(), ...refreshWaiters.keys()]) forgetRefreshes(repoId);
}

/** The current graph generation of `repoId`, re-rendering when it rises. */
export function useRepoGeneration(repoId: string | null): number {
  return useGenerations((s) => (repoId === null ? 0 : (s.byRepo[repoId] ?? 0)));
}

/**
 * Per repository: the highest `generation` of a refs `repo-changed` handled (its refs
 * refresh has started), and the generation the cached refs are already known to be
 * fresh through (read after a write of that generation returned). Both only rise.
 */
const useRefsGenerations = create<{
  seen: Record<string, number>;
  fresh: Record<string, number>;
}>(() => ({ seen: {}, fresh: {} }));

const raise = (map: Record<string, number>, repoId: string, generation: number) =>
  (map[repoId] ?? 0) >= generation ? map : { ...map, [repoId]: generation };

/** A refs `repo-changed` of `generation` was handled. */
export function noteRefsChanged(repoId: string, generation: number): void {
  useRefsGenerations.setState((s) => ({ seen: raise(s.seen, repoId, generation) }));
}

/** The highest generation of a refs `repo-changed` handled (0: none yet). */
export function refsChangedThrough(repoId: string): number {
  return useRefsGenerations.getState().seen[repoId] ?? 0;
}

/** The cached refs were read after a write of `generation` returned. */
export function markRefsFresh(repoId: string, generation: number): void {
  useRefsGenerations.setState((s) => ({ fresh: raise(s.fresh, repoId, generation) }));
}

/** The generation the cached refs are known fresh through (0: none). */
export function refsFreshThrough(repoId: string): number {
  return useRefsGenerations.getState().fresh[repoId] ?? 0;
}

/**
 * Longest a write waits for its `repo-changed` refresh (`whenRepoRefreshed`) before it
 * gives up: the event normally arrives within milliseconds of the write.
 */
export const REFRESH_WAIT_MS = 2_000;

/** Per repository: the newest `repo-changed` handled, and when its refetches settle. */
const latestRefresh = new Map<string, { generation: number; settled: Promise<void> }>();

interface RefreshWaiter {
  generation: number;
  done(settled: Promise<void>): void;
}

const refreshWaiters = new Map<string, Set<RefreshWaiter>>();

function forgetRefreshes(repoId: string): void {
  latestRefresh.delete(repoId);
  for (const waiter of refreshWaiters.get(repoId) ?? []) waiter.done(Promise.resolve());
  refreshWaiters.delete(repoId);
}

/**
 * A `repo-changed` of `generation` was handled; `refetched` settles once the queries it
 * invalidated have refetched (see `invalidateRepo`).
 */
export function noteRepoRefresh(
  repoId: string,
  generation: number,
  refetched: Promise<unknown>,
): void {
  const settled = refetched.then(
    () => undefined,
    () => undefined,
  );
  const latest = latestRefresh.get(repoId);
  if (latest === undefined || latest.generation < generation) {
    latestRefresh.set(repoId, { generation, settled });
  }
  for (const waiter of refreshWaiters.get(repoId) ?? []) {
    if (waiter.generation <= generation) waiter.done(settled);
  }
}

/**
 * Settles once the `repo-changed` that follows a write of `generation` (or a newer one)
 * was handled and what it invalidated has refetched, so the UI shows the write's result;
 * or after `REFRESH_WAIT_MS` without one. Never rejects.
 */
export function whenRepoRefreshed(repoId: string, generation: number): Promise<void> {
  const latest = latestRefresh.get(repoId);
  if (latest !== undefined && latest.generation >= generation) return latest.settled;
  return new Promise((resolve) => {
    const waiters = refreshWaiters.get(repoId) ?? new Set<RefreshWaiter>();
    refreshWaiters.set(repoId, waiters);
    const waiter: RefreshWaiter = {
      generation,
      done: (settled) => {
        clearTimeout(timer);
        waiters.delete(waiter);
        if (waiters.size === 0 && refreshWaiters.get(repoId) === waiters) {
          refreshWaiters.delete(repoId);
        }
        void settled.then(resolve);
      },
    };
    const timer = setTimeout(() => waiter.done(Promise.resolve()), REFRESH_WAIT_MS);
    waiters.add(waiter);
  });
}
