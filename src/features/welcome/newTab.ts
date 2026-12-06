import { flushSync } from "react-dom";
import { NEW_TAB_ID, useTabs } from "../../app/store/tabs";
import { leaveTabDiff } from "../commit-detail/diffStore";
import { WELCOME_FIRST_ACTION_ID } from "./ids";

/**
 * Opens (or returns to) the New Tab and puts focus on its Welcome Screen's first action,
 * as a browser's new tab focuses its address bar. Does nothing with no Repository Tab open.
 * Leaving a tab whose Conflict View holds an unsaved result asks first.
 */
export function showNewTab(): void {
  const { activeId } = useTabs.getState();
  const show = () => {
    // Render now, so the Welcome Screen exists to take focus.
    flushSync(() => useTabs.getState().openNewTab());
    if (useTabs.getState().activeId === NEW_TAB_ID) {
      document.getElementById(WELCOME_FIRST_ACTION_ID)?.focus();
    }
  };
  // Leaving the active tab takes its open diff away: an unsaved conflict result asks first.
  if (activeId === null || activeId === NEW_TAB_ID) show();
  else leaveTabDiff(activeId, show);
}
