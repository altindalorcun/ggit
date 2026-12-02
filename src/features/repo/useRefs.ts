import { useQuery } from "@tanstack/react-query";
import { toIpcError } from "../../ipc/errors";
import type { HeadState } from "../../ipc/bindings/HeadState";
import { getBranchDivergence, getRefs } from "../../ipc/repo";

/** The commit HEAD points at, or null (unborn HEAD, or not known yet). */
export function headCommitId(head: HeadState | undefined): string | null {
  if (head?.kind === "detached") return head.target;
  if (head?.kind === "branch") return head.target;
  return null;
}

/** The repository's refs, shared by the graph badges and the sidebar. Gated on `repoId`. */
export function useRefs(repoId: string | null) {
  return useQuery({
    queryKey: ["refs", repoId],
    queryFn: async () => {
      try {
        return await getRefs(repoId ?? "");
      } catch (e) {
        throw toIpcError(e);
      }
    },
    enabled: repoId !== null,
  });
}

/**
 * Ahead/behind of each local branch against its upstream, by branch name. A separate
 * read from `useRefs` (it can take seconds on far-apart branches), invalidated with the
 * refs; nothing waits for it.
 */
export function useDivergence(repoId: string | null) {
  return useQuery({
    queryKey: ["divergence", repoId],
    queryFn: async () => {
      try {
        const rows = await getBranchDivergence(repoId ?? "");
        return new Map(rows.map((row) => [row.name, row]));
      } catch (e) {
        throw toIpcError(e);
      }
    },
    enabled: repoId !== null,
  });
}
