import type { TFunction } from "i18next";
import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { create } from "zustand";
import { toast } from "../../design/primitives";
import type { ExecResult } from "../../ipc/bindings/ExecResult";
import type { OpPlanView } from "../../ipc/bindings/OpPlanView";
import { toIpcError } from "../../ipc/errors";
import { runPlan } from "../../ipc/repo";
import { isGitReady, useGitReady } from "../git/useGitReady";
import { useSettings } from "../settings/store";

/** A plan waiting for the user in `GitActionHost` (Risky Action dialog or Command Preview). */
export interface PendingAction {
  plan: OpPlanView;
  /** Runs the plan, then closes the dialog and settles the action. Called at most once. */
  run(): Promise<void>;
  /** Closes the dialog; the action resolves `null`. */
  cancel(): void;
}

interface GitActionState {
  /** The plan the host is showing, if any. */
  pending: PendingAction | null;
  /** An action is between planning and its result: one write at a time. */
  busy: boolean;
}

export const useGitActionStore = create<GitActionState>(() => ({ pending: null, busy: false }));

export interface GitActionOptions {
  /** Shown as a success toast once git finished (most writes speak for themselves). */
  successMessage?: string;
}

/** Error toast for a failed plan or run: translated by kind, git's own words under Details. */
export function toastGitError(error: unknown, t: TFunction): void {
  const { kind, message } = toIpcError(error);
  toast(t(`gitAction.errors.${kind}`), {
    kind: "error",
    details: message.trim() === "" ? undefined : { label: t("gitAction.details"), text: message },
  });
}

/**
 * The one way the UI writes to a repository. `run(makePlan)` builds the plan, then:
 * a Risky Action always asks first (even with the preview off); otherwise, with the
 * Command Preview setting on, the exact command lines are shown with Run/Cancel. The
 * plan then runs once via `runPlan`. Failures become a translated toast. Resolves the
 * `ExecResult`, or `null` when cancelled, failed, or not allowed to start (git not
 * ready, another action in progress, no repository yet). `repo-changed` follows a
 * write that ran git, and refreshes what it touched.
 *
 * `disabled` is what write controls should bind to.
 */
export function useGitAction(repoId: string | null) {
  const { t } = useTranslation();
  const { ready } = useGitReady();
  const busy = useGitActionStore((s) => s.busy);

  const run = useCallback(
    async (
      makePlan: () => Promise<OpPlanView>,
      opts: GitActionOptions = {},
    ): Promise<ExecResult | null> => {
      if (repoId === null || !isGitReady() || useGitActionStore.getState().busy) return null;
      useGitActionStore.setState({ busy: true });
      try {
        let plan: OpPlanView;
        try {
          plan = await makePlan();
        } catch (e) {
          toastGitError(e, t);
          return null;
        }

        const execute = async (): Promise<ExecResult | null> => {
          try {
            const result = await runPlan(repoId, plan.planId);
            if (opts.successMessage) toast(opts.successMessage, { kind: "success" });
            return result;
          } catch (e) {
            toastGitError(e, t);
            return null;
          }
        };

        if (plan.risky === null && !useSettings.getState().showCommandPreview) {
          return await execute();
        }
        return await new Promise<ExecResult | null>((resolve) => {
          let started = false;
          let settled = false;
          const settle = (result: ExecResult | null) => {
            if (settled) return;
            settled = true;
            useGitActionStore.setState({ pending: null });
            resolve(result);
          };
          useGitActionStore.setState({
            pending: {
              plan,
              run: async () => {
                if (started || settled) return;
                started = true;
                settle(await execute());
              },
              cancel: () => {
                if (!started) settle(null);
              },
            },
          });
        });
      } finally {
        useGitActionStore.setState({ busy: false });
      }
    },
    [repoId, t],
  );

  return { run, busy, disabled: repoId === null || !ready || busy };
}
