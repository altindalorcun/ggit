import { useVirtualizer } from "@tanstack/react-virtual";
import clsx from "clsx";
import {
  FileMinus,
  FilePen,
  FilePlus,
  FileQuestion,
  FileSymlink,
  FileType,
  FileWarning,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type {
  CSSProperties,
  FocusEvent,
  KeyboardEvent,
  MouseEvent,
  ReactElement,
  ReactNode,
  Ref,
  RefObject,
} from "react";
import { ContextMenu } from "../primitives";
import styles from "./FileList.module.css";

/** Above this many rows the list renders only the rows in view. */
export const VIRTUALIZE_ABOVE = 200;
export const FILE_ROW_HEIGHT = 26;
const OVERSCAN = 10;

/** How a file changed: a commit's file statuses plus the working copy's extra kinds. */
export type FileChangeKind =
  "added" | "modified" | "deleted" | "renamed" | "typechange" | "untracked" | "conflicted";

const STATUS_ICON: Record<FileChangeKind, LucideIcon> = {
  added: FilePlus,
  modified: FilePen,
  deleted: FileMinus,
  renamed: FileSymlink,
  typechange: FileType,
  untracked: FileQuestion,
  conflicted: FileWarning,
};

/** Status glyph, colored per kind; `label` is its accessible name. */
export function FileStatusIcon({ status, label }: { status: FileChangeKind; label: string }) {
  const Icon = STATUS_ICON[status];
  return (
    <span role="img" aria-label={label} className={styles.status} data-status={status}>
      <Icon aria-hidden="true" size={14} strokeWidth={1.75} />
    </span>
  );
}

/** Last path segment and its directory (with trailing slash, or ""). */
export function splitPath(path: string): { dir: string; name: string } {
  const slash = path.lastIndexOf("/");
  return slash === -1
    ? { dir: "", name: path }
    : { dir: path.slice(0, slash + 1), name: path.slice(slash + 1) };
}

/**
 * File name first (what you scan for), its directory after it, muted and truncating
 * first. The spaces between the parts only separate words in the accessible name (a
 * flex container drops whitespace-only text).
 */
export function FilePath({ path, note }: { path: string; note?: string }) {
  const { dir, name } = splitPath(path);
  return (
    <span className={styles.path}>
      <span className={styles.name}>{name}</span>
      {dir && (
        <>
          {" "}
          <span className={styles.dir}>{dir.replace(/\/$/, "")}</span>
        </>
      )}
      {note && (
        <>
          {" "}
          <span className={styles.dir}>{note}</span>
        </>
      )}
    </span>
  );
}

/** What a caller can ask a `FileList` for, by stable row keys (see `handleRef`). */
export interface FileListHandle {
  /** The row button of `key`, while it is rendered (`null` otherwise). */
  row(key: string): HTMLElement | null;
  /** The list's own element. */
  container(): HTMLElement | null;
}

export interface FileListProps<T> {
  items: readonly T[];
  /** Unique per item (the path). */
  getKey(item: T): string;
  /** Accessible name of the list. */
  label: string;
  /** Content of a row's main button (status icon, path, counts). */
  renderRow(item: T): ReactNode;
  /**
   * Controls beside the row (e.g. Stage, Discard), shown on hover and keyboard focus.
   * Use `tabIndex`: only the focused row's actions are tab stops.
   */
  renderActions?(item: T, props: { tabIndex: 0 | -1 }): ReactNode;
  /** The row whose content is open elsewhere (its diff): `aria-current`. */
  isCurrent?(item: T): boolean;
  /** Multi-selection; when given, rows report it with `aria-pressed`. */
  isSelected?(item: T): boolean;
  /** Omit for a read-only list: rows are then plain text, not buttons. */
  onRowClick?(item: T, event: MouseEvent<HTMLButtonElement>): void;
  /** Keys on a row before the list's own (arrows, Home, End); prevent default to claim one. */
  onRowKeyDown?(item: T, event: KeyboardEvent<HTMLButtonElement>): void;
  /**
   * The row's context menu items (right-click, Shift+F10, the Menu key), for clickable
   * rows. Items render only while the menu is open.
   */
  rowMenu?(item: T): ReactNode;
  /**
   * The scrolling ancestor the list sits in (it is then not a scroller itself). Omit to
   * make the list its own scroller, filling its flex parent.
   */
  scrollElement?: HTMLElement;
  className?: string;
  /** Receives a handle to find rows by key (e.g. where to give focus back after a dialog). */
  handleRef?: Ref<FileListHandle>;
}

interface RowsProps<T> extends FileListProps<T> {
  tabKey: string | null;
  register(key: string, el: HTMLElement | null): void;
  onItemFocus(index: number): void;
  onKeyNav(index: number, event: KeyboardEvent<HTMLButtonElement>): void;
}

function Row<T>({
  item,
  index,
  props,
  style,
}: {
  item: T;
  index: number;
  props: RowsProps<T>;
  style?: CSSProperties;
}) {
  const { getKey, renderRow, renderActions, isCurrent, isSelected, onRowClick, rowMenu, tabKey } =
    props;
  const key = getKey(item);
  const current = isCurrent?.(item) ?? false;
  const selected = isSelected?.(item);
  const tabIndex = key === tabKey ? 0 : -1;
  return (
    <li
      className={styles.item}
      style={style}
      data-key={key}
      data-current={current || undefined}
      data-selected={selected || undefined}
      onFocus={() => props.onItemFocus(index)}
    >
      {onRowClick ? (
        withMenu(
          rowMenu?.(item),
          <button
            ref={(el) => props.register(key, el)}
            type="button"
            className={styles.row}
            tabIndex={tabIndex}
            aria-current={current ? "true" : undefined}
            aria-pressed={selected}
            onClick={(e) => onRowClick(item, e)}
            onKeyDown={(e) => props.onKeyNav(index, e)}
            onKeyUp={(e) => {
              // A Space the caller claimed on keydown must not click the button on keyup.
              if (e.key === " " && claimedSpace === e.currentTarget) {
                claimedSpace = null;
                e.preventDefault();
              }
            }}
          >
            {renderRow(item)}
          </button>,
        )
      ) : (
        <div className={styles.row}>{renderRow(item)}</div>
      )}
      {renderActions && <div className={styles.actions}>{renderActions(item, { tabIndex })}</div>}
    </li>
  );
}

/** `row` with a context menu of `items`, or as it is without any. */
function withMenu(items: ReactNode, row: ReactElement): ReactElement {
  return items === undefined ? row : <ContextMenu items={items}>{row}</ContextMenu>;
}

/** The row button whose Space keydown a caller claimed (one keyboard, one at a time). */
let claimedSpace: HTMLElement | null = null;

function PlainRows<T>(props: RowsProps<T>) {
  return (
    <ul className={styles.list} aria-label={props.label}>
      {props.items.map((item, index) => (
        <Row key={props.getKey(item)} item={item} index={index} props={props} />
      ))}
    </ul>
  );
}

function VirtualRows<T>({
  scroller,
  external,
  scrollToRef,
  ...props
}: RowsProps<T> & {
  scroller: HTMLElement | null;
  external: boolean;
  scrollToRef: RefObject<(index: number) => void>;
}) {
  const listRef = useRef<HTMLUListElement>(null);
  const [margin, setMargin] = useState(0);
  const { items } = props;

  // Inside an outer scroller, the list starts below other content: measure how far.
  useLayoutEffect(() => {
    const list = listRef.current;
    if (!external || !scroller || !list) return;
    const measure = () =>
      setMargin(
        list.getBoundingClientRect().top -
          scroller.getBoundingClientRect().top +
          scroller.scrollTop,
      );
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(scroller);
    return () => observer.disconnect();
  }, [external, scroller, items]);

  // The app does not use React Compiler; the instance is only read during render.
  // eslint-disable-next-line react-hooks/incompatible-library
  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => scroller,
    estimateSize: () => FILE_ROW_HEIGHT,
    overscan: OVERSCAN,
    scrollMargin: margin,
    useFlushSync: false,
  });

  useLayoutEffect(() => {
    scrollToRef.current = (index) => virtualizer.scrollToIndex(index, { align: "auto" });
  });

  // Without a rendered tab stop the list would drop out of the tab order: lend it to
  // the first rendered row.
  const virtualItems = virtualizer.getVirtualItems();
  const rendered = virtualItems.map((v) => items[v.index]).filter((i) => i !== undefined);
  const hasTabStop = rendered.some((i) => props.getKey(i) === props.tabKey);
  const first = rendered[0];
  const tabKey = hasTabStop || first === undefined ? props.tabKey : props.getKey(first);
  const rowProps = { ...props, tabKey };

  return (
    <ul
      ref={listRef}
      className={clsx(styles.list, styles.virtual)}
      aria-label={props.label}
      style={{ height: virtualizer.getTotalSize() }}
    >
      {virtualItems.map((v) => {
        const item = items[v.index];
        if (item === undefined) return null;
        return (
          <Row
            key={props.getKey(item)}
            item={item}
            index={v.index}
            props={rowProps}
            style={{
              position: "absolute",
              top: 0,
              left: 0,
              right: 0,
              transform: `translateY(${v.start - margin}px)`,
            }}
          />
        );
      })}
    </ul>
  );
}

/**
 * The file list shared by commit detail and the Changes panel: status icon, name with
 * its directory muted, optional trailing actions. Rendered whole up to
 * `VIRTUALIZE_ABOVE` rows, virtualized beyond.
 *
 * Keyboard: one tab stop (the focused row, else the current one, else the first);
 * arrows, Home and End move between rows; Tab reaches the focused row's actions. When
 * the focused row leaves the list (e.g. it was staged), the row that takes its place
 * gets focus, unless focus has since moved somewhere else (a dialog, another list).
 */
export function FileList<T>(props: FileListProps<T>) {
  const { items, getKey, isCurrent, scrollElement, className, onRowKeyDown, handleRef } = props;
  const virtual = items.length > VIRTUALIZE_ABOVE;
  const external = scrollElement !== undefined;
  const [ownScroller, setOwnScroller] = useState<HTMLDivElement | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const setOwnRoot = useCallback((el: HTMLDivElement | null) => {
    rootRef.current = el;
    setOwnScroller(el);
  }, []);
  const [focusKey, setFocusKey] = useState<string | null>(null);
  const rows = useRef(new Map<string, HTMLElement>());
  const pendingFocus = useRef<string | null>(null);
  const lastFocusIndex = useRef(0);
  const focusInside = useRef(false);
  const scrollToRef = useRef<(index: number) => void>(() => {});

  const keys = useMemo(() => items.map(getKey), [items, getKey]);
  const indexOf = useMemo(() => new Map(keys.map((k, i) => [k, i])), [keys]);

  let tabKey: string | null;
  if (focusKey !== null && indexOf.has(focusKey)) tabKey = focusKey;
  else {
    const current = isCurrent ? items.find((i) => isCurrent(i)) : undefined;
    tabKey = current !== undefined ? getKey(current) : (keys[0] ?? null);
  }

  const register = useCallback((key: string, el: HTMLElement | null) => {
    if (el) rows.current.set(key, el);
    else rows.current.delete(key);
  }, []);

  useImperativeHandle(
    handleRef,
    () => ({
      row: (key) => rows.current.get(key) ?? null,
      container: () => rootRef.current,
    }),
    [],
  );

  // Focus that lands anywhere outside the list (a dialog, another list) no longer belongs
  // to it: a row leaving later must not pull it back. (Focus that went nowhere, because its
  // control was removed or disabled, fires no focusin and so still counts, see `onBlur`.)
  useEffect(() => {
    const onFocusIn = (e: globalThis.FocusEvent) => {
      const root = rootRef.current;
      if (root && e.target instanceof Node && !root.contains(e.target)) {
        focusInside.current = false;
      }
    };
    document.addEventListener("focusin", onFocusIn, true);
    return () => document.removeEventListener("focusin", onFocusIn, true);
  }, []);

  const focusRow = useCallback(
    (index: number) => {
      const key = keys[index];
      if (key === undefined) return;
      lastFocusIndex.current = index;
      setFocusKey(key);
      const el = rows.current.get(key);
      if (el) {
        el.focus();
      } else {
        pendingFocus.current = key;
        scrollToRef.current(index);
      }
    },
    [keys],
  );

  // A row scrolled in for focus: focus it once rendered.
  useLayoutEffect(() => {
    const key = pendingFocus.current;
    if (key === null) return;
    const el = rows.current.get(key);
    if (el) {
      pendingFocus.current = null;
      el.focus();
    }
  });

  // The focused row went away (staged, discarded): focus the one now in its place.
  useLayoutEffect(() => {
    if (focusKey === null || indexOf.has(focusKey) || !focusInside.current) return;
    const active = document.activeElement;
    if (active !== null && active !== document.body && active.isConnected) return;
    if (keys.length === 0) return;
    focusRow(Math.min(lastFocusIndex.current, keys.length - 1));
  }, [focusKey, indexOf, keys, focusRow]);

  const onItemFocus = useCallback(
    (index: number) => {
      focusInside.current = true;
      lastFocusIndex.current = index;
      const key = keys[index];
      if (key !== undefined) setFocusKey(key);
    },
    [keys],
  );

  function onBlur(e: FocusEvent<HTMLElement>) {
    const next = e.relatedTarget;
    if (next instanceof Node && e.currentTarget.contains(next)) return;
    const left = e.target;
    // Focus that went nowhere because its control was removed or disabled (a row or row
    // action that started a write: write controls disable while busy) still belongs to
    // the list, so it can come back when the row leaves. Only a real move elsewhere, or
    // a click away from a control that is still usable, ends it.
    queueMicrotask(() => {
      const unusable = !left.isConnected || (left instanceof HTMLButtonElement && left.disabled);
      if (!unusable) focusInside.current = false;
    });
  }

  function onKeyNav(index: number, e: KeyboardEvent<HTMLButtonElement>) {
    const item = items[index];
    if (item !== undefined) onRowKeyDown?.(item, e);
    if (e.defaultPrevented) {
      if (e.key === " ") claimedSpace = e.currentTarget;
      return;
    }
    if (e.altKey || e.metaKey || e.ctrlKey) return;
    const last = items.length - 1;
    let next: number;
    switch (e.key) {
      case "ArrowDown":
        next = Math.min(last, index + 1);
        break;
      case "ArrowUp":
        next = Math.max(0, index - 1);
        break;
      case "Home":
        next = 0;
        break;
      case "End":
        next = last;
        break;
      default:
        return;
    }
    e.preventDefault();
    focusRow(next);
  }

  const rowsProps: RowsProps<T> = { ...props, tabKey, register, onItemFocus, onKeyNav };
  const scroller = external ? scrollElement : ownScroller;
  const body = virtual ? (
    <VirtualRows {...rowsProps} scroller={scroller} external={external} scrollToRef={scrollToRef} />
  ) : (
    <PlainRows {...rowsProps} />
  );

  if (external) {
    return (
      <div ref={rootRef} className={clsx(styles.root, className)} onBlur={onBlur}>
        {body}
      </div>
    );
  }
  return (
    <div
      ref={setOwnRoot}
      className={clsx(styles.root, styles.scroller, className)}
      data-scroller=""
      onBlur={onBlur}
    >
      {body}
    </div>
  );
}
