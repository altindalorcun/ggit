import { useQuery } from "@tanstack/react-query";
import type { StatusEntry } from "../../ipc/bindings/StatusEntry";
import { toIpcError } from "../../ipc/errors";
import { getStatus } from "../../ipc/repo";

/** Working-copy status query key; every `repo-changed` invalidates it (`invalidateRepo`). */
export const statusKey = (repoId: string | null) => ["status", repoId] as const;

/**
 * The working copy's status (staged, unstaged, untracked, conflicted), shared by the
 * graph's WIP row and the Changes panel. Refreshed by `repo-changed`, never polled.
 */
export function useStatus(repoId: string | null) {
  return useQuery({
    queryKey: statusKey(repoId),
    queryFn: async () => {
      try {
        return await getStatus(repoId ?? "");
      } catch (e) {
        throw toIpcError(e);
      }
    },
    enabled: repoId !== null,
  });
}

/** Paths to unstage for staged entries: a staged rename restores both of its sides. */
export function unstagePaths(entries: readonly StatusEntry[]): string[] {
  return entries.flatMap((entry) =>
    entry.kind === "renamed" && entry.oldPath ? [entry.path, entry.oldPath] : [entry.path],
  );
}
