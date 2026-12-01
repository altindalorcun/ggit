import { useTranslation } from "react-i18next";
import type { RepoTab } from "../../app/store/tabs";
import type { OpPlanView } from "../../ipc/bindings/OpPlanView";
import type { IpcError } from "../../ipc/errors";
import { getRefs } from "../../ipc/repo";
import { toastCheckoutConflict } from "../branches/checkoutConflict";
import { useSelection } from "../graph/selection";
import { headCommitId, useRefs } from "../repo/useRefs";
import { useActionDialogs } from "./dialogs";
import { isExecuted, useGitAction } from "./useGitAction";

export interface TabWriteOptions {
  /** The write may move HEAD (a checkout): the graph selection follows it, see `useTabWrite`. */
  movesHead?: boolean;
}

/**
 * Writes for one Repository Tab, through `useGitAction` (Command Preview, Risky dialog,
 * error toasts), plus what a tab adds:
 * - a refused checkout (`checkoutConflict`) toasts the files git named, with a "Stash
 *   changes" action that opens this tab's stash dialog;
 * - after a write that `movesHead`, the graph selection moves to the new HEAD commit, but
 *   only if HEAD's commit was selected when the write started and the user hasn't
 *   selected something else since.
 */
export function useTabWrite(tab: RepoTab) {
  const { t } = useTranslation();
  const { run, busy, disabled } = useGitAction(tab.repoId);
  const refs = useRefs(tab.repoId).data;
  const openDialog = useActionDialogs((s) => s.open);

  const onError = (error: IpcError): boolean => {
    if (error.kind !== "checkoutConflict") return false;
    toastCheckoutConflict(error, t, () => openDialog({ kind: "stash" }, tab.id));
    return true;
  };

  function write(
    makePlan: (repoId: string) => Promise<OpPlanView>,
    { movesHead = false }: TabWriteOptions = {},
  ): void {
    const repoId = tab.repoId;
    if (repoId === null) return;
    const selected = useSelection.getState().selectedByTab[tab.id] ?? null;
    const follow = movesHead && selected !== null && selected === headCommitId(refs?.head);
    void run(() => makePlan(repoId), { onError }).then(async (outcome) => {
      if (!follow || !isExecuted(outcome)) return;
      let head: string | null;
      try {
        head = headCommitId((await getRefs(repoId)).head);
      } catch {
        // The refs will refresh on their own; the selection just stays where it was.
        return;
      }
      const { selectedByTab, select } = useSelection.getState();
      if (head !== null && selectedByTab[tab.id] === selected) select(tab.id, head);
    });
  }

  return { write, busy, disabled };
}
