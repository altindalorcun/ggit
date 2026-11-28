import clsx from "clsx";
import { Fragment } from "react";
import { isMac } from "../../platform";
import styles from "./Kbd.module.css";

/** Platform-neutral key names map to native glyphs. `Mod` is ⌘ on macOS and Ctrl elsewhere. */
const MAC_KEYS: Record<string, string> = {
  Mod: "⌘",
  Cmd: "⌘",
  Meta: "⌘",
  Ctrl: "⌃",
  Control: "⌃",
  Alt: "⌥",
  Option: "⌥",
  Shift: "⇧",
  Enter: "↩",
  Backspace: "⌫",
  Delete: "⌦",
  Escape: "⎋",
  Tab: "⇥",
  ArrowUp: "↑",
  ArrowDown: "↓",
  ArrowLeft: "←",
  ArrowRight: "→",
};

const OTHER_KEYS: Record<string, string> = {
  Mod: "Ctrl",
  Control: "Ctrl",
  Option: "Alt",
  Escape: "Esc",
  ArrowUp: "↑",
  ArrowDown: "↓",
  ArrowLeft: "←",
  ArrowRight: "→",
};

function glyph(key: string, mac: boolean): string {
  const mapped = (mac ? MAC_KEYS : OTHER_KEYS)[key];
  if (mapped) return mapped;
  return key.length === 1 ? key.toUpperCase() : key;
}

export interface KbdProps {
  /** e.g. `["Mod", "Shift", "P"]` */
  keys: string[];
  className?: string;
}

/** A keyboard shortcut. macOS shows glyphs run together (⌘⇧P); others join with "+" (Ctrl+Shift+P). */
export function Kbd({ keys, className }: KbdProps) {
  const mac = isMac();
  return (
    <kbd className={clsx(styles.kbd, className)}>
      {keys.map((key, i) => (
        <Fragment key={`${i}-${key}`}>
          {!mac && i > 0 && <span className={styles.separator}>+</span>}
          <kbd className={styles.key}>{glyph(key, mac)}</kbd>
        </Fragment>
      ))}
    </kbd>
  );
}
