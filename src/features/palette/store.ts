import { create } from "zustand";

/**
 * A step of the command palette: the Action list, or a ref picker whose pick runs that
 * ref's Action (check out, merge into the current branch, create a branch from it).
 */
export type PaletteStep = "actions" | "checkout" | "merge" | "createBranch";

/** The steps that pick a ref. */
export type RefStep = Exclude<PaletteStep, "actions">;

interface PaletteState {
  /** The open palette's step; `null` while closed. */
  step: PaletteStep | null;
  /** The step was entered from the Action list, so going back returns there. */
  canGoBack: boolean;
  /** Opens the palette at `step`, or moves the open palette there. */
  show(step?: PaletteStep): void;
  /** Back to the Action list if the step came from it; otherwise closes. */
  back(): void;
  close(): void;
}

/** The command palette's open state. Actions open it; the palette itself renders from it. */
export const usePalette = create<PaletteState>((set) => ({
  step: null,
  canGoBack: false,
  show: (step = "actions") =>
    set((s) => ({ step, canGoBack: step !== "actions" && s.step === "actions" })),
  back: () => set((s) => (s.canGoBack ? { step: "actions", canGoBack: false } : { step: null })),
  close: () => set({ step: null, canGoBack: false }),
}));
