import type { QueryClient } from "@tanstack/react-query";
import { queryClient } from "../../app/queryClient";
import {
  noteGraphGeneration,
  noteRepoRefresh,
  noteRefsChanged,
  refsFreshThrough,
} from "./generation";

/** What changed in a repository (the scopes of a `repo-changed` event). */
export interface RepoChangeScope {
  worktree?: boolean;
  refs?: boolean;
  config?: boolean;
  /** Graph generation after the change; absent means "drop every graph page". */
  graphGeneration?: number;
  /** The change's generation (from `repo-changed`); absent for other refreshes. */
  generation?: number;
}

/**
 * The one entry point for refreshing a repository's cached data after it changed
 * (closing a tab uses `forgetRepo`, which drops everything instead):
 * - every change: working-copy status, diffs and open conflicts (`['status', repoId]`,
 *   `['worktreeDiff', repoId, …]`, `['conflict', repoId, …]`);
 * - refs or config: also the refs (`['refs', repoId]`), the branch divergence
 *   (`['divergence', repoId]`), the operation state (`['operationState', repoId]`) and
 *   the mergetool configuration (`['mergetoolConfig', repoId]`), these two even when the
 *   refs themselves are skipped, and graph pages of a generation
 *   older than the newest seen are removed. Pages are keyed
 *   `['graph', repoId, graphGeneration, page]`, so the graph refetches under the new key.
 *
 * Worktree-only changes never touch graph queries; an out-of-order event older than the
 * pages already loaded removes nothing. A refs change whose `generation` the cached refs
 * are already fresh through (a write read them right after it returned, see
 * `useTabWrite`) leaves them as they are.
 *
 * A change with a `generation` is recorded with a promise of its refetches settling, for
 * `whenRepoRefreshed` (a dialog gives focus back once the write's result shows).
 */
export function invalidateRepo(
  repoId: string,
  scope: RepoChangeScope,
  client: QueryClient = queryClient,
): void {
  const graphChanged = scope.refs === true || scope.config === true;
  const refetches: Promise<void>[] = [];
  if (graphChanged) {
    if (scope.graphGeneration === undefined) {
      client.removeQueries({ queryKey: ["graph", repoId] });
    } else {
      const current = noteGraphGeneration(repoId, scope.graphGeneration);
      client.removeQueries({
        queryKey: ["graph", repoId],
        predicate: (q) => typeof q.queryKey[2] === "number" && q.queryKey[2] < current,
      });
    }
    const covered = scope.generation !== undefined && scope.generation <= refsFreshThrough(repoId);
    if (scope.generation !== undefined) noteRefsChanged(repoId, scope.generation);
    if (!covered) refetches.push(client.invalidateQueries({ queryKey: ["refs", repoId] }));
    refetches.push(client.invalidateQueries({ queryKey: ["divergence", repoId] }));
    refetches.push(client.invalidateQueries({ queryKey: ["operationState", repoId] }));
    refetches.push(client.invalidateQueries({ queryKey: ["mergetoolConfig", repoId] }));
  }
  if (graphChanged || scope.worktree === true) {
    refetches.push(client.invalidateQueries({ queryKey: ["status", repoId] }));
    refetches.push(client.invalidateQueries({ queryKey: ["worktreeDiff", repoId] }));
    refetches.push(client.invalidateQueries({ queryKey: ["conflict", repoId] }));
  }
  if (scope.generation !== undefined) {
    noteRepoRefresh(repoId, scope.generation, Promise.allSettled(refetches));
  }
}
