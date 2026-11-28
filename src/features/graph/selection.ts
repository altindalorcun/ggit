import { create } from "zustand";

interface SelectionState {
  /** Selected commit id per Repository Tab id; survives tab switches. */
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

/** The commit selected in `tabId`'s graph, or null. */
export function useSelectedCommit(tabId: string): string | null {
  return useSelection((s) => s.selectedByTab[tabId] ?? null);
}
