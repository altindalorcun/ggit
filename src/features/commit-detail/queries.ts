import { useQuery } from "@tanstack/react-query";
import { toIpcError } from "../../ipc/errors";
import { getCommitDetail, getFileDiff } from "../../ipc/repo";

/** Commit detail, cached per commit (commits are immutable). */
export function useCommitDetail(repoId: string | null, commitId: string | null) {
  return useQuery({
    queryKey: ["commitDetail", repoId, commitId],
    queryFn: async () => {
      try {
        return await getCommitDetail(repoId ?? "", commitId ?? "");
      } catch (e) {
        throw toIpcError(e);
      }
    },
    enabled: repoId !== null && commitId !== null,
  });
}

/** One file's diff within a commit. */
export function useFileDiff(repoId: string | null, commitId: string, path: string) {
  return useQuery({
    queryKey: ["fileDiff", repoId, commitId, path],
    queryFn: async () => {
      try {
        return await getFileDiff(repoId ?? "", commitId, path);
      } catch (e) {
        throw toIpcError(e);
      }
    },
    enabled: repoId !== null,
  });
}
