import type { TFunction } from "i18next";
import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { create } from "zustand";
import { toast } from "../../design/primitives";
import type { ExecResult } from "../../ipc/bindings/ExecResult";
import type { OpPlanView } from "../../ipc/bindings/OpPlanView";
import { toIpcError } from "../../ipc/errors";
import type { IpcError } from "../../ipc/errors";
import { runPlan } from "../../ipc/repo";
import { displayOutput } from "./commandText";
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

/**
 * What `run` resolves to:
 * - an `ExecResult`: git ran and succeeded;
 * - `null`: the user cancelled, or planning or running failed (a toast already said why);
 * - `"busy"`: refused, another action is between planning and its result;
 * - `"unavailable"`: refused, git isn't ready or the tab has no repository yet.
 * Bind write controls to `disabled` so the two refusals are rarely reached.
 */
export type GitActionOutcome = ExecResult | null | "busy" | "unavailable";

/** True when git ran and succeeded. */
export const isExecuted = (outcome: GitActionOutcome): outcome is ExecResult =>
  typeof outcome === "object" && outcome !== null;

export interface GitActionOptions {
  /** Shown as a success toast once git finished (most writes speak for themselves). */
  successMessage?: string;
  /**
   * Sees a planning or run failure first. Returning `true` means the caller handled it
   * (e.g. inline help), so no toast is shown; `run` still resolves `null`.
   */
  onError?: (error: IpcError) => boolean;
}

/**
 * Error toast for a failed plan or run: translated by kind, git's own words under Details
 * (hidden and bidi characters spelled out).
 */
export function toastGitError(error: unknown, t: TFunction): void {
  const { kind, message } = toIpcError(error);
  toast(t(`gitAction.errors.${kind}`), {
    kind: "error",
    details:
      message.trim() === ""
        ? undefined
        : { label: t("gitAction.details"), text: displayOutput(message) },
  });
}

/**
 * The one way the UI writes to a repository. `run(makePlan)` builds the plan, then:
 * a Risky Action always asks first (even with the preview off); otherwise, with the
 * Command Preview setting on, the exact command lines are shown with Run/Cancel. The
 * plan then runs once via `runPlan`. Failures become a translated toast (unless
 * `opts.onError` handles them). Resolves a `GitActionOutcome`. `repo-changed` follows a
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
    ): Promise<GitActionOutcome> => {
      if (repoId === null || !isGitReady()) return "unavailable";
      if (useGitActionStore.getState().busy) return "busy";
      useGitActionStore.setState({ busy: true });
      try {
        const fail = (e: unknown): null => {
          if (!opts.onError?.(toIpcError(e))) toastGitError(e, t);
          return null;
        };

        let plan: OpPlanView;
        try {
          plan = await makePlan();
        } catch (e) {
          return fail(e);
        }

        const execute = async (): Promise<ExecResult | null> => {
          try {
            const result = await runPlan(repoId, plan.planId);
            if (opts.successMessage) toast(opts.successMessage, { kind: "success" });
            return result;
          } catch (e) {
            return fail(e);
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
