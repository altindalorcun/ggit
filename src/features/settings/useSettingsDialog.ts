import { create } from "zustand";

interface SettingsDialogState {
  open: boolean;
  show(): void;
  hide(): void;
}

/** Whether the Settings dialog is open; the palette, the shortcut and the Welcome gear share one. */
export const useSettingsDialog = create<SettingsDialogState>((set) => ({
  open: false,
  show: () => set({ open: true }),
  hide: () => set({ open: false }),
}));
