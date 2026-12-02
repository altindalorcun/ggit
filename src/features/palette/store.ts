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

interface PaletteState {
  /** The open palette's step; `null` while closed. */
  step: PaletteStep | null;
  /** The ref the `target` step lists Actions for. */
  target: RefTarget | null;
  /** The steps Back returns to, nearest last. */
  trail: PaletteStep[];
  /** There is a step to go back to. */
  canGoBack: boolean;
  /** Opens the palette at `step`, or moves the open palette there. */
  show(step?: PaletteStep): void;
  /** Moves the open palette to the Actions of `target`. */
  pick(target: RefTarget): void;
  /** Back one step (to where this one was entered from); otherwise closes. */
  back(): void;
  close(): void;
}

const CLOSED = { step: null, target: null, trail: [], canGoBack: false };

/** The command palette's open state. Actions open it; the palette itself renders from it. */
export const usePalette = create<PaletteState>((set) => ({
  ...CLOSED,
  show: (step = "actions") =>
    set((s) => {
      // Opened directly (a toolbar picker) there is nothing to go back to.
      const trail = step === "actions" || s.step === null ? [] : [...s.trail, s.step];
      return { step, target: null, trail, canGoBack: trail.length > 0 };
    }),
  pick: (target) =>
    set((s) => {
      if (s.step === null) return s;
      const trail = [...s.trail, s.step];
      return { step: "target", target, trail, canGoBack: true };
    }),
  back: () =>
    set((s) => {
      const step = s.trail[s.trail.length - 1];
      if (step === undefined) return CLOSED;
      const trail = s.trail.slice(0, -1);
      return { step, target: null, trail, canGoBack: trail.length > 0 };
    }),
  close: () => set(CLOSED),
}));
