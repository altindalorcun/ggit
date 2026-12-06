import { create } from "zustand";
import type { DiffSide } from "../../ipc/bindings/DiffSide";

export interface OpenDiff {
  tabId: string;
  /** The commit, or `WIP` for a working-copy diff (then `side` says which one). */
  commitId: string;
  path: string;
  /** Set for working-copy diffs only. */
  side?: DiffSide;
  /** A conflicted working-copy file (`commitId` is `WIP`): the Conflict View opens instead. */
  conflict?: true;
}

/**
 * Asked before the open view goes away (another file opens, it closes, its tab or commit
 * is left). Returns true to let it go now; false to hold it, having asked the user, and
 * then calls `proceed` once they agree (never, if they don't).
 */
export type LeaveGuard = (proceed: () => void) => boolean;

interface DiffViewState {
  /** The file diff shown over the graph, or null when the graph is showing. */
  open: OpenDiff | null;
  /** Set by a view with unsaved work (the Conflict View's edited result); see `leaveDiff`. */
  guard: LeaveGuard | null;
  /** Shows `target`, once the open view's guard lets it go; then runs `then`, if given. */
  openDiff(target: OpenDiff, then?: () => void): void;
  /** Back to the graph, once the open view's guard lets it go. */
  close(): void;
  /** Installs (or, with `null`, removes) the open view's guard. */
  setGuard(guard: LeaveGuard | null): void;
}

const sameDiff = (a: OpenDiff | null, b: OpenDiff) =>
  a !== null &&
  a.tabId === b.tabId &&
  a.commitId === b.commitId &&
  a.path === b.path &&
  a.side === b.side &&
  a.conflict === b.conflict;

export const useDiffView = create<DiffViewState>()((set, get) => ({
  open: null,
  guard: null,
  openDiff(target, then) {
    const show = () => {
      set({ open: target });
      then?.();
    };
    if (sameDiff(get().open, target)) show();
    else leaveDiff(show);
  },
  close() {
    if (get().open === null) return;
    leaveDiff(() => set((s) => (s.open === null ? s : { open: null })));
  },
  setGuard(guard) {
    set({ guard });
  },
}));

/**
 * Runs `proceed` (which takes the open view away: another file, the graph, another tab or
 * commit) now, or once the open view's guard has the user's agreement. With nothing open,
 * or no guard, it runs at once.
 */
export function leaveDiff(proceed: () => void): void {
  const { open, guard } = useDiffView.getState();
  if (open === null || guard === null || guard(proceed)) proceed();
}

/**
 * Runs `proceed` (which leaves `tabId`, or selects another commit in it) once the open
 * view of `tabId`, if any, may go: as `leaveDiff`, for a change that takes the view away
 * only when it belongs to that tab.
 */
export function leaveTabDiff(tabId: string, proceed: () => void): void {
  if (useDiffView.getState().open?.tabId !== tabId) proceed();
  else leaveDiff(proceed);
}
