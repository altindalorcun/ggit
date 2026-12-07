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
  /** New Repository starts in this folder (the Tutorial's practice folder); still editable. */
  initialDir?: string;
}

export interface RepoDialogOptions {
  /** New Repository only: the folder it starts in. */
  initialDir?: string;
}

interface RepoDialogsState {
  current: OpenRepoDialog | null;
  open(kind: RepoDialogKind, options?: RepoDialogOptions): void;
  close(): void;
}

/** Which of Clone and New Repository is open; `RepoDialogHost` shows it. */
export const useRepoDialogs = create<RepoDialogsState>((set) => ({
  current: null,
  open: (kind, options) =>
    set({
      current: {
        kind,
        fromNewTab: useTabs.getState().activeId === NEW_TAB_ID,
        ...(options?.initialDir !== undefined ? { initialDir: options.initialDir } : {}),
      },
    }),
  close: () => set({ current: null }),
}));
