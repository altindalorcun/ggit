import { create } from "zustand";

/**
 * Selection value of the graph's WIP row (the working copy's uncommitted changes).
 * Never a commit id: those are hex.
 */
export const WIP = "WIP";

interface SelectionState {
  /** Selected commit id (or `WIP`) per Repository Tab id; survives tab switches. */
  selectedByTab: Record<string, string | null>;
  select(tabId: string, commitId: string | null): void;
}

export const useSelection = create<SelectionState>()((set) => ({
  selectedByTab: {},
  select(tabId, commitId) {
    set((s) =>
      s.selectedByTab[tabId] === commitId
        ? s
        : { selectedByTab: { ...s.selectedByTab, [tabId]: commitId } },
    );
  },
}));

/** The commit selected in `tabId`'s graph (or `WIP`), or null. */
export function useSelectedCommit(tabId: string): string | null {
  return useSelection((s) => s.selectedByTab[tabId] ?? null);
}
