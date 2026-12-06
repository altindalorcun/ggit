import { create } from "zustand";

interface ComposerFocusState {
  /** The Repository Tab whose commit composer should take focus once it is shown. */
  request: string | null;
  /** Asks `tabId`'s composer for focus: now if it is shown, else as soon as it mounts. */
  requestFocus(tabId: string): void;
  /** Taken by the composer as it focuses its summary. */
  consume(tabId: string): void;
}

/**
 * A request for the commit composer's focus from outside the Changes panel (Commit Merge
 * in the merge banner or the palette selects the WIP row, whose panel may not be mounted
 * yet). One pending request at a time.
 */
export const useComposerFocus = create<ComposerFocusState>()((set) => ({
  request: null,
  requestFocus: (tabId) => set({ request: tabId }),
  consume: (tabId) => set((s) => (s.request === tabId ? { request: null } : s)),
}));
