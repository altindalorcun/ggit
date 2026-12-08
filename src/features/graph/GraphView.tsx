import { useQuery } from "@tanstack/react-query";
import { useVirtualizer } from "@tanstack/react-virtual";
import clsx from "clsx";
import { GitCommitHorizontal } from "lucide-react";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent, MouseEvent, PointerEvent, ReactNode, RefObject } from "react";
import { useTranslation } from "react-i18next";
import { DETAIL_REGION_ID } from "../../app/regions";
import type { RepoTab } from "../../app/store/tabs";
import {
  Button,
  ContextMenu,
  isContextMenuKey,
  isKeyboardEcho,
  openContextMenuFrom,
  toast,
  Tooltip,
} from "../../design/primitives";
import type { GraphPageRow } from "../../ipc/bindings/GraphPageRow";
import type { WorkingStatus } from "../../ipc/bindings/WorkingStatus";
import { toIpcError } from "../../ipc/errors";
import { findCommitRow } from "../../ipc/repo";
import { TargetActionItems } from "../actions/ActionMenu";
import { escapeHidden } from "../actions/commandText";
import type { RefTarget } from "../actions/registry";
import { useStatus } from "../changes/useStatus";
import { noteGraphGeneration } from "../repo/generation";
import { useRefs } from "../repo/useRefs";
import { buildBadgeMap } from "./badges";
import { MAX_VISIBLE_LANES } from "./drawGraph";
import type { Badge } from "./badges";
import { formatAbsoluteDate, formatDate } from "./formatDate";
import { GraphCanvas } from "./GraphCanvas";
import { noopScrollToIndex, useGraphNav } from "./nav";
import { badgeLabel, RefBadges } from "./RefBadges";
import { useSelectedCommit, useSelection, WIP } from "./selection";
import { useGraphRows } from "./useGraphRows";
import type { GraphRows } from "./useGraphRows";
import { rowMap, wipExtraLanes, wipNodeFor } from "./wipRow";
import type { WipHead } from "./wipRow";
import styles from "./GraphView.module.css";

/**
 * Last error toasted per repository. Module-level so a remount (tab switch) doesn't
 * toast the same failure again; cleared when the error goes away.
 */
const toasted = new Map<string, string>();

/** Forgets what was toasted for `repoId` (its tab was closed). */
export function forgetGraphToasts(repoId: string): void {
  toasted.delete(repoId);
}

export const ROW_HEIGHT = 28;
export const LANE_WIDTH = 14;
const OVERSCAN = 12;
const SKELETON_ROWS = 24;
/** Message, author, date, SHA. The graph column is decorative (aria-hidden). */
const COLUMN_COUNT = 4;

export function graphColumnWidth(maxLanes: number): number {
  return Math.min(Math.max(maxLanes, 1), MAX_VISIBLE_LANES) * LANE_WIDTH + 12;
}

const safeId = (tabId: string) => tabId.replace(/[^A-Za-z0-9_-]/g, "_");
/** Commit rows are identified by commit index, not display row (see `wipRow.ts`). */
const rowElementId = (tabId: string, index: number) => `graph-row-${safeId(tabId)}-${index}`;
const wipElementId = (tabId: string) => `graph-row-${safeId(tabId)}-wip`;
/** The element id of a tab's commit graph (the grid), for giving it focus from elsewhere. */
export const graphGridId = (tabId: string) => `graph-${safeId(tabId)}`;

/** Deterministic, varied skeleton widths so placeholder rows don't look like a barcode. */
function skeletonWidth(index: number): string {
  return `${38 + ((index * 37) % 41)}%`;
}

interface CommitRowProps {
  /** Commit index (pages, findIndex). */
  index: number;
  /** Display row, 1-based, for `aria-rowindex` (the WIP row may sit above). */
  rowIndex: number;
  start: number;
  id: string;
  row: GraphPageRow | undefined;
  badges: readonly Badge[] | undefined;
  selected: boolean;
  graphWidth: number;
  language: string;
  onSelect(index: number): void;
  /** Menu items for a commit or ref label's Actions (shown on right-click). */
  menu(target: RefTarget): ReactNode;
}

const CommitRow = memo(function CommitRow({
  index,
  rowIndex,
  start,
  id,
  row,
  badges,
  selected,
  graphWidth,
  language,
  onSelect,
  menu,
}: CommitRowProps) {
  const { t } = useTranslation();
  const date = row ? formatDate(row.commit.authorTime, language) : "";
  // Announced as one unit: "<subject>, <author>, <date>, <short id>[, <ref names>]".
  let label: string | undefined;
  if (row) {
    const parts = {
      subject: escapeHidden(row.commit.summary),
      author: escapeHidden(row.commit.authorName),
      date,
      id: row.commit.shortId,
    };
    label = badges?.length
      ? t("graph.rowLabelRefs", { ...parts, refs: badges.map((b) => badgeLabel(b, t)).join(", ") })
      : t("graph.rowLabel", parts);
  }

  function onPointerDown(e: PointerEvent<HTMLDivElement>) {
    // A label's menu is portaled out of the row, but React still bubbles its events here.
    if (!e.currentTarget.contains(e.target as Node)) return;
    // Respond on press, not release.
    if (e.button === 0) onSelect(index);
  }

  const element = (
    <div
      role="row"
      id={id}
      aria-rowindex={rowIndex}
      aria-selected={selected}
      aria-busy={row ? undefined : true}
      aria-label={label}
      className={styles.row}
      style={{ transform: `translateY(${start}px)` }}
      onPointerDown={onPointerDown}
    >
      <div className={styles.graphCell} style={{ width: graphWidth }} aria-hidden="true" />
      <div role="gridcell" aria-colindex={1} className={styles.message}>
        {row ? (
          <>
            {badges && <RefBadges badges={badges} menu={menu} />}
            <span className={styles.summary}>{row.commit.summary}</span>
          </>
        ) : (
          <span className={styles.skeleton} style={{ width: skeletonWidth(index) }} />
        )}
      </div>
      <div role="gridcell" aria-colindex={2} className={styles.author}>
        {row?.commit.authorName}
      </div>
      <div role="gridcell" aria-colindex={3} className={styles.date}>
        {row && (
          <Tooltip content={formatAbsoluteDate(row.commit.authorTime, language)} side="top">
            <span>{date}</span>
          </Tooltip>
        )}
      </div>
      <div role="gridcell" aria-colindex={4} className={styles.sha}>
        {row?.commit.shortId}
      </div>
    </div>
  );
  // Right-click on the row: the commit's Actions (a ref label inside offers its own).
  return row ? (
    <ContextMenu items={menu({ kind: "commit", id: row.commit.id })}>{element}</ContextMenu>
  ) : (
    element
  );
});

interface WipRowProps {
  id: string;
  start: number;
  status: WorkingStatus;
  selected: boolean;
  graphWidth: number;
  onSelect(): void;
}

/** The working copy's uncommitted changes, above HEAD's row: label and counts. */
const WipRow = memo(function WipRow({
  id,
  start,
  status,
  selected,
  graphWidth,
  onSelect,
}: WipRowProps) {
  const { t } = useTranslation();
  const unstaged = status.unstaged.length + status.untracked.length;
  const staged = status.staged.length;
  const conflicted = status.conflicted.length;
  return (
    <div
      role="row"
      id={id}
      aria-rowindex={1}
      aria-selected={selected}
      className={clsx(styles.row, styles.wipRow)}
      style={{ transform: `translateY(${start}px)` }}
      onPointerDown={(e) => {
        if (e.button === 0) onSelect();
      }}
    >
      <div className={styles.graphCell} style={{ width: graphWidth }} aria-hidden="true" />
      <div role="gridcell" aria-colindex={1} className={styles.message}>
        <span className={styles.wipLabel}>{t("wip.label")}</span>
        {conflicted > 0 && (
          <span className={clsx(styles.wipCount, styles.wipConflicted)}>
            {t("wip.conflicted", { count: conflicted })}
          </span>
        )}
        {unstaged > 0 && (
          <span className={styles.wipCount}>{t("wip.unstaged", { count: unstaged })}</span>
        )}
        {staged > 0 && (
          <span className={styles.wipCount}>{t("wip.staged", { count: staged })}</span>
        )}
      </div>
      <div role="gridcell" aria-colindex={2} className={styles.author} />
      <div role="gridcell" aria-colindex={3} className={styles.date} />
      <div role="gridcell" aria-colindex={4} className={styles.sha} />
    </div>
  );
});

function useToolbarInset(ref: RefObject<HTMLElement | null>): number {
  const [inset, setInset] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const read = () =>
      setInset(parseFloat(getComputedStyle(el).getPropertyValue("--toolbar-height")) || 0);
    read();
    window.addEventListener("resize", read);
    return () => window.removeEventListener("resize", read);
  }, [ref]);
  return inset;
}

interface GraphGridProps {
  tab: RepoTab;
  rows: GraphRows;
  /** The working copy, when it has changes: shown as the WIP row above HEAD's. */
  wip: WorkingStatus | null;
  badges: Map<string, Badge[]>;
  headId: string | null;
  /** Extra space above the rows, under the toolbar (the merge banner). */
  topInset: number;
  onScrolledChange?(scrolled: boolean): void;
}

/** The custom property the merge banner writes its in-flight height to (px). */
export const BANNER_LIVE_INSET = "--banner-live-inset";

function GraphGrid({ tab, rows, badges, headId, wip, topInset, onScrolledChange }: GraphGridProps) {
  const { t, i18n } = useTranslation();
  const { total, maxLanes, getRow, findIndex, setVisibleRange, generation } = rows;
  const repoId = tab.repoId;
  const [scrollElement, setScrollElement] = useState<HTMLDivElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const inset = useToolbarInset(scrollRef) + topInset;
  const selectedId = useSelectedCommit(tab.id);
  const select = useSelection((s) => s.select);
  /** A keyboard/pointer move onto a row whose page hasn't arrived: selected once it does. */
  const [pendingIndex, setPendingIndex] = useState<number | null>(null);
  /** Where the selected commit sits, once known, and in which graph generation. */
  const [located, setLocated] = useState<{ id: string; index: number; generation: number } | null>(
    null,
  );
  const scrolledRef = useRef(false);
  const hasWip = wip !== null;
  const map = useMemo(() => rowMap(total, hasWip), [total, hasWip]);

  // HEAD's row, for the WIP node's lane and connector: from the shown pages when one
  // holds it, else from the backend (only an answer for the shown generation counts).
  // Recomputed when pages or HEAD change, never on scroll.
  const cachedHead = useMemo(
    () => (hasWip && headId !== null ? findIndex(headId) : undefined),
    [hasWip, headId, findIndex],
  );
  const headQuery = useQuery({
    queryKey: ["headRow", repoId, generation, headId],
    queryFn: async () => {
      const found = await findCommitRow(repoId ?? "", headId ?? "");
      if (repoId !== null) noteGraphGeneration(repoId, found.graphGeneration);
      return found;
    },
    enabled: hasWip && repoId !== null && headId !== null && cachedHead === undefined,
  });
  const fetchedHead =
    headQuery.data !== undefined && headQuery.data.graphGeneration === generation
      ? headQuery.data.row
      : undefined;
  const wipNode = useMemo(() => {
    if (!hasWip) return null;
    let head: WipHead;
    const index = cachedHead ?? fetchedHead;
    if (headId === null || total === 0 || index === null) head = null;
    else if (index === undefined) head = "pending";
    else {
      const headRow = getRow(index);
      head = {
        row: map.toDisplay(index),
        lane: headRow?.graph.lane ?? null,
        color: headRow?.graph.color ?? null,
      };
    }
    return wipNodeFor({ maxLanes, head });
  }, [hasWip, cachedHead, fetchedHead, headId, total, getRow, map, maxLanes]);
  const graphWidth = graphColumnWidth(maxLanes) + wipExtraLanes(wipNode) * LANE_WIDTH;

  const setRef = useCallback((el: HTMLDivElement | null) => {
    scrollRef.current = el;
    setScrollElement(el);
  }, []);

  // The app does not use React Compiler; the instance reaches callbacks through `latest`.
  // eslint-disable-next-line react-hooks/incompatible-library
  const virtualizer = useVirtualizer({
    count: map.count,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: OVERSCAN,
    paddingStart: inset,
    scrollPaddingStart: inset,
    useFlushSync: false,
  });
  const items = virtualizer.getVirtualItems();
  const firstRendered = items[0]?.index ?? 0;
  const lastRendered = items[items.length - 1]?.index ?? -1;

  useEffect(() => {
    const [first, last] = map.commitRange(firstRendered, Math.max(firstRendered, lastRendered));
    setVisibleRange(first, last);
  }, [firstRendered, lastRendered, setVisibleRange, map]);

  // Latest values for stable callbacks.
  const latest = useRef({ getRow, findIndex, virtualizer, generation, map });
  useLayoutEffect(() => {
    latest.current = { getRow, findIndex, virtualizer, generation, map };
  });

  // The WIP row appearing or going away shifts every commit row: keep what's on screen
  // in place (unless at the very top, where the WIP row should simply show up).
  const shownWip = useRef(hasWip);
  useLayoutEffect(() => {
    if (shownWip.current === hasWip) return;
    shownWip.current = hasWip;
    const el = scrollRef.current;
    if (el && el.scrollTop > 0) el.scrollTop += hasWip ? ROW_HEIGHT : -ROW_HEIGHT;
  }, [hasWip]);

  /** Selects the loaded row at `index` as this grid's own choice. */
  const commit = useCallback(
    (index: number, row: GraphPageRow) => {
      setPendingIndex(null);
      setLocated({ id: row.commit.id, index, generation: latest.current.generation });
      select(tab.id, row.commit.id);
    },
    [select, tab.id],
  );

  const navigate = useCallback(
    (index: number, reveal: boolean) => {
      const { virtualizer: v, map: m } = latest.current;
      if (reveal) v.scrollToIndex(m.toDisplay(index), { align: "auto" });
      const row = latest.current.getRow(index);
      if (row) commit(index, row);
      else setPendingIndex(index);
    },
    [commit],
  );

  const onSelect = useCallback((index: number) => navigate(index, false), [navigate]);
  const menu = useCallback(
    (target: RefTarget) => <TargetActionItems tab={tab} target={target} />,
    [tab],
  );

  /** Selects the WIP row (display row 0) as this grid's own choice. */
  const selectWip = useCallback(
    (reveal: boolean) => {
      setPendingIndex(null);
      setLocated({ id: WIP, index: -1, generation: latest.current.generation });
      select(tab.id, WIP);
      if (reveal) latest.current.virtualizer.scrollToIndex(0, { align: "auto" });
    },
    [select, tab.id],
  );
  const onSelectWip = useCallback(() => selectWip(false), [selectWip]);

  // A pending move lands once its row loads (and only then; never re-selects later).
  useEffect(() => {
    if (pendingIndex === null) return;
    const row = getRow(pendingIndex);
    if (row) commit(pendingIndex, row);
  }, [pendingIndex, getRow, commit]);

  // A selection this grid didn't make (sidebar, a revisit of this tab): drop any pending
  // move, find the commit's row (cached pages first, else the backend) and reveal it.
  // When the graph generation rises, the row may have moved: locate it again, quietly.
  const locatedId = located?.id ?? null;
  const locatedGeneration = located?.generation ?? 0;
  useEffect(() => {
    if (selectedId === WIP) {
      // Not a commit: nothing to locate. A selection made elsewhere reveals the top.
      if (locatedId === WIP) return;
      setPendingIndex(null);
      setLocated({ id: WIP, index: -1, generation });
      latest.current.virtualizer.scrollToIndex(0, { align: "auto" });
      return;
    }
    const moved = selectedId === locatedId && locatedGeneration < generation;
    if (selectedId === locatedId && !moved) return;
    if (!moved) setPendingIndex(null);
    if (selectedId === null) {
      setLocated(null);
      return;
    }
    const id = selectedId;
    const reveal = (index: number) => {
      setLocated({ id, index, generation });
      const { virtualizer: v, map: m } = latest.current;
      if (!moved) v.scrollToIndex(m.toDisplay(index), { align: "center" });
    };
    const cached = latest.current.findIndex(id);
    if (cached !== undefined) {
      reveal(cached);
      return;
    }
    if (repoId === null) return;
    let cancelled = false;
    findCommitRow(repoId, id)
      .then(({ row, graphGeneration }) => {
        // An index from another graph generation than the rows on screen would point
        // elsewhere. A newer one: the rows switch to it soon, and this effect runs again.
        noteGraphGeneration(repoId, graphGeneration);
        if (cancelled || graphGeneration !== generation) return;
        if (row !== null) reveal(row);
      })
      .catch((e: unknown) => {
        if (!cancelled) console.error("ggit: could not locate the selected commit", toIpcError(e));
      });
    return () => {
      cancelled = true;
    };
  }, [selectedId, locatedId, locatedGeneration, generation, repoId]);

  // Other features (the sidebar) jump to rows through the nav store.
  useEffect(() => {
    const scrollToIndex = (index: number) => {
      const { virtualizer: v, map: m } = latest.current;
      v.scrollToIndex(m.toDisplay(index), { align: "center" });
    };
    useGraphNav.setState({ scrollToIndex });
    return () => {
      if (useGraphNav.getState().scrollToIndex === scrollToIndex) {
        useGraphNav.setState({ scrollToIndex: noopScrollToIndex });
      }
    };
  }, []);

  /** Commit index of the active (selected or pending) commit row. */
  const activeIndex =
    pendingIndex ??
    (located !== null && located.id === selectedId && located.index >= 0 ? located.index : null);
  const wipActive = pendingIndex === null && selectedId === WIP && hasWip;
  /** Display row of the active row, WIP included. */
  const activeDisplay = wipActive ? 0 : activeIndex === null ? null : map.toDisplay(activeIndex);
  const activeRendered =
    activeDisplay !== null && activeDisplay >= firstRendered && activeDisplay <= lastRendered;
  let activeId: string | undefined;
  if (activeRendered) {
    activeId =
      wipActive || activeIndex === null ? wipElementId(tab.id) : rowElementId(tab.id, activeIndex);
  }

  /**
   * Shift+F10 / the Menu key: the active commit row's menu, hanging from that row (the
   * WIP row has none). Radix returns focus to the grid when it closes.
   */
  function openActiveRowMenu() {
    if (wipActive || activeIndex === null) return;
    const id = rowElementId(tab.id, activeIndex);
    const el = document.getElementById(id);
    if (el) {
      openContextMenuFrom(el);
      return;
    }
    // Scrolled out of view: bring it back, then open once it is rendered.
    virtualizer.scrollToIndex(map.toDisplay(activeIndex), { align: "auto" });
    requestAnimationFrame(() => {
      const shown = document.getElementById(id);
      if (shown) openContextMenuFrom(shown);
    });
  }

  /** Keys move through display rows; the WIP row is selected as WIP, never as an index. */
  function onKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    // Keys in a row's (portaled) menu bubble here through React: they're the menu's.
    if (!e.currentTarget.contains(e.target as Node)) return;
    if (isContextMenuKey(e)) {
      e.preventDefault();
      openActiveRowMenu();
      return;
    }
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    const last = map.count - 1;
    const current = activeDisplay;
    const topRow = virtualizer.range?.startIndex ?? 0;
    const page = Math.max(1, Math.floor((e.currentTarget.clientHeight - inset) / ROW_HEIGHT) - 1);
    let next: number;
    switch (e.key) {
      case "ArrowDown":
        next = current === null ? topRow : Math.min(last, current + 1);
        break;
      case "ArrowUp":
        next = current === null ? topRow : Math.max(0, current - 1);
        break;
      case "PageDown":
        next = Math.min(last, (current ?? topRow) + page);
        break;
      case "PageUp":
        next = Math.max(0, (current ?? topRow) - page);
        break;
      case "Home":
        next = 0;
        break;
      case "End":
        next = last;
        break;
      case "Enter":
        if (current !== null) {
          e.preventDefault();
          document.getElementById(DETAIL_REGION_ID)?.focus();
        }
        return;
      default:
        return;
    }
    e.preventDefault();
    const target = map.fromDisplay(next);
    if (target === "wip") selectWip(true);
    else navigate(target, true);
  }

  function onScroll() {
    const scrolled = (scrollRef.current?.scrollTop ?? 0) > 0;
    if (scrolled !== scrolledRef.current) {
      scrolledRef.current = scrolled;
      onScrolledChange?.(scrolled);
    }
  }

  useEffect(() => () => onScrolledChange?.(false), [onScrolledChange]);

  /** The canvas draws display rows; the WIP row has no commit row behind it. */
  const getDisplayRow = useCallback(
    (display: number) => {
      const at = map.fromDisplay(display);
      return at === "wip" ? undefined : getRow(at);
    },
    [map, getRow],
  );

  const isSelected = (index: number, row: GraphPageRow | undefined) => {
    if (pendingIndex !== null) return index === pendingIndex;
    return row ? row.commit.id === selectedId : index === activeIndex;
  };

  return (
    <>
      <div
        ref={setRef}
        id={graphGridId(tab.id)}
        className={styles.scroller}
        role="grid"
        aria-label={t("graph.label")}
        aria-rowcount={map.count}
        aria-colcount={COLUMN_COUNT}
        aria-activedescendant={activeId}
        data-active-rendered={activeRendered || undefined}
        tabIndex={0}
        onKeyDown={onKeyDown}
        onContextMenu={(e: MouseEvent<HTMLDivElement>) => {
          // The platform's own event for a Menu key that already opened a row's menu.
          if (isKeyboardEcho(e)) e.preventDefault();
        }}
        onScroll={onScroll}
      >
        <div
          className={styles.content}
          style={{
            height: virtualizer.getTotalSize(),
            // The banner's in-flight height, relative to the settled one the rows are laid
            // out for: rows and canvas ride it together, with no render per frame.
            transform: `translateY(calc(var(${BANNER_LIVE_INSET}, ${topInset}px) - ${topInset}px))`,
          }}
        >
          <GraphCanvas
            scrollElement={scrollElement}
            total={map.count}
            rowHeight={ROW_HEIGHT}
            laneWidth={LANE_WIDTH}
            width={graphWidth}
            paddingStart={inset}
            getRow={getDisplayRow}
            headId={headId}
            wip={wipNode}
            visibleLanes={Math.min(Math.max(maxLanes, 1), MAX_VISIBLE_LANES)}
            overflowing={maxLanes > MAX_VISIBLE_LANES}
          />
          {items.map((item) => {
            const at = map.fromDisplay(item.index);
            if (at === "wip") {
              return wip === null ? null : (
                <WipRow
                  key="wip"
                  id={wipElementId(tab.id)}
                  start={item.start}
                  status={wip}
                  selected={wipActive}
                  graphWidth={graphWidth}
                  onSelect={onSelectWip}
                />
              );
            }
            const row = getRow(at);
            return (
              <CommitRow
                key={`c${at}`}
                index={at}
                rowIndex={item.index + 1}
                start={item.start}
                id={rowElementId(tab.id, at)}
                row={row}
                badges={row ? badges.get(row.commit.id) : undefined}
                selected={isSelected(at, row)}
                graphWidth={graphWidth}
                language={i18n.language}
                onSelect={onSelect}
                menu={menu}
              />
            );
          })}
        </div>
      </div>
      {/* Keyboard focus with no row to ring: ring the list (below the floating toolbar). */}
      <div className={styles.focusRing} aria-hidden="true" />
    </>
  );
}

function LoadingRows() {
  const { t } = useTranslation();
  return (
    <div className={styles.loading}>
      <span role="status" className={styles.srOnly}>
        {t("graph.loading")}
      </span>
      {Array.from({ length: SKELETON_ROWS }, (_, i) => (
        <div key={i} className={styles.loadingRow} aria-hidden="true">
          <span className={styles.skeletonDot} />
          <span className={styles.skeleton} style={{ width: skeletonWidth(i) }} />
        </div>
      ))}
    </div>
  );
}

export interface GraphViewProps {
  tab: RepoTab;
  /**
   * Space a band under the toolbar takes (the merge banner), in px: the first rows start
   * below it, and keyboard scrolling keeps rows out from under it.
   */
  topInset?: number;
  /** Rows sit under the floating toolbar: lets the shell show its scroll-edge hairline. */
  onScrolledChange?(scrolled: boolean): void;
}

/**
 * The commit graph of one Repository Tab: a virtualized grid of commit rows with
 * the lane graph drawn on a single canvas beside them. Render with `key={tab.id}`.
 */
export function GraphView({ tab, topInset = 0, onScrolledChange }: GraphViewProps) {
  const { t } = useTranslation();
  const rows = useGraphRows(tab.repoId);
  const refs = useRefs(tab.repoId);
  const status = useStatus(tab.repoId);
  const wip = status.data && !status.data.isClean ? status.data : null;

  const head = refs.data?.head;
  const badges = useMemo(() => buildBadgeMap(refs.data, head), [refs.data, head]);
  const headId = useMemo(() => {
    if (head?.kind === "detached") return head.target;
    if (head?.kind === "branch" && head.target) return head.target;
    return refs.data?.local.find((b) => b.isHead)?.target ?? null;
  }, [head, refs.data]);

  // Failures after the first page (or of refs) surface as a toast; the graph stays usable.
  const laterError = rows.status === "ready" ? rows.error : null;
  const refsError = refs.error ? toIpcError(refs.error) : null;
  const message = laterError?.message ?? refsError?.message ?? null;
  const repoId = tab.repoId;
  useEffect(() => {
    if (repoId === null) return;
    if (message === null) {
      toasted.delete(repoId);
    } else if (toasted.get(repoId) !== message) {
      toasted.set(repoId, message);
      toast(t("graph.loadFailed", { message }), { kind: "error" });
    }
  }, [repoId, message, t]);

  let body;
  if (rows.status === "idle" || rows.status === "loading") {
    body = <LoadingRows />;
  } else if (rows.status === "error") {
    body = (
      <div className={styles.state} role="alert">
        <p className={styles.stateTitle}>
          {t("graph.loadFailed", { message: rows.error?.message ?? "" })}
        </p>
        <Button size="sm" onClick={rows.retry}>
          {t("common.retry")}
        </Button>
      </div>
    );
  } else if (rows.total === 0 && wip === null) {
    body = (
      <div className={styles.state}>
        <GitCommitHorizontal className={styles.stateIcon} aria-hidden="true" strokeWidth={1.5} />
        <p className={styles.stateTitle}>{t("graph.empty")}</p>
        <p className={styles.stateHint}>{t("graph.emptyHint")}</p>
      </div>
    );
  } else {
    body = (
      <GraphGrid
        tab={tab}
        rows={rows}
        badges={badges}
        headId={headId}
        wip={wip}
        topInset={topInset}
        onScrolledChange={onScrolledChange}
      />
    );
  }

  return (
    <div className={styles.view} data-testid="graph-view">
      {body}
    </div>
  );
}
