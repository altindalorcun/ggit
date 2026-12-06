import { create } from "zustand";
import { useTabs } from "../../app/store/tabs";

/** How long a focus request waits for its composer before it lapses. */
export const COMPOSER_FOCUS_TTL_MS = 1_000;

interface ComposerFocusState {
  /** The Repository Tab whose commit composer should take focus once it is shown. */
  request: string | null;
  /** Bumped with every request, so a lapse never clears a newer one. */
  seq: number;
  /** Asks `tabId`'s composer for focus: now if it is shown, else as soon as it mounts. */
  requestFocus(tabId: string): void;
  /** Taken by the composer as it focuses its summary. */
  consume(tabId: string): void;
}

/**
 * A request for the commit composer's focus from outside the Changes panel (Commit Merge
 * in the merge banner or the palette selects the WIP row, whose panel may not be mounted
 * yet). One pending request at a time. It lapses after `COMPOSER_FOCUS_TTL_MS`, or once
 * another tab is active, so a composer shown later never takes focus by itself.
 */
export const useComposerFocus = create<ComposerFocusState>()((set, get) => ({
  request: null,
  seq: 0,
  requestFocus: (tabId) => {
    const seq = get().seq + 1;
    set({ request: tabId, seq });
    setTimeout(() => {
      if (get().seq === seq) set({ request: null });
    }, COMPOSER_FOCUS_TTL_MS);
  },
  consume: (tabId) => set((s) => (s.request === tabId ? { request: null } : s)),
}));

useTabs.subscribe((s, prev) => {
  if (s.activeId === prev.activeId) return;
  const { request } = useComposerFocus.getState();
  if (request !== null && s.activeId !== request) useComposerFocus.setState({ request: null });
});
