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
  useGenerations.setState((s) => {
    if (!(repoId in s.byRepo)) return s;
    const byRepo = { ...s.byRepo };
    delete byRepo[repoId];
    return { byRepo };
  });
}

/** Test helper: forgets every repository. */
export function resetRepoGenerations(): void {
  useGenerations.setState({ byRepo: {} });
}

/** The current graph generation of `repoId`, re-rendering when it rises. */
export function useRepoGeneration(repoId: string | null): number {
  return useGenerations((s) => (repoId === null ? 0 : (s.byRepo[repoId] ?? 0)));
}
