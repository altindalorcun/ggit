import type { TFunction } from "i18next";
import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "../../design/primitives";
import type { ExecResult } from "../../ipc/bindings/ExecResult";
import type { OpPlanView } from "../../ipc/bindings/OpPlanView";
import { toIpcError } from "../../ipc/errors";
import type { IpcError } from "../../ipc/errors";
import { runPlan } from "../../ipc/repo";
import { displayOutput } from "../actions/commandText";
import { presentPlan, toastGitError, useGitActionStore } from "../actions/useGitAction";
import type { GitActionOptions, GitActionOutcome } from "../actions/useGitAction";
import { isGitReady } from "../git/useGitReady";
import { runningOpOf, useNetworkOps } from "./useNetworkOps";
import type { NetworkKind } from "./useNetworkOps";

/** Same as `useGitAction`'s: a success toast, an error hook, and where focus returns. */
export type NetworkActionOptions = GitActionOptions;

/**
 * Error toast for a network operation: a cancelled one is a quiet note, a refused second
 * one (`busy`) says another is running; everything else is the translated error with
 * git's own words under Details.
 */
export function toastNetworkError(error: IpcError, kind: NetworkKind, t: TFunction): void {
  switch (error.kind) {
    case "cancelled":
      toast(t(`remotes.cancelled.${kind}`), { kind: "info" });
      return;
    case "busy":
      toast(t("remotes.busy"), { kind: "info" });
      return;
    case "staleLease":
      toast(t("gitAction.errors.staleLease"), {
        kind: "error",
        details:
          error.message.trim() === ""
            ? undefined
            : { label: t("gitAction.details"), text: displayOutput(error.message) },
      });
      return;
    default:
      toastGitError(error, t);
  }
}

/**
 * Runs a network Action (fetch, pull, push) for one repository. Planning, the Command
 * Preview and the Risky Action dialog are `useGitAction`'s (`presentPlan`), with the same
 * `returnFocus` rule: asked only once the user confirmed; a cancelled dialog gives focus
 * back to its opener. Unlike a local write, the dialog closes as soon as the operation
 * starts: from then on it is in `useNetworkOps`, where the toolbar shows its progress and
 * Cancel. Other writes are free again at that moment, except while a pull runs (see
 * `useGitAction`).
 *
 * One network operation per repository: a second is refused with an info toast (and the
 * backend refuses one it doesn't know about with `busy`, said the same way). Resolves a
 * `GitActionOutcome` once the operation ended.
 */
export function useNetworkAction(repoId: string | null) {
  const { t } = useTranslation();

  const run = useCallback(
    async (
      kind: NetworkKind,
      makePlan: () => Promise<OpPlanView>,
      opts: NetworkActionOptions = {},
    ): Promise<GitActionOutcome> => {
      if (repoId === null || !isGitReady()) return "unavailable";
      if (useGitActionStore.getState().busy) return "busy";
      if (runningOpOf(useNetworkOps.getState().ops, repoId)) {
        toast(t("remotes.busy"), { kind: "info" });
        return "busy";
      }
      useGitActionStore.setState({ busy: true });
      // Released exactly once: as the operation starts, or when it never does. Releasing
      // later could clear the flag of a write started meanwhile.
      let held = true;
      const release = () => {
        if (!held) return;
        held = false;
        useGitActionStore.setState({ busy: false });
      };
      const fail = (e: unknown): null => {
        const error = toIpcError(e);
        if (!opts.onError?.(error)) toastNetworkError(error, kind, t);
        return null;
      };

      try {
        let plan: OpPlanView;
        try {
          plan = await makePlan();
        } catch (e) {
          return fail(e);
        }
        const ops = useNetworkOps.getState();
        const start = async (): Promise<ExecResult | null> => {
          ops.start({ planId: plan.planId, repoId, kind });
          release();
          try {
            const result = await runPlan(repoId, plan.planId);
            if (opts.successMessage) toast(opts.successMessage, { kind: "success" });
            return result;
          } catch (e) {
            return fail(e);
          } finally {
            useNetworkOps.getState().finish(plan.planId);
          }
        };
        return await presentPlan(plan, start, {
          returnFocus: opts.returnFocus,
          closeOnStart: true,
        });
      } finally {
        release();
      }
    },
    [repoId, t],
  );

  return { run };
}
