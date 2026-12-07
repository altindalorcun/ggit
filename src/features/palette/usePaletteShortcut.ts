import { SHORTCUTS, useGlobalShortcuts } from "../../app/shortcuts";
import type { ShortcutHandlers, ShortcutId } from "../../app/shortcuts";
import { isMac } from "../../design/platform";
import { toast } from "../../design/primitives";
import type { RepoAction } from "../actions/registry";
import { usePalette } from "./store";

const BY_BINDING = new Map<string, ShortcutId>(
  (Object.entries(SHORTCUTS) as [ShortcutId, string][]).map(([id, binding]) => [binding, id]),
);

/**
 * Binds the shortcut table for the window: Mod+K opens the palette (and does nothing while
 * it is open), and every other shortcut runs the Action in `actions` that carries it (the
 * active tab's Actions, or the app's on the Welcome Screen), with the guards and dialogs
 * the toolbar uses. A disabled Action says why in a brief toast rather than nothing
 * happening. Mount once.
 */
export function usePaletteShortcut(actions: readonly RepoAction[]): void {
  const handlers: ShortcutHandlers = {};
  for (const action of actions) {
    const id = action.shortcut === undefined ? undefined : BY_BINDING.get(action.shortcut);
    if (id === undefined || (id === "settings" && isMac())) continue;
    handlers[id] = action.disabled
      ? () => toast(action.disabledReason ?? action.title, { kind: "info" })
      : () => action.perform();
  }
  handlers.commandPalette = () => {
    const { step, show } = usePalette.getState();
    if (step === null) show();
  };
  useGlobalShortcuts(handlers);
}
