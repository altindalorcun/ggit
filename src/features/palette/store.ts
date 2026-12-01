import { create } from "zustand";

/** Where the command palette opens: the Action list, or straight into a ref picker. */
export type PaletteStep = "actions" | "merge";

interface PaletteState {
  /** The open palette's step; `null` while closed. */
  step: PaletteStep | null;
  show(step?: PaletteStep): void;
  close(): void;
}

/** The command palette's open state. Actions open it; the palette itself renders from it. */
export const usePalette = create<PaletteState>((set) => ({
  step: null,
  show: (step = "actions") => set({ step }),
  close: () => set({ step: null }),
}));
