import { useQuery } from "@tanstack/react-query";
import { toIpcError } from "../../ipc/errors";
import { getConflict } from "../../ipc/repo";

/** One conflicted file's query key; every `repo-changed` invalidates it (`invalidateRepo`). */
export const conflictKey = (repoId: string | null, path: string) =>
  ["conflict", repoId, path] as const;

/** The query for one conflicted file, shared by `useConflict` and one-off reads. */
export const conflictQuery = (repoId: string | null, path: string) => ({
  queryKey: conflictKey(repoId, path),
  queryFn: async () => {
    try {
      return await getConflict(repoId ?? "", path);
    } catch (e) {
      throw toIpcError(e);
    }
  },
});

/**
 * One conflicted file: its kind, stages, working-tree blob id and text (regions, or why
 * there is none). Refreshed with the working copy, never polled.
 */
export function useConflict(repoId: string | null, path: string) {
  return useQuery({ ...conflictQuery(repoId, path), enabled: repoId !== null });
}
