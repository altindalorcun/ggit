import { create } from "zustand";
import { NEW_TAB_ID, useTabs } from "../../app/store/tabs";

/** Clone Repository or New Repository: dialogs that belong to no Repository Tab. */
export type RepoDialogKind = "clone" | "init";

export interface OpenRepoDialog {
  kind: RepoDialogKind;
  /**
   * Opened from the New Tab: the new repository takes its place. Decided as the dialog
   * opens, since a clone can run long while the user moves between tabs.
   */
  fromNewTab: boolean;
}

interface RepoDialogsState {
  current: OpenRepoDialog | null;
  open(kind: RepoDialogKind): void;
  close(): void;
}

/** Which of Clone and New Repository is open; `RepoDialogHost` shows it. */
export const useRepoDialogs = create<RepoDialogsState>((set) => ({
  current: null,
  open: (kind) =>
    set({ current: { kind, fromNewTab: useTabs.getState().activeId === NEW_TAB_ID } }),
  close: () => set({ current: null }),
}));
