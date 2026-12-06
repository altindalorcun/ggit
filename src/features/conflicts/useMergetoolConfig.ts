import { useQuery } from "@tanstack/react-query";
import { toIpcError } from "../../ipc/errors";
import { getMergetoolConfig } from "../../ipc/repo";

/** The mergetool configuration's query key; invalidated with refs and config changes. */
export const mergetoolConfigKey = (repoId: string | null) => ["mergetoolConfig", repoId] as const;

/**
 * The external mergetool git would start for `repoId` (`merge.guitool`, else
 * `merge.tool`); `tool: null` when none is set.
 */
export function useMergetoolConfig(repoId: string | null) {
  return useQuery({
    queryKey: mergetoolConfigKey(repoId),
    queryFn: async () => {
      try {
        return await getMergetoolConfig(repoId ?? "");
      } catch (e) {
        throw toIpcError(e);
      }
    },
    enabled: repoId !== null,
  });
}
