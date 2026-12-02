import { flushSync } from "react-dom";
import { NEW_TAB_ID, useTabs } from "../../app/store/tabs";
import { WELCOME_FIRST_ACTION_ID } from "./ids";

/**
 * Opens (or returns to) the New Tab and puts focus on its Welcome Screen's first action,
 * as a browser's new tab focuses its address bar. Does nothing with no Repository Tab open.
 */
export function showNewTab(): void {
  // Render now, so the Welcome Screen exists to take focus.
  flushSync(() => useTabs.getState().openNewTab());
  if (useTabs.getState().activeId === NEW_TAB_ID) {
    document.getElementById(WELCOME_FIRST_ACTION_ID)?.focus();
  }
}
