import { create } from "zustand";

interface GraphNavState {
  /** Scrolls the active graph so row `index` is visible. No-op while no graph is mounted. */
  scrollToIndex(index: number): void;
}

export const noopScrollToIndex = (index: number): void => {
  void index;
};

/** Lets other features (e.g. the sidebar jumping to a ref) drive the mounted GraphView. */
export const useGraphNav = create<GraphNavState>()(() => ({ scrollToIndex: noopScrollToIndex }));
