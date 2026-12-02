import { create } from "zustand";
import type { RefTarget } from "../actions/registry";

/** A ref picker whose pick runs one Action on it (check out, merge, create a branch). */
export type RefStep = "checkout" | "merge" | "createBranch";

/** A ref picker whose pick lists every Action of that ref (Branch…, Tag…, Stash…). */
export type PickStep = "branch" | "tag" | "stash";

/**
 * A step of the command palette: the Action list, a ref picker, or the Actions of the
 * ref just picked (`target`).
 */
export type PaletteStep = "actions" | RefStep | PickStep | "target";

/** A step Back can return to, and the row that was highlighted there as the user left it. */
export interface TrailEntry {
  step: PaletteStep;
  /** The highlighted row's key, `null` when none was noted. */
  highlight: string | null;
}

interface PaletteState {
  /** The open palette's step; `null` while closed. */
  step: PaletteStep | null;
  /** The ref the `target` step lists Actions for. */
  target: RefTarget | null;
  /** The steps Back returns to, nearest last. */
  trail: TrailEntry[];
  /** There is a step to go back to. */
  canGoBack: boolean;
  /** The current step's highlighted row as one of its rows ran (see `noteHighlight`). */
  highlight: string | null;
  /** The row to highlight as the current step mounts: the one it had, after a Back. */
  restore: string | null;
  /** Opens the palette at `step`, or moves the open palette there. */
  show(step?: PaletteStep): void;
  /** Moves the open palette to the Actions of `target`. */
  pick(target: RefTarget): void;
  /** Notes the current step's highlighted row (by key) as it runs, for a later Back. */
  noteHighlight(key: string): void;
  /** Back one step (to where this one was entered from); otherwise closes. */
  back(): void;
  close(): void;
}

const CLOSED = {
  step: null,
  target: null,
  trail: [],
  canGoBack: false,
  highlight: null,
  restore: null,
};

/** The command palette's open state. Actions open it; the palette itself renders from it. */
export const usePalette = create<PaletteState>((set) => ({
  ...CLOSED,
  show: (step = "actions") =>
    set((s) => {
      // Opened directly (a toolbar picker) there is nothing to go back to.
      const trail =
        step === "actions" || s.step === null
          ? []
          : [...s.trail, { step: s.step, highlight: s.highlight }];
      return {
        step,
        target: null,
        trail,
        canGoBack: trail.length > 0,
        highlight: null,
        restore: null,
      };
    }),
  pick: (target) =>
    set((s) => {
      if (s.step === null) return s;
      const trail = [...s.trail, { step: s.step, highlight: s.highlight }];
      return { step: "target", target, trail, canGoBack: true, highlight: null, restore: null };
    }),
  noteHighlight: (key) => set({ highlight: key }),
  back: () =>
    set((s) => {
      const entry = s.trail[s.trail.length - 1];
      if (entry === undefined) return CLOSED;
      const trail = s.trail.slice(0, -1);
      return {
        step: entry.step,
        target: null,
        trail,
        canGoBack: trail.length > 0,
        highlight: null,
        restore: entry.highlight,
      };
    }),
  close: () => set(CLOSED),
}));
