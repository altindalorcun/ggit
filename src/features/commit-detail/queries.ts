import { useQuery } from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import type { DiffSide } from "../../ipc/bindings/DiffSide";
import { toIpcError } from "../../ipc/errors";
import { getCommitDetail, getFileDiff, getWorktreeDiff } from "../../ipc/repo";

const commitDetailKey = (repoId: string | null, commitId: string | null) =>
  ["commitDetail", repoId, commitId] as const;

async function loadCommitDetail(repoId: string | null, commitId: string | null) {
  try {
    return await getCommitDetail(repoId ?? "", commitId ?? "");
  } catch (e) {
    throw toIpcError(e);
  }
}

/** A commit's detail from the shared cache, fetched once if missing (amend's prefill). */
export function fetchCommitDetail(client: QueryClient, repoId: string, commitId: string) {
  return client.fetchQuery({
    queryKey: commitDetailKey(repoId, commitId),
    queryFn: () => loadCommitDetail(repoId, commitId),
  });
}

/** Selection changes are coalesced this long before a commit's detail is fetched. */
export const SELECTION_DEBOUNCE_MS = 100;

/** `value`, once it has held still for `ms` (0: at once). */
function useSettled<T>(value: T, ms: number): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    if (ms === 0) return;
    const timer = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return ms === 0 ? value : settled;
}

/**
 * Commit detail, cached per commit (commits are immutable). With `debounce`, a commit
 * already in the cache shows at once, but fetching waits until the selection has held
 * still for `SELECTION_DEBOUNCE_MS`: arrowing through the graph fetches only where it
 * stops.
 */
export function useCommitDetail(
  repoId: string | null,
  commitId: string | null,
  { debounce = false }: { debounce?: boolean } = {},
) {
  const settledId = useSettled(commitId, debounce ? SELECTION_DEBOUNCE_MS : 0);
  return useQuery({
    queryKey: commitDetailKey(repoId, commitId),
    queryFn: () => loadCommitDetail(repoId, commitId),
    enabled: repoId !== null && commitId !== null && commitId === settledId,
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

/**
 * One file's staged, unstaged or untracked diff. Keyed `['worktreeDiff', repoId, path,
 * side]`: every `repo-changed` invalidates it (see `invalidateRepo`).
 */
export function useWorktreeDiff(repoId: string | null, path: string, side: DiffSide) {
  return useQuery({
    queryKey: ["worktreeDiff", repoId, path, side],
    queryFn: async () => {
      try {
        return await getWorktreeDiff(repoId ?? "", path, side);
      } catch (e) {
        throw toIpcError(e);
      }
    },
    enabled: repoId !== null,
  });
}
