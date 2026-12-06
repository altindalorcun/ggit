import { useEffect } from "react";
import { create } from "zustand";
import type { Progress } from "../../ipc/bindings/Progress";
import { onOpProgress } from "../../ipc/events";
import { cancelPlan } from "../../ipc/repo";

/** The network Actions a repository runs (a force push is a push). */
export type NetworkKind = "fetch" | "pull" | "push";

/**
 * What runs streamed in a repository, one at a time: a network Action, or the external
 * mergetool (which waits for the user and can be cancelled the same way).
 */
export type StreamedKind = NetworkKind | "mergetool";

/** A network operation (or the mergetool) between its confirmation and its result. */
export interface NetworkOp {
  /** The plan it runs: what `op-progress`, `cancel_plan` and askpass prompts name. */
  planId: string;
  /** The repository it runs in; `null` for a clone, which belongs to none yet. */
  repoId: string | null;
  kind: StreamedKind | "clone";
  /** The file it works on: the mergetool's conflicted file. */
  path?: string;
  /**
   * What a credential prompt calls it, when no Repository Tab names it ("Cloning repo"),
   * already translated and escaped.
   */
  label?: string;
  /** The latest progress line, `null` until git reports one. */
  progress: Progress | null;
  /** Cancel was asked for; the run is ending. */
  cancelling?: boolean;
}

interface NetworkOpsState {
  /** Running operations by plan id. */
  ops: Record<string, NetworkOp>;
  start(op: Omit<NetworkOp, "progress">): void;
  /** Progress of a running operation; ignored for any other plan. */
  progress(planId: string, progress: Progress): void;
  markCancelling(planId: string, cancelling?: boolean): void;
  finish(planId: string): void;
}

/** The network operations running now, for the toolbar, write guards and askpass. */
export const useNetworkOps = create<NetworkOpsState>((set) => ({
  ops: {},
  start: (op) => set((s) => ({ ops: { ...s.ops, [op.planId]: { ...op, progress: null } } })),
  progress: (planId, progress) =>
    set((s) => {
      const op = s.ops[planId];
      return op ? { ops: { ...s.ops, [planId]: { ...op, progress } } } : s;
    }),
  markCancelling: (planId, cancelling = true) =>
    set((s) => {
      const op = s.ops[planId];
      return op ? { ops: { ...s.ops, [planId]: { ...op, cancelling } } } : s;
    }),
  finish: (planId) =>
    set((s) => {
      if (!(planId in s.ops)) return s;
      const ops = { ...s.ops };
      delete ops[planId];
      return { ops };
    }),
}));

/** The network operation running in `repoId`, if any (one at a time per repository). */
export function runningOpOf(
  ops: Record<string, NetworkOp>,
  repoId: string | null,
): NetworkOp | undefined {
  if (repoId === null) return undefined;
  return Object.values(ops).find((op) => op.repoId === repoId);
}

/** The network operation running in `repoId`, if any. */
export function useRunningOp(repoId: string | null): NetworkOp | undefined {
  return useNetworkOps((s) => runningOpOf(s.ops, repoId));
}

/**
 * What holds `repoId`'s writes while it runs: a pull, or the mergetool (the backend holds
 * other writes until the tool exits); `undefined` when writes are free.
 */
export function writesHeldBy(
  ops: Record<string, NetworkOp>,
  repoId: string | null,
): "pull" | "mergetool" | undefined {
  const kind = runningOpOf(ops, repoId)?.kind;
  return kind === "pull" || kind === "mergetool" ? kind : undefined;
}

/** The mergetool running in `repoId`, if any. */
export function useRunningMergetool(repoId: string | null): NetworkOp | undefined {
  return useNetworkOps((s) => {
    const op = runningOpOf(s.ops, repoId);
    return op?.kind === "mergetool" ? op : undefined;
  });
}

/**
 * Asks the backend to stop a running operation (its Cancel). The run ends with
 * `cancelled`; until then the operation shows as cancelling. A failed request lets
 * Cancel be pressed again.
 */
export function cancelRunningOp(op: NetworkOp): void {
  if (op.cancelling) return;
  const { planId } = op;
  useNetworkOps.getState().markCancelling(planId);
  cancelPlan(planId).catch((error: unknown) => {
    console.error("ggit: could not cancel the operation", error);
    useNetworkOps.getState().markCancelling(planId, false);
  });
}

/** Feeds `op-progress` events into `useNetworkOps`. Mount once near the app root. */
export function useNetworkOpEvents(): void {
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    onOpProgress((e) => useNetworkOps.getState().progress(e.planId, e.progress))
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch((error: unknown) => {
        console.error("ggit: could not subscribe to network progress", error);
      });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);
}
