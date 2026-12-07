import { useEffect, useEffectEvent } from "react";
import { isMac } from "../design/platform";
import { useNativeMenu } from "./nativeMenuState";

/**
 * The one table of keyboard shortcuts, in `Kbd` form (`+`-joined key names; `Mod` is ⌘ on
 * macOS and Ctrl elsewhere). Tooltips, menus and the palette read their shortcut from here,
 * and `useGlobalShortcuts` binds them, so a binding is defined once.
 */
export const SHORTCUTS = {
  commandPalette: "Mod+K",
  toggleCommandLog: "Mod+J",
  openRepository: "Mod+O",
  newTab: "Mod+T",
  /** New branch from HEAD. */
  newBranch: "Mod+Shift+N",
  stash: "Mod+Shift+S",
  /** Pops the newest stash. */
  popStash: "Mod+Shift+P",
  /** Fetches every remote. */
  fetch: "Mod+Shift+F",
  /** Pulls HEAD's branch from its upstream. */
  pull: "Mod+Shift+L",
  /** Pushes HEAD's branch. */
  push: "Mod+Shift+U",
  /** Settings; on macOS the native menu owns ⌘, so it is bound only elsewhere. */
  settings: "Mod+,",
} as const satisfies Record<string, string>;

export type ShortcutId = keyof typeof SHORTCUTS;

/** What each shortcut does; a shortcut with no handler is left to the page. */
export type ShortcutHandlers = Partial<Record<ShortcutId, () => void>>;

/**
 * Shortcuts that also work while typing in a text field. Only the palette: it is how you
 * reach any Action from anywhere. No shortcut works while a dialog is open.
 */
const IN_TEXT_FIELDS: ReadonlySet<ShortcutId> = new Set<ShortcutId>(["commandPalette"]);

/**
 * On macOS, once the native menu is installed, it owns these through accelerators (⌘K, ⌘J,
 * ⌘,): the menu action runs, so binding the key here too would fire it twice. If the menu
 * failed to install, the keys stay bound here.
 */
const NATIVE_MENU_IDS: ReadonlySet<ShortcutId> = new Set<ShortcutId>([
  "commandPalette",
  "toggleCommandLog",
  "settings",
]);

const IDS = Object.keys(SHORTCUTS) as ShortcutId[];

/**
 * Whether `e` presses `shortcut` (`"Mod+Shift+N"` form) with exactly its modifiers. The
 * key is read from `e.key`; on a layout whose letters aren't Latin (`e.key` is "л"), the
 * physical key (`e.code`) stands in, so ⌘K still works with a Cyrillic layout active.
 */
export function matchesShortcut(e: KeyboardEvent, shortcut: string, mac = isMac()): boolean {
  const parts = shortcut.split("+");
  const key = (parts.pop() ?? "").toLowerCase();
  const mods = new Set(parts);
  const mod = mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
  if (mod !== mods.has("Mod") || e.shiftKey !== mods.has("Shift") || e.altKey) return false;
  const pressed = e.key.toLowerCase();
  if (pressed === key) return true;
  const latin = /^[a-z0-9]$/.test(pressed);
  return !latin && key.length === 1 && e.code.toLowerCase() === `key${key}`;
}

const NOT_TEXT_INPUTS = new Set([
  "button",
  "checkbox",
  "color",
  "file",
  "hidden",
  "image",
  "radio",
  "range",
  "reset",
  "submit",
]);

/**
 * True when `target` takes typed keys: a text input, a textarea, a select, editable content
 * or a custom `role="textbox"`.
 */
export function isTextField(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  if (target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement) return true;
  if (target instanceof HTMLInputElement) return !NOT_TEXT_INPUTS.has(target.type);
  return (
    target.closest('[contenteditable]:not([contenteditable="false"]), [role="textbox"]') !== null
  );
}

/** True while a dialog is open (one animating out no longer counts). */
export function isDialogOpen(): boolean {
  return (
    document.querySelector(
      '[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]',
    ) !== null
  );
}

/** The shortcut `e` presses, if any. */
function shortcutOf(e: KeyboardEvent): ShortcutId | null {
  const mac = isMac();
  return IDS.find((id) => matchesShortcut(e, SHORTCUTS[id], mac)) ?? null;
}

/**
 * The window's one keyboard-shortcut handler: runs the handler of the shortcut pressed.
 * Shortcuts are ignored while a dialog is open (the palette is one), while focus is in a
 * text field (except the palette's, see `IN_TEXT_FIELDS`), on key repeat, and during IME
 * composition. A shortcut that
 * runs claims the key (`preventDefault`). Mount once; `handlers` may change every render.
 */
export function useGlobalShortcuts(handlers: ShortcutHandlers): void {
  const handle = useEffectEvent((e: KeyboardEvent) => {
    if (e.defaultPrevented || e.repeat || e.isComposing || e.keyCode === 229) return;
    const id = shortcutOf(e);
    if (id === null || (isMac() && useNativeMenu.getState().installed && NATIVE_MENU_IDS.has(id)))
      return;
    const run = handlers[id];
    if (run === undefined) return;
    if (isDialogOpen() || (!IN_TEXT_FIELDS.has(id) && isTextField(e.target))) return;
    e.preventDefault();
    run();
  });

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => handle(e);
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);
}
