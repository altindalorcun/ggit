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
