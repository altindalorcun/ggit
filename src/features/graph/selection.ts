import { create } from "zustand";
import { leaveTabDiff } from "../commit-detail/diffStore";

/**
 * Selection value of the graph's WIP row (the working copy's uncommitted changes).
 * Never a commit id: those are hex.
 */
export const WIP = "WIP";

interface SelectionState {
  /** Selected commit id (or `WIP`) per Repository Tab id; survives tab switches. */
  selectedByTab: Record<string, string | null>;
  /**
   * Selects `commitId` in `tabId`'s graph. Another commit closes that tab's open diff, so
   * it waits for the diff's leave guard (an unsaved conflict result asks first).
   */
  select(tabId: string, commitId: string | null): void;
}

export const useSelection = create<SelectionState>()((set, get) => ({
  selectedByTab: {},
  select(tabId, commitId) {
    if ((get().selectedByTab[tabId] ?? null) === commitId) return;
    leaveTabDiff(tabId, () =>
      set((s) =>
        s.selectedByTab[tabId] === commitId
          ? s
          : { selectedByTab: { ...s.selectedByTab, [tabId]: commitId } },
      ),
    );
  },
}));

/** The commit selected in `tabId`'s graph (or `WIP`), or null. */
export function useSelectedCommit(tabId: string): string | null {
  return useSelection((s) => s.selectedByTab[tabId] ?? null);
}
