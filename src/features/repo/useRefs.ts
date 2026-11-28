import { useQuery } from "@tanstack/react-query";
import { toIpcError } from "../../ipc/errors";
import { getRefs } from "../../ipc/repo";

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
