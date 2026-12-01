/**
 * The one table of keyboard shortcuts, in `Kbd` form (`+`-joined key names; `Mod` is ⌘ on
 * macOS and Ctrl elsewhere). Tooltips, menus and the palette read their shortcut from here,
 * so a binding is defined once.
 */
export const SHORTCUTS = {
  /** Reserved for the command palette. */
  commandPalette: "Mod+K",
  toggleCommandLog: "Mod+J",
  /** New branch from HEAD. */
  newBranch: "Mod+Shift+N",
  stash: "Mod+Shift+S",
  /** Pops the newest stash. */
  popStash: "Mod+Shift+P",
} as const satisfies Record<string, string>;

export type ShortcutId = keyof typeof SHORTCUTS;
