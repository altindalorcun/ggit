import { create } from "zustand";

export interface OpenDiff {
  tabId: string;
  commitId: string;
  path: string;
}

interface DiffViewState {
  /** The file diff shown over the graph, or null when the graph is showing. */
  open: OpenDiff | null;
  openDiff(target: OpenDiff): void;
  close(): void;
}

export const useDiffView = create<DiffViewState>()((set) => ({
  open: null,
  openDiff(target) {
    set({ open: target });
  },
  close() {
    set((s) => (s.open === null ? s : { open: null }));
  },
}));
