import { useEffect } from "react";
import { create } from "zustand";
import type { Progress } from "../../ipc/bindings/Progress";
import { onOpProgress } from "../../ipc/events";

/** The network Actions a repository runs (a force push is a push). */
export type NetworkKind = "fetch" | "pull" | "push";

/** A network operation between its confirmation and its result. */
export interface NetworkOp {
  /** The plan it runs: what `op-progress`, `cancel_plan` and askpass prompts name. */
  planId: string;
  /** The repository it runs in; `null` for a clone, which belongs to none yet. */
  repoId: string | null;
  kind: NetworkKind | "clone";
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

/** A pull is running in `repoId`: write controls wait for it. */
export function usePulling(repoId: string | null): boolean {
  return useNetworkOps((s) => runningOpOf(s.ops, repoId)?.kind === "pull");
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
