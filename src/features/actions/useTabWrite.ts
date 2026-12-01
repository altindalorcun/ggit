import { useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import type { RepoTab } from "../../app/store/tabs";
import type { OpPlanView } from "../../ipc/bindings/OpPlanView";
import type { IpcError } from "../../ipc/errors";
import { getRefs } from "../../ipc/repo";
import { toastCheckoutConflict } from "../branches/checkoutConflict";
import { toastMergeConflict, toastMergeResult, toastStashConflict } from "../merge/outcome";
import { useSelection } from "../graph/selection";
import { headCommitId, useRefs } from "../repo/useRefs";
import { useActionDialogs } from "./dialogs";
import { isExecuted, useGitAction } from "./useGitAction";

export interface TabWriteOptions {
  /** The write may move HEAD (a checkout): the graph selection follows it, see `useTabWrite`. */
  movesHead?: boolean;
  /** The write merges this branch (as shown): once git is done, a toast says how it ended. */
  mergeSource?: string;
}

/**
 * Writes for one Repository Tab, through `useGitAction` (Command Preview, Risky dialog,
 * error toasts), plus what a tab adds:
 * - a refused checkout (`checkoutConflict`) toasts the files git named, with a "Stash
 *   changes" action that opens this tab's stash dialog;
 * - a merge that stopped on conflicts (`mergeConflict`) or a stash that applied with
 *   conflicts (`stashConflict`) is a state, not an error: a calm toast, and the merge banner
 *   once the refs refresh (see `merge/outcome.ts`);
 * - a merge that git finished says whether it fast-forwarded, made a merge commit, or had
 *   nothing to do;
 * - after a write that `movesHead`, the graph selection moves to the new HEAD commit, but
 *   only if HEAD's commit was selected when the write started and the user hasn't
 *   selected something else since.
 */
export function useTabWrite(tab: RepoTab) {
  const { t } = useTranslation();
  const { run, busy, disabled } = useGitAction(tab.repoId);
  const refs = useRefs(tab.repoId).data;
  const openDialog = useActionDialogs((s) => s.open);

  const client = useQueryClient();

  function onError(repoId: string, error: IpcError): boolean {
    switch (error.kind) {
      case "checkoutConflict":
        toastCheckoutConflict(error, t, () => openDialog({ kind: "stash" }, tab.id));
        return true;
      case "mergeConflict":
        void toastMergeConflict(repoId, t);
        return true;
      case "stashConflict":
        toastStashConflict(error, t);
        return true;
      default:
        return false;
    }
  }

  function write(
    makePlan: (repoId: string) => Promise<OpPlanView>,
    { movesHead = false, mergeSource }: TabWriteOptions = {},
  ): void {
    const repoId = tab.repoId;
    if (repoId === null) return;
    const before = headCommitId(refs?.head);
    const selected = useSelection.getState().selectedByTab[tab.id] ?? null;
    const follow = movesHead && selected !== null && selected === before;
    void run(() => makePlan(repoId), { onError: (e) => onError(repoId, e) }).then(
      async (outcome) => {
        if (!isExecuted(outcome) || (!follow && mergeSource === undefined)) return;
        let head: string | null;
        try {
          head = headCommitId((await getRefs(repoId)).head);
        } catch {
          // The refs will refresh on their own; the selection just stays where it was.
          head = null;
        }
        if (mergeSource !== undefined) {
          void toastMergeResult({ repoId, source: mergeSource, before, after: head }, client, t);
        }
        const { selectedByTab, select } = useSelection.getState();
        if (follow && head !== null && selectedByTab[tab.id] === selected) select(tab.id, head);
      },
    );
  }

  return { write, busy, disabled };
}
