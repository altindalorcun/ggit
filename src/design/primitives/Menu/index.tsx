import * as RadixContextMenu from "@radix-ui/react-context-menu";
import * as RadixDropdownMenu from "@radix-ui/react-dropdown-menu";
import clsx from "clsx";
import { Ellipsis } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { createContext, useContext } from "react";
import type { KeyboardEvent, MouseEvent, ReactElement, ReactNode } from "react";
import { IconButton } from "../IconButton";
import { Kbd } from "../Kbd";
import styles from "./Menu.module.css";

/** Which Radix menu the items render into: their parts are scoped per menu kind. */
const MenuKind = createContext<"context" | "dropdown">("dropdown");

/** How long a platform `contextmenu` after a keyboard open is taken as its echo. */
const KEYBOARD_ECHO_MS = 500;

/** When a context menu was last opened from the keyboard (one menu opens at a time). */
let keyboardAt: number | null = null;

/** Shift+F10 or the Menu key: the keyboard's right-click. */
export function isContextMenuKey(e: KeyboardEvent<HTMLElement>): boolean {
  return (
    e.key === "ContextMenu" ||
    (e.key === "F10" && e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey)
  );
}

/**
 * Opens the `ContextMenu` whose trigger is `el` from the keyboard: a synthetic
 * `contextmenu` under the start of its bottom edge, so the menu hangs from the element.
 * The platform's own `contextmenu` for the same key press is then ignored (see
 * `isKeyboardEcho`).
 */
export function openContextMenuFrom(el: HTMLElement): void {
  const rect = el.getBoundingClientRect();
  keyboardAt = performance.now();
  el.dispatchEvent(
    new window.MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
      clientX: rect.left + 8,
      clientY: rect.bottom,
    }),
  );
}

/**
 * True for the platform's own `contextmenu` that follows a keyboard open: the menu is
 * already open, so the caller should `preventDefault` it.
 */
export function isKeyboardEcho(e: MouseEvent<HTMLElement>): boolean {
  return (
    e.nativeEvent.isTrusted &&
    keyboardAt !== null &&
    performance.now() - keyboardAt < KEYBOARD_ECHO_MS
  );
}

export interface MenuItemProps {
  children: ReactNode;
  onSelect(): void;
  /** Shortcut as `+`-joined key names, e.g. `"Mod+Shift+N"` (see `Kbd`). */
  shortcut?: string;
  /** Removes something: danger styling. */
  destructive?: boolean;
  disabled?: boolean;
  /** A short second line, e.g. why the item is disabled. */
  hint?: string;
}

/** A menu row: label, optional hint line, and its shortcut aligned to the trailing edge. */
export function MenuItem({
  children,
  onSelect,
  shortcut,
  destructive,
  disabled,
  hint,
}: MenuItemProps) {
  const kind = useContext(MenuKind);
  const Item = kind === "context" ? RadixContextMenu.Item : RadixDropdownMenu.Item;
  return (
    <Item
      className={styles.item}
      disabled={disabled}
      data-destructive={destructive || undefined}
      onSelect={() => onSelect()}
    >
      <span className={styles.label}>
        <span>{children}</span>
        {hint && <span className={styles.hint}>{hint}</span>}
      </span>
      {shortcut && <Kbd keys={shortcut.split("+")} className={styles.shortcut} />}
    </Item>
  );
}

export function MenuSeparator() {
  const kind = useContext(MenuKind);
  const Separator = kind === "context" ? RadixContextMenu.Separator : RadixDropdownMenu.Separator;
  return <Separator className={styles.separator} />;
}

export interface ContextMenuProps {
  /** `MenuItem`s and `MenuSeparator`s. */
  items: ReactNode;
  /** The element the menu belongs to; it must accept a ref and event props. */
  children: ReactElement;
}

/**
 * A menu on right-click (Ctrl-click on macOS), Shift+F10 and the Menu key. It opens at the
 * pointer, or under the start of the trigger from the keyboard, and scales out of that
 * point. Arrow keys move through the items, Enter runs one, Esc closes.
 */
export function ContextMenu({ items, children }: ContextMenuProps) {
  function onKeyDown(e: KeyboardEvent<HTMLElement>) {
    if (!isContextMenuKey(e)) return;
    e.preventDefault();
    openContextMenuFrom(e.currentTarget);
  }

  function onContextMenu(e: MouseEvent<HTMLElement>) {
    // Some platforms fire their own `contextmenu` for the same key: already open.
    if (isKeyboardEcho(e)) e.preventDefault();
  }

  return (
    <MenuKind.Provider value="context">
      <RadixContextMenu.Root
        onOpenChange={(open) => {
          if (!open) keyboardAt = null;
        }}
      >
        <RadixContextMenu.Trigger asChild onKeyDown={onKeyDown} onContextMenu={onContextMenu}>
          {children}
        </RadixContextMenu.Trigger>
        <RadixContextMenu.Portal>
          <RadixContextMenu.Content
            className={clsx(styles.content, styles.context)}
            collisionPadding={8}
          >
            {items}
          </RadixContextMenu.Content>
        </RadixContextMenu.Portal>
      </RadixContextMenu.Root>
    </MenuKind.Provider>
  );
}

export interface DropdownMenuProps {
  /** The trigger's accessible name and tooltip, e.g. "More actions for main". */
  label: string;
  /** `MenuItem`s and `MenuSeparator`s. */
  children: ReactNode;
  icon?: LucideIcon;
  /**
   * Hidden until its row is hovered or holds focus (mark the row `data-menu-row`), and
   * while open. Always shown where there is no hover.
   */
  revealOnHover?: boolean;
  className?: string;
}

/** A "More" button that opens a menu below it, growing out of the button. */
export function DropdownMenu({
  label,
  children,
  icon = Ellipsis,
  revealOnHover = false,
  className,
}: DropdownMenuProps) {
  return (
    <MenuKind.Provider value="dropdown">
      <RadixDropdownMenu.Root>
        <RadixDropdownMenu.Trigger asChild>
          <IconButton
            icon={icon}
            size="sm"
            label={label}
            className={clsx(revealOnHover && styles.reveal, className)}
          />
        </RadixDropdownMenu.Trigger>
        <RadixDropdownMenu.Portal>
          <RadixDropdownMenu.Content
            className={clsx(styles.content, styles.dropdown)}
            align="start"
            sideOffset={4}
            collisionPadding={8}
          >
            {children}
          </RadixDropdownMenu.Content>
        </RadixDropdownMenu.Portal>
      </RadixDropdownMenu.Root>
    </MenuKind.Provider>
  );
}
