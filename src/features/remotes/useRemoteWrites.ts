import { useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import type { RepoTab } from "../../app/store/tabs";
import { toast } from "../../design/primitives";
import type { ReturnFocus } from "../../design/primitives";
import type { PullMode } from "../../ipc/bindings/PullMode";
import type { RefsSnapshot } from "../../ipc/bindings/RefsSnapshot";
import type { IpcError } from "../../ipc/errors";
import { planFetchAll, planPull, planPush, planRememberPull } from "../../ipc/repo";
import { displayOutput } from "../actions/commandText";
import { useActionDialogs } from "../actions/dialogs";
import { refsAfterWrite } from "../actions/useTabWrite";
import { isExecuted, useGitAction } from "../actions/useGitAction";
import type { GitActionOutcome } from "../actions/useGitAction";
import { toastMergeConflict } from "../merge/outcome";
import { refsChangedThrough } from "../repo/generation";
import { useRefs } from "../repo/useRefs";
import { useNetworkAction } from "./useNetworkAction";

/** HEAD's branch and its upstream's short name (`origin/main`), when it has one. */
export function headUpstream(refs: RefsSnapshot | undefined): string | null {
  return refs?.local.find((b) => b.isHead)?.upstream ?? null;
}

/**
 * Fetch, pull and push for one Repository Tab, through `useNetworkAction`, with what each
 * failure means here:
 * - a pull that found diverged history (`pullDiverged`) opens the dialog that asks
 *   whether to merge or rebase;
 * - a rejected push (`pushRejected`) toasts with a Pull action;
 * - a force push whose remote moved since the preview (the plan expired, or git's own
 *   stale-lease refusal) says so;
 * - a pull that stopped on conflicts is a state, not an error (see `merge/outcome.ts`).
 */
export function useRemoteWrites(tab: RepoTab) {
  const { t } = useTranslation();
  const client = useQueryClient();
  const repoId = tab.repoId;
  const { run } = useNetworkAction(repoId);
  const { run: runWrite } = useGitAction(repoId);
  const refs = useRefs(repoId).data;
  const openDialog = useActionDialogs((s) => s.open);

  function fetch(returnFocus?: ReturnFocus): Promise<GitActionOutcome> {
    if (repoId === null) return Promise.resolve("unavailable");
    return run("fetch", () => planFetchAll(repoId), {
      successMessage: t("remotes.done.fetch"),
      returnFocus,
    });
  }

  function pull(mode: PullMode = "configured", returnFocus?: ReturnFocus) {
    if (repoId === null) return Promise.resolve("unavailable");
    const upstream = headUpstream(refs) ?? "";
    // Refs events up to here may predate the pull; only a newer one is its result.
    const baseline = refsChangedThrough(repoId);
    let conflicted = false;
    const outcome = run("pull", () => planPull(repoId, mode), {
      successMessage: t("remotes.done.pull"),
      returnFocus,
      onError: (e: IpcError) => {
        if (e.kind === "pullDiverged") {
          openDialog({ kind: "pullDiverged", upstream }, tab.id);
          return true;
        }
        if (e.kind === "mergeConflict") {
          conflicted = true;
          return true;
        }
        return false;
      },
    });
    return outcome.then(async (result) => {
      if (conflicted) {
        // Merge or rebase, as git left it: the wording follows the refs read after the pull.
        const fresh = await refsAfterWrite(client, repoId, baseline + 1, null);
        toastMergeConflict(fresh?.conflictedCount ?? null, t, fresh?.operation);
      }
      return result;
    });
  }

  function push(remote: string | null, force: boolean, returnFocus?: ReturnFocus) {
    if (repoId === null) return Promise.resolve("unavailable");
    return run("push", () => planPush(repoId, remote, force), {
      successMessage: t("remotes.done.push"),
      returnFocus,
      onError: (e: IpcError) => {
        const details =
          e.message.trim() === ""
            ? undefined
            : { label: t("gitAction.details"), text: displayOutput(e.message) };
        if (e.kind === "pushRejected") {
          toast(t("gitAction.errors.pushRejected"), {
            kind: "error",
            details,
            action: { label: t("remotes.pullAction"), onClick: () => void pull() },
          });
          return true;
        }
        if (force && (e.kind === "planExpired" || e.kind === "staleLease")) {
          toast(t("gitAction.errors.staleLease"), { kind: "error", details });
          return true;
        }
        return false;
      },
    });
  }

  /**
   * After a diverged pull: merge (`rebase: false`) or rebase, first remembering the choice
   * as this repository's `pull.rebase` when asked. Each step has its own Command Preview;
   * cancelling the first stops there.
   */
  async function pullChoosing(rebase: boolean, remember: boolean): Promise<void> {
    if (repoId === null) return;
    if (remember) {
      const outcome = await runWrite(() => planRememberPull(repoId, rebase));
      if (!isExecuted(outcome)) return;
    }
    await pull(rebase ? "rebase" : "merge");
  }

  return { fetch, pull, push, pullChoosing };
}
