import { useQuery } from "@tanstack/react-query";
import { toIpcError } from "../../ipc/errors";
import { getOperationState } from "../../ipc/repo";

/** The operation state's query key; invalidated together with the refs (`invalidateRepo`). */
export const operationStateKey = (repoId: string | null) => ["operationState", repoId] as const;

/**
 * The operation that stopped on conflicts (merge, rebase, ...) and its two sides, for
 * labelling Ours and Theirs. Refreshed whenever the refs are, never polled.
 */
export function useOperationState(repoId: string | null) {
  return useQuery({
    queryKey: operationStateKey(repoId),
    queryFn: async () => {
      try {
        return await getOperationState(repoId ?? "");
      } catch (e) {
        throw toIpcError(e);
      }
    },
    enabled: repoId !== null,
  });
}
