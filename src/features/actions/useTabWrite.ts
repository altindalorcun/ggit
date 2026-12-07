import { useQueryClient } from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import type { RepoTab } from "../../app/store/tabs";
import type { ReturnFocus } from "../../design/primitives";
import type { OpPlanView } from "../../ipc/bindings/OpPlanView";
import type { IpcError } from "../../ipc/errors";
import { getRefs } from "../../ipc/repo";
import { toastCheckoutConflict } from "../branches/checkoutConflict";
import type { RefsSnapshot } from "../../ipc/bindings/RefsSnapshot";
import {
  toastMergeConflict,
  toastMergeResult,
  toastStashBlocked,
  toastStashConflict,
} from "../merge/outcome";
import { useSelection } from "../graph/selection";
import { markRefsFresh, refsChangedThrough } from "../repo/generation";
import { headCommitId, useRefs } from "../repo/useRefs";
import { useActionDialogs } from "./dialogs";
import { isExecuted, useGitAction } from "./useGitAction";

/**
 * The refs as of right after a write, read once and shared with the refresh `repo-changed`
 * asks for: when that event (generation `seen` or newer) was already handled, its refresh
 * is joined (or its result used); otherwise they are read now, put in the cache, and, with
 * the write's `generation`, the event that follows leaves them as they are. `null` when
 * they can't be read.
 */
export async function refsAfterWrite(
  client: QueryClient,
  repoId: string,
  seen: number,
  generation: number | null,
): Promise<RefsSnapshot | null> {
  const queryKey = ["refs", repoId];
  try {
    if (refsChangedThrough(repoId) >= seen) {
      return await client.fetchQuery({
        queryKey,
        queryFn: () => getRefs(repoId),
        staleTime: Infinity,
      });
    }
    const fresh = await getRefs(repoId);
    client.setQueryData(queryKey, fresh);
    if (generation !== null) markRefsFresh(repoId, generation);
    return fresh;
  } catch {
    return null;
  }
}

export interface TabWriteOptions {
  /** The write may move HEAD (a checkout): the graph selection follows it, see `useTabWrite`. */
  movesHead?: boolean;
  /** The write merges this branch (as shown): once git is done, a toast says how it ended. */
  mergeSource?: string;
  /** Where focus goes as the write's dialog closes (see `GitActionOptions.returnFocus`). */
  returnFocus?: ReturnFocus;
}

/**
 * Writes for one Repository Tab, through `useGitAction` (Command Preview, Risky dialog,
 * error toasts), plus what a tab adds:
 * - a refused checkout (`checkoutConflict`) toasts the files git named, with a "Stash
 *   changes" action that opens this tab's stash dialog;
 * - a merge that stopped on conflicts (`mergeConflict`) or a stash that applied with
 *   conflicts (`stashConflict`) is a state, not an error: a calm toast, and the merge banner
 *   once the refs refresh (see `merge/outcome.ts`); a stash git refused to apply over
 *   local changes (`stashBlocked`) names the files;
 * - a merge that git finished says whether it fast-forwarded, made a merge commit, or had
 *   nothing to do, judged against HEAD read fresh just before planning;
 * - when the selected commit is a stash the write removed (dropped or popped), the
 *   selection clears rather than lingering on a commit no ref holds;
 * - after a write that `movesHead`, the graph selection moves to the new HEAD commit, but
 *   only if HEAD's commit was selected when the write started and the user hasn't
 *   selected something else since.
 */
export function useTabWrite(tab: RepoTab) {
  const { t } = useTranslation();
  const { run, busy, pulling, mergetool, disabled } = useGitAction(tab.repoId);
  const refs = useRefs(tab.repoId).data;
  const openDialog = useActionDialogs((s) => s.open);

  const client = useQueryClient();

  function onError(error: IpcError): boolean {
    switch (error.kind) {
      case "checkoutConflict":
        toastCheckoutConflict(error, t, () => openDialog({ kind: "stash" }, tab.id));
        return true;
      case "mergeConflict":
        // Toasted once the refs are read after the run (see `write`).
        return true;
      case "stashConflict":
        toastStashConflict(t);
        return true;
      case "stashBlocked":
        toastStashBlocked(error, t);
        return true;
      default:
        return false;
    }
  }

  function write(
    makePlan: (repoId: string) => Promise<OpPlanView>,
    { movesHead = false, mergeSource, returnFocus }: TabWriteOptions = {},
  ): void {
    const repoId = tab.repoId;
    if (repoId === null) return;
    const selected = useSelection.getState().selectedByTab[tab.id] ?? null;
    const follow = movesHead && selected !== null && selected === headCommitId(refs?.head);
    const onStash =
      selected !== null && (refs?.stashes.some((s) => s.target === selected) ?? false);
    // A merge's outcome is judged against HEAD as git sees it, not the cached refs (HEAD
    // may have moved outside ggit). The plan pins HEAD, so it can't move before the run.
    let before = headCommitId(refs?.head);
    // Refs events up to here may predate the write; only a newer one refreshes after it.
    const baseline = refsChangedThrough(repoId);
    let conflicted = false;
    const plan =
      mergeSource === undefined
        ? () => makePlan(repoId)
        : async () => {
            try {
              before = headCommitId((await getRefs(repoId)).head);
            } catch {
              // Planning reports the problem, if there is one; the cached HEAD stands in.
            }
            return makePlan(repoId);
          };
    const handle = (e: IpcError) => {
      if (e.kind === "mergeConflict") conflicted = true;
      return onError(e);
    };
    void run(plan, { onError: handle, returnFocus }).then(async (outcome) => {
      if (conflicted) {
        // The conflicted state is reached as git returns; its event is newer than `baseline`.
        const fresh = await refsAfterWrite(client, repoId, baseline + 1, null);
        toastMergeConflict(fresh?.conflictedCount ?? null, t, fresh?.operation);
        return;
      }
      if (!isExecuted(outcome) || (!follow && !onStash && mergeSource === undefined)) return;
      // On failure the refs will refresh on their own; the selection stays where it was.
      const fresh = await refsAfterWrite(client, repoId, outcome.generation, outcome.generation);
      const head = fresh ? headCommitId(fresh.head) : null;
      if (mergeSource !== undefined) {
        void toastMergeResult({ repoId, source: mergeSource, before, after: head }, client, t);
      }
      const { selectedByTab, select } = useSelection.getState();
      if (selectedByTab[tab.id] !== selected) return;
      if (follow && head !== null) select(tab.id, head);
      else if (onStash && fresh && !fresh.stashes.some((s) => s.target === selected)) {
        select(tab.id, null);
      }
    });
  }

  return { write, busy, pulling, mergetool, disabled };
}
