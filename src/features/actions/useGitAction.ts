import type { TFunction } from "i18next";
import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { create } from "zustand";
import { toast } from "../../design/primitives";
import type { ReturnFocus } from "../../design/primitives";
import type { ExecResult } from "../../ipc/bindings/ExecResult";
import type { OpPlanView } from "../../ipc/bindings/OpPlanView";
import { toIpcError } from "../../ipc/errors";
import type { IpcError } from "../../ipc/errors";
import { runPlan } from "../../ipc/repo";
import { displayOutput } from "./commandText";
import { isGitReady, useGitReady } from "../git/useGitReady";
import { whenRepoRefreshed } from "../repo/generation";
import { useNetworkOps, writesHeldBy } from "../remotes/useNetworkOps";
import { useSettings } from "../settings/store";

/** A plan waiting for the user in `GitActionHost` (Risky Action dialog or Command Preview). */
export interface PendingAction {
  plan: OpPlanView;
  /** Runs the plan, then closes the dialog and settles the action. Called at most once. */
  run(): Promise<void>;
  /** Closes the dialog; the action resolves `null`. */
  cancel(): void;
  /** Where the dialog gives focus back as it closes (see `GitActionOptions.returnFocus`). */
  returnFocus?: ReturnFocus;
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
  /**
   * Where focus goes when the action's dialog (Command Preview or Risky Action) closes,
   * asked at that moment: e.g. the row now where the acted-on row was. With it, a dialog
   * whose plan ran stays up until the `repo-changed` refresh that follows has settled, so
   * the answer sees the write's result. Its answer wins over the element that had focus
   * as the dialog opened, which stays the fallback.
   */
  returnFocus?: ReturnFocus;
}

/** The next frame (a timer where there are none), so React has rendered what just changed. */
function nextFrame(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(() => resolve());
    else setTimeout(resolve, 0);
  });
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

/** A pull or the mergetool is running in `repoId`: other writes wait for it. */
function writesHeld(repoId: string): boolean {
  return writesHeldBy(useNetworkOps.getState().ops, repoId) !== undefined;
}

export interface PresentPlanOptions<R> {
  /** Where focus goes as the dialog closes once the plan ran (see `GitActionOptions`). */
  returnFocus?: ReturnFocus;
  /**
   * The dialog closes as soon as the user confirms, while `start` still runs (a network
   * operation shows its progress elsewhere). Otherwise it stays up until `start` settles.
   */
  closeOnStart?: boolean;
  /** Awaited after `start` succeeded, before the dialog closes (without `closeOnStart`). */
  afterRun?: (result: R) => Promise<void>;
}

/**
 * The Command Preview / Risky Action flow shared by every write: a Risky Action always
 * asks first (even with the preview off); otherwise, with the Command Preview setting on,
 * `GitActionHost` shows the exact command lines with Run/Cancel. `start` runs once the
 * user confirms (at once when nothing needs asking). Resolves `start`'s result, or `null`
 * when the user cancelled.
 */
export function presentPlan<R>(
  plan: OpPlanView,
  start: () => Promise<R | null>,
  { returnFocus, closeOnStart = false, afterRun }: PresentPlanOptions<R> = {},
): Promise<R | null> {
  if (plan.risky === null && !useSettings.getState().showCommandPreview) return start();
  return new Promise<R | null>((resolve) => {
    let started = false;
    let closed = false;
    // Closes this action's dialog only: a later action may have taken its place by then
    // (a run that settles late must not dismiss the next dialog).
    const close = () => {
      if (closed) return;
      closed = true;
      useGitActionStore.setState((s) => (s.pending === pending ? { pending: null } : s));
    };
    const pending: PendingAction = {
      plan,
      run: async () => {
        if (started || closed) return;
        started = true;
        if (closeOnStart) {
          close();
          resolve(start());
          return;
        }
        const result = await start();
        if (result !== null) await afterRun?.(result);
        close();
        resolve(result);
      },
      cancel: () => {
        if (started || closed) return;
        close();
        resolve(null);
      },
      returnFocus,
    };
    useGitActionStore.setState({ pending });
  });
}

/**
 * The one way the UI writes to a repository. `run(makePlan)` builds the plan, then:
 * a Risky Action always asks first (even with the preview off); otherwise, with the
 * Command Preview setting on, the exact command lines are shown with Run/Cancel. The
 * plan then runs once via `runPlan`. Failures become a translated toast (unless
 * `opts.onError` handles them). Resolves a `GitActionOutcome`. `repo-changed` follows a
 * write that ran git, and refreshes what it touched. `opts.returnFocus` says where focus
 * goes as the dialog closes (once that refresh has settled).
 *
 * While a pull or the external mergetool runs in the repository (see `useNetworkAction`),
 * writes wait: `pulling` (`mergetool`) is true and `run` refuses with `"busy"`. `disabled`
 * is what write controls should bind to.
 */
export function useGitAction(repoId: string | null) {
  const { t } = useTranslation();
  const { ready } = useGitReady();
  const busy = useGitActionStore((s) => s.busy);
  const held = useNetworkOps((s) => writesHeldBy(s.ops, repoId));
  const pulling = held === "pull";
  const mergetool = held === "mergetool";

  const run = useCallback(
    async (
      makePlan: () => Promise<OpPlanView>,
      opts: GitActionOptions = {},
    ): Promise<GitActionOutcome> => {
      if (repoId === null || !isGitReady()) return "unavailable";
      if (useGitActionStore.getState().busy || writesHeld(repoId)) return "busy";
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

        return await presentPlan(plan, execute, {
          returnFocus: opts.returnFocus,
          // Focus goes back once the list behind the dialog shows the write.
          afterRun: opts.returnFocus
            ? async (result) => {
                await whenRepoRefreshed(repoId, result.generation);
                await nextFrame();
              }
            : undefined,
        });
      } finally {
        useGitActionStore.setState({ busy: false });
      }
    },
    [repoId, t],
  );

  return {
    run,
    busy,
    pulling,
    mergetool,
    disabled: repoId === null || !ready || busy || held !== undefined,
  };
}
